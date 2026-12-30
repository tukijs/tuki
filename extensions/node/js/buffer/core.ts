// Copyright Joyent, Inc. and other Node contributors.
//
// Permission is hereby granted, free of charge, to any person obtaining a
// copy of this software and associated documentation files (the
// "Software"), to deal in the Software without restriction, including
// without limitation the rights to use, copy, modify, merge, publish,
// distribute, sublicense, and/or sell copies of the Software, and to permit
// persons to whom the Software is furnished to do so, subject to the
// following conditions:
//
// The above copyright notice and this permission notice shall be included
// in all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
// OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
// MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
// NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
// OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
// USE OR OTHER DEALINGS IN THE SOFTWARE.

// Adapted from Node.js v24.22.1, lib/buffer.js. Retain the upstream license above.
// The native bindings of src/node_buffer.cc are implemented below over Tuki's encoders.
import { nodeEncode, nodeDecode, utf8ByteLength, validateBytes } from 'tuki:encoding/ops';
import { primordials } from 'tuki:core/primordials';
import { internalEnvironment } from 'tuki:node/environment';
import { captureStackFrames, commonjsBuiltin } from 'tuki:core/ops';
import { byteLengthOf, nativeBytes, isArrayBuffer, isUint8Array } from 'tuki:encoding/bytes';
import { atob, btoa, TextEncoder } from 'tuki:encoding/mod';
import { Blob, File, createBlob } from 'tuki:blob/interfaces';
import { objectUrlResolve } from 'tuki:blob/ops';
import {
    bufferOutOfBounds,
    codedError,
    invalidArgType,
    invalidArgValue,
    outOfRange,
    unknownEncoding,
    validateInteger,
    validateNumber,
    validateString,
} from 'tuki:node/errors';
import { bufferFindBytes } from 'tuki:node/ops';
import { emitWarning } from 'tuki:node/warnings';
import { inspect as utilInspect } from 'tuki:node/inspect';
import { addBufferPrototypeMethods } from 'tuki:node/buffer-accessors';

const {
    Array,
    ArrayBufferIsView,
    DataViewBuffer,
    DataViewByteLength,
    DataViewByteOffset,
    Error,
    ArrayIsArray,
    ArrayPrototypeForEach,
    ArrayPrototypeIncludes,
    MathFloor,
    MathMax,
    MathMin,
    MathTrunc,
    NumberIsInteger,
    NumberIsNaN,
    NumberPrototypeToString,
    Number,
    ObjectDefineProperties,
    ObjectDefineProperty,
    ObjectPrototypeHasOwnProperty,
    ObjectPrototypePropertyIsEnumerable,
    ObjectSetPrototypeOf,
    RangeError,
    ReflectOwnKeys,
    RegExpPrototypeExec,
    RegExpPrototypeSymbolReplace,
    StringFromCharCode,
    StringPrototypeCharCodeAt,
    StringPrototypeIncludes,
    StringPrototypeSlice,
    StringPrototypeStartsWith,
    StringPrototypeToLowerCase,
    StringPrototypeToWellFormed,
    StringPrototypeTrim,
    SymbolFor,
    SymbolSpecies,
    SymbolToPrimitive,
    TypedArrayBuffer,
    TypedArrayByteLength,
    TypedArrayByteOffset,
    TypedArrayFill,
    TypedArrayLength,
    TypedArraySet,
    TypedArraySubarray,
    TypedArrayTag,
    TypeError,
    Uint8Array,
    Uint8ArrayPrototype,
    ReflectApply,
    FunctionPrototypeSymbolHasInstance,
} = primordials;

// LibJS limits an ArrayBuffer to MAX_ARRAY_BUFFER_BYTE_LENGTH (2 ** 32 bytes) and a string to
// max_js_string_length() (2 ** 32 - 2 code units). Node reports its engine's limits the same way.
export const kMaxLength = 2 ** 32;
export const kStringMaxLength = 2 ** 32 - 2;

const customInspectSymbol = SymbolFor('nodejs.util.inspect.custom');

// Node marks Buffer.isEncoding with this symbol so other modules can recognize it.
const kIsEncodingSymbol = SymbolFor('node:isEncoding');

class FastBuffer extends Uint8Array {}

const validateOffset = (value, name, min = 0, max = kMaxLength) =>
    validateInteger(value, name, min, max);

export const constants = ObjectDefineProperties({}, {
    MAX_LENGTH: {
        __proto__: null,
        value: kMaxLength,
        writable: false,
        enumerable: true,
    },
    MAX_STRING_LENGTH: {
        __proto__: null,
        value: kStringMaxLength,
        writable: false,
        enumerable: true,
    },
} as PropertyDescriptorMap);

function normalizeEncoding(enc) {
    if (enc == null || enc === 'utf8' || enc === 'utf-8') {
        return 'utf8';
    }

    switch (StringPrototypeToLowerCase(`${enc}`)) {
        case '':
        case 'utf8':
        case 'utf-8':
            return 'utf8';
        case 'ucs2':
        case 'ucs-2':
        case 'utf16le':
        case 'utf-16le':
            return 'utf16le';
        case 'latin1':
        case 'binary':
            return 'latin1';
        case 'ascii':
            return 'ascii';
        case 'base64':
            return 'base64';
        case 'base64url':
            return 'base64url';
        case 'hex':
            return 'hex';
        default:
            return undefined;
    }
}

/**
 * The canonical name of a Buffer encoding, for Tuki's streams and decoders. `fallback` maps
 * non-string values to UTF-8 instead of rejecting them.
 */
export function encodingName(value, fallback = false) {
    if (value === undefined || value === '' || (fallback && typeof value !== 'string')) {
        return 'utf8';
    }

    const name = typeof value === 'string' ? normalizeEncoding(value) : undefined;

    if (name === undefined) {
        throw unknownEncoding(value);
    }

    return name;
}

// Native binding equivalents.

const utf8Encoder = new TextEncoder();

function byteLengthUtf8(string) {
    return utf8ByteLength(StringPrototypeToWellFormed(string));
}

// Node's one-byte encoders keep the low byte of each UTF-16 code unit.
function encodeOneByte(string) {
    const bytes = new Uint8Array(string.length);

    for (let i = 0; i < string.length; i++) {
        bytes[i] = StringPrototypeCharCodeAt(string, i);
    }

    return bytes;
}

function encodeUcs2(string) {
    const bytes = new Uint8Array(string.length * 2);

    for (let i = 0; i < string.length; i++) {
        const code = StringPrototypeCharCodeAt(string, i);

        bytes[i * 2] = code;
        bytes[i * 2 + 1] = code >> 8;
    }

    return bytes;
}

function encodeString(string, encoding) {
    switch (encoding) {
        case 'utf8':
            return nodeEncode(StringPrototypeToWellFormed(string), 'utf8');
        case 'utf16le':
            return encodeUcs2(string);
        case 'latin1':
        case 'ascii':
            return encodeOneByte(string);
        default:
            return nodeEncode(lowBytes(string), encoding);
    }
}

// Node's base64 and hex decoders read the low byte of each UTF-16 code unit.
function lowBytes(string) {
    for (let i = 0; i < string.length; i++) {
        if (StringPrototypeCharCodeAt(string, i) > 255) {
            let binary = '';

            for (let j = 0; j < string.length; j++) {
                binary += StringFromCharCode(StringPrototypeCharCodeAt(string, j) & 255);
            }

            return binary;
        }
    }

    return string;
}

function viewOf(buffer, start, end) {
    return new Uint8Array(
        TypedArrayBuffer(buffer),
        TypedArrayByteOffset(buffer) + start,
        end - start,
    );
}

