import types, { isPromise } from 'node:util/types';
export { types };
import { captureStackFrames, commonjsBuiltin, mapStackFrames } from 'tuki:core/ops';
import { deepEqual as compareDeep } from 'tuki:node/comparisons';
import { primordials } from 'tuki:core/primordials';
import { internalEnvironment } from 'tuki:node/environment';
import {
    codedError,
    invalidArgType,
    invalidArgValue,
    validateBoolean,
    validateInteger,
    validateObject,
    validateString,
} from 'tuki:node/errors';
import { parseEnvEntries, queueNextTick, utilSystemErrors } from 'tuki:node/ops';
import { consoleColorsEnabled } from 'tuki:node/tty-color';
import { MIMEType, MIMEParams } from 'tuki:node/mime';
import { format, formatWithOptions, inspect, stripVTControlCharacters } from 'tuki:node/inspect';
export type { InspectOptions } from 'tuki:node/inspect';
import { TextDecoder, TextEncoder } from 'tuki:encoding/mod';

const {
    String: StringCtor,
    Error: ErrorCtor,
    TypeError: TypeErrorCtor,
    RegExp: RegExpCtor,
    Set: SetCtor,
    ArrayIsArray,
    ArrayPrototypePush,
    ObjectGetOwnPropertyDescriptors,
    ObjectPrototypeHasOwnProperty,
    StringPrototypeIncludes,
    StringPrototypeStartsWith,
    FunctionPrototypeSymbolHasInstance,
    ErrorIsError,
    RegExpPrototypeExec,
    MapPrototypeEntries,
    MapIteratorPrototypeNext,
    SetPrototypeAdd,
    SetPrototypeHas,
    ReflectOwnKeys,
    ObjectGetPrototypeOf,
    StringPrototypeSlice,
} = primordials;

const {
    ObjectDefineProperty,
    ObjectSetPrototypeOf,
    ReflectApply,
    ReflectGetOwnPropertyDescriptor,
    Promise: PromiseCtor,
    PromisePrototypeThen,
    SymbolFor,
    ArrayPrototypeSlice,
    ObjectCreate,
    ObjectKeys,
    StringPrototypeIndexOf,
    StringPrototypeReplaceAll,
    StringPrototypeToWellFormed,
} = primordials;

function isError(value: unknown): boolean {
    return ErrorIsError
        ? ErrorIsError(value)
        : FunctionPrototypeSymbolHasInstance(ErrorCtor, value);
}

