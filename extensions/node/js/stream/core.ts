// Event-driven Node stream compatibility. Web Streams use their own implementation.
import { primordials } from 'tuki:core/primordials';
import { lazyModule } from 'tuki:core/lazy';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import {
    bufferFrom,
    bufferConcat,
    bufferPrototype,
    bufferSlice,
    encodingName,
} from 'tuki:node/buffer';
import { codedError, invalidArgType } from 'tuki:node/errors';
import { queueNextTick } from 'tuki:node/ops';
import { peekStdio } from 'tuki:node/stdio-config';
import {
    ReadableStream,
    WritableStream,
    isReadableStream,
    isWritableStream,
    isReadableStreamDisturbed,
    isReadableStreamClosed,
    isReadableStreamErrored,
    acquireDefaultReader,
    readDefaultReader,
    cancelDefaultReader,
    releaseDefaultReader,
    acquireWriter,
    writeWriter,
    closeWriter,
    abortWriter,
    releaseWriter,
} from 'tuki:streams/private';

import {
    addAbortAlgorithm,
    removeAbortAlgorithm,
    isAborted,
    abortReason,
} from 'tuki:events/algorithms';
import { isAbortSignal } from 'tuki:events/interfaces';

const {
    ArrayPrototypePush,
    ArrayPrototypeShift,
    ArrayPrototypeUnshift,
    ArrayPrototypeSlice,
    ObjectDefineProperty,
    ObjectGetOwnPropertyDescriptor,
    ObjectGetOwnPropertyNames,
    ObjectGetPrototypeOf,
    ObjectSetPrototypeOf,
    FunctionPrototypeSymbolHasInstance,
    ReflectApply,
    ReflectConstruct,
    ReflectOwnKeys,
    Symbol,
    SymbolHasInstance,
    Promise: PromiseCtor,
    PromisePrototypeThen,
    SymbolIterator,
    SymbolAsyncIterator,
    TypedArrayTag,
    TypedArrayLength,
    TypedArrayBuffer,
    TypedArrayByteOffset,
    TypedArrayByteLength,
    Uint8Array,
    MathMin,
    NumberIsInteger,
    NumberIsNaN,
    NumberParseInt,
    RangeError,
    Error,
    TypeError,
} = primordials;

const Emitter = EventEmitter as any;
const noop = () => {};
const loadStreamUtilities = lazyModule<typeof import('tuki:node-stream/utilities')>(
    'tuki:node-stream/utilities',
);
let byteHighWaterMark = 64 * 1024;
let objectHighWaterMark = 16;

/**
 * Node assigns most stream and HTTP methods to prototypes, so `for...in` lists them. Some
 * packages rely on that: Next.js copies a buffered Readable onto a request with `for...in`.
 * Mark the methods Node exposes this way as enumerable, without changing their values.
 */
export function enumerableMethods(prototype: object, names: readonly string[]): void {
    for (let index = 0; index < names.length; index++) {
        const name = names[index];
        const descriptor = ObjectGetOwnPropertyDescriptor(prototype, name);
        if (descriptor === undefined || typeof descriptor.value !== 'function') continue;
        descriptor.enumerable = true;
        ObjectDefineProperty(prototype, name, descriptor);
    }
}

export function getDefaultHighWaterMark(objectMode: boolean): number {
    return objectMode ? objectHighWaterMark : byteHighWaterMark;
}
export function setDefaultHighWaterMark(objectMode: boolean, value: number): void {
    if (!NumberIsInteger(value) || value < 0) throw new RangeError('Invalid highWaterMark');
    if (objectMode) objectHighWaterMark = value;
    else byteHighWaterMark = value;
}
function waterMark(options, side, mode) {
    const value =
        options[side + 'HighWaterMark'] ?? options.highWaterMark ?? getDefaultHighWaterMark(mode);
    if (!NumberIsInteger(value) || value < 0) throw new RangeError('Invalid highWaterMark');
    return value;
}
// A destination that is process.stdout or process.stderr already exists, so peeking
// neither creates the streams nor reads the replaceable `process` global.
function isProcessOutput(stream) {
    return stream === peekStdio(1) || stream === peekStdio(2);
}
function streamError(code: string, message: string) {
    return codedError(Error, code, message);
}
// Node raises ERR_STREAM_NULL_VALUES as a TypeError.
function nullValuesError() {
    return codedError(TypeError, 'ERR_STREAM_NULL_VALUES', 'May not write null values to stream');
}
function chunkSize(chunk, mode: boolean): number {
    return mode ? 1 : typeof chunk === 'string' ? chunk.length : TypedArrayLength(chunk);
}
function bytes(chunk, encoding?) {
    if (typeof chunk === 'string') return bufferFrom(chunk, encoding);
    if (TypedArrayTag(chunk) === 'Uint8Array') {
        // Like Node, a Buffer is kept as is and other Uint8Arrays become Buffers over the
        // same memory.
        if (ObjectGetPrototypeOf(chunk) === bufferPrototype) return chunk;
        return bufferFrom(
            TypedArrayBuffer(chunk),
            TypedArrayByteOffset(chunk),
            TypedArrayByteLength(chunk),
        );
    }
    throw invalidArgType('chunk', 'a string, Buffer, or Uint8Array', chunk);
}
function callbackOf(callback) {
    if (callback == null) return noop;
    if (typeof callback !== 'function')
        throw invalidArgType('callback', 'of type function', callback);
    return callback;
}
function schedule(callback) {
    queueNextTick(callback);
}

function initStream(stream, options) {
    stream.destroyed = false;
    stream.closed = false;
    stream.errored = null;
    stream._emitClose = options.emitClose !== false;
    stream._autoDestroy = options.autoDestroy !== false;
    stream._constructed = true;
    stream._destroyAfterConstruct = undefined;
    if (typeof options.destroy === 'function') stream._destroy = options.destroy;
    if (typeof options.construct === 'function') stream._construct = options.construct;
    if (typeof stream._construct === 'function') {
        stream._constructed = false;
        schedule(() => {
            let done = false;
            const callback = (error) => {
                if (done) return;
                done = true;
                stream._constructed = true;
                if (stream.destroyed) {
                    if (error != null && stream.errored == null) stream.errored = error;
                    const destroy = stream._destroyAfterConstruct;
                    stream._destroyAfterConstruct = undefined;
                    destroy?.();
                } else if (error) stream.destroy(error);
                else {
                    const readable = stream._readableState;
                    if (readable?.needReadable) maybeReadMore(stream, readable);
                    stream._writableState && writeNext(stream);
                }
            };
            try {
                stream._construct(callback);
            } catch (error) {
                callback(error);
            }
        });
    }
    if (options.signal) attachAbort(options.signal, stream);
}

