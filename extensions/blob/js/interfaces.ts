// Blob and File from the File API: https://w3c.github.io/FileAPI/
//
// Blob contents are immutable native data behind an opaque handle. Constructors and slice()
// pass the handle around without copying the bytes. Argument conversion loads the Web IDL
// conversions on first use, before reading any argument.
import { lazyModule } from 'tuki:core/lazy';
import { primordials } from 'tuki:core/primordials';
import {
    blobBinaryString,
    blobBytes,
    blobCreate,
    blobDataUrl,
    blobMarkSerializable,
    blobRegisterSerializable,
    blobSize,
    blobSlice,
    blobStream,
    blobText,
} from 'tuki:blob/ops';
import type { BlobHandle } from 'tuki:blob/ops';
import { TextDecoder, decodeWith } from 'tuki:encoding/mod';
import { EventTarget, ProgressEvent } from 'tuki:events/interfaces';
import { cancelTimeout, scheduleTimeout } from 'tuki:events/ops';
import { parseMimeType } from 'tuki:webidl/mime';
import {
    createNativeReadableStream,
    createTransformStream,
    enqueue,
    pipeThroughTransform,
} from 'tuki:streams/private';
import type { ReadableStream } from 'tuki:streams/private';
import { defineInterface, requiredArguments } from 'tuki:webidl/interfaces';

type Conversions = typeof import('tuki:webidl/conversions');

const {
    DateNow,
    DOMException,
    MapPrototypeGet,
    MathMax,
    MathMin,
    ObjectDefineProperty,
    ObjectGetOwnPropertyDescriptor,
    PromiseReject,
    PromiseResolve,
    ReflectApply,
    StringPrototypeCharCodeAt,
    StringPrototypeToLowerCase,
    TypeError,
    TypedArrayBuffer,
    Uint8Array,
} = primordials;

const TextDecoderEncodingGetter = ObjectGetOwnPropertyDescriptor(
    TextDecoder.prototype,
    'encoding',
)?.get;

type EventAlgorithms = Pick<
    typeof import('tuki:events/algorithms'),
    'getEventHandler' | 'setEventHandler' | 'fireTrustedEvent'
>;

const loadEventAlgorithms =
    lazyModule<typeof import('tuki:events/algorithms')>('tuki:events/algorithms');
let eventAlgorithmsCache: EventAlgorithms | undefined;

function eventAlgorithms(): EventAlgorithms {
    if (eventAlgorithmsCache === undefined) {
        const loaded = loadEventAlgorithms();
        eventAlgorithmsCache = {
            getEventHandler: loaded.getEventHandler,
            setEventHandler: loaded.setEventHandler,
            fireTrustedEvent: loaded.fireTrustedEvent,
        };
    }

    return eventAlgorithmsCache;
}

// The size is kept in the record so that the size getter does not cross into Rust.
interface BlobRecord {
    handle: BlobHandle;
    size: number;
    type: string;
}

interface FileRecord {
    name: string;
    lastModified: number;
}

interface BlobPropertyBag {
    endings: 'transparent' | 'native';
    type: string;
}

interface FilePropertyBag extends BlobPropertyBag {
    lastModified?: number;
}

interface BlobConversions {
    convert: Conversions;
    toBlobParts: (value: unknown, context: string) => unknown[];
    toBlobPropertyBag: (value: unknown, context: string) => BlobPropertyBag;
    toFilePropertyBag: (value: unknown, context: string) => FilePropertyBag;
}

const loadConversions = lazyModule<Conversions>('tuki:webidl/conversions');
let blobConversions: BlobConversions | undefined;

function conversions(): BlobConversions {
    blobConversions ??= createConversions(loadConversions());

    return blobConversions;
}

