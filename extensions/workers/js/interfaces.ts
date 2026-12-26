import { primordials } from 'tuki:core/primordials';
import { capture, inContext } from 'tuki:core/async_context';
import type { Context } from 'tuki:core/async_context';
import {
    CustomEvent,
    Event,
    EventTarget,
    MessageEvent,
    registerGlobalEventTarget,
    targetState,
} from 'tuki:events/interfaces';
import {
    fireTrustedEvent,
    getEventHandler,
    setEventHandler,
    reportException,
} from 'tuki:events/algorithms';
import { defineInterface, requiredArguments } from 'tuki:webidl/interfaces';
import {
    workerChannel,
    workerBroadcast,
    workerSend,
    workerWait,
    workerTake,
    workerRef,
    workerClose,
    workerTerminate,
    workerSpawnWeb,
    workerScopeClose,
    workerRegisterPorts,
} from 'tuki:workers/ops';
import { defineGlobal } from 'tuki:core/bootstrap';
import { queueMicrotask } from 'tuki:core/microtasks';

const {
    ArrayBufferDetached,
    ArrayBufferPrototypeTransfer,
    ArrayIsArray,
    ArrayPrototypeIndexOf,
    ArrayPrototypePush,
    ArrayPrototypeSlice,
    ArrayPrototypeSplice,
    Map,
    MapPrototypeDelete,
    MapPrototypeGet,
    MapPrototypeSet,
    NumberIsNaN,
    ObjectFreeze,
    ObjectDefineProperty,
    PromisePrototypeThen,
    RangeError,
    ReflectApply,
    TypeError,
    WeakMap,
    WeakMapPrototypeDelete,
    WeakMapPrototypeGet,
    WeakMapPrototypeHas,
    WeakMapPrototypeSet,
    DOMException,
    String,
    RegExpPrototypeExec,
    MapPrototypeForEach,
} = primordials;
const { addEventListener, removeEventListener, dispatchEvent } = EventTarget.prototype;

// What listeners added with Node's on() receive for an event that a port received or
// emit() dispatched. For other events they receive the event itself, as in Node.
const nodeValues = new WeakMap<Event, unknown>();

function nodeListenerValue(event: Event): unknown {
    return WeakMapPrototypeHas(nodeValues, event) ? WeakMapPrototypeGet(nodeValues, event) : event;
}

export { MessageEvent } from 'tuki:events/interfaces';
export class ErrorEvent extends Event {
    #message: string;
    #filename: string;
    #lineno: number;
    #colno: number;
    #error: unknown;
    constructor(type: unknown, init: any = undefined) {
        requiredArguments(arguments.length, 1, "Failed to construct 'ErrorEvent'");
        super(type, init);
        this.#message = String(init?.message ?? '');
        this.#filename = String(init?.filename ?? '');
        this.#lineno = Number(init?.lineno ?? 0) >>> 0;
        this.#colno = Number(init?.colno ?? 0) >>> 0;
        this.#error = init?.error ?? null;
    }
    get message() {
        return this.#message;
    }
    get filename() {
        return this.#filename;
    }
    get lineno() {
        return this.#lineno;
    }
    get colno() {
        return this.#colno;
    }
    get error() {
        return this.#error;
    }
}
// The id of every open MessagePort of this runtime. Structured serialization reads it
// natively to move a listed port to the receiving runtime.
const portIds = new WeakMap<object, number>();

/** The ports and buffers of a transfer list, checked before a message is sent. */
export interface Transfer {
    ports: object[];
    ids: number[];
    buffers: ArrayBuffer[];
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
    try {
        ArrayBufferDetached(value);
        return true;
    } catch {
        return false;
    }
}

/**
 * Check a transfer list, either an array or the `transfer` member of the options of
 * `postMessage()`. MessagePort objects move to the receiver. ArrayBuffer objects are
 * copied and then detached, so the sender sees them transferred.
 */