class StreamImpl extends Emitter {
    declare destroyed: boolean;
    declare closed: boolean;
    declare errored: any;
    declare _readableState: any;
    declare _writableState: any;
    declare _emitClose: boolean;
    declare _autoDestroy: boolean;
    declare _constructed: boolean;
    declare _destroyAfterConstruct: (() => void) | undefined;

    constructor(options: any = {}) {
        super();
        initStream(this, options);
    }
    _construct?(callback: (error?: unknown) => void): void;
    _destroy(error, callback) {
        callback(error);
    }

    destroy(error?: any): this {
        if (this.destroyed) return this;
        this.destroyed = true;
        if (error != null) this.errored = error;
        const r = this._readableState;
        if (r) {
            r.queue.length = 0;
            r.length = 0;
        }
        const w = this._writableState;
        if (w) {
            const failure = error ?? streamError('ERR_STREAM_DESTROYED', 'Stream destroyed');
            const pending = ArrayPrototypeSlice(w.queue);
            w.queue.length = 0;
            w.length = 0;
            if (w.active) {
                ArrayPrototypeUnshift(pending, w.active);
                w.active = null;
            }
            for (let i = 0; i < pending.length; i++) {
                const item = pending[i];
                if (!item.done) {
                    item.done = true;
                    schedule(() => item.callback(failure));
                }
            }
            const callbacks = w.endCallbacks;
            w.endCallbacks = [];
            for (let i = 0; i < callbacks.length; i++) schedule(() => callbacks[i](failure));
        }
        let done = false;
        const complete = (failure) => {
            if (done) return;
            done = true;
            if (failure != null) this.errored = failure;
            // Like Node, only an error that _destroy() passes on is emitted.
            schedule(() => {
                this.closed = true;
                if (failure != null) this.emit('error', failure);
                if (this._emitClose) this.emit('close');
            });
        };
        const destroy = () => {
            try {
                this._destroy(this.errored, complete);
            } catch (failure) {
                complete(failure);
            }
        };
        if (this._constructed) destroy();
        else this._destroyAfterConstruct = destroy;
        return this;
    }
    pipe(destination: any, options?: any): any {
        return legacyPipe(this, destination, options);
    }
}

// Node's pipe for the legacy Stream base class, which older packages such as mute-stream
// extend. It relies only on 'data', 'end' and 'close' events, not on Readable state.
function legacyPipe(source, destination, options) {
    let ended = false;

    function ondata(chunk) {
        if (destination.writable && destination.write(chunk) === false && source.pause) {
            source.pause();
        }
    }
    function ondrain() {
        if (source.readable && source.resume) source.resume();
    }
    function onend() {
        if (ended) return;
        ended = true;
        destination.end();
    }
    function onclose() {
        if (ended) return;
        ended = true;
        if (typeof destination.destroy === 'function') destination.destroy();
    }
    function onerror(this: any, error) {
        cleanup();
        if (this.listenerCount('error') === 0) this.emit('error', error);
    }
    function cleanup() {
        source.removeListener('data', ondata);
        destination.removeListener('drain', ondrain);
        source.removeListener('end', onend);
        source.removeListener('close', onclose);
        source.removeListener('error', onerror);
        destination.removeListener('error', onerror);
        source.removeListener('end', cleanup);
        source.removeListener('close', cleanup);
        destination.removeListener('close', cleanup);
    }

    source.on('data', ondata);
    destination.on('drain', ondrain);

    // Standard streams stay open, and `end: false` keeps the destination writable.
    if (!destination._isStdio && options?.end !== false) {
        source.on('end', onend);
        source.on('close', onclose);
    }

    source.prependListener('error', onerror);
    destination.prependListener('error', onerror);
    source.on('end', cleanup);
    source.on('close', cleanup);
    destination.on('close', cleanup);
    destination.emit('pipe', source);

    return destination;
}

function autoDestroy(stream) {
    if (
        stream._autoDestroy &&
        (!stream._readableState || stream._readableState.endEmitted) &&
        (!stream._writableState || stream._writableState.finished)
    )
        stream.destroy();
}
function attachAbort(signal, stream) {
    if (!isAbortSignal(signal)) throw invalidArgType('signal', 'an AbortSignal', signal);
    const abort = () => {
        const error = streamError('ABORT_ERR', 'The operation was aborted') as Error & {
            cause: unknown;
        };
        error.name = 'AbortError';
        error.cause = abortReason(signal);
        stream.destroy(error);
    };
    if (isAborted(signal)) schedule(abort);
    else {
        addAbortAlgorithm(signal, abort);
        stream.once('close', () => removeAbortAlgorithm(signal, abort));
    }
}
export function addAbortSignal(signal, stream) {
    attachAbort(signal, stream);
    return stream;
}

const kStream = Symbol('kStream');

// The accessors live on the prototype because defining them in an object literal allocates
// a function for each one on every stream.
class ReadableState {
    declare [kStream]: any;
    declare queue: any[];
    declare length: number;
    declare objectMode: boolean;
    declare highWaterMark: number;
    declare ended: boolean;
    declare endEmitted: boolean;
    declare reading: boolean;
    // True while _read() runs and until it first runs. Chunks pushed meanwhile are
    // queued rather than emitted synchronously, as in Node.
    declare sync: boolean;
    declare flowing: boolean | null;
    // These follow the fields of the same names in Node's ReadableState.
    declare needReadable: boolean;
    declare emittedReadable: boolean;
    declare readableListening: boolean;
    declare resumeScheduled: boolean;
    declare paused: boolean | null;
    declare readingMore: boolean;
    declare endScheduled: boolean;
    // 'readable' for the end of the stream, skipped because nobody was listening.
    declare eofReadablePending: boolean;
    declare didRead: boolean;
    declare decoder: any;
    declare encoding: string | null;
    declare pipes: any[];
    declare awaitingDrain: any[];

    constructor(stream, options) {
        const mode = !!(options.objectMode || options.readableObjectMode);

        this[kStream] = stream;
        this.queue = [];
        this.length = 0;
        this.objectMode = mode;
        this.highWaterMark = waterMark(options, 'readable', mode);
        this.ended = options.readable === false;
        this.endEmitted = options.readable === false;
        this.reading = false;
        this.sync = true;
        this.flowing = null;
        this.needReadable = false;
        this.emittedReadable = false;
        this.readableListening = false;
        this.resumeScheduled = false;
        this.paused = null;
        this.readingMore = false;
        this.endScheduled = false;
        this.eofReadablePending = false;
        this.didRead = false;
        this.decoder = null;
        this.encoding = null;
        this.pipes = [];
        this.awaitingDrain = [];
    }
    // Node exposes the unread buffer to consumers such as Undici.
    // Always return the current queue, including after setEncoding().
    get buffer() {
        return this.queue;
    }
    get bufferIndex() {
        return 0;
    }
    get destroyed() {
        return this[kStream].destroyed;
    }
    get closeEmitted() {
        const stream = this[kStream];

        return stream.closed && stream._emitClose;
    }
    get errored() {
        return this[kStream].errored;
    }
}

