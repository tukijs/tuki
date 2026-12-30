import net from 'node:net';
import tls from 'node:tls';
import { bufferAlloc, bufferFrom, bufferIsBuffer, bufferToString } from 'tuki:node/buffer';
import { Readable, Writable } from 'node:stream';
import { enumerableMethods } from 'tuki:node-stream/core';
import { EventEmitter } from 'node:events';
import { URL } from 'node:url';
import { nextTick } from 'node:process';
import { primordials } from 'tuki:core/primordials';
import { statusCodes } from 'tuki:http/ops';
import {
    Parser,
    checkFraming,
    chunkBytes,
    frameHeader,
    headBytes,
    headerLine,
    headLine,
    framing,
    hasToken,
    headerKey,
    httpError,
    validateHeaderName,
    validateHeaderValue,
    maxHeaderSize,
} from 'tuki:node-http/wire';
import type { Framing, Head } from 'tuki:node-http/wire';
export { validateHeaderName, validateHeaderValue, maxHeaderSize };

const {
    Error,
    Number,
    Promise,
    Set,
    ObjectCreate,
    ObjectAssign,
    ArrayPrototypeIncludes,
    ArrayPrototypePush,
    StringPrototypeToLowerCase,
    StringPrototypeToUpperCase,
    StringPrototypeStartsWith,
    StringPrototypeEndsWith,
    StringPrototypeIncludes,
    StringPrototypeSlice,
    RegExpPrototypeExec,
    DecodeURIComponent,
    SetPrototypeAdd,
    SetPrototypeDelete,
    SetPrototypeHas,
    SetPrototypeClear,
    SetPrototypeValues,
    SetIteratorPrototypeNext,
    PromisePrototypeThen,
    ReflectApply,
    ArrayIsArray,
    NumberIsInteger,
    ObjectKeys,
    String,
    TypedArrayByteLength,
    TypedArrayTag,
    Date,
    DateNow,
    DatePrototypeToUTCString,
    MathFloor,
    Map,
    MapPrototypeGet,
    MapPrototypeSet,
    MapPrototypeHas,
    MapPrototypeDelete,
    MapPrototypeEntries,
    MapPrototypeForEach,
    MapIteratorPrototypeNext,
    TypedArrayLength,
} = primordials;

export const STATUS_CODES: Record<string, string> = {};
const codes = statusCodes();
for (let i = 0; i < codes.length; i += 2) STATUS_CODES[codes[i]] = codes[i + 1];
export const METHODS = [
    'ACL',
    'BIND',
    'CHECKOUT',
    'CONNECT',
    'COPY',
    'DELETE',
    'GET',
    'HEAD',
    'LINK',
    'LOCK',
    'M-SEARCH',
    'MERGE',
    'MKACTIVITY',
    'MKCALENDAR',
    'MKCOL',
    'MKWORKSPACE',
    'MOVE',
    'NOTIFY',
    'OPTIONS',
    'PATCH',
    'POST',
    'PRI',
    'PROPFIND',
    'PROPPATCH',
    'PURGE',
    'PUT',
    'QUERY',
    'REBIND',
    'REPORT',
    'SEARCH',
    'SOURCE',
    'SUBSCRIBE',
    'TRACE',
    'UNBIND',
    'UNLINK',
    'UNLOCK',
    'UNSUBSCRIBE',
];
const Emitter = EventEmitter as any;
const noop = () => {};
// Returned for framing that produces no bytes. Only the length of these results is read,
// so the shared buffer never reaches user code.
const noBytes = bufferAlloc(0);
// Header entries that a message adds itself. Entries are replaced, never changed in place,
// so messages can share these.
const keepAliveEntry = ['Connection', 'keep-alive'];
const closeEntry = ['Connection', 'close'];
const chunkedEntry = ['Transfer-Encoding', 'chunked'];
let dateSecond = -1;
let dateEntry = ['Date', ''];
function responseDateEntry(): string[] {
    const second = MathFloor(DateNow() / 1000);
    if (second !== dateSecond) {
        dateSecond = second;
        dateEntry = ['Date', DatePrototypeToUTCString(new Date(second * 1000))];
    }
    return dateEntry;
}

// Rendered status lines by code, with the reason each one was rendered for. STATUS_CODES
// can be changed, so a line is used only while its reason still matches.
const statusLines = ObjectCreate(null);
const statusLineReasons = ObjectCreate(null);
function statusLine(code: number, reason: string): string {
    if (statusLineReasons[code] === reason) return statusLines[code];

    validateHeaderValue('statusMessage', reason);
    const line = 'HTTP/1.1 ' + code + ' ' + reason + '\r\n';

    statusLines[code] = line;
    statusLineReasons[code] = reason;

    return line;
}
function validateStatusCode(code: unknown): void {
    if (!NumberIsInteger(code) || (code as number) < 100 || (code as number) > 999)
        throw httpError('ERR_HTTP_INVALID_STATUS_CODE', 'Invalid status code');
}
// Records one header value for the framing and renders its line.
function renderHeader(frame: Framing, key: string, name: string, value: unknown): string {
    const text = String(value);

    frameHeader(frame, key, text);

    return headerLine(name, text);
}