export function parseEnv(content: string): Record<string, string> {
    if (typeof content !== 'string') throw invalidArgType('content', 'of type string', content);
    const entries = parseEnvEntries(content);
    const result = {};
    for (let i = 0; i < entries.length; i += 2) {
        ObjectDefineProperty(result, entries[i], {
            value: entries[i + 1],
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }
    return result;
}

export function toUSVString(value: unknown): string {
    if (typeof value === 'symbol')
        throw new TypeErrorCtor('Cannot convert a Symbol value to a string');
    return StringPrototypeToWellFormed(StringCtor(value));
}

export function inherits(ctor: Function, superCtor: Function): void {
    if (typeof ctor !== 'function') throw invalidArgType('ctor', 'of type function', ctor);
    if (typeof superCtor !== 'function') {
        throw invalidArgType('superCtor', 'of type function', superCtor);
    }
    if (superCtor.prototype === undefined) {
        throw invalidArgType('superCtor.prototype', 'of type object', superCtor.prototype);
    }
    ObjectDefineProperty(ctor, 'super_', {
        value: superCtor,
        writable: true,
        configurable: true,
    });
    ObjectSetPrototypeOf(ctor.prototype, superCtor.prototype);
}

const customPromisify = SymbolFor('nodejs.util.promisify.custom');

function copyFunctionMetadata(target: Function, original: Function): void {
    ObjectSetPrototypeOf(target, ObjectGetPrototypeOf(original));
    const descriptors: PropertyDescriptorMap = ObjectGetOwnPropertyDescriptors(original);
    // Existing non-configurable properties cannot be replaced.
    const keys = ReflectOwnKeys(descriptors);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (ReflectGetOwnPropertyDescriptor(target, key)?.configurable === false) continue;
        if (key === 'prototype' || key === 'caller' || key === 'arguments') continue;
        ObjectDefineProperty(target, key, descriptors[key]);
    }
}

export function promisify(original: Function): Function {
    if (typeof original !== 'function') {
        throw invalidArgType('original', 'of type function', original);
    }
    const custom = original[customPromisify];
    if (custom !== undefined) {
        if (typeof custom !== 'function') {
            throw invalidArgType('util.promisify.custom', 'of type function', custom);
        }
        ObjectDefineProperty(custom, customPromisify, { value: custom, configurable: true });
        return custom;
    }
    function fn(this: unknown, ...args: unknown[]) {
        return new PromiseCtor((resolve, reject) => {
            ArrayPrototypePush(args, (error: unknown, value: unknown) => {
                if (error) reject(error);
                else resolve(value);
            });
            ReflectApply(original, this, args);
        });
    }
    copyFunctionMetadata(fn, original);
    ObjectDefineProperty(fn, customPromisify, { value: fn, configurable: true });
    return fn;
}
ObjectDefineProperty(promisify, 'custom', {
    value: customPromisify,
    enumerable: true,
    writable: true,
    configurable: true,
});

export function callbackify(original: Function): Function {
    if (typeof original !== 'function') {
        throw invalidArgType('original', 'of type function', original);
    }
    function callbackified(this: unknown, ...args: unknown[]) {
        const callback = args[args.length - 1];
        if (typeof callback !== 'function') {
            throw invalidArgType('last argument', 'of type function', callback);
        }
        args.length--;
        const receiver = this;
        const promise = ReflectApply(original, receiver, args);
        const fulfilled = (value: unknown) =>
            queueNextTick(() => ReflectApply(callback, receiver, [null, value]));
        const rejected = (reason: unknown) => {
            if (!reason) {
                const error = new ErrorCtor('Promise was rejected with falsy value') as Error & {
                    code: string;
                    reason: unknown;
                };
                error.code = 'ERR_FALSY_VALUE_REJECTION';
                error.reason = reason;
                reason = error;
            }
            queueNextTick(() => ReflectApply(callback, receiver, [reason]));
        };
        // Subscribe synchronously. Promise.resolve would accept plain values and defer thenables.
        if (isPromise(promise) && !ObjectPrototypeHasOwnProperty(promise, 'then')) {
            PromisePrototypeThen(promise, fulfilled, rejected);
        } else {
            ReflectApply(promise.then, promise, [fulfilled, rejected]);
        }
    }
    copyFunctionMetadata(callbackified, original);
    ObjectDefineProperty(callbackified, 'length', {
        value: original.length + 1,
        configurable: true,
    });
    ObjectDefineProperty(callbackified, 'name', {
        value: original.name + 'Callbackified',
        configurable: true,
    });
    return callbackified;
}

// Deprecations are once per code, or once per wrapper when no code was supplied.
const warnedDeprecations = new SetCtor();
let cachedProcess: any;
function processObject(): any {
    return (cachedProcess ??= commonjsBuiltin('node:process').default);
}

export function deprecate(
    fn: Function,
    msg: string,
    code?: string,
    options: { modifyPrototype?: boolean } = {},
): Function {
    if (typeof fn !== 'function') throw invalidArgType('fn', 'of type function', fn);
    if (typeof msg !== 'string') throw invalidArgType('msg', 'of type string', msg);
    if (code !== undefined && typeof code !== 'string')
        throw invalidArgType('code', 'of type string', code);
    if (options === null || typeof options !== 'object')
        throw invalidArgType('options', 'of type object', options);
    if (options.modifyPrototype !== undefined && typeof options.modifyPrototype !== 'boolean')
        throw invalidArgType('options.modifyPrototype', 'of type boolean', options.modifyPrototype);
    if (processObject().noDeprecation) return fn;
    let warned = false;
    function deprecated(this: unknown, ...args: unknown[]) {
        if (!warned) {
            warned = true;
            if (code === undefined || !SetPrototypeHas(warnedDeprecations, code)) {
                if (code !== undefined) SetPrototypeAdd(warnedDeprecations, code);
                const process = processObject();
                process.emitWarning(msg, 'DeprecationWarning', code, deprecated);
            }
        }
        if (new.target) return primordials.ReflectConstruct(fn, args, new.target);
        return ReflectApply(fn, this, args);
    }
    ObjectSetPrototypeOf(deprecated, fn);
    ObjectDefineProperty(deprecated, 'name', { value: fn.name, configurable: true });
    ObjectDefineProperty(deprecated, 'length', { value: fn.length, configurable: true });
    if (options.modifyPrototype !== false && fn.prototype !== undefined)
        deprecated.prototype = fn.prototype;
    return deprecated;
}

const debugCache = ObjectCreate(null);
let debugPattern: RegExp | undefined;
function debugEnabled(section: string): boolean {
    if (debugPattern === undefined) {
        const raw =
            primordials.ObjectGetOwnPropertyDescriptor(internalEnvironment(), 'NODE_DEBUG')
                ?.value ?? '';
        let pattern = '';
        // NODE_DEBUG accepts comma-separated glob patterns. Escape regexp syntax
        // before expanding '*', so environment text is not treated as regex code.
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (ch === ',') pattern += '|';
            else if (ch === '*') pattern += '.*';
            else if (
                StringPrototypeIncludes(primordials.StringFromCharCode(92) + '^$+?.()[]{}|', ch)
            )
                pattern += primordials.StringFromCharCode(92) + ch;
            else pattern += ch;
        }
        debugPattern = new RegExpCtor('^(?:' + pattern + ')$', 'i');
    }
    return RegExpPrototypeExec(debugPattern, section) !== null;
}
export function debuglog(section: string, callback?: Function) {
    if (typeof section !== 'string') throw invalidArgType('section', 'of type string', section);
    if (callback !== undefined && typeof callback !== 'function')
        throw invalidArgType('callback', 'of type function', callback);
    const name = primordials.StringPrototypeToUpperCase(section);
    let actual: (Function & { enabled: boolean }) | undefined;
    function initialize() {
        if (actual !== undefined) return;
        if (debugCache[name] === undefined) {
            const enabled = debugEnabled(name);
            const log = enabled
                ? (...args: unknown[]) => {
                      const process = processObject();
                      process.stderr.write(
                          name +
                              ' ' +
                              process.pid +
                              ': ' +
                              formatWithOptions({ colors: false }, ...args) +
                              '\n',
                      );
                  }
                : () => {};
            ObjectDefineProperty(log, 'enabled', { value: enabled, enumerable: true });
            debugCache[name] = log;
        }
        actual = debugCache[name];
        if (callback !== undefined) callback(actual);
    }
    const logger = (...args: unknown[]) => {
        initialize();
        ReflectApply(actual!, undefined, args);
    };
    ObjectDefineProperty(logger, 'enabled', {
        get() {
            initialize();
            return actual!.enabled;
        },
        enumerable: true,
        configurable: true,
    });
    return logger;
}
export const debug = debuglog;