function decodeUcs2(bytes) {
    const units = TypedArrayLength(bytes) >>> 1;

    if (units > kStringMaxLength) {
        throw stringTooLong();
    }

    // String.fromCharCode keeps lone surrogates, which Node's UCS-2 decoder also preserves.
    let result = '';

    for (let i = 0; i < units; i++) {
        result += StringFromCharCode(bytes[i * 2] | (bytes[i * 2 + 1] << 8));
    }

    return result;
}

function stringTooLong() {
    return codedError(
        Error,
        'ERR_STRING_TOO_LONG',
        `Cannot create a string longer than 0x${NumberPrototypeToString(kStringMaxLength, 16)} characters`,
    );
}

function decodeRange(buffer, start, end, encoding) {
    const bytes = viewOf(buffer, start, end);

    if (encoding === 'utf16le') {
        return decodeUcs2(bytes);
    }

    return nodeDecode(nativeBytes(bytes), encoding);
}

// ParseArrayIndex() in node_buffer.cc: a missing index takes its default, and a negative
// index is out of range.
function parseArrayIndex(value, defaultValue) {
    if (value === undefined) {
        return defaultValue;
    }

    const index = MathTrunc(+value) || 0;

    if (index < 0) {
        throw codedError(RangeError, 'ERR_OUT_OF_RANGE', 'Index out of range');
    }

    return index;
}

function validateBuffer(buffer) {
    if (!ArrayBufferIsView(buffer)) {
        throw invalidArgType('buffer', ['Buffer', 'TypedArray', 'DataView'], buffer);
    }
}

// The bytes of a TypedArray or DataView. Node's bindings reject other receivers with this
// message.
function bufferBytes(view) {
    if (TypedArrayTag(view) === 'Uint8Array') {
        return view;
    }

    if (TypedArrayTag(view) !== undefined) {
        return new Uint8Array(
            TypedArrayBuffer(view),
            TypedArrayByteOffset(view),
            TypedArrayByteLength(view),
        );
    }

    if (ArrayBufferIsView(view)) {
        return new Uint8Array(
            DataViewBuffer(view),
            DataViewByteOffset(view),
            DataViewByteLength(view),
        );
    }

    throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'argument must be a buffer');
}

// StringSlice() in node_buffer.cc, which backs the public *Slice() methods.
function stringSlice(buffer, start, end, encoding) {
    const bytes = bufferBytes(buffer);
    const bufferLength = TypedArrayLength(bytes);

    if (bufferLength === 0) {
        return '';
    }

    start = parseArrayIndex(start, 0);
    end = parseArrayIndex(end, bufferLength);

    if (end <= start) {
        return '';
    }

    if (end > bufferLength) {
        throw codedError(RangeError, 'ERR_OUT_OF_RANGE', 'Index out of range');
    }

    return decodeRange(bytes, start, end, encoding);
}

const asciiSlice = (buffer, start, end) => stringSlice(buffer, start, end, 'ascii');
const base64Slice = (buffer, start, end) => stringSlice(buffer, start, end, 'base64');
const base64urlSlice = (buffer, start, end) => stringSlice(buffer, start, end, 'base64url');
const latin1Slice = (buffer, start, end) => stringSlice(buffer, start, end, 'latin1');
const hexSlice = (buffer, start, end) => stringSlice(buffer, start, end, 'hex');
const ucs2Slice = (buffer, start, end) => stringSlice(buffer, start, end, 'utf16le');
const utf8Slice = (buffer, start, end) => stringSlice(buffer, start, end, 'utf8');

function writeBytes(buffer, bytes, offset, maxLength, encoding) {
    let written = MathMin(maxLength, TypedArrayLength(bytes));

    // UCS-2 never writes half of a code unit.
    if (encoding === 'utf16le') {
        written -= written % 2;
    }

    if (written > 0) {
        TypedArraySet(buffer, TypedArraySubarray(bytes, 0, written), offset);
    }

    return written;
}

// StringWrite() in node_buffer.cc, which backs the public *Write() methods.
function stringWrite(buffer, string, offset, length, encoding) {
    const bytes = bufferBytes(buffer);

    if (typeof string !== 'string') {
        throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'argument must be a string');
    }

    const bufferLength = TypedArrayLength(bytes);

    offset = parseArrayIndex(offset, 0);

    if (offset > bufferLength) {
        throw bufferOutOfBounds('offset');
    }

    let maxLength = parseArrayIndex(length, bufferLength - offset);

    maxLength = MathMin(bufferLength - offset, maxLength);

    if (maxLength === 0) {
        return 0;
    }

    if (encoding === 'utf8') {
        // encodeInto() never writes part of a UTF-8 sequence, like Node's UTF-8 writer.
        return utf8Encoder.encodeInto(string, viewOf(bytes, offset, offset + maxLength)).written;
    }

    return writeBytes(bytes, encodeString(string, encoding), offset, maxLength, encoding);
}

// The JavaScript wrappers in lib/internal/buffer.js check the range before writing.
function checkedWrite(buffer, string, offset = 0, length, encoding) {
    const bufferLength = TypedArrayLength(bufferBytes(buffer));

    offset = Number(offset);

    if (offset < 0 || offset > bufferLength) {
        throw bufferOutOfBounds('offset');
    }

    if (length === undefined) {
        length = bufferLength - offset;
    } else {
        length = Number(length);
    }

    if (length < 0 || length > bufferLength - offset) {
        throw bufferOutOfBounds('length');
    }

    return stringWrite(buffer, string, offset, length, encoding);
}

const asciiWrite = (buffer, string, offset, length) =>
    checkedWrite(buffer, string, offset, length, 'latin1');
const latin1Write = (buffer, string, offset, length) =>
    checkedWrite(buffer, string, offset, length, 'latin1');
const utf8Write = (buffer, string, offset, length) =>
    checkedWrite(buffer, string, offset, length, 'utf8');
const base64Write = (buffer, string, offset, length) =>
    stringWrite(buffer, string, offset, length, 'base64');
const base64urlWrite = (buffer, string, offset, length) =>
    stringWrite(buffer, string, offset, length, 'base64url');
const hexWrite = (buffer, string, offset, length) =>
    stringWrite(buffer, string, offset, length, 'hex');
const ucs2Write = (buffer, string, offset, length) =>
    stringWrite(buffer, string, offset, length, 'utf16le');

function normalizeCompareValue(value, aLength, bLength) {
    if (value === 0) {
        if (aLength > bLength) {
            return 1;
        }

        if (aLength < bLength) {
            return -1;
        }

        return 0;
    }

    return value > 0 ? 1 : -1;
}

function compareBytes(source, sourceStart, target, targetStart, length) {
    for (let i = 0; i < length; i++) {
        const a = source[sourceStart + i];
        const b = target[targetStart + i];

        if (a !== b) {
            return a < b ? -1 : 1;
        }
    }

    return 0;
}

function bindingCompare(a, b) {
    const aBytes = bufferBytes(a);
    const bBytes = bufferBytes(b);
    const aLength = TypedArrayLength(aBytes);
    const bLength = TypedArrayLength(bBytes);
    const result = compareBytes(aBytes, 0, bBytes, 0, MathMin(aLength, bLength));

    return normalizeCompareValue(result, aLength, bLength);
}