function createConversions(convert: Conversions): BlobConversions {
    // https://w3c.github.io/FileAPI/#typedefdef-blobpart
    // (BufferSource or Blob or USVString). Buffer sources are kept and copied later, after
    // the options are converted, as processing the blob parts requires.
    const toBlobPart = (value: unknown, context: string): unknown => {
        const record = blobRecordOf(value);

        if (record !== undefined) {
            return record.handle;
        }

        if (convert.isBufferSource(value)) {
            return convert.toBufferSource(value, context);
        }

        return convert.toUSVString(value, context);
    };
    const toBlobPropertyBag = convert.createDictionaryConverter<BlobPropertyBag>(
        'BlobPropertyBag',
        [
            {
                key: 'endings',
                converter: (value, context) =>
                    convert.toEnum(value, ['transparent', 'native'], 'EndingType', context),
                defaultValue: 'transparent',
            },
            { key: 'type', converter: convert.toDOMString, defaultValue: '' },
        ],
    );
    const toFilePropertyBag = convert.createDictionaryConverter<FilePropertyBag>(
        'FilePropertyBag',
        [{ key: 'lastModified', converter: convert.toLongLong }],
        toBlobPropertyBag,
    );

    return {
        convert,
        toBlobParts: (value, context) => convert.toSequence(value, toBlobPart, context),
        toBlobPropertyBag,
        toFilePropertyBag,
    };
}

// Copies of serializable objects use the same immutable contents. Records never leave the
// runtime, so no bytes are copied. The identifier is registered on first use.
let serializableIdentifier: number | undefined;

function markSerializable(object: object): void {
    serializableIdentifier ??= blobRegisterSerializable(deserializeBlob);
    blobMarkSerializable(object, serializableIdentifier);
}

function deserializeBlob(original: Blob): Blob {
    const record = blobRecord(original);
    const file = fileRecordOf(original);

    if (file !== undefined) {
        return createFile(record.handle, record.size, record.type, file.name, file.lastModified);
    }

    return createBlob(record.handle, record.size, record.type);
}

// https://w3c.github.io/FileAPI/#dom-blob-type
// A type that contains characters outside U+0020 to U+007E becomes the empty string.
// Otherwise it is lowercased, which for these characters is ASCII lowercase.
export function normalizeType(type: string): string {
    for (let index = 0; index < type.length; index++) {
        const code = StringPrototypeCharCodeAt(type, index);

        if (code < 0x20 || code > 0x7e) {
            return '';
        }
    }

    return StringPrototypeToLowerCase(type);
}

// https://w3c.github.io/FileAPI/#process-blob-parts
function processBlobParts(convert: Conversions, parts: unknown[], endings: string): BlobHandle {
    const nativeParts: unknown[] = [];

    for (let index = 0; index < parts.length; index++) {
        const part = parts[index];

        nativeParts[index] =
            typeof part === 'string' || !convert.isBufferSource(part)
                ? part
                : convert.bufferSourceView(part as ArrayBufferView | ArrayBuffer);
    }

    return blobCreate(nativeParts, endings === 'native');
}

// The record of an object that the algorithms are constructing. Constructors adopt it
// instead of converting arguments. It is set only while createBlob() or createFile() runs
// an intrinsic constructor, so user code can never observe it.
let pendingBlob: BlobRecord | undefined;
let pendingFile: FileRecord | undefined;

export let blobRecord: (value: unknown) => BlobRecord;
export let blobRecordOf: (value: unknown) => BlobRecord | undefined;
export let fileRecord: (value: unknown) => FileRecord;
export let fileRecordOf: (value: unknown) => FileRecord | undefined;

function receiverError(interfaceName: string): TypeError {
    return new TypeError(`Illegal invocation: the receiver is not a ${interfaceName}`);
}

export class Blob {
    #state: BlobRecord;

