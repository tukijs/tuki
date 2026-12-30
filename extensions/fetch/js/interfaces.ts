// FormData, Request, and Response from the Fetch Standard and the XMLHttpRequest Standard:
// https://fetch.spec.whatwg.org/#request-class
// https://fetch.spec.whatwg.org/#response-class
// https://xhr.spec.whatwg.org/#interface-formdata
//
// Body algorithms live in `tuki:fetch/body`, which loads on first use together with the Web
// IDL conversions, before any argument is read.
import { lazyModule } from 'tuki:core/lazy';
import { fetchMarkUncloneable as importedFetchMarkUncloneable } from 'tuki:fetch/ops';
import { primordials } from 'tuki:core/primordials';
import { createFileFromBlob, isBlob as importedIsBlob, isFile } from 'tuki:blob/private';
import type { Blob, File } from 'tuki:blob/private';
import { isAbortSignal } from 'tuki:events/interfaces';
import {
    Headers,
    appendHeaderUnchecked as importedAppendHeaderUnchecked,
    conversions as importedConversions,
    createHeaders as importedCreateHeaders,
    fillHeaders as importedFillHeaders,
    hasHeader as importedHasHeader,
    headersRecord as importedHeadersRecord,
    isToken,
    toHeadersInit,
} from 'tuki:fetch/headers';
import type { Guard } from 'tuki:fetch/headers';
import type { ReadableStream } from 'tuki:streams/private';
import {
    defineInterface,
    illegalInvocation,
    isObject as importedIsObject,
    requiredArguments as importedRequiredArguments,
} from 'tuki:webidl/interfaces';

// LibJS looks up an imported binding on every read. Module-local copies keep the imports
// that run for every request cheap. The copied let exports are assigned while their own
// modules evaluate, before this module runs.
const fetchMarkUncloneable = importedFetchMarkUncloneable;
const isObject = importedIsObject;
const headersRecord = importedHeadersRecord;
const createHeaders = importedCreateHeaders;
const fillHeaders = importedFillHeaders;
const hasHeader = importedHasHeader;
const appendHeaderUnchecked = importedAppendHeaderUnchecked;
const requiredArguments = importedRequiredArguments;
const conversions = importedConversions;
const isBlob = importedIsBlob;

type Body = typeof import('tuki:fetch/body');
type BodyRecord = import('tuki:fetch/body').BodyRecord;
type ConsumeKind = import('tuki:fetch/body').ConsumeKind;
type EventAlgorithms = typeof import('tuki:events/algorithms');
type URLHelpers = typeof import('tuki:url/private');
type AbortSignal = import('tuki:events/interfaces').AbortSignal;

const {
    ArrayPrototypeSlice,
    JSONStringify,
    ObjectDefineProperty,
    ObjectGetPrototypeOf,
    ObjectKeys,
    ObjectSetPrototypeOf,
    PromiseReject,
    RangeError,
    ReflectApply,
    ReflectDeleteProperty,
    StringPrototypeCharCodeAt,
    StringPrototypeToUpperCase,
    SymbolIterator,
    SymbolToStringTag,
    TypeError,
} = primordials;

const loadBody = lazyModule<Body>('tuki:fetch/body');
const loadEvents = lazyModule<EventAlgorithms>('tuki:events/algorithms');
const loadURLHelpers = lazyModule<URLHelpers>('tuki:url/private');
let bodyCache: Body | undefined;
let parseURLImpl: URLHelpers['parseURL'] | undefined;

function parseURL(input: string) {
    // Only URL-consuming operations need the URL extension's converters.
    parseURLImpl ??= loadURLHelpers().parseURL;
    return parseURLImpl(input);
}

function body(): Body {
    // A plain object copy avoids resolving the export on every namespace read. The module
    // exports no reassigned bindings.
    bodyCache ??= { ...loadBody() };

    return bodyCache;
}

export { Headers };

interface FormDataEntries {
    names: string[];
    values: (string | File)[];
}

let pendingFormData: FormDataEntries | undefined;

export let isFormData: (value: unknown) => value is FormData;
let formDataState: (value: unknown) => FormDataEntries;

// https://xhr.spec.whatwg.org/#create-an-entry
function createEntryValue(value: string | Blob, filename: string | undefined): string | File {
    if (typeof value === 'string') {
        return value;
    }

    if (!isFile(value)) {
        return createFileFromBlob(value, filename ?? 'blob');
    }

    if (filename !== undefined) {
        return createFileFromBlob(value, filename);
    }

    return value;
}

// The (USVString, USVString) and (USVString, Blob, optional USVString) overloads of
// append() and set(). A Blob in the second argument, or a third argument, selects the
// second overload. Conversion then runs in argument order.
function convertEntry(
    argumentCount: number,
    name: unknown,
    value: unknown,
    filename: unknown,
    context: string,
): [string, string | File] {
    const convert = conversions();

    requiredArguments(argumentCount, 2, context);

    if (argumentCount === 2 && !isBlob(value)) {
        const entryName = convert.toUSVString(name, `${context}: name`);

        return [entryName, convert.toUSVString(value, `${context}: value`)];
    }

    const entryName = convert.toUSVString(name, `${context}: name`);

    if (!isBlob(value)) {
        throw new TypeError(`${context}: parameter 2 is not of type 'Blob'.`);
    }

    const entryFilename =
        filename === undefined ? undefined : convert.toUSVString(filename, `${context}: filename`);

    return [entryName, createEntryValue(value, entryFilename)];
}

