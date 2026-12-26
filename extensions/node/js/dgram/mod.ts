import { primordials } from 'tuki:core/primordials';
import { capture, inContext } from 'tuki:core/async_context';
import type { Context } from 'tuki:core/async_context';
import { EventEmitter } from 'node:events';
import { bufferFrom, bufferConcat } from 'tuki:node/buffer';
import { codedError, invalidArgType } from 'tuki:node/errors';
import { queueNextTick } from 'tuki:node/ops';
import { dgramError } from 'tuki:node-dgram/ops';
import * as udp from 'tuki:udp/private';

const {
    Error,
    TypeError,
    RangeError,
    ArrayIsArray,
    Number,
    NumberIsInteger,
    PromiseResolve,
    PromiseWithResolvers,
    PromisePrototypeThen,
    ReflectApply,
    String,
    TypedArrayTag,
    Uint8Array,
    ArrayBufferIsView,
    ArrayPrototypePop,
    ArrayPrototypeShift,
    TypedArrayBuffer,
    TypedArrayByteOffset,
    TypedArrayByteLength,
} = primordials;
const Emitter = EventEmitter as any;
const noop = () => {};
function fail(code: string, message: string) {
    return codedError(Error, code, message);
}
function badSocket() {
    return fail('ERR_SOCKET_DGRAM_NOT_RUNNING', 'Not running');
}
function port(value: any, zero = false) {
    if (
        (typeof value !== 'number' && typeof value !== 'string') ||
        value === '' ||
        !NumberIsInteger(Number(value)) ||
        Number(value) < (zero ? 0 : 1) ||
        Number(value) > 65535
    )
        throw codedError(RangeError, 'ERR_SOCKET_BAD_PORT', 'Invalid port: ' + String(value));
    return Number(value);
}
function systemError(error: unknown, host?: string, port?: number): any {
    if (!(error instanceof udp.TransportError)) return error;
    const info = dgramError(error.errno ?? 0, error.kind, error.syscall);
    const code = error.syscall === 'getaddrinfo' ? 'ENOTFOUND' : info.code;
    const result: any = new Error(
        error.syscall +
            ' ' +
            code +
            (host === undefined ? '' : ' ' + host + (port === undefined ? '' : ':' + port)),
    );
    result.code = code;
    result.errno = code === 'ENOTFOUND' ? -3008 : info.errno;
    result.syscall = error.syscall;
    if (host !== undefined) result.address = host;
    if (port !== undefined) result.port = port;
    return result;
}
function address(value: udp.Address) {
    return { address: value[0], family: value[2], port: value[1] };
}
function toBuffer(value: any): Uint8Array {
    if (typeof value === 'string') return bufferFrom(value);
    if (TypedArrayTag(value) === 'Uint8Array' || ArrayBufferIsView(value)) return udp.bytes(value);
    throw invalidArgType('msg', 'a string, Buffer, or ArrayBufferView', value);
}
function message(value: any): Uint8Array {
    if (!ArrayIsArray(value)) return toBuffer(value);
    const parts = [];
    for (let i = 0; i < value.length; i++) parts[i] = toBuffer(value[i]);
    return bufferConcat(parts);
}
function callback(value: any) {
    if (value !== undefined && typeof value !== 'function')
        throw invalidArgType('callback', 'of type function', value);
    return value;
}

