import {
    processConfig,
    processPermissionsEnabled,
    processPermissionHas,
    processPermissionDrop,
    processCheckEnv,
    processEnvAllowed,
    parseEnvEntries,
    readEnvFile,
    processCwd,
    processChdir,
    processCredentials,
    processGroups,
    processUmask,
    processTitle,
    processSetTitle,
    processDlopen,
    processExit,
    processHrtime,
    processMemoryUsage,
    processResourceUsage,
    processRss,
    processSetExitCode,
    processUptime,
    processKill,
    processPrintWarning,
    processRegisterLifecycle,
    processActiveResourcesInfo,
    processSignalStart,
    processSignalWait,
    processSignalStop,
    osConstants,
    queueNextTick,
} from 'tuki:node/ops';
import { EventEmitter } from 'node:events';
import { activeDomain, setActiveDomain, dispatchDomainError } from 'tuki:node/domain-context';
import { getStdio, getWarningWriter } from 'tuki:node/stdio-config';
import { setWarningEmitter } from 'tuki:node/warnings';
import {
    commonjsBuiltin,
    isBuiltinModule,
    setSourceMapSupport,
    sourceMapSupport,
} from 'tuki:core/ops';
import {
    invalidArgValue,
    rethrowUvException,
    validateBoolean,
    validateNumber,
    validateObject,
} from 'tuki:node/errors';
import { primordials } from 'tuki:core/primordials';

const {
    BigInt,
    Number,
    Proxy,
    RangeError,
    String,
    TypeError,
    ArrayIsArray,
    ArrayPrototypeIncludes,
    ArrayPrototypePush,
    JSONStringify,
    MapPrototypeDelete,
    MapPrototypeGet,
    MapPrototypeSet,
    NumberIsInteger,
    NumberIsNaN,
    NumberIsSafeInteger,
    ObjectAssign,
    ObjectDefineProperty,
    ObjectKeys,
    Error,
    ErrorPrototypeToString,
    FunctionPrototypeSymbolHasInstance,
    ReflectApply,
    ObjectPrototypeHasOwnProperty,
    ReflectDefineProperty,
    ReflectDeleteProperty,
    ReflectGet,
    ReflectGetOwnPropertyDescriptor,
    ReflectHas,
    ReflectOwnKeys,
    StringPrototypeToUpperCase,
    StringPrototypeStartsWith,
    StringPrototypeTrimEnd,
    SymbolToStringTag,
    RegExpPrototypeExec,
} = primordials;

const captureWarningStack = Error.captureStackTrace;
const nativeConfig = processConfig();
const windows = nativeConfig.platform === 'win32';

function codedError(Constructor, code: string, message: string) {
    const error = new Constructor(message);

    error.code = code;

    return error;
}

function describe(value: unknown): string {
    if (value === null || value === undefined) {
        return `Received ${value}`;
    }

    if (typeof value === 'function') {
        return `Received function ${value.name || '<anonymous>'}`;
    }

    if (typeof value === 'object') {
        return 'Received an instance of Object';
    }

    if (typeof value === 'string') {
        return `Received type string (${JSONStringify(value)})`;
    }

    return `Received type ${typeof value} (${String(value)})`;
}

function invalidType(name: string, expected: string, value: unknown) {
    return codedError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        `The "${name}" argument must be ${expected}. ${describe(value)}`,
    );
}

function outOfRange(name: string, range: string, received: unknown) {
    return codedError(
        RangeError,
        'ERR_OUT_OF_RANGE',
        `The value of "${name}" is out of range. It must be ${range}. Received ${received}`,
    );
}

// Node accepts integers and strings that contain an integer.
function exitCodeValue(code: unknown): number | undefined {
    if (code === undefined || code === null) {
        return undefined;
    }

    let numeric = code;

    if (typeof code === 'string' && code !== '' && !NumberIsNaN(Number(code))) {
        numeric = Number(code);
    }

    if (typeof numeric !== 'number') {
        throw invalidType('code', 'of type number', code);
    }

    if (!NumberIsInteger(numeric)) {
        throw outOfRange('code', 'an integer', numeric);
    }

    if (!NumberIsSafeInteger(numeric)) {
        throw outOfRange('code', '>= -9007199254740991 && <= 9007199254740991', numeric);
    }

    // Node stores exit codes in an Int32Array.
    return numeric | 0;
}

