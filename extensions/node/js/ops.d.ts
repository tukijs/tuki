declare module 'tuki:node/ops' {
    export function bufferFindBytes(
        haystack: Uint8Array,
        needle: Uint8Array,
        start: number,
        end: number,
        forward: boolean,
    ): number | undefined;
    export function processPrintDiagnostic(message: string): boolean;
    export function consoleWindowsColorDepth(): number;
    /** Whether `node:util` colors inspected values by default. */
    export function workerMarkUncloneable(object: object): void;
    export function workerMarkUntransferable(object: object): void;
    export function workerSpawn(
        entry: string,
        eval: boolean,
        name: string,
        data: unknown,
        argv: string[],
        env: string[],
        execArgv: string[] | undefined,
        resourceLimits: number[] | undefined,
        transfer: number[],
        permissions: string | undefined,
    ): [number, number];
    export function consoleIsTerminal(): boolean;
    export function utilSystemErrors(): any[];

    export interface ProcessConfig {
        argv: string[];
        argv0: string;
        execArgv: string[];
        execPath: string;
        env: [string, string][];
        pid: number;
        ppid: number;
        platform: string;
        arch: string;
        tukiVersion: string;
        tukiCommitHash: string | undefined;
        libjsVersion: string;
        dependencyVersions: Record<string, string>;
        features: Record<string, boolean | string>;
        signalEvents: boolean;
        hostUmask: boolean;
        hostChdir: boolean;
    }

    export function processConfig(): ProcessConfig;
    export function processPermissionsEnabled(): boolean;
    export function processPermissionHas(scope: string, resource?: string): boolean;
    export function processPermissionDrop(scope: string, resource?: string): void;
    export function processCheckEnv(name: string): void;
    export function processEnvAllowed(name: string): boolean;
    export function parseEnvEntries(content: string): string[];
    export function readEnvFile(path: string): string;
    export function navigatorIdentity(): [string, string, string];
    export function processCwd(): string;
    export function processChdir(directory: string): void;
    export function processCredentials(kind: string): number[];
    export function processGroups(): number[];
    export function processDlopen(module: object, filename: string): void;
    export function seaAsset(key: string): ArrayBuffer | undefined;
    export function seaAssetKeys(): string[];
    export function seaIsSea(): boolean;
    export function processUmask(mask: number | undefined): number;
    export function processTitle(): string | undefined;
    export function processSetTitle(title: string): string | undefined;
    export function processHrtime(): [number, number];
    export function processUptime(): number;
    export function processActiveResourcesInfo(): string[];
    export function processKill(pid: number, signal: number): boolean;
    export function processPrintWarning(message: string): void;
    export function processRegisterLifecycle(
        handler: (event: string, value?: unknown, extra?: unknown) => boolean,
    ): void;
    export function processSignalStart(number: number): boolean;
    export function processSignalWait(number: number): Promise<boolean>;
    export function processSignalStop(number: number): void;
    export function processMemoryUsage(): [number, number, number, number, number];
    export function processResourceUsage(): number[];
    export function processRss(): number;
    export function processExit(code: number): never;
    export function processSetExitCode(code: number | undefined): void;
    export function queueNextTick(callback: Function, args?: unknown[]): void;
    export function osAvailableParallelism(): number;
    export function osEndianness(): 'BE' | 'LE';
    export function osInformation(): [string, string, string, string];
    export function osCpus(): (string | number)[];
    export function osFreeMemory(): number;
    export function osTotalMemory(): number;
    export function osLoadavg(): [number, number, number];
    export function osUptime(): number;
    export function osHostname(): string;
    export function osUserInfo(): {
        uid: number;
        gid: number;
        username: string;
        homedir: string;
        shell?: string;
    };
    export function osNetworkInterfaces(): (string | boolean | number)[];
    export function osGetPriority(pid: number): number;
    export function osSetPriority(pid: number, priority: number): void;
    export function pathMatchGlob(path: string, pattern: string, windows: boolean): boolean;
    export interface GlobHandle {
        readonly __globHandle: unique symbol;
    }
    export function globCompile(
        pattern: string,
        windows: boolean,
        nocase: boolean,
        nocaseMagicOnly: boolean,
    ): GlobHandle;
    export function globSets(handle: GlobHandle): (string | null | true)[][];
    export function globParts(handle: GlobHandle): string[][];
    export function globTest(handle: GlobHandle, set: number, index: number, name: string): boolean;
    export function globMatch(handle: GlobHandle, path: string): boolean;
    export function osConstants(): {
        signals: Record<string, number>;
        errno: Record<string, number>;
        dlopen: Record<string, number>;
        priority: Record<string, number>;
        UV_UDP_REUSEADDR: number;
    };
}