// Renders a primitive value that setHeader() validated or that the message added itself.
// Only objects and array elements can change after validation, so only they are checked
// again.
function renderPrimitiveHeader(frame: Framing, key: string, name: string, value: string): string {
    frameHeader(frame, key, value);

    return name + ': ' + value + '\r\n';
}
// Node emits 'close' on a server response that finished or lost its connection without
// calling _destroy(), which would close a connection that is kept alive.
function emitResponseClose(response: any): void {
    if (response.destroyed) return;
    response.destroyed = true;
    response.closed = true;
    response.emit('close');
}
const asError = (error: any) => (error instanceof Error ? error : new Error(String(error)));

// Message classes assign their properties in the constructor, like Node, because LibJS
// defines class fields several times slower than it assigns properties.
export class IncomingMessage extends Readable {
    declare socket: any;
    declare connection: any;
    declare httpVersion: string;
    declare httpVersionMajor: number;
    declare httpVersionMinor: number;
    declare complete: boolean;
    declare aborted: boolean;
    declare headers: any;
    declare rawHeaders: string[];
    declare trailers: any;
    declare rawTrailers: string[];
    declare method: string | undefined;
    declare url: string | undefined;
    declare statusCode: number | undefined;
    declare statusMessage: string | undefined;
    declare _resume: () => void;
    declare _consuming: boolean;
    declare _dumped: boolean;
    constructor(socket: any) {
        super();
        // Like Node, the parser fills the buffer, so construction must not call _read().
        this._readableState.readingMore = true;
        this.socket = socket;
        this.connection = socket;
        this.httpVersion = '1.1';
        this.httpVersionMajor = 1;
        this.httpVersionMinor = 1;
        this.complete = false;
        this.aborted = false;
        this.headers = {};
        this.rawHeaders = [];
        this.trailers = {};
        this.rawTrailers = [];
        this.method = undefined;
        this.url = undefined;
        this.statusCode = undefined;
        this.statusMessage = undefined;
        this._resume = noop;
        this._consuming = false;
        this._dumped = false;
    }
    _read() {
        if (!this._consuming) {
            this._readableState.readingMore = false;
            this._consuming = true;
        }
        this._resume();
    }
    // Discards a message nobody reads, so that it still emits 'end' and 'close' and its
    // connection can carry the next one.
    _dump() {
        if (this._dumped) return;
        this._dumped = true;
        this.removeAllListeners('data');
        if (this.complete && !this.destroyed && this.readableLength === 0) this.read(0);
        else this.resume();
    }
    setTimeout(ms: number, callback?: Function): this {
        if (callback) this.on('timeout', callback);
        this.socket?.setTimeout?.(ms, () => this.emit('timeout'));
        return this;
    }
    _destroy(error: any, callback: Function) {
        if (!this.readableEnded || !this.complete) {
            this.aborted = true;
            this.emit('aborted');
        }
        if (this.aborted && this.socket && !this.socket.destroyed) this.socket.destroy?.(error);
        // Like Node, a message reports its error only to an 'error' listener.
        callback(this.listenerCount('error') === 0 ? undefined : error);
    }
}
function incoming(
    socket: any,
    head: Head,
    response: boolean,
    Constructor = IncomingMessage,
): IncomingMessage {
    const req = new Constructor(socket);
    req.rawHeaders = head.pairs;
    req.headers = head.headers;
    req.httpVersion = head.version;
    req.httpVersionMinor = Number(StringPrototypeSlice(head.version, 2));
    if (response) {
        req.statusCode = Number(head.first);
        req.statusMessage = head.second;
    } else {
        req.method = head.first;
        req.url = head.second;
    }
    return req;
}