// CompareOffset() in node_buffer.cc.
function compareOffset(source, target, targetStart, sourceStart, targetEnd, sourceEnd) {
    const sourceBytes = bufferBytes(source);
    const targetBytes = bufferBytes(target);
    const sourceLength = TypedArrayLength(sourceBytes);
    const targetLength = TypedArrayLength(targetBytes);

    if (sourceStart > sourceLength) {
        throw codedError(
            RangeError,
            'ERR_OUT_OF_RANGE',
            'The value of "sourceStart" is out of range.',
        );
    }

    if (targetStart > targetLength) {
        throw codedError(
            RangeError,
            'ERR_OUT_OF_RANGE',
            'The value of "targetStart" is out of range.',
        );
    }

    const length = MathMin(
        MathMin(sourceEnd - sourceStart, targetEnd - targetStart),
        sourceLength - sourceStart,
    );
    const result =
        length > 0 ? compareBytes(sourceBytes, sourceStart, targetBytes, targetStart, length) : 0;

    return normalizeCompareValue(result, sourceEnd - sourceStart, targetEnd - targetStart);
}

// IndexOfOffset() in node_buffer.cc.
function indexOfOffset(length, offset, needleLength, isForward) {
    if (offset < 0) {
        if (offset + length >= 0) {
            return length + offset;
        }

        if (isForward || needleLength === 0) {
            return 0;
        }

        return -1;
    }

    if (offset + needleLength <= length) {
        return offset;
    }

    if (needleLength === 0) {
        return length;
    }

    return isForward ? -1 : length - 1;
}

function matchesAt(haystack, needle, position, unit, firstUnchecked) {
    const length = TypedArrayLength(needle);
    const needleLength = length - (length % unit);

    for (let i = firstUnchecked; i < needleLength; i++) {
        if (haystack[position + i] !== needle[i]) {
            return false;
        }
    }

    return true;
}

// IndexOfString() and IndexOfBuffer() in node_buffer.cc. `unit` is 2 for UCS-2, which
// searches whole code units only.
function searchBytes(buffer, needle, offset, isForward, end, unit) {
    const haystack = bufferBytes(buffer);
    const bufferLength = TypedArrayLength(haystack);

    needle = bufferBytes(needle);

    const haystackLength = unit === 2 ? bufferLength - (bufferLength % 2) : bufferLength;
    const needleLength = TypedArrayLength(needle);
    let searchEnd = MathMin(MathMax(MathTrunc(end) || 0, 0), haystackLength);

    if (unit === 2) {
        searchEnd -= searchEnd % 2;
    }

    const optOffset = indexOfOffset(haystackLength, MathTrunc(offset), needleLength, isForward);

    if (needleLength === 0) {
        return MathMin(optOffset, searchEnd);
    }

    if (haystackLength === 0 || optOffset <= -1) {
        return -1;
    }

    let start = optOffset;

    if (!isForward && start >= searchEnd) {
        if (searchEnd === 0) {
            return -1;
        }

        start = searchEnd - 1;
    } else if (isForward && start >= searchEnd) {
        return -1;
    }

    if ((isForward && needleLength + start > searchEnd) || needleLength > searchEnd) {
        return -1;
    }

    if (unit === 2) {
        if (searchEnd < 2 || needleLength < 2) {
            return -1;
        }

        start -= start % 2;
    }

    const matchLength = needleLength - (needleLength % unit);
    const last = searchEnd - matchLength;
    // Reject mismatches in the scan before calling the full matcher. Coercing a
    // non-numeric end can resize or detach the needle, so let the matcher recheck it.
    const firstUnchecked = typeof end === 'number' ? 1 : 0;

    // Check a short needle's first candidate before deciding how to scan the range.
    if (matchLength <= 16) {
        const position = isForward ? start : MathMin(start, last - (last % unit));
        if (
            (!firstUnchecked || haystack[position] === needle[0]) &&
            matchesAt(haystack, needle, position, unit, firstUnchecked)
        ) {
            return position;
        }
        start = isForward ? position + unit : position - unit;
    }

    if (searchEnd >= 128 && unit === 1 && firstUnchecked) {
        const from = isForward ? start : 0;
        const until = isForward ? searchEnd : MathMin(start, last) + needleLength;
        // Amortize the native call over a longer byte range.
        if (until - from >= 128) {
            const index = bufferFindBytes(haystack, needle, from, until, isForward);
            if (index !== undefined) {
                // The JavaScript scan can return the original signed-zero offset.
                return index === 0 && start === 0 ? start : index;
            }
        }
    }

    if (isForward) {
        for (let position = start; position <= last; position += unit) {
            if (firstUnchecked && haystack[position] !== needle[0]) continue;
            if (matchesAt(haystack, needle, position, unit, firstUnchecked)) {
                return position;
            }
        }
    } else {
        for (let position = MathMin(start, last - (last % unit)); position >= 0; position -= unit) {
            if (firstUnchecked && haystack[position] !== needle[0]) continue;
            if (matchesAt(haystack, needle, position, unit, firstUnchecked)) {
                return position;
            }
        }
    }

    return -1;
}

// IndexOfNumberImpl() in node_buffer.cc.
function indexOfNumber(buffer, value, offset, isForward, end) {
    const haystack = bufferBytes(buffer);
    const length = TypedArrayLength(haystack);
    const optOffset = indexOfOffset(length, MathTrunc(offset), 1, isForward);

    if (optOffset <= -1 || length === 0) {
        return -1;
    }

    const needle = value & 255;
    const searchEnd = MathMin(MathMax(MathTrunc(end) || 0, 0), length);

    if (isForward) {
        for (let i = optOffset; i < searchEnd; i++) {
            if (haystack[i] === needle) {
                return i;
            }
        }

        return -1;
    }

    for (let i = MathMin(optOffset + 1, searchEnd) - 1; i >= 0; i--) {
        if (haystack[i] === needle) {
            return i;
        }
    }

    return -1;
}

// Fill() in node_buffer.cc for strings and Uint8Array values. Returns -1 for a value that
// encodes to no bytes, as Node does.
function bindingFill(buffer, value, offset, end, encoding) {
    const length = end - offset;
    let pattern;

    if (ArrayBufferIsView(value)) {
        pattern = bufferBytes(value);
    } else if (typeof value === 'string') {
        pattern = encodeString(value, normalizeEncoding(encoding));
    } else {
        TypedArrayFill(buffer, (+value >>> 0) & 255, offset, end);

        return 0;
    }

    const patternLength = TypedArrayLength(pattern);

    if (patternLength === 0) {
        return -1;
    }

    // Copy the pattern first so a fill value that aliases the buffer cannot change mid-fill.
    if (TypedArrayBuffer(pattern) === TypedArrayBuffer(buffer)) {
        pattern = new Uint8Array(pattern);
    }

    TypedArraySet(buffer, TypedArraySubarray(pattern, 0, MathMin(patternLength, length)), offset);

    for (let written = patternLength; written < length; written *= 2) {
        const chunk = MathMin(written, length - written);

        TypedArraySet(buffer, TypedArraySubarray(buffer, offset, offset + chunk), offset + written);
    }

    return 0;
}

function swapBytes(buffer, width) {
    const length = TypedArrayLength(buffer);

    for (let i = 0; i < length; i += width) {
        for (let j = 0; j < width / 2; j++) {
            const byte = buffer[i + j];

            buffer[i + j] = buffer[i + width - 1 - j];
            buffer[i + width - 1 - j] = byte;
        }
    }
}

// isInsideNodeModules() in node_util.cc: whether the first frame outside the built-in
// modules belongs to a script under node_modules. Tuki's private built-ins use tuki: names.
function isInsideNodeModules(frameLimit) {
    const frames = captureStackFrames(isInsideNodeModules, frameLimit);

    for (let i = 0; i < frames.length; i++) {
        const name = frames[i].file;

        if (
            !name ||
            StringPrototypeStartsWith(name, 'node:') ||
            StringPrototypeStartsWith(name, 'tuki:')
        ) {
            continue;
        }

        return (
            StringPrototypeIncludes(name, '/node_modules/') ||
            StringPrototypeIncludes(name, '\\node_modules\\') ||
            StringPrototypeIncludes(name, '/node_modules\\') ||
            StringPrototypeIncludes(name, '\\node_modules/')
        );
    }

    return false;
}