function initReadable(stream, options) {
    stream._readableState = new ReadableState(stream, options);
    if (typeof options.read === 'function') stream._read = options.read;
    if (options.encoding) stream.setEncoding(options.encoding);
}
// The functions below follow Node's lib/internal/streams/readable.js, so _read() calls,
// 'data' and 'readable' events happen in the same order as in Node.
function canPushMore(s): boolean {
    return !s.ended && (s.length < s.highWaterMark || s.length === 0);
}
function emitReadable(stream) {
    const s = stream._readableState;
    s.needReadable = false;
    if (s.emittedReadable) return;
    s.emittedReadable = true;
    schedule(() => emitReadableNow(stream));
}
function emitReadableNow(stream) {
    const s = stream._readableState;
    if (!stream.destroyed && !stream.errored && (s.length || s.ended)) {
        stream.emit('readable');
        s.emittedReadable = false;
    }
    // A paused stream below its high-water mark needs another 'readable' event later.
    // A flowing stream is driven by flow() instead.
    if (!s.flowing && !s.ended && s.length <= s.highWaterMark) s.needReadable = true;
    flow(stream);
}
function flow(stream) {
    const s = stream._readableState;
    while (s.flowing && stream.read() !== null);
}
// Reads ahead until the buffer reaches the high-water mark, after the current tick.
function maybeReadMore(stream, s) {
    if (s.readingMore || s.reading || !stream._constructed) return;
    s.readingMore = true;
    schedule(() => {
        while (
            !s.reading &&
            !s.ended &&
            (s.length < s.highWaterMark || (s.flowing && s.length === 0))
        ) {
            const length = s.length;
            stream.read(0);
            if (length === s.length) break;
        }
        s.readingMore = false;
    });
}
function endReadable(stream) {
    const s = stream._readableState;
    if (s.endEmitted || s.endScheduled) return;
    s.ended = true;
    s.endScheduled = true;
    schedule(() => {
        s.endScheduled = false;
        if (stream.destroyed || stream.errored || s.endEmitted || s.length !== 0) return;
        s.endEmitted = true;
        stream.emit('end');
        autoDestroy(stream);
    });
}
function onEofChunk(stream, s) {
    if (s.ended) return;
    if (s.decoder) {
        const tail = s.decoder.end();
        if (tail.length) {
            ArrayPrototypePush(s.queue, tail);
            s.length += s.objectMode ? 1 : tail.length;
        }
    }
    s.ended = true;
    if (s.sync) {
        // Inside _read(), wait for the next tick so that flow() does not run within read().
        if (s.flowing || s.needReadable || stream.listenerCount('readable') > 0) {
            emitReadable(stream);
        } else {
            s.eofReadablePending = true;
        }
    } else {
        s.needReadable = false;
        s.emittedReadable = true;
        emitReadableNow(stream);
    }
}
function take(stream, size?: number) {
    const s = stream._readableState;
    if (!s.queue.length) return null;
    if (s.objectMode) {
        s.length--;
        return ArrayPrototypeShift(s.queue);
    }
    let remaining = size === undefined ? s.length : MathMin(size, s.length);
    if (remaining <= 0) return null;
    const parts = [];
    let text = '';
    const count = remaining;
    while (remaining > 0 && s.queue.length) {
        const first = s.queue[0];
        const length = chunkSize(first, false);
        const n = MathMin(length, remaining);
        const piece =
            n === length
                ? first
                : typeof first === 'string'
                  ? primordials.StringPrototypeSlice(first, 0, n)
                  : ReflectApply(bufferSlice, first, [0, n]);
        if (n === length) ArrayPrototypeShift(s.queue);
        else
            s.queue[0] =
                typeof first === 'string'
                    ? primordials.StringPrototypeSlice(first, n)
                    : ReflectApply(bufferSlice, first, [n]);
        if (typeof piece === 'string') text += piece;
        else ArrayPrototypePush(parts, piece);
        remaining -= n;
        s.length -= n;
    }
    if (s.decoder) return text;
    return parts.length === 1 ? parts[0] : bufferConcat(parts, count);
}
// Node only raises the high-water mark in powers of two, up to 1 GiB.
function raisedHighWaterMark(size: number): number {
    if (size > 0x40000000) {
        throw codedError(
            RangeError,
            'ERR_OUT_OF_RANGE',
            `The value of "size" is out of range. It must be <= 1GiB. Received ${size}`,
        );
    }
    let value = size - 1;
    value |= value >>> 1;
    value |= value >>> 2;
    value |= value >>> 4;
    value |= value >>> 8;
    value |= value >>> 16;
    return value + 1;
}
function howMuchToRead(size: number, s): number {
    if (size <= 0 || (s.length === 0 && s.ended)) return 0;
    if (s.objectMode) return 1;
    if (NumberIsNaN(size)) {
        // A flowing stream emits one buffered chunk at a time.
        if (s.flowing && s.length) return chunkSize(s.queue[0], false);
        return s.length;
    }
    if (size <= s.length) return size;
    return s.ended ? s.length : 0;
}
function addChunk(stream, s, chunk, front) {
    if (s.flowing && !s.sync && s.length === 0 && stream.listenerCount('data') > 0) {
        s.didRead = true;
        stream.emit('data', chunk);
    } else {
        s.length += chunkSize(chunk, s.objectMode);
        if (front) ArrayPrototypeUnshift(s.queue, chunk);
        else ArrayPrototypePush(s.queue, chunk);
        if (s.needReadable) emitReadable(stream);
    }
    maybeReadMore(stream, s);
}
function enqueue(stream, chunk, encoding, front) {
    const s = stream._readableState;
    if (stream.destroyed) return false;
    if (chunk === null) {
        s.reading = false;
        onEofChunk(stream, s);
        return false;
    }
    if ((!front && s.ended) || (front && s.endEmitted)) {
        stream.destroy(
            streamError(
                front ? 'ERR_STREAM_UNSHIFT_AFTER_END_EVENT' : 'ERR_STREAM_PUSH_AFTER_EOF',
                'Stream has ended',
            ),
        );
        return false;
    }
    if (!s.objectMode) {
        try {
            if (typeof chunk !== 'string' || !s.decoder || encoding !== s.encoding)
                chunk = bytes(chunk, encoding);
            if (s.decoder && typeof chunk !== 'string') chunk = s.decoder.write(chunk);
        } catch (error) {
            stream.destroy(error);
            return false;
        }
    }
    // push() completes a pending _read(). unshift() returns data that was already read.
    if (!front) s.reading = false;
    if (chunkSize(chunk, s.objectMode) === 0) {
        if (!front) maybeReadMore(stream, s);
        return canPushMore(s);
    }
    addChunk(stream, s, chunk, front);
    return canPushMore(s);
}

