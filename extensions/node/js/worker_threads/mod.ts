import { EventEmitter } from 'node:events';
import { primordials } from 'tuki:core/primordials';
import { capture, inContext } from 'tuki:core/async_context';
import type { Context } from 'tuki:core/async_context';
import { codedError, invalidArgType, validateObject } from 'tuki:node/errors';
import { commonjsBuiltin } from 'tuki:core/ops';
import {
    workerInfo,
    workerSend,
    workerWait,
    workerTake,
    workerRef,
    workerClose,
    workerTerminate,
    workerHeapStatistics,
} from 'tuki:workers/ops';
import { heapStatistics } from 'tuki:node/heap-statistics';
import {
    BroadcastChannel,
    MessageChannel,
    MessagePort,
    completeTransfer,
    createMessagePort,
    receiveMessage,
    transferables,
} from 'tuki:workers/interfaces';
import { workerMarkUncloneable, workerSpawn, queueNextTick } from 'tuki:node/ops';
const {
    Error,
    TypeError,
    Symbol,
    ArrayIsArray,
    PromiseResolve,
    PromisePrototypeThen,
    ObjectKeys,
    ArrayPrototypePush,
    ArrayPrototypeShift,
    PromiseReject,
    PromiseWithResolvers,
    ArrayPrototypeMap,
    MathMax,
    String,
} = primordials;
const Emitter = EventEmitter as any;
function unsupported(feature: string): Error {
    return codedError(
        Error,
        'ERR_NOT_IMPLEMENTED',
        'node:worker_threads: ' + feature + ' is not implemented',
    );
}
function workerNotRunning(): Error {
    return codedError(Error, 'ERR_WORKER_NOT_RUNNING', 'Worker instance not running');
}
const info = workerInfo();
export const isMainThread = info.id === 0;
export const isInternalThread = false;
export const threadId = info.id;
export const threadName = info.name;
export const workerData = info.data;
export const SHARE_ENV = Symbol('nodejs.worker_threads.SHARE_ENV');

// Limits travel between threads as numbers in this order, with -1 for "not set".
const resourceLimitNames = [
    'maxYoungGenerationSizeMb',
    'maxOldGenerationSizeMb',
    'codeRangeSizeMb',
    'stackSizeMb',
] as const;
const defaultStackSizeMb = 4;

function makeResourceLimits(values: number[]): Record<string, number> {
    const limits: Record<string, number> = {};
    for (let index = 0; index < resourceLimitNames.length; index++) {
        limits[resourceLimitNames[index]] = values[index];
    }
    return limits;
}

// Matches Node's parseResourceLimits: non-numeric entries are ignored rather than rejected.
function parseResourceLimits(options: unknown): number[] {
    const values = [-1, -1, -1, defaultStackSizeMb];
    if (typeof options !== 'object' || options === null) return values;
    for (let index = 0; index < resourceLimitNames.length; index++) {
        const value = (options as any)[resourceLimitNames[index]];
        if (typeof value === 'number' && value !== 0) values[index] = value;
    }
    if (values[1] !== -1) values[1] = MathMax(values[1], 2);
    return values;
}

// Tuki records the limits a worker was created with but does not enforce them.
export const resourceLimits =
    info.resourceLimits === undefined ? {} : makeResourceLimits(info.resourceLimits);

type NodeProcess = typeof import('node:process');
type NodeStream = typeof import('node:stream');

function nodeProcess(): NodeProcess {
    return commonjsBuiltin('node:process').default as NodeProcess;
}

// A copy of the environment as alternating names and values, like Node's default
// of snapshotting `process.env` when the worker starts.
function environmentEntries(env: unknown): string[] {
    if (env === SHARE_ENV) throw unsupported('SHARE_ENV');
    if (env !== undefined && env !== null) {
        if (typeof env !== 'object') {
            throw invalidArgType(
                'options.env',
                'of type object or one of undefined, null, or worker_threads.SHARE_ENV',
                env,
            );
        }
        validateObject(env, 'options.env');
    }
    const source: any = env ?? nodeProcess().env;
    const entries: string[] = [];
    const names = ObjectKeys(source);
    for (let index = 0; index < names.length; index++) {
        ArrayPrototypePush(entries, names[index], String(source[names[index]]));
    }
    return entries;
}