let processObject;

// Node enables pending deprecations with --pending-deprecation or NODE_PENDING_DEPRECATION=1.
function pendingDeprecation() {
    processObject ??= commonjsBuiltin('node:process').default;

    return (
        ArrayPrototypeIncludes(processObject.execArgv, '--pending-deprecation') ||
        primordials.ObjectGetOwnPropertyDescriptor(
            internalEnvironment(),
            'NODE_PENDING_DEPRECATION',
        )?.value === '1'
    );
}

// Public Buffer API.

let bufferWarningAlreadyEmitted = false;
let nodeModulesCheckCounter = 0;
const bufferWarning =
    'Buffer() is deprecated due to security and usability ' +
    'issues. Please use the Buffer.alloc(), ' +
    'Buffer.allocUnsafe(), or Buffer.from() methods instead.';

function showFlaggedDeprecation() {
    if (
        bufferWarningAlreadyEmitted ||
        ++nodeModulesCheckCounter > 10000 ||
        // Node looks at three frames: this function, Buffer() and its caller.
        (!pendingDeprecation() && isInsideNodeModules(3))
    ) {
        return;
    }

    emitWarning(bufferWarning, 'DeprecationWarning', 'DEP0005');
    bufferWarningAlreadyEmitted = true;
}

function toInteger(n, defaultVal) {
    n = +n;

    if (!NumberIsNaN(n) && n >= -9007199254740991 && n <= 9007199254740991) {
        return n % 1 === 0 ? n : MathFloor(n);
    }

    return defaultVal;
}

function copyImpl(source, target, targetStart, sourceStart, sourceEnd) {
    if (!ArrayBufferIsView(source)) {
        throw invalidArgType('source', ['Buffer', 'Uint8Array'], source);
    }

    if (!ArrayBufferIsView(target)) {
        throw invalidArgType('target', ['Buffer', 'Uint8Array'], target);
    }

    if (targetStart === undefined) {
        targetStart = 0;
    } else {
        targetStart = NumberIsInteger(targetStart) ? targetStart : toInteger(targetStart, 0);

        if (targetStart < 0) {
            throw outOfRange('targetStart', '>= 0', targetStart);
        }
    }

    const sourceLength = TypedArrayLength(bufferBytes(source));

    if (sourceStart === undefined) {
        sourceStart = 0;
    } else {
        sourceStart = NumberIsInteger(sourceStart) ? sourceStart : toInteger(sourceStart, 0);

        if (sourceStart < 0 || sourceStart > sourceLength) {
            throw outOfRange('sourceStart', `>= 0 && <= ${sourceLength}`, sourceStart);
        }
    }

    if (sourceEnd === undefined) {
        sourceEnd = sourceLength;
    } else {
        sourceEnd = NumberIsInteger(sourceEnd) ? sourceEnd : toInteger(sourceEnd, 0);

        if (sourceEnd < 0) {
            throw outOfRange('sourceEnd', '>= 0', sourceEnd);
        }
    }

    if (targetStart >= TypedArrayLength(bufferBytes(target)) || sourceStart >= sourceEnd) {
        return 0;
    }

    return copyActual(source, target, targetStart, sourceStart, sourceEnd);
}

function copyActual(source, target, targetStart, sourceStart, sourceEnd) {
    const sourceBytes = bufferBytes(source);
    const targetBytes = bufferBytes(target);
    const targetLength = TypedArrayLength(targetBytes);

    if (sourceEnd - sourceStart > targetLength - targetStart) {
        sourceEnd = sourceStart + targetLength - targetStart;
    }

    let count = sourceEnd - sourceStart;
    const sourceLength = TypedArrayLength(sourceBytes) - sourceStart;

    if (count > sourceLength) {
        count = sourceLength;
    }

    if (count <= 0) {
        return 0;
    }

    // TypedArray.prototype.set() copies through a temporary when the ranges overlap, like
    // the memmove() in node_buffer.cc.
    TypedArraySet(
        targetBytes,
        TypedArraySubarray(sourceBytes, sourceStart, sourceStart + count),
        targetStart,
    );

    return count;
}

/**
 * The Buffer() constructor is deprecated in documentation and should not be
 * used moving forward. Rather, developers should use one of the three new
 * factory APIs: Buffer.from(), Buffer.allocUnsafe() or Buffer.alloc() based on
 * their specific needs. There is no runtime deprecation because of the extent
 * to which the Buffer constructor is used in the ecosystem currently -- a
 * runtime deprecation would introduce too much breakage at this time. It's not
 * likely that the Buffer constructors would ever actually be removed.
 * Deprecation Code: DEP0005
 */
export function Buffer(arg, encodingOrOffset?, length?) {
    showFlaggedDeprecation();

    if (typeof arg === 'number') {
        if (typeof encodingOrOffset === 'string') {
            throw invalidArgType('string', ['string'], arg);
        }

        return bufferAlloc(arg);
    }

    return bufferFrom(arg, encodingOrOffset, length);
}

FastBuffer.prototype.constructor = Buffer;
// Node's Buffer.prototype is FastBuffer.prototype, extended below with Buffer's methods.
Buffer.prototype = FastBuffer.prototype as any;
addBufferPrototypeMethods(Buffer.prototype);

ObjectDefineProperty(Buffer, SymbolSpecies, {
    __proto__: null,
    enumerable: false,
    configurable: true,
    get() {
        return FastBuffer;
    },
} as PropertyDescriptor);

// Tuki does not pool small allocations, so this value only exists for compatibility.
Buffer.poolSize = 64 * 1024;

/**
 * Functionally equivalent to Buffer(arg, encoding) but throws a TypeError
 * if value is a number.
 * Buffer.from(str[, encoding])
 * Buffer.from(array)
 * Buffer.from(buffer)
 * Buffer.from(arrayBuffer[, byteOffset[, length]])
 */
Buffer.from = function from(value, encodingOrOffset?, length?) {
    if (typeof value === 'string') {
        return fromString(value, encodingOrOffset);
    }

    if (typeof value === 'object' && value !== null) {
        if (isArrayBuffer(value)) {
            return fromArrayBuffer(value, encodingOrOffset, length);
        }

        // A typed array's valueOf() is the mutable Object.prototype.valueOf, which returns
        // the array itself.
        if (TypedArrayTag(value) !== undefined) {
            return fromArrayLike(value);
        }

        const valueOf = value.valueOf && value.valueOf();

        if (
            valueOf != null &&
            valueOf !== value &&
            (typeof valueOf === 'string' || typeof valueOf === 'object')
        ) {
            return from(valueOf, encodingOrOffset, length);
        }

        const b = fromObject(value);

        if (b) {
            return b;
        }

        if (typeof value[SymbolToPrimitive] === 'function') {
            const primitive = value[SymbolToPrimitive]('string');

            if (typeof primitive === 'string') {
                return fromString(primitive, encodingOrOffset);
            }
        }
    }

    throw invalidArgType(
        'first argument',
        ['string', 'Buffer', 'ArrayBuffer', 'Array', 'Array-like Object'],
        value,
    );
};

/**
 * Creates the Buffer as a copy of the underlying ArrayBuffer of the view
 * rather than the contents of the view.
 */
