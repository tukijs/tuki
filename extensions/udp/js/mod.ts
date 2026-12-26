import { primordials } from 'tuki:core/primordials';
import { capture, inContext } from 'tuki:core/async_context';
import type { Context } from 'tuki:core/async_context';
import * as udp from 'tuki:udp/private';
import type { Payload, BindOptions, Address } from 'tuki:udp/private';

const { Error, TypeError, RangeError, ArrayIsArray, PromisePrototypeThen, ObjectFreeze } =
    primordials;
const noop = () => {};
export interface Handlers<T = unknown> {
    data?(socket: Socket<T>, data: Uint8Array, port: number, address: string): void;
    drain?(socket: Socket<T>): void;
    error?(socket: Socket<T>, error: unknown): void;
    close?(socket: Socket<T>): void;
}
export interface Options<T = unknown> extends Partial<BindOptions> {
    tls?: false;
    connect?: { hostname: string; port: number };
    socket?: Handlers<T>;
    data?: T;
}
const key = {};
let start: (socket: Socket<any>) => void;
export class Socket<T = unknown> {
    data: T;
    #handle: unknown;
    #local: Address;
    #peer: Address | undefined;
    #handlers: Handlers<T>;
    #context: Context;
    #closed = false;
    #waiting = false;
    constructor(
        token: object,
        handle: unknown,
        local: Address,
        peer: Address | undefined,
        handlers: Handlers<T>,
        data: T,
    ) {
        if (token !== key) throw new TypeError('Use udpSocket() to create a socket');
        this.#handle = handle;
        this.#local = local;
        this.#peer = peer;
        this.#handlers = handlers;
        this.data = data;
        this.#context = capture();
    }
    get hostname() {
        return this.#local[0];
    }
    get port() {
        return this.#local[1];
    }
    get address() {
        return { address: this.#local[0], port: this.#local[1], family: this.#local[2] };
    }
    get remoteAddress() {
        const p = this.#peer;
        return p === undefined ? null : { address: p[0], port: p[1], family: p[2] };
    }
    get closed() {
        return this.#closed;
    }
    #call(name: keyof Handlers<T>, ...args: unknown[]) {
        const handler = this.#handlers[name];
        if (handler !== undefined) inContext(this.#context, handler, undefined, [this, ...args]);
    }
    #check() {
        if (this.#closed) throw new Error('UDP socket is closed');
    }
    #error(error: unknown) {
        if (this.#closed) return;
        try {
            this.#call('error', error);
        } finally {
            this.close();
        }
    }
    async #receive() {
        while (!this.#closed) {
            const packet = await udp.receive(this.#handle);
            if (this.#closed || packet === undefined) return;
            this.#call('data', packet[0], packet[1][1], packet[1][0]);
        }
    }
    static {
        start = (socket) => {
            PromisePrototypeThen(socket.#receive(), noop, (error) => socket.#error(error));
        };
    }
    #wait() {
        if (this.#waiting) return;
        this.#waiting = true;
        PromisePrototypeThen(
            udp.writable(this.#handle),
            (ready) => {
                this.#waiting = false;
                if (ready && !this.#closed) {
                    try {
                        this.#call('drain');
                    } catch (error) {
                        this.#error(error);
                    }
                }
            },
            (error) => {
                this.#waiting = false;
                this.#error(error);
            },
        );
    }
    send(data: Payload, port?: number, address?: string): boolean {
        this.#check();
        if (this.#peer !== undefined) {
            if (port !== undefined || address !== undefined)
                throw new TypeError('Connected UDP sockets do not accept a destination');
        } else {
            udp.port(port!, false);
            udp.host(address!);
        }
        const sent = udp.send(this.#handle, udp.bytes(data), address ?? '', port ?? 0);
        if (!sent) this.#wait();
        return sent;
    }
    sendMany(packets: readonly any[]): number {
        this.#check();
        if (!ArrayIsArray(packets)) throw new TypeError('Expected an array of datagrams');
        const stride = this.#peer === undefined ? 3 : 1;
        if (packets.length % stride !== 0) throw new RangeError('Invalid datagram array length');
        let sent = 0;
        for (let i = 0; i < packets.length; i += stride) {
            if (
                !(stride === 1
                    ? this.send(packets[i])
                    : this.send(packets[i], packets[i + 1], packets[i + 2]))
            )
                break;
            sent++;
        }
        return sent;
    }
    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        udp.close(this.#handle);
        this.#handle = null;
        try {
            this.#call('close');
        } finally {
            this.#context = undefined;
        }
    }
    ref(): this {
        this.#check();
        udp.ref(this.#handle, true);
        return this;
    }
    unref(): this {
        this.#check();
        udp.ref(this.#handle, false);
        return this;
    }
    setBroadcast(enabled: boolean): void {
        this.#check();
        udp.option(this.#handle, 'broadcast', enabled ? 1 : 0);
    }
    setTTL(ttl: number): number {
        this.#check();
        return udp.option(this.#handle, 'ttl', udp.uint(ttl, 255));
    }
    setMulticastTTL(ttl: number): number {
        this.#check();
        return udp.option(this.#handle, 'multicastTTL', udp.uint(ttl, 255));
    }
    setMulticastLoopback(enabled: boolean): boolean {
        this.#check();
        udp.option(this.#handle, 'multicastLoopback', enabled ? 1 : 0);
        return !!enabled;
    }
    setMulticastInterface(address: string): void {
        this.#check();
        udp.multicastInterface(this.#handle, address);
    }
    addMembership(group: string, iface?: string): void {
        this.#check();
        udp.membership(this.#handle, group, iface);
    }
    dropMembership(group: string, iface?: string): void {
        this.#check();
        udp.membership(this.#handle, group, iface, '', false);
    }
    addSourceSpecificMembership(source: string, group: string, iface?: string): void {
        this.#check();
        udp.membership(this.#handle, group, iface, source);
    }
    dropSourceSpecificMembership(source: string, group: string, iface?: string): void {
        this.#check();
        udp.membership(this.#handle, group, iface, source, false);
    }
}

export async function udpSocket<T = unknown>(options: Options<T> = {}): Promise<Socket<T>> {
    if (options === null || typeof options !== 'object') throw new TypeError('Invalid UDP options');
    if (options.tls !== undefined && options.tls !== false)
        throw new TypeError('TLS requires a stream transport; UDP would require DTLS');
    const callbacks = options.socket ?? {};
    if (typeof callbacks !== 'object') throw new TypeError('Invalid UDP handlers');
    const handlers = {
        data: callbacks.data,
        drain: callbacks.drain,
        error: callbacks.error,
        close: callbacks.close,
    };
    for (const name of ['data', 'drain', 'error', 'close'] as const) {
        if (handlers[name] !== undefined && typeof handlers[name] !== 'function')
            throw new TypeError('Invalid UDP handler: ' + name);
    }
    let family = options.family ?? 0;
    if (family !== 0 && family !== 4 && family !== 6) throw new RangeError('Invalid UDP family');
    if (options.hostname !== undefined && family === 0) {
        const local = await udp.resolve(udp.host(options.hostname), 0, options.port ?? 0);
        family = local[2] === 'IPv6' ? 6 : 4;
    }
    const peerHost = options.connect?.hostname;
    const peerPort = options.connect?.port;
    if (options.connect !== undefined) {
        udp.port(peerPort!, false);
        const peer = await udp.resolve(udp.host(peerHost!), family, peerPort!);
        family = peer[2] === 'IPv6' ? 6 : 4;
    }
    const hostname = options.hostname ?? (family === 6 ? '::' : '0.0.0.0');
    const binding = await udp.bind({
        ...options,
        hostname,
        port: options.port ?? 0,
        family,
    });
    const handle = binding[0];
    try {
        const peer =
            peerHost === undefined
                ? undefined
                : await udp.connect(handle, peerHost, peerPort!, family);
        // Prime writable readiness before returning so the first nonblocking send
        // can use the kernel buffer immediately in the common case.
        await udp.writable(handle);
        const socket = new Socket<T>(
            key,
            handle,
            udp.address(handle),
            peer,
            ObjectFreeze(handlers),
            options.data as T,
        );
        start(socket);
        return socket;
    } catch (error) {
        udp.close(handle);
        throw error;
    }
}

export default { udpSocket, Socket };
