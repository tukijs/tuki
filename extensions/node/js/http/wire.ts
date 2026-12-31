// HTTP/1 message framing over an existing Node socket. Head parsing is native.
import {
    bufferAlloc,
    bufferAllocUnsafe,
    bufferConcat,
    bufferFrom,
    bufferIndexOf,
    bufferSubarray,
    bufferToString,
    kMaxLength,
} from 'tuki:node/buffer';
import { primordials } from 'tuki:core/primordials';
import { parseHead, encodeHead } from 'tuki:http/ops';

const {
    Error,
    String,
    MathMin,
    NumberParseInt,
    StringPrototypeIndexOf,
    StringPrototypeSlice,
    ArrayPrototypeIncludes,
    ArrayPrototypePush,
    Number,
    NumberIsSafeInteger,
    NumberPrototypeToString,
    ObjectHasOwn,
    RegExpPrototypeExec,
    StringPrototypeSplit,
    StringPrototypeToLowerCase,
    StringPrototypeTrim,
    TypedArrayByteLength,
    TypedArraySet,
    TypedArrayTag,
    ReflectApply,
    TypedArrayLength,
} = primordials;
const headerNamePattern = /^[!#$%&'*+\-.^_\x60|~0-9A-Za-z]+$/;
const invalidHeaderValuePattern = /[^\t\x20-\x7e\x80-\xff]/;
const decimalPattern = /^[0-9]+$/;
const hexPattern = /^[0-9a-fA-F]+$/;

export const maxHeaderSize = 16 * 1024;
const emptyBuffer = bufferAlloc(0);
const chunkTerminator = bufferFrom('\r\n');
export function httpError(code: string, message: string): Error {
    const error: any = new Error(message);
    error.code = code;
    return error;
}
export function validateHeaderName(name: string): void {
    if (typeof name !== 'string' || RegExpPrototypeExec(headerNamePattern, name) === null)
        throw httpError('ERR_INVALID_HTTP_TOKEN', 'Invalid HTTP header name: ' + name);
}

// Lowercase forms of header names that passed validation. Servers set the same few names on
// every response, so a lookup here replaces the pattern check and the lowercase conversion.
// The limit keeps arbitrary names from growing the table without bound.
const validatedNames = { __proto__: null } as Record<string, string>;
const maxValidatedNames = 512;
let validatedNameCount = 0;

/** Validates a header name and returns its lowercase form. */
export function headerKey(name: string): string {
    // Only a string may be used as a key, because a key conversion can call user code.
    const known = typeof name === 'string' ? validatedNames[name] : undefined;

    if (known !== undefined) return known;

    validateHeaderName(name);

    const key = StringPrototypeToLowerCase(name);

    if (validatedNameCount < maxValidatedNames) {
        validatedNames[name] = key;
        validatedNameCount++;
    }

    return key;
}
export function validateHeaderValue(name: string, value: any): void {
    if (value === undefined)
        throw httpError('ERR_HTTP_INVALID_HEADER_VALUE', 'Invalid value for header ' + name);
    if (RegExpPrototypeExec(invalidHeaderValuePattern, String(value)) !== null)
        throw httpError('ERR_INVALID_CHAR', 'Invalid character in header ' + name);
}
// Node joins repeated headers with ", " except for these, where it keeps the first value.
const singleValueHeaders = [
    'age',
    'authorization',
    'content-length',
    'content-type',
    'etag',
    'expires',
    'from',
    'host',
    'if-modified-since',
    'if-unmodified-since',
    'last-modified',
    'location',
    'max-forwards',
    'proxy-authorization',
    'referer',
    'retry-after',
    'server',
    'user-agent',
];

/**
 * `message.headers`. Like Node, this is an ordinary object, so code may call
 * `headers.hasOwnProperty()`. Names that match Object.prototype members are stored as own
 * properties, and a `__proto__` header is dropped.
 */
export function headerObject(pairs: string[]): any {
    const result = {};

    for (let index = 0; index < pairs.length; index += 2) {
        const name = StringPrototypeToLowerCase(pairs[index]);
        const value = pairs[index + 1];

        if (name === '__proto__') {
            continue;
        }

        if (!ObjectHasOwn(result, name)) {
            result[name] = name === 'set-cookie' ? [value] : value;
        } else if (name === 'set-cookie') {
            ArrayPrototypePush(result[name], value);
        } else if (name === 'cookie') {
            result[name] += '; ' + value;
        } else if (!ArrayPrototypeIncludes(singleValueHeaders, name)) {
            result[name] += ', ' + value;
        }
    }

    return result;
}
// Whether a comma-separated header value such as Connection lists `token`, which must be
// lowercase. Most values hold a single token, so that case avoids splitting the list.
export function hasToken(value: any, token: string): boolean {
    if (value === undefined || value === null || value === '') return false;

    const list = StringPrototypeToLowerCase(String(value));

    if (list === token) return true;

    const items = StringPrototypeSplit(list, ',');

    for (let index = 0; index < items.length; index++) {
        if (StringPrototypeTrim(items[index]) === token) return true;
    }

    return false;
}
export type Framing = { chunked: boolean; length: number | undefined };

/** Records a Content-Length or Transfer-Encoding header. `name` must be lowercase. */
export function frameHeader(frame: Framing, name: string, value: string): void {
    if (name === 'content-length') {
        const length = StringPrototypeTrim(value);

        if (
            frame.length !== undefined ||
            RegExpPrototypeExec(decimalPattern, length) === null ||
            !NumberIsSafeInteger(Number(length))
        )
            throw httpError('HPE_UNEXPECTED_CONTENT_LENGTH', 'Invalid or duplicate Content-Length');
        frame.length = Number(length);
    } else if (name === 'transfer-encoding') {
        if (frame.chunked || StringPrototypeToLowerCase(StringPrototypeTrim(value)) !== 'chunked')
            throw httpError('HPE_INVALID_TRANSFER_ENCODING', 'Unsupported Transfer-Encoding');
        frame.chunked = true;
    }
}
export function checkFraming(frame: Framing): void {
    if (frame.chunked && frame.length !== undefined)
        throw httpError(
            'HPE_UNEXPECTED_CONTENT_LENGTH',
            'Transfer-Encoding conflicts with Content-Length',
        );
}
export function framing(pairs: string[]): Framing {
    const frame: Framing = { chunked: false, length: undefined };

    for (let i = 0; i < pairs.length; i += 2) {
        const name = pairs[i];

        // Only the lengths of content-length and transfer-encoding need a closer look.
        if (name.length === 14 || name.length === 17) {
            frameHeader(frame, StringPrototypeToLowerCase(name), pairs[i + 1]);
        }
    }

    checkFraming(frame);

    return frame;
}
/** One `name: value` line of a head, after validating the value as Node does on send. */
export function headerLine(name: string, value: string): string {
    if (RegExpPrototypeExec(invalidHeaderValuePattern, value) !== null)
        throw httpError('ERR_INVALID_CHAR', 'Invalid character in header ' + name);

    return name + ': ' + value + '\r\n';
}
/** Validates a request or status line before it starts a head. */
export function headLine(line: string): string {
    if (RegExpPrototypeExec(invalidHeaderValuePattern, line) !== null)
        throw httpError('ERR_INVALID_CHAR', 'Invalid character in HTTP head');

    return line + '\r\n';
}
export type Head = {
    version: string;
    first: string;
    second: string;
    pairs: string[];
    headers: any;
};
type Body = { message: any; mode: 'none' | 'length' | 'chunked' | 'eof'; length?: number };

export class Parser {
    private buffer = bufferAlloc(0);
    private mode = 'head';
    private remaining = 0;
    private body: any;
    private stopped = false;
    private blocked = false;
    private socketPaused = false;
    private pumping = false;
    private eof = false;
    private onData = (bytes: any) => {
        if (this.stopped) return;
        this.buffer =
            TypedArrayLength(this.buffer) === 0 ? bytes : bufferConcat([this.buffer, bytes]);
        if (this.blocked) this.pauseSocket();
        else this.pump();
    };
    private onEnd = () => {
        this.eof = true;
        this.pump();
    };
    constructor(
        private socket: any,
        private response: boolean,
        private onHead: (head: Head, parser: Parser) => Body | null,
        private onComplete: () => void,
        private onError: (error: any) => void,
        private limit = maxHeaderSize,
    ) {
        socket.on('data', this.onData);
        socket.on('end', this.onEnd);
    }
    detach(): any {
        this.stopped = true;
        this.socket.removeListener('data', this.onData);
        this.socket.removeListener('end', this.onEnd);
        const head = this.buffer;
        this.buffer = bufferAlloc(0);
        // The shared empty buffer must not reach user code.
        return head === emptyBuffer ? bufferAlloc(0) : head;
    }
    // The socket is paused only when data arrives while parsing is blocked. A client rarely
    // sends its next request before the current response ends, and pausing a socket
    // for every request is expensive.
    pause(): void {
        this.blocked = true;
    }
    resume(): void {
        if (this.stopped) return;
        this.blocked = false;
        this.pump();
        if (!this.blocked && !this.stopped && this.socketPaused) {
            this.socketPaused = false;
            this.socket.resume();
        }
    }
    private pauseSocket(): void {
        if (this.socketPaused) return;
        this.socketPaused = true;
        this.socket.pause();
    }
    private consume(n: number): any {
        const bytes = ReflectApply(bufferSubarray, this.buffer, [0, n]);
        this.skip(n);
        return bytes;
    }
    // Drops bytes without creating a view of them. Creating views is expensive in LibJS,
    // and a request usually leaves nothing behind its head.
    private skip(n: number): void {
        this.buffer =
            n === TypedArrayLength(this.buffer)
                ? emptyBuffer
                : ReflectApply(bufferSubarray, this.buffer, [n]);
    }
    private push(n: number): void {
        if (n === 0) return;
        if (!this.body.push(this.consume(n))) {
            this.blocked = true;
            this.pauseSocket();
        }
    }
    private complete(): void {
        const message = this.body;
        this.body = undefined;
        this.mode = 'head';
        this.remaining = 0;
        message.complete = true;
        message.push(null);
        this.onComplete();
    }
    private pump(): void {
        if (this.pumping || this.stopped || this.blocked) return;
        this.pumping = true;
        try {
            while (!this.stopped && !this.blocked) {
                if (this.mode === 'head') {
                    if (TypedArrayLength(this.buffer) === 0) break;
                    // Limit bytes passed to the native parser, including on partial heads.
                    const parsed = parseHead(
                        TypedArrayLength(this.buffer) <= this.limit + 1
                            ? this.buffer
                            : ReflectApply(bufferSubarray, this.buffer, [0, this.limit + 1]),
                        this.response,
                    );
                    if (parsed === undefined) {
                        if (TypedArrayLength(this.buffer) > this.limit)
                            throw httpError('HPE_HEADER_OVERFLOW', 'HTTP header too large');
                        break;
                    }
                    const offset = parsed[0];
                    const pairs = parsed[4];
                    if (offset > this.limit)
                        throw httpError('HPE_HEADER_OVERFLOW', 'HTTP header too large');
                    this.skip(offset);
                    const result = this.onHead(
                        {
                            version: '1.' + parsed[1],
                            first: parsed[2],
                            second: parsed[3],
                            pairs,
                            headers: headerObject(pairs),
                        },
                        this,
                    );
                    if (this.stopped) break;
                    if (result === null) continue;
                    this.body = result.message;
                    this.mode = result.mode;
                    this.remaining = result.length ?? 0;
                    if (this.mode === 'none' || (this.mode === 'length' && this.remaining === 0))
                        this.complete();
                } else if (this.mode === 'length' || this.mode === 'chunk-data') {
                    if (this.remaining === 0) {
                        if (this.mode === 'length') this.complete();
                        else this.mode = 'chunk-crlf';
                        continue;
                    }
                    if (TypedArrayLength(this.buffer) === 0) break;
                    const n = MathMin(this.remaining, TypedArrayLength(this.buffer), 64 * 1024);
                    this.remaining -= n;
                    this.push(n);
                } else if (this.mode === 'eof') {
                    if (!TypedArrayLength(this.buffer)) {
                        if (this.eof) this.complete();
                        break;
                    }
                    this.push(MathMin(TypedArrayLength(this.buffer), 64 * 1024));
                } else if (this.mode === 'chunked') {
                    const end = ReflectApply(bufferIndexOf, this.buffer, ['\r\n']) as number;
                    if (end < 0) {
                        if (TypedArrayLength(this.buffer) > 1024)
                            throw httpError('HPE_INVALID_CHUNK_SIZE', 'Chunk size too long');
                        break;
                    }
                    if (end > 1024)
                        throw httpError('HPE_INVALID_CHUNK_SIZE', 'Chunk size too long');
                    const line = ReflectApply(bufferToString, this.consume(end + 2), [
                        'latin1',
                        0,
                        end,
                    ]);
                    const size = StringPrototypeSplit(line, ';', 1)[0];
                    const n = NumberParseInt(size, 16);
                    if (RegExpPrototypeExec(hexPattern, size) === null || !NumberIsSafeInteger(n))
                        throw httpError('HPE_INVALID_CHUNK_SIZE', 'Invalid chunk size');
                    this.remaining = n;
                    this.mode = n === 0 ? 'trailers' : 'chunk-data';
                } else if (this.mode === 'chunk-crlf') {
                    if (TypedArrayLength(this.buffer) < 2) break;
                    if (ReflectApply(bufferToString, this.consume(2), ['latin1']) !== '\r\n')
                        throw httpError('HPE_INVALID_CHUNK_SIZE', 'Invalid chunk terminator');
                    this.mode = 'chunked';
                } else if (this.mode === 'trailers') {
                    if (
                        TypedArrayLength(this.buffer) >= 2 &&
                        this.buffer[0] === 13 &&
                        this.buffer[1] === 10
                    ) {
                        this.skip(2);
                        this.complete();
                        continue;
                    }
                    const end = ReflectApply(bufferIndexOf, this.buffer, ['\r\n\r\n']) as number;
                    if (end < 0) {
                        if (TypedArrayLength(this.buffer) > this.limit)
                            throw httpError('HPE_HEADER_OVERFLOW', 'Trailers too large');
                        break;
                    }
                    if (end > this.limit)
                        throw httpError('HPE_HEADER_OVERFLOW', 'Trailers too large');
                    const lines = StringPrototypeSplit(
                        ReflectApply(bufferToString, this.consume(end + 4), ['latin1', 0, end]),
                        '\r\n',
                    );
                    const pairs: string[] = [];
                    for (let i = 0; i < lines.length; i++) {
                        const line = lines[i];
                        const colon = StringPrototypeIndexOf(line, ':');
                        if (colon <= 0)
                            throw httpError('HPE_INVALID_HEADER_TOKEN', 'Invalid trailer');
                        const name = StringPrototypeSlice(line, 0, colon),
                            value = StringPrototypeTrim(StringPrototypeSlice(line, colon + 1));
                        validateHeaderName(name);
                        validateHeaderValue(name, value);
                        if (
                            ArrayPrototypeIncludes(
                                [
                                    'content-length',
                                    'transfer-encoding',
                                    'host',
                                    'connection',
                                    'upgrade',
                                ],
                                StringPrototypeToLowerCase(name),
                            )
                        )
                            throw httpError('HPE_INVALID_HEADER_TOKEN', 'Forbidden trailer');
                        ArrayPrototypePush(pairs, name, value);
                    }
                    this.body.rawTrailers = pairs;
                    this.body.trailers = headerObject(pairs);
                    this.complete();
                }
            }
            if (
                this.eof &&
                !this.stopped &&
                !this.blocked &&
                (this.mode !== 'head' || TypedArrayLength(this.buffer) !== 0)
            )
                throw httpError('HPE_INVALID_EOF_STATE', 'Unexpected end of HTTP message');
        } catch (error) {
            this.detach();
            this.onError(error);
        } finally {
            this.pumping = false;
        }
    }
}
/**
 * Encodes a head built from validated Latin-1 text, followed by `body` when given, into one
 * Buffer, so that both go to the socket in a single write.
 */
export function headBytes(head: string, body?: Uint8Array): Uint8Array {
    const bodyLength = body === undefined ? 0 : TypedArrayByteLength(body);
    const bytes = bufferAllocUnsafe(head.length + bodyLength);

    encodeHead(bytes, head);

    if (bodyLength !== 0) {
        TypedArraySet(bytes, body, head.length);
    }

    return bytes;
}

/** Frame a chunk in one Buffer so the socket still receives a single write. */
export function chunkBytes(body: Uint8Array, length: number): Uint8Array {
    const prefix = NumberPrototypeToString(length, 16) + '\r\n';
    const offset = prefix.length;
    const size = offset + TypedArrayByteLength(body) + 2;
    // Use concat's existing error behavior for unsupported views or oversized frames.
    if (size > kMaxLength || TypedArrayTag(body) !== 'Uint8Array') {
        return bufferConcat([bufferFrom(prefix), body, chunkTerminator]);
    }

    const bytes = bufferAllocUnsafe(size);
    encodeHead(bytes, prefix);
    TypedArraySet(bytes, body, offset);
    // Read the view length again, as concat does. A shared buffer may grow.
    TypedArraySet(bytes, chunkTerminator, offset + TypedArrayByteLength(body));

    return bytes;
}
