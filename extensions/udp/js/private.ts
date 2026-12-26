// Shared raw datagram transport. Public adapters own their own scheduling and callbacks.
import { primordials } from 'tuki:core/primordials';
import { nativeBytes } from 'tuki:encoding/bytes';
import { encodeUtf8 } from 'tuki:encoding/mod';
import {
    udpResolve,
    udpBind,
    udpConnect,
    udpReceive,
    udpSend,
    udpWritable,
    udpClose,
    udpRef,
    udpAddress,
    udpDisconnect,
    udpOption,
    udpMembership,
    udpInterface,
} from 'tuki:udp/ops';
import type { Address, Outcome } from 'tuki:udp/ops';
const { Error, RangeError, TypeError, NumberIsInteger, TypedArrayByteLength } = primordials;

export type { Address };
export type Payload = string | ArrayBuffer | ArrayBufferView;
export interface BindOptions {
    hostname: string;
    port: number;
    family?: number;
    reuseAddr?: boolean;
    reusePort?: boolean;
    ipv6Only?: boolean;
    recvBufferSize?: number;
    sendBufferSize?: number;
}
export class TransportError extends Error {
    readonly errno: number | undefined;
    readonly kind: string;
    readonly syscall: string;
    constructor(detail: [string, number | undefined, string], syscall: string) {
        super(detail[0]);
        this.errno = detail[1];
        this.kind = detail[2];
        this.syscall = syscall;
    }
}
function unwrap<T>(result: Outcome<T>, syscall: string): T {
    if (result[1] !== null) throw new TransportError(result[1], syscall);
    return result[0] as T;
}
export function port(value: number, allowZero = true): number {
    if (!NumberIsInteger(value) || value < (allowZero ? 0 : 1) || value > 65535)
        throw new RangeError('Invalid UDP port');
    return value;
}
export function host(value: string): string {
    if (typeof value !== 'string' || value.length === 0)
        throw new TypeError('Invalid UDP hostname');
    return value;
}
export function uint(value: number, max = 0xffffffff): number {
    if (!NumberIsInteger(value) || value < 0 || value > max)
        throw new RangeError('Invalid UDP option');
    return value;
}
export function bytes(value: Payload): Uint8Array {
    return typeof value === 'string' ? encodeUtf8(value) : nativeBytes(value);
}
export function length(value: Uint8Array): number {
    return TypedArrayByteLength(value);
}
export async function resolve(
    hostname: string,
    family: number,
    destination = 0,
): Promise<[...Address, unknown]> {
    return unwrap(await udpResolve(host(hostname), family, port(destination)), 'getaddrinfo');
}
export async function bind(options: BindOptions): Promise<[unknown, Address]> {
    return unwrap(
        await udpBind(
            host(options.hostname),
            port(options.port),
            options.family ?? 0,
            options.reuseAddr === true,
            options.reusePort === true,
            options.ipv6Only === true,
            uint(options.recvBufferSize ?? 0),
            uint(options.sendBufferSize ?? 0),
        ),
        'bind',
    );
}
export async function connect(
    handle: unknown,
    hostname: string,
    destination: number,
    family: number,
): Promise<Address | undefined> {
    return unwrap(
        await udpConnect(handle, host(hostname), port(destination, false), family),
        'connect',
    );
}
export async function receive(handle: unknown): Promise<[Uint8Array, Address] | undefined> {
    return unwrap(await udpReceive(handle), 'recvmsg');
}
export function send(
    handle: unknown,
    value: Uint8Array,
    hostname = '',
    destination = 0,
    resolved?: unknown,
): boolean {
    if (hostname !== '') port(destination, false);
    return unwrap(udpSend(handle, value, hostname, destination, resolved), 'send');
}
export async function writable(handle: unknown): Promise<boolean> {
    return unwrap(await udpWritable(handle), 'send');
}
export const close = udpClose;
export const ref = udpRef;
export function address(handle: unknown, peer = false): Address {
    return unwrap(udpAddress(handle, peer), peer ? 'getpeername' : 'getsockname');
}
export function disconnect(handle: unknown): void {
    unwrap(udpDisconnect(handle), 'disconnect');
}
export function option(handle: unknown, key: string, value = 0): number {
    return unwrap(udpOption(handle, key, uint(value)), 'setsockopt');
}
export function membership(
    handle: unknown,
    group: string,
    iface = '',
    source = '',
    join = true,
): void {
    unwrap(udpMembership(handle, host(group), iface, source, join), 'setsockopt');
}
export function multicastInterface(handle: unknown, iface: string): void {
    unwrap(udpInterface(handle, host(iface)), 'setsockopt');
}
