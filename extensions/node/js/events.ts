import { primordials } from 'tuki:core/primordials';
import {
    codedError,
    invalidArgType,
    outOfRange,
    validateFunction,
    validateString,
} from 'tuki:node/errors';
import { queueNextTick } from 'tuki:node/ops';
import { queueMicrotask } from 'tuki:core/microtasks';
import { isAbortSignal, isEventTarget, signalState, targetState } from 'tuki:events/interfaces';
import { addAbortListenerToSignal, removeAbortListenerFromSignal } from 'tuki:events/algorithms';
import { activeDomain, domainsEnabled } from 'tuki:node/domain-context';
import { inspect } from 'tuki:node/inspect';
import { emitWarning } from 'tuki:node/warnings';
import { AsyncResource } from 'node:async_hooks';

const {
    ArrayPrototypePush,
    ArrayPrototypeSlice,
    ArrayPrototypeSplice,
    ArrayPrototypeUnshift,
    ArrayPrototypeShift,
    MapPrototypeGet,
    ObjectCreate,
    ObjectDefineProperty,
    ObjectAssign,
    SymbolDispose,
    ReflectOwnKeys,
    ReflectApply,
    FunctionPrototypeCall,
    SymbolFor,
    Symbol,
    SymbolAsyncIterator,
    Promise: PromiseCtor,
    PromiseResolve,
    PromiseReject,
    PromisePrototypeThen,
    NumberIsNaN,
    String,
    Error,
} = primordials;

export const errorMonitor = Symbol('events.errorMonitor');
export const captureRejectionSymbol = SymbolFor('nodejs.rejection');

let defaultMaxListeners = 10;
let captureRejections = false;

function validateListener(listener: unknown): asserts listener is Function {
    if (typeof listener !== 'function')
        throw invalidArgType('listener', 'of type function', listener);
}

function validateMax(n: number) {
    if (typeof n !== 'number') throw invalidArgType('n', 'of type number', n);
    if (n < 0 || NumberIsNaN(n)) throw outOfRange('n', '>= 0', n);
}

const capture = Symbol('captureRejections');

interface Listener extends Function {
    listener?: Function;
}

interface ListenerArray extends Array<Listener> {
    warned?: boolean;
}

export interface EventEmitter {
    addListener(name: string | symbol, listener: (...args: any[]) => void): this;
    on(name: string | symbol, listener: (...args: any[]) => void): this;
    once(name: string | symbol, listener: (...args: any[]) => void): this;
    prependListener(name: string | symbol, listener: (...args: any[]) => void): this;
    prependOnceListener(name: string | symbol, listener: (...args: any[]) => void): this;
    removeListener(name: string | symbol, listener: (...args: any[]) => void): this;
    off(name: string | symbol, listener: (...args: any[]) => void): this;
    removeAllListeners(name?: string | symbol): this;
    emit(name: string | symbol, ...args: any[]): boolean;
    listenerCount(name: string | symbol, listener?: Function): number;
    listeners(name: string | symbol): Function[];
    rawListeners(name: string | symbol): Function[];
    eventNames(): (string | symbol)[];
    setMaxListeners(count: number): this;
    getMaxListeners(): number;
}

export interface EventEmitterAsyncResourceOptions {
    captureRejections?: boolean;
    name?: string;
    triggerAsyncId?: number;
    requireManualDestroy?: boolean;
}

const EventEmitterConstructor = EventEmitter as unknown as new (options?: {
    captureRejections?: boolean;
}) => EventEmitter;

export function EventEmitter(this: any, options?: { captureRejections?: boolean }) {
    if (this === undefined) return new (EventEmitter as any)(options);
    this._events = ObjectCreate(null);
    this._eventsCount = 0;
    this._maxListeners = undefined;
    this[capture] = options?.captureRejections ?? captureRejections;
    if (domainsEnabled()) this.domain = activeDomain();
}

class EventEmitterReferencingAsyncResource extends AsyncResource {
    #eventEmitter: EventEmitterAsyncResource;

    constructor(
        emitter: EventEmitterAsyncResource,
        name: string,
        options?: EventEmitterAsyncResourceOptions,
    ) {
        super(name, options);
        this.#eventEmitter = emitter;
    }

    get eventEmitter(): EventEmitterAsyncResource {
        return this.#eventEmitter;
    }
}

export class EventEmitterAsyncResource extends EventEmitterConstructor {
    #asyncResource: EventEmitterReferencingAsyncResource;