export class OutgoingMessage extends Writable {
    declare socket: any;
    declare connection: any;
    declare headersSent: boolean;
    declare finished: boolean;
    declare sendDate: boolean;
    declare shouldKeepAlive: boolean;
    declare protected headers: Map<string, [string, any]>;
    declare protected chunked: boolean;
    declare protected bodyAllowed: boolean;
    declare protected expected: number | undefined;
    declare protected written: number;
    declare protected outgoingTrailers: string[];
    #renderedHead: string | null = null;
    constructor() {
        super({ autoDestroy: false });
        this.socket = null;
        this.connection = null;
        this.headersSent = false;
        this.finished = false;
        this.sendDate = false;
        this.shouldKeepAlive = false;
        this.headers = new Map();
        this.chunked = false;
        this.bodyAllowed = true;
        this.expected = undefined;
        this.written = 0;
        this.outgoingTrailers = [];
    }
    end(chunk?: any, encoding?: any, callback?: any): this {
        super.end(chunk, encoding, callback);
        // Like Node, `finished` reports that end() was called, before 'finish' is emitted.
        this.finished = true;

        return this;
    }
    // Node's rendered header block, or null before the headers are committed.
    // Middleware such as `compression` checks it to decide whether to send headers.
    get _header(): string | null {
        return this.#renderedHead;
    }
    _implicitHeader(): void {
        throw httpError(
            'ERR_METHOD_NOT_IMPLEMENTED',
            'The _implicitHeader() method is not implemented',
        );
    }
    setHeader(name: string, value: any): this {
        if (this.headersSent)
            throw httpError('ERR_HTTP_HEADERS_SENT', 'Cannot set headers after they are sent');
        const key = headerKey(name);
        if (ArrayIsArray(value)) {
            for (let index = 0; index < value.length; index++) {
                validateHeaderValue(name, value[index]);
            }
        } else {
            validateHeaderValue(name, value);
        }
        MapPrototypeSet(this.headers, key, [name, value]);
        return this;
    }
    appendHeader(name: string, value: any): this {
        const previous = this.getHeader(name);
        if (previous === undefined) return this.setHeader(name, value);
        const first = ArrayIsArray(previous) ? previous : [previous];
        const second = ArrayIsArray(value) ? value : [value];
        const combined: any[] = [];
        for (let i = 0; i < first.length; i++) combined[combined.length] = first[i];
        for (let i = 0; i < second.length; i++) combined[combined.length] = second[i];
        return this.setHeader(name, combined);
    }
    getHeader(name: string): any {
        return MapPrototypeGet(this.headers, StringPrototypeToLowerCase(name))?.[1];
    }
    hasHeader(name: string): boolean {
        return MapPrototypeHas(this.headers, StringPrototypeToLowerCase(name));
    }
    getHeaderNames(): string[] {
        const names: string[] = [];
        const entries = MapPrototypeEntries(this.headers);
        for (
            let entry = MapIteratorPrototypeNext(entries);
            !entry.done;
            entry = MapIteratorPrototypeNext(entries)
        ) {
            names[names.length] = entry.value[0];
        }
        return names;
    }
    getRawHeaderNames(): string[] {
        const names: string[] = [];
        const entries = MapPrototypeEntries(this.headers);
        for (
            let entry = MapIteratorPrototypeNext(entries);
            !entry.done;
            entry = MapIteratorPrototypeNext(entries)
        ) {
            names[names.length] = entry.value[1][0];
        }
        return names;
    }
    getHeaders(): any {
        const result = ObjectCreate(null);
        const entries = MapPrototypeEntries(this.headers);
        for (
            let entry = MapIteratorPrototypeNext(entries);
            !entry.done;
            entry = MapIteratorPrototypeNext(entries)
        ) {
            result[entry.value[0]] = entry.value[1][1];
        }
        return result;
    }
    removeHeader(name: string): void {
        if (this.headersSent)
            throw httpError('ERR_HTTP_HEADERS_SENT', 'Cannot remove headers after they are sent');
        MapPrototypeDelete(this.headers, StringPrototypeToLowerCase(name));
    }
    protected applyHeaders(headers: any): void {
        if (headers == null) return;
        if (ArrayIsArray(headers)) {
            if (headers.length % 2)
                throw httpError('ERR_INVALID_ARG_VALUE', 'Invalid header pairs');
            for (let i = 0; i < headers.length; i += 2)
                this.appendHeader(headers[i], headers[i + 1]);
        } else {
            const names = ObjectKeys(headers);

            for (let index = 0; index < names.length; index++) {
                this.setHeader(names[index], headers[names[index]]);
            }
        }
    }
    // Commits the headers and returns the head text, which starts with `line`, a validated
    // request or status line. Like Node, the implicit headers are stored without calling
    // setHeader().
    protected start(line: string, body: boolean): string {
        const headers = this.headers;

        if (this.sendDate && !MapPrototypeHas(headers, 'date'))
            MapPrototypeSet(headers, 'date', responseDateEntry());
        if (!MapPrototypeHas(headers, 'connection'))
            MapPrototypeSet(
                headers,
                'connection',
                this.shouldKeepAlive ? keepAliveEntry : closeEntry,
            );
        const connection = MapPrototypeGet(headers, 'connection')[1];
        if (connection !== 'keep-alive' && hasToken(connection, 'close'))
            this.shouldKeepAlive = false;
        if (
            body &&
            this.bodyAllowed &&
            !MapPrototypeHas(headers, 'content-length') &&
            !MapPrototypeHas(headers, 'transfer-encoding')
        )
            MapPrototypeSet(headers, 'transfer-encoding', chunkedEntry);

        const frame: Framing = { chunked: false, length: undefined };
        let head = line;

        // forEach visits the entries in iteration order, with less overhead per entry in
        // LibJS than an iterator.
        MapPrototypeForEach(headers, (entry: [string, unknown], key: string) => {
            const name = entry[0];
            const value = entry[1];

            if (ArrayIsArray(value)) {
                for (let index = 0; index < value.length; index++) {
                    head += renderHeader(frame, key, name, value[index]);
                }
            } else if (typeof value === 'string') {
                head += renderPrimitiveHeader(frame, key, name, value);
            } else if (typeof value === 'object' || typeof value === 'function') {
                head += renderHeader(frame, key, name, value);
            } else {
                head += renderPrimitiveHeader(frame, key, name, String(value));
            }
        });

        checkFraming(frame);
        head += '\r\n';
        this.chunked = frame.chunked && this.bodyAllowed;
        this.expected = this.bodyAllowed ? frame.length : undefined;
        this.headersSent = true;
        this.#renderedHead = head;

        return head;
    }
    protected frame(chunk: any): any {
        if (!this.bodyAllowed) return noBytes;
        const bytes = bufferIsBuffer(chunk) ? chunk : bufferFrom(chunk);
        const length = TypedArrayLength(bytes);
        this.written += length;
        if (this.expected !== undefined && this.written > this.expected)
            throw httpError('ERR_HTTP_CONTENT_LENGTH_MISMATCH', 'Content-Length exceeded');
        return this.chunked && length ? chunkBytes(bytes, length) : bytes;
    }
    protected finishBytes(): any {
        if (this.expected !== undefined && this.expected !== this.written)
            throw httpError('ERR_HTTP_CONTENT_LENGTH_MISMATCH', 'Content-Length mismatch');
        if (!this.chunked) return noBytes;
        let text = '0\r\n';
        for (let i = 0; i < this.outgoingTrailers.length; i += 2)
            text += this.outgoingTrailers[i] + ': ' + this.outgoingTrailers[i + 1] + '\r\n';
        return bufferFrom(text + '\r\n', 'latin1');
    }
    addTrailers(headers: any): void {
        const names = ObjectKeys(headers);
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            validateHeaderName(name);
            validateHeaderValue(name, headers[name]);
            if (
                ArrayPrototypeIncludes(
                    ['content-length', 'transfer-encoding', 'connection', 'host', 'upgrade'],
                    StringPrototypeToLowerCase(name),
                )
            )
                throw httpError('ERR_HTTP_TRAILER_INVALID', 'Invalid trailer');
            ArrayPrototypePush(this.outgoingTrailers, name, String(headers[name]));
        }
    }
    setTimeout(ms: number, cb?: Function): this {
        if (cb) this.on('timeout', cb);
        this.socket?.setTimeout?.(ms, () => this.emit('timeout'));
        return this;
    }
    flushHeaders(): void {
        throw httpError('ERR_NOT_IMPLEMENTED', 'Outgoing message has no transport');
    }
}

