import { primordials } from 'tuki:core/primordials';
import { capture, inContext } from 'tuki:core/async_context';
import type { Context } from 'tuki:core/async_context';
import process, { installProcessIpc, closeProcessIpc } from 'tuki:node/process-core';
import { bufferFrom, bufferToString, fromBytes } from 'tuki:node/buffer';
import {
    ipcRead,
    ipcSend,
    ipcClose,
    ipcRef,
    ipcSerialize,
    ipcDeserialize,
} from 'tuki:node-stream/ops';
import { initializeClusterWorker } from 'tuki:node-stream/cluster-worker';
import { queueNextTick } from 'tuki:node/ops';
import { codedError, invalidArgType } from 'tuki:node/errors';

const {
    JSONStringify,
    JSONParse,
    PromiseResolve,
    PromisePrototypeThen,
    Error,
    TypeError,
    StringPrototypeStartsWith,
    ReflectApply,
    TypedArrayByteLength,
} = primordials;
function noop() {}
function closedError() {
    return codedError(Error, 'ERR_IPC_CHANNEL_CLOSED', 'Channel closed');
}

export class Channel {
    #handle: unknown;
    #owner: any;
    #onClose: () => void;
    #beforeDisconnect: () => void;
    #tail: Promise<unknown> = PromiseResolve(undefined);
    #connected = true;
    #closed = false;
    #queued = 0;
    #advanced: boolean;
    #context: Context;

    constructor(
        handle: unknown,
        owner: any,
        onClose: () => void,
        beforeDisconnect = noop,
        advanced = false,
    ) {
        this.#handle = handle;
        this.#owner = owner;
        this.#onClose = onClose;
        this.#beforeDisconnect = beforeDisconnect;
        this.#advanced = advanced;
        this.#context = capture();
    }

    get connected(): boolean {
        return this.#connected;
    }
    ref(): void {
        if (!this.#closed) ipcRef(this.#handle, true);
    }
    unref(): void {
        if (!this.#closed) ipcRef(this.#handle, false);
    }

    start(): void {
        PromisePrototypeThen(this.#read(), noop, (error) => {
            if (this.#closed) return;
            // A transport failure precedes disconnect. A clean EOF is not an error.
            try {
                if (this.#owner.listenerCount('error') > 0) this.#owner.emit('error', error);
            } finally {
                this.#finish();
            }
        });
    }

    async #read(): Promise<void> {
        while (!this.#closed) {
            const message = await ipcRead(this.#handle);
            if (message === undefined) {
                this.#finish();
                return;
            }
            const value = this.#advanced
                ? ipcDeserialize(message)
                : JSONParse(ReflectApply(bufferToString, fromBytes(message), ['utf8']));
            if (!this.#closed) {
                try {
                    const internal =
                        value !== null &&
                        typeof value === 'object' &&
                        typeof value.cmd === 'string' &&
                        value.cmd.length > 5 &&
                        StringPrototypeStartsWith(value.cmd, 'NODE_');
                    inContext(this.#context, this.#owner.emit, this.#owner, [
                        internal ? 'internalMessage' : 'message',
                        value,
                        undefined,
                    ]);
                } catch (error) {
                    queueNextTick(() => {
                        throw error;
                    });
                }
            }
        }
    }

    send(message: any, sendHandle?: any, options?: any, callback?: Function): boolean {
        if (typeof sendHandle === 'function') {
            callback = sendHandle;
            sendHandle = undefined;
        } else if (typeof options === 'function') {
            callback = options;
            options = undefined;
        }
        if (callback !== undefined && typeof callback !== 'function')
            throw invalidArgType('callback', 'of type function', callback);
        if (sendHandle != null)
            throw codedError(
                Error,
                'ERR_INVALID_HANDLE_TYPE',
                'IPC handle transfer is not supported',
            );
        if (
            message === undefined ||
            (typeof message !== 'string' &&
                typeof message !== 'number' &&
                typeof message !== 'boolean' &&
                typeof message !== 'object')
        )
            throw invalidArgType('message', 'a string, number, boolean or object', message);
        if (!this.#connected) {
            const error = closedError();
            queueNextTick(() => (callback ? callback(error) : this.#owner.emit('error', error)));
            return false;
        }
        let serialized: Uint8Array;
        if (this.#advanced) {
            serialized = ipcSerialize(message);
        } else {
            const json = JSONStringify(message);
            if (json === undefined) throw new TypeError('Message is not JSON serializable');
            serialized = bufferFrom(json, 'utf8');
        }
        const size = TypedArrayByteLength(serialized);
        if (size > 16 * 1024 * 1024) throw new primordials.RangeError('IPC message exceeds 16 MiB');
        this.#queued += size;
        const work = PromisePrototypeThen(this.#tail, () => ipcSend(this.#handle, serialized));
        this.#tail = PromisePrototypeThen(work, noop, noop);
        PromisePrototypeThen(
            work,
            () => {
                this.#queued -= size;
                if (callback) callback(null);
            },
            (error) => {
                this.#queued -= size;
                if (callback) callback(error);
                else this.#owner.emit('error', error);
            },
        );
        return this.#queued < 128 * 1024;
    }

    disconnect(): void {
        if (!this.#connected) {
            queueNextTick(() =>
                this.#owner.emit(
                    'error',
                    codedError(
                        Error,
                        'ERR_IPC_DISCONNECTED',
                        'IPC channel is already disconnected',
                    ),
                ),
            );
            return;
        }
        this.#connected = false;
        PromisePrototypeThen(
            this.#tail,
            () => this.#finish(),
            () => this.#finish(),
        );
    }

    #finish(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#context = undefined;
        this.#connected = false;
        ipcClose(this.#handle);
        this.#beforeDisconnect();
        try {
            this.#owner.emit('disconnect');
        } finally {
            this.#onClose();
        }
    }
}

export function attachParent(handle: unknown): void {
    const serialization = primordials.ObjectGetOwnPropertyDescriptor(
        process.env,
        'TUKI_IPC_SERIALIZATION',
    )?.value;
    const advanced = serialization === 'advanced';
    if (serialization !== undefined) delete process.env.TUKI_IPC_SERIALIZATION;
    const channel = new Channel(handle, process, noop, closeProcessIpc, advanced);
    installProcessIpc(channel);
    // Child IPC is initially unreferenced, as in Node. A message or disconnect
    // listener keeps the child alive. Explicit channel.ref()/unref() also work.
    process.on('newListener', (name) => {
        if (name === 'message' || name === 'disconnect') channel.ref();
    });
    process.on('removeListener', (name) => {
        if (
            (name === 'message' || name === 'disconnect') &&
            process.listenerCount('message') === 0 &&
            process.listenerCount('disconnect') === 0
        )
            channel.unref();
    });
    channel.unref();
    channel.start();
    initializeClusterWorker();
}