    constructor(blobParts: unknown = undefined, options: unknown = undefined) {
        if (pendingBlob !== undefined) {
            this.#state = pendingBlob;
            pendingBlob = undefined;
            markSerializable(this);

            return;
        }

        const { convert, toBlobParts, toBlobPropertyBag } = conversions();
        const context = "Failed to construct 'Blob'";
        const parts =
            blobParts === undefined ? [] : toBlobParts(blobParts, `${context}: blobParts`);
        const bag = toBlobPropertyBag(options, `${context}: options`);
        const handle = processBlobParts(convert, parts, bag.endings);

        this.#state = {
            handle,
            size: blobSize(handle),
            type: normalizeType(bag.type),
        };
        markSerializable(this);
    }

    static {
        blobRecordOf = (value) =>
            typeof value === 'object' && value !== null && #state in value
                ? (value as Blob).#state
                : undefined;
        blobRecord = (value) => {
            const record = blobRecordOf(value);

            if (record === undefined) {
                throw receiverError('Blob');
            }

            return record;
        };
    }

    get size(): number {
        return blobRecord(this).size;
    }

    get type(): string {
        return blobRecord(this).type;
    }

    // https://w3c.github.io/FileAPI/#dfn-slice
    slice(start: unknown = undefined, end: unknown = undefined, contentType: unknown = undefined) {
        const record = blobRecord(this);
        const { convert } = conversions();
        const context = "Failed to execute 'slice' on 'Blob'";
        const size = record.size;
        let relativeStart = 0;
        let relativeEnd = size;
        let relativeContentType = '';

        if (start !== undefined) {
            const value = convert.toLongLong(start, `${context}: start`, convert.CLAMP);

            relativeStart = value < 0 ? MathMax(size + value, 0) : MathMin(value, size);
        }

        if (end !== undefined) {
            const value = convert.toLongLong(end, `${context}: end`, convert.CLAMP);

            relativeEnd = value < 0 ? MathMax(size + value, 0) : MathMin(value, size);
        }

        if (contentType !== undefined) {
            relativeContentType = normalizeType(
                convert.toDOMString(contentType, `${context}: contentType`),
            );
        }

        const span = MathMax(relativeEnd - relativeStart, 0);
        const handle = blobSlice(record.handle, relativeStart, relativeStart + span);

        return createBlob(handle, span, relativeContentType);
    }

    stream(): ReadableStream {
        return createNativeReadableStream(blobStream(blobRecord(this).handle));
    }

    // https://w3c.github.io/FileAPI/#dom-blob-textstream
    // Always UTF-8, whatever charset the type names.
    textStream(): ReadableStream {
        const stream = createNativeReadableStream(blobStream(blobRecord(this).handle));
        const decoder = new TextDecoder();
        const decoded = createTransformStream(
            (chunk, controller) => {
                const text = decodeWith(decoder, chunk as Uint8Array, true);

                if (text.length > 0) {
                    enqueue(controller, text);
                }
            },
            (controller) => {
                const text = decodeWith(decoder, new Uint8Array(0), false);

                if (text.length > 0) {
                    enqueue(controller, text);
                }
            },
        );

        return pipeThroughTransform(stream, decoded);
    }

    text(): Promise<string> {
        try {
            return PromiseResolve(blobText(blobRecord(this).handle));
        } catch (error) {
            return PromiseReject(error);
        }
    }

    arrayBuffer(): Promise<ArrayBuffer> {
        try {
            return PromiseResolve(TypedArrayBuffer(blobBytes(blobRecord(this).handle)));
        } catch (error) {
            return PromiseReject(error);
        }
    }

    bytes(): Promise<Uint8Array> {
        try {
            return PromiseResolve(blobBytes(blobRecord(this).handle));
        } catch (error) {
            return PromiseReject(error);
        }
    }
}

export class File extends Blob {
    #file: FileRecord;

    constructor(fileBits: unknown, fileName: unknown, options: unknown = undefined) {
        if (pendingFile !== undefined) {
            const file = pendingFile;

            pendingFile = undefined;
            super();
            this.#file = file;

            return;
        }

        requiredArguments(arguments.length, 2, "Failed to construct 'File'");

        const { convert, toBlobParts, toFilePropertyBag } = conversions();
        const context = "Failed to construct 'File'";
        const parts = toBlobParts(fileBits, `${context}: fileBits`);
        const name = convert.toUSVString(fileName, `${context}: fileName`);
        const bag = toFilePropertyBag(options, `${context}: options`);
        const handle = processBlobParts(convert, parts, bag.endings);

        pendingBlob = {
            handle,
            size: blobSize(handle),
            type: normalizeType(bag.type),
        };
        super();
        this.#file = {
            name,
            lastModified: bag.lastModified ?? DateNow(),
        };
    }

    static {
        fileRecordOf = (value) =>
            typeof value === 'object' && value !== null && #file in value
                ? (value as File).#file
                : undefined;
        fileRecord = (value) => {
            const record = fileRecordOf(value);

            if (record === undefined) {
                throw receiverError('File');
            }

            return record;
        };
    }

    get name(): string {
        return fileRecord(this).name;
    }

    get lastModified(): number {
        return fileRecord(this).lastModified;
    }
}

