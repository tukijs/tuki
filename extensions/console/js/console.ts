// Adapted from Node.js lib/internal/console/constructor.js, lib/internal/console/global.js
// and lib/internal/cli_table.js.
// Copyright Node.js contributors. All rights reserved. MIT License.
//
// The console can write to either a stream-like sink or a function. Node-specific
// process streams, colors, warnings and diagnostics are installed by an optional adapter.

import { lazyModule } from 'tuki:core/lazy';
import { types } from 'tuki:inspect/types';
import { primordials } from 'tuki:core/primordials';
import {
    codedError,
    invalidArgType,
    validateInteger,
    validateObject,
    validateOneOf,
} from 'tuki:inspect/errors';
import { monotonicNow, print } from 'tuki:console/ops';

export { refreshBuiltinObjectNames } from 'tuki:inspect/config';

// Single-string writes and unused consoles don't need the value formatter.
// Cache the namespace so repeated writes and table cells stay in JavaScript.
type Formatter = typeof import('tuki:inspect/inspect');
const loadFormatter = lazyModule<Formatter>('tuki:inspect/inspect');
let formatter: Formatter | undefined;

function loadInspect(): Formatter {
    return (formatter ??= loadFormatter());
}

const {
    Boolean: BooleanCtor,
    Map: MapCtor,
    Symbol: SymbolCtor,
    TypeError: TypeErrorCtor,
    WeakMap: WeakMapCtor,
    ArrayIsArray,
    ArrayPrototypeJoin,
    ArrayPrototypeMap,
    ArrayPrototypePush,
    ArrayPrototypeUnshift,
    FunctionPrototypeBind,
    MapIteratorPrototypeNext,
    MapPrototypeDelete,
    MapPrototypeEntries,
    MapPrototypeGet,
    MapPrototypeHas,
    MapPrototypeSet,
    MathCeil,
    MathFloor,
    MathMax,
    NumberPrototypeToFixed,
    ObjectDefineProperties,
    ObjectDefineProperty,
    ObjectKeys,
    ObjectPrototypeHasOwnProperty,
    ObjectValues,
    ReflectApply,
    ReflectConstruct,
    ReflectDefineProperty,
    ReflectGetOwnPropertyDescriptor,
    ReflectOwnKeys,
    RegExpPrototypeSymbolReplace,
    SetIteratorPrototypeNext,
    SetPrototypeValues,
    StringPrototypeIncludes,
    StringPrototypeRepeat,
    StringPrototypeSlice,
    StringPrototypeSplit,
    SymbolHasInstance,
    SymbolToStringTag,
    WeakMapPrototypeGet,
    WeakMapPrototypeSet,
} = primordials;

const { captureStackTrace } = primordials.Error as ErrorConstructor & {
    captureStackTrace(target: object, constructor?: Function): void;
};

const { isMap, isMapIterator, isNativeError, isSet, isSetIterator, isTypedArray } = types;

type Output = ((chunk: string) => unknown) | { write(chunk: string, callback?: Function): unknown };

interface ConsoleHost {
    stdout(): Output | undefined;
    stderr(): Output | undefined;
    shouldColorize(stream: Output, native: boolean): boolean;
    emitWarning(message: string): void;
    publish(name: string, args: unknown[]): void;
    clear(stream: Output): void;
}

let host: ConsoleHost | undefined;

const nativeStdout = (chunk: string) => print(chunk, false);
const nativeStderr = (chunk: string) => print(chunk, true);

export function configureConsole(adapter: ConsoleHost): void {
    host = adapter;
}

function isWritable(output: any): boolean {
    return typeof output?.write === 'function' || typeof output === 'function';
}

function hasErrorListeners(stream: any): boolean {
    return (
        typeof stream?.listenerCount === 'function' &&
        typeof stream.once === 'function' &&
        typeof stream.removeListener === 'function'
    );
}