export function transferables(options: unknown): Transfer {
    const list = ArrayIsArray(options) ? options : (options as any)?.transfer;
    const transfer: Transfer = { ports: [], ids: [], buffers: [] };

    if (list === undefined || list === null) return transfer;
    if (!ArrayIsArray(list)) throw new TypeError('The transfer list must be an array');

    for (let index = 0; index < list.length; index++) {
        const value = list[index];
        const id =
            typeof value === 'object' && value !== null
                ? WeakMapPrototypeGet(portIds, value)
                : undefined;

        if (id !== undefined) {
            if (ArrayPrototypeIndexOf(transfer.ports, value) !== -1)
                throw new DOMException(
                    'Transfer list contains duplicate MessagePort',
                    'DataCloneError',
                );
            ArrayPrototypePush(transfer.ports, value);
            ArrayPrototypePush(transfer.ids, id);
        } else if (isArrayBuffer(value)) {
            if (ArrayBufferDetached(value))
                throw new DOMException(
                    'An ArrayBuffer is detached and could not be cloned.',
                    'DataCloneError',
                );
            if (ArrayPrototypeIndexOf(transfer.buffers, value) !== -1)
                throw new DOMException(
                    'Transfer list contains duplicate ArrayBuffer',
                    'DataCloneError',
                );
            ArrayPrototypePush(transfer.buffers, value);
        } else {
            throw new DOMException(
                `Value at index ${index} does not have a transferable type.`,
                'DataCloneError',
            );
        }
    }

    return transfer;
}

/** Detach what a successful send transferred. */
export function completeTransfer(transfer: Transfer): void {
    for (let index = 0; index < transfer.ports.length; index++) {
        detachMessagePort(transfer.ports[index]);
    }

    for (let index = 0; index < transfer.buffers.length; index++) {
        ArrayBufferPrototypeTransfer(transfer.buffers[index]);
    }
}

// A transferred port no longer owns its channel, which belongs to the receiving port.
function detachMessagePort(port: object): void {
    WeakMapPrototypeDelete(portIds, port);
    receiverOfPort(port)?.detach();
}

// A message posted from a closed port is dropped after its transfer list is detached, so
// the ports it lists close and its buffers are detached.
function discardTransfer(transfer: Transfer): void {
    for (let index = 0; index < transfer.ports.length; index++) {
        const port = transfer.ports[index];
        WeakMapPrototypeDelete(portIds, port);
        receiverOfPort(port)?.close();
    }

    for (let index = 0; index < transfer.buffers.length; index++) {
        ArrayBufferPrototypeTransfer(transfer.buffers[index]);
    }
}