export class ServerResponse extends OutgoingMessage {
    declare statusCode: number;
    declare statusMessage: string | undefined;
    declare req: IncomingMessage;
    declare private done: () => void;
    declare private pendingHead: string | undefined;
    constructor(req: IncomingMessage) {
        super();
        this.statusCode = 200;
        this.statusMessage = undefined;
        this.req = req;
        this.sendDate = true;
        this.done = noop;
        this.pendingHead = undefined;
        this.socket = req.socket;
        this.connection = req.socket;
        const connection = req.headers.connection;
        this.shouldKeepAlive =
            req.httpVersion === '1.1'
                ? !hasToken(connection, 'close')
                : hasToken(connection, 'keep-alive');
    }
    _onDone(done: () => void) {
        this.done = done;
    }
    _implicitHeader(): void {
        this.writeHead(this.statusCode);
    }
    writeHead(code: number, message?: any, headers?: any): this {
        if (this.headersSent) throw httpError('ERR_HTTP_HEADERS_SENT', 'Headers already sent');
        validateStatusCode(code);
        this.statusCode = code;
        if (typeof message === 'string') this.statusMessage = message;
        else {
            this.statusMessage ||= STATUS_CODES[code] || 'unknown';
            headers = message;
        }
        this.applyHeaders(headers);
        // Commit the headers now, but coalesce them with the first body write.
        // Explicit flushHeaders() still sends them immediately.
        this.pendingHead = this.head(true);
        return this;
    }
    private head(body: boolean): string {
        const code = this.statusCode;

        // Responses that end without writeHead() are validated here, as Node's implicit
        // writeHead() call does.
        validateStatusCode(code);
        this.bodyAllowed =
            this.req.method !== 'HEAD' && code >= 200 && code !== 204 && code !== 304;

        return this.start(statusLine(code, this.statusMessage!), body);
    }
    private takeHead(body: boolean): string | undefined {
        if (!this.headersSent) {
            this.statusMessage ||= STATUS_CODES[this.statusCode] || 'unknown';

            return this.head(body);
        }
        const head = this.pendingHead;
        this.pendingHead = undefined;
        return head;
    }
    flushHeaders(): void {
        const head = this.takeHead(true);
        if (head !== undefined) this.socket.write(headBytes(head));
    }
    end(chunk?: any, encoding?: any, callback?: any): this {
        if (
            !this.headersSent &&
            !this.writableEnded &&
            this.writableLength === 0 &&
            !this.hasHeader('content-length') &&
            !this.hasHeader('transfer-encoding') &&
            this.statusCode !== 204 &&
            this.statusCode !== 304 &&
            (typeof chunk === 'string' || TypedArrayTag(chunk) === 'Uint8Array')
        ) {
            // A complete response needs neither chunk framing nor a terminal
            // write. Encode strings once and pass those bytes to Writable.end.
            if (typeof chunk === 'string') {
                chunk = bufferFrom(chunk, typeof encoding === 'string' ? encoding : undefined);
            }
            // Like Node, the implicit length does not go through setHeader().
            MapPrototypeSet(this.headers, 'content-length', [
                'Content-Length',
                String(TypedArrayByteLength(chunk)),
            ]);
        }
        return super.end(chunk, encoding, callback);
    }
    _write(chunk: any, _encoding: any, callback: any) {
        try {
            const first = this.takeHead(true);
            const bytes = this.frame(chunk);
            if (first !== undefined) this.socket.write(headBytes(first, bytes), callback);
            else if (TypedArrayLength(bytes) === 0) callback();
            else this.socket.write(bytes, callback);
        } catch (error) {
            callback(error);
        }
    }
    _final(callback: any) {
        try {
            if (
                !this.headersSent &&
                !this.hasHeader('content-length') &&
                !this.hasHeader('transfer-encoding') &&
                this.statusCode !== 204 &&
                this.statusCode !== 304
            )
                this.setHeader('Content-Length', '0');
            const first = this.takeHead(false);
            const last = this.finishBytes();
            const complete = (error?: any) => {
                callback(error);
                if (!error) this.done();
            };
            // _final runs after earlier writes have completed. Fixed-length
            // responses need no terminal frame or empty socket write.
            if (first !== undefined) this.socket.write(headBytes(first, last), complete);
            else if (TypedArrayLength(last) === 0) complete();
            else this.socket.write(last, complete);
        } catch (error) {
            callback(error);
        }
    }
    writeContinue(callback?: Function) {
        this.socket.write('HTTP/1.1 100 Continue\r\n\r\n', callback);
    }
    writeProcessing() {
        this.socket.write('HTTP/1.1 102 Processing\r\n\r\n');
    }
    _destroy(error: any, callback: Function) {
        this.socket?.destroy();
        callback(error);
    }
}