function resumeFlowing(stream, s) {
    if (!s.reading) stream.read(0);
    s.resumeScheduled = false;
    stream.emit('resume');
    flow(stream);
    if (s.flowing && !s.reading) stream.read(0);
}
function updateReadableListening(stream) {
    const s = stream._readableState;
    s.readableListening = stream.listenerCount('readable') > 0;
    if (s.resumeScheduled && s.paused === false) {
        // The scheduled resume must flow now that 'readable' no longer holds it back.
        s.flowing = true;
    } else if (stream.listenerCount('data') > 0) {
        stream.resume();
    } else if (!s.readableListening) {
        s.flowing = null;
    }
}

class ReadableImpl extends StreamImpl {
    constructor(options: any = {}) {
        super(options);
        initReadable(this, options);
    }
    _read(_size) {
        this.destroy(streamError('ERR_METHOD_NOT_IMPLEMENTED', '_read() is not implemented'));
    }
    get readable() {
        const s = this._readableState;
        return !this.destroyed && !s.endEmitted;
    }
    get readableEnded() {
        return this._readableState.endEmitted;
    }
    get readableAborted() {
        return this.destroyed && !this.readableEnded;
    }
    get readableDidRead() {
        return this._readableState.didRead;
    }
    get readableFlowing() {
        return this._readableState.flowing;
    }
    get readableLength() {
        return this._readableState.length;
    }
    get readableHighWaterMark() {
        return this._readableState.highWaterMark;
    }
    get readableObjectMode() {
        return this._readableState.objectMode;
    }
    get readableEncoding() {
        return this._readableState.encoding;
    }
    push(chunk, encoding?) {
        return enqueue(this, chunk, encoding, false);
    }
    unshift(chunk, encoding?) {
        return enqueue(this, chunk, encoding, true);
    }
    read(size?: any): any {
        const s = this._readableState;
        if (this.destroyed) return null;
        let n: number;
        if (size === undefined) n = NaN;
        else if (NumberIsInteger(size)) n = size;
        else n = NumberParseInt(size, 10);
        const requested = n;
        if (n > s.highWaterMark) s.highWaterMark = raisedHighWaterMark(n);
        if (n !== 0) {
            s.emittedReadable = false;
            s.eofReadablePending = false;
        }
        // read(0) with enough buffered data only asks for a 'readable' event.
        const buffered = s.length;
        if (
            n === 0 &&
            s.needReadable &&
            ((s.highWaterMark !== 0 ? buffered >= s.highWaterMark : buffered > 0) || s.ended)
        ) {
            if (buffered === 0 && s.ended) endReadable(this);
            else emitReadable(this);
            return null;
        }
        n = howMuchToRead(n, s);
        if (n === 0 && s.ended) {
            if (s.length === 0) endReadable(this);
            return null;
        }
        // Call _read() before taking data when the buffer would fall below the high-water
        // mark. A synchronous push() inside it can provide the data this call returns.
        let shouldRead = s.needReadable || s.length === 0 || s.length - n < s.highWaterMark;
        if (s.reading || s.ended || this.errored || !this._constructed) shouldRead = false;
        if (shouldRead) {
            s.reading = true;
            s.sync = true;
            if (s.length === 0) s.needReadable = true;
            try {
                this._read(s.highWaterMark);
            } catch (error) {
                this.destroy(error);
            }
            s.sync = false;
            if (!s.reading) n = howMuchToRead(requested, s);
        }
        const chunk = n > 0 ? take(this, n) : null;
        if (chunk === null) {
            if (s.length <= s.highWaterMark) s.needReadable = true;
            n = 0;
        }
        if (s.length === 0) {
            if (!s.ended) s.needReadable = true;
            if (requested !== n && s.ended) endReadable(this);
        }
        if (chunk !== null && !this.destroyed) {
            s.didRead = true;
            this.emit('data', chunk);
        }
        return chunk;
    }
    on(name, listener): this {
        super.on(name, listener);
        const s = this._readableState;
        if (name === 'data') {
            // Lets resume() below do nothing for a stream that has a 'readable' listener.
            if (this.listenerCount('readable') > 0) s.readableListening = true;
            if (s.flowing !== false) this.resume();
        } else if (name === 'readable' && !s.endEmitted && !s.readableListening) {
            s.readableListening = true;
            s.needReadable = true;
            s.flowing = false;
            s.emittedReadable = false;
            if (s.length) {
                emitReadable(this);
            } else {
                if (s.eofReadablePending) {
                    s.eofReadablePending = false;
                    emitReadable(this);
                }
                if (!s.reading) schedule(() => this.read(0));
            }
        }
        return this;
    }
    addListener(name, listener): this {
        return this.on(name, listener);
    }
    removeListener(name, listener): this {
        super.removeListener(name, listener);
        // After the current 'readable' event, so once('readable') cycles keep the mode.
        if (name === 'readable') schedule(() => updateReadableListening(this));
        return this;
    }
    off(name, listener): this {
        return this.removeListener(name, listener);
    }
    removeAllListeners(...names): this {
        ReflectApply(Emitter.prototype.removeAllListeners, this, names);
        if (names.length === 0 || names[0] === 'readable' || names[0] === undefined) {
            schedule(() => updateReadableListening(this));
        }
        return this;
    }
    pause(): this {
        const s = this._readableState;
        if (s.flowing !== false) {
            s.flowing = false;
            this.emit('pause');
        }
        s.paused = true;
        return this;
    }
    resume(): this {
        const s = this._readableState;
        if (!s.flowing) {
            // A stream with a 'readable' listener resumes without flowing.
            s.flowing = !s.readableListening;
            if (!s.resumeScheduled) {
                s.resumeScheduled = true;
                schedule(() => resumeFlowing(this, s));
            }
        }
        s.paused = false;
        return this;
    }
    isPaused() {
        const s = this._readableState;
        return s.paused === true || s.flowing === false;
    }
    setEncoding(encoding): this {
        const s = this._readableState;
        const decoder = new StringDecoder(encoding);
        let text = '';
        for (let i = 0; i < s.queue.length; i++) text += decoder.write(s.queue[i]);
        s.queue = text ? [text] : [];
        s.length = text.length;
        s.decoder = decoder;
        s.encoding = decoder.encoding;
        return this;
    }
    pipe(destination: any, options?: any): any {
        return pipe(this, destination, options);
    }
    unpipe(destination?): this {
        const s = this._readableState;
        const pipes = ArrayPrototypeSlice(s.pipes);
        for (let i = 0; i < pipes.length; i++) {
            const record = pipes[i];
            if (destination === undefined || destination === record.destination) record.cleanup();
        }
        return this;
    }
    compose(stream, options?: any): Duplex {
        return loadStreamUtilities().composeStreams([this, stream], options);
    }
    async *[SymbolAsyncIterator]() {
        let completed = false;
        const stream = this;
        try {
            while (true) {
                if (stream.errored) throw stream.errored;
                const chunk = stream.read();
                if (chunk !== null) {
                    yield chunk;
                    continue;
                }
                if (stream.readableEnded) {
                    completed = true;
                    return;
                }
                if (stream.destroyed)
                    throw streamError('ERR_STREAM_PREMATURE_CLOSE', 'Premature close');
                await new PromiseCtor<void>((resolve, reject) => {
                    const cleanup = () => {
                        stream.removeListener('readable', ready);
                        stream.removeListener('end', ready);
                        stream.removeListener('close', ready);
                        stream.removeListener('error', failed);
                    };
                    const ready = () => {
                        cleanup();
                        resolve();
                    };
                    const failed = (error) => {
                        cleanup();
                        reject(error);
                    };
                    stream.on('readable', ready);
                    stream.on('end', ready);
                    stream.on('close', ready);
                    stream.on('error', failed);
                });
            }
        } finally {
            if (!completed && !stream.destroyed) stream.destroy();
        }
    }
    static from(iterable, options: any = {}): Readable {
        if (typeof iterable === 'string' || TypedArrayTag(iterable) === 'Uint8Array') {
            const value = iterable;
            iterable = [value];
        }
        const factory = iterable?.[SymbolAsyncIterator] ?? iterable?.[SymbolIterator];
        if (typeof factory !== 'function')
            throw invalidArgType('iterable', 'an iterable', iterable);
        const iterator = ReflectApply(factory, iterable, []) as
            | Iterator<unknown>
            | AsyncIterator<unknown>;
        let finished = false;
        const stream = new Readable({
            objectMode: true,
            ...options,
            read() {
                const self = this;
                async function pull() {
                    const entry = await iterator.next();
                    if (entry.done) {
                        finished = true;
                        self.push(null);
                    } else {
                        const value = await entry.value;
                        if (value === null) throw nullValuesError();
                        self.push(value);
                    }
                }
                PromisePrototypeThen(pull(), undefined, (error) => self.destroy(error));
            },
            destroy(error, callback) {
                if (finished || typeof iterator.return !== 'function') {
                    callback(error);
                    return;
                }
                async function close() {
                    await iterator.return(undefined);
                }
                PromisePrototypeThen(close(), () => callback(error), callback);
            },
        });
        return stream;
    }
    static fromWeb(stream, options: any = {}): Readable {
        if (!isReadableStream(stream))
            throw invalidArgType('readableStream', 'a ReadableStream', stream);
        const reader = acquireDefaultReader(stream);
        let released = false;
        function release() {
            if (!released) {
                released = true;
                releaseDefaultReader(reader);
            }
        }
        return new Readable({
            ...options,
            read() {
                const self = this;
                PromisePrototypeThen(
                    readDefaultReader(reader),
                    (entry) => {
                        if (self.destroyed) return;
                        if (entry.done) {
                            release();
                            self.push(null);
                        } else self.push(entry.value);
                    },
                    (error) => self.destroy(error),
                );
            },
            destroy(error, callback) {
                if (released) {
                    callback(error);
                    return;
                }
                PromisePrototypeThen(
                    cancelDefaultReader(reader, error),
                    () => {
                        release();
                        callback(error);
                    },
                    (failure) => {
                        release();
                        callback(error ?? failure);
                    },
                );
            },
        });
    }
    static toWeb(stream: Readable, options?: any): ReadableStream {
        if (options !== undefined && (options === null || typeof options !== 'object')) {
            throw invalidArgType('options', 'of type object', options);
        }
        if (options?.type !== undefined) {
            throw streamError('ERR_NOT_IMPLEMENTED', 'Readable.toWeb type is not supported');
        }
        if (typeof stream?.on !== 'function' || typeof stream?.read !== 'function') {
            throw invalidArgType('streamReadable', 'a Readable', stream);
        }
        let cleanup = noop;
        return new ReadableStream(
            {
                start(controller) {
                    let ended = false;
                    const data = (chunk) => {
                        if (!stream.readableObjectMode && TypedArrayTag(chunk) === 'Uint8Array') {
                            chunk = new Uint8Array(chunk);
                        }
                        controller.enqueue(chunk);
                        if (controller.desiredSize <= 0) stream.pause();
                    };
                    const end = () => {
                        ended = true;
                        cleanup();
                        controller.close();
                    };
                    const error = (reason) => {
                        ended = true;
                        cleanup();
                        controller.error(reason);
                    };
                    const close = () => {
                        if (!ended) {
                            error(
                                stream.errored ??
                                    streamError('ERR_STREAM_PREMATURE_CLOSE', 'Premature close'),
                            );
                        }
                    };
                    cleanup = () => {
                        stream.removeListener('data', data);
                        stream.removeListener('end', end);
                        stream.removeListener('error', error);
                        stream.removeListener('close', close);
                    };
                    stream.pause();
                    stream.on('data', data);
                    stream.once('end', end);
                    stream.once('error', error);
                    stream.once('close', close);
                    if (stream.errored != null) error(stream.errored);
                    else if (stream.readableEnded) end();
                    else if (stream.destroyed) close();
                },
                pull() {
                    stream.resume();
                },
                cancel(reason) {
                    cleanup();
                    stream.once('error', noop);
                    stream.destroy(reason);
                },
            },
            options?.strategy ?? {
                highWaterMark: stream.readableHighWaterMark,
                size: (chunk) => chunkSize(chunk, stream.readableObjectMode),
            },
        );
    }
    static isDisturbed = isDisturbed;
}

