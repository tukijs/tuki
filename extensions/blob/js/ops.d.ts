declare module 'tuki:blob/ops' {
    /** Opaque native blob contents. */
    export type BlobHandle = { readonly __blobHandle: unique symbol };

    /** Parts are strings, Uint8Array views of buffer sources, or blob handles. */
    export function blobCreate(parts: unknown[], nativeEndings: boolean): BlobHandle;
    export function blobSlice(blob: BlobHandle, start: number, end: number): BlobHandle;
    export function blobSize(blob: BlobHandle): number;
    export function blobBytes(blob: BlobHandle): Uint8Array;
    export function blobText(blob: BlobHandle): string;
    /** A data URL encoded directly from the native Blob parts. */
    export function blobDataUrl(blob: BlobHandle, mimeType: string): string;
    /** A binary string where each Blob byte is one code unit. */
    export function blobBinaryString(blob: BlobHandle): string;
    /** A native source handle for `createNativeReadableStream()`. */
    export function blobStream(blob: BlobHandle): unknown;
    export function blobRegisterSerializable(deserialize: (original: any) => object): number;
    export function blobMarkSerializable(object: object, identifier: number): void;
    export function objectUrlCreate(blob: BlobHandle, mimeType: string): string;
    export function objectUrlRevoke(url: string): void;
    /** Returns the registered Blob handle, size, and MIME type, or an empty array. */
    export function objectUrlResolve(url: string): [] | [BlobHandle, number, string];
}
