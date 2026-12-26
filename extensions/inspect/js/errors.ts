// Node.js error codes and argument validators, following lib/internal/errors.js and
// lib/internal/validators.js.

import { lazyModule } from 'tuki:core/lazy';
import { primordials } from 'tuki:core/primordials';

const {
    Error,
    RangeError,
    String,
    TypeError,
    ArrayIsArray,
    ArrayPrototypeIncludes,
    ArrayPrototypeJoin,
    ArrayPrototypeMap,
    ErrorIsError,
    MathAbs,
    NumberIsInteger,
    NumberIsNaN,
    NumberPrototypeToString,
    ObjectDefineProperties,
    ObjectDefineProperty,
    ObjectIs,
    StringFromCharCode,
    StringPrototypeCharCodeAt,
    StringPrototypeIncludes,
    StringPrototypeSlice,
    StringPrototypeToLowerCase,
    StringPrototypeToUpperCase,
    StringPrototypeEndsWith,
    ArrayPrototypeIndexOf,
    ArrayPrototypePush,
    ArrayPrototypeSlice,
    ArrayPrototypeSplice,
    RegExpPrototypeExec,
} = primordials;

type ErrorConstructor = typeof Error | typeof TypeError | typeof RangeError;

export function codedError(Constructor: ErrorConstructor, code: string, message: string) {
    const error: Error & { code?: string } = new Constructor(message);

    error.code = code;

    return error;
}

function addNumericalSeparator(value: string): string {
    let result = '';
    let index = value.length;
    const start = value[0] === '-' ? 1 : 0;

    for (; index >= start + 4; index -= 3) {
        result = `_${StringPrototypeSlice(value, index - 3, index)}${result}`;
    }

    return `${StringPrototypeSlice(value, 0, index)}${result}`;
}

function hexEscape(code: number, prefix: string, width: number): string {
    let digits = StringPrototypeToUpperCase(NumberPrototypeToString(code, 16));

    while (digits.length < width) {
        digits = '0' + digits;
    }

    return prefix + digits;
}

function escapeCodeUnit(code: number, quote: number): string | undefined {
    switch (code) {
        case 8:
            return '\\b';
        case 9:
            return '\\t';
        case 10:
            return '\\n';
        case 12:
            return '\\f';
        case 13:
            return '\\r';
        case 92:
            return '\\\\';
    }

    if (code === quote) {
        return '\\' + StringFromCharCode(code);
    }

    if (code < 32 || (code > 126 && code < 160)) {
        return hexEscape(code, '\\x', 2);
    }

    return undefined;
}

// Quotes a string the way util.inspect() does: single quotes unless the text contains
// them, with control characters, the chosen quote and lone surrogates escaped.
export function quoteString(value: string): string {
    let quote = 39;

    if (StringPrototypeIncludes(value, "'")) {
        if (!StringPrototypeIncludes(value, '"')) {
            quote = 34;
        } else if (!StringPrototypeIncludes(value, '`') && !StringPrototypeIncludes(value, '${')) {
            quote = 96;
        }
    }

    let result = '';
    let last = 0;

    for (let i = 0; i < value.length; i++) {
        const code = StringPrototypeCharCodeAt(value, i);
        let escaped = escapeCodeUnit(code, quote);

        if (escaped === undefined && code >= 0xd800 && code <= 0xdfff) {
            const next = i + 1 < value.length ? StringPrototypeCharCodeAt(value, i + 1) : 0;

            if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
                i++;
                continue;
            }

            escaped = '\\u' + NumberPrototypeToString(code, 16);
        }

        if (escaped !== undefined) {
            result += StringPrototypeSlice(value, last, i) + escaped;
            last = i + 1;
        }
    }

    result += StringPrototypeSlice(value, last);

    const mark = StringFromCharCode(quote);

    return mark + result + mark;
}

// A subset of util.inspect() for the primitive values that validators report.
function inspectPrimitive(value: unknown): string {
    if (typeof value === 'string') {
        return quoteString(value);
    }

    if (ObjectIs(value, -0)) {
        return '-0';
    }

    if (typeof value === 'bigint') {
        return `${value}n`;
    }

    return String(value);
}

