// The transport contract is independent of public handlers and Node streams.
// Exactly one accept, read and writable wait may be outstanding per handle.
import { primordials } from 'tuki:core/primordials';
import { byteView, nativeBytes } from 'tuki:encoding/bytes';
import { encodeUtf8 } from 'tuki:encoding/mod';
import {
    tcpTlsUpgrade,
    tcpCancelRead,
    tcpBind,
    tcpBindOptions,
    tcpConnect,
    tcpConnectStart,
    tcpResolveConnect,
    tcpBindPath,
    tcpConnectPathStart,
    tcpConnectCancel,
    tcpConnectRef,
    tcpAccept,
    tcpListenerClose,
    tcpListenerRef,
    tcpHold,
    tcpSocketRef,
    tcpRead,
    tcpReadOpen,
    tcpReadStart,
    tcpReadStop,
    tcpWrite,
    tcpWritable,
    tcpShutdown,
    tcpClose,
    tcpNoDelay,
    tcpKeepAlive,
} from 'tuki:tcp/ops';
import type { Connection, Listener, Outcome, PipeConnection } from 'tuki:tcp/ops';

const {
    Error,
    TypeError,
    RangeError,
    NumberIsInteger,
    ArrayBufferDetached,
    ArrayBufferResizable,
    Uint8Array,
    TypedArrayBuffer,
    TypedArrayByteOffset,
    TypedArrayByteLength,
    TypedArrayTag,
} = primordials;

export type {
    Address,
    Connection,
    Listener,
    PipeConnection,
    PipeListener,
    TLSInfo,
} from 'tuki:tcp/ops';
import type { PreparedTLS } from 'tuki:tls/private';
export async function upgrade(
    connection: Connection,
    tls: PreparedTLS,
    host = '',
    prefix = new Uint8Array(0),
): Promise<Connection> {
    // The consumed plaintext handle only owns cancellation/liveness after the
    // native handoff. Release it even when negotiation fails.
    try {
        return unwrap(
            await tcpTlsUpgrade(
                connection[0],
                tls.handle,
                tls.servername ?? host,
                tls.timeout,
                prefix,
            ),
            'TLS handshake',
        );
    } finally {
        tcpClose(connection[0]);
    }
}
export const cancelRead = tcpCancelRead;
export type Payload = string | ArrayBuffer | ArrayBufferView;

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

export function endpoint(hostname: string, port: number): void {
    if (typeof hostname !== 'string' || hostname.length === 0)
        throw new TypeError('Invalid hostname');
    if (!NumberIsInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid port');
}

export function bytes(data: Payload): Uint8Array {
    if (typeof data === 'string') return encodeUtf8(data);

    if (TypedArrayTag(data) === 'Uint8Array') {
        const buffer = TypedArrayBuffer(data);
        try {
            // The same offset and length are already available on a fixed view.
            if (!ArrayBufferResizable(buffer) && !ArrayBufferDetached(buffer)) {
                return data as Uint8Array;
            }
        } catch {
            // The ArrayBuffer getter rejects shared storage. Snapshot it before writing.
            return new Uint8Array(byteView(data));
        }

        // Keep the existing fixed-length view or detached-buffer error.
        return byteView(data);
    }

    return nativeBytes(data);
}

export function length(data: Uint8Array): number {
    return TypedArrayByteLength(data);
}
export function slice(data: Uint8Array, start: number, end: number): Uint8Array {
    return new Uint8Array(TypedArrayBuffer(data), TypedArrayByteOffset(data) + start, end - start);
}

export function bind(hostname: string, port: number): Listener {
    endpoint(hostname, port);
    return unwrap(tcpBind(hostname, port), 'listen');
}
export async function connect(hostname: string, port: number): Promise<Connection> {
    endpoint(hostname, port);
    return unwrap(await tcpConnect(hostname, port), 'connect');
}
export async function bindOptions(
    hostname: string,
    port: number,
    backlog: number,
    ipv6Only: boolean,
    reusePort = false,
) {
    endpoint(hostname, port);
    return unwrap(await tcpBindOptions(hostname, port, backlog, ipv6Only, reusePort), 'listen');
}
export async function resolveConnect(hostname: string, port: number, family: number) {
    endpoint(hostname, port);
    return unwrap(await tcpResolveConnect(hostname, port, family), 'getaddrinfo');
}
export function startConnect(
    hostname: string,
    port: number,
    local: string,
    localPort: number,
    family: number,
    referenced: boolean,
    attemptTimeout = 0,
    resolved?: unknown,
) {
    endpoint(hostname, port);
    const connection = tcpConnectStart(
        hostname,
        port,
        local,
        localPort,
        family,
        referenced,
        attemptTimeout,
        resolved,
    );
    const handle = connection[0];
    const result = connection[1];
    return { handle, result: unwrapConnect(result) };
}
async function unwrapConnect<T>(result: Promise<Outcome<T>>) {
    return unwrap(await result, 'connect');
}
export async function bindPath(
    path: string,
    backlog: number,
    readableAll: boolean,
    writableAll: boolean,
) {
    return unwrap(await tcpBindPath(path, backlog, readableAll, writableAll), 'listen');
}
export function startConnectPath(path: string, referenced: boolean) {
    const connection = tcpConnectPathStart(path, referenced);
    const handle = connection[0];
    const result = connection[1];
    return { handle, result: unwrapConnect(result) };
}
export const cancelConnect = tcpConnectCancel;
export const refConnect = tcpConnectRef;
export async function accept(handle: unknown): Promise<Connection | PipeConnection | undefined> {
    return unwrap(await tcpAccept(handle), 'accept');
}
export const closeListener = tcpListenerClose;
export const refListener = tcpListenerRef;
export const hold = tcpHold;
export const refSocket = tcpSocketRef;
export const closeSocket = tcpClose;
export async function read(handle: unknown, size = 64 * 1024): Promise<Uint8Array | undefined> {
    return unwrap(await tcpRead(handle, size), 'read');
}
// A persistent reader delivers chunks to `callback` without a promise per read. Each
// startReading() call grants one read. The callback receives a Uint8Array, undefined at
// the end of the stream, or an error detail for `TransportError`. stopReading() settles
// after every chunk read so far has been delivered.
export type { ReadEvent } from 'tuki:tcp/ops';
export const openReader = tcpReadOpen;
export const startReading = tcpReadStart;
export const stopReading = tcpReadStop;
export function readError(detail: [string, number | undefined, string]): TransportError {
    return new TransportError(detail, 'read');
}
export function write(handle: unknown, data: Uint8Array): number {
    // Bound each native snapshot, even if the caller passes a very large buffer.
    const count = length(data);
    const result = tcpWrite(handle, count > 64 * 1024 ? slice(data, 0, 64 * 1024) : data);

    if (typeof result !== 'number') throw new TransportError(result, 'write');

    return result;
}
export async function writable(handle: unknown): Promise<boolean> {
    return unwrap(await tcpWritable(handle), 'write');
}
export async function shutdown(handle: unknown): Promise<void> {
    unwrap(await tcpShutdown(handle), 'shutdown');
}
export function noDelay(handle: unknown, enabled: boolean): void {
    unwrap(tcpNoDelay(handle, enabled), 'setsockopt');
}
export function keepAlive(handle: unknown, enabled: boolean, delayMs: number): void {
    unwrap(tcpKeepAlive(handle, enabled, delayMs), 'setsockopt');
}