type Packet = { kind: string; value?: any; ports?: object[] };
class Receiver {
    #id: number;
    #receive: (packet: Packet) => void;
    #onClose: (() => void) | undefined;
    #started = false;
    #closed = false;
    #referenced = false;
    #context: Context;
    constructor(id: number, receive: (packet: Packet) => void, onClose?: () => void) {
        this.#id = id;
        this.#receive = receive;
        this.#onClose = onClose;
        this.#context = capture();
    }
    get closed() {
        return this.#closed;
    }
    start() {
        if (this.#closed || this.#started) return;
        this.#started = true;
        this.ref(true);
        PromisePrototypeThen(this.#pump(), undefined, reportException);
    }
    async #pump() {
        while (!this.#closed && (await workerWait(this.#id))) {
            if (this.#closed) return;
            let packet;
            try {
                packet = workerTake(this.#id);
            } catch (error) {
                inContext(this.#context, this.#receive, undefined, [
                    { kind: 'messageerror', value: error },
                ]);
                continue;
            }
            if (packet) inContext(this.#context, this.#receive, undefined, [packet]);
        }
        if (!this.#closed) this.close();
    }
    get referenced() {
        return this.#referenced && !this.#closed;
    }
    ref(referenced: boolean) {
        if (this.#closed) return;
        this.#referenced = referenced;
        workerRef(this.#id, referenced);
    }
    send(value: unknown, options?: unknown) {
        const transfer = transferables(options);
        if (this.#closed) {
            discardTransfer(transfer);
            return;
        }
        workerSend(this.#id, value, transfer.ids, transfer.ports);
        completeTransfer(transfer);
    }
    // The port moved to another runtime, which now owns its native channel.
    detach() {
        if (this.#closed) return;
        this.#closed = true;
        this.#context = undefined;
    }
    terminate() {
        if (!this.#closed) workerTerminate(this.#id);
    }
    close() {
        if (this.#closed) return;
        this.#closed = true;
        this.#context = undefined;
        workerClose(this.#id);
        if (this.#onClose !== undefined) queueMicrotask(this.#onClose);
    }
    // Takes the next message without waiting, for Node's receiveMessageOnPort().
    take(): Packet | undefined {
        if (this.#closed) return undefined;
        return workerTake(this.#id);
    }
}
function dispatchMessage(target: EventTarget, packet: Packet) {
    if (packet.kind !== 'message' && packet.kind !== 'messageerror') return;
    const event = new MessageEvent(packet.kind, { data: packet.value, ports: packet.ports ?? [] });
    WeakMapPrototypeSet(nodeValues, event, packet.value);
    fireTrustedEvent(target, event);
}
type NodeListener = { listener: Function; wrapper: (event: Event) => void };

// The EventEmitter methods that Node adds to MessagePort. Listeners added with them run
// as event listeners, and receive the data of a message instead of its event.
class NodeEventTarget extends EventTarget {
    #nodeListeners = new Map<string, NodeListener[]>();
    #maxListeners = 10;

    #addNodeListener(type: unknown, listener: unknown, once: boolean): this {
        if (typeof listener !== 'function') {
            throw new TypeError('The "listener" argument must be of type function');
        }
        const name = String(type);
        const entry: NodeListener = {
            listener,
            wrapper: (event: Event) => {
                if (once) this.#removeNodeListener(name, entry);
                ReflectApply(listener, this, [nodeListenerValue(event)]);
            },
        };
        let entries = MapPrototypeGet(this.#nodeListeners, name);
        if (entries === undefined) {
            entries = [];
            MapPrototypeSet(this.#nodeListeners, name, entries);
        }
        ArrayPrototypePush(entries, entry);
        this.addEventListener(name, entry.wrapper);
        return this;
    }
    on(type: unknown, listener: unknown): this {
        return this.#addNodeListener(type, listener, false);
    }
    addListener(type: unknown, listener: unknown): this {
        return this.#addNodeListener(type, listener, false);
    }
    once(type: unknown, listener: unknown): this {
        return this.#addNodeListener(type, listener, true);
    }
    #removeNodeListener(name: string, entry: NodeListener): void {
        const entries = MapPrototypeGet(this.#nodeListeners, name);
        const index = entries === undefined ? -1 : ArrayPrototypeIndexOf(entries, entry);
        if (index === -1) return;
        ArrayPrototypeSplice(entries!, index, 1);
        if (entries!.length === 0) MapPrototypeDelete(this.#nodeListeners, name);
        this.removeEventListener(name, entry.wrapper);
    }
    // Like EventEmitter, this removes the most recently added match.
    removeListener(type: unknown, listener: unknown): this {
        const name = String(type);
        const entries = MapPrototypeGet(this.#nodeListeners, name);
        if (entries === undefined) return this;
        for (let index = entries.length - 1; index >= 0; index--) {
            if (entries[index].listener === listener) {
                this.#removeNodeListener(name, entries[index]);
                break;
            }
        }
        return this;
    }
    off(type: unknown, listener: unknown): this {
        return this.removeListener(type, listener);
    }
    // Like Node, this removes listeners added with addEventListener() as well. Event
    // handler attributes such as onmessage stay.
    removeAllListeners(type?: unknown): this {
        const { listeners, handlers } = targetState(this);
        if (listeners === null) return this;
        const names: string[] = [];
        if (type === undefined) {
            for (const [name] of listeners) ArrayPrototypePush(names, name);
        } else {
            ArrayPrototypePush(names, String(type));
        }
        for (const name of names) {
            const list = MapPrototypeGet(listeners, name);
            if (list === undefined) continue;
            const handler = handlers === null ? undefined : MapPrototypeGet(handlers, name);
            for (const listener of ArrayPrototypeSlice(list)) {
                if (listener.removed || listener === handler?.listener) continue;
                this.removeEventListener(name, listener.callback, { capture: listener.capture });
            }
            MapPrototypeDelete(this.#nodeListeners, name);
        }
        return this;
    }
    // Like Node, event listeners receive `value` as the data of a message event, or as the
    // detail of a CustomEvent for other types.
    emit(type: unknown, value?: unknown): boolean {
        const name = String(type);
        const listened = this.listenerCount(name) > 0;
        const event =
            name === 'message' || name === 'messageerror'
                ? new MessageEvent(name, { data: value })
                : new CustomEvent(name, { detail: value });
        WeakMapPrototypeSet(nodeValues, event, value);
        this.dispatchEvent(event);
        return listened;
    }
    listenerCount(type: unknown): number {
        const { listeners } = targetState(this);
        const list = listeners === null ? undefined : MapPrototypeGet(listeners, String(type));
        if (list === undefined) return 0;
        let count = 0;
        for (const listener of list) {
            if (!listener.removed) count++;
        }
        return count;
    }
    eventNames(): string[] {
        const { listeners } = targetState(this);
        const names: string[] = [];
        if (listeners === null) return names;
        MapPrototypeForEach(listeners, (_entries: unknown, name: string) => {
            if (this.listenerCount(name) > 0) ArrayPrototypePush(names, name);
        });
        return names;
    }
    setMaxListeners(count: unknown): this {
        const value = Number(count);
        if (NumberIsNaN(value) || value < 0) {
            throw new RangeError(
                'The value of "n" is out of range. It must be a non-negative number.',
            );
        }
        this.#maxListeners = value;
        return this;
    }
    getMaxListeners(): number {
        return this.#maxListeners;
    }
}

const portToken = ObjectFreeze({});
// Assigned by the static blocks of the classes, which can read their receivers.
let receiverOfPort: (value: object) => Receiver | undefined;
let receiverOfBroadcastChannel: (value: object) => Receiver | undefined;
export class MessagePort extends NodeEventTarget {
    #receiver: Receiver;
    // Whether the port has message listeners, which keep it referenced as in Node.
    #listening = false;
    constructor(token?: object, id?: number) {
        super();
        if (token !== portToken || id === undefined) throw new TypeError('Illegal constructor');
        workerRef(id, false);
        WeakMapPrototypeSet(portIds, this, id);
        this.#receiver = new Receiver(
            id,
            (packet) => {
                dispatchMessage(this, packet);
                // A once listener may have been the last one.
                this.#updateListening();
            },
            () => fireTrustedEvent(this, new Event('close')),
        );
    }
    static {
        receiverOfPort = (value) => (#receiver in value ? value.#receiver : undefined);
    }
    // Like Node, adding the first message listener refs and starts the port, and removing
    // the last one unrefs it.
    #updateListening() {
        const listening = this.listenerCount('message') > 0;
        if (listening === this.#listening) return;
        this.#listening = listening;
        if (listening) {
            this.#receiver.ref(true);
            this.#receiver.start();
        } else {
            this.#receiver.ref(false);
        }
    }
    addEventListener(type: unknown, _callback: unknown, _options: unknown = undefined) {
        ReflectApply(addEventListener, this, arguments);
        if (String(type) === 'message') this.#updateListening();
    }
    removeEventListener(type: unknown, _callback: unknown, _options: unknown = undefined) {
        ReflectApply(removeEventListener, this, arguments);
        if (String(type) === 'message') this.#updateListening();
    }
    postMessage(message: unknown, options?: unknown) {
        requiredArguments(arguments.length, 1, "Failed to execute 'postMessage' on 'MessagePort'");
        this.#receiver.send(message, options);
    }
    start() {
        this.#receiver.start();
    }
    close() {
        this.#receiver.close();
    }
    // Node's MessagePort methods. Like a libuv handle, a referenced port keeps the
    // event loop alive, even without listeners.
    ref() {
        this.#receiver.ref(true);
    }
    unref() {
        this.#receiver.ref(false);
    }
    hasRef() {
        return this.#receiver.referenced;
    }
    get onmessage() {
        return getEventHandler(this, 'message');
    }
    set onmessage(value: unknown) {
        setEventHandler(this, 'message', value);
        this.#receiver.start();
        this.#updateListening();
    }
    get onmessageerror() {
        return getEventHandler(this, 'messageerror');
    }
    set onmessageerror(value: unknown) {
        setEventHandler(this, 'messageerror', value);
    }
}

// The port of Node's worker_threads.parentPort, and ports that other runtimes transfer.
export function createMessagePort(id: number): MessagePort {
    return new MessagePort(portToken, id);
}

workerRegisterPorts(portIds, createMessagePort, detachMessagePort);

// Node's receiveMessageOnPort().
export function receiveMessage(port: unknown): { message: unknown } | undefined {
    if (typeof port !== 'object' || port === null) return undefined;
    const receiver = receiverOfPort(port) ?? receiverOfBroadcastChannel(port);
    if (receiver === undefined) return undefined;
    const packet = receiver.take();
    if (packet?.kind === 'message') return { message: packet.value };
    return undefined;
}

export class MessageChannel {
    #port1: MessagePort;
    #port2: MessagePort;
    constructor() {
        const ports = workerChannel();
        const a = ports[0];
        const b = ports[1];
        this.#port1 = new MessagePort(portToken, a);
        this.#port2 = new MessagePort(portToken, b);
    }
    get port1() {
        return this.#port1;
    }
    get port2() {
        return this.#port2;
    }
}
export class BroadcastChannel extends EventTarget {
    #name: string;
    #receiver: Receiver;
    constructor(name: unknown) {
        super();
        requiredArguments(arguments.length, 1, "Failed to construct 'BroadcastChannel'");
        this.#name = String(name);
        this.#receiver = new Receiver(workerBroadcast(this.#name), (packet) =>
            dispatchMessage(this, packet),
        );
        this.#receiver.start();
    }
    static {
        receiverOfBroadcastChannel = (value) => (#receiver in value ? value.#receiver : undefined);
    }
    get name() {
        return this.#name;
    }
    // Node's methods. An open channel keeps the event loop alive until it is unref'ed.
    ref(): this {
        this.#receiver.ref(true);
        return this;
    }
    unref(): this {
        this.#receiver.ref(false);
        return this;
    }
    postMessage(message: unknown) {
        requiredArguments(
            arguments.length,
            1,
            "Failed to execute 'postMessage' on 'BroadcastChannel'",
        );
        if (this.#receiver.closed)
            throw new DOMException('BroadcastChannel is closed', 'InvalidStateError');
        this.#receiver.send(message);
    }
    close() {
        this.#receiver.close();
    }
    get onmessage() {
        return getEventHandler(this, 'message');
    }
    set onmessage(value: unknown) {
        setEventHandler(this, 'message', value);
    }
    get onmessageerror() {
        return getEventHandler(this, 'messageerror');
    }
    set onmessageerror(value: unknown) {
        setEventHandler(this, 'messageerror', value);
    }
}
export class Worker extends EventTarget {
    #receiver: Receiver;
    #terminated = false;
    constructor(scriptURL: unknown, options: any = undefined) {
        super();
        requiredArguments(arguments.length, 1, "Failed to construct 'Worker'");
        const entry = String(scriptURL);
        const type = String(options?.type ?? 'classic');
        if (type !== 'module' && type !== 'classic') throw new TypeError('Invalid Worker type');
        // Local file paths and file URLs only; Tuki has no remote script loader.
        if (
            RegExpPrototypeExec(/^[a-zA-Z][a-zA-Z0-9+.-]*:/, entry) !== null &&
            RegExpPrototypeExec(/^file:/i, entry) === null &&
            RegExpPrototypeExec(/^[a-zA-Z]:[\\/]/, entry) === null
        )
            throw new DOMException('Only local worker scripts are supported', 'NotSupportedError');
        const spawned = workerSpawnWeb(
            entry,
            String(options?.name ?? ''),
            type === 'classic',
            primordials.JSONStringify(options?.unstable_permissions),
        );
        const id = spawned[0];
        this.#receiver = new Receiver(id, (packet) => {
            if (packet.kind === 'exit') {
                this.#receiver.close();
                return;
            }
            if (this.#terminated) return;
            if (packet.kind === 'error') {
                fireTrustedEvent(
                    this,
                    new ErrorEvent('error', { message: packet.value, cancelable: true }),
                );
            } else dispatchMessage(this, packet);
        });
        this.#receiver.start();
    }
    postMessage(message: unknown, options?: unknown) {
        requiredArguments(arguments.length, 1, "Failed to execute 'postMessage' on 'Worker'");
        if (!this.#terminated) this.#receiver.send(message, options);
    }
    terminate(): void {
        if (this.#terminated) return;
        this.#terminated = true;
        this.#receiver.terminate();
    }
    get onmessage() {
        return getEventHandler(this, 'message');
    }
    set onmessage(value: unknown) {
        setEventHandler(this, 'message', value);
    }
    get onmessageerror() {
        return getEventHandler(this, 'messageerror');
    }
    set onmessageerror(value: unknown) {
        setEventHandler(this, 'messageerror', value);
    }
    get onerror() {
        return getEventHandler(this, 'error');
    }
    set onerror(value: unknown) {
        setEventHandler(this, 'error', value);
    }
}
defineInterface(ErrorEvent.prototype, 'ErrorEvent', [
    'message',
    'filename',
    'lineno',
    'colno',
    'error',
]);
defineInterface(MessagePort.prototype, 'MessagePort', [
    'postMessage',
    'start',
    'close',
    'onmessage',
    'onmessageerror',
]);
defineInterface(MessageChannel.prototype, 'MessageChannel', ['port1', 'port2']);
defineInterface(BroadcastChannel.prototype, 'BroadcastChannel', [
    'name',
    'postMessage',
    'close',
    'onmessage',
    'onmessageerror',
]);
defineInterface(Worker.prototype, 'Worker', [
    'postMessage',
    'terminate',
    'onmessage',
    'onmessageerror',
    'onerror',
]);

export function installWorkerGlobal(id: number) {
    const target = globalThis as unknown as EventTarget;
    registerGlobalEventTarget(target);
    const receiver = new Receiver(id, (packet) => dispatchMessage(target, packet));
    let closing = false;
    defineGlobal('self', globalThis);
    defineGlobal('postMessage', function postMessage(message: unknown, options?: unknown) {
        requiredArguments(arguments.length, 1, "Failed to execute 'postMessage'");
        if (!closing) receiver.send(message, options);
    });
    defineGlobal('close', function close() {
        if (closing) return;
        closing = true;
        queueMicrotask(() => workerScopeClose());
    });
    defineGlobal('addEventListener', (...args: any[]) =>
        ReflectApply(addEventListener, target, args),
    );
    defineGlobal('removeEventListener', (...args: any[]) =>
        ReflectApply(removeEventListener, target, args),
    );
    defineGlobal('dispatchEvent', (event: Event) => ReflectApply(dispatchEvent, target, [event]));
    for (const type of ['message', 'messageerror', 'error']) {
        ObjectDefineProperty(globalThis, 'on' + type, {
            configurable: true,
            enumerable: true,
            get: () => getEventHandler(target, type),
            set: (value: unknown) => setEventHandler(target, type, value),
        });
    }
    receiver.start();
}