function determineSpecificType(value: unknown): string {
    if (value === null || value === undefined) {
        return String(value);
    }

    switch (typeof value) {
        case 'bigint':
            return `type bigint (${value}n)`;
        case 'number':
            return `type number (${inspectPrimitive(value)})`;
        case 'boolean':
            return `type boolean (${value})`;
        case 'symbol':
            return `type symbol (${String(value)})`;
        case 'function':
            return `function ${value.name}`;
        case 'object': {
            const name = value.constructor?.name;

            if (typeof name === 'string' && name !== '') {
                return `an instance of ${name}`;
            }

            return '[Object: null prototype] {}';
        }
        case 'string': {
            const text = value.length > 28 ? `${StringPrototypeSlice(value, 0, 25)}...` : value;

            return `type string (${quoteString(text)})`;
        }
        default:
            return `type ${typeof value}`;
    }
}

function subject(name: string): string {
    // Node names some arguments by position, such as "first argument".
    if (StringPrototypeEndsWith(name, ' argument')) {
        return name;
    }

    return `"${name}" ${StringPrototypeIncludes(name, '.') ? 'property' : 'argument'}`;
}

function formatList(items: string[]): string {
    switch (items.length) {
        case 1:
            return items[0];
        case 2:
            return `${items[0]} or ${items[1]}`;
        default:
            return `${ArrayPrototypeJoin(ArrayPrototypeSlice(items, 0, -1), ', ')}, or ${items[items.length - 1]}`;
    }
}

const primitiveTypeNames = [
    'string',
    'function',
    'number',
    'object',
    'Function',
    'Object',
    'boolean',
    'bigint',
    'symbol',
];
const classNamePattern = /^[A-Z][a-zA-Z0-9]*$/;

// Builds the "must be" phrase from Node's list form, such as ['string', 'Buffer'].
function describeExpected(expected: string[]): string {
    const types: string[] = [];
    const instances: string[] = [];
    const other: string[] = [];

    for (let i = 0; i < expected.length; i++) {
        const value = expected[i];

        if (ArrayPrototypeIncludes(primitiveTypeNames, value)) {
            ArrayPrototypePush(types, StringPrototypeToLowerCase(value));
        } else if (RegExpPrototypeExec(classNamePattern, value) !== null) {
            ArrayPrototypePush(instances, value);
        } else {
            ArrayPrototypePush(other, value);
        }
    }

    // Node lists Object with the classes when instances are also allowed.
    const objectIndex = ArrayPrototypeIndexOf(types, 'object');

    if (instances.length > 0 && objectIndex !== -1) {
        ArrayPrototypeSplice(types, objectIndex, 1);
        ArrayPrototypePush(instances, 'Object');
    }

    const parts: string[] = [];

    if (types.length > 0) {
        ArrayPrototypePush(
            parts,
            `${types.length > 1 ? 'one of type' : 'of type'} ${formatList(types)}`,
        );
    }

    if (instances.length > 0) {
        ArrayPrototypePush(parts, `an instance of ${formatList(instances)}`);
    }

    if (other.length > 1) {
        ArrayPrototypePush(parts, `one of ${formatList(other)}`);
    } else if (other.length === 1) {
        const article = StringPrototypeToLowerCase(other[0]) !== other[0] ? 'an ' : '';

        ArrayPrototypePush(parts, `${article}${other[0]}`);
    }

    return ArrayPrototypeJoin(parts, ' or ');
}

/**
 * `expected` is either the phrase after "must be", such as "of type number", or Node's list
 * of type and class names, such as `['string', 'Buffer']`.
 */
export function invalidArgType(name: string, expected: string | string[], value: unknown) {
    const phrase = ArrayIsArray(expected) ? describeExpected(expected) : expected;

    return codedError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        `The ${subject(name)} must be ${phrase}. Received ${determineSpecificType(value)}`,
    );
}

/** Node omits the name when the whole access is out of bounds. */
export function bufferOutOfBounds(name?: string) {
    const message = name
        ? `"${name}" is outside of buffer bounds`
        : 'Attempt to access memory outside buffer bounds';

    return codedError(RangeError, 'ERR_BUFFER_OUT_OF_BOUNDS', message);
}

export function unknownEncoding(encoding: unknown) {
    return codedError(TypeError, 'ERR_UNKNOWN_ENCODING', `Unknown encoding: ${String(encoding)}`);
}