function removeItem(array, item) {
    for (let i = 0; i < array.length; i++) {
        if (array[i] === item) {
            primordials.ArrayPrototypeSplice(array, i, 1);
            return;
        }
    }
}
function pipe(source, destination, options) {
    const s = source._readableState;
    const record = { destination, cleanup };
    function cleanup() {
        if (!primordials.ArrayPrototypeIncludes(s.pipes, record)) return;
        removeItem(s.pipes, record);
        removeItem(s.awaitingDrain, record);
        source.removeListener('data', data);
        source.removeListener('end', end);
        source.removeListener('close', cleanup);
        destination.removeListener('drain', drain);
        destination.removeListener('close', cleanup);
        destination.removeListener('finish', cleanup);
        destination.removeListener('error', failed);
        destination.emit('unpipe', source);
        if (!s.pipes.length && !source.listenerCount('data')) source.pause();
        else if (!s.awaitingDrain.length) source.resume();
    }
    function data(chunk) {
        if (!destination.write(chunk)) {
            if (!primordials.ArrayPrototypeIncludes(s.awaitingDrain, record))
                ArrayPrototypePush(s.awaitingDrain, record);
            source.pause();
        }
    }
    function drain() {
        removeItem(s.awaitingDrain, record);
        if (!s.awaitingDrain.length) source.resume();
    }
    function end() {
        // Like Node, piping never ends the process's stdout or stderr.
        if (options?.end !== false && !isProcessOutput(destination)) destination.end();
        else cleanup();
    }
    function failed(error) {
        cleanup();
        if (!destination.listenerCount('error')) destination.emit('error', error);
    }
    ArrayPrototypePush(s.pipes, record);
    destination.on('drain', drain);
    destination.on('close', cleanup);
    destination.on('finish', cleanup);
    destination.prependListener('error', failed);
    source.on('end', end);
    source.on('close', cleanup);
    source.on('data', data);
    destination.emit('pipe', source);
    if (s.endEmitted) schedule(end);
    else source.resume();
    return destination;
}