let systemErrors: Map<number, [string, string]> | undefined;
function errorTable() {
    if (systemErrors === undefined) {
        systemErrors = new primordials.Map();
        const entries = utilSystemErrors();
        for (let i = 0; i < entries.length; i += 3)
            primordials.MapPrototypeSet(systemErrors, entries[i], [entries[i + 1], entries[i + 2]]);
    }
    return systemErrors;
}
function errorNumber(err: number): number {
    if (typeof err !== 'number') throw invalidArgType('err', 'of type number', err);
    if (!primordials.NumberIsSafeInteger(err) || err >= 0)
        throw codedError(
            primordials.RangeError,
            'ERR_OUT_OF_RANGE',
            'err must be a negative safe integer',
        );
    return err;
}
export function getSystemErrorName(err: number): string {
    return (
        primordials.MapPrototypeGet(errorTable(), errorNumber(err))?.[0] ??
        'Unknown system error ' + err
    );
}
export function getSystemErrorMessage(err: number): string {
    return (
        primordials.MapPrototypeGet(errorTable(), errorNumber(err))?.[1] ??
        'Unknown system error ' + err
    );
}
export function getSystemErrorMap(): Map<number, [string, string]> {
    // Return independent entries; user mutations must not affect later lookups.
    const result = new primordials.Map();
    const iterator = MapPrototypeEntries(errorTable());
    while (true) {
        const next = MapIteratorPrototypeNext(iterator);
        if (next.done) break;
        const [number, [name, message]] = next.value;
        primordials.MapPrototypeSet(result, number, [name, message]);
    }
    return result;
}