export function setupServer(server: any, opts: any, listener?: Function, secure = false): void {
    if (listener) server.on('request', listener);
    server.timeout = 0;
    server.headersTimeout = opts.headersTimeout ?? 60000;
    server.requestTimeout = opts.requestTimeout ?? 300000;
    server.keepAliveTimeout = opts.keepAliveTimeout ?? 5000;
    const sockets = new Set<any>();
    const idleSockets = new Set<any>();
    let closing = false;
    const close = server.close;
    server.close = function (callback?: Function) {
        closing = true;
        const result = ReflectApply(close, this, [callback]);
        this.closeIdleConnections();
        return result;
    };
    server.on('listening', () => {
        closing = false;
    });
    server.closeAllConnections = () => {
        const iterator = SetPrototypeValues(sockets);
        for (
            let entry = SetIteratorPrototypeNext(iterator);
            !entry.done;
            entry = SetIteratorPrototypeNext(iterator)
        )
            entry.value.destroy();
    };
    server.closeIdleConnections = () => {
        const iterator = SetPrototypeValues(idleSockets);
        for (
            let entry = SetIteratorPrototypeNext(iterator);
            !entry.done;
            entry = SetIteratorPrototypeNext(iterator)
        )
            entry.value.destroy();
    };
    server.setTimeout = (ms: number, cb?: Function) => {
        server.timeout = ms;
        if (cb) server.on('timeout', cb);
        return server;
    };
    server.on(secure ? 'secureConnection' : 'connection', (socket: any) => {
        SetPrototypeAdd(sockets, socket);
        // TCP_NODELAY is an optional transport optimization. An accepted peer
        // can disconnect before JS receives it; some platforms reject the
        // socket option in that state. Never let setsockopt failure escape the
        // HTTP connection listener and terminate the entire accept loop.
        try {
            socket.setNoDelay(opts.noDelay !== false);
        } catch (error) {
            if (
                !(error instanceof Error) ||
                !('syscall' in error) ||
                error.syscall !== 'setsockopt'
            )
                throw error;
        }
        socket.once('close', () => {
            SetPrototypeDelete(sockets, socket);
            SetPrototypeDelete(idleSockets, socket);
        });
        socket.on('timeout', () => {
            if (SetPrototypeHas(idleSockets, socket) || !server.emit('timeout', socket))
                socket.destroy();
        });
        if (server.timeout) socket.setTimeout(server.timeout);
        let current: IncomingMessage | undefined;
        // The request whose response has not finished. Losing the connection aborts it.
        let unanswered: IncomingMessage | undefined;
        let activeResponse: ServerResponse | undefined;
        let responseComplete = false;
        let responded = false;
        let parser: Parser;
        const finishExchange = () => {
            if (!current?.complete || !responseComplete || activeResponse === undefined) return;
            if (!activeResponse.shouldKeepAlive || closing || socket.readableEnded) {
                parser.detach();
                socket.resume();
                socket.end();
                return;
            }
            current = undefined;
            activeResponse = undefined;
            responseComplete = false;
            responded = false;
            SetPrototypeAdd(idleSockets, socket);
            socket.setTimeout(server.keepAliveTimeout);
            parser.resume();
        };
        const fail = (error: any) => {
            current?.destroy();
            if (!server.emit('clientError', asError(error), socket)) {
                if (socket.writable && !responded)
                    socket.end(
                        'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
                    );
                else socket.destroy();
            }
        };
        const socketError = (error: any) => fail(error);
        socket.on('error', socketError);
        parser = new Parser(
            socket,
            false,
            (head, p) => {
                if (current)
                    throw httpError('HPE_INVALID_CONSTANT', 'HTTP pipelining is not supported');
                const frame = framing(head.pairs);
                let hostSeen = false;
                for (let i = 0; i < head.pairs.length; i += 2) {
                    const name = head.pairs[i];

                    if (name.length !== 4 || StringPrototypeToLowerCase(name) !== 'host') continue;
                    if (hostSeen)
                        throw httpError('HPE_INVALID_HEADER_TOKEN', 'Duplicate Host header');
                    hostSeen = true;
                }
                const req = incoming(socket, head, false, opts.IncomingMessage ?? IncomingMessage);
                SetPrototypeDelete(idleSockets, socket);
                socket.setTimeout(server.timeout);
                current = req;
                unanswered = req;
                req._resume = () => {
                    if (current === req && !req.complete) p.resume();
                };
                const upgrade =
                    hasToken(head.headers.connection, 'upgrade') && !!head.headers.upgrade;
                if (req.method === 'CONNECT' || (upgrade && server.listenerCount('upgrade') > 0)) {
                    req.complete = true;
                    const rest = p.detach();
                    socket.removeListener('error', socketError);
                    SetPrototypeDelete(sockets, socket);
                    const event = req.method === 'CONNECT' ? 'connect' : 'upgrade';
                    if (!server.emit(event, req, socket, rest)) socket.destroy();
                    return null;
                }
                const res = new (opts.ServerResponse ?? ServerResponse)(req);
                activeResponse = res;
                res._onDone(() => {
                    responded = true;
                    responseComplete = true;
                    finishExchange();
                });
                // Registered before user listeners, like Node's resOnFinish().
                res.on('finish', () => {
                    if (unanswered === req) unanswered = undefined;
                    // Pull an unread request off the wire, so that it ends and closes and
                    // its connection can carry the next one.
                    if (!req._consuming && !req._readableState.resumeScheduled) req._dump();
                    res.socket = null;
                    res.connection = null;
                    nextTick(emitResponseClose, res);
                });
                res.on('error', () => socket.destroy());
                if (
                    head.headers.expect !== undefined &&
                    StringPrototypeToLowerCase(head.headers.expect) === '100-continue'
                ) {
                    if (server.listenerCount('checkContinue'))
                        server.emit('checkContinue', req, res);
                    else {
                        res.writeContinue();
                        server.emit('request', req, res);
                    }
                } else server.emit('request', req, res);
                return {
                    message: req,
                    mode: frame.chunked
                        ? 'chunked'
                        : frame.length === undefined
                          ? 'none'
                          : 'length',
                    length: frame.length,
                };
            },
            () => {
                // The next exchange waits for both sides of the current one. It may
                // already be buffered when the response's last native write completes.
                parser.pause();
                finishExchange();
            },
            fail,
            opts.maxHeaderSize ?? maxHeaderSize,
        );
        // HTTP sockets are half-open while sending a response, not forever
        // after an idle peer has disconnected.
        socket.once('end', () => {
            if (current === undefined) {
                parser.detach();
                socket.end();
            }
        });
        socket.once('close', () => {
            parser.detach();
            if (unanswered !== undefined) {
                unanswered.destroy(httpError('ECONNRESET', 'aborted'));
                unanswered = undefined;
            }
            if (activeResponse !== undefined && activeResponse.socket === socket)
                emitResponseClose(activeResponse);
        });
    });
}
export class HttpServer extends net.Server {
    timeout: number;
    headersTimeout: number;
    requestTimeout: number;
    keepAliveTimeout: number;
    constructor(options: any = {}, listener?: Function) {
        if (typeof options === 'function') {
            listener = options;
            options = {};
        }
        super({ ...options, allowHalfOpen: true });
        setupServer(this, options, listener);
    }
}