function initWritable(stream, options) {
    const mode = !!(options.objectMode || options.writableObjectMode);
    stream._writableState = {
        queue: [],
        active: null,
        length: 0,
        objectMode: mode,
        highWaterMark: waterMark(options, 'writable', mode),
        ending: options.writable === false,
        finished: options.writable === false,
        finalizing: false,
        needDrain: false,
        corked: 0,
        processing: false,
        pendingCallbacks: 0,
        endCallbacks: [],
        decodeStrings: options.decodeStrings !== false,
        defaultEncoding: encodingName(options.defaultEncoding),
    };
    if (typeof options.write === 'function') stream._write = options.write;
    if (typeof options.final === 'function') stream._final = options.final;
}
function finishWritable(stream) {
    const s = stream._writableState;
    if (
        !s.ending ||
        !stream._constructed ||
        stream.destroyed ||
        stream.errored ||
        s.finished ||
        s.finalizing ||
        s.active ||
        s.queue.length
    )
        return;
    s.finalizing = true;
    const complete = (error) => {
        if (stream.destroyed || s.finished) return;
        if (error) {
            stream.destroy(error);
            return;
        }
        s.finished = true;
        const callbacks = s.endCallbacks;
        s.endCallbacks = [];
        for (let i = 0; i < callbacks.length; i++) callbacks[i]();
        stream.emit('finish');
        autoDestroy(stream);
    };
    let done = false;
    const callback = (error) => {
        if (done) return;
        done = true;
        if (stream.destroyed) return;
        if (!error) stream.emit('prefinish');
        // Earlier synchronous write callbacks are already queued. Finalization
        // itself runs now; finish and end callbacks stay on the next tick.
        schedule(() => complete(error));
    };
    try {
        stream._final(callback);
    } catch (error) {
        if (done) throw error;
        callback(error);
    }
}
// Starts queued writes. `first` is a write that has not been queued because the queue
// was empty, which saves queueing it only to take it out again.
function writeNext(stream, deferFinal = false, first?) {
    const s = stream._writableState;
    if (
        !stream._constructed ||
        stream.destroyed ||
        stream.errored ||
        s.active ||
        s.corked ||
        s.processing
    ) {
        if (first !== undefined) ArrayPrototypePush(s.queue, first);
        return;
    }
    s.processing = true;

    try {
        let next = first;

        while (!stream.destroyed && !s.active && !s.corked) {
            if (next === undefined) {
                if (s.queue.length === 0) break;
                next = ArrayPrototypeShift(s.queue);
            }

            const item = next;
            next = undefined;
            s.active = item;
            s.pendingCallbacks++;
            let synchronous = true;
            let called = false;

            const done = (error) => {
                if (called || item.done) return;
                called = true;
                // Native completion frees the write slot immediately. Only user callbacks
                // must wait for the next tick when _write completes synchronously.
                s.active = null;
                s.length -= item.length;
                if (error) stream.errored = error;

                const complete = () => {
                    if (item.done) return;
                    item.done = true;
                    s.pendingCallbacks--;
                    if (error) {
                        item.callback(error);
                        stream.destroy(error);
                        return;
                    }
                    if (s.needDrain && s.length === 0 && !s.ending && !stream.destroyed) {
                        s.needDrain = false;
                        stream.emit('drain');
                    }
                    item.callback();
                    finishWritable(stream);
                };

                if (synchronous) schedule(complete);
                else {
                    // Start queued writes before the callback, but let the
                    // current asynchronous write callback precede _final.
                    writeNext(stream, true);
                    complete();
                }
            };

            // Like Node's doWrite(), a synchronous throw propagates to the write() caller.
            stream._write(item.chunk, item.encoding, done);
            synchronous = false;
            if (stream.errored) break;
        }

        // A loop that stopped early, for example on a corked or destroyed stream, keeps
        // the unstarted write in order.
        if (next !== undefined) ArrayPrototypeUnshift(s.queue, next);
    } finally {
        s.processing = false;
    }
    if (!deferFinal) finishWritable(stream);
}
class WritableImpl extends StreamImpl {
    constructor(options: any = {}) {
        super(options);
        initWritable(this, options);
    }
    _write(_chunk, _encoding, callback) {
        callback(streamError('ERR_METHOD_NOT_IMPLEMENTED', '_write() is not implemented'));
    }
    _final(callback) {
        callback();
    }
    // Writables cannot be a pipe source. Node reports this as a stream error.
    pipe(_destination: any, _options?: any): any {
        const error = streamError('ERR_STREAM_CANNOT_PIPE', 'Cannot pipe, not readable');

        if (this._autoDestroy) this.destroy(error);
        else schedule(() => this.emit('error', error));
    }
    get writable() {
        const s = this._writableState;
        return !this.destroyed && !s.ending;
    }
    get writableEnded() {
        return this._writableState.ending;
    }
    get writableFinished() {
        return this._writableState.finished;
    }
    get writableAborted() {
        return this.destroyed && !this.writableFinished;
    }
    get writableLength() {
        return this._writableState.length;
    }
    get writableHighWaterMark() {
        return this._writableState.highWaterMark;
    }
    get writableObjectMode() {
        return this._writableState.objectMode;
    }
    get writableNeedDrain() {
        return this._writableState.needDrain;
    }
    get writableCorked() {
        return this._writableState.corked;
    }
    write(chunk, encoding?, callback?): boolean {
        const s = this._writableState;
        if (typeof encoding === 'function') {
            callback = encoding;
            encoding = undefined;
        }
        callback = callbackOf(callback);
        if (chunk === null) throw nullValuesError();
        if (s.ending || this.destroyed) {
            const error = streamError(
                s.ending ? 'ERR_STREAM_WRITE_AFTER_END' : 'ERR_STREAM_DESTROYED',
                'Cannot write to stream',
            );
            schedule(() => callback(error));
            if (!this.destroyed) this.destroy(error);
            return false;
        }
        encoding ??= s.defaultEncoding;
        if (!s.objectMode) {
            if (typeof chunk !== 'string' || s.decodeStrings) {
                chunk = bytes(chunk, encoding);
                encoding = 'buffer';
            } else encodingName(encoding);
        }
        const length = chunkSize(chunk, s.objectMode);
        const item = { chunk, encoding, length, callback, done: false };

        s.length += length;

        if (s.queue.length === 0) {
            writeNext(this, false, item);
        } else {
            ArrayPrototypePush(s.queue, item);
            writeNext(this);
        }
        const ok = s.length < s.highWaterMark || s.length === 0;
        if (!ok) s.needDrain = true;
        return ok && !this.destroyed && this.errored === null;
    }
    end(chunk?, encoding?, callback?): this {
        const s = this._writableState;
        if (typeof chunk === 'function') {
            callback = chunk;
            chunk = undefined;
        } else if (typeof encoding === 'function') {
            callback = encoding;
            encoding = undefined;
        }
        if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
        if (callback !== undefined) {
            callback = callbackOf(callback);
            if (s.finished) schedule(callback);
            else if (this.destroyed)
                schedule(() =>
                    callback(
                        this.errored ?? streamError('ERR_STREAM_DESTROYED', 'Stream destroyed'),
                    ),
                );
            else ArrayPrototypePush(s.endCallbacks, callback);
        }
        s.ending = true;
        s.corked = 0;
        writeNext(this);
        return this;
    }
    cork(): void {
        this._writableState.corked++;
    }
    uncork(): void {
        const s = this._writableState;
        if (s.corked) s.corked--;
        writeNext(this);
    }
    setDefaultEncoding(encoding): this {
        this._writableState.defaultEncoding = encodingName(encoding);
        return this;
    }
    static fromWeb(stream, options: any = {}): Writable {
        if (!isWritableStream(stream))
            throw invalidArgType('writableStream', 'a WritableStream', stream);
        return new Writable({ ...options, ...webWriterOptions(stream) });
    }
    static toWeb(stream: Writable): WritableStream {
        return new WritableStream({
            write(chunk) {
                return new PromiseCtor<void>((resolve, reject) => {
                    const failed = (error) => reject(error);
                    stream.once('error', failed);
                    stream.write(chunk, (error) => {
                        stream.removeListener('error', failed);
                        if (error) {
                            stream.once('error', noop);
                            reject(error);
                        } else resolve();
                    });
                });
            },
            close() {
                return new PromiseCtor<void>((resolve, reject) => {
                    const failed = (error) => reject(error);
                    stream.once('error', failed);
                    stream.end((error) => {
                        stream.removeListener('error', failed);
                        if (error) {
                            stream.once('error', noop);
                            reject(error);
                        } else resolve();
                    });
                });
            },
            abort(reason) {
                return new PromiseCtor<void>((resolve) => {
                    if (stream.closed) {
                        resolve();
                        return;
                    }
                    stream.once('error', noop);
                    stream.once('close', resolve);
                    stream.destroy(reason);
                });
            },
        });
    }
}

