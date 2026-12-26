import { primordials } from 'tuki:core/primordials';
import { EventEmitter } from 'node:events';
import process from 'tuki:node/process-core';
import { codedError } from 'tuki:node/errors';

const {
    Error,
    Number,
    ReflectApply,
    Set,
    SetPrototypeAdd,
    SetPrototypeDelete,
    SetPrototypeValues,
    SetIteratorPrototypeNext,
    ArrayPrototypePush,
    Map,
    MapPrototypeGet,
    MapPrototypeSet,
    MapPrototypeDelete,
    MapPrototypeEntries,
    MapIteratorPrototypeNext,
    JSONStringify,
    Promise: PromiseCtor,
} = primordials;
const Emitter = EventEmitter as any;
const command = 'NODE_TUKI_CLUSTER';
const servers = new Set<any>();
let currentWorker: Worker | undefined;
type SharedEndpoint = { host: string; port: number; leader: boolean };
type Request = {
    key: string;
    base: string;
    index: number;
    id: number;
    leader: boolean;
    resolve?: (endpoint: SharedEndpoint) => void;
    reject?: (error: unknown) => void;
};
const requests = new Map<any, Request>();
const pendingRequests = new Map<number, Request>();
const indexes = new Map<string, { next: number; active: number }>();
let nextRequest = 0;

export function sendControl(target: any, act: string, data?: unknown, callback?: Function): void {
    if (target.connected) {
        target.send({ cmd: command, act, data }, undefined, undefined, callback);
    }
}

export function isControl(message: any): boolean {
    return message !== null && typeof message === 'object' && message.cmd === command;
}

export class Worker extends Emitter {
    id: number;
    process: any;
    state: string;
    exitedAfterDisconnect: boolean | undefined;

    constructor(options: { id?: number; process?: any; state?: string } = {}) {
        super();
        this.id = (options?.id ?? 0) | 0;
        this.state = options?.state ?? 'none';
        this.process = options?.process;
        if (this.process !== undefined) {
            this.process.on('message', (message, handle) => this.emit('message', message, handle));
            this.process.on('error', (error) => this.emit('error', error));
        }
    }

    isConnected(): boolean {
        return this.process.connected;
    }

    isDead(): boolean {
        return (
            this.process.exitCode != null ||
            this.process.signalCode != null ||
            this.state === 'dead'
        );
    }

    send(...args: any[]): boolean {
        return ReflectApply(this.process.send, this.process, args);
    }

    disconnect(): this {
        if (!this.isConnected() || this.exitedAfterDisconnect) return this;
        if (this === currentWorker) {
            disconnectWorker();
        } else {
            this.exitedAfterDisconnect = true;
            sendControl(this.process, 'disconnect');
        }
        return this;
    }

    destroy(signal: string | number = 'SIGTERM'): void {
        if (this === currentWorker) {
            if (this.state === 'destroying') return;
            this.state = 'destroying';
            this.exitedAfterDisconnect = true;
            if (!this.isConnected()) process.exit(0);
            process.once('disconnect', () => process.exit(0));
            sendControl(process, 'exitedAfterDisconnect');
            process.disconnect!();
        } else {
            this.process.kill(signal);
        }
    }

    kill(signal?: string | number): void {
        this.destroy(signal);
    }
}

export function getWorker(): Worker | undefined {
    return currentWorker;
}

export function initializeClusterWorker(): void {
    const id = primordials.ObjectGetOwnPropertyDescriptor(process.env, 'NODE_UNIQUE_ID')?.value;
    if (id === undefined || currentWorker !== undefined) return;
    delete process.env.NODE_UNIQUE_ID;
    const worker = new Worker({ id: Number(id), process, state: 'online' });
    currentWorker = worker;

    process.on('internalMessage', (message) => {
        if (!isControl(message)) return;
        if (message.act === 'disconnect') disconnectWorker();
        if (message.act === 'endpoint') {
            const data = message.data;
            const request = MapPrototypeGet(pendingRequests, data.id);
            if (!request) return;
            MapPrototypeDelete(pendingRequests, data.id);
            if (data.error) {
                const error = codedError(Error, data.code ?? 'ERR_CLUSTER_BIND', data.error);
                request.reject?.(error);
            } else {
                request.leader = data.leader;
                request.resolve?.({ host: data.host, port: data.port, leader: data.leader });
            }
            request.resolve = undefined;
            request.reject = undefined;
        }
    });
    process.once('disconnect', () => {
        const iterator = MapPrototypeEntries(pendingRequests);
        for (
            let entry = MapIteratorPrototypeNext(iterator);
            !entry.done;
            entry = MapIteratorPrototypeNext(iterator)
        ) {
            entry.value[1].reject?.(
                codedError(Error, 'ERR_IPC_DISCONNECTED', 'Cluster primary disconnected'),
            );
            MapPrototypeDelete(pendingRequests, entry.value[0]);
        }
        worker.state = 'disconnected';
        worker.emit('disconnect');
        if (!worker.exitedAfterDisconnect) process.exit(0);
    });
    sendControl(process, 'online');
}