const loadInspect = lazyModule<typeof import('tuki:inspect/inspect')>('tuki:inspect/inspect');
let utilInspect: ((value: unknown) => string) | undefined;

// The inspector depends on these validators, so load it only when an object needs describing.
function inspectValue(value: unknown): string {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return inspectPrimitive(value);
    }

    utilInspect ??= loadInspect().inspect;

    return utilInspect(value);
}

export function invalidArgValue(
    name: string,
    value: unknown,
    reason: string,
    Constructor: ErrorConstructor = TypeError,
) {
    const kind = StringPrototypeIncludes(name, '.') ? 'property' : 'argument';
    let inspected = inspectValue(value);

    if (inspected.length > 128) {
        inspected = `${StringPrototypeSlice(inspected, 0, 128)}...`;
    }

    return codedError(
        Constructor,
        'ERR_INVALID_ARG_VALUE',
        `The ${kind} '${name}' ${reason}. Received ${inspected}`,
    );
}

export function outOfRange(name: string, range: string, value: unknown) {
    let received: string;

    if (NumberIsInteger(value) && MathAbs(value as number) > 2 ** 32) {
        received = addNumericalSeparator(String(value));
    } else if (typeof value === 'bigint') {
        received = String(value);

        if (value > 2n ** 32n || value < -(2n ** 32n)) {
            received = addNumericalSeparator(received);
        }

        received += 'n';
    } else {
        received = inspectPrimitive(value);
    }

    return codedError(
        RangeError,
        'ERR_OUT_OF_RANGE',
        `The value of "${name}" is out of range. It must be ${range}. Received ${received}`,
    );
}

export function validateString(value: unknown, name: string): asserts value is string {
    if (typeof value !== 'string') {
        throw invalidArgType(name, 'of type string', value);
    }
}

export function validateBoolean(value: unknown, name: string): asserts value is boolean {
    if (typeof value !== 'boolean') {
        throw invalidArgType(name, 'of type boolean', value);
    }
}

export function validateFunction(value: unknown, name: string): asserts value is Function {
    if (typeof value !== 'function') {
        throw invalidArgType(name, 'of type function', value);
    }
}

export function validateObject(value: unknown, name: string): asserts value is object {
    if (value === null || typeof value !== 'object' || ArrayIsArray(value)) {
        throw invalidArgType(name, 'of type object', value);
    }
}

export function validateNumber(
    value: unknown,
    name: string,
    min?: number,
    max?: number,
): asserts value is number {
    if (typeof value !== 'number') {
        throw invalidArgType(name, 'of type number', value);
    }

    const bounded = min !== undefined || max !== undefined;

    if (
        (min !== undefined && value < min) ||
        (max !== undefined && value > max) ||
        (bounded && NumberIsNaN(value))
    ) {
        const lower = min !== undefined ? `>= ${min}` : '';
        const separator = min !== undefined && max !== undefined ? ' && ' : '';
        const upper = max !== undefined ? `<= ${max}` : '';

        throw outOfRange(name, `${lower}${separator}${upper}`, value);
    }
}

export function validateInteger(
    value: unknown,
    name: string,
    min = -9007199254740991,
    max = 9007199254740991,
): asserts value is number {
    if (typeof value !== 'number') {
        throw invalidArgType(name, 'of type number', value);
    }

    if (!NumberIsInteger(value)) {
        throw outOfRange(name, 'an integer', value);
    }

    if (value < min || value > max) {
        throw outOfRange(name, `>= ${min} && <= ${max}`, value);
    }
}

export function validateInt32(
    value: unknown,
    name: string,
    min = -2147483648,
    max = 2147483647,
): asserts value is number {
    validateInteger(value, name, min, max);
}

export function validateUint32(
    value: unknown,
    name: string,
    positive = false,
): asserts value is number {
    validateInteger(value, name, positive ? 1 : 0, 4294967295);
}

export function validateOneOf(value: unknown, name: string, oneOf: readonly unknown[]) {
    if (!ArrayPrototypeIncludes(oneOf, value)) {
        const allowed = ArrayPrototypeMap(oneOf, (option: unknown) =>
            typeof option === 'string' ? `'${option}'` : String(option),
        );

        throw invalidArgValue(name, value, 'must be one of: ' + ArrayPrototypeJoin(allowed, ', '));
    }
}