export class Agent extends Emitter {
    defaultPort = 80;
    protocol = 'http:';
    options: any;
    keepAlive: boolean;
    maxSockets: number;
    maxFreeSockets: number;
    maxTotalSockets: number;
    sockets: any = ObjectCreate(null);
    freeSockets: any = ObjectCreate(null);
    requests: any = ObjectCreate(null);
    private active = new Set<any>();
    constructor(options: any = {}) {
        super();
        this.options = { ...options };
        this.keepAlive = !!options.keepAlive;
        this.maxSockets = options.maxSockets ?? Infinity;
        this.maxFreeSockets = options.maxFreeSockets ?? 256;
        this.maxTotalSockets = options.maxTotalSockets ?? Infinity;
    }
    createConnection(opts: any, _callback?: Function): any {
        return net.connect(opts);
    }
    getName(opts: any): string {
        return (
            (opts.host ?? 'localhost') +
            ':' +
            (opts.port ?? this.defaultPort) +
            ':' +
            (opts.localAddress ?? '') +
            (opts.socketPath ? ':' + opts.socketPath : '')
        );
    }
    _track(socket: any): void {
        SetPrototypeAdd(this.active, socket);
        socket.once('close', () => SetPrototypeDelete(this.active, socket));
    }
    destroy(): void {
        const iterator = SetPrototypeValues(this.active);
        for (
            let entry = SetIteratorPrototypeNext(iterator);
            !entry.done;
            entry = SetIteratorPrototypeNext(iterator)
        )
            entry.value.destroy();
        SetPrototypeClear(this.active);
    }
}
export const globalAgent = new Agent();