function webWriterOptions(stream: WritableStream) {
    const writer = acquireWriter(stream);
    let released = false;
    function release() {
        if (!released) {
            released = true;
            releaseWriter(writer);
        }
    }
    return {
        write(chunk, _encoding, callback) {
            PromisePrototypeThen(writeWriter(writer, chunk), () => callback(), callback);
        },
        final(callback) {
            PromisePrototypeThen(
                closeWriter(writer),
                () => {
                    release();
                    callback();
                },
                (error) => {
                    release();
                    callback(error);
                },
            );
        },
        destroy(error, callback) {
            if (released) {
                callback(error);
                return;
            }
            PromisePrototypeThen(
                abortWriter(writer, error),
                () => {
                    release();
                    callback(error);
                },
                (failure) => {
                    release();
                    callback(error ?? failure);
                },
            );
        },
    };
}

function initDuplex(stream, options) {
    initWritable(stream, options);
    stream.allowHalfOpen = options.allowHalfOpen !== false;
    if (!stream.allowHalfOpen)
        stream.once('end', () => {
            if (!stream.writableEnded) stream.end();
        });
}

class DuplexImpl extends ReadableImpl {
    declare allowHalfOpen: boolean;
    constructor(options: any = {}) {
        super(options);
        initDuplex(this, options);
    }
    static fromWeb(pair, options: any = {}): Duplex {
        if (!isReadableStream(pair?.readable) || !isWritableStream(pair?.writable)) {
            throw invalidArgType('pair', 'a readable/writable Web Stream pair', pair);
        }
        const reader = acquireDefaultReader(pair.readable);
        const writer = webWriterOptions(pair.writable);
        let released = false;
        function release() {
            if (!released) {
                released = true;
                releaseDefaultReader(reader);
            }
        }
        return new Duplex({
            ...options,
            ...writer,
            read() {
                const self = this;
                PromisePrototypeThen(
                    readDefaultReader(reader),
                    (entry) => {
                        if (self.destroyed) return;
                        if (entry.done) {
                            release();
                            self.push(null);
                        } else self.push(entry.value);
                    },
                    (error) => self.destroy(error),
                );
            },
            destroy(error, callback) {
                const finish = (failure) => writer.destroy(error ?? failure, callback);
                if (released) {
                    finish(error);
                    return;
                }
                PromisePrototypeThen(
                    cancelDefaultReader(reader, error),
                    () => {
                        release();
                        finish(error);
                    },
                    (failure) => {
                        release();
                        finish(failure);
                    },
                );
            },
        });
    }
    static toWeb(stream: Duplex): any {
        return { readable: Readable.toWeb(stream), writable: Writable.toWeb(stream) };
    }
}
interface DuplexImpl extends WritableImpl {}
const writableKeys = ObjectGetOwnPropertyNames(WritableImpl.prototype);
for (let i = 0; i < writableKeys.length; i++) {
    const key = writableKeys[i];
    // Duplex keeps Readable's pipe(), as Node only copies methods Duplex does not have.
    if (key !== 'constructor' && key !== 'pipe')
        ObjectDefineProperty(
            DuplexImpl.prototype,
            key,
            ObjectGetOwnPropertyDescriptor(WritableImpl.prototype, key)!,
        );
}

// A symbol rather than a private field, so legacy `Transform.call(this)` instances work.
const kPendingWrite = Symbol('kPendingWrite');

function initTransform(stream, options) {
    stream[kPendingWrite] = null;
    if (typeof options.transform === 'function') stream._transform = options.transform;
    if (typeof options.flush === 'function') stream._flush = options.flush;
}