const FILE_READER_EMPTY = 0;
const FILE_READER_LOADING = 1;
const FILE_READER_DONE = 2;

type FileReaderKind = 'arrayBuffer' | 'binaryString' | 'dataURL' | 'text';

interface FileReadOperation {
    readonly handle: BlobHandle;
    readonly size: number;
    readonly type: string;
    readonly kind: FileReaderKind;
    readonly encoding?: string;
    taskId: number | undefined;
}

interface FileReaderState {
    readyState: number;
    result: ArrayBuffer | string | null;
    error: DOMException | null;
    operation: FileReadOperation | undefined;
}

let fileReaderState: (value: unknown) => FileReaderState;

function readText(operation: FileReadOperation): string {
    let decoder: TextDecoder | undefined;

    if (operation.encoding !== undefined) {
        try {
            decoder = new TextDecoder(operation.encoding);
        } catch {
            // The File API falls back to the Blob type's charset for an unknown label.
        }
    }

    if (decoder === undefined) {
        const mimeType = parseMimeType(operation.type);
        const charset =
            mimeType === null ? undefined : MapPrototypeGet(mimeType.parameters, 'charset');

        if (charset !== undefined) {
            try {
                decoder = new TextDecoder(charset);
            } catch {
                // An unknown MIME charset falls back to UTF-8.
            }
        }
    }

    if (
        decoder === undefined ||
        (TextDecoderEncodingGetter !== undefined &&
            ReflectApply(TextDecoderEncodingGetter, decoder, []) === 'utf-8')
    ) {
        // The native path decodes UTF-8 and removes its leading BOM without copying bytes
        // into a JavaScript typed array.
        return blobText(operation.handle);
    }

    return decodeWith(decoder, blobBytes(operation.handle), false);
}

function fileReaderCurrent(reader: FileReader, operation: FileReadOperation): boolean {
    return fileReaderState(reader).operation === operation;
}

function scheduleFileReadTask(
    reader: FileReader,
    operation: FileReadOperation,
    callback: () => void,
): void {
    operation.taskId = scheduleTimeout(() => {
        operation.taskId = undefined;
        if (fileReaderCurrent(reader, operation)) callback();
    }, 0);
}

function fireFileReaderProgress(
    reader: FileReader,
    type: string,
    loaded: number,
    total: number,
): void {
    const event = new ProgressEvent(type, {
        lengthComputable: true,
        loaded,
        total,
    });

    eventAlgorithms().fireTrustedEvent(reader, event);
}

function beginFileRead(reader: FileReader, operation: FileReadOperation): void {
    if (!fileReaderCurrent(reader, operation)) return;
    operation.taskId = undefined;

    fireFileReaderProgress(reader, 'loadstart', 0, operation.size);

    if (!fileReaderCurrent(reader, operation)) return;

    scheduleFileReadTask(reader, operation, () => completeFileRead(reader, operation));
}

function completeFileRead(reader: FileReader, operation: FileReadOperation): void {
    if (!fileReaderCurrent(reader, operation)) return;

    let result: ArrayBuffer | string;

    try {
        switch (operation.kind) {
            case 'arrayBuffer':
                result = TypedArrayBuffer(blobBytes(operation.handle));
                break;
            case 'binaryString':
                result = blobBinaryString(operation.handle);
                break;
            case 'dataURL':
                result = blobDataUrl(operation.handle, operation.type);
                break;
            case 'text':
                result = readText(operation);
                break;
        }
    } catch {
        const state = fileReaderState(reader);
        state.readyState = FILE_READER_DONE;
        state.result = null;
        state.error = new DOMException('The operation could not be performed.', 'NotReadableError');
        fireFileReaderProgress(reader, 'error', 0, operation.size);
        if (fileReaderCurrent(reader, operation) && state.readyState !== FILE_READER_LOADING) {
            fireFileReaderProgress(reader, 'loadend', 0, operation.size);
        }
        if (fileReaderCurrent(reader, operation)) state.operation = undefined;

        return;
    }

    if (!fileReaderCurrent(reader, operation)) return;

    const state = fileReaderState(reader);
    state.readyState = FILE_READER_DONE;
    state.result = result;
    state.error = null;

    fireFileReaderProgress(reader, 'progress', operation.size, operation.size);

    if (!fileReaderCurrent(reader, operation)) return;

    fireFileReaderProgress(reader, 'load', operation.size, operation.size);

    if (!fileReaderCurrent(reader, operation)) return;

    if (state.readyState !== FILE_READER_LOADING) {
        fireFileReaderProgress(reader, 'loadend', operation.size, operation.size);
    }

    if (fileReaderCurrent(reader, operation)) state.operation = undefined;
}