let currentExitCode: number | undefined = undefined;

function setExitCode(code: unknown): void {
    const value = exitCodeValue(code);

    processSetExitCode(value);
    currentExitCode = value;
}

function invalidEnvDescriptor(message: string) {
    return codedError(TypeError, 'ERR_INVALID_OBJECT_DEFINE_PROPERTY', `'process.env' ${message}`);
}

let internalEnvironmentView: Record<string, string>;
let consumeEnvironmentEntry: (name: string) => string | undefined;

function createEnv(entries: [string, string][]) {
    const restricted = processPermissionsEnabled();
    const target: Record<string, string> = {};
    // Proxy inspection may reveal the actual target and handler. Keep host
    // environment entries in a private closure when permission checks apply.
    const storage: Record<string, string> = restricted ? {} : target;
    // Windows environment names are case-insensitive. Keep the original spelling of
    // the first definition, as Windows does.
    const names = windows ? new primordials.Map() : undefined;

    function key(property: string | symbol): string | symbol {
        if (names === undefined || typeof property !== 'string') {
            return property;
        }

        return MapPrototypeGet(names, StringPrototypeToUpperCase(property)) ?? property;
    }

    function define(property: string | symbol, value: string): boolean {
        const name = key(property);

        if (names !== undefined && typeof name === 'string') {
            MapPrototypeSet(names, StringPrototypeToUpperCase(name), name);
        }

        return ReflectDefineProperty(storage, name, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }

    for (let index = 0; index < entries.length; index++) {
        define(entries[index][0], entries[index][1]);
    }

    const handlers: ProxyHandler<Record<string, string>> = {
        get(_target, property, receiver) {
            if (typeof property === 'symbol') {
                return ReflectGet(storage, property, receiver);
            }

            if (restricted) processCheckEnv(property);
            return ReflectGet(storage, key(property), receiver);
        },

        has(_target, property) {
            if (restricted && typeof property === 'string') processCheckEnv(property);
            return ReflectHas(storage, key(property));
        },

        getOwnPropertyDescriptor(_target, property) {
            if (restricted && typeof property === 'string' && !processEnvAllowed(property))
                return undefined;
            return ReflectGetOwnPropertyDescriptor(storage, key(property));
        },

        set(_target, property, value) {
            if (typeof property === 'symbol') {
                throw new TypeError('Cannot convert a Symbol value to a string');
            }

            if (restricted) processCheckEnv(property);
            return define(property, String(value));
        },

        defineProperty(_target, property, descriptor) {
            if ('get' in descriptor || 'set' in descriptor) {
                throw invalidEnvDescriptor('does not accept an accessor(getter/setter) descriptor');
            }

            if (!descriptor.writable || !descriptor.enumerable || !descriptor.configurable) {
                throw invalidEnvDescriptor(
                    'only accepts a configurable, writable, and enumerable data descriptor',
                );
            }

            if (typeof property === 'symbol') {
                throw new TypeError('Cannot convert a Symbol value to a string');
            }

            if (restricted) processCheckEnv(property);
            return define(property, String(descriptor.value));
        },

        deleteProperty(_target, property) {
            if (restricted && typeof property === 'string') processCheckEnv(property);
            const name = key(property);

            if (names !== undefined && typeof name === 'string') {
                MapPrototypeDelete(names, StringPrototypeToUpperCase(name));
            }

            ReflectDeleteProperty(storage, name);

            return true;
        },
    };

    if (restricted) {
        ObjectDefineProperty(handlers, 'ownKeys', {
            value() {
                const keys = ReflectOwnKeys(storage);
                const visible: (string | symbol)[] = [];
                for (let i = 0; i < keys.length; i++) {
                    const key = keys[i];
                    if (typeof key !== 'string' || processEnvAllowed(key))
                        ArrayPrototypePush(visible, key);
                }
                return visible;
            },
        });
        // Hidden configurable keys cannot be omitted from ownKeys once the
        // underlying target becomes non-extensible.
        ObjectDefineProperty(handlers, 'preventExtensions', { value: () => false });
        ObjectDefineProperty(handlers, 'setPrototypeOf', { value: () => false });
    }

    // A hostile Object.prototype must not supply an inherited Proxy trap
    // that receives the unfiltered environment target.
    primordials.ObjectSetPrototypeOf(handlers, null);
    // Own data properties only. Inherited getters must never receive the trusted
    // view as a receiver, even after application code mutates Object.prototype.
    const internalHandlers: ProxyHandler<Record<string, string>> = {
        get(_target, property) {
            return ReflectGetOwnPropertyDescriptor(storage, key(property))?.value;
        },
        has(_target, property) {
            return ReflectGetOwnPropertyDescriptor(storage, key(property)) !== undefined;
        },
        ownKeys() {
            return ReflectOwnKeys(storage);
        },
        getOwnPropertyDescriptor(_target, property) {
            const descriptor = ReflectGetOwnPropertyDescriptor(storage, key(property));
            if (descriptor === undefined) return undefined;
            return {
                __proto__: null,
                value: descriptor.value,
                configurable: true,
                enumerable: true,
            };
        },
        set: () => false,
        defineProperty: () => false,
        deleteProperty: () => false,
        preventExtensions: () => false,
        setPrototypeOf: () => false,
    };
    primordials.ObjectSetPrototypeOf(internalHandlers, null);
    internalEnvironmentView = new Proxy(primordials.ObjectCreate(null), internalHandlers);
    consumeEnvironmentEntry = (property) => {
        const name = key(property);
        const value = ReflectGetOwnPropertyDescriptor(storage, name)?.value;
        ReflectDeleteProperty(storage, name);
        if (names !== undefined) {
            MapPrototypeDelete(names, StringPrototypeToUpperCase(property));
        }
        return value;
    };
    return new Proxy(target, handlers);
}

// Private module export only. Never attach this accessor or its result to process
// or pass it to application-provided callbacks or mutable public methods.
export function internalEnvironment(): Record<string, string> {
    return internalEnvironmentView;
}

// Bootstrap consumes transport handshakes without exposing a writable trusted view.
export function consumeInternalEnvironment(name: string): string | undefined {
    return consumeEnvironmentEntry(name);
}

export const argv = nativeConfig.argv;
export const argv0 = nativeConfig.argv0;
export const execArgv = nativeConfig.execArgv;
export const execPath = nativeConfig.execPath;
export const env = createEnv(nativeConfig.env);
// Optional built-in configuration must not prompt during module initialization.
export function optionalEnv(name: string): string | undefined {
    return ReflectGetOwnPropertyDescriptor(env, name)?.value;
}

export const platform = nativeConfig.platform;
export const arch = nativeConfig.arch;
export const pid = nativeConfig.pid;
export const ppid = nativeConfig.ppid;

// using a fixed node version here
// since some dependencies may check for node version and break if it is not compatible
const NODE_VERSION_COMPAT = '24.24.0';

export const version = `v${NODE_VERSION_COMPAT}`;
export const versions: Record<string, string> = {
    tuki: nativeConfig.tukiVersion,
    // fixed node and v8 versions to avoid breaking dependencies that check for node version
    node: NODE_VERSION_COMPAT,
    v8: '13.6.233.17-node.66',
};

// Builds without repository metadata omit the commit instead of reporting a placeholder.
if (nativeConfig.tukiCommitHash !== undefined) {
    versions.tukiCommitHash = nativeConfig.tukiCommitHash;
}

versions.libjs = nativeConfig.libjsVersion;
const dependencyNames = ObjectKeys(nativeConfig.dependencyVersions);
for (let i = 0; i < dependencyNames.length; i++) {
    const name = dependencyNames[i];
    versions[name] = nativeConfig.dependencyVersions[name];
}
// Tuki uses ICU4X, not the ICU4C library used by Node.
if (versions.icu4x !== undefined) versions.icu = versions.icu4x;
export const features = nativeConfig.features;
// This describes Tuki's own build, rather than copying Node's config.gypi.
export const config = primordials.ObjectFreeze({
    target_defaults: primordials.ObjectFreeze({
        default_configuration: features.debug ? 'Debug' : 'Release',
    }),
    variables: primordials.ObjectFreeze({
        target_arch: arch,
        node_shared: false,
        node_use_openssl: false,
        node_use_node_snapshot: false,
        v8_enable_i18n_support: 0,
        asan: 0,
    }),
});
export const release = {
    name: 'tuki',
};

// Like Node, the named export is not synchronized with `process.exitCode`.
export const exitCode = undefined;

export function loadEnvFile(path: string = '.env'): void {
    if (typeof path !== 'string') throw invalidType('path', 'of type string', path);
    let content: string;
    try {
        content = readEnvFile(path);
    } catch (error) {
        rethrowUvException(error);
    }
    const entries = parseEnvEntries(content);
    for (let index = 0; index < entries.length; index += 2) {
        const key = entries[index];
        if (!ObjectPrototypeHasOwnProperty(env, key)) env[key] = entries[index + 1];
    }
}

export function dlopen(module: object, filename: string, flags?: number): void {
    if (module === null || typeof module !== 'object') {
        throw invalidType('module', 'an object', module);
    }
    if (typeof filename !== 'string') throw invalidType('filename', 'of type string', filename);
    if (flags !== undefined) {
        throw codedError(Error, 'ERR_DLOPEN_FAILED', 'Custom dlopen flags are not yet supported');
    }
    processDlopen(module, filename);
}

export function getBuiltinModule(id: string): unknown {
    if (typeof id !== 'string') throw invalidType('id', 'of type string', id);
    if (!isBuiltinModule(id)) return undefined;
    const name = StringPrototypeStartsWith(id, 'node:') ? id : 'node:' + id;
    const namespace = commonjsBuiltin(name);
    return ObjectPrototypeHasOwnProperty(namespace, 'default') ? namespace.default : namespace;
}

export function cwd(): string {
    return processCwd();
}

export function chdir(directory: string): void {
    if (typeof directory !== 'string') throw invalidType('directory', 'of type string', directory);
    if (!nativeConfig.hostChdir)
        throw codedError(
            TypeError,
            'ERR_WORKER_UNSUPPORTED_OPERATION',
            'Changing the host working directory is unavailable in this runtime',
        );
    try {
        processChdir(directory);
    } catch (error) {
        rethrowUvException(error);
    }
}

// Node defines the credential getters only on POSIX platforms.
export let getuid: (() => number) | undefined;
export let geteuid: (() => number) | undefined;
export let getgid: (() => number) | undefined;
export let getegid: (() => number) | undefined;
export let getgroups: (() => number[]) | undefined;

if (platform !== 'win32') {
    getuid = function getuid() {
        return processCredentials('uid')[0];
    };
    geteuid = function geteuid() {
        return processCredentials('uid')[1];
    };
    getgid = function getgid() {
        return processCredentials('gid')[2];
    };
    getegid = function getegid() {
        return processCredentials('gid')[3];
    };
    getgroups = function getgroups() {
        return processGroups();
    };
}

export function uptime(): number {
    return processUptime();
}

export function getActiveResourcesInfo(): string[] {
    return processActiveResourcesInfo();
}

let signalNames: Record<string, number> | undefined;
// The OS umask belongs to the host process, not the VM.
export function umask(mask?: number | string): number {
    if (mask === undefined) return processUmask(undefined);
    if (typeof mask === 'string') {
        if (RegExpPrototypeExec(/^[0-7]+$/, mask) === null)
            throw codedError(TypeError, 'ERR_INVALID_ARG_VALUE', 'Invalid octal umask');
        mask = primordials.NumberParseInt(mask, 8);
    } else if (typeof mask !== 'number') {
        throw invalidType('mask', 'of type number or an octal string', mask);
    }
    if (!NumberIsInteger(mask) || mask < 0 || mask > 0xffffffff)
        throw outOfRange('mask', 'an unsigned 32-bit integer', mask);
    if (!nativeConfig.hostUmask)
        throw codedError(
            TypeError,
            'ERR_WORKER_UNSUPPORTED_OPERATION',
            'Changing the host umask is unavailable in this runtime',
        );
    return processUmask(mask);
}

export function kill(pid: number, signal: string | number = 'SIGTERM'): boolean {
    if (typeof pid !== 'number') throw invalidType('pid', 'of type number', pid);
    if (!NumberIsInteger(pid) || pid < -2147483648 || pid > 2147483647)
        throw outOfRange('pid', 'a signed 32-bit integer', pid);
    const names = (signalNames ??= osConstants().signals);
    let number: number;
    if (typeof signal === 'string' && ObjectPrototypeHasOwnProperty(names, signal))
        number = names[signal];
    else if (
        typeof signal === 'number' &&
        NumberIsInteger(signal) &&
        signal >= 0 &&
        signal <= 2147483647
    )
        number = signal;
    else throw codedError(TypeError, 'ERR_UNKNOWN_SIGNAL', 'Unknown signal: ' + String(signal));
    try {
        return processKill(pid, number);
    } catch (error) {
        rethrowUvException(error);
    }
}

export function emitWarning(
    warning: string | Error,
    typeOrOptions?: any,
    code?: string | Function,
    ctor?: Function,
): void {
    let type = 'Warning';
    let detail: string | undefined;
    if (typeOrOptions !== null && typeof typeOrOptions === 'object') {
        type = typeOrOptions.type ?? 'Warning';
        code = typeOrOptions.code;
        ctor = typeOrOptions.ctor;
        detail = typeOrOptions.detail;
    } else if (typeof typeOrOptions === 'function') ctor = typeOrOptions;
    else if (typeOrOptions !== undefined) type = typeOrOptions;
    if (typeof code === 'function') {
        ctor = code;
        code = undefined;
    }
    if (typeof type !== 'string') throw invalidType('type', 'of type string', type);
    if (code !== undefined && typeof code !== 'string')
        throw invalidType('code', 'of type string', code);
    if (ctor !== undefined && typeof ctor !== 'function')
        throw invalidType('ctor', 'of type function', ctor);
    if (detail !== undefined && typeof detail !== 'string')
        throw invalidType('detail', 'of type string', detail);
    let error: any;
    if (typeof warning === 'string') {
        error = new Error(warning);
        error.name = type || 'Warning';
        if (code !== undefined) error.code = code;
        if (detail !== undefined) error.detail = detail;
        if (typeof captureWarningStack === 'function')
            captureWarningStack(error, ctor ?? emitWarning);
    } else if (
        warning !== null &&
        typeof warning === 'object' &&
        (primordials.ErrorIsError
            ? primordials.ErrorIsError(warning)
            : FunctionPrototypeSymbolHasInstance(Error, warning))
    ) {
        error = warning;
    } else throw invalidType('warning', 'a string or Error', warning);
    if (error.name === 'DeprecationWarning') {
        if (process.noDeprecation) return;
        if (process.throwDeprecation) {
            queueNextTick(() => {
                throw error;
            });
            return;
        }
    }
    queueNextTick(() => ReflectApply(emitterEmit, process, ['warning', error]));
}

setWarningEmitter(emitWarning);

function printWarning(warning: any): void {
    if (
        ReflectGetOwnPropertyDescriptor(internalEnvironment(), 'NODE_NO_WARNINGS')?.value === '1' ||
        ArrayPrototypeIncludes(execArgv, '--no-warnings')
    )
        return;
    if (warning.name === 'DeprecationWarning' && process.noDeprecation) return;
    const trace =
        process.traceWarnings ||
        (warning.name === 'DeprecationWarning' && process.traceDeprecation);
    const prefix =
        '(tuki:' + pid + ') ' + (warning.code === undefined ? '' : '[' + warning.code + '] ');
    // LibJS stacks hold only frames, so add the `Name: message` line V8 puts first.
    const message =
        trace && typeof warning.stack === 'string'
            ? ErrorPrototypeToString(warning) + '\n' + StringPrototypeTrimEnd(warning.stack)
            : ErrorPrototypeToString(warning);
    const text =
        prefix + message + (typeof warning.detail === 'string' ? '\n' + warning.detail : '');

    const writer = getWarningWriter();

    if (writer === undefined) {
        processPrintWarning(text);
    } else {
        writer(text);
    }
}

export function hrtime(time?: [number, number]): [number, number] {
    const now = processHrtime();

    if (time === undefined) {
        return now;
    }

    if (!ArrayIsArray(time)) {
        throw invalidType('time', 'an instance of Array', time);
    }

    if (time.length !== 2) {
        throw outOfRange('time', '2', time.length);
    }

    let seconds = now[0] - time[0];
    let nanoseconds = now[1] - time[1];

    if (nanoseconds < 0) {
        seconds -= 1;
        nanoseconds += 1e9;
    }

    return [seconds, nanoseconds];
}

hrtime.bigint = function bigint(): bigint {
    const now = processHrtime();

    return BigInt(now[0]) * 1_000_000_000n + BigInt(now[1]);
};

export function memoryUsage() {
    const usage = processMemoryUsage();

    return {
        rss: usage[0],
        heapTotal: usage[1],
        heapUsed: usage[2],
        external: usage[3],
        arrayBuffers: usage[4],
    };
}

memoryUsage.rss = function rss(): number {
    return processRss();
};

function validCpuTime(value: unknown): boolean {
    return typeof value === 'number' && value <= Number.MAX_SAFE_INTEGER && value >= 0;
}

function validateCpuTime(value: unknown, name: string): void {
    if (validCpuTime(value)) return;

    validateNumber(value, name);
    throw invalidArgValue(name, value, 'is invalid', RangeError);
}

// Like Node, any truthy argument is a previous result, and the object check runs only
// after its user time is found to be invalid.
export function cpuUsage(prevValue?: unknown): { user: number; system: number } {
    if (!prevValue) {
        const current = processResourceUsage();

        return { user: current[0], system: current[1] };
    }

    const previous = prevValue as { user: unknown; system: unknown };

    if (!validCpuTime(previous.user)) {
        validateObject(prevValue, 'prevValue');
        validateCpuTime(previous.user, 'prevValue.user');
    }

    validateCpuTime(previous.system, 'prevValue.system');

    const current = processResourceUsage();

    return {
        user: current[0] - (previous.user as number),
        system: current[1] - (previous.system as number),
    };
}

export function resourceUsage() {
    const usage = processResourceUsage();

    return {
        userCPUTime: usage[0],
        systemCPUTime: usage[1],
        maxRSS: usage[2],
        sharedMemorySize: usage[3],
        unsharedDataSize: usage[4],
        unsharedStackSize: usage[5],
        minorPageFault: usage[6],
        majorPageFault: usage[7],
        swappedOut: usage[8],
        fsRead: usage[9],
        fsWrite: usage[10],
        ipcSent: usage[11],
        ipcReceived: usage[12],
        signalsCount: usage[13],
        voluntaryContextSwitches: usage[14],
        involuntaryContextSwitches: usage[15],
    };
}

export function nextTick(callback: Function, ...args: unknown[]): void {
    if (typeof callback !== 'function') {
        throw invalidType('callback', 'of type function', callback);
    }

    queueNextTick(callback, args.length > 0 ? args : undefined);
}

let exiting = false;

function emitExit(code: number): void {
    if (exiting) return;
    exiting = true;
    try {
        ReflectApply(emitterEmit, process, ['exit', code]);
    } finally {
        stopAllSignals();
    }
}

export function exit(code?: unknown): never {
    if (code !== undefined) {
        setExitCode(code);
    }

    emitExit(currentExitCode ?? 0);
    return processExit(currentExitCode ?? 0);
}

export let send: ((...args: any[]) => boolean) | undefined;
export let disconnect: (() => void) | undefined;
export let connected: boolean | undefined;
export let channel: any;

// Used when the host has not enabled process title changes, as in embedded runtimes.
let localTitle = argv0;

function setTitle(title: string): void {
    if (processSetTitle(title) === undefined) localTitle = title;
}

const processProperties = {
    get stdin() {
        return getStdio(0);
    },
    get stdout() {
        return getStdio(1);
    },
    get stderr() {
        return getStdio(2);
    },
    get send() {
        return send;
    },
    get disconnect() {
        return disconnect;
    },
    get connected() {
        return connected;
    },
    get channel() {
        return channel;
    },
    get title(): string {
        return processTitle() ?? localTitle;
    },
    set title(value: unknown) {
        let title: string;

        // A template literal applies ToString. When that throws, Node still clears the title.
        try {
            title = `${value}`;
        } catch (error) {
            setTitle('');
            throw error;
        }

        setTitle(title);
    },
    get sourceMapsEnabled() {
        return sourceMapSupport()[0];
    },
    setSourceMapsEnabled(enabled: unknown): void {
        validateBoolean(enabled, 'enabled');
        setSourceMapSupport(enabled, enabled, enabled);
    },
    argv,
    argv0,
    execArgv,
    execPath,
    env,
    platform,
    arch,
    pid,
    ppid,
    version,
    versions,
    release,
    features,
    config,
    umask,
    kill,
    emitWarning,
    noDeprecation: ArrayPrototypeIncludes(execArgv, '--no-deprecation'),
    throwDeprecation: ArrayPrototypeIncludes(execArgv, '--throw-deprecation'),
    traceDeprecation: ArrayPrototypeIncludes(execArgv, '--trace-deprecation'),
    traceWarnings: ArrayPrototypeIncludes(execArgv, '--trace-warnings'),
    cwd,
    chdir,
    loadEnvFile,
    getBuiltinModule,
    dlopen,
    uptime,
    getActiveResourcesInfo,
    hrtime,
    memoryUsage,
    cpuUsage,
    resourceUsage,
    nextTick,
    exit,
};

const process = processProperties as typeof processProperties & EventEmitter;
if (getuid !== undefined) {
    ObjectAssign(process, { getuid, geteuid, getgid, getegid, getgroups });
}
primordials.ObjectSetPrototypeOf(process, EventEmitter.prototype);
primordials.ReflectApply(EventEmitter, process, []);
process.on('warning', printWarning);

// Track only reported rejections, without retaining promises that never gain a handler.
const reported = new primordials.WeakMap();
const emitterPrototype = (EventEmitter as any).prototype;
const emitterEmit = emitterPrototype.emit;

// Override listener mutations only for the process instance. Using the methods
// rather than removable newListener hooks also covers removeAllListeners().
const activeSignals: Record<string, object> = primordials.ObjectCreate(null);
const emitterAdd = emitterPrototype.addListener;
const emitterPrepend = emitterPrototype.prependListener;
const emitterRemove = emitterPrototype.removeListener;
const emitterRemoveAll = emitterPrototype.removeAllListeners;
const emitterListenerCount = emitterPrototype.listenerCount;
function stopAllSignals(): void {
    const names = ObjectKeys(activeSignals);
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        delete activeSignals[name];
        processSignalStop(signalNames![name]);
    }
}
function reconcileSignal(name: unknown): void {
    if (
        !nativeConfig.signalEvents ||
        typeof name !== 'string' ||
        !StringPrototypeStartsWith(name, 'SIG')
    )
        return;
    const names = (signalNames ??= osConstants().signals);
    if (!ObjectPrototypeHasOwnProperty(names, name)) return;
    const number = names[name];
    const token = activeSignals[name];
    const count = ReflectApply(emitterListenerCount, process, [name]);
    if (count === 0) {
        if (token !== undefined) {
            delete activeSignals[name];
            processSignalStop(number);
        }
        return;
    }
    if (token !== undefined) return;
    let supported: boolean;
    try {
        supported = processSignalStart(number);
    } catch (error) {
        rethrowUvException(error);
    }
    if (!supported) return;
    const generation = {};
    activeSignals[name] = generation;
    async function readSignal() {
        while (activeSignals[name as string] === generation) {
            if (!(await processSignalWait(number))) return;
            if (activeSignals[name as string] === generation) {
                try {
                    ReflectApply(emitterEmit, process, [name, name]);
                } catch (error) {
                    queueNextTick(() => {
                        throw error;
                    });
                }
            }
        }
    }
    primordials.PromisePrototypeThen(readSignal(), undefined, (error) => {
        if (activeSignals[name as string] !== generation) return;
        delete activeSignals[name as string];
        processSignalStop(number);
        queueNextTick(() => {
            throw error;
        });
    });
}