// Compatibility helpers retained for packages targeting older Node releases.
export const isArray = ArrayIsArray;
export const isBoolean = (v: unknown) => typeof v === 'boolean';
export const isNull = (v: unknown) => v === null;
export const isNullOrUndefined = (v: unknown) => v == null;
export const isNumber = (v: unknown) => typeof v === 'number';
export const isString = (v: unknown) => typeof v === 'string';
export const isSymbol = (v: unknown) => typeof v === 'symbol';
export const isUndefined = (v: unknown) => v === undefined;
export const isRegExp = types.isRegExp;
export const isObject = (v: unknown) => typeof v === 'object' && v !== null;
export const isDate = types.isDate;
export const isFunction = (v: unknown) => typeof v === 'function';
export const isPrimitive = (v: unknown) =>
    v === null || (typeof v !== 'object' && typeof v !== 'function');
export function isBuffer(value: unknown): boolean {
    return (commonjsBuiltin('node:buffer').Buffer as any).isBuffer(value);
}
export function _extend(target: any, source: any) {
    if (source === null || typeof source !== 'object') return target;
    const keys = ObjectKeys(source);
    for (let i = keys.length - 1; i >= 0; i--) target[keys[i]] = source[keys[i]];
    return target;
}

interface ParseOption {
    type: 'string' | 'boolean';
    short?: string;
    multiple?: boolean;
    default?: string | boolean | (string | boolean)[];
}

interface ParseArgsConfig {
    args?: string[];
    options?: Record<string, ParseOption>;
    strict?: boolean;
    allowPositionals?: boolean;
    allowNegative?: boolean;
    tokens?: boolean;
}