function emitWarning(instance: any, message: string): void {
    if (host === undefined) {
        instance.warn(message);
    } else {
        host.emitWarning(message);
    }
}

const kMaxGroupIndentation = 1000;

const kCounts = SymbolCtor('counts');
const kGroupIndentationWidth = SymbolCtor('kGroupIndentWidth');
const kFormatForStderr = SymbolCtor('kFormatForStderr');
const kFormatForStdout = SymbolCtor('kFormatForStdout');
const kGetInspectOptions = SymbolCtor('kGetInspectOptions');
const kColorMode = SymbolCtor('kColorMode');
const kIsConsole = SymbolCtor('kIsConsole');
const kWriteToConsole = SymbolCtor('kWriteToConsole');
const kBindProperties = SymbolCtor('kBindProperties');
const kBindStreamsEager = SymbolCtor('kBindStreamsEager');
const kBindStreamsLazy = SymbolCtor('kBindStreamsLazy');
const kUseStdout = SymbolCtor('kUseStdout');
const kUseStderr = SymbolCtor('kUseStderr');
const kGroupIndentationString = SymbolCtor('kGroupIndentationString');

const optionsMap = new WeakMapCtor<object, Map<unknown, Record<string, unknown>>>();

function Console(options /* or: stdout, stderr, ignoreErrors = true */) {
    // We have to test new.target here to see if this function is called
    // with new, because we need to define a custom instanceof to accommodate
    // the global console.
    if (new.target === undefined) {
        return ReflectConstruct(Console, arguments);
    }

    if (!options || isWritable(options)) {
        options = {
            stdout: options,
            stderr: arguments[1],
            ignoreErrors: arguments[2],
        };
    }

    const {
        stdout,
        stderr = stdout,
        ignoreErrors = true,
        colorMode = 'auto',
        inspectOptions,
        groupIndentation,
    } = options;

    if (!isWritable(stdout)) {
        throw writableStreamError('stdout');
    }
    if (!isWritable(stderr)) {
        throw writableStreamError('stderr');
    }

    validateOneOf(colorMode, 'colorMode', ['auto', true, false]);

    if (groupIndentation !== undefined) {
        validateInteger(groupIndentation, 'groupIndentation', 0, kMaxGroupIndentation);
    }

    if (inspectOptions !== undefined) {
        validateObject(inspectOptions, 'options.inspectOptions');

        let inspectOptionsMap: Map<unknown, Record<string, unknown>>;

        if (isMap(inspectOptions)) {
            inspectOptionsMap = inspectOptions as Map<unknown, Record<string, unknown>>;
        } else {
            inspectOptionsMap = new MapCtor();
            MapPrototypeSet(inspectOptionsMap, stdout, inspectOptions);
            MapPrototypeSet(inspectOptionsMap, stderr, inspectOptions);
        }

        const entries = MapPrototypeEntries(inspectOptionsMap);

        for (;;) {
            const next = MapIteratorPrototypeNext(entries);

            if (next.done) {
                break;
            }

            if (next.value[1].colors !== undefined && options.colorMode !== undefined) {
                throw codedError(
                    TypeErrorCtor,
                    'ERR_INCOMPATIBLE_OPTION_PAIR',
                    'Option "options.inspectOptions.color" cannot be used in combination ' +
                        'with option "colorMode"',
                );
            }
        }
        WeakMapPrototypeSet(optionsMap, this, inspectOptionsMap);
    }

    // Bind the prototype functions to this Console instance
    const keys = ObjectKeys(Console.prototype);

    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];

        // We have to bind the methods grabbed from the instance instead of from
        // the prototype so that users extending the Console can override them
        // from the prototype chain of the subclass.
        this[key] = FunctionPrototypeBind(this[key], this);
        ObjectDefineProperty(this[key], 'name', {
            __proto__: null,
            value: key,
        } as PropertyDescriptor);
    }

    this[kBindStreamsEager](stdout, stderr);
    this[kBindProperties](ignoreErrors, colorMode, groupIndentation);
}