if (nativeConfig.signalEvents) {
    function addSignalListener(name, listener) {
        ReflectApply(emitterAdd, process, [name, listener]);
        try {
            reconcileSignal(name);
        } catch (error) {
            ReflectApply(emitterRemove, process, [name, listener]);
            throw error;
        }
        return process;
    }
    function prependSignalListener(name, listener) {
        ReflectApply(emitterPrepend, process, [name, listener]);
        try {
            reconcileSignal(name);
        } catch (error) {
            ReflectApply(emitterRemove, process, [name, listener]);
            throw error;
        }
        return process;
    }
    function removeSignalListener(name, listener) {
        ReflectApply(emitterRemove, process, [name, listener]);
        reconcileSignal(name);
        return process;
    }
    function removeAllSignalListeners(name?) {
        const all = arguments.length === 0;
        ReflectApply(emitterRemoveAll, process, all ? [] : [name]);
        if (all) {
            const names = ObjectKeys(activeSignals);
            for (let i = 0; i < names.length; i++) reconcileSignal(names[i]);
        } else reconcileSignal(name);
        return process;
    }
    const overrides = {
        on: addSignalListener,
        addListener: addSignalListener,
        prependListener: prependSignalListener,
        removeListener: removeSignalListener,
        off: removeSignalListener,
        removeAllListeners: removeAllSignalListeners,
    };
    const names = ObjectKeys(overrides);
    for (let i = 0; i < names.length; i++) {
        ObjectDefineProperty(process, names[i], {
            value: overrides[names[i]],
            writable: true,
            configurable: true,
        });
    }
}

