declare module 'tuki:inspect/ops' {
    export function utilTypeBrand(value: unknown, kind: string): boolean;
    export function utilStringWidth(value: string): number;
    /** `[state, result]` with state 0 pending, 1 fulfilled, 2 rejected; empty for non-promises. */
    export function utilPromiseDetails(value: unknown): [number, unknown?] | [];
    /** `[target, handler]` for a proxy, empty otherwise. */
    export function utilProxyDetails(value: unknown): [unknown, unknown] | [];
    export function utilPreviewEntries(value: unknown): unknown[];
}