function writableStreamError(name: string) {
    return codedError(
        TypeErrorCtor,
        'ERR_CONSOLE_WRITABLE_STREAM',
        `Console expects a writable stream instance for ${name}`,
    );
}

const consolePropAttributes = {
    writable: true,
    enumerable: false,
    configurable: true,
};

// Fixup global.console instanceof global.console.Console
ObjectDefineProperty(Console, SymbolHasInstance, {
    __proto__: null,
    value: {
        [SymbolHasInstance](instance) {
            return instance[kIsConsole];
        },
    }[SymbolHasInstance],
} as PropertyDescriptor);

const kColorInspectOptions = { colors: true };
const kNoColorInspectOptions = {};

// Tuki's stack overflow error is an InternalError rather than V8's RangeError.
function isStackOverflowError(error: unknown) {
    try {
        return (
            isNativeError(error) && (error as Error).message === 'Call stack size limit exceeded'
        );
    } catch {
        return false;
    }
}

function inspectStream(console: any, useStdout: boolean) {
    return useStdout ? console._stdout : console._stderr;
}

function shouldColorize(stream: any) {
    if (host !== undefined) {
        return host.shouldColorize(stream, stream === nativeStdout || stream === nativeStderr);
    }

    return (
        stream?.isTTY &&
        (typeof stream.getColorDepth === 'function' ? stream.getColorDepth() > 2 : true)
    );
}