function disconnectWorker(): void {
    const worker = currentWorker;
    if (!worker || worker.exitedAfterDisconnect || !worker.isConnected()) return;
    worker.exitedAfterDisconnect = true;
    worker.state = 'disconnecting';
    const closing: any[] = [];
    const iterator = SetPrototypeValues(servers);
    for (
        let entry = SetIteratorPrototypeNext(iterator);
        !entry.done;
        entry = SetIteratorPrototypeNext(iterator)
    ) {
        ArrayPrototypePush(closing, entry.value);
    }
    let pending = closing.length + 1;
    const done = () => {
        if (--pending !== 0 || !worker.isConnected()) return;
        sendControl(process, 'exitedAfterDisconnect');
        process.disconnect!();
    };
    for (let i = 0; i < closing.length; i++) closing[i].close(done);
    done();
}

// Only the primary assigns shared endpoints. The OS distributes accepted TCP
// connections; the authenticated IPC channel carries coordination messages only.
export function registerClusterServer(server: any): void {
    if (!currentWorker) return;
    if (currentWorker.exitedAfterDisconnect) {
        throw codedError(Error, 'ERR_IPC_DISCONNECTED', 'Cluster worker is disconnecting');
    }
    SetPrototypeAdd(servers, server);
}

export function requestSharedEndpoint(
    server: any,
    host: string,
    port: number,
    ipv6Only: boolean,
): Promise<SharedEndpoint> {
    const base = JSONStringify([host, port, ipv6Only]);
    let indexSet = MapPrototypeGet(indexes, base);
    if (!indexSet) {
        indexSet = { next: 0, active: 0 };
        MapPrototypeSet(indexes, base, indexSet);
    }
    const index = port === 0 ? indexSet.next++ : 0;
    indexSet.active++;
    const id = ++nextRequest;
    const key = JSONStringify([base, index]);
    return new PromiseCtor((resolve, reject) => {
        const request: Request = { key, base, index, id, leader: false, resolve, reject };
        MapPrototypeSet(requests, server, request);
        MapPrototypeSet(pendingRequests, id, request);
        sendControl(process, 'queryServer', { key, id, host, port }, (error) => {
            if (error && MapPrototypeDelete(pendingRequests, id)) reject(error);
        });
    });
}

export function clusterServerBound(server: any, address: [string, number, string]): void {
    const request = MapPrototypeGet(requests, server);
    if (request?.leader) {
        sendControl(process, 'bound', {
            key: request.key,
            id: request.id,
            host: address[0],
            port: address[1],
        });
    }
}

export function clusterServerListening(address: [string, number, string]): void {
    if (!currentWorker) return;
    currentWorker.state = 'listening';
    sendControl(process, 'listening', {
        address: address[0],
        port: address[1],
        addressType: address[2] === 'IPv6' ? 6 : 4,
    });
}

export function unregisterClusterServer(server: any, error?: any): void {
    if (!currentWorker) return;
    SetPrototypeDelete(servers, server);
    releaseClusterEndpoint(server, error);
}

export function releaseClusterEndpoint(server: any, error?: any): void {
    if (!currentWorker) return;
    const request = MapPrototypeGet(requests, server);
    if (!request) return;
    MapPrototypeDelete(requests, server);
    MapPrototypeDelete(pendingRequests, request.id);
    const indexSet = MapPrototypeGet(indexes, request.base);
    if (indexSet && --indexSet.active === 0) MapPrototypeDelete(indexes, request.base);
    sendControl(process, 'releaseServer', {
        key: request.key,
        id: request.id,
        error: error?.message,
        code: error?.code,
    });
}