    constructor(input?: EventEmitterAsyncResourceOptions | string) {
        let name: string;
        let options: EventEmitterAsyncResourceOptions | undefined;
        if (typeof input === 'string') {
            name = input;
        } else {
            options = input;
            if (new.target === EventEmitterAsyncResource) {
                validateString(options?.name, 'options.name');
            }
            name = options?.name || new.target.name;
        }
        super(options);

        this.#asyncResource = new EventEmitterReferencingAsyncResource(this, name, options);
    }

    emit(name: string | symbol, ...args: any[]): boolean {
        const resource = this.#asyncResource;
        ArrayPrototypeUnshift(args, super.emit, this, name);
        return ReflectApply(resource.runInAsyncScope, resource, args);
    }

    emitDestroy(): void {
        this.#asyncResource.emitDestroy();
    }

    get asyncId(): number {
        return this.#asyncResource.asyncId();
    }

    get triggerAsyncId(): number {
        return this.#asyncResource.triggerAsyncId();
    }

    get asyncResource(): EventEmitterReferencingAsyncResource {
        return this.#asyncResource;
    }
}

function events(emitter: any) {
    if (emitter._events === undefined) {
        emitter._events = ObjectCreate(null);
        emitter._eventsCount = 0;
    }
    return emitter._events;
}

function original(listener: Listener): Function {
    return listener.listener ?? listener;
}

function warnMaxListenersExceeded(
    emitter: any,
    name: string | symbol,
    listeners: ListenerArray,
): void {
    const max = emitter._maxListeners === undefined ? defaultMaxListeners : emitter._maxListeners;

    if (max <= 0 || listeners.length <= max || listeners.warned) return;

    ObjectDefineProperty(listeners, 'warned', {
        value: true,
        configurable: true,
        writable: true,
        enumerable: true,
    });

    const warning = new Error(
        `Possible EventEmitter memory leak detected. ${listeners.length} ${String(name)} listeners added to ${inspect(emitter, { depth: -1 })}. MaxListeners is ${max}. Use emitter.setMaxListeners() to increase limit`,
    ) as Error & {
        name: string;
        emitter: object;
        type: string | symbol;
        count: number;
    };

    ObjectDefineProperty(warning, 'name', {
        value: 'MaxListenersExceededWarning',
        configurable: true,
        writable: true,
        enumerable: true,
    });
    ObjectDefineProperty(warning, 'emitter', {
        value: emitter,
        configurable: true,
        writable: true,
        enumerable: true,
    });
    ObjectDefineProperty(warning, 'type', {
        value: name,
        configurable: true,
        writable: true,
        enumerable: true,
    });
    ObjectDefineProperty(warning, 'count', {
        value: listeners.length,
        configurable: true,
        writable: true,
        enumerable: true,
    });

    emitWarning(warning);
}

function add(emitter: any, name: string | symbol, listener: Listener, prepend: boolean) {
    validateListener(listener);
    const table = events(emitter);
    if (table.newListener !== undefined) emitter.emit('newListener', name, original(listener));
    const current = events(emitter);
    const existing = current[name];
    if (existing === undefined) {
        current[name] = listener;
        emitter._eventsCount++;
    } else if (typeof existing === 'function') {
        const listeners: ListenerArray = prepend ? [listener, existing] : [existing, listener];
        current[name] = listeners;
        warnMaxListenersExceeded(emitter, name, listeners);
    } else if (prepend) {
        ArrayPrototypeUnshift(existing, listener);
        warnMaxListenersExceeded(emitter, name, existing);
    } else {
        ArrayPrototypePush(existing, listener);
        warnMaxListenersExceeded(emitter, name, existing);
    }
    return emitter;
}

function onceWrapper(emitter: any, name: string | symbol, listener: Function): Listener {
    let fired = false;
    const wrapped = function onceWrapper(...args: unknown[]) {
        if (fired) return;
        fired = true;
        emitter.removeListener(name, wrapped);
        return ReflectApply(listener, emitter, args);
    } as Listener;
    wrapped.listener = listener;
    return wrapped;
}

// Calls a listener with exactly the emitted arguments. With one or two arguments, a direct
// call is cheaper in LibJS than building an argument list from an array.
function callListener(emitter: any, handler: Listener, args: unknown[]): unknown {
    switch (args.length) {
        case 1:
            return FunctionPrototypeCall(handler, emitter, args[0]);
        case 2:
            return FunctionPrototypeCall(handler, emitter, args[0], args[1]);
        default:
            return ReflectApply(handler, emitter, args);
    }
}