const prototypeInternals = {
    // Eager version for the Console constructor
    [kBindStreamsEager](stdout, stderr) {
        ObjectDefineProperties(this, {
            _stdout: { __proto__: null, ...consolePropAttributes, value: stdout },
            _stderr: { __proto__: null, ...consolePropAttributes, value: stderr },
        } as PropertyDescriptorMap);
    },

    // Resolve the optional host streams on first use. Do not cache the fallback
    // function, since a host may register its stream factory during bootstrap.
    [kBindStreamsLazy](object) {
        const streams = { stdout: undefined, stderr: undefined };
        ObjectDefineProperties(this, {
            _stdout: {
                __proto__: null,
                enumerable: false,
                configurable: true,
                get() {
                    return (streams.stdout ||= object.stdout) ?? nativeStdout;
                },
                set(value) {
                    streams.stdout = value;
                },
            },
            _stderr: {
                __proto__: null,
                enumerable: false,
                configurable: true,
                get() {
                    return (streams.stderr ||= object.stderr) ?? nativeStderr;
                },
                set(value) {
                    streams.stderr = value;
                },
            },
        } as PropertyDescriptorMap);
    },

    [kBindProperties](ignoreErrors, colorMode, groupIndentation = 2) {
        ObjectDefineProperties(this, {
            _stdoutErrorHandler: {
                __proto__: null,
                ...consolePropAttributes,
                value: createWriteErrorHandler(this, kUseStdout),
            },
            _stderrErrorHandler: {
                ...consolePropAttributes,
                __proto__: null,
                value: createWriteErrorHandler(this, kUseStderr),
            },
            _ignoreErrors: {
                __proto__: null,
                ...consolePropAttributes,
                value: BooleanCtor(ignoreErrors),
            },
            _times: { __proto__: null, ...consolePropAttributes, value: new MapCtor() },
            // Corresponds to https://console.spec.whatwg.org/#count-map
            [kCounts]: { __proto__: null, ...consolePropAttributes, value: new MapCtor() },
            [kColorMode]: { __proto__: null, ...consolePropAttributes, value: colorMode },
            [kIsConsole]: { __proto__: null, ...consolePropAttributes, value: true },
            [kGroupIndentationWidth]: {
                __proto__: null,
                ...consolePropAttributes,
                value: groupIndentation,
            },
            [kGroupIndentationString]: {
                __proto__: null,
                ...consolePropAttributes,
                value: '',
            },
            [SymbolToStringTag]: {
                __proto__: null,
                writable: false,
                enumerable: false,
                configurable: true,
                value: 'console',
            },
        } as unknown as PropertyDescriptorMap);
    },

    [kWriteToConsole](streamSymbol, string) {
        const ignoreErrors = this._ignoreErrors;
        const groupIndent = this[kGroupIndentationString];
        const useStdout = streamSymbol === kUseStdout;

        if (groupIndent.length !== 0) {
            if (StringPrototypeIncludes(string, '\n')) {
                string = RegExpPrototypeSymbolReplace(/\n/g, string, `\n${groupIndent}`);
            }
            string = groupIndent + string;
        }

        const stream = useStdout ? this._stdout : this._stderr;
        const errorHandler = useStdout ? this._stdoutErrorHandler : this._stderrErrorHandler;

        string += '\n';

        if (ignoreErrors === false) {
            const write = stream?.write;
            if (typeof write === 'function') ReflectApply(write, stream, [string]);
            else stream(string);
            return;
        }

        // A plain function or write-only object has no stream error events.
        let handlesErrors = false;
        try {
            const write = stream?.write;
            const isStream = typeof write === 'function';
            handlesErrors = isStream && hasErrorListeners(stream);
            if (handlesErrors) {
                if (stream.listenerCount('error') === 0) stream.once('error', noop);

                ReflectApply(write, stream, [string, errorHandler]);
            } else if (isStream) {
                ReflectApply(write, stream, [string]);
            } else {
                stream(string);
            }
        } catch (e) {
            if (isStackOverflowError(e)) throw e;
        } finally {
            if (handlesErrors) stream.removeListener('error', noop);
        }
    },

    [kGetInspectOptions](stream) {
        let color = this[kColorMode];
        if (color === 'auto') {
            color = shouldColorize(stream);
        }

        const inspectOptionsMap = WeakMapPrototypeGet(optionsMap, this);
        const options = inspectOptionsMap ? MapPrototypeGet(inspectOptionsMap, stream) : undefined;
        if (options) {
            if (options.colors === undefined) {
                options.colors = color;
            }
            return options;
        }

        return color ? kColorInspectOptions : kNoColorInspectOptions;
    },

    [kFormatForStdout](args) {
        if (args.length === 1) {
            // Fast path: single string, don't call format.
            const a0 = args[0];
            if (typeof a0 === 'string') {
                return a0;
            }
        }
        const opts = this[kGetInspectOptions](inspectStream(this, true));
        ArrayPrototypeUnshift(args, opts);
        return ReflectApply(loadInspect().formatWithOptions, null, args);
    },

    [kFormatForStderr](args) {
        if (args.length === 1) {
            // Fast path: single string, don't call format.
            const a0 = args[0];
            if (typeof a0 === 'string') {
                return a0;
            }
        }
        const opts = this[kGetInspectOptions](inspectStream(this, false));
        ArrayPrototypeUnshift(args, opts);
        return ReflectApply(loadInspect().formatWithOptions, null, args);
    },
};

{
    const symbols = ReflectOwnKeys(prototypeInternals);

    for (let i = 0; i < symbols.length; i++) {
        ObjectDefineProperty(Console.prototype, symbols[i], {
            __proto__: null,
            ...consolePropAttributes,
            value: prototypeInternals[symbols[i]],
        } as PropertyDescriptor);
    }
}

// Make a function that can serve as the callback passed to `stream.write()`.
function createWriteErrorHandler(instance, streamSymbol) {
    return (err) => {
        // This conditional evaluates to true if and only if there was an error
        // that was not already emitted (which happens when the _write callback
        // is invoked asynchronously).
        const stream = streamSymbol === kUseStdout ? instance._stdout : instance._stderr;
        if (err != null && hasErrorListeners(stream) && !stream._writableState?.errorEmitted) {
            // If there was an error, it will be emitted on `stream` as
            // an `error` event. Adding a `once` listener will keep that error
            // from becoming an uncaught exception, but since the handler is
            // removed after the event, non-console.* writes won't be affected.
            // we are only adding noop if there is no one else listening for 'error'
            if (stream.listenerCount('error') === 0) {
                stream.once('error', noop);
            }
        }
    };
}

