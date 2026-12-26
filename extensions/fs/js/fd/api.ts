import { primordials } from 'tuki:core/primordials';
import { fdOpen, fdOpenAsync, fdClose, fdCloseAsync, fdSync, fdAsync } from 'tuki:fs/ops';
import {
    getValidatedPath,
    stringToFlags,
    parseFileMode,
    toUnixTimestamp,
    rethrowFsError,
    fsPromise,
    validateCallback,
    writeData,
} from 'tuki:fs/helpers';
import { statsFromValues } from 'tuki:fs/path_api';
import { byteView } from 'tuki:encoding/bytes';
import { invalidArgType, outOfRange, validateInteger } from 'tuki:node/errors';
import { bufferFrom } from 'tuki:node/buffer';
const {
    Uint8Array,
    ArrayBufferIsView,
    ArrayIsArray,
    TypedArrayByteLength,
    TypedArraySet,
    TypedArraySubarray,
    PromisePrototypeThen,
    MathMin,
} = primordials;
const empty = new Uint8Array(0);

function integer(value, name, min = 0, max = 0x7fffffff) {
    validateInteger(value, name, min, max);
    return value;
}
export function descriptor(fd) {
    return integer(fd, 'fd');
}
// Node accepts -1 and bigint positions up to 2 ** 63 - 1. Native positions are numbers,
// so bigints past 2 ** 53 lose precision, which no real file offset reaches.
function position(value, length = 0) {
    if (value === null || value === undefined) return -1;
    if (typeof value === 'bigint') {
        const maximum = 9223372036854775807n - primordials.BigInt(length);
        if (value < -1n || value > maximum) {
            throw outOfRange('position', '>= -1 && <= ' + maximum, value);
        }
        return primordials.Number(value);
    }
    if (typeof value !== 'number') {
        throw invalidArgType('position', 'of type bigint or integer', value);
    }
    return integer(value, 'position', -1, 9007199254740991);
}
function sync(fd, op, pos = -1, a = 0, b = 0, bytes = empty) {
    try {
        return fdSync(descriptor(fd), op, pos, a, b, bytes);
    } catch (error) {
        rethrowFsError(error);
    }
}
function asyncOp(fd, op, pos = -1, a = 0, b = 0, bytes = empty) {
    fd = descriptor(fd);
    return PromisePrototypeThen(
        fsPromise(() => fdAsync(fd, op, pos, a, b, bytes)),
        undefined,
        rethrowFsError,
    );
}
function deliver(promise, cb, extra?) {
    PromisePrototypeThen(
        promise,
        (value) =>
            extra === undefined
                ? value === undefined
                    ? cb(null)
                    : cb(null, value)
                : cb(null, value, extra),
        (error) => cb(error),
    );
}
export function openSync(path, flags = 'r', mode = 0o666) {
    try {
        return fdOpen(
            getValidatedPath(path),
            stringToFlags(flags),
            parseFileMode(mode, 'mode', 0o666),
        );
    } catch (error) {
        rethrowFsError(error);
    }
}
export function openAsync(path, flags: string | number = 'r', mode = 0o666) {
    const validated = getValidatedPath(path);
    const numericFlags = stringToFlags(flags);
    const numericMode = parseFileMode(mode, 'mode', 0o666);
    return PromisePrototypeThen(
        fsPromise(() => fdOpenAsync(validated, numericFlags, numericMode)),
        undefined,
        rethrowFsError,
    );
}
export function open(path, flags?, mode?, cb?) {
    if (typeof flags === 'function') {
        cb = flags;
        flags = 'r';
        mode = undefined;
    } else if (typeof mode === 'function') {
        cb = mode;
        mode = undefined;
    }
    validateCallback(cb);
    deliver(openAsync(path, flags, mode), cb);
}
export function closeSync(fd) {
    try {
        fdClose(descriptor(fd));
    } catch (error) {
        rethrowFsError(error);
    }
}
export function closeAsync(fd) {
    return PromisePrototypeThen(fdCloseAsync(descriptor(fd)), undefined, rethrowFsError);
}
function defaultCloseCallback(error) {
    if (error != null) throw error;
}
export function close(fd, cb = defaultCloseCallback) {
    if (cb !== defaultCloseCallback) validateCallback(cb);
    deliver(closeAsync(fd), cb);
}