/** The libuv error context that native operations throw for system errors. */
export interface ErrorContext {
    errno: number;
    code: string;
    message: string;
    syscall: string;
    path?: string;
    dest?: string;
}

/** Whether a thrown value is an error context rather than a JavaScript error. */
export function isErrorContext(value: unknown): value is ErrorContext {
    return (
        value !== null &&
        typeof value === 'object' &&
        !ErrorIsError(value) &&
        typeof (value as ErrorContext).syscall === 'string'
    );
}

// Follows UVException in Node's lib/internal/errors.js: an ordinary Error with errno,
// code, syscall, path and dest properties.
export function uvException(context: ErrorContext) {
    let message = `${context.code}: ${context.message}, ${context.syscall}`;

    if (context.path) {
        message += ` '${context.path}'`;
    }

    if (context.dest) {
        message += ` -> '${context.dest}'`;
    }

    const error = new Error(message) as Error & Partial<ErrorContext>;

    error.errno = context.errno;
    error.code = context.code;
    error.syscall = context.syscall;

    if (context.path) {
        error.path = context.path;
    }

    if (context.dest) {
        error.dest = context.dest;
    }

    return error;
}

/** Rethrows an error context as a UVException and other values unchanged. */
export function rethrowUvException(value: unknown): never {
    throw isErrorContext(value) ? uvException(value) : value;
}

const systemErrorPrefixes = {
    __proto__: null,
    ERR_FS_CP_DIR_TO_NON_DIR: 'Cannot overwrite non-directory with directory',
    ERR_FS_CP_EEXIST: 'Target already exists',
    ERR_FS_CP_EINVAL: 'Invalid src or dest',
    ERR_FS_CP_FIFO_PIPE: 'Cannot copy a FIFO pipe',
    ERR_FS_CP_NON_DIR_TO_DIR: 'Cannot overwrite directory with non-directory',
    ERR_FS_CP_SOCKET: 'Cannot copy a socket file',
    ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY: 'Cannot overwrite symlink in subdirectory of self',
    ERR_FS_CP_UNKNOWN: 'Cannot copy an unknown file type',
    ERR_FS_EISDIR: 'Path is a directory',
    ERR_SYSTEM_ERROR: 'A system error occurred',
};

class SystemError extends Error {
    declare code: string;
    declare info: ErrorContext;
    declare errno: number;
    declare syscall: string;
    declare path?: string;
    declare dest?: string;

    constructor(key: keyof typeof systemErrorPrefixes, context: ErrorContext) {
        super();

        let message =
            `${systemErrorPrefixes[key]}: ${context.syscall} returned ` +
            `${context.code} (${context.message})`;

        if (context.path !== undefined) {
            message += ` ${context.path}`;
        }

        if (context.dest !== undefined) {
            message += ` => ${context.dest}`;
        }

        this.code = key;

        ObjectDefineProperties(this, {
            name: {
                value: 'SystemError',
                enumerable: false,
                writable: true,
                configurable: true,
            },
            message: {
                value: message,
                enumerable: false,
                writable: true,
                configurable: true,
            },
            info: {
                value: context,
                enumerable: true,
                configurable: true,
                writable: false,
            },
            errno: {
                get() {
                    return context.errno;
                },
                set(value) {
                    context.errno = value;
                },
                enumerable: true,
                configurable: true,
            },
            syscall: {
                get() {
                    return context.syscall;
                },
                set(value) {
                    context.syscall = value;
                },
                enumerable: true,
                configurable: true,
            },
        });

        if (context.path !== undefined) {
            ObjectDefineProperty(this, 'path', {
                get() {
                    return context.path;
                },
                set(value) {
                    context.path = value;
                },
                enumerable: true,
                configurable: true,
            });
        }

        if (context.dest !== undefined) {
            ObjectDefineProperty(this, 'dest', {
                get() {
                    return context.dest;
                },
                set(value) {
                    context.dest = value;
                },
                enumerable: true,
                configurable: true,
            });
        }
    }

    toString() {
        return `${this.name} [${this.code}]: ${this.message}`;
    }
}

/** Creates Node's SystemError for an error context. */
export function systemError(key: keyof typeof systemErrorPrefixes, context: ErrorContext) {
    return new SystemError(key, context);
}