Buffer.copyBytesFrom = function copyBytesFrom(view, offset?, length?) {
    if (TypedArrayTag(view) === undefined) {
        throw invalidArgType('view', ['TypedArray'], view);
    }

    const viewLength = TypedArrayLength(view);

    if (viewLength === 0) {
        return new FastBuffer();
    }

    let start = 0;
    let end = viewLength;

    if (offset !== undefined) {
        validateInteger(offset, 'offset', 0);

        if (offset >= viewLength) {
            return new FastBuffer();
        }

        start = offset;
    }

    if (length !== undefined) {
        validateInteger(length, 'length', 0);
        // The old code used TypedArrayPrototypeSlice which clamps internally.
        end = MathMin(start + length, viewLength);
    }

    if (end <= start) {
        return new FastBuffer();
    }

    const elementSize = TypedArrayByteLength(view) / viewLength;
    const sourceOffset = TypedArrayByteOffset(view) + start * elementSize;
    const sourceLength = (end - start) * elementSize;

    return fromArrayLike(new Uint8Array(TypedArrayBuffer(view), sourceOffset, sourceLength));
};

// Identical to the built-in %TypedArray%.of(), but avoids using the deprecated
// Buffer() constructor. Must use arrow function syntax to avoid automatically
// adding a `prototype` property and making the function a constructor.
//
// Refs: https://tc39.github.io/ecma262/#sec-%typedarray%.of
// Refs: https://esdiscuss.org/topic/isconstructor#content-11
const of = (...items) => {
    const newObj = new FastBuffer(items.length);

    for (let k = 0; k < items.length; k++) {
        newObj[k] = items[k];
    }

    return newObj;
};

Buffer.of = of;

ObjectSetPrototypeOf(Buffer, Uint8Array);

/**
 * Creates a new filled Buffer instance.
 * alloc(size[, fill[, encoding]])
 */
Buffer.alloc = function alloc(size, fill?, encoding?) {
    validateNumber(size, 'size', 0, kMaxLength);

    if (fill !== undefined && fill !== 0 && size > 0) {
        const buf = createUnsafeBuffer(size);

        return fillImpl(buf, fill, 0, TypedArrayLength(buf), encoding);
    }

    return new FastBuffer(size);
};

/**
 * Equivalent to Buffer(num), by default creates a non-zero-filled Buffer
 * instance. LibJS always zero-fills new memory.
 */
Buffer.allocUnsafe = function allocUnsafe(size) {
    validateNumber(size, 'size', 0, kMaxLength);

    return createUnsafeBuffer(size);
};

/**
 * Equivalent to SlowBuffer(num), by default creates a non-zero-filled
 * Buffer instance that is not allocated off the pre-initialized pool.
 */
Buffer.allocUnsafeSlow = function allocUnsafeSlow(size) {
    validateNumber(size, 'size', 0, kMaxLength);

    return createUnsafeBuffer(size);
};

let slowBufferWarningEmitted = false;

export function SlowBuffer(size) {
    if (!slowBufferWarningEmitted) {
        slowBufferWarningEmitted = true;
        emitWarning(
            'SlowBuffer() is deprecated. Please use Buffer.allocUnsafeSlow()',
            'DeprecationWarning',
            'DEP0030',
        );
    }

    validateNumber(size, 'size', 0, kMaxLength);

    return createUnsafeBuffer(size);
}

ObjectSetPrototypeOf(SlowBuffer.prototype, Uint8ArrayPrototype);
ObjectSetPrototypeOf(SlowBuffer, Uint8Array);

function createUnsafeBuffer(size) {
    return new FastBuffer(size);
}

function fromString(string, encoding) {
    let normalized;

    if (!encoding || encoding === 'utf8' || typeof encoding !== 'string') {
        normalized = 'utf8';
    } else {
        normalized = normalizeEncoding(encoding);

        if (normalized === undefined) {
            throw unknownEncoding(encoding);
        }
    }

    if (string.length === 0) {
        return new FastBuffer();
    }

    return wrap(encodeString(string, normalized));
}

function fromArrayBuffer(obj, byteOffset, length) {
    // Convert byteOffset to integer
    if (byteOffset === undefined) {
        byteOffset = 0;
    } else {
        byteOffset = +byteOffset;

        if (NumberIsNaN(byteOffset)) {
            byteOffset = 0;
        }
    }

    const maxLength = byteLengthOf(obj) - byteOffset;

    if (maxLength < 0) {
        throw bufferOutOfBounds('offset');
    }

    if (length !== undefined) {
        // Convert length to non-negative integer.
        length = +length;

        if (length > 0) {
            if (length > maxLength) {
                throw bufferOutOfBounds('length');
            }
        } else {
            length = 0;
        }
    }

    return new FastBuffer(obj, byteOffset, length);
}

function fromArrayLike(obj) {
    const length = TypedArrayTag(obj) !== undefined ? TypedArrayLength(obj) : obj.length;

    if (length <= 0) {
        return new FastBuffer();
    }

    const buffer = new FastBuffer(length);

    TypedArraySet(buffer, obj, 0);

    return buffer;
}

function fromObject(obj) {
    if (TypedArrayTag(obj) !== undefined) {
        return fromArrayLike(obj);
    }

    // Other objects are array-like by their own properties, but a DataView's buffer is an
    // intrinsic getter.
    const buffer = ArrayBufferIsView(obj) ? DataViewBuffer(obj) : obj.buffer;

    if (obj.length !== undefined || isArrayBuffer(buffer)) {
        if (typeof obj.length !== 'number') {
            return new FastBuffer();
        }

        return fromArrayLike(obj);
    }

    if (obj.type === 'Buffer' && ArrayIsArray(obj.data)) {
        return fromArrayLike(obj.data);
    }
}

// Static methods

Buffer.isBuffer = function isBuffer(b) {
    return bufferIsBuffer(b);
};

Buffer.compare = function compare(buf1, buf2) {
    if (!isUint8Array(buf1)) {
        throw invalidArgType('buf1', ['Buffer', 'Uint8Array'], buf1);
    }

    if (!isUint8Array(buf2)) {
        throw invalidArgType('buf2', ['Buffer', 'Uint8Array'], buf2);
    }

    if (buf1 === buf2) {
        return 0;
    }

    return bindingCompare(buf1, buf2);
};

Buffer.isEncoding = function isEncoding(encoding) {
    return (
        typeof encoding === 'string' &&
        encoding.length !== 0 &&
        normalizeEncoding(encoding) !== undefined
    );
};
Buffer[kIsEncodingSymbol] = Buffer.isEncoding;

Buffer.concat = function concat(list, length?) {
    if (!ArrayIsArray(list)) {
        throw invalidArgType('list', 'an instance of Array', list);
    }

    if (list.length === 0) {
        return new FastBuffer();
    }

    if (length === undefined) {
        length = 0;

        for (let i = 0; i < list.length; i++) {
            const buf = list[i];

            if (!isUint8Array(buf)) {
                // TODO(BridgeAR): This should not be of type ERR_INVALID_ARG_TYPE.
                // Instead, find the proper error code for this.
                throw invalidArgType(`list[${i}]`, ['Buffer', 'Uint8Array'], buf);
            }

            length += TypedArrayByteLength(buf);
        }

        const buffer = createUnsafeBuffer(length);
        let pos = 0;

        for (let i = 0; i < list.length; i++) {
            const buf = list[i];

            TypedArraySet(buffer, buf, pos);
            pos += TypedArrayByteLength(buf);
        }

        if (pos < length) {
            TypedArrayFill(buffer, 0, pos, length);
        }

        return buffer;
    }

    validateOffset(length, 'length');

    for (let i = 0; i < list.length; i++) {
        if (!isUint8Array(list[i])) {
            // TODO(BridgeAR): This should not be of type ERR_INVALID_ARG_TYPE.
            // Instead, find the proper error code for this.
            throw invalidArgType(`list[${i}]`, ['Buffer', 'Uint8Array'], list[i]);
        }
    }

    const buffer = createUnsafeBuffer(length);
    let pos = 0;

    for (let i = 0; i < list.length; i++) {
        const buf = list[i];
        const bufLength = TypedArrayByteLength(buf);

        if (pos + bufLength > length) {
            TypedArraySet(buffer, TypedArraySubarray(buf, 0, length - pos), pos);
            pos = length;
            break;
        }

        TypedArraySet(buffer, buf, pos);
        pos += bufLength;
    }

    // Note: `length` is always equal to `buffer.length` at this point
    if (pos < length) {
        // Zero-fill the remaining bytes if the specified `length` was more than
        // the actual total length, i.e. if we have some remaining allocated bytes
        // there were not initialized.
        TypedArrayFill(buffer, 0, pos, length);
    }

    return buffer;
};