function emitTo(emitter: any, name: string | symbol, handler: Listener, args: unknown[]) {
    const result = callListener(emitter, handler, args);
    // Most listeners return undefined, so check the result before the capture option,
    // like Node does.
    if (
        result !== undefined &&
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        emitter[capture]
    ) {
        PromisePrototypeThen(PromiseResolve(result), undefined, (error) => {
            queueNextTick(() => {
                if (typeof emitter[captureRejectionSymbol] === 'function') {
                    ReflectApply(emitter[captureRejectionSymbol], emitter, [error, name, ...args]);
                } else {
                    const previous = emitter[capture];
                    emitter[capture] = false;
                    try {
                        emitter.emit('error', error);
                    } finally {
                        emitter[capture] = previous;
                    }
                }
            });
        });
    }
}

const prototype = EventEmitter.prototype;
prototype.addListener = function addListener(name, listener) {
    return add(this, name, listener, false);
};
prototype.on = prototype.addListener;
prototype.prependListener = function prependListener(name, listener) {
    return add(this, name, listener, true);
};
prototype.once = function once(name, listener) {
    validateListener(listener);
    return this.on(name, onceWrapper(this, name, listener));
};
prototype.prependOnceListener = function prependOnceListener(name, listener) {
    validateListener(listener);
    return this.prependListener(name, onceWrapper(this, name, listener));
};
prototype.emit = function emit(name, ...args) {
    const domain = domainsEnabled() ? this.domain : null;
    if (domain && name === 'error' && events(this)[name] === undefined) {
        const error = args[0] ?? new Error('Unhandled error.');
        if (error !== null && typeof error === 'object') {
            try {
                error.domainEmitter = this;
                error.domain = domain;
                error.domainThrown = false;
            } catch {
                /* Preserve frozen errors. */
            }
        }
        if (events(this)[errorMonitor] !== undefined) this.emit(errorMonitor, ...args);
        return domain.emit('error', error);
    }
    if (domain && domain !== activeDomain()) {
        domain.enter();
        const result = emitInternal(this, name, args);
        domain.exit();
        return result;
    }
    return emitInternal(this, name, args);
};
// Takes the rest argument array of emit() itself, so listeners share it without a copy.
function emitInternal(emitter: any, name: string | symbol, args: unknown[]): boolean {
    let table = events(emitter);
    if (name === 'error' && table[errorMonitor] !== undefined) {
        emitter.emit(errorMonitor, ...args);
        table = events(emitter);
    }
    const handler = table[name];
    if (handler === undefined) {
        if (name === 'error') {
            const value = args[0];
            if (
                primordials.ErrorIsError
                    ? primordials.ErrorIsError(value)
                    : primordials.FunctionPrototypeSymbolHasInstance(Error, value)
            )
                throw value;
            const error = codedError(Error, 'ERR_UNHANDLED_ERROR', 'Unhandled error.') as Error & {
                context: unknown;
            };
            error.context = value;
            throw error;
        }
        return false;
    }
    if (typeof handler === 'function') emitTo(emitter, name, handler, args);
    else {
        const snapshot = ArrayPrototypeSlice(handler);
        for (let i = 0; i < snapshot.length; i++) emitTo(emitter, name, snapshot[i], args);
    }
    return true;
}
prototype.removeListener = function removeListener(name, listener) {
    validateListener(listener);
    const table = events(this);
    const current = table[name];
    if (current === undefined) return this;
    let removed;
    if (typeof current === 'function') {
        if (current !== listener && current.listener !== listener) return this;
        removed = current;
        delete table[name];
        this._eventsCount--;
    } else {
        let i = current.length - 1;
        while (i >= 0 && current[i] !== listener && current[i].listener !== listener) i--;
        if (i < 0) return this;
        removed = current[i];
        ArrayPrototypeSplice(current, i, 1);
        if (current.length === 1) table[name] = current[0];
    }
    if (table.removeListener !== undefined) this.emit('removeListener', name, original(removed));
    return this;
};
prototype.off = prototype.removeListener;
prototype.removeAllListeners = function removeAllListeners(name?) {
    const table = events(this);
    if (table.removeListener === undefined) {
        if (arguments.length === 0) {
            this._events = ObjectCreate(null);
            this._eventsCount = 0;
        } else if (table[name] !== undefined) {
            delete table[name];
            this._eventsCount--;
        }
    } else if (arguments.length === 0) {
        const keys = ReflectOwnKeys(table);
        for (let i = 0; i < keys.length; i++)
            if (keys[i] !== 'removeListener') this.removeAllListeners(keys[i]);
        this.removeAllListeners('removeListener');
    } else {
        const list = this.rawListeners(name);
        for (let i = list.length - 1; i >= 0; i--) this.removeListener(name, list[i]);
    }
    return this;
};
prototype.rawListeners = function rawListeners(name) {
    const handler = events(this)[name];
    return handler === undefined
        ? []
        : typeof handler === 'function'
          ? [handler]
          : ArrayPrototypeSlice(handler);
};
prototype.listeners = function listeners(name) {
    const list = this.rawListeners(name);
    for (let i = 0; i < list.length; i++) list[i] = original(list[i]);
    return list;
};
prototype.listenerCount = function listenerCount(name, listener?) {
    const handler = events(this)[name];
    if (handler === undefined) return 0;
    if (typeof handler === 'function')
        return listener === undefined || original(handler) === listener ? 1 : 0;
    if (listener === undefined) return handler.length;
    let count = 0;
    for (let i = 0; i < handler.length; i++) if (original(handler[i]) === listener) count++;
    return count;
};
prototype.eventNames = function eventNames() {
    return ReflectOwnKeys(events(this));
};
prototype.setMaxListeners = function setMaxListeners(n) {
    validateMax(n);
    this._maxListeners = n;
    return this;
};
prototype.getMaxListeners = function getMaxListeners() {
    return this._maxListeners ?? defaultMaxListeners;
};

