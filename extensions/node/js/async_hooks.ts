import { primordials } from 'tuki:core/primordials';
import { commonjsBuiltin } from 'tuki:core/ops';
import { capture, get, has, install, inContext, withValue, disable } from 'tuki:core/async_context';
import type { Context } from 'tuki:core/async_context';
import { codedError, invalidArgType } from 'tuki:node/errors';
import { processExit, queueNextTick } from 'tuki:node/ops';
import { emitWarning } from 'tuki:node/warnings';

const {
    ArrayIsArray,
    ArrayPrototypeIndexOf,
    ArrayPrototypePop,
    ArrayPrototypePush,
    ArrayPrototypeSlice,
    ArrayPrototypeSplice,
    Error,
    NumberIsSafeInteger,
    ObjectDefineProperties,
    ObjectDefineProperty,
    ObjectFreeze,
    ObjectIs,
    RangeError,
    ReflectApply,
    StringPrototypeEndsWith,
    StringPrototypeStartsWith,
    TypeError,
} = primordials;
type Callback<T, A extends unknown[]> = (...args: A) => T;

function validate(fn: unknown): asserts fn is Function {
    if (typeof fn !== 'function') throw invalidArgType('callback', 'of type function', fn);
}

function bindContext<F extends Function>(context: Context, fn: F, thisArg?: unknown): F {
    validate(fn);
    const bound = function bound(this: unknown, ...args: unknown[]) {
        return inContext(context, fn, thisArg === undefined ? this : thisArg, args);
    };
    ObjectDefineProperty(bound, 'length', {
        value: fn.length,
        configurable: true,
    });
    return bound as unknown as F;
}

export class AsyncLocalStorage<T = unknown> {
    #key: object = {};
    #defaultValue: T | undefined;
    #name: string;

    constructor(options: { defaultValue?: T; name?: string } = {}) {
        if (options === null || typeof options !== 'object' || ArrayIsArray(options)) {
            throw invalidArgType('options', 'of type object', options);
        }
        this.#defaultValue = options.defaultValue;
        this.#name = options.name === undefined ? '' : `${options.name}`;
    }

    get name(): string {
        return this.#name;
    }