function requestOptions(input: any, options: any, protocol: string): any {
    let result: any = {};
    if (typeof input === 'string' || input instanceof URL) {
        const url = new URL(input);
        result = {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || undefined,
            path: url.pathname + url.search,
        };
        if (url.username || url.password)
            result.auth = DecodeURIComponent(url.username) + ':' + DecodeURIComponent(url.password);
    } else result = { ...input };
    if (options && typeof options === 'object') ObjectAssign(result, options);
    result.protocol ??= protocol;
    if (result.protocol !== protocol)
        throw httpError('ERR_INVALID_PROTOCOL', 'Protocol ' + result.protocol + ' not supported');
    result.hostname ??= result.host ?? 'localhost';
    if (
        StringPrototypeStartsWith(result.hostname, '[') &&
        StringPrototypeEndsWith(result.hostname, ']')
    )
        result.hostname = StringPrototypeSlice(result.hostname, 1, -1);
    result.port = Number(result.port ?? result.defaultPort ?? (protocol === 'https:' ? 443 : 80));
    result.path ??= '/';
    result.method = StringPrototypeToUpperCase(String(result.method ?? 'GET'));
    validateHeaderName(result.method);
    if (
        typeof result.path !== 'string' ||
        RegExpPrototypeExec(/[^\x21-\xff]/, result.path) !== null
    )
        throw httpError('ERR_UNESCAPED_CHARACTERS', 'Invalid request path');
    return result;
}
export class ClientRequest extends OutgoingMessage {
    method: string;
    path: string;
    host: string;
    protocol: string;
    aborted = false;
    reusedSocket = false;
    res: IncomingMessage | null = null;
    agent: any;
    private ready: Promise<any>;
    private closedEmitted = false;
    private parser: Parser | undefined;
    private upgraded = false;
    private timeoutValue: number | undefined;
    private opts: any;
    constructor(
        input: any = {},
        options?: any,
        callback?: Function,
        protocol = 'http:',
        defaultAgent = globalAgent,
    ) {
        super();
        if (typeof options === 'function') {
            callback = options;
            options = undefined;
        }
        const opts = requestOptions(input, options, protocol);
        this.opts = opts;
        this.method = opts.method;
        this.path = opts.path;
        this.host = opts.hostname;
        this.protocol = protocol;
        this.agent = opts.agent === false ? undefined : (opts.agent ?? defaultAgent);
        if (this.agent?.protocol && this.agent.protocol !== protocol)
            throw httpError('ERR_INVALID_PROTOCOL', 'Agent protocol mismatch');
        this.applyHeaders(opts.headers);
        if (opts.setHost !== false && !this.hasHeader('host')) {
            const host = StringPrototypeIncludes(opts.hostname, ':')
                ? '[' + opts.hostname + ']'
                : opts.hostname;
            this.setHeader(
                'Host',
                host +
                    (opts.port === (opts.defaultPort ?? (protocol === 'https:' ? 443 : 80))
                        ? ''
                        : ':' + opts.port),
            );
        }
        if (opts.auth !== undefined && !this.hasHeader('authorization'))
            this.setHeader(
                'Authorization',
                'Basic ' + ReflectApply(bufferToString, bufferFrom(opts.auth), ['base64']),
            );
        if (callback) this.once('response', callback);
        this.timeoutValue = opts.timeout;
        this.ready = new Promise((resolve, reject) =>
            nextTick(() => {
                if (this.destroyed) {
                    reject(httpError('ECONNRESET', 'Request destroyed'));
                    return;
                }
                try {
                    const connectOpts = {
                        ...this.agent?.options,
                        ...opts,
                        host: opts.hostname,
                        port: opts.port,
                        // HTTP paths are not net.connect IPC paths, but socketPath is.
                        path: opts.socketPath,
                        servername: opts.servername ?? opts.hostname,
                        ALPNProtocols: protocol === 'https:' ? ['http/1.1'] : undefined,
                    };
                    delete connectOpts.headers;
                    const attach = (socket: any) => {
                        if (this.socket) return;
                        if (this.destroyed) {
                            socket.destroy();
                            reject(httpError('ECONNRESET', 'Request destroyed'));
                            return;
                        }
                        this.socket = this.connection = socket;
                        this.agent?._track?.(socket);
                        this.attach(socket);
                        resolve(socket);
                    };
                    const factory = opts.createConnection ?? this.agent?.createConnection;
                    if (factory) {
                        const socket = ReflectApply(factory, this.agent, [
                            connectOpts,
                            (err: any, socket: any) => {
                                if (err) reject(err);
                                else if (socket) attach(socket);
                            },
                        ]);
                        if (socket) attach(socket);
                    } else
                        attach(
                            protocol === 'https:'
                                ? tls.connect(connectOpts)
                                : net.connect(connectOpts),
                        );
                } catch (error) {
                    reject(error);
                }
            }),
        );
        PromisePrototypeThen(this.ready, undefined, (error) => {
            if (!this.destroyed) this.destroy(asError(error));
        });
        if (opts.signal) {
            const abort = () => this.destroy(httpError('ABORT_ERR', 'Request aborted'));
            if (opts.signal.aborted) nextTick(abort);
            else {
                opts.signal.addEventListener('abort', abort, { once: true });
                this.once('close', () => opts.signal.removeEventListener('abort', abort));
            }
        }
    }
    private attach(socket: any): void {
        const fail = (error: any) => {
            if (!this.upgraded && !this.destroyed) this.destroy(asError(error));
        };
        socket.on('error', fail);
        this.parser = new Parser(
            socket,
            true,
            (head, p) => {
                const res = incoming(
                    socket,
                    head,
                    true,
                    this.opts.IncomingMessage ?? IncomingMessage,
                );
                res._resume = () => p.resume();
                const status = res.statusCode!;
                if (
                    status === 101 ||
                    (this.method === 'CONNECT' && status >= 200 && status < 300)
                ) {
                    this.upgraded = true;
                    res.complete = true;
                    const rest = p.detach();
                    socket.removeListener('error', fail);
                    this.res = res;
                    const event = status === 101 ? 'upgrade' : 'connect';
                    if (!this.emit(event, res, socket, rest)) socket.destroy();
                    this.closedEmitted = true;
                    this.emit('close');
                    return null;
                }
                if (status < 200) {
                    if (status === 100) this.emit('continue');
                    this.emit('information', {
                        statusCode: status,
                        statusMessage: res.statusMessage,
                        httpVersion: res.httpVersion,
                        headers: res.headers,
                        rawHeaders: res.rawHeaders,
                    });
                    return null;
                }
                if (this.res) throw httpError('HPE_INVALID_CONSTANT', 'Unexpected HTTP response');
                const frame = framing(head.pairs);
                this.res = res;
                if (!this.emit('response', res)) res.resume();
                return {
                    message: res,
                    mode:
                        this.method === 'HEAD' || status === 204 || status === 304
                            ? 'none'
                            : frame.chunked
                              ? 'chunked'
                              : frame.length !== undefined
                                ? 'length'
                                : 'eof',
                    length: frame.length,
                };
            },
            () => {
                this.parser?.detach();
                socket.end();
                if (!this.closedEmitted) {
                    this.closedEmitted = true;
                    this.emit('close');
                }
            },
            fail,
            this.opts.maxHeaderSize ?? maxHeaderSize,
        );
        socket.once('close', () => {
            if (this.upgraded) return;
            if (!this.res || !this.res.complete) {
                this.res?.destroy();
                fail(httpError('ECONNRESET', 'socket hang up'));
            }
        });
        if (this.timeoutValue !== undefined)
            socket.setTimeout(this.timeoutValue, () => this.emit('timeout'));
        this.emit('socket', socket);
    }
    private head(body: boolean): string {
        return this.start(headLine(this.method + ' ' + this.path + ' HTTP/1.1'), body);
    }
    flushHeaders(): void {
        if (this.headersSent) return;
        const bytes = headBytes(
            this.head(!ArrayPrototypeIncludes(['GET', 'HEAD', 'CONNECT'], this.method)),
        );
        PromisePrototypeThen(
            this.ready,
            (socket) => socket.write(bytes),
            (error) => this.destroy(asError(error)),
        );
    }
    _write(chunk: any, _encoding: any, callback: any) {
        PromisePrototypeThen(
            PromisePrototypeThen(this.ready, (socket) => {
                const first = this.headersSent ? undefined : this.head(true);
                const bytes = this.frame(chunk);
                socket.write(first === undefined ? bytes : headBytes(first, bytes), callback);
            }),
            undefined,
            callback,
        );
    }
    _final(callback: any) {
        PromisePrototypeThen(
            PromisePrototypeThen(this.ready, (socket) => {
                if (
                    !this.headersSent &&
                    !this.hasHeader('content-length') &&
                    !this.hasHeader('transfer-encoding') &&
                    !ArrayPrototypeIncludes(['GET', 'HEAD', 'CONNECT'], this.method)
                )
                    this.setHeader('Content-Length', '0');
                const first = this.headersSent ? undefined : this.head(false);
                const last = this.finishBytes();

                // Earlier writes have completed, so an empty final frame needs no write.
                if (first !== undefined) socket.write(headBytes(first, last), callback);
                else if (TypedArrayLength(last) === 0) callback();
                else socket.write(last, callback);
            }),
            undefined,
            callback,
        );
    }
    abort(): void {
        if (!this.aborted) {
            this.aborted = true;
            nextTick(() => this.emit('abort'));
            this.destroy();
        }
    }
    setTimeout(ms: number, callback?: Function): this {
        this.timeoutValue = ms;
        return super.setTimeout(ms, callback);
    }
    setNoDelay(enabled = true): void {
        PromisePrototypeThen(this.ready, (socket) => socket.setNoDelay(enabled), noop);
    }
    setSocketKeepAlive(enabled = true, delay = 0): void {
        PromisePrototypeThen(this.ready, (socket) => socket.setKeepAlive(enabled, delay), noop);
    }
    _destroy(error: any, callback: Function) {
        if (!this.upgraded) {
            this.parser?.detach();
            this.socket?.destroy();
        }
        callback(error);
    }
}