function dispatchLifecycle(event: string, value: any, extra: any): boolean {
    if (event === 'beforeExit') {
        // Embedded runtimes can execute more than one entrypoint.
        exiting = false;
        return ReflectApply(emitterEmit, process, ['beforeExit', value]);
    }
    if (event === 'exit') {
        try {
            emitExit(value);
        } finally {
            exiting = false;
        }
        return true;
    }
    if (event === 'unhandledRejection') {
        if (dispatchDomainError(value)) return true;
        primordials.WeakMapPrototypeSet(reported, extra, true);
        return ReflectApply(emitterEmit, process, ['unhandledRejection', value, extra]);
    }
    if (event === 'rejectionHandled') {
        if (!primordials.WeakMapPrototypeDelete(reported, value)) return false;
        return ReflectApply(emitterEmit, process, ['rejectionHandled', value]);
    }
    if (event === 'uncaughtException') {
        if (dispatchDomainError(value)) return true;
        if (
            extra === 'unhandledRejection' &&
            !(primordials.ErrorIsError
                ? primordials.ErrorIsError(value)
                : FunctionPrototypeSymbolHasInstance(Error, value))
        ) {
            value = codedError(
                Error,
                'ERR_UNHANDLED_REJECTION',
                'Unhandled promise rejection: ' + String(value),
            );
        }
        ReflectApply(emitterEmit, process, ['uncaughtExceptionMonitor', value, extra]);
        return ReflectApply(emitterEmit, process, ['uncaughtException', value, extra]);
    }
    return false;
}
export function installProcessIpc(ipc: any): void {
    send = (...args: any[]) => primordials.ReflectApply(ipc.send, ipc, args);
    disconnect = () => {
        ipc.disconnect();
        connected = ipc.connected;
    };
    connected = true;
    channel = ipc;
}