function pad(value: number | string) {
    const text = `${value}`;

    return text.length < 2 ? `0${text}` : text;
}

// Follows formatTime() in Node's lib/internal/util/debuglog.js.
function formatTime(ms: number): string {
    let hours = 0;
    let minutes = 0;
    let seconds = 0;

    if (ms >= 1000) {
        if (ms >= 60_000) {
            if (ms >= 3_600_000) {
                hours = MathFloor(ms / 3_600_000);
                ms %= 3_600_000;
            }
            minutes = MathFloor(ms / 60_000);
            ms %= 60_000;
        }
        seconds = ms / 1000;
    }

    if (hours !== 0 || minutes !== 0) {
        const parts = StringPrototypeSplit(NumberPrototypeToFixed(seconds, 3), '.', 2);
        const res = hours !== 0 ? `${hours}:${pad(minutes)}` : minutes;

        return `${res}:${pad(parts[0])}.${parts[1]} (${hours !== 0 ? 'h:m' : ''}m:ss.mmm)`;
    }

    if (seconds !== 0) {
        return `${NumberPrototypeToFixed(seconds, 3)}s`;
    }

    return `${+NumberPrototypeToFixed(ms, 3)}ms`;
}

// Follows timeLogImpl() in Node's lib/internal/util/debuglog.js. Tuki stores monotonic
// milliseconds instead of process.hrtime() pairs.
function timeLogImpl(consoleRef, timesStore, implementation, label, args?) {
    const start = MapPrototypeGet(timesStore, label);
    if (start === undefined) {
        emitWarning(consoleRef, `No such label '${label}' for ${implementation}`);
        return;
    }

    const formatted = formatTime(monotonicNow() - start);

    if (args === undefined) {
        consoleRef.log('%s: %s', label, formatted);
    } else {
        ReflectApply(consoleRef.log, consoleRef, ['%s: %s', label, formatted, ...args]);
    }
}