function view(buffer) {
    if (!ArrayBufferIsView(buffer)) throw invalidArgType('buffer', 'an ArrayBuffer view', buffer);
    return byteView(buffer);
}
function range(buffer, offset, length, pos) {
    const bytes = view(buffer);
    const size = TypedArrayByteLength(bytes);
    if (offset !== null && typeof offset === 'object') {
        const options = offset;
        offset = options.offset;
        length = options.length;
        pos = options.position;
    }
    offset = integer(offset ?? 0, 'offset', 0, size);
    length = integer(length ?? size - offset, 'length', 0, MathMin(size - offset, 0x7fffffff));
    return [bytes, offset, length, position(pos, length)] as const;
}
function copyResult(target, offset, bytes) {
    TypedArraySet(target, bytes, offset);
    return TypedArrayByteLength(bytes);
}
export function readSync(fd, buffer, offset?, length?, pos?) {
    const span = range(buffer, offset, length, pos);
    const target = span[0];
    const start = span[1];
    const count = span[2];
    const at = span[3];
    return copyResult(target, start, sync(fd, 'read', at, count));
}
export function readAsync(fd, buffer, offset?, length?, pos?) {
    const span = range(buffer, offset, length, pos);
    const target = span[0];
    const start = span[1];
    const count = span[2];
    const at = span[3];
    return PromisePrototypeThen(asyncOp(fd, 'read', at, count), (bytes) =>
        copyResult(target, start, bytes),
    );
}
export function read(fd, buffer, offset?, length?, pos?, cb?) {
    if (typeof buffer === 'function') {
        cb = buffer;
        buffer = bufferFrom(new Uint8Array(16384));
        offset = undefined;
    } else if (!ArrayBufferIsView(buffer) && buffer !== null && typeof buffer === 'object') {
        cb = offset;
        const options = buffer;
        buffer = options.buffer ?? bufferFrom(new Uint8Array(16384));
        offset = options;
    } else if (typeof offset === 'function') {
        cb = offset;
        offset = undefined;
    } else if (typeof length === 'function') {
        cb = length;
        length = undefined;
    } else if (typeof pos === 'function') {
        cb = pos;
        pos = undefined;
    }
    validateCallback(cb);
    deliver(readAsync(fd, buffer, offset, length, pos), cb, buffer);
}
function writeArguments(data, offset, length, pos) {
    if (typeof data === 'string')
        return [
            writeData(data, typeof length === 'string' ? length : 'utf8'),
            position(offset),
        ] as const;
    const span = range(data, offset, length, pos);
    const bytes = span[0];
    const start = span[1];
    const count = span[2];
    const at = span[3];
    return [TypedArraySubarray(bytes, start, start + count), at] as const;
}
export function writeSync(fd, data, offset?, length?, pos?) {
    const writeRequest = writeArguments(data, offset, length, pos);
    const bytes = writeRequest[0];
    const at = writeRequest[1];
    return sync(fd, 'write', at, 0, 0, bytes);
}
export function writeAsync(fd, data, offset?, length?, pos?) {
    const writeRequest = writeArguments(data, offset, length, pos);
    const bytes = writeRequest[0];
    const at = writeRequest[1];
    return asyncOp(fd, 'write', at, 0, 0, bytes);
}
export function write(fd, data, offset?, length?, pos?, cb?) {
    if (typeof offset === 'function') {
        cb = offset;
        offset = undefined;
    } else if (typeof length === 'function') {
        cb = length;
        length = undefined;
    } else if (typeof pos === 'function') {
        cb = pos;
        pos = undefined;
    }
    validateCallback(cb);
    deliver(writeAsync(fd, data, offset, length, pos), cb, data);
}
function vectors(buffers) {
    if (!ArrayIsArray(buffers)) throw invalidArgType('buffers', 'an Array', buffers);
    const views = [];
    let length = 0;
    for (let i = 0; i < buffers.length; i++) {
        const v = view(buffers[i]);
        views[i] = v;
        length += TypedArrayByteLength(v);
    }
    integer(length, 'length');
    return { views, length };
}
function scatter(views, bytes) {
    let offset = 0;
    for (let i = 0; i < views.length && offset < TypedArrayByteLength(bytes); i++) {
        const n = MathMin(TypedArrayByteLength(views[i]), TypedArrayByteLength(bytes) - offset);
        TypedArraySet(views[i], TypedArraySubarray(bytes, offset, offset + n));
        offset += n;
    }
    return offset;
}
function gather(buffers) {
    const { views, length } = vectors(buffers);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (let i = 0; i < views.length; i++) {
        TypedArraySet(bytes, views[i], offset);
        offset += TypedArrayByteLength(views[i]);
    }
    return bytes;
}
export function readvSync(fd, buffers, pos?) {
    const { views, length } = vectors(buffers);
    return scatter(views, sync(fd, 'read', position(pos), length));
}
export function readvAsync(fd, buffers, pos?) {
    const { views, length } = vectors(buffers);
    return PromisePrototypeThen(asyncOp(fd, 'read', position(pos), length), (bytes) =>
        scatter(views, bytes),
    );
}
export function writevSync(fd, buffers, pos?) {
    return sync(fd, 'write', position(pos), 0, 0, gather(buffers));
}
export function writevAsync(fd, buffers, pos?) {
    return asyncOp(fd, 'write', position(pos), 0, 0, gather(buffers));
}
export function readv(fd, buffers, pos?, cb?) {
    if (typeof pos === 'function') {
        cb = pos;
        pos = undefined;
    }
    validateCallback(cb);
    deliver(readvAsync(fd, buffers, pos), cb, buffers);
}
export function writev(fd, buffers, pos?, cb?) {
    if (typeof pos === 'function') {
        cb = pos;
        pos = undefined;
    }
    validateCallback(cb);
    deliver(writevAsync(fd, buffers, pos), cb, buffers);
}
export function fstatSync(fd, options?) {
    return statsFromValues(sync(fd, 'fstat'), !!options?.bigint);
}
export function fstatAsync(fd, options?) {
    return PromisePrototypeThen(asyncOp(fd, 'fstat'), (values) =>
        statsFromValues(values, !!options?.bigint),
    );
}
export function fstat(fd, options?, cb?) {
    if (typeof options === 'function') {
        cb = options;
        options = undefined;
    }
    validateCallback(cb);
    deliver(fstatAsync(fd, options), cb);
}
export function fsyncSync(fd) {
    sync(fd, 'fsync');
}
export function fsyncAsync(fd) {
    return asyncOp(fd, 'fsync');
}
export function fsync(fd, cb) {
    validateCallback(cb);
    deliver(fsyncAsync(fd), cb);
}
export function fdatasyncSync(fd) {
    sync(fd, 'fdatasync');
}
export function fdatasyncAsync(fd) {
    return asyncOp(fd, 'fdatasync');
}
export function fdatasync(fd, cb) {
    validateCallback(cb);
    deliver(fdatasyncAsync(fd), cb);
}
function size(len) {
    return integer(len ?? 0, 'len', 0, 9007199254740991);
}
export function ftruncateSync(fd, len?) {
    sync(fd, 'ftruncate', -1, size(len));
}
export function ftruncateAsync(fd, len?) {
    return asyncOp(fd, 'ftruncate', -1, size(len));
}
export function ftruncate(fd, len?, cb?) {
    if (typeof len === 'function') {
        cb = len;
        len = undefined;
    }
    validateCallback(cb);
    deliver(ftruncateAsync(fd, len), cb);
}
export function fchmodSync(fd, mode) {
    sync(fd, 'fchmod', -1, parseFileMode(mode, 'mode'));
}
export function fchmodAsync(fd, mode) {
    return asyncOp(fd, 'fchmod', -1, parseFileMode(mode, 'mode'));
}
export function fchmod(fd, mode, cb) {
    validateCallback(cb);
    deliver(fchmodAsync(fd, mode), cb);
}
export function fchownSync(fd, uid, gid) {
    sync(
        fd,
        'fchown',
        -1,
        integer(uid, 'uid', -1, 0xffffffff),
        integer(gid, 'gid', -1, 0xffffffff),
    );
}
export function fchownAsync(fd, uid, gid) {
    return asyncOp(
        fd,
        'fchown',
        -1,
        integer(uid, 'uid', -1, 0xffffffff),
        integer(gid, 'gid', -1, 0xffffffff),
    );
}
export function fchown(fd, uid, gid, cb) {
    validateCallback(cb);
    deliver(fchownAsync(fd, uid, gid), cb);
}
export function futimesSync(fd, atime, mtime) {
    sync(fd, 'futimes', -1, toUnixTimestamp(atime, 'atime'), toUnixTimestamp(mtime, 'mtime'));
}
export function futimesAsync(fd, atime, mtime) {
    return asyncOp(
        fd,
        'futimes',
        -1,
        toUnixTimestamp(atime, 'atime'),
        toUnixTimestamp(mtime, 'mtime'),
    );
}
export function futimes(fd, atime, mtime, cb) {
    validateCallback(cb);
    deliver(futimesAsync(fd, atime, mtime), cb);
}