function base64ByteLength(str, bytes) {
    // Handle padding
    if (StringPrototypeCharCodeAt(str, bytes - 1) === 0x3d) {
        bytes--;
    }

    if (bytes > 1 && StringPrototypeCharCodeAt(str, bytes - 1) === 0x3d) {
        bytes--;
    }

    // Base64 ratio: 3/4
    return (bytes * 3) >>> 2;
}

function encodedByteLength(string, encoding) {
    switch (encoding) {
        case 'utf8':
            return byteLengthUtf8(string);
        case 'utf16le':
            return string.length * 2;
        case 'latin1':
        case 'ascii':
            return string.length;
        case 'base64':
        case 'base64url':
            return base64ByteLength(string, string.length);
        default:
            return string.length >>> 1;
    }
}

function byteLength(string, encoding) {
    if (typeof string !== 'string') {
        if (ArrayBufferIsView(string) || isArrayBuffer(string)) {
            return byteLengthOf(string);
        }

        throw invalidArgType('string', ['string', 'Buffer', 'ArrayBuffer'], string);
    }

    const len = string.length;

    if (len === 0) {
        return 0;
    }

    if (!encoding || encoding === 'utf8') {
        return byteLengthUtf8(string);
    }

    if (encoding === 'ascii') {
        return len;
    }

    const normalized = typeof encoding === 'string' ? normalizeEncoding(encoding) : undefined;

    if (normalized === undefined) {
        // TODO (ronag): Makes more sense to throw here.
        // throw new ERR_UNKNOWN_ENCODING(encoding);
        return byteLengthUtf8(string);
    }

    return encodedByteLength(string, normalized);
}

Buffer.byteLength = byteLength;

// For backwards compatibility.
ObjectDefineProperty(Buffer.prototype, 'parent', {
    __proto__: null,
    enumerable: true,
    get() {
        if (!(this instanceof Buffer)) {
            return undefined;
        }

        return TypedArrayBuffer(this);
    },
} as PropertyDescriptor);
ObjectDefineProperty(Buffer.prototype, 'offset', {
    __proto__: null,
    enumerable: true,
    get() {
        if (!(this instanceof Buffer)) {
            return undefined;
        }

        return TypedArrayByteOffset(this);
    },
} as PropertyDescriptor);

Buffer.prototype.copy = function copy(target, targetStart, sourceStart, sourceEnd) {
    return copyImpl(this, target, targetStart, sourceStart, sourceEnd);
};

// getEncodingOps() in lib/buffer.js. Unlike normalizeEncoding(), it rejects an empty name,
// and its string conversion rejects symbols with a TypeError.
function encodingOf(encoding) {
    const name = `${encoding}`;

    return name === '' ? undefined : normalizeEncoding(name);
}

// No need to verify that "buf.length <= MAX_UINT32" since it's a read-only
// property of a typed array.
// This behaves neither like String nor Uint8Array in that we set start/end
// to their upper/lower bounds if the value passed is out of range.
Buffer.prototype.toString = function toString(encoding?, start?, end?) {
    if (arguments.length === 0) {
        return utf8Slice(this, 0, TypedArrayLength(this));
    }

    const bufferLength = TypedArrayLength(this);

    if (start <= 0) {
        start = 0;
    } else if (start >= bufferLength) {
        return '';
    } else {
        start = MathTrunc(start) || 0;
    }

    if (end === undefined || end > bufferLength) {
        end = bufferLength;
    } else {
        end = MathTrunc(end) || 0;
    }

    if (end <= start) {
        return '';
    }

    if (encoding === undefined) {
        return utf8Slice(this, start, end);
    }

    const normalized = encodingOf(encoding);

    if (normalized === undefined) {
        throw unknownEncoding(encoding);
    }

    return stringSlice(this, start, end, normalized);
};

Buffer.prototype.equals = function equals(otherBuffer) {
    if (!isUint8Array(otherBuffer)) {
        throw invalidArgType('otherBuffer', ['Buffer', 'Uint8Array'], otherBuffer);
    }

    if (this === otherBuffer) {
        return true;
    }

    const len = TypedArrayByteLength(this);

    if (len !== TypedArrayByteLength(otherBuffer)) {
        return false;
    }

    return len === 0 || bindingCompare(this, otherBuffer) === 0;
};

const arrayIndexPattern = /^(?:0|[1-9][0-9]*)$/;

// getOwnNonIndexProperties() in node_util.cc, with V8's ONLY_ENUMERABLE filter unless
// `showHidden` asks for every property.
function getOwnNonIndexProperties(value, showHidden) {
    const keys = ReflectOwnKeys(value);
    const result = [];

    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];

        if (typeof key === 'string' && RegExpPrototypeExec(arrayIndexPattern, key) !== null) {
            continue;
        }

        if (!showHidden && !ObjectPrototypePropertyIsEnumerable(value, key)) {
            continue;
        }

        result[result.length] = key;
    }

    return result;
}

let INSPECT_MAX_BYTES = 50;

// Override how buffers are presented by util.inspect().
Buffer.prototype[customInspectSymbol] = function inspect(_recurseTimes, ctx) {
    const max = INSPECT_MAX_BYTES;
    const actualMax = MathMin(max, TypedArrayLength(this));
    const remaining = TypedArrayLength(this) - max;
    let str = StringPrototypeTrim(
        RegExpPrototypeSymbolReplace(/(.{2})/g, hexSlice(this, 0, actualMax), '$1 '),
    );

    if (remaining > 0) {
        str += ` ... ${remaining} more byte${remaining > 1 ? 's' : ''}`;
    }

    // Inspect special properties as well, if possible.
    if (ctx) {
        let extras = false;
        const obj = { __proto__: null };

        ArrayPrototypeForEach(getOwnNonIndexProperties(this, ctx.showHidden), (key) => {
            extras = true;
            obj[key] = this[key];
        });

        if (extras) {
            if (TypedArrayLength(this) !== 0) {
                str += ', ';
            }

            // '[Object: null prototype] {'.length === 26
            // This is guarded with a test.
            str += StringPrototypeSlice(
                utilInspect(obj, {
                    ...ctx,
                    breakLength: Infinity,
                    compact: true,
                }),
                27,
                -2,
            );
        }
    }

    let constructorName = 'Buffer';

    try {
        const { constructor } = this;

        if (
            typeof constructor === 'function' &&
            ObjectPrototypeHasOwnProperty(constructor, 'name')
        ) {
            constructorName = constructor.name;
        }
    } catch {
        /* Ignore error and use default name */
    }

    return `<${constructorName} ${str}>`;
};
Buffer.prototype.inspect = Buffer.prototype[customInspectSymbol];