class TransformImpl extends DuplexImpl {
    constructor(options: any = {}) {
        super(options);
        initTransform(this, options);
    }
    _transform(_chunk, _encoding, callback) {
        callback(streamError('ERR_METHOD_NOT_IMPLEMENTED', '_transform() is not implemented'));
    }
    _flush(callback) {
        callback();
    }
    _read(_size) {
        const callback = this[kPendingWrite];
        this[kPendingWrite] = null;
        if (callback) callback();
    }
    _write(chunk, encoding, callback) {
        let called = false;
        const done = (error?, value?) => {
            if (called) return;
            called = true;
            if (error) {
                callback(error);
                return;
            }
            if (value !== undefined && value !== null && !this.push(value))
                this[kPendingWrite] = callback;
            else callback();
        };
        try {
            this._transform(chunk, encoding, done);
        } catch (error) {
            done(error);
        }
    }
    _final(callback) {
        let called = false;
        const done = (error?, value?) => {
            if (called) return;
            called = true;
            if (error) {
                callback(error);
                return;
            }
            if (value !== undefined && value !== null) this.push(value);
            this.push(null);
            callback();
        };
        try {
            this._flush(done);
        } catch (error) {
            done(error);
        }
    }
}
class PassThroughImpl extends TransformImpl {
    _transform(chunk, _encoding, callback) {
        callback(null, chunk);
    }
}
/**
 * Node's stream constructors are functions, so legacy subclasses can initialize an
 * existing object with `Readable.call(this, options)`. The returned constructor shares the
 * class prototype. `initialize` must set up an object exactly like the class constructor.
 * `new` and class `extends` also use it on the object this function creates from
 * `new.target`, because constructing the class with Reflect.construct runs every
 * constructor in its chain and costs several times more.
 */
export function legacyCallable<T extends Function>(
    name: string,
    Class: T,
    Parent: Function,
    initialize: (self: any, args: any[]) => void,
): T {
    const Constructor = function (this: any, ...args: any[]) {
        if (new.target !== undefined || this instanceof Constructor) {
            initialize(this, args);
            return undefined;
        }
        return ReflectConstruct(Class, args, Constructor);
    };
    const keys = ReflectOwnKeys(Class);
    for (let index = 0; index < keys.length; index++) {
        const key = keys[index];
        if (key === 'prototype') continue;
        ObjectDefineProperty(Constructor, key, ObjectGetOwnPropertyDescriptor(Class, key)!);
    }
    ObjectDefineProperty(Constructor, 'name', { value: name, configurable: true });
    ObjectDefineProperty(Constructor, 'prototype', {
        value: Class.prototype,
        writable: false,
        enumerable: false,
        configurable: false,
    });
    ObjectDefineProperty(Class.prototype, 'constructor', {
        value: Constructor,
        writable: true,
        enumerable: false,
        configurable: true,
    });
    ObjectSetPrototypeOf(Constructor, Parent);
    return Constructor as unknown as T;
}

function initLegacyStream(stream, options) {
    ReflectApply(Emitter, stream, []);
    initStream(stream, options);
}

function initLegacyReadable(stream, options) {
    initLegacyStream(stream, options);
    initReadable(stream, options);
}

function initLegacyDuplex(stream, options) {
    initLegacyReadable(stream, options);
    initDuplex(stream, options);
}

function initLegacyTransform(stream, options) {
    initLegacyDuplex(stream, options);
    initTransform(stream, options);
}

// Constructors default a missing options argument to an empty object.
function withOptions(initialize: (stream: any, options: any) => void) {
    return (stream: any, args: any[]) => initialize(stream, args[0] ?? {});
}

export const Stream = legacyCallable('Stream', StreamImpl, Emitter, withOptions(initLegacyStream));
export type Stream = StreamImpl;
export const Readable = legacyCallable(
    'Readable',
    ReadableImpl,
    Stream,
    withOptions(initLegacyReadable),
);
export type Readable = ReadableImpl;
export const Writable = legacyCallable(
    'Writable',
    WritableImpl,
    Stream,
    withOptions((stream, options) => {
        initLegacyStream(stream, options);
        initWritable(stream, options);
    }),
);
export type Writable = WritableImpl;
export const Duplex = legacyCallable('Duplex', DuplexImpl, Readable, withOptions(initLegacyDuplex));
export type Duplex = DuplexImpl;
export const Transform = legacyCallable(
    'Transform',
    TransformImpl,
    Duplex,
    withOptions(initLegacyTransform),
);
export type Transform = TransformImpl;
export const PassThrough = legacyCallable(
    'PassThrough',
    PassThroughImpl,
    Transform,
    withOptions(initLegacyTransform),
);
export type PassThrough = PassThroughImpl;

// destroy() lives on Readable and Writable in Node and on the shared base here.
enumerableMethods(Stream.prototype, ['pipe', 'eventNames', 'destroy', '_destroy']);
enumerableMethods(Readable.prototype, [
    'destroy',
    '_undestroy',
    '_destroy',
    'push',
    'unshift',
    'isPaused',
    'setEncoding',
    'read',
    '_read',
    'pipe',
    'unpipe',
    'on',
    'addListener',
    'removeListener',
    'off',
    'removeAllListeners',
    'resume',
    'pause',
    'wrap',
    'iterator',
    'compose',
]);
enumerableMethods(Writable.prototype, [
    'pipe',
    'write',
    'cork',
    'uncork',
    'setDefaultEncoding',
    '_write',
    '_writev',
    'end',
    'destroy',
    '_undestroy',
    '_destroy',
]);
enumerableMethods(Duplex.prototype, [
    'write',
    'cork',
    'uncork',
    'setDefaultEncoding',
    '_write',
    '_writev',
    'end',
    'destroy',
]);
enumerableMethods(Transform.prototype, ['_final', '_transform', '_write', '_read']);
enumerableMethods(PassThrough.prototype, ['_transform']);

// Duplex streams are Writable instances too, as in Node.
ObjectDefineProperty(Writable, SymbolHasInstance, {
    value: function (this: Function, object: unknown): boolean {
        if (FunctionPrototypeSymbolHasInstance(this, object)) return true;
        if (this !== Writable) return false;
        return FunctionPrototypeSymbolHasInstance(Duplex, object);
    },
    writable: false,
    enumerable: false,
    configurable: true,
});

export function isDisturbed(stream) {
    return isReadableStream(stream)
        ? isReadableStreamDisturbed(stream)
        : !!(stream?.readableDidRead || stream?.readableAborted);
}

export function isReadable(stream) {
    return isReadableStream(stream)
        ? !isReadableStreamClosed(stream) && !isReadableStreamErrored(stream)
        : typeof stream?.readable === 'boolean'
          ? stream.readable
          : null;
}
export function isWritable(stream) {
    return typeof stream?.writable === 'boolean'
        ? stream.writable
        : isWritableStream(stream)
          ? null
          : null;
}
export function isErrored(stream) {
    return isReadableStream(stream) ? isReadableStreamErrored(stream) : stream?.errored != null;
}
export function isDestroyed(stream) {
    return stream?.destroyed === true;
}