const consoleMethods = {
    log(...args) {
        host?.publish('log', args);
        this[kWriteToConsole](kUseStdout, this[kFormatForStdout](args));
    },

    info(...args) {
        host?.publish('info', args);
        this[kWriteToConsole](kUseStdout, this[kFormatForStdout](args));
    },

    debug(...args) {
        host?.publish('debug', args);
        this[kWriteToConsole](kUseStdout, this[kFormatForStdout](args));
    },

    warn(...args) {
        host?.publish('warn', args);
        this[kWriteToConsole](kUseStderr, this[kFormatForStderr](args));
    },

    error(...args) {
        host?.publish('error', args);
        this[kWriteToConsole](kUseStderr, this[kFormatForStderr](args));
    },

    dir(object, options) {
        this[kWriteToConsole](
            kUseStdout,
            loadInspect().inspect(object, {
                customInspect: false,
                ...this[kGetInspectOptions](inspectStream(this, true)),
                ...options,
            }),
        );
    },

    time(label: unknown = 'default') {
        // Coerces everything other than Symbol to a string
        const logLabel = `${label}`;
        const timesStore = this._times;

        if (MapPrototypeHas(timesStore, logLabel)) {
            emitWarning(this, `Label '${logLabel}' already exists for console.time()`);
            return;
        }

        MapPrototypeSet(timesStore, logLabel, monotonicNow());
    },

    timeEnd(label: unknown = 'default') {
        const logLabel = `${label}`;

        timeLogImpl(this, this._times, 'console.timeEnd()', logLabel);
        MapPrototypeDelete(this._times, logLabel);
    },

    timeLog(label: unknown = 'default', ...data) {
        timeLogImpl(this, this._times, 'console.timeLog()', `${label}`, data);
    },

    trace: function trace(...args) {
        const err = {
            name: 'Trace',
            message: this[kFormatForStderr](args),
            stack: undefined as unknown,
        };
        captureStackTrace(err, trace);

        // Tuki stacks do not start with the `name: message` heading that V8 adds.
        const frames = RegExpPrototypeSymbolReplace(/\n$/, `${err.stack}`, '');
        this.error(`Trace: ${err.message}\n${frames}`);
    },

    // Defined by: https://console.spec.whatwg.org/#assert
    assert(expression, ...args) {
        if (!expression) {
            if (args.length && typeof args[0] === 'string') {
                args[0] = `Assertion failed: ${args[0]}`;
            } else {
                ArrayPrototypeUnshift(args, 'Assertion failed');
            }
            // The arguments will be formatted in warn() again
            ReflectApply(this.warn, this, args);
        }
    },

    // Defined by: https://console.spec.whatwg.org/#clear
    clear() {
        const stdout = this._stdout;

        if (host !== undefined) {
            host.clear(stdout);
        } else if (stdout?.isTTY && typeof stdout.write === 'function') {
            stdout.write('\x1b[1;1H');
            stdout.write('\x1b[0J');
        }
    },

    // Defined by: https://console.spec.whatwg.org/#count
    count(label: unknown = 'default') {
        // Ensures that label is a string, and only things that can be
        // coerced to strings. e.g. Symbol is not allowed
        label = `${label}`;
        const counts = this[kCounts];
        let count = MapPrototypeGet(counts, label);
        if (count === undefined) count = 1;
        else count++;
        MapPrototypeSet(counts, label, count);
        this.log(`${label}: ${count}`);
    },

    // Defined by: https://console.spec.whatwg.org/#countreset
    countReset(label: unknown = 'default') {
        const counts = this[kCounts];
        if (!MapPrototypeHas(counts, label)) {
            emitWarning(this, `Count for '${label}' does not exist`);
            return;
        }
        MapPrototypeDelete(counts, `${label}`);
    },

    group(...data) {
        if (data.length > 0) {
            ReflectApply(this.log, this, data);
        }

        let currentIndentation = this[kGroupIndentationString];
        currentIndentation += StringPrototypeRepeat(' ', this[kGroupIndentationWidth]);
        this[kGroupIndentationString] = currentIndentation;
    },

    groupEnd() {
        const currentIndentation = this[kGroupIndentationString];
        const newIndentation = StringPrototypeSlice(
            currentIndentation,
            0,
            currentIndentation.length - this[kGroupIndentationWidth],
        );

        this[kGroupIndentationString] = newIndentation;
    },

    // https://console.spec.whatwg.org/#table
    table(tabularData, properties?) {
        if (properties !== undefined && !ArrayIsArray(properties)) {
            throw invalidArgType('properties', 'Array', properties);
        }

        if (tabularData === null || typeof tabularData !== 'object') return this.log(tabularData);

        const final = (k, v) => this.log(cliTable(k, v));

        const _inspect = (v) => {
            const depth =
                v !== null && typeof v === 'object' && !isArray(v) && ObjectKeys(v).length > 2
                    ? -1
                    : 0;
            const opt = {
                depth,
                maxArrayLength: 3,
                breakLength: Infinity,
                ...this[kGetInspectOptions](inspectStream(this, true)),
            };
            return loadInspect().inspect(v, opt);
        };
        const getIndexArray = (length) => {
            const indexes = [];
            for (let i = 0; i < length; i++) {
                ArrayPrototypePush(indexes, _inspect(i));
            }
            return indexes;
        };

        const mapIter = isMapIterator(tabularData);
        let isKeyValue = false;
        let i = 0;
        if (mapIter) {
            const res = loadInspect().previewIteratorEntries(tabularData);
            tabularData = res[0];
            isKeyValue = res[1];
        }

        if (isKeyValue || isMap(tabularData)) {
            const keys = [];
            const values = [];
            let length = 0;
            if (mapIter) {
                for (; i < tabularData.length / 2; ++i) {
                    ArrayPrototypePush(keys, _inspect(tabularData[i * 2]));
                    ArrayPrototypePush(values, _inspect(tabularData[i * 2 + 1]));
                    length++;
                }
            } else {
                const entries = MapPrototypeEntries(tabularData);
                for (;;) {
                    const next = MapIteratorPrototypeNext(entries);
                    if (next.done) break;
                    ArrayPrototypePush(keys, _inspect(next.value[0]));
                    ArrayPrototypePush(values, _inspect(next.value[1]));
                    length++;
                }
            }
            return final([iterKey, keyKey, valuesKey], [getIndexArray(length), keys, values]);
        }

        const setIter = isSetIterator(tabularData);
        if (setIter) tabularData = loadInspect().previewIteratorEntries(tabularData)[0];

        const setlike = setIter || mapIter || isSet(tabularData);
        if (setlike) {
            const values = [];
            let length = 0;
            if (isSet(tabularData)) {
                const iterator = SetPrototypeValues(tabularData);
                for (;;) {
                    const next = SetIteratorPrototypeNext(iterator);
                    if (next.done) break;
                    ArrayPrototypePush(values, _inspect(next.value));
                    length++;
                }
            } else {
                for (; length < tabularData.length; length++) {
                    ArrayPrototypePush(values, _inspect(tabularData[length]));
                }
            }
            return final([iterKey, valuesKey], [getIndexArray(length), values]);
        }

        const map = { __proto__: null };
        let hasPrimitives = false;
        const valuesKeyArray = [];
        const indexKeyArray = ObjectKeys(tabularData);

        for (; i < indexKeyArray.length; i++) {
            const item = tabularData[indexKeyArray[i]];
            const primitive =
                item === null || (typeof item !== 'function' && typeof item !== 'object');
            if (properties === undefined && primitive) {
                hasPrimitives = true;
                valuesKeyArray[i] = _inspect(item);
            } else {
                const keys = properties || ObjectKeys(item);
                for (let j = 0; j < keys.length; j++) {
                    const key = keys[j];
                    map[key] ??= [];
                    if ((primitive && properties) || !ObjectPrototypeHasOwnProperty(item, key))
                        map[key][i] = '';
                    else map[key][i] = _inspect(item[key]);
                }
            }
        }

        const keys = ObjectKeys(map);
        const values = ObjectValues(map);
        if (hasPrimitives) {
            ArrayPrototypePush(keys, valuesKey);
            ArrayPrototypePush(values, valuesKeyArray);
        }
        ArrayPrototypeUnshift(keys, indexKey);
        ArrayPrototypeUnshift(values, indexKeyArray);

        return final(keys, values);
    },
};