export function parseArgs(config: ParseArgsConfig = {}) {
    if (config === null || typeof config !== 'object') {
        throw invalidArgType('config', 'of type object', config);
    }
    const args =
        config.args ??
        ArrayPrototypeSlice(
            (commonjsBuiltin('node:process').default as { argv: string[] }).argv,
            2,
        );
    if (!ArrayIsArray(args)) throw invalidArgType('args', 'an instance of Array', args);
    const definitions = config.options ?? ObjectCreate(null);
    if (typeof definitions !== 'object' || definitions === null || ArrayIsArray(definitions)) {
        throw invalidArgType('options', 'of type object', definitions);
    }
    const strict = config.strict ?? true;
    const allowPositionals = config.allowPositionals ?? !strict;
    const allowNegative = config.allowNegative ?? false;
    const includeTokens = config.tokens ?? false;
    const flags = [
        ['strict', strict],
        ['allowPositionals', allowPositionals],
        ['allowNegative', allowNegative],
        ['tokens', includeTokens],
    ];
    for (let i = 0; i < flags.length; i++) {
        if (typeof flags[i][1] !== 'boolean')
            throw invalidArgType(flags[i][0] as string, 'of type boolean', flags[i][1]);
    }

    const values = ObjectCreate(null);
    const positionals: string[] = [];
    const tokens: object[] = [];
    const shorts = ObjectCreate(null);
    const names = ObjectKeys(definitions);

    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const option = definitions[name];
        if (option === null || typeof option !== 'object') {
            throw invalidArgType('options.' + name, 'of type object', option);
        }
        if (option.type !== 'string' && option.type !== 'boolean') {
            throw invalidArgValue(
                'options.' + name + '.type',
                option.type,
                'must be string or boolean',
            );
        }
        if (option.short !== undefined) {
            if (typeof option.short !== 'string' || option.short.length !== 1) {
                throw invalidArgValue(
                    'options.' + name + '.short',
                    option.short,
                    'must be one character',
                );
            }
            shorts[option.short] = name;
        }
        if (option.multiple !== undefined && typeof option.multiple !== 'boolean') {
            throw invalidArgType(
                'options.' + name + '.multiple',
                'of type boolean',
                option.multiple,
            );
        }

        if (!ObjectPrototypeHasOwnProperty(option, 'default')) continue;
        const value = option.default;
        if (value === undefined) continue;
        const key = 'options.' + name + '.default';
        const validate: (item: unknown, key: string) => void =
            option.type === 'boolean' ? validateBoolean : validateString;
        if (option.multiple) {
            if (!ArrayIsArray(value)) throw invalidArgType(key, 'an instance of Array', value);
            for (let j = 0; j < value.length; j++) {
                validate(value[j], key + '[' + j + ']');
            }
        } else {
            validate(value, key);
        }
    }

    function definition(name: string): ParseOption | undefined {
        return ObjectPrototypeHasOwnProperty(definitions, name) ? definitions[name] : undefined;
    }

    function fail(code: string, message: string): never {
        throw codedError(TypeErrorCtor, code, message);
    }

    function setOption(
        name: string,
        rawName: string,
        index: number,
        value: string | undefined,
        inlineValue: boolean | undefined,
        negative = false,
    ) {
        const option = definition(name);
        if (strict && option === undefined) {
            fail('ERR_PARSE_ARGS_UNKNOWN_OPTION', 'Unknown option ' + rawName);
        }
        if (
            strict &&
            ((option?.type === 'string' && value === undefined) ||
                (option?.type === 'boolean' && value !== undefined))
        ) {
            fail('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', 'Invalid value for ' + rawName);
        }
        const result = value === undefined ? !negative : value;
        if (option?.multiple) {
            if (!ObjectPrototypeHasOwnProperty(values, name)) values[name] = [];
            ArrayPrototypePush(values[name], result);
        } else {
            values[name] = result;
        }
        if (includeTokens)
            ArrayPrototypePush(tokens, {
                kind: 'option',
                name,
                rawName,
                index,
                value,
                inlineValue,
            });
    }

    let terminated = false;
    for (let i = 0; i < args.length; i++) {
        const argument = args[i];
        if (typeof argument !== 'string')
            throw invalidArgType('args[' + i + ']', 'of type string', argument);
        if (!terminated && argument === '--') {
            terminated = true;
            if (includeTokens) ArrayPrototypePush(tokens, { kind: 'option-terminator', index: i });
            continue;
        }
        if (!terminated && StringPrototypeStartsWith(argument, '--')) {
            const index = i;
            const equal = StringPrototypeIndexOf(argument, '=', 2);
            const rawName = equal === -1 ? argument : StringPrototypeSlice(argument, 0, equal);
            let name = StringPrototypeSlice(rawName, 2);
            const negative =
                allowNegative &&
                StringPrototypeStartsWith(name, 'no-') &&
                (definition(StringPrototypeSlice(name, 3))?.type === 'boolean' ||
                    (!strict && definition(StringPrototypeSlice(name, 3)) === undefined));
            if (negative) name = StringPrototypeSlice(name, 3);
            let value: string | undefined;
            let inline: boolean | undefined;
            if (equal !== -1) {
                value = StringPrototypeSlice(argument, equal + 1);
                inline = true;
            } else if (definition(name)?.type === 'string' && i + 1 < args.length) {
                const next = args[i + 1];
                if (strict && next.length > 1 && StringPrototypeStartsWith(next, '-')) {
                    fail('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', 'Ambiguous value for ' + rawName);
                }
                value = args[++i];
                inline = false;
            }
            setOption(name, rawName, index, value, inline, negative);
            continue;
        }
        if (!terminated && argument.length > 1 && argument[0] === '-') {
            const index = i;
            for (let j = 1; j < argument.length; j++) {
                const short = argument[j];
                const rawName = '-' + short;
                const name = shorts[short] ?? short;
                if (definition(name)?.type === 'string') {
                    let value: string | undefined;
                    let inline: boolean | undefined;
                    if (j + 1 < argument.length) {
                        value = StringPrototypeSlice(argument, j + 1);
                        inline = true;
                    } else if (i + 1 < args.length) {
                        if (
                            strict &&
                            args[i + 1].length > 1 &&
                            StringPrototypeStartsWith(args[i + 1], '-')
                        ) {
                            fail(
                                'ERR_PARSE_ARGS_INVALID_OPTION_VALUE',
                                'Ambiguous value for ' + rawName,
                            );
                        }
                        value = args[++i];
                        inline = false;
                    }
                    setOption(name, rawName, index, value, inline);
                    break;
                }
                setOption(name, rawName, index, undefined, undefined);
            }
            continue;
        }
        if (!allowPositionals)
            fail('ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL', 'Unexpected argument ' + argument);
        ArrayPrototypePush(positionals, argument);
        if (includeTokens)
            ArrayPrototypePush(tokens, { kind: 'positional', index: i, value: argument });
    }

    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const option = definitions[name];
        if (
            !ObjectPrototypeHasOwnProperty(values, name) &&
            ObjectPrototypeHasOwnProperty(option, 'default')
        ) {
            const value = option.default;
            if (value !== undefined) values[name] = value;
        }
    }
    return includeTokens ? { values, positionals, tokens } : { values, positionals };
}