export class FormData {
    #entries: FormDataEntries;

    // https://xhr.spec.whatwg.org/#dom-formdata
    constructor(form: unknown = undefined, submitter: unknown = null) {
        fetchMarkUncloneable(this);
        if (pendingFormData !== undefined) {
            this.#entries = pendingFormData;
            pendingFormData = undefined;

            return;
        }

        // Tuki has no HTMLFormElement or HTMLElement, so no value converts to either type.
        if (form !== undefined) {
            throw new TypeError(
                "Failed to construct 'FormData': parameter 1 is not of type 'HTMLFormElement'.",
            );
        }

        if (submitter !== undefined && submitter !== null) {
            throw new TypeError(
                "Failed to construct 'FormData': parameter 2 is not of type 'HTMLElement'.",
            );
        }

        this.#entries = { names: [], values: [] };
    }

    static {
        isFormData = (value): value is FormData => isObject(value) && #entries in value;
        formDataState = (value) => {
            if (!isFormData(value)) {
                throw illegalInvocation('FormData');
            }

            return value.#entries;
        };
    }

    append(name: unknown, value: unknown, filename: unknown = undefined): void {
        const entries = formDataState(this);
        const entry = convertEntry(
            arguments.length,
            name,
            value,
            filename,
            "Failed to execute 'append' on 'FormData'",
        );

        entries.names[entries.names.length] = entry[0];
        entries.values[entries.values.length] = entry[1];
    }

    delete(name: unknown): void {
        const entries = formDataState(this);
        const context = "Failed to execute 'delete' on 'FormData'";

        requiredArguments(arguments.length, 1, context);

        const entryName = conversions().toUSVString(name, `${context}: name`);

        removeEntries(entries, entryName, 0);
    }

    get(name: unknown): string | File | null {
        const entries = formDataState(this);
        const context = "Failed to execute 'get' on 'FormData'";

        requiredArguments(arguments.length, 1, context);

        const entryName = conversions().toUSVString(name, `${context}: name`);

        for (let index = 0; index < entries.names.length; index++) {
            if (entries.names[index] === entryName) {
                return entries.values[index];
            }
        }

        return null;
    }

    getAll(name: unknown): (string | File)[] {
        const entries = formDataState(this);
        const context = "Failed to execute 'getAll' on 'FormData'";

        requiredArguments(arguments.length, 1, context);

        const entryName = conversions().toUSVString(name, `${context}: name`);
        const values: (string | File)[] = [];

        for (let index = 0; index < entries.names.length; index++) {
            if (entries.names[index] === entryName) {
                values[values.length] = entries.values[index];
            }
        }

        return values;
    }

    has(name: unknown): boolean {
        const entries = formDataState(this);
        const context = "Failed to execute 'has' on 'FormData'";

        requiredArguments(arguments.length, 1, context);

        const entryName = conversions().toUSVString(name, `${context}: name`);

        for (let index = 0; index < entries.names.length; index++) {
            if (entries.names[index] === entryName) {
                return true;
            }
        }

        return false;
    }

    // https://xhr.spec.whatwg.org/#dom-formdata-set
    set(name: unknown, value: unknown, filename: unknown = undefined): void {
        const entries = formDataState(this);
        const entry = convertEntry(
            arguments.length,
            name,
            value,
            filename,
            "Failed to execute 'set' on 'FormData'",
        );

        for (let index = 0; index < entries.names.length; index++) {
            if (entries.names[index] === entry[0]) {
                entries.values[index] = entry[1];
                removeEntries(entries, entry[0], index + 1);

                return;
            }
        }

        entries.names[entries.names.length] = entry[0];
        entries.values[entries.values.length] = entry[1];
    }

    entries(): IterableIterator<[string, string | File]> {
        return createFormDataIterator(formDataState(this), 'entries');
    }

    keys(): IterableIterator<string> {
        return createFormDataIterator(formDataState(this), 'keys');
    }

    values(): IterableIterator<string | File> {
        return createFormDataIterator(formDataState(this), 'values');
    }

    forEach(callback: unknown, thisArg: unknown = undefined): void {
        const entries = formDataState(this);
        const context = "Failed to execute 'forEach' on 'FormData'";

        requiredArguments(arguments.length, 1, context);

        if (typeof callback !== 'function') {
            throw new TypeError(`${context}: parameter 1 is not of type 'Function'.`);
        }

        for (let index = 0; index < entries.names.length; index++) {
            ReflectApply(callback, thisArg, [entries.values[index], entries.names[index], this]);
        }
    }

    declare [Symbol.iterator]: () => IterableIterator<[string, string | File]>;
}

