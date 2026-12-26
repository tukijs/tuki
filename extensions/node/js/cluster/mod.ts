import { primordials } from 'tuki:core/primordials';
import { EventEmitter } from 'node:events';
import { fork as forkProcess } from 'node:child_process';
import process from 'tuki:node/process-core';
import { codedError, invalidArgType } from 'tuki:node/errors';
import { Worker, getWorker, isControl } from 'tuki:node-stream/cluster-worker';
import { handleServerMessage, releaseWorkerServers } from 'tuki:node-stream/cluster-shared';

const {
    Error,
    ObjectValues,
    ObjectCreate,
    ObjectDefineProperty,
    ArrayPrototypeSlice,
    ArrayPrototypePush,
    String,
} = primordials;
const Emitter = EventEmitter as any;
const cluster: any = new Emitter();

export { Worker };
export const worker = getWorker();
export const isWorker = worker !== undefined;
export const isPrimary = !isWorker;
export const isMaster = isPrimary;
export const SCHED_NONE = 1;
export const SCHED_RR = 2;
export let schedulingPolicy =
    primordials.ObjectGetOwnPropertyDescriptor(process.env, 'NODE_CLUSTER_SCHED_POLICY')?.value ===
    'none'
        ? SCHED_NONE
        : primordials.ObjectGetOwnPropertyDescriptor(process.env, 'NODE_CLUSTER_SCHED_POLICY')
                ?.value === 'rr'
          ? SCHED_RR
          : process.platform === 'win32'
            ? SCHED_NONE
            : SCHED_RR;

export type ClusterSettings = {
    exec?: string;
    args?: string[];
    execArgv?: string[];
    cwd?: string;
    silent?: boolean;
    stdio?: any;
    uid?: number;
    gid?: number;
    windowsHide?: boolean;
    serialization?: 'json' | 'advanced';
    inspectPort?: number | (() => number);
};

export let settings: ClusterSettings = {};
export const workers: Record<number, Worker> | undefined = isPrimary
    ? ObjectCreate(null)
    : undefined;
let nextId = 0;
let initialized = false;

function requirePrimary(): void {
    if (!isPrimary)
        throw codedError(
            Error,
            'ERR_NOT_IMPLEMENTED',
            'Cluster primary API is unavailable in a worker',
        );
}

export function setupPrimary(options?: ClusterSettings): void {
    requirePrimary();
    if (!initialized && schedulingPolicy !== SCHED_NONE && schedulingPolicy !== SCHED_RR) {
        throw codedError(
            Error,
            'ERR_ASSERTION',
            'Bad cluster.schedulingPolicy: ' + schedulingPolicy,
        );
    }
    settings = {
        args: ArrayPrototypeSlice(process.argv, 2),
        exec: process.argv[1],
        execArgv: process.execArgv,
        silent: false,
        ...settings,
        ...options,
    };
    initialized = true;
    const snapshot = settings;
    process.nextTick(() => cluster.emit('setup', snapshot));
}

export const setupMaster = setupPrimary;

export function fork(env?: Record<string, unknown>): Worker {
    requirePrimary();
    setupPrimary();
    if (settings.exec === undefined) {
        throw invalidArgType('modulePath', 'of type string', settings.exec);
    }
    const id = ++nextId;
    const child = forkProcess(settings.exec, settings.args ?? [], {
        env: { ...process.env, ...env, NODE_UNIQUE_ID: String(id) },
        cwd: settings.cwd,
        execArgv: settings.execArgv,
        silent: settings.silent,
        stdio: settings.stdio,
        serialization: settings.serialization,
        uid: settings.uid,
        gid: settings.gid,
        windowsHide: settings.windowsHide,
    });
    const instance = new Worker({ id, process: child });
    workers![id] = instance;
    let disconnected = false;
    let exited = false;
    let online = false;

    function removeIfFinished(): void {
        if (disconnected && exited) delete workers![id];
    }

    instance.on('message', (message, handle) => cluster.emit('message', instance, message, handle));
    child.on('internalMessage', (message) => {
        if (!isControl(message)) return;
        if (message.act === 'online' && !online && !exited && !disconnected) {
            online = true;
            instance.state = 'online';
            instance.emit('online');
            cluster.emit('online', instance);
        } else if (message.act === 'exitedAfterDisconnect') {
            instance.exitedAfterDisconnect = true;
        } else if (message.act === 'listening') {
            instance.state = 'listening';
            instance.emit('listening', message.data);
            cluster.emit('listening', instance, message.data);
        } else {
            handleServerMessage(instance, message);
        }
    });
    child.once('disconnect', () => {
        disconnected = true;
        releaseWorkerServers(instance);
        instance.exitedAfterDisconnect = !!instance.exitedAfterDisconnect;
        if (!exited) instance.state = 'disconnected';
        removeIfFinished();
        instance.emit('disconnect');
        cluster.emit('disconnect', instance);
    });
    child.once('exit', (code, signal) => {
        exited = true;
        releaseWorkerServers(instance);
        instance.state = 'dead';
        instance.exitedAfterDisconnect = !!instance.exitedAfterDisconnect;
        removeIfFinished();
        instance.emit('exit', code, signal);
        cluster.emit('exit', instance, code, signal);
    });
    // Failed spawns have a close event but no exit or disconnect.
    child.once('close', () => {
        delete workers![id];
        if (!exited) instance.state = 'dead';
    });
    process.nextTick(() => cluster.emit('fork', instance));
    return instance;
}

export function disconnect(callback?: () => void): void {
    requirePrimary();
    const all = ObjectValues(workers!);
    const pending: Worker[] = [];
    for (let i = 0; i < all.length; i++) {
        if (all[i].isConnected()) ArrayPrototypePush(pending, all[i]);
    }
    let remaining = pending.length + 1;
    const done = () => {
        if (--remaining === 0 && typeof callback === 'function') process.nextTick(callback);
    };
    for (let i = 0; i < pending.length; i++) {
        const instance = pending[i];
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            instance.removeListener('disconnect', finish);
            instance.process.removeListener('close', finish);
            done();
        };
        instance.once('disconnect', finish);
        instance.process.once('close', finish);
        instance.disconnect();
    }
    done();
}

cluster.Worker = Worker;
cluster.isWorker = isWorker;
cluster.isPrimary = isPrimary;
cluster.isMaster = isMaster;
if (isWorker) {
    cluster.worker = worker;
} else {
    cluster.workers = workers;
    cluster.setupPrimary = setupPrimary;
    cluster.setupMaster = setupMaster;
    cluster.fork = fork;
    cluster.disconnect = disconnect;
    cluster.SCHED_NONE = SCHED_NONE;
    cluster.SCHED_RR = SCHED_RR;
    ObjectDefineProperty(cluster, 'settings', {
        enumerable: true,
        get: () => settings,
        set: (value: ClusterSettings) => {
            settings = value;
        },
    });
    ObjectDefineProperty(cluster, 'schedulingPolicy', {
        enumerable: true,
        get: () => schedulingPolicy,
        set: (value: number) => {
            schedulingPolicy = value;
        },
    });
}

export default cluster;