Buffer.prototype.compare = function compare(
    target,
    targetStart,
    targetEnd,
    sourceStart,
    sourceEnd,
) {
    if (!isUint8Array(target)) {
        throw invalidArgType('target', ['Buffer', 'Uint8Array'], target);
    }

    if (arguments.length === 1) {
        return bindingCompare(this, target);
    }

    if (targetStart === undefined) {
        targetStart = 0;
    } else {
        validateOffset(targetStart, 'targetStart');
    }

    if (targetEnd === undefined) {
        targetEnd = TypedArrayLength(target);
    } else {
        validateOffset(targetEnd, 'targetEnd', 0, TypedArrayLength(target));
    }

    if (sourceStart === undefined) {
        sourceStart = 0;
    } else {
        validateOffset(sourceStart, 'sourceStart');
    }

    if (sourceEnd === undefined) {
        sourceEnd = TypedArrayLength(this);
    } else {
        validateOffset(sourceEnd, 'sourceEnd', 0, TypedArrayLength(this));
    }

    if (sourceStart >= sourceEnd) {
        return targetStart >= targetEnd ? 0 : -1;
    }

    if (targetStart >= targetEnd) {
        return 1;
    }

    return compareOffset(this, target, targetStart, sourceStart, targetEnd, sourceEnd);
};

function indexOfString(buffer, value, byteOffset, encoding, dir, end) {
    const needle = encodeString(value, encoding);

    return searchBytes(buffer, needle, byteOffset, dir, end, encoding === 'utf16le' ? 2 : 1);
}

// Finds either the first index of `val` in `buffer` at offset >= `byteOffset`,
// OR the last index of `val` in `buffer` at offset <= `byteOffset`.
//
// Arguments:
// - buffer - a Buffer to search
// - val - a string, Buffer, or number
// - byteOffset - an index into `buffer`; will be clamped to an int32
// - end - absolute exclusive end of the search range
// - encoding - an optional encoding, relevant if val is a string
// - dir - true for indexOf, false for lastIndexOf
function bidirectionalIndexOf(buffer, val, byteOffset, end, encoding, dir) {
    validateBuffer(buffer);

    if (typeof byteOffset === 'string') {
        encoding = byteOffset;
        byteOffset = undefined;
    } else if (byteOffset > 0x7fffffff) {
        byteOffset = 0x7fffffff;
    } else if (byteOffset < -0x80000000) {
        byteOffset = -0x80000000;
    }

    // Coerce to Number. Values like null and [] become 0.
    byteOffset = +byteOffset;

    // If the offset is undefined, "foo", {}, coerces to NaN, search whole buffer.
    if (NumberIsNaN(byteOffset)) {
        byteOffset = dir
            ? 0
            : TypedArrayTag(buffer) !== undefined
              ? TypedArrayLength(buffer)
              : DataViewByteLength(buffer);
    }

    dir = !!dir; // Cast to bool.

    if (typeof val === 'number') {
        return indexOfNumber(buffer, val >>> 0, byteOffset, dir, end);
    }

    const normalized = encoding === undefined ? 'utf8' : encodingOf(encoding);

    if (typeof val === 'string') {
        if (normalized === undefined) {
            throw unknownEncoding(encoding);
        }

        return indexOfString(buffer, val, byteOffset, normalized, dir, end);
    }

    if (isUint8Array(val)) {
        const unit = normalized === 'utf16le' ? 2 : 1;

        return searchBytes(buffer, val, byteOffset, dir, end, unit);
    }

    throw invalidArgType('value', ['number', 'string', 'Buffer', 'Uint8Array'], val);
}

Buffer.prototype.indexOf = function indexOf(val, offset, end, encoding) {
    if (typeof end === 'string') {
        encoding = end;
        end = TypedArrayLength(this);
    } else if (end === undefined) {
        end = TypedArrayLength(this);
    }

    return bidirectionalIndexOf(this, val, offset, end, encoding, true);
};

Buffer.prototype.lastIndexOf = function lastIndexOf(val, offset, end, encoding) {
    if (typeof end === 'string') {
        encoding = end;
        end = TypedArrayLength(this);
    } else if (end === undefined) {
        end = TypedArrayLength(this);
    }

    return bidirectionalIndexOf(this, val, offset, end, encoding, false);
};

Buffer.prototype.includes = function includes(val, offset, end, encoding) {
    if (typeof end === 'string') {
        encoding = end;
        end = TypedArrayLength(this);
    } else if (end === undefined) {
        end = TypedArrayLength(this);
    }

    return bidirectionalIndexOf(this, val, offset, end, encoding, true) !== -1;
};

// Usage:
//    buffer.fill(number[, offset[, end]])
//    buffer.fill(buffer[, offset[, end]])
//    buffer.fill(string[, offset[, end]][, encoding])
Buffer.prototype.fill = function fill(value, offset, end, encoding) {
    return fillImpl(this, value, offset, end, encoding);
};

function fillImpl(buf, value, offset, end, encoding) {
    if (typeof value === 'string') {
        if (offset === undefined || typeof offset === 'string') {
            encoding = offset;
            offset = 0;
            end = TypedArrayLength(buf);
        } else if (typeof end === 'string') {
            encoding = end;
            end = TypedArrayLength(buf);
        }

        const normalizedEncoding = normalizeEncoding(encoding);

        if (normalizedEncoding === undefined) {
            validateString(encoding, 'encoding');
            throw unknownEncoding(encoding);
        }

        if (value.length === 0) {
            // If value === '' default to zero.
            value = 0;
        } else if (value.length === 1) {
            // Fast path: If `value` fits into a single byte, use that numeric value.
            // ASCII shares this branch with utf8 since code < 128 covers the full
            // ASCII range; anything outside falls through to bindingFill().
            if (normalizedEncoding === 'utf8' || normalizedEncoding === 'ascii') {
                const code = StringPrototypeCharCodeAt(value, 0);

                if (code < 128) {
                    value = code;
                }
            } else if (normalizedEncoding === 'latin1') {
                value = StringPrototypeCharCodeAt(value, 0);
            }
        }
    } else {
        encoding = undefined;
    }

    if (offset === undefined) {
        offset = 0;
        end = TypedArrayLength(buf);
    } else {
        validateOffset(offset, 'offset');

        // Invalid ranges are not set to a default, so can range check early.
        if (end === undefined) {
            end = TypedArrayLength(buf);
        } else {
            validateOffset(end, 'end', 0, TypedArrayLength(buf));
        }

        if (offset >= end) {
            return buf;
        }
    }

    const byteLen = TypedArrayByteLength(buf);
    const fillLength = end - offset;

    // OOB check
    if (offset > end || fillLength + offset > byteLen) {
        throw bufferOutOfBounds();
    }

    if (typeof value === 'number') {
        TypedArrayFill(buf, value, offset, end);
    } else if (bindingFill(bufferBytes(buf), value, offset, end, encoding) === -1) {
        throw invalidArgValue('value', value, 'is invalid');
    }

    return buf;
}