/** Remove entries named `name`, starting at `start`. */
function removeEntries(entries: FormDataEntries, name: string, start: number): void {
    let write = start;

    for (let read = start; read < entries.names.length; read++) {
        if (entries.names[read] !== name) {
            entries.names[write] = entries.names[read];
            entries.values[write] = entries.values[read];
            write++;
        }
    }

    entries.names.length = write;
    entries.values.length = write;
}

let pendingIterator: { entries: FormDataEntries; kind: string } | undefined;

class FormDataIterator {
    #entries: FormDataEntries | undefined;
    #kind = 'entries';
    #index = 0;

    constructor() {
        if (pendingIterator === undefined) {
            throw new TypeError('Illegal constructor');
        }

        this.#entries = pendingIterator.entries;
        this.#kind = pendingIterator.kind;
        pendingIterator = undefined;
    }

    next(): IteratorResult<unknown> {
        if (!isObject(this) || !(#index in this)) {
            throw illegalInvocation('FormData Iterator');
        }

        const entries = this.#entries;

        if (entries === undefined) {
            return { value: undefined, done: true };
        }

        if (this.#index >= entries.names.length) {
            this.#entries = undefined;

            return { value: undefined, done: true };
        }

        const name = entries.names[this.#index];
        const value = entries.values[this.#index];

        this.#index++;

        if (this.#kind === 'keys') {
            return { value: name, done: false };
        }

        if (this.#kind === 'values') {
            return { value, done: false };
        }

        return { value: [name, value], done: false };
    }
}

function createFormDataIterator(entries: FormDataEntries, kind: string): any {
    pendingIterator = { entries, kind };

    try {
        return new FormDataIterator();
    } finally {
        pendingIterator = undefined;
    }
}

/** A FormData object over existing entries, which it adopts. */
export function createFormData(names: string[], values: (string | File)[]): FormData {
    pendingFormData = { names, values };

    try {
        return new FormData();
    } finally {
        pendingFormData = undefined;
    }
}

/** The live entry list of a FormData object. */
export function formDataEntries(formData: FormData): FormDataEntries {
    return formDataState(formData);
}

// The parts of Request and Response that the Body mixin reads.
interface BodyHolder {
    headers: Headers;
    body: BodyRecord | null;
}

function consume(state: BodyHolder, kind: ConsumeKind): Promise<unknown> {
    return body().consumeBody(state.body, kind, headersRecord(state.headers));
}

interface RequestState extends BodyHolder {
    method: string;
    url: string;
    destination: string;
    referrer: string;
    referrerPolicy: string;
    mode: string;
    credentials: string;
    cache: string;
    redirect: string;
    integrity: string;
    keepalive: boolean;
    reloadNavigation: boolean;
    historyNavigation: boolean;
    priority: string;
    signal: AbortSignal;
    lazyHeaders?: () => [string[], string[]];
    lazySignal?: () => AbortSignal;
}

interface RequestInit {
    body?: unknown;
    cache?: string;
    credentials?: string;
    duplex?: string;
    headers?: string[][];
    integrity?: string;
    keepalive?: boolean;
    method?: string;
    mode?: string;
    priority?: string;
    redirect?: string;
    referrer?: string;
    referrerPolicy?: string;
    signal?: AbortSignal | null;
    window?: unknown;
}

interface ResponseInit {
    headers?: string[][];
    status: number;
    statusText: string;
}

interface FetchConversions {
    toRequestInit: (value: unknown, context: string) => RequestInit;
    toResponseInit: (value: unknown, context: string) => ResponseInit;
}

let fetchConversionsCache: FetchConversions | undefined;

function fetchConversions(): FetchConversions {
    fetchConversionsCache ??= createFetchConversions();

    return fetchConversionsCache;
}

function enumConverter(values: string[], type: string) {
    const convert = conversions();

    return (value: unknown, context: string) => convert.toEnum(value, values, type, context);
}

function createFetchConversions(): FetchConversions {
    const convert = conversions();
    const toBodyInit = body().toBodyInit;
    const toSignal = (value: unknown, context: string): AbortSignal | null => {
        if (value === null) {
            return null;
        }

        if (!isAbortSignal(value)) {
            throw new TypeError(`${context} is not of type 'AbortSignal'.`);
        }

        return value;
    };
    const toRequestInit = convert.createDictionaryConverter<RequestInit>('RequestInit', [
        {
            key: 'body',
            converter: (value, context) => (value === null ? null : toBodyInit(value, context)),
        },
        {
            key: 'cache',
            converter: enumConverter(
                ['default', 'no-store', 'reload', 'no-cache', 'force-cache', 'only-if-cached'],
                'RequestCache',
            ),
        },
        {
            key: 'credentials',
            converter: enumConverter(['omit', 'same-origin', 'include'], 'RequestCredentials'),
        },
        { key: 'duplex', converter: enumConverter(['half'], 'RequestDuplex') },
        { key: 'headers', converter: toHeadersInit },
        { key: 'integrity', converter: convert.toDOMString },
        { key: 'keepalive', converter: convert.toBoolean },
        { key: 'method', converter: convert.toByteString },
        {
            key: 'mode',
            converter: enumConverter(['navigate', 'same-origin', 'no-cors', 'cors'], 'RequestMode'),
        },
        { key: 'priority', converter: enumConverter(['high', 'low', 'auto'], 'RequestPriority') },
        {
            key: 'redirect',
            converter: enumConverter(['follow', 'error', 'manual'], 'RequestRedirect'),
        },
        { key: 'referrer', converter: convert.toUSVString },
        {
            key: 'referrerPolicy',
            converter: enumConverter(
                [
                    '',
                    'no-referrer',
                    'no-referrer-when-downgrade',
                    'same-origin',
                    'origin',
                    'strict-origin',
                    'origin-when-cross-origin',
                    'strict-origin-when-cross-origin',
                    'unsafe-url',
                ],
                'ReferrerPolicy',
            ),
        },
        { key: 'signal', converter: toSignal },
        { key: 'window', converter: (value) => value },
    ]);
    const toResponseInit = convert.createDictionaryConverter<ResponseInit>('ResponseInit', [
        { key: 'headers', converter: toHeadersInit },
        { key: 'status', converter: convert.toUnsignedShort, defaultValue: 200 },
        { key: 'statusText', converter: convert.toByteString, defaultValue: '' },
    ]);

    return { toRequestInit, toResponseInit };
}

// https://fetch.spec.whatwg.org/#concept-method-normalize
function normalizeMethod(method: string): string {
    const upper = StringPrototypeToUpperCase(method);

    switch (upper) {
        case 'DELETE':
        case 'GET':
        case 'HEAD':
        case 'OPTIONS':
        case 'POST':
        case 'PUT':
            return upper;
        default:
            return method;
    }
}

function isForbiddenMethod(method: string): boolean {
    const upper = StringPrototypeToUpperCase(method);

    return upper === 'CONNECT' || upper === 'TRACE' || upper === 'TRACK';
}

let pendingRequest: RequestState | undefined;

let isRequest: (value: unknown) => boolean;
let requestState: (value: unknown) => RequestState;

export class Request {
    #state: RequestState;

    // https://fetch.spec.whatwg.org/#dom-request
    constructor(input: unknown, init: unknown = undefined) {
        fetchMarkUncloneable(this);
        if (pendingRequest !== undefined) {
            this.#state = pendingRequest;
            pendingRequest = undefined;

            return;
        }

        const context = "Failed to construct 'Request'";

        requiredArguments(arguments.length, 1, context);

        const convert = conversions();
        const { toRequestInit } = fetchConversions();
        const inputState = isRequest(input) ? (input as Request).#state : undefined;
        const url = inputState === undefined ? convert.toUSVString(input, `${context}: input`) : '';
        const options = toRequestInit(init, `${context}: init`);
        let fallbackMode: string | null = null;
        let signal: AbortSignal | null = null;
        let state: RequestState;

        if (inputState === undefined) {
            const parsed = parseURL(url);

            if (parsed === null) {
                throw new TypeError(`${context}: Invalid URL "${url}"`);
            }

            if (parsed.hasCredentials) {
                throw new TypeError(`${context}: The URL "${url}" includes credentials`);
            }

            state = defaultRequestState(parsed.href);
            fallbackMode = 'cors';
        } else {
            state = copyRequestState(inputState);
            signal = requestSignal(inputState);
        }

        if (options.window !== undefined && options.window !== null) {
            throw new TypeError(`${context}: 'window' must be null`);
        }

        if (ObjectKeys(options).length > 0) {
            if (state.mode === 'navigate') {
                state.mode = 'same-origin';
            }

            state.reloadNavigation = false;
            state.historyNavigation = false;
            state.referrer = 'client';
            state.referrerPolicy = '';
        }

        if (options.referrer !== undefined) {
            if (options.referrer === '') {
                state.referrer = 'no-referrer';
            } else {
                if (parseURL(options.referrer) === null) {
                    throw new TypeError(`${context}: Invalid referrer URL "${options.referrer}"`);
                }

                // The environment's origin is opaque, so no referrer URL is same origin and
                // every valid one becomes "client".
                state.referrer = 'client';
            }
        }

        if (options.referrerPolicy !== undefined) {
            state.referrerPolicy = options.referrerPolicy;
        }

        const mode = options.mode ?? fallbackMode;

        if (mode === 'navigate') {
            throw new TypeError(`${context}: The mode cannot be 'navigate'`);
        }

        if (mode !== null) {
            state.mode = mode;
        }

        if (options.credentials !== undefined) {
            state.credentials = options.credentials;
        }

        if (options.cache !== undefined) {
            state.cache = options.cache;
        }

        if (state.cache === 'only-if-cached' && state.mode !== 'same-origin') {
            throw new TypeError(
                `${context}: The cache mode 'only-if-cached' requires the mode 'same-origin'`,
            );
        }

        if (options.redirect !== undefined) {
            state.redirect = options.redirect;
        }

        if (options.integrity !== undefined) {
            state.integrity = options.integrity;
        }

        if (options.keepalive !== undefined) {
            state.keepalive = options.keepalive;
        }

        if (options.method !== undefined) {
            const method = options.method;

            if (!isToken(method) || isForbiddenMethod(method)) {
                throw new TypeError(`${context}: Invalid method "${method}"`);
            }

            state.method = normalizeMethod(method);
        }

        if (options.signal !== undefined) {
            signal = options.signal;
        }

        if (options.priority !== undefined) {
            state.priority = options.priority;
        }

        state.signal = loadEvents().createDependentAbortSignal(signal === null ? [] : [signal]);

        const inputHeaders =
            inputState === undefined ? undefined : headersRecord(requestHeaders(inputState));
        let guard: Guard = 'request';

        if (state.mode === 'no-cors') {
            const method = state.method;

            if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
                throw new TypeError(
                    `${context}: The method "${method}" is not allowed in no-cors mode`,
                );
            }

            guard = 'request-no-cors';
        }

        state.headers = createHeaders(guard);

        const headers = headersRecord(state.headers);

        if (options.headers !== undefined) {
            fillHeaders(headers, options.headers);
        } else if (inputHeaders !== undefined) {
            // Without init, the copy keeps the input's list, as no guard applies to it.
            if (ObjectKeys(options).length === 0) {
                for (let index = 0; index < inputHeaders.names.length; index++) {
                    appendHeaderUnchecked(
                        headers,
                        inputHeaders.names[index],
                        inputHeaders.values[index],
                    );
                }
            } else {
                const pairs: string[][] = [];

                for (let index = 0; index < inputHeaders.names.length; index++) {
                    pairs[pairs.length] = [inputHeaders.names[index], inputHeaders.values[index]];
                }

                fillHeaders(headers, pairs);
            }
        }

        const inputBody = inputState === undefined ? null : inputState.body;
        const hasInitBody = options.body !== undefined && options.body !== null;

        if (
            (hasInitBody || inputBody !== null) &&
            (state.method === 'GET' || state.method === 'HEAD')
        ) {
            throw new TypeError(`${context}: A ${state.method} request cannot have a body`);
        }

        const bodyAlgorithms = body();
        let initBody: BodyRecord | null = null;

        if (hasInitBody) {
            const extracted = bodyAlgorithms.extractBody(options.body, state.keepalive);

            initBody = extracted.body;

            if (extracted.type !== null && !hasHeader(headers, 'content-type')) {
                appendHeaderUnchecked(headers, 'content-type', extracted.type);
            }
        }

        const inputOrInitBody = initBody ?? inputBody;

        if (inputOrInitBody !== null && inputOrInitBody.source === null) {
            if (initBody !== null && options.duplex === undefined) {
                throw new TypeError(`${context}: A ReadableStream body requires duplex: 'half'`);
            }

            if (state.mode !== 'same-origin' && state.mode !== 'cors') {
                throw new TypeError(
                    `${context}: A ReadableStream body requires the mode 'same-origin' or 'cors'`,
                );
            }
        }

        let finalBody = inputOrInitBody;

        if (initBody === null && inputBody !== null) {
            if (bodyAlgorithms.isBodyUnusable(inputBody)) {
                throw new TypeError(`${context}: The input request's body is unusable`);
            }

            finalBody = bodyAlgorithms.proxyBody(inputBody);
        }

        state.body = finalBody;
        this.#state = state;
    }

    static {
        isRequest = (value) => isObject(value) && #state in value;
        requestState = (value) => {
            if (!isRequest(value)) {
                throw illegalInvocation('Request');
            }

            return (value as Request).#state;
        };
    }

    get method(): string {
        return requestState(this).method;
    }

    get url(): string {
        return requestState(this).url;
    }

    get headers(): Headers {
        return requestHeaders(requestState(this));
    }

    get destination(): string {
        return requestState(this).destination;
    }

    // https://fetch.spec.whatwg.org/#dom-request-referrer
    get referrer(): string {
        const referrer = requestState(this).referrer;

        if (referrer === 'no-referrer') {
            return '';
        }

        return referrer === 'client' ? 'about:client' : referrer;
    }

    get referrerPolicy(): string {
        return requestState(this).referrerPolicy;
    }

    get mode(): string {
        return requestState(this).mode;
    }

    get credentials(): string {
        return requestState(this).credentials;
    }

    get cache(): string {
        return requestState(this).cache;
    }

    get redirect(): string {
        return requestState(this).redirect;
    }

    get integrity(): string {
        return requestState(this).integrity;
    }

    get keepalive(): boolean {
        return requestState(this).keepalive;
    }

    get isReloadNavigation(): boolean {
        return requestState(this).reloadNavigation;
    }

    get isHistoryNavigation(): boolean {
        return requestState(this).historyNavigation;
    }

    get signal(): AbortSignal {
        return requestSignal(requestState(this));
    }

    get duplex(): string {
        requestState(this);

        return 'half';
    }

    // https://fetch.spec.whatwg.org/#dom-request-clone
    clone(): Request {
        const state = requestState(this);
        const bodyAlgorithms = body();

        if (bodyAlgorithms.isBodyUnusable(state.body)) {
            throw new TypeError("Failed to execute 'clone' on 'Request': the body is unusable");
        }

        const copy = copyRequestState(state);
        const headers = headersRecord(requestHeaders(state));

        copy.headers = createHeaders(
            headers.guard,
            ArrayPrototypeSlice(headers.names),
            ArrayPrototypeSlice(headers.values),
        );
        copy.body = state.body === null ? null : bodyAlgorithms.cloneBody(state.body);
        copy.signal = loadEvents().createDependentAbortSignal([requestSignal(state)]);

        return createRequest(copy);
    }

    get body(): ReadableStream | null {
        const state = requestState(this);

        return state.body === null ? null : body().bodyStream(state.body);
    }

    get bodyUsed(): boolean {
        const state = requestState(this);

        return state.body !== null && body().isBodyUsed(state.body);
    }

    arrayBuffer(): Promise<ArrayBuffer> {
        try {
            return consumeRequest(requestState(this), 'arrayBuffer') as Promise<ArrayBuffer>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    blob(): Promise<Blob> {
        try {
            return consumeRequest(requestState(this), 'blob') as Promise<Blob>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    bytes(): Promise<Uint8Array> {
        try {
            return consumeRequest(requestState(this), 'bytes') as Promise<Uint8Array>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    formData(): Promise<FormData> {
        try {
            return consumeRequest(requestState(this), 'formData') as Promise<FormData>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    json(): Promise<unknown> {
        try {
            return consumeRequest(requestState(this), 'json');
        } catch (error) {
            return PromiseReject(error);
        }
    }

    text(): Promise<string> {
        try {
            return consumeRequest(requestState(this), 'text') as Promise<string>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    textStream(): ReadableStream {
        return body().bodyTextStream(requestState(this).body);
    }
}

function defaultRequestState(url: string): RequestState {
    return {
        method: 'GET',
        url,
        headers: undefined as unknown as Headers,
        body: null,
        destination: '',
        referrer: 'client',
        referrerPolicy: '',
        mode: 'no-cors',
        credentials: 'same-origin',
        cache: 'default',
        redirect: 'follow',
        integrity: '',
        keepalive: false,
        reloadNavigation: false,
        historyNavigation: false,
        priority: 'auto',
        signal: undefined as unknown as AbortSignal,
        lazyHeaders: undefined,
        lazySignal: undefined,
    };
}

function requestHeaders(state: RequestState): Headers {
    if (state.lazyHeaders !== undefined) {
        const headerLists = state.lazyHeaders();
        const names = headerLists[0];
        const values = headerLists[1];
        state.headers = createHeaders('immutable', names, values);
        state.lazyHeaders = undefined;
    }
    return state.headers;
}

function requestSignal(state: RequestState): AbortSignal {
    if (state.lazySignal !== undefined) {
        state.signal = state.lazySignal();
        state.lazySignal = undefined;
    }
    return state.signal;
}

function consumeRequest(state: RequestState, kind: ConsumeKind): Promise<unknown> {
    requestHeaders(state);
    return consume(state, kind);
}

function copyRequestState(state: RequestState): RequestState {
    return {
        method: state.method,
        url: state.url,
        headers: requestHeaders(state),
        body: state.body,
        destination: state.destination,
        referrer: state.referrer,
        referrerPolicy: state.referrerPolicy,
        mode: state.mode,
        credentials: state.credentials,
        cache: state.cache,
        redirect: state.redirect,
        integrity: state.integrity,
        keepalive: state.keepalive,
        reloadNavigation: state.reloadNavigation,
        historyNavigation: state.historyNavigation,
        priority: state.priority,
        signal: requestSignal(state),
        lazyHeaders: undefined,
        lazySignal: undefined,
    };
}

function createRequest(state: RequestState): Request {
    pendingRequest = state;

    try {
        return new Request(undefined);
    } finally {
        pendingRequest = undefined;
    }
}

interface ResponseState extends BodyHolder {
    type: string;
    status: number;
    statusText: string;
    urlList: string[];
}

let pendingResponse: ResponseState | undefined;
let responseState: (value: unknown) => ResponseState;
export let isResponse: (value: unknown) => value is Response;

// https://fetch.spec.whatwg.org/#null-body-status
function isNullBodyStatus(status: number): boolean {
    return status === 101 || status === 103 || status === 204 || status === 205 || status === 304;
}

// https://fetch.spec.whatwg.org/#redirect-status
function isRedirectStatus(status: number): boolean {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

// https://httpwg.org/specs/rfc9112.html#status.line: HTAB, SP, VCHAR, and obs-text.
function isReasonPhrase(value: string): boolean {
    for (let index = 0; index < value.length; index++) {
        const code = StringPrototypeCharCodeAt(value, index);

        if (code !== 0x09 && (code < 0x20 || code === 0x7f || code > 0xff)) {
            return false;
        }
    }

    return true;
}

// https://fetch.spec.whatwg.org/#initialize-a-response
function initializeResponse(
    state: ResponseState,
    init: ResponseInit,
    extracted: { body: BodyRecord; type: string | null } | null,
    context: string,
): void {
    if (init.status < 200 || init.status > 599) {
        throw new RangeError(
            `${context}: The status ${init.status} is outside the range 200 to 599`,
        );
    }

    if (!isReasonPhrase(init.statusText)) {
        throw new TypeError(`${context}: Invalid status text`);
    }

    state.status = init.status;
    state.statusText = init.statusText;

    const headers = headersRecord(state.headers);

    if (init.headers !== undefined) {
        fillHeaders(headers, init.headers);
    }

    if (extracted !== null) {
        if (isNullBodyStatus(state.status)) {
            throw new TypeError(
                `${context}: A response with status ${state.status} cannot have a body`,
            );
        }

        state.body = extracted.body;

        if (extracted.type !== null && !hasHeader(headers, 'content-type')) {
            appendHeaderUnchecked(headers, 'content-type', extracted.type);
        }
    }
}

function newResponseState(guard: Guard): ResponseState {
    return {
        type: 'default',
        status: 200,
        statusText: '',
        urlList: [],
        headers: createHeaders(guard),
        body: null,
    };
}

export class Response {
    #state: ResponseState;

    // https://fetch.spec.whatwg.org/#dom-response
    constructor(body: unknown = null, init: unknown = undefined) {
        fetchMarkUncloneable(this);
        if (pendingResponse !== undefined) {
            this.#state = pendingResponse;
            pendingResponse = undefined;

            return;
        }

        const context = "Failed to construct 'Response'";
        const bodyAlgorithms = loadBodyAlgorithms();
        const convertedBody =
            body === null ? null : bodyAlgorithms.toBodyInit(body, `${context}: body`);
        const options = fetchConversions().toResponseInit(init, `${context}: init`);
        const state = newResponseState('response');
        const extracted =
            convertedBody === null ? null : bodyAlgorithms.extractBody(convertedBody, false);

        initializeResponse(state, options, extracted, context);
        this.#state = state;
    }

    static {
        isResponse = (value): value is Response => isObject(value) && #state in value;
        responseState = (value) => {
            if (!isResponse(value)) {
                throw illegalInvocation('Response');
            }

            return (value as Response).#state;
        };
    }

    // https://fetch.spec.whatwg.org/#dom-response-error
    static error(): Response {
        const state = newResponseState('immutable');

        state.type = 'error';
        state.status = 0;

        return createResponse(state);
    }

    // https://fetch.spec.whatwg.org/#dom-response-redirect
    static redirect(url: unknown, status: unknown = 302): Response {
        const context = "Failed to execute 'redirect' on 'Response'";

        requiredArguments(arguments.length, 1, context);

        const convert = conversions();
        const target = convert.toUSVString(url, `${context}: url`);
        const redirectStatus = convert.toUnsignedShort(status, `${context}: status`);
        const parsed = parseURL(target);

        if (parsed === null) {
            throw new TypeError(`${context}: Invalid URL "${target}"`);
        }

        if (!isRedirectStatus(redirectStatus)) {
            throw new RangeError(`${context}: Invalid redirect status ${redirectStatus}`);
        }

        const state = newResponseState('immutable');

        state.status = redirectStatus;
        appendHeaderUnchecked(headersRecord(state.headers), 'location', parsed.href);

        return createResponse(state);
    }

    // https://fetch.spec.whatwg.org/#dom-response-json
    static json(data: unknown, init: unknown = undefined): Response {
        const context = "Failed to execute 'json' on 'Response'";

        requiredArguments(arguments.length, 1, context);

        const bodyAlgorithms = loadBodyAlgorithms();
        const options = fetchConversions().toResponseInit(init, `${context}: init`);
        const text = JSONStringify(data);

        if (text === undefined) {
            throw new TypeError(`${context}: The data is not JSON serializable`);
        }

        const state = newResponseState('response');

        initializeResponse(
            state,
            options,
            { body: bodyAlgorithms.textBody(text), type: 'application/json' },
            context,
        );

        return createResponse(state);
    }

    get type(): string {
        return responseState(this).type;
    }

    get url(): string {
        const urlList = responseState(this).urlList;

        return urlList.length === 0 ? '' : urlList[urlList.length - 1];
    }

    get redirected(): boolean {
        return responseState(this).urlList.length > 1;
    }

    get status(): number {
        return responseState(this).status;
    }

    get ok(): boolean {
        const status = responseState(this).status;

        return status >= 200 && status <= 299;
    }

    get statusText(): string {
        return responseState(this).statusText;
    }

    get headers(): Headers {
        return responseState(this).headers;
    }

    // https://fetch.spec.whatwg.org/#dom-response-clone
    clone(): Response {
        const state = responseState(this);
        const bodyAlgorithms = body();

        if (bodyAlgorithms.isBodyUnusable(state.body)) {
            throw new TypeError("Failed to execute 'clone' on 'Response': the body is unusable");
        }

        const headers = headersRecord(state.headers);

        return createResponse({
            type: state.type,
            status: state.status,
            statusText: state.statusText,
            urlList: ArrayPrototypeSlice(state.urlList),
            headers: createHeaders(
                headers.guard,
                ArrayPrototypeSlice(headers.names),
                ArrayPrototypeSlice(headers.values),
            ),
            body: state.body === null ? null : bodyAlgorithms.cloneBody(state.body),
        });
    }

    get body(): ReadableStream | null {
        const state = responseState(this);

        return state.body === null ? null : body().bodyStream(state.body);
    }

    get bodyUsed(): boolean {
        const state = responseState(this);

        return state.body !== null && body().isBodyUsed(state.body);
    }

    arrayBuffer(): Promise<ArrayBuffer> {
        try {
            return consume(responseState(this), 'arrayBuffer') as Promise<ArrayBuffer>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    blob(): Promise<Blob> {
        try {
            return consume(responseState(this), 'blob') as Promise<Blob>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    bytes(): Promise<Uint8Array> {
        try {
            return consume(responseState(this), 'bytes') as Promise<Uint8Array>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    formData(): Promise<FormData> {
        try {
            return consume(responseState(this), 'formData') as Promise<FormData>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    json(): Promise<unknown> {
        try {
            return consume(responseState(this), 'json');
        } catch (error) {
            return PromiseReject(error);
        }
    }

    text(): Promise<string> {
        try {
            return consume(responseState(this), 'text') as Promise<string>;
        } catch (error) {
            return PromiseReject(error);
        }
    }

    textStream(): ReadableStream {
        return body().bodyTextStream(responseState(this).body);
    }
}

function loadBodyAlgorithms(): Body {
    // Load the conversions too, so that both modules are ready before any argument is read.
    conversions();

    return body();
}

/** Access the validated request without invoking user-replaceable prototype methods. */
/** Construct the request from the transport's validated metadata. */
export function createIncomingRequest(
    method: string,
    url: string,
    headers: () => [string[], string[]],
    stream: ReadableStream | null,
    signal: () => AbortSignal,
): Request {
    const state = defaultRequestState(url);
    state.method = method;
    state.mode = 'cors';
    // Keep the native metadata and abort signal lazy until a consumer needs
    // them. No per-request property descriptors or eager Headers instance.
    state.lazyHeaders = headers;
    state.lazySignal = signal;
    state.body = stream === null ? null : { stream, source: null, owned: false, disturbed: false };
    return createRequest(state);
}

/** Read validated response metadata without executing user-defined getters. */
export function responseForHttp(response: unknown): ResponseState {
    return responseState(response);
}

export function requestForFetch(request: Request): RequestState {
    const state = requestState(request);
    requestHeaders(state);
    requestSignal(state);
    return state;
}

/** Construct an HTTP response without applying public ResponseInit restrictions. */
export function createNetworkResponse(
    status: number,
    statusText: string,
    urlList: string[],
    names: string[],
    values: string[],
    stream: ReadableStream | null,
): Response {
    return createResponse({
        type: 'basic',
        status,
        statusText,
        urlList,
        headers: createHeaders('immutable', names, values),
        body: stream === null ? null : { stream, source: null, owned: false, disturbed: false },
    });
}

function createResponse(state: ResponseState): Response {
    pendingResponse = state;

    try {
        return new Response();
    } finally {
        pendingResponse = undefined;
    }
}

function defineIterable(prototype: object, iteratorPrototype: object, name: string): void {
    ObjectSetPrototypeOf(
        iteratorPrototype,
        ObjectGetPrototypeOf(ObjectGetPrototypeOf([][SymbolIterator]())),
    );
    ReflectDeleteProperty(iteratorPrototype, 'constructor');
    ObjectDefineProperty(iteratorPrototype, 'next', {
        __proto__: null,
        enumerable: true,
    } as PropertyDescriptor);
    ObjectDefineProperty(iteratorPrototype, SymbolToStringTag, {
        __proto__: null,
        value: `${name} Iterator`,
        configurable: true,
    } as PropertyDescriptor);
    ObjectDefineProperty(prototype, SymbolIterator, {
        __proto__: null,
        value: (prototype as { entries: unknown }).entries,
        writable: true,
        enumerable: false,
        configurable: true,
    } as PropertyDescriptor);
}

defineIterable(FormData.prototype, FormDataIterator.prototype, 'FormData');

const bodyMembers = [
    'body',
    'bodyUsed',
    'arrayBuffer',
    'blob',
    'bytes',
    'formData',
    'json',
    'text',
    'textStream',
];

defineInterface(FormData.prototype, 'FormData', [
    'append',
    'delete',
    'get',
    'getAll',
    'has',
    'set',
    'entries',
    'keys',
    'values',
    'forEach',
]);
defineInterface(Request.prototype, 'Request', [
    'method',
    'url',
    'headers',
    'destination',
    'referrer',
    'referrerPolicy',
    'mode',
    'credentials',
    'cache',
    'redirect',
    'integrity',
    'keepalive',
    'isReloadNavigation',
    'isHistoryNavigation',
    'signal',
    'duplex',
    'clone',
    ...bodyMembers,
]);
defineInterface(Response.prototype, 'Response', [
    'type',
    'url',
    'redirected',
    'status',
    'ok',
    'statusText',
    'headers',
    'clone',
    ...bodyMembers,
]);

for (const name of ['error', 'redirect', 'json']) {
    ObjectDefineProperty(Response, name, {
        __proto__: null,
        enumerable: true,
    } as PropertyDescriptor);
}