const textStyles = {
    __proto__: null,
    reset: [0, 0],
    bold: [1, 22],
    dim: [2, 22],
    italic: [3, 23],
    underline: [4, 24],
    blink: [5, 25],
    inverse: [7, 27],
    hidden: [8, 28],
    strikethrough: [9, 29],
    doubleunderline: [21, 24],
    black: [30, 39],
    red: [31, 39],
    green: [32, 39],
    yellow: [33, 39],
    blue: [34, 39],
    magenta: [35, 39],
    cyan: [36, 39],
    white: [37, 39],
    gray: [90, 39],
    grey: [90, 39],
    redBright: [91, 39],
    greenBright: [92, 39],
    yellowBright: [93, 39],
    blueBright: [94, 39],
    magentaBright: [95, 39],
    cyanBright: [96, 39],
    whiteBright: [97, 39],
    blackBright: [90, 39],
    bgBlack: [40, 49],
    bgRed: [41, 49],
    bgGreen: [42, 49],
    bgYellow: [43, 49],
    bgBlue: [44, 49],
    bgMagenta: [45, 49],
    bgCyan: [46, 49],
    bgWhite: [47, 49],
    bgGray: [100, 49],
    bgGrey: [100, 49],
    bgRedBright: [101, 49],
    bgGreenBright: [102, 49],
    bgYellowBright: [103, 49],
    bgBlueBright: [104, 49],
    bgMagentaBright: [105, 49],
    bgCyanBright: [106, 49],
    bgWhiteBright: [107, 49],
    bgBlackBright: [100, 49],
};