export function closeProcessIpc(): void {
    connected = false;
    channel = null;
}

// This module loads lazily, after user code may have changed array iteration.
function defineReadOnly(name: string, value: unknown): void {
    ObjectDefineProperty(process, name, {
        value,
        writable: false,
        enumerable: true,
        configurable: true,
    });
}

defineReadOnly('version', version);
defineReadOnly('versions', versions);
defineReadOnly('release', release);
defineReadOnly('features', features);
defineReadOnly('config', config);
if (processPermissionsEnabled()) {
    ObjectDefineProperty(process, 'permission', {
        value: primordials.ObjectFreeze({
            has(scope: string, resource?: string): boolean {
                if (typeof scope !== 'string') throw invalidType('scope', 'of type string', scope);
                if (resource != null && typeof resource !== 'string')
                    throw invalidType('reference', 'of type string', resource);
                return processPermissionHas(scope, resource ?? undefined);
            },
            drop(scope: string, resource?: string): void {
                if (typeof scope !== 'string') throw invalidType('scope', 'of type string', scope);
                if (resource != null && typeof resource !== 'string')
                    throw invalidType('reference', 'of type string', resource);
                processPermissionDrop(scope, resource ?? undefined);
            },
        }),
        writable: false,
        enumerable: true,
        configurable: false,
    });
}

ObjectDefineProperty(process, 'domain', {
    get: activeDomain,
    set: setActiveDomain,
    enumerable: true,
    configurable: true,
});

ObjectDefineProperty(process, 'exitCode', {
    get() {
        return currentExitCode;
    },
    set(code) {
        setExitCode(code);
    },
    enumerable: true,
    configurable: false,
});

ObjectDefineProperty(process, SymbolToStringTag, {
    value: 'process',
    writable: false,
    enumerable: false,
    configurable: true,
});

processRegisterLifecycle(dispatchLifecycle);

export default process;
