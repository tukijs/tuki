declare module 'tuki:workers/ops' {
    export function locksEnqueue(
        name: string,
        shared: boolean,
        ifAvailable: boolean,
        steal: boolean,
    ): number;
    export function locksWait(id: number, held: boolean): Promise<number>;
    export function locksCancel(id: number): boolean;
    export function locksRelease(id: number): void;
    export function locksStatus(id: number): number;
    export function locksQuery(): {
        held: { name: string; mode: 'exclusive' | 'shared'; clientId: string }[];
        pending: { name: string; mode: 'exclusive' | 'shared'; clientId: string }[];
    };
    /** Ask a Node worker for a `heapStatistics` packet; false once it is gone. */
    export function workerHeapStatistics(id: number): boolean;
    export function workerInfo(): {
        id: number;
        name: string;
        parent?: number;
        data: any;
        /** Node's requested `resourceLimits`, in `kResourceLimitNames` order. */
        resourceLimits?: number[];
    };
    export function workerChannel(): [number, number];
    export function workerBroadcast(name: string): number;
    export function workerSend(
        id: number,
        value: unknown,
        transfer: number[],
        ports: object[],
    ): void;
    /** Register the map from each MessagePort to its id, and the function that creates one. */
    export function workerRegisterPorts(
        ids: WeakMap<object, number>,
        create: (id: number) => object,
        detach: (port: object) => void,
    ): void;
    export function workerWait(id: number): Promise<boolean>;
    export function workerTake(id: number): { kind: string; value?: any } | undefined;
    export function workerRef(id: number, referenced: boolean): void;
    export function workerClose(id: number): void;
    export function workerTerminate(id: number): void;
    export function workerScopePort(): number | undefined;
    export function workerScopeClose(): never;
    export function workerSpawnWeb(
        entry: string,
        name: string,
        classic: boolean,
        permissions: string | undefined,
    ): [number, number];
}