    getStore(): T | undefined {
        const context = capture();
        return has(context, this.#key) ? (get(context, this.#key) as T) : this.#defaultValue;
    }

    run<R, A extends unknown[]>(store: T, callback: Callback<R, A>, ...args: A): R {
        const previous = this.getStore();
        if (ObjectIs(previous, store)) return ReflectApply(callback, null, args);
        this.enterWith(store);
        try {
            return ReflectApply(callback, null, args);
        } finally {
            // Restore this store while retaining changes to other storage instances.
            this.enterWith(previous);
        }
    }

    enterWith(store: T): void {
        install(withValue(capture(), this.#key, store));
    }

    disable(): void {
        // Node 24 invalidates captures of this frame, but preserves older frames.
        disable(capture(), this.#key);
    }

    exit<R, A extends unknown[]>(callback: Callback<R, A>, ...args: A): R {
        return this.run(undefined, callback, ...args);
    }

    static bind<F extends Function>(fn: F): F {
        return bindContext(capture(), fn);
    }

    static snapshot() {
        const context = capture();
        return function snapshot<R, A extends unknown[]>(fn: Callback<R, A>, ...args: A): R {
            validate(fn);
            return inContext<R>(context, fn, undefined, args);
        };
    }

    // Retain Tuki's existing instance alias.
    snapshot() {
        return AsyncLocalStorage.snapshot();
    }
}

// Node assigns IDs to every async resource and reports each one to enabled hooks. Tuki
// does that for AsyncResource instances only. Promises, timers and I/O run with the
// top-level IDs and do not emit hook events.
const topLevelResource = {};
const topLevelScope: Scope = { asyncId: 1, triggerAsyncId: 0, resource: topLevelResource };

interface Scope {
    asyncId: number;
    triggerAsyncId: number;
    resource: object;
}

const scopes: Scope[] = [];
let lastAsyncId = 1;

function currentScope(): Scope {
    return scopes.length === 0 ? topLevelScope : scopes[scopes.length - 1];
}

export function executionAsyncId(): number {
    return currentScope().asyncId;
}

export function triggerAsyncId(): number {
    return currentScope().triggerAsyncId;
}

export function executionAsyncResource(): object {
    return currentScope().resource;
}

export const asyncWrapProviders = ObjectFreeze({
    __proto__: null,
    NONE: 0,
    DIRHANDLE: 1,
    DNSCHANNEL: 2,
    ELDHISTOGRAM: 3,
    FILEHANDLE: 4,
    FILEHANDLECLOSEREQ: 5,
    BLOBREADER: 6,
    FSEVENTWRAP: 7,
    FSREQCALLBACK: 8,
    FSREQPROMISE: 9,
    GETADDRINFOREQWRAP: 10,
    GETNAMEINFOREQWRAP: 11,
    HEAPSNAPSHOT: 12,
    HTTP2SESSION: 13,
    HTTP2STREAM: 14,
    HTTP2PING: 15,
    HTTP2SETTINGS: 16,
    HTTPINCOMINGMESSAGE: 17,
    HTTPCLIENTREQUEST: 18,
    LOCKS: 19,
    JSSTREAM: 20,
    JSUDPWRAP: 21,
    MESSAGEPORT: 22,
    PIPECONNECTWRAP: 23,
    PIPESERVERWRAP: 24,
    PIPEWRAP: 25,
    PROCESSWRAP: 26,
    PROMISE: 27,
    QUERYWRAP: 28,
    QUIC_ENDPOINT: 29,
    QUIC_LOGSTREAM: 30,
    QUIC_SESSION: 31,
    QUIC_STREAM: 32,
    QUIC_UDP: 33,
    SHUTDOWNWRAP: 34,
    SIGNALWRAP: 35,
    STATWATCHER: 36,
    STREAMPIPE: 37,
    TCPCONNECTWRAP: 38,
    TCPSERVERWRAP: 39,
    TCPWRAP: 40,
    TTYWRAP: 41,
    UDPSENDWRAP: 42,
    UDPWRAP: 43,
    SIGINTWATCHDOG: 44,
    WORKER: 45,
    WORKERCPUPROFILE: 46,
    WORKERCPUUSAGE: 47,
    WORKERHEAPPROFILE: 48,
    WORKERHEAPSNAPSHOT: 49,
    WORKERHEAPSTATISTICS: 50,
    WRITEWRAP: 51,
    ZLIB: 52,
    CHECKPRIMEREQUEST: 53,
    PBKDF2REQUEST: 54,
    KEYPAIRGENREQUEST: 55,
    KEYGENREQUEST: 56,
    KEYEXPORTREQUEST: 57,
    ARGON2REQUEST: 58,
    CIPHERREQUEST: 59,
    DERIVEBITSREQUEST: 60,
    HASHREQUEST: 61,
    RANDOMBYTESREQUEST: 62,
    RANDOMPRIMEREQUEST: 63,
    SCRYPTREQUEST: 64,
    SIGNREQUEST: 65,
    TLSWRAP: 66,
    VERIFYREQUEST: 67,
});

type HookName = 'init' | 'before' | 'after' | 'destroy' | 'promiseResolve';

interface HookCallbacks {
    init?: (asyncId: number, type: string, triggerAsyncId: number, resource: object) => void;
    before?: (asyncId: number) => void;
    after?: (asyncId: number) => void;
    destroy?: (asyncId: number) => void;
    promiseResolve?: (asyncId: number) => void;
}

const enabledHooks: AsyncHook[] = [];
let callbacksOf: (hook: AsyncHook) => HookCallbacks;
let hookCallDepth = 0;
let pendingHooks: AsyncHook[] | null = null;
let inspectThrown: ((value: unknown) => string) | undefined;

function mutableHooks(): AsyncHook[] {
    if (hookCallDepth === 0) {
        return enabledHooks;
    }

    if (pendingHooks === null) {
        pendingHooks = ArrayPrototypeSlice(enabledHooks);
    }

    return pendingHooks;
}

function restorePendingHooks(): void {
    if (pendingHooks === null) {
        return;
    }

    ArrayPrototypeSplice(enabledHooks, 0, enabledHooks.length);

    for (let index = 0; index < pendingHooks.length; index++) {
        ArrayPrototypePush(enabledHooks, pendingHooks[index]);
    }

    pendingHooks = null;
}

function thrownStack(error: unknown): string | undefined {
    try {
        if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
            const stack = (error as { stack?: unknown }).stack;

            if (typeof stack === 'string') {
                return stack;
            }
        }
    } catch {
        // A throwing stack getter must not keep the process alive.
    }

    return undefined;
}

function formatThrown(error: unknown): string {
    try {
        inspectThrown ??= (commonjsBuiltin('node:util') as { inspect: (value: unknown) => string })
            .inspect;
        return inspectThrown(error);
    } catch {
        return 'thrown value';
    }
}

function thrownHeading(error: unknown): string {
    try {
        if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
            const name = (error as { name?: unknown }).name;
            const message = (error as { message?: unknown }).message;

            if (typeof message === 'string') {
                const prefix = typeof name === 'string' && name.length > 0 ? name : 'Error';
                return message.length > 0 ? prefix + ': ' + message : prefix;
            }
        }
    } catch {
        // Fall through to a safe inspection of the thrown value.
    }

    return 'Error: ' + formatThrown(error);
}

function formatFatal(error: unknown): string {
    const heading = thrownHeading(error);
    let stack = thrownStack(error);

    if (stack === undefined) {
        try {
            const wrapped = new Error(formatThrown(error));
            stack = typeof wrapped.stack === 'string' ? wrapped.stack : undefined;
        } catch {
            stack = undefined;
        }
    }

    if (stack === undefined) {
        return heading;
    }

    if (StringPrototypeStartsWith(stack, heading)) {
        return stack;
    }

    return heading + '\n' + stack;
}

function loadProcess(): {
    stderr?: { write?: (message: string) => void };
    exit?: (code: number) => never;
} {
    return commonjsBuiltin('node:process') as {
        stderr?: { write?: (message: string) => void };
        exit?: (code: number) => never;
    };
}

function writeFatal(message: string): void {
    try {
        const process = loadProcess();
        const text = StringPrototypeEndsWith(message, '\n') ? message : message + '\n';
        process.stderr?.write?.(text);
    } catch {
        // Exit even if reporting the hook failure fails.
    }
}

function fatalHookError(error: unknown): never {
    let message = 'Uncaught exception in async hook';

    try {
        message = formatFatal(error);
    } catch {
        // Keep the fallback message and still exit.
    }

    writeFatal(message);

    try {
        const exit = loadProcess().exit;
        if (typeof exit === 'function') {
            exit(1);
        }
    } catch {
        // Fall through to the native exit request.
    }

    processExit(1);
    throw error;
}

function emitHook(name: HookName, args: unknown[]): void {
    // Membership changes during dispatch apply after the outermost hook call returns.
    const hooks = enabledHooks;
    hookCallDepth++;

    try {
        for (let index = 0; index < hooks.length; index++) {
            const callback = callbacksOf(hooks[index])[name];

            if (callback !== undefined) {
                ReflectApply(callback, hooks[index], args);
            }
        }
    } catch (error) {
        fatalHookError(error);
    } finally {
        hookCallDepth--;

        if (hookCallDepth === 0) {
            restorePendingHooks();
        }
    }
}

function hooksHave(name: HookName): boolean {
    for (let index = 0; index < enabledHooks.length; index++) {
        if (callbacksOf(enabledHooks[index])[name] !== undefined) {
            return true;
        }
    }

    return false;
}

class AsyncHook {
    #callbacks: HookCallbacks;

    static {
        callbacksOf = (hook) => hook.#callbacks;
    }

    constructor(callbacks: HookCallbacks) {
        const names: HookName[] = ['init', 'before', 'after', 'destroy', 'promiseResolve'];
        const validated: Record<string, Function | undefined> = {};

        for (let index = 0; index < names.length; index++) {
            const callback = callbacks?.[names[index]];

            if (callback !== undefined && typeof callback !== 'function') {
                throw codedError(
                    TypeError,
                    'ERR_ASYNC_CALLBACK',
                    `hook.${names[index]} must be a function`,
                );
            }

            validated[names[index]] = callback;
        }

        this.#callbacks = validated as HookCallbacks;
    }

    enable(): this {
        const hooks = mutableHooks();

        if (ArrayPrototypeIndexOf(hooks, this) === -1) {
            ArrayPrototypePush(hooks, this);
        }

        return this;
    }

    disable(): this {
        const hooks = mutableHooks();
        const index = ArrayPrototypeIndexOf(hooks, this);

        if (index !== -1) {
            ArrayPrototypeSplice(hooks, index, 1);
        }

        return this;
    }
}

export function createHook(callbacks: HookCallbacks): AsyncHook {
    return new AsyncHook(callbacks);
}

export class AsyncResource {
    #context: Context = capture();
    #asyncId: number;
    #triggerAsyncId: number;

    constructor(
        type: string,
        options: number | { triggerAsyncId?: number; requireManualDestroy?: boolean } = {},
    ) {
        if (typeof type !== 'string') throw invalidArgType('type', 'of type string', type);

        // Without manual destruction Node emits `destroy` when the resource is garbage
        // collected. Tuki only emits it from emitDestroy().
        let trigger: unknown = options;
        if (typeof options !== 'number') {
            trigger =
                options.triggerAsyncId === undefined ? executionAsyncId() : options.triggerAsyncId;
        }

        if (!NumberIsSafeInteger(trigger) || (trigger as number) < -1) {
            throw codedError(
                RangeError,
                'ERR_INVALID_ASYNC_ID',
                `Invalid triggerAsyncId value: ${trigger}`,
            );
        }

        this.#asyncId = ++lastAsyncId;
        this.#triggerAsyncId = trigger as number;

        if (hooksHave('init')) {
            if (type.length === 0) {
                throw codedError(
                    TypeError,
                    'ERR_ASYNC_TYPE',
                    `Invalid name for async "type": ${type}`,
                );
            }

            emitHook('init', [this.#asyncId, type, this.#triggerAsyncId, this]);
        }
    }

    runInAsyncScope<R, A extends unknown[]>(fn: Callback<R, A>, thisArg?: unknown, ...args: A): R {
        validate(fn);

        const scope: Scope = {
            asyncId: this.#asyncId,
            triggerAsyncId: this.#triggerAsyncId,
            resource: this,
        };

        ArrayPrototypePush(scopes, scope);

        try {
            emitHook('before', [this.#asyncId]);
            try {
                return inContext<R>(this.#context, fn, thisArg, args);
            } finally {
                emitHook('after', [this.#asyncId]);
            }
        } finally {
            ArrayPrototypePop(scopes);
        }
    }

    bind<F extends Function>(fn: F, thisArg?: unknown): F {
        validate(fn);

        const resource = this;
        // The deprecated property is independently mutable and does not change execution.
        let exposed: unknown = this;
        const bound = function bound(this: unknown, ...args: unknown[]) {
            const receiver = thisArg === undefined ? this : thisArg;

            return resource.runInAsyncScope(fn as any, receiver, ...args);
        };

        // Node deprecates `asyncResource` (DEP0172) and warns on first use.
        let warned = false;
        const warn = () => {
            if (!warned) {
                warned = true;
                emitWarning(
                    'The asyncResource property on bound functions is deprecated',
                    'DeprecationWarning',
                    'DEP0172',
                );
            }
        };

        ObjectDefineProperties(bound, {
            length: { value: fn.length, configurable: true },
            asyncResource: {
                configurable: true,
                enumerable: true,
                get() {
                    warn();
                    return exposed;
                },
                set(value: unknown) {
                    warn();
                    exposed = value;
                },
            },
        });

        return bound as unknown as F;
    }

    static bind<F extends Function>(fn: F, type = 'bound-anonymous-fn', thisArg?: unknown): F {
        return new AsyncResource(type).bind(fn, thisArg);
    }

    emitDestroy(): this {
        const asyncId = this.#asyncId;

        // Node runs destroy hooks after the current operation, not inside emitDestroy().
        if (hooksHave('destroy')) {
            queueNextTick(() => emitHook('destroy', [asyncId]));
        }

        return this;
    }

    asyncId(): number {
        return this.#asyncId;
    }

    triggerAsyncId(): number {
        return this.#triggerAsyncId;
    }
}

export default {
    AsyncLocalStorage,
    createHook,
    executionAsyncId,
    triggerAsyncId,
    executionAsyncResource,
    asyncWrapProviders,
    AsyncResource,
};