function validateExecArgv(execArgv: unknown): string[] | undefined {
    if (execArgv === undefined || execArgv === null) return undefined;
    if (!ArrayIsArray(execArgv)) {
        throw invalidArgType('options.execArgv', 'an instance of Array', execArgv);
    }
    return ArrayPrototypeMap(execArgv, (argument: unknown) => String(argument));
}

function createStdioStream(): any {
    const { Readable } = commonjsBuiltin('node:stream') as NodeStream;
    return new Readable({ read() {} });
}

// Without `stdout: true` or `stderr: true`, Node forwards worker output to the parent's
// own stream. Writing chunk by chunk avoids adding pipe listeners to process.stdout
// for every worker.
function forwardStdio(stream: any, destination: 'stdout' | 'stderr'): void {
    stream.on('data', (chunk: Uint8Array) => {
        nodeProcess()[destination].write(chunk);
    });
}
// The global MessagePort, MessageChannel and BroadcastChannel, as in Node.
export { MessagePort, MessageChannel, BroadcastChannel };
export const parentPort = info.parent === undefined ? null : createMessagePort(info.parent);
export class Worker extends Emitter {
    #id: number;
    #threadId: number;
    #exited = false;
    #exitCode = 0;
    #context: Context;
    #resourceLimits: number[];
    // Pending getHeapStatistics() calls, answered in order.
    #heapRequests: { resolve: Function; reject: Function }[] = [];
    readonly threadName: string;
    readonly stdin = null;
    readonly stdout: any;
    readonly stderr: any;
    constructor(filename: unknown, options: any = {}) {
        super();
        this.#context = capture();
        const entry =
            typeof filename === 'string'
                ? filename
                : filename instanceof URL && filename.protocol === 'file:'
                  ? filename.href
                  : null;
        if (entry === null) throw new TypeError('Worker filename must be a string or file URL');
        const transfer = transferables(options.transferList);
        if (options.stdin) throw unsupported('worker stdin');
        const env = environmentEntries(options.env);
        const execArgv = validateExecArgv(options.execArgv);
        this.#resourceLimits = parseResourceLimits(options.resourceLimits);
        this.threadName = String(options.name ?? '');
        this.stdout = createStdioStream();
        this.stderr = createStdioStream();
        if (!options.stdout) forwardStdio(this.stdout, 'stdout');
        if (!options.stderr) forwardStdio(this.stderr, 'stderr');
        const spawned = workerSpawn(
            entry,
            !!options.eval,
            this.threadName,
            options.workerData,
            options.argv ?? [],
            env,
            execArgv,
            this.#resourceLimits,
            transfer.ids,
            primordials.JSONStringify(options.unstable_permissions),
        );
        const id = spawned[0];
        const thread = spawned[1];
        completeTransfer(transfer);
        this.#id = id;
        this.#threadId = thread;
        PromisePrototypeThen(this.#pump(), undefined, (error: unknown) => {
            if (!this.#exited)
                queueNextTick(() => {
                    throw error;
                });
        });
    }
    get threadId(): number {
        return this.#exited ? -1 : this.#threadId;
    }
    get resourceLimits(): Record<string, number> {
        return this.#exited ? {} : makeResourceLimits(this.#resourceLimits);
    }
    async #pump(): Promise<void> {
        while (!this.#exited && (await workerWait(this.#id))) {
            const packet = workerTake(this.#id);
            if (!packet) continue;
            inContext(this.#context, this.#dispatchPacket, this, [packet]);
        }
    }
    #dispatchPacket(packet: { kind: string; value?: any }): void {
        switch (packet.kind) {
            case 'online':
                this.emit('online');
                break;
            case 'message':
                this.emit('message', packet.value);
                break;
            case 'heapStatistics': {
                const request = ArrayPrototypeShift(this.#heapRequests);
                request?.resolve(heapStatistics(packet.value[0], packet.value[1], packet.value[2]));
                break;
            }
            case 'stdout':
                this.stdout.push(packet.value);
                break;
            case 'stderr':
                this.stderr.push(packet.value);
                break;
            case 'error':
                this.emit('error', new Error(packet.value));
                break;
            case 'exit':
                this.#exitCode = packet.value;
                this.#exited = true;
                workerClose(this.#id);
                this.stdout.push(null);
                this.stderr.push(null);
                this.#rejectHeapRequests();
                this.emit('exit', packet.value);
                this.#context = undefined;
                return;
        }
    }
    postMessage(value: unknown, transferList?: unknown): void {
        if (this.#exited) return;
        const transfer = transferables(transferList);
        workerSend(this.#id, value, transfer.ids, transfer.ports);
        completeTransfer(transfer);
    }
    ref(): this {
        if (!this.#exited) {
            workerRef(this.#id, true);
        }
        return this;
    }
    unref(): this {
        if (!this.#exited) workerRef(this.#id, false);
        return this;
    }
    terminate(): Promise<number> {
        if (this.#exited) return PromiseResolve(this.#exitCode);
        this.ref();
        const result = new Promise<number>((resolve) => this.once('exit', resolve));
        workerTerminate(this.#id);
        return result;
    }
    async getHeapSnapshot(_options?: unknown): Promise<never> {
        throw unsupported('Worker heap snapshots');
    }
    getHeapStatistics(): Promise<ReturnType<typeof heapStatistics>> {
        if (this.#exited || !workerHeapStatistics(this.#id)) {
            return PromiseReject(workerNotRunning());
        }

        const { promise, resolve, reject } =
            PromiseWithResolvers<ReturnType<typeof heapStatistics>>();
        ArrayPrototypePush(this.#heapRequests, { resolve, reject });

        return promise;
    }
    #rejectHeapRequests(): void {
        const requests = this.#heapRequests;
        this.#heapRequests = [];

        for (let index = 0; index < requests.length; index++) {
            requests[index].reject(workerNotRunning());
        }
    }
    async cpuUsage(_previous?: unknown): Promise<never> {
        throw unsupported('Worker CPU usage');
    }
    async startCpuProfile(): Promise<never> {
        throw unsupported('Worker CPU profiling');
    }
    async startHeapProfile(_options?: unknown): Promise<never> {
        throw unsupported('Worker heap profiling');
    }
    readonly performance = { eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }) };
}

export function markAsUncloneable(object: unknown): void {
    // Like Node, primitives are ignored.
    if ((typeof object !== 'object' && typeof object !== 'function') || object === null) return;

    workerMarkUncloneable(object);
}
export function markAsUntransferable(_object: unknown): void {
    throw unsupported('markAsUntransferable');
}
export function isMarkedAsUntransferable(_object: unknown): boolean {
    return false;
}
export function moveMessagePortToContext(_port: MessagePort, _context: unknown): MessagePort {
    throw unsupported('moveMessagePortToContext');
}
export function receiveMessageOnPort(
    port: MessagePort | BroadcastChannel,
): { message: unknown } | undefined {
    return receiveMessage(port);
}
export async function postMessageToThread(
    _id: number,
    _value: unknown,
    _transferList?: unknown,
    _timeout?: number,
): Promise<never> {
    throw unsupported('Cross-thread messaging');
}
export function setEnvironmentData(_key: unknown, _value?: unknown): void {}
export function getEnvironmentData(_key: unknown): undefined {
    return undefined;
}
import { locks } from 'tuki:workers/locks';
export { locks };
export default {
    isMainThread,
    isInternalThread,
    threadId,
    threadName,
    parentPort,
    workerData,
    resourceLimits,
    SHARE_ENV,
    MessagePort,
    MessageChannel,
    BroadcastChannel,
    Worker,
    markAsUncloneable,
    markAsUntransferable,
    isMarkedAsUntransferable,
    moveMessagePortToContext,
    receiveMessageOnPort,
    postMessageToThread,
    setEnvironmentData,
    getEnvironmentData,
    locks,
};