function startFileRead(
    reader: FileReader,
    handle: BlobHandle,
    size: number,
    type: string,
    kind: FileReaderKind,
    encoding?: string,
): void {
    const state = fileReaderState(reader);

    if (state.readyState === FILE_READER_LOADING) {
        throw new DOMException('The object is in an invalid state.', 'InvalidStateError');
    }

    const operation: FileReadOperation = {
        handle,
        size,
        type,
        kind,
        encoding,
        taskId: undefined,
    };
    state.readyState = FILE_READER_LOADING;
    state.result = null;
    state.error = null;
    state.operation = operation;
    scheduleFileReadTask(reader, operation, () => beginFileRead(reader, operation));
}

// https://w3c.github.io/FileAPI/#FileReader-interface
export class FileReader extends EventTarget {
    #state: FileReaderState = {
        readyState: FILE_READER_EMPTY,
        result: null,
        error: null,
        operation: undefined,
    };

    static {
        fileReaderState = (value) => {
            if (typeof value !== 'object' || value === null || !(#state in value)) {
                throw receiverError('FileReader');
            }

            return (value as FileReader).#state;
        };
    }

    get readyState(): number {
        return fileReaderState(this).readyState;
    }

    get result(): ArrayBuffer | string | null {
        return fileReaderState(this).result;
    }

    get error(): DOMException | null {
        return fileReaderState(this).error;
    }

    abort(): void {
        const state = fileReaderState(this);

        if (state.readyState !== FILE_READER_LOADING) {
            state.result = null;
            return;
        }

        const operation = state.operation;
        state.readyState = FILE_READER_DONE;
        state.result = null;
        state.error = null;
        state.operation = undefined;

        if (operation?.taskId !== undefined) {
            cancelTimeout(operation.taskId);
            operation.taskId = undefined;
        }

        const total = operation?.size ?? 0;
        fireFileReaderProgress(this, 'abort', 0, total);
        if (state.readyState !== FILE_READER_LOADING) {
            fireFileReaderProgress(this, 'loadend', 0, total);
        }
    }

    readAsArrayBuffer(blob: unknown): void {
        const context = "Failed to execute 'readAsArrayBuffer' on 'FileReader'";
        requiredArguments(arguments.length, 1, context);
        const record = blobRecordOf(blob);
        if (record === undefined)
            throw new TypeError(`${context}: parameter 1 is not of type 'Blob'.`);
        startFileRead(this, record.handle, record.size, record.type, 'arrayBuffer');
    }

    readAsBinaryString(blob: unknown): void {
        const context = "Failed to execute 'readAsBinaryString' on 'FileReader'";
        requiredArguments(arguments.length, 1, context);
        const record = blobRecordOf(blob);
        if (record === undefined)
            throw new TypeError(`${context}: parameter 1 is not of type 'Blob'.`);
        startFileRead(this, record.handle, record.size, record.type, 'binaryString');
    }

    readAsDataURL(blob: unknown): void {
        const context = "Failed to execute 'readAsDataURL' on 'FileReader'";
        requiredArguments(arguments.length, 1, context);
        const record = blobRecordOf(blob);
        if (record === undefined)
            throw new TypeError(`${context}: parameter 1 is not of type 'Blob'.`);
        startFileRead(this, record.handle, record.size, record.type, 'dataURL');
    }

    readAsText(blob: unknown, encodingLabel: unknown = undefined): void {
        const context = "Failed to execute 'readAsText' on 'FileReader'";
        requiredArguments(arguments.length, 1, context);
        const record = blobRecordOf(blob);
        if (record === undefined)
            throw new TypeError(`${context}: parameter 1 is not of type 'Blob'.`);
        const encoding =
            arguments.length > 1
                ? conversions().convert.toDOMString(encodingLabel, `${context}: parameter 2`)
                : undefined;
        startFileRead(this, record.handle, record.size, record.type, 'text', encoding);
    }

    get onloadstart(): object | null {
        fileReaderState(this);
        return eventAlgorithms().getEventHandler(this, 'loadstart');
    }

    set onloadstart(value: unknown) {
        fileReaderState(this);
        eventAlgorithms().setEventHandler(this, 'loadstart', value);
    }

    get onprogress(): object | null {
        fileReaderState(this);
        return eventAlgorithms().getEventHandler(this, 'progress');
    }

    set onprogress(value: unknown) {
        fileReaderState(this);
        eventAlgorithms().setEventHandler(this, 'progress', value);
    }

    get onabort(): object | null {
        fileReaderState(this);
        return eventAlgorithms().getEventHandler(this, 'abort');
    }

    set onabort(value: unknown) {
        fileReaderState(this);
        eventAlgorithms().setEventHandler(this, 'abort', value);
    }

    get onerror(): object | null {
        fileReaderState(this);
        return eventAlgorithms().getEventHandler(this, 'error');
    }

    set onerror(value: unknown) {
        fileReaderState(this);
        eventAlgorithms().setEventHandler(this, 'error', value);
    }

    get onload(): object | null {
        fileReaderState(this);
        return eventAlgorithms().getEventHandler(this, 'load');
    }

    set onload(value: unknown) {
        fileReaderState(this);
        eventAlgorithms().setEventHandler(this, 'load', value);
    }

    get onloadend(): object | null {
        fileReaderState(this);
        return eventAlgorithms().getEventHandler(this, 'loadend');
    }

    set onloadend(value: unknown) {
        fileReaderState(this);
        eventAlgorithms().setEventHandler(this, 'loadend', value);
    }

    declare readonly EMPTY: number;
    declare readonly LOADING: number;
    declare readonly DONE: number;
}