export function styleText(
    format: string | string[],
    text: string,
    options: { validateStream?: boolean } = {},
): string {
    if (typeof text !== 'string') throw invalidArgType('text', 'of type string', text);
    const formats = ArrayIsArray(format) ? format : [format];
    for (let i = 0; i < formats.length; i++) {
        if (
            typeof formats[i] !== 'string' ||
            !ObjectPrototypeHasOwnProperty(textStyles, formats[i])
        ) {
            throw invalidArgValue('format', formats[i], 'is not a supported style');
        }
    }
    if (options.validateStream !== false && !consoleColorsEnabled()) return text;
    for (let i = formats.length - 1; i >= 0; i--) {
        const codes = textStyles[formats[i]];
        const open = '\x1b[' + codes[0] + 'm';
        const close = '\x1b[' + codes[1] + 'm';
        text = open + StringPrototypeReplaceAll(text, close, open) + close;
    }
    return text;
}

export function isDeepStrictEqual(
    actual: unknown,
    expected: unknown,
    skipPrototype: boolean | { skipPrototype?: boolean } = false,
): boolean {
    return compareDeep(
        actual,
        expected,
        true,
        skipPrototype === true ||
            (typeof skipPrototype === 'object' && skipPrototype?.skipPrototype === true),
    );
}

interface CallSiteObject {
    functionName: string;
    scriptId: string;
    scriptName: string;
    lineNumber: number;
    columnNumber: number;
    column: number;
}

function validateCallSiteOptions(options: unknown): void {
    validateObject(options, 'options');
    const sourceMap = (options as { sourceMap?: unknown }).sourceMap;
    if (sourceMap !== undefined) validateBoolean(sourceMap, 'options.sourceMap');
}

export function getCallSites(frameCount: unknown = 10, options?: unknown): CallSiteObject[] {
    if (options === undefined) {
        if (typeof frameCount === 'object') {
            options = frameCount;
            validateCallSiteOptions(options);
            frameCount = 10;
        }
    } else {
        validateCallSiteOptions(options);
    }
    validateInteger(frameCount, 'frameCount', 1, 200);

    let frames = captureStackFrames(getCallSites, frameCount);
    // Tuki maps error stacks by default, but call sites keep Node's opt-in behavior.
    if ((options as { sourceMap?: boolean } | undefined)?.sourceMap === true) {
        frames = mapStackFrames(frames);
    }

    const sites: CallSiteObject[] = [];
    for (let index = 0; index < frames.length; index++) {
        const frame = frames[index];
        const column = frame.column ?? 0;
        // LibJS has no script ids. Node reports them as strings, and '0' marks unknown.
        ArrayPrototypePush(sites, {
            __proto__: null,
            functionName: frame.name ?? '',
            scriptId: '0',
            scriptName: frame.file ?? '',
            lineNumber: frame.line ?? 0,
            columnNumber: column,
            column,
        } as CallSiteObject);
    }
    return sites;
}

export {
    stripVTControlCharacters,
    format,
    formatWithOptions,
    inspect,
    TextDecoder,
    TextEncoder,
    isError,
    MIMEType,
    MIMEParams,
};

// Like Node, the default export holds the same functions as the named exports.
export default {
    format,
    getCallSites,
    formatWithOptions,
    inspect,
    TextDecoder,
    TextEncoder,
    isError,
    MIMEType,
    MIMEParams,
    isDeepStrictEqual,
    toUSVString,
    inherits,
    promisify,
    callbackify,
    stripVTControlCharacters,
    types,
    parseEnv,
    parseArgs,
    styleText,
    deprecate,
    debuglog,
    debug,
    getSystemErrorName,
    getSystemErrorMessage,
    getSystemErrorMap,
    isArray,
    isBoolean,
    isNull,
    isNullOrUndefined,
    isNumber,
    isString,
    isSymbol,
    isUndefined,
    isRegExp,
    isObject,
    isDate,
    isFunction,
    isPrimitive,
    isBuffer,
    _extend,
};