// Listeners currently registered on an EventTarget for one event type.
function targetListeners(target: object, name: string | symbol) {
    const { listeners } = targetState(target);
    const list = listeners === null ? undefined : MapPrototypeGet(listeners, name as string);
    const result: object[] = [];

    if (list !== undefined) {
        for (let index = 0; index < list.length; index++) {
            if (!list[index].removed) {
                ArrayPrototypePush(result, list[index].callback);
            }
        }
    }

    return result;
}

export function listenerCount(emitter: any, name: string | symbol): number {
    if (typeof emitter?.listenerCount === 'function') {
        return emitter.listenerCount(name);
    }

    if (isEventTarget(emitter)) {
        return targetListeners(emitter, name).length;
    }

    throw invalidArgType('emitter', 'an instance of EventEmitter or EventTarget', emitter);
}
export function getEventListeners(emitter: any, name: string | symbol): Function[] {
    if (typeof emitter?.listeners === 'function') {
        return emitter.listeners(name);
    }

    if (isEventTarget(emitter)) {
        return targetListeners(emitter, name) as Function[];
    }

    throw invalidArgType('emitter', 'an instance of EventEmitter or EventTarget', emitter);
}
export function getMaxListeners(emitter: any): number {
    return emitter.getMaxListeners();
}
export function setMaxListeners(n = 10, ...emitters: any[]): void {
    validateMax(n);
    if (emitters.length === 0) defaultMaxListeners = n;
    else for (let i = 0; i < emitters.length; i++) emitters[i].setMaxListeners(n);
}

export function addAbortListener(signal: unknown, listener: unknown) {
    if (!isAbortSignal(signal)) {
        throw invalidArgType('signal', 'an instance of AbortSignal', signal);
    }
    validateFunction(listener, 'listener');

    let removeEventListener: (() => void) | undefined;
    if (signalState(signal).aborted) {
        // Node 24 queues a no-argument callback for an already-aborted signal.
        queueMicrotask(() => ReflectApply(listener, undefined, []));
    } else {
        addAbortListenerToSignal(signal, listener);
        removeEventListener = () => removeAbortListenerFromSignal(signal, listener);
    }

    const disposable = ObjectCreate(null) as { [Symbol.dispose]?: () => void };
    if (SymbolDispose !== undefined) {
        ObjectDefineProperty(disposable, SymbolDispose, {
            value() {
                removeEventListener?.();
            },
            enumerable: true,
            configurable: true,
            writable: true,
        });
    }
    return disposable;
}

function abortError(signal: AbortSignal) {
    const error = codedError(Error, 'ABORT_ERR', 'The operation was aborted') as Error & {
        cause: unknown;
    };
    error.name = 'AbortError';
    error.cause = signal.reason;
    return error;
}

// Like Node, these accept any object with `on` or `addEventListener`. Wrappers such as
// tinypool's workers forward `on` and `once` without implementing `removeListener`.
function addAgnosticListener(emitter: any, name: any, listener: Function, once = false): void {
    if (typeof emitter.on === 'function') {
        if (once) emitter.once(name, listener);
        else emitter.on(name, listener);
    } else if (typeof emitter.addEventListener === 'function') {
        emitter.addEventListener(name, listener, once ? { once: true } : undefined);
    } else {
        throw invalidArgType('emitter', 'an EventEmitter or EventTarget', emitter);
    }
}
function removeAgnosticListener(emitter: any, name: any, listener: Function): void {
    if (typeof emitter.removeListener === 'function') {
        emitter.removeListener(name, listener);
    } else if (typeof emitter.removeEventListener === 'function') {
        emitter.removeEventListener(name, listener);
    } else {
        throw invalidArgType('emitter', 'an EventEmitter or EventTarget', emitter);
    }
}