// Node lists these methods in `for...in`. Accessors such as `headersSent` stay hidden.
enumerableMethods(IncomingMessage.prototype, [
    'setTimeout',
    '_read',
    '_destroy',
    '_addHeaderLines',
    '_addHeaderLine',
    '_addHeaderLineDistinct',
    '_dumpAndCloseReadable',
    '_dump',
]);
enumerableMethods(OutgoingMessage.prototype, [
    '_isLenientHeaderValidation',
    '_renderHeaders',
    'cork',
    'uncork',
    'setTimeout',
    'destroy',
    '_send',
    '_writeRaw',
    '_storeHeader',
    'setHeader',
    'setHeaders',
    'appendHeader',
    'getHeader',
    'getHeaderNames',
    'getRawHeaderNames',
    'getHeaders',
    'hasHeader',
    'removeHeader',
    '_implicitHeader',
    'write',
    'addTrailers',
    'end',
    '_finish',
    '_flush',
    '_flushOutput',
    'flushHeaders',
    'pipe',
]);
enumerableMethods(ServerResponse.prototype, [
    '_finish',
    'assignSocket',
    'detachSocket',
    'writeInformation',
    'writeContinue',
    'writeProcessing',
    'writeEarlyHints',
    '_implicitHeader',
    'writeHead',
    'writeHeader',
]);
enumerableMethods(ClientRequest.prototype, [
    '_finish',
    '_implicitHeader',
    'abort',
    'destroy',
    'onSocket',
    '_deferToConnect',
    'setTimeout',
    'setNoDelay',
    'setSocketKeepAlive',
    'clearTimeout',
]);