export class Socket extends Emitter {
    type: 'udp4' | 'udp6';
    #family: number;
    #opts: any;
    #handle: unknown = null;
    #bound: Promise<void> | undefined;
    #closing = false;
    #closed = false;
    #connecting = false;
    #peer: udp.Address | undefined;
    #referenced = true;
    #context: Context;
    #tail = PromiseResolve(undefined);
    #queueSize = 0;
    #queueCount = 0;
    #abort: (() => void) | undefined;
    constructor(options: any, listener?: Function) {
        super();
        const opts = typeof options === 'string' ? { type: options } : options;
        if (opts?.type !== 'udp4' && opts?.type !== 'udp6')
            throw codedError(
                TypeError,
                'ERR_SOCKET_BAD_TYPE',
                'Bad socket type specified. Valid types are: udp4, udp6',
            );
        if (opts.lookup !== undefined && typeof opts.lookup !== 'function')
            throw invalidArgType('lookup', 'of type function', opts.lookup);
        this.type = opts.type;
        this.#family = opts.type === 'udp4' ? 4 : 6;
        this.#opts = opts;
        this.#context = capture();
        if (listener !== undefined) this.on('message', callback(listener));
        if (opts.signal !== undefined) {
            this.#abort = () => {
                if (!this.#closing && !this.#closed) this.close();
            };
            if (opts.signal.aborted) queueNextTick(this.#abort);
            else opts.signal.addEventListener('abort', this.#abort, { once: true });
        }
    }
    #check() {
        if (this.#closed || this.#closing) throw badSocket();
    }
    #running() {
        this.#check();
        if (this.#handle === null) throw badSocket();
        return this.#handle;
    }
    #defaultHost() {
        return this.#family === 4 ? '0.0.0.0' : '::';
    }
    #loopback() {
        return this.#family === 4 ? '127.0.0.1' : '::1';
    }
    async #resolve(host: string): Promise<string> {
        if (this.#opts.lookup === undefined) return host;
        const result = PromiseWithResolvers<string>();
        try {
            ReflectApply(this.#opts.lookup, undefined, [
                host,
                this.#family,
                (error: any, ip: string) => {
                    if (error) result.reject(error);
                    else result.resolve(ip);
                },
            ]);
        } catch (error) {
            result.reject(error);
        }
        return result.promise;
    }
    #ensureBound(p = 0, host = this.#defaultHost()): Promise<void> {
        if (this.#bound !== undefined) return this.#bound;
        const promise = this.#bind(p, host);
        this.#bound = promise;
        PromisePrototypeThen(promise, noop, () => {
            if (this.#bound === promise && !this.#closed) this.#bound = undefined;
        });
        return promise;
    }
    async #bind(p: number, host: string): Promise<void> {
        const ip = await this.#resolve(host);
        if (this.#closed || this.#closing) throw badSocket();
        const binding = await udp.bind({
            hostname: ip,
            port: p,
            family: this.#family,
            reuseAddr: this.#opts.reuseAddr,
            reusePort: this.#opts.reusePort,
            ipv6Only: this.#opts.ipv6Only,
            recvBufferSize: this.#opts.recvBufferSize,
            sendBufferSize: this.#opts.sendBufferSize,
        });
        const handle = binding[0];
        if (this.#closing || this.#closed) {
            udp.close(handle);
            throw badSocket();
        }
        this.#handle = handle;
        udp.ref(handle, this.#referenced);
        const task = inContext<Promise<void>>(this.#context, this.#receive, this, []);
        PromisePrototypeThen(task, noop, (error) => {
            if (!this.#closing && !this.#closed) this.emit('error', systemError(error));
        });
        this.emit('listening');
    }
    async #receive() {
        while (!this.#closing && !this.#closed) {
            let packet;
            try {
                packet = await udp.receive(this.#handle);
            } catch (error) {
                if (this.#closing || this.#closed) return;
                this.emit('error', systemError(error));
                continue;
            }
            if (packet === undefined || this.#closing || this.#closed) return;
            const bytes = packet[0];
            const info = { ...address(packet[1]), size: udp.length(bytes) };
            inContext(this.#context, this.emit, this, [
                'message',
                bufferFrom(
                    TypedArrayBuffer(bytes),
                    TypedArrayByteOffset(bytes),
                    TypedArrayByteLength(bytes),
                ),
                info,
            ]);
        }
    }
    bind(...args: any[]): this {
        this.#check();
        if (this.#bound !== undefined)
            throw fail('ERR_SOCKET_ALREADY_BOUND', 'Socket is already bound');
        const first = args[0];
        const opts = first !== null && typeof first === 'object' ? first : undefined;
        if (opts?.fd !== undefined || opts?.handle !== undefined)
            throw fail('ERR_NOT_IMPLEMENTED', 'Inherited UDP handles are not implemented');
        const p = port(
            opts ? (opts.port ?? 0) : typeof first === 'function' ? 0 : (first ?? 0),
            true,
        );
        const host = opts?.address ?? (typeof args[1] === 'string' ? args[1] : this.#defaultHost());
        if (typeof host !== 'string') throw invalidArgType('address', 'of type string', host);
        const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : undefined;
        if (cb) this.once('listening', cb);
        PromisePrototypeThen(this.#ensureBound(p, host), noop, (error) => {
            if (cb) this.removeListener('listening', cb);
            if (!this.#closing && !this.#closed) this.emit('error', systemError(error, host, p));
        });
        return this;
    }
    connect(p: number, host?: string | Function, cb?: Function): void {
        this.#check();
        if (this.#connecting || this.#peer !== undefined)
            throw fail('ERR_SOCKET_DGRAM_IS_CONNECTED', 'Already connected');
        p = port(p);
        if (typeof host === 'function') {
            cb = host;
            host = undefined;
        }
        const target = host ?? this.#loopback();
        if (typeof target !== 'string') throw invalidArgType('address', 'of type string', target);
        cb = callback(cb);
        this.#connecting = true;
        const context = capture();
        PromisePrototypeThen(
            this.#connect(p, target),
            () => {
                this.#connecting = false;
                if (this.#closed || this.#closing) return;
                this.emit('connect');
                if (cb) inContext(context, cb, this, []);
            },
            (error) => {
                this.#connecting = false;
                if (this.#closed || this.#closing) return;
                const failure = systemError(error, target, p);
                if (cb) inContext(context, cb, this, [failure]);
                else this.emit('error', failure);
            },
        );
    }
    async #connect(p: number, host: string) {
        await this.#ensureBound();
        const ip = await this.#resolve(host);
        const handle = this.#running();
        const peer = await udp.connect(handle, ip, p, this.#family);
        if (peer === undefined || this.#closing || this.#closed) throw badSocket();
        this.#peer = peer;
    }
    disconnect(): void {
        this.#check();
        if (this.#peer === undefined) throw fail('ERR_SOCKET_DGRAM_NOT_CONNECTED', 'Not connected');
        try {
            udp.disconnect(this.#running());
        } catch (error) {
            throw systemError(error);
        }
        this.#peer = undefined;
    }
    send(msg: any, ...args: any[]): void {
        this.#check();
        let bytes = message(msg);
        const cb =
            typeof args[args.length - 1] === 'function' ? ArrayPrototypePop(args) : undefined;
        let destination: number | undefined;
        let host: string | undefined;
        const connected = this.#peer !== undefined;
        // Offset/length overloads work for both connected and unconnected sockets.
        const range = connected
            ? args.length === 2
            : args.length >= 3 && typeof args[1] === 'number';
        if (range) {
            const offset = ArrayPrototypeShift(args),
                length = ArrayPrototypeShift(args);
            if (
                !NumberIsInteger(offset) ||
                !NumberIsInteger(length) ||
                offset < 0 ||
                length < 0 ||
                offset + length > udp.length(bytes)
            )
                throw codedError(
                    RangeError,
                    'ERR_BUFFER_OUT_OF_BOUNDS',
                    'Invalid offset or length',
                );
            bytes = new Uint8Array(
                TypedArrayBuffer(bytes),
                TypedArrayByteOffset(bytes) + offset,
                length,
            );
        }
        if (connected) {
            if (args.length !== 0) throw fail('ERR_SOCKET_DGRAM_IS_CONNECTED', 'Already connected');
        } else {
            destination = port(ArrayPrototypeShift(args));
            host = ArrayPrototypeShift(args) ?? this.#loopback();
            if (typeof host !== 'string') throw invalidArgType('address', 'of type string', host);
        }
        const count = udp.length(bytes);
        // Start implicit binding synchronously before queuing the first send.
        const bound = this.#ensureBound();
        // Keep the data rooted and stable until the queued send completes.
        const payload = new Uint8Array(bytes);
        const context = capture();
        this.#queueCount++;
        this.#queueSize += count;
        const work = PromisePrototypeThen(this.#tail, async () => {
            await bound;
            await this.#send(payload, destination, host);
        });
        this.#tail = PromisePrototypeThen(work, noop, noop);
        const finish = (error?: unknown) => {
            this.#queueCount--;
            this.#queueSize -= count;
            if (cb)
                inContext(
                    context,
                    cb,
                    this,
                    error ? [systemError(error, host, destination), 0] : [null, count],
                );
            else if (error && !this.#closed && !this.#closing)
                this.emit('error', systemError(error, host, destination));
        };
        PromisePrototypeThen(work, () => finish(), finish);
    }
    async #send(bytes: Uint8Array, destination?: number, host?: string) {
        const resolved =
            host !== undefined && this.#opts.lookup === undefined
                ? await udp.resolve(host, this.#family, destination ?? 0)
                : undefined;
        const ip =
            resolved === undefined
                ? host === undefined
                    ? ''
                    : await this.#resolve(host)
                : resolved[0];
        const handle = this.#running();
        while (!udp.send(handle, bytes, ip, destination ?? 0, resolved?.[3])) {
            if (!(await udp.writable(handle))) throw badSocket();
            this.#check();
        }
    }
    close(cb?: Function): this {
        this.#check();
        cb = callback(cb);
        if (cb !== undefined) this.once('close', cb);
        this.#closing = true;
        if (this.#handle !== null) udp.close(this.#handle);
        this.#handle = null;
        if (this.#abort !== undefined) this.#opts.signal.removeEventListener('abort', this.#abort);
        // Pending binding and send completions observe the closing state and cannot reopen it.
        queueNextTick(() => {
            this.#closed = true;
            this.#closing = false;
            this.#peer = undefined;
            this.#context = undefined;
            this.emit('close');
        });
        return this;
    }
    address() {
        return address(udp.address(this.#running()));
    }
    remoteAddress() {
        if (this.#peer === undefined) throw fail('ERR_SOCKET_DGRAM_NOT_CONNECTED', 'Not connected');
        return address(udp.address(this.#running(), true));
    }
    ref(): this {
        this.#referenced = true;
        if (this.#handle !== null) udp.ref(this.#handle, true);
        return this;
    }
    unref(): this {
        this.#referenced = false;
        if (this.#handle !== null) udp.ref(this.#handle, false);
        return this;
    }
    getSendQueueSize(): number {
        return this.#queueSize;
    }
    getSendQueueCount(): number {
        return this.#queueCount;
    }
    #option(key: string, value?: number): number {
        try {
            return udp.option(this.#running(), key, value);
        } catch (error) {
            throw systemError(error);
        }
    }
    setBroadcast(enabled: boolean): void {
        this.#option('broadcast', enabled ? 1 : 0);
    }
    setTTL(ttl: number): number {
        return this.#option('ttl', udp.uint(ttl, 255));
    }
    setMulticastTTL(ttl: number): number {
        return this.#option('multicastTTL', udp.uint(ttl, 255));
    }
    setMulticastLoopback(enabled: boolean): boolean {
        this.#option('multicastLoopback', enabled ? 1 : 0);
        return !!enabled;
    }
    getRecvBufferSize(): number {
        return this.#option('getRecvBuffer');
    }
    getSendBufferSize(): number {
        return this.#option('getSendBuffer');
    }
    setRecvBufferSize(size: number): void {
        this.#option('recvBuffer', udp.uint(size));
    }
    setSendBufferSize(size: number): void {
        this.#option('sendBuffer', udp.uint(size));
    }
    setMulticastInterface(iface: string): void {
        try {
            udp.multicastInterface(this.#running(), iface);
        } catch (error) {
            throw systemError(error);
        }
    }
    #membership(group: string, iface: string | undefined, source: string, join: boolean) {
        this.#check();
        const apply = () => {
            try {
                udp.membership(this.#running(), group, iface, source, join);
            } catch (error) {
                throw systemError(error);
            }
        };
        if (this.#handle !== null) apply();
        else
            PromisePrototypeThen(
                this.#ensureBound(),
                () => {
                    try {
                        apply();
                    } catch (error) {
                        if (!this.#closed && !this.#closing) this.emit('error', error);
                    }
                },
                (error) => {
                    if (!this.#closed && !this.#closing) this.emit('error', systemError(error));
                },
            );
    }
    addMembership(group: string, iface?: string): void {
        this.#membership(group, iface, '', true);
    }
    dropMembership(group: string, iface?: string): void {
        this.#membership(group, iface, '', false);
    }
    addSourceSpecificMembership(source: string, group: string, iface?: string): void {
        this.#membership(group, iface, source, true);
    }
    dropSourceSpecificMembership(source: string, group: string, iface?: string): void {
        this.#membership(group, iface, source, false);
    }
    sendto(
        buffer: any,
        offset: number,
        length: number,
        port: number,
        address: string,
        cb?: Function,
    ): void {
        this.send(buffer, offset, length, port, address, cb);
    }
}

export function createSocket(options: any, callback?: Function): Socket {
    return new Socket(options, callback);
}
export default { Socket, createSocket };