/** A Blob over existing contents. */
export function createBlob(handle: BlobHandle, size: number, type: string): Blob {
    pendingBlob = { handle, size, type };

    try {
        return new Blob();
    } finally {
        pendingBlob = undefined;
    }
}

/** A File over existing contents. */
export function createFile(
    handle: BlobHandle,
    size: number,
    type: string,
    name: string,
    lastModified: number,
): File {
    pendingBlob = { handle, size, type };
    pendingFile = { name, lastModified };

    try {
        return new File(undefined, undefined);
    } finally {
        pendingBlob = undefined;
        pendingFile = undefined;
    }
}

defineInterface(Blob.prototype, 'Blob', [
    'size',
    'type',
    'slice',
    'stream',
    'text',
    'arrayBuffer',
    'textStream',
    'bytes',
]);
defineInterface(File.prototype, 'File', ['name', 'lastModified']);
defineInterface(FileReader.prototype, 'FileReader', [
    'readyState',
    'result',
    'error',
    'abort',
    'readAsArrayBuffer',
    'readAsBinaryString',
    'readAsDataURL',
    'readAsText',
    'onloadstart',
    'onprogress',
    'onabort',
    'onerror',
    'onload',
    'onloadend',
]);

function defineFileReaderConstants(target: object): void {
    ObjectDefineProperty(target, 'EMPTY', {
        __proto__: null,
        value: FILE_READER_EMPTY,
        writable: false,
        enumerable: true,
        configurable: false,
    } as PropertyDescriptor);
    ObjectDefineProperty(target, 'LOADING', {
        __proto__: null,
        value: FILE_READER_LOADING,
        writable: false,
        enumerable: true,
        configurable: false,
    } as PropertyDescriptor);
    ObjectDefineProperty(target, 'DONE', {
        __proto__: null,
        value: FILE_READER_DONE,
        writable: false,
        enumerable: true,
        configurable: false,
    } as PropertyDescriptor);
}

defineFileReaderConstants(FileReader);
defineFileReaderConstants(FileReader.prototype);