const keyKey = 'Key';
const valuesKey = 'Values';
const indexKey = '(index)';
const iterKey = '(iteration index)';

// Buffers are typed arrays, which covers Node's separate isBuffer() check.
const isArray = (v) => ArrayIsArray(v) || isTypedArray(v);

function noop() {}

const tableChars = {
    middleMiddle: '─',
    rowMiddle: '┼',
    topRight: '┐',
    topLeft: '┌',
    leftMiddle: '├',
    topMiddle: '┬',
    bottomRight: '┘',
    bottomLeft: '└',
    bottomMiddle: '┴',
    rightMiddle: '┤',
    left: '│ ',
    right: ' │',
    middle: ' │ ',
};

const renderRow = (row, columnWidths) => {
    let out = tableChars.left;
    for (let i = 0; i < row.length; i++) {
        const cell = row[i];
        const len = loadInspect().getStringWidth(cell);
        const needed = columnWidths[i] - len;
        // round(needed) + ceil(needed) will always add up to the amount
        // of spaces we need while also left justifying the output.
        out += cell + StringPrototypeRepeat(' ', MathCeil(needed));
        if (i !== row.length - 1) out += tableChars.middle;
    }
    out += tableChars.right;
    return out;
};

const cliTable = (head, columns) => {
    const rows = [];
    const columnWidths = ArrayPrototypeMap(head, (h) => loadInspect().getStringWidth(h));
    let longestColumn = -Infinity;
    for (let i = 0; i < columns.length; i++) {
        longestColumn = MathMax(longestColumn, columns[i].length);
    }

    for (let i = 0; i < head.length; i++) {
        const column = columns[i];
        for (let j = 0; j < longestColumn; j++) {
            if (rows[j] === undefined) rows[j] = [];
            const value = (rows[j][i] = ObjectPrototypeHasOwnProperty(column, j) ? column[j] : '');
            const width = columnWidths[i] || 0;
            const counted = loadInspect().getStringWidth(value);
            columnWidths[i] = MathMax(width, counted);
        }
    }

    const divider = ArrayPrototypeMap(columnWidths, (i) =>
        StringPrototypeRepeat(tableChars.middleMiddle, i + 2),
    );

    let result =
        tableChars.topLeft +
        ArrayPrototypeJoin(divider, tableChars.topMiddle) +
        tableChars.topRight +
        '\n' +
        renderRow(head, columnWidths) +
        '\n' +
        tableChars.leftMiddle +
        ArrayPrototypeJoin(divider, tableChars.rowMiddle) +
        tableChars.rightMiddle +
        '\n';

    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        result += `${renderRow(row, columnWidths)}\n`;
    }

    result +=
        tableChars.bottomLeft +
        ArrayPrototypeJoin(divider, tableChars.bottomMiddle) +
        tableChars.bottomRight;

    return result;
};