export function once(
    emitter: any,
    name: string | symbol,
    options?: { signal?: AbortSignal },
): Promise<unknown[]> {
    return new PromiseCtor((resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) {
            reject(abortError(signal));
            return;
        }
        // EventTargets have no 'error' event semantics, so only emitters with `once` get
        // an error listener, as in Node.
        const watchErrors = name !== 'error' && typeof emitter.once === 'function';
        function listener(...args: unknown[]) {
            if (watchErrors && typeof emitter.removeListener === 'function') {
                emitter.removeListener('error', error);
            }
            signal?.removeEventListener('abort', aborted);
            resolve(args);
        }
        function error(reason: unknown) {
            removeAgnosticListener(emitter, name, listener);
            signal?.removeEventListener('abort', aborted);
            reject(reason);
        }
        function aborted() {
            removeAgnosticListener(emitter, name, listener);
            if (watchErrors) removeAgnosticListener(emitter, 'error', error);
            reject(abortError(signal!));
        }
        addAgnosticListener(emitter, name, listener, true);
        if (watchErrors) emitter.once('error', error);
        signal?.addEventListener('abort', aborted, { once: true });
    });
}

export function on(
    emitter: any,
    name: string | symbol,
    options?: { signal?: AbortSignal; close?: (string | symbol)[] },
) {
    const values: unknown[][] = [];
    const waiting: { resolve: Function; reject: Function }[] = [];
    const signal = options?.signal;
    const close = options?.close ?? [];
    let ended = false;
    let failed = false;
    let failure: unknown;
    const node = typeof emitter.on === 'function';
    const addListener = (event, listener) => addAgnosticListener(emitter, event, listener);
    const removeListener = (event, listener) => removeAgnosticListener(emitter, event, listener);
    function listener(...args: unknown[]) {
        if (waiting.length) ArrayPrototypeShift(waiting).resolve({ value: args, done: false });
        else ArrayPrototypePush(values, args);
    }
    function finish() {
        if (ended) return;
        ended = true;
        removeListener(name, listener);
        if (node && name !== 'error') removeListener('error', error);
        for (let i = 0; i < close.length; i++) removeListener(close[i], finish);
        signal?.removeEventListener('abort', aborted);
        while (waiting.length)
            ArrayPrototypeShift(waiting).resolve({ value: undefined, done: true });
    }
    function error(reason: unknown) {
        failed = true;
        failure = reason;
        if (waiting.length) {
            ArrayPrototypeShift(waiting).reject(reason);
            failed = false;
        }
        finish();
    }
    function aborted() {
        error(abortError(signal!));
    }
    if (signal?.aborted) throw abortError(signal);
    addListener(name, listener);
    if (node && name !== 'error') addListener('error', error);
    for (let i = 0; i < close.length; i++) addListener(close[i], finish);
    signal?.addEventListener('abort', aborted, { once: true });
    return {
        next() {
            if (values.length)
                return PromiseResolve({ value: ArrayPrototypeShift(values), done: false });
            if (failed) {
                failed = false;
                return PromiseReject(failure);
            }
            if (ended) return PromiseResolve({ value: undefined, done: true });
            return new PromiseCtor((resolve, reject) =>
                ArrayPrototypePush(waiting, { resolve, reject }),
            );
        },
        return() {
            finish();
            values.length = 0;
            return PromiseResolve({ value: undefined, done: true });
        },
        throw(reason: unknown) {
            error(reason);
            return PromiseReject(reason);
        },
        [SymbolAsyncIterator]() {
            return this;
        },
    };
}

ObjectAssign(EventEmitter, {
    EventEmitter,
    EventEmitterAsyncResource,
    addAbortListener,
    once,
    on,
    listenerCount,
    getEventListeners,
    getMaxListeners,
    setMaxListeners,
    errorMonitor,
    captureRejectionSymbol,
});
ObjectDefineProperty(EventEmitter, 'defaultMaxListeners', {
    get() {
        return defaultMaxListeners;
    },
    set(value) {
        validateMax(value);
        defaultMaxListeners = value;
    },
    enumerable: true,
    configurable: true,
});
ObjectDefineProperty(EventEmitter, 'captureRejections', {
    get() {
        return captureRejections;
    },
    set(value) {
        if (typeof value !== 'boolean') throw invalidArgType('value', 'of type boolean', value);
        captureRejections = value;
    },
    enumerable: true,
    configurable: true,
});
export { defaultMaxListeners, captureRejections };
export default EventEmitter;