Buffer.prototype.write = function write(string, offset, length, encoding) {
    const bufferLength = TypedArrayLength(this);

    // Buffer#write(string);
    if (offset === undefined) {
        return utf8Write(this, string, 0, bufferLength);
    }

    // Buffer#write(string, encoding)
    if (length === undefined && typeof offset === 'string') {
        encoding = offset;
        length = bufferLength;
        offset = 0;

        // Buffer#write(string, offset[, length][, encoding])
    } else {
        validateOffset(offset, 'offset', 0, bufferLength);

        const remaining = bufferLength - offset;

        if (length === undefined) {
            length = remaining;
        } else if (typeof length === 'string') {
            encoding = length;
            length = remaining;
        } else {
            validateOffset(length, 'length', 0, bufferLength);

            if (length > remaining) {
                length = remaining;
            }
        }
    }

    if (!encoding || encoding === 'utf8') {
        return utf8Write(this, string, offset, length);
    }

    if (encoding === 'ascii') {
        return asciiWrite(this, string, offset, length);
    }

    const normalized = encodingOf(encoding);

    if (normalized === undefined) {
        throw unknownEncoding(encoding);
    }

    if (normalized === 'utf8' || normalized === 'latin1' || normalized === 'ascii') {
        return checkedWrite(
            this,
            string,
            offset,
            length,
            normalized === 'utf8' ? 'utf8' : 'latin1',
        );
    }

    return stringWrite(this, string, offset, length, normalized);
};

Buffer.prototype.toJSON = function toJSON() {
    const bufferLength = TypedArrayLength(this);

    if (bufferLength > 0) {
        const data = new Array(bufferLength);

        for (let i = 0; i < bufferLength; ++i) {
            data[i] = this[i];
        }

        return { type: 'Buffer', data };
    }

    return { type: 'Buffer', data: [] };
};

function adjustOffset(offset, length) {
    // Use Math.trunc() to convert offset to an integer value that can be larger
    // than an Int32. Hence, don't use offset | 0 or similar techniques.
    offset = MathTrunc(offset);

    if (offset === 0) {
        return 0;
    }

    if (offset < 0) {
        offset += length;

        return offset > 0 ? offset : 0;
    }

    if (offset < length) {
        return offset;
    }

    return NumberIsNaN(offset) ? 0 : length;
}

Buffer.prototype.subarray = function subarray(start, end) {
    const srcLength = TypedArrayLength(this);

    start = adjustOffset(start, srcLength);
    end = end !== undefined ? adjustOffset(end, srcLength) : srcLength;

    const newLength = end > start ? end - start : 0;

    return new FastBuffer(TypedArrayBuffer(this), TypedArrayByteOffset(this) + start, newLength);
};

Buffer.prototype.slice = function slice(start, end) {
    return ReflectApply(bufferSubarray, this, [start, end]);
};

function swap(b, n, m) {
    const i = b[n];

    b[n] = b[m];
    b[m] = i;
}

Buffer.prototype.swap16 = function swap16() {
    const len = TypedArrayLength(this);

    if (len % 2 !== 0) {
        throw invalidBufferSize('16-bits');
    }

    if (len <= 32) {
        for (let i = 0; i < len; i += 2) {
            swap(this, i, i + 1);
        }

        return this;
    }

    swapBytes(this, 2);

    return this;
};

Buffer.prototype.swap32 = function swap32() {
    const len = TypedArrayLength(this);

    if (len % 4 !== 0) {
        throw invalidBufferSize('32-bits');
    }

    swapBytes(this, 4);

    return this;
};

Buffer.prototype.swap64 = function swap64() {
    const len = TypedArrayLength(this);

    if (len % 8 !== 0) {
        throw invalidBufferSize('64-bits');
    }

    swapBytes(this, 8);

    return this;
};

function invalidBufferSize(bits) {
    return codedError(
        RangeError,
        'ERR_INVALID_BUFFER_SIZE',
        `Buffer size must be a multiple of ${bits}`,
    );
}

Buffer.prototype.toLocaleString = Buffer.prototype.toString;

// The slice and write helpers that lib/internal/buffer.js adds to the prototype.
Buffer.prototype.asciiSlice = function (start, end) {
    return asciiSlice(this, start, end);
};
Buffer.prototype.base64Slice = function (start, end) {
    return base64Slice(this, start, end);
};
Buffer.prototype.base64urlSlice = function (start, end) {
    return base64urlSlice(this, start, end);
};
Buffer.prototype.latin1Slice = function (start, end) {
    return latin1Slice(this, start, end);
};
Buffer.prototype.hexSlice = function (start, end) {
    return hexSlice(this, start, end);
};
Buffer.prototype.ucs2Slice = function (start, end) {
    return ucs2Slice(this, start, end);
};
Buffer.prototype.utf8Slice = function (start, end) {
    return utf8Slice(this, start, end);
};
Buffer.prototype.asciiWrite = function (string, offset, length) {
    return asciiWrite(this, string, offset, length);
};
Buffer.prototype.base64Write = function (string, offset, length) {
    return base64Write(this, string, offset, length);
};
Buffer.prototype.base64urlWrite = function (string, offset, length) {
    return base64urlWrite(this, string, offset, length);
};
Buffer.prototype.latin1Write = function (string, offset, length) {
    return latin1Write(this, string, offset, length);
};
Buffer.prototype.hexWrite = function (string, offset, length) {
    return hexWrite(this, string, offset, length);
};
Buffer.prototype.ucs2Write = function (string, offset, length) {
    return ucs2Write(this, string, offset, length);
};
Buffer.prototype.utf8Write = function (string, offset, length) {
    return utf8Write(this, string, offset, length);
};

function validateBinaryInput(input) {
    if (TypedArrayTag(input) === undefined && !isArrayBuffer(input)) {
        throw invalidArgType('input', ['ArrayBuffer', 'Buffer', 'TypedArray'], input);
    }

    // Like Node, a detached buffer validates as empty.
    return nativeBytes(input, true);
}

export function isUtf8(input) {
    return validateBytes(validateBinaryInput(input), true);
}

export function isAscii(input) {
    return validateBytes(validateBinaryInput(input), false);
}

export function resolveObjectURL(id) {
    const record = objectUrlResolve(`${id}`);
    if (record.length === 0) return undefined;
    return createBlob(record[0], record[1], record[2]);
}

function wrap(value) {
    return ObjectSetPrototypeOf(value, FastBuffer.prototype);
}

export { atob, btoa, Blob, File };

const bufferModule = {
    Buffer,
    SlowBuffer,
    Blob,
    File,
    atob,
    btoa,
    kMaxLength,
    kStringMaxLength,
    isUtf8,
    isAscii,
    resolveObjectURL,
};

ObjectDefineProperties(bufferModule, {
    constants: {
        __proto__: null,
        configurable: false,
        enumerable: true,
        value: constants,
    },
    INSPECT_MAX_BYTES: {
        __proto__: null,
        configurable: true,
        enumerable: true,
        get() {
            return INSPECT_MAX_BYTES;
        },
        set(val) {
            validateNumber(val, 'INSPECT_MAX_BYTES', 0);
            INSPECT_MAX_BYTES = val;
        },
    },
} as PropertyDescriptorMap);

export { INSPECT_MAX_BYTES };

export default bufferModule;

// Trusted internal callers reuse these identities even if public methods change.
export const bufferAllocUnsafe = Buffer.allocUnsafe;
export const bufferAlloc = Buffer.alloc;
export function bufferIsBuffer(value: unknown): boolean {
    return FunctionPrototypeSymbolHasInstance(FastBuffer, value);
}
export const bufferSubarray = Buffer.prototype.subarray;
export const bufferIndexOf = Buffer.prototype.indexOf;
export const bufferFrom = Buffer.from;
export const bufferToString: (
    this: Uint8Array,
    encoding?: string,
    start?: number,
    end?: number,
) => string = Buffer.prototype.toString;
export const bufferSlice = Buffer.prototype.slice;
export const bufferConcat = Buffer.concat;
export const fromBytes = wrap;
// Captured because the `prototype` property of the exported Buffer function is writable.
export const bufferPrototype = FastBuffer.prototype;