{
    const methods = ReflectOwnKeys(consoleMethods);

    for (let i = 0; i < methods.length; i++) {
        Console.prototype[methods[i]] = consoleMethods[methods[i]];
    }

    Console.prototype.dirxml = Console.prototype.log;
    Console.prototype.groupCollapsed = Console.prototype.group;
}

const console = { __proto__: {} } as Record<PropertyKey, any>;

// Since Console is not on the prototype chain of the global console,
// the symbol properties on Console.prototype have to be looked up from
// the global console itself. In addition, we need to make the global
// console a namespace by binding the console methods directly onto
// the global console with the receiver fixed.
{
    const props = ReflectOwnKeys(Console.prototype);

    for (let i = 0; i < props.length; i++) {
        const prop = props[i];

        if (prop === 'constructor') {
            continue;
        }

        const desc = ReflectGetOwnPropertyDescriptor(Console.prototype, prop)!;

        if (typeof desc.value === 'function') {
            // fix the receiver. Node's inspector integration names the global methods
            // after their keys, so dirxml is not reported as log.
            const name = typeof prop === 'string' ? prop : desc.value.name;
            desc.value = FunctionPrototypeBind(desc.value, console);
            ReflectDefineProperty(desc.value, 'name', {
                __proto__: null,
                value: name,
            } as PropertyDescriptor);
        }
        ReflectDefineProperty(console, prop, desc);
    }

    console[kBindProperties](true, 'auto');

    // This is a legacy feature - the Console constructor is exposed on
    // the global console instance.
    console.Console = Console;

    console[kBindStreamsLazy]({
        get stdout() {
            return host?.stdout();
        },
        get stderr() {
            return host?.stderr();
        },
    });
}

export const {
    log,
    info,
    debug,
    warn,
    error,
    dir,
    time,
    timeEnd,
    timeLog,
    trace,
    assert,
    clear,
    count,
    countReset,
    group,
    groupEnd,
    table,
    dirxml,
    groupCollapsed,
} = console;

export { Console, console };
export default console;
