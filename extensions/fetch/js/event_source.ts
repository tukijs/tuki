// EventSource from the HTML Standard's server-sent events section.
// https://html.spec.whatwg.org/multipage/server-sent-events.html
import { primordials } from 'tuki:core/primordials';
import { queueMicrotask } from 'tuki:core/microtasks';
import { defineInterface, requiredArguments } from 'tuki:webidl/interfaces';
import { urlGet, urlParse, urlSet } from 'tuki:url/ops';
import { TextDecoder, decodeWith } from 'tuki:encoding/mod';
import { AbortController, EventTarget, MessageEvent } from 'tuki:events/interfaces';
import { cancelTimeout, scheduleTimeout } from 'tuki:events/ops';
import { Headers, headersRecord } from 'tuki:fetch/headers';
import { Response } from 'tuki:fetch/interfaces';
import {
    acquireDefaultReader,
    readDefaultReader,
    releaseDefaultReader,
} from 'tuki:streams/private';
import { lazyModule } from 'tuki:core/lazy';

const {
    DOMException,
    Number,
    NumberIsSafeInteger,
    Promise,
    ReflectApply,
    StringPrototypeCharCodeAt,
    StringPrototypeIndexOf,
    StringPrototypeSlice,
} = primordials;

type FetchModule = typeof import('tuki:fetch/http');
type EventsModule = typeof import('tuki:events/algorithms');
type ConversionModule = typeof import('tuki:webidl/conversions');
type MimeModule = typeof import('tuki:fetch/mime');

// Installing the EventSource interface does not dispatch events or inspect responses.
const loadFetch = lazyModule<FetchModule>('tuki:fetch/http');
const loadEvents = lazyModule<EventsModule>('tuki:events/algorithms');
const loadConversions = lazyModule<ConversionModule>('tuki:webidl/conversions');
const loadMime = lazyModule<MimeModule>('tuki:fetch/mime');
let mimeCache: MimeModule | undefined;
let conversionCache: ConversionModule | undefined;
let eventsCache: EventsModule | undefined;

function conversions(): ConversionModule {
    conversionCache ??= { ...loadConversions() };
    return conversionCache;
}

function events(): EventsModule {
    eventsCache ??= { ...loadEvents() };
    return eventsCache;
}
const headersSet = Headers.prototype.set;
const abortControllerAbort = AbortController.prototype.abort;
const abortControllerSignal = primordials.ObjectGetOwnPropertyDescriptor(
    AbortController.prototype,
    'signal',
)!.get!;
const responseBody = primordials.ObjectGetOwnPropertyDescriptor(Response.prototype, 'body')!.get!;
const responseHeaders = primordials.ObjectGetOwnPropertyDescriptor(
    Response.prototype,
    'headers',
)!.get!;
const responseStatus = primordials.ObjectGetOwnPropertyDescriptor(
    Response.prototype,
    'status',
)!.get!;
const responseURL = primordials.ObjectGetOwnPropertyDescriptor(Response.prototype, 'url')!.get!;

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;
const DEFAULT_RECONNECTION_TIME = 3000;

function eventStreamURL(value: string): string {
    const parsed = urlParse(value);
    if (parsed === undefined) {
        throw new DOMException(`The URL '${value}' is invalid.`, 'SyntaxError');
    }
    const protocol = urlGet(parsed, 'protocol');
    if (
        (protocol !== 'http:' && protocol !== 'https:') ||
        urlGet(parsed, 'username') !== '' ||
        urlGet(parsed, 'password') !== ''
    ) {
        throw new DOMException(`The URL '${value}' is invalid.`, 'SyntaxError');
    }
    urlSet(parsed, 'hash', '');
    return urlGet(parsed, 'href');
}

function hasOnlyASCIIDigits(value: string): boolean {
    if (value.length === 0) return false;
    for (let index = 0; index < value.length; index++) {
        const code = StringPrototypeCharCodeAt(value, index);
        if (code < 0x30 || code > 0x39) return false;
    }
    return true;
}

export class EventSource extends EventTarget {
    #url: string;
    #withCredentials: boolean;
    #readyState = CONNECTING;
    #lastEventId = '';
    #reconnectionTime = DEFAULT_RECONNECTION_TIME;
    #controller: AbortController | undefined;
    #timer: number | undefined;
    #timerResolve: (() => void) | undefined;

    constructor(url: unknown, init: any = undefined) {
        super();
        requiredArguments(arguments.length, 1, "Failed to construct 'EventSource'");
        const convert = conversions();
        const value = convert.toUSVString(url, "Failed to construct 'EventSource': url");
        const toEventSourceInit = convert.createDictionaryConverter<{ withCredentials: boolean }>(
            'EventSourceInit',
            [{ key: 'withCredentials', converter: convert.toBoolean, defaultValue: false }],
        );
        this.#withCredentials = toEventSourceInit(
            init,
            "Failed to construct 'EventSource': eventSourceInitDict",
        ).withCredentials;
        this.#url = eventStreamURL(value);
        queueMicrotask(() => this.#connect());
    }

    get url() {
        return this.#url;
    }
    get withCredentials() {
        return this.#withCredentials;
    }
    get readyState() {
        return this.#readyState;
    }

    get onopen() {
        return events().getEventHandler(this, 'open');
    }
    set onopen(value: unknown) {
        events().setEventHandler(this, 'open', value);
    }
    get onmessage() {
        return events().getEventHandler(this, 'message');
    }
    set onmessage(value: unknown) {
        events().setEventHandler(this, 'message', value);
    }
    get onerror() {
        return events().getEventHandler(this, 'error');
    }
    set onerror(value: unknown) {
        events().setEventHandler(this, 'error', value);
    }

    close(): void {
        if (this.#readyState === CLOSED) return;
        this.#readyState = CLOSED;
        if (this.#controller !== undefined) {
            ReflectApply(abortControllerAbort, this.#controller, []);
        }
        this.#controller = undefined;
        if (this.#timer !== undefined) {
            cancelTimeout(this.#timer);
            this.#timer = undefined;
        }
        const resolve = this.#timerResolve;
        this.#timerResolve = undefined;
        resolve?.();
    }

    #queue(callback: () => void): Promise<void> {
        return new Promise((resolve) => {
            scheduleTimeout(() => {
                try {
                    callback();
                } finally {
                    resolve();
                }
            }, 0);
        });
    }

    #queueError(): Promise<void> {
        return this.#queue(() => {
            if (this.#readyState === CLOSED) return;
            this.#readyState = CONNECTING;
            events().fireEvent(this, 'error');
        });
    }

    #fail(): void {
        this.#queue(() => {
            if (this.#readyState === CLOSED) return;
            this.#readyState = CLOSED;
            if (this.#controller !== undefined) {
                ReflectApply(abortControllerAbort, this.#controller, []);
            }
            this.#controller = undefined;
            events().fireEvent(this, 'error');
        });
    }

    async #waitToReconnect(): Promise<void> {
        if (this.#readyState === CLOSED) return;
        await new Promise<void>((resolve) => {
            this.#timerResolve = resolve;
            this.#timer = scheduleTimeout(() => {
                this.#timer = undefined;
                this.#timerResolve = undefined;
                resolve();
            }, this.#reconnectionTime);
        });
    }

    async #connect(): Promise<void> {
        if (this.#readyState === CLOSED) return;
        while (this.#readyState !== CLOSED) {
            const controller = new AbortController();
            this.#controller = controller;
            const headers = new Headers();
            ReflectApply(headersSet, headers, ['Accept', 'text/event-stream']);
            if (this.#lastEventId !== '') {
                ReflectApply(headersSet, headers, ['Last-Event-ID', this.#lastEventId]);
            }
            let response: Response;
            try {
                const signal = ReflectApply(abortControllerSignal, controller, []);
                response = await loadFetch().fetchRequest(this.#url, {
                    method: 'GET',
                    headers,
                    cache: 'no-store',
                    credentials: this.#withCredentials ? 'include' : 'same-origin',
                    signal,
                });
            } catch {
                if (this.#readyState === CLOSED) return;
                await this.#queueError();
                await this.#waitToReconnect();
                continue;
            }
            if (this.#readyState === CLOSED) return;
            const status = ReflectApply(responseStatus, response, []) as number;
            if (status === 204) {
                this.close();
                return;
            }
            const { extractMimeType, essence } = (mimeCache ??= loadMime());
            const mime = extractMimeType(
                headersRecord(ReflectApply(responseHeaders, response, [])),
            );
            if (status !== 200 || mime === null || essence(mime) !== 'text/event-stream') {
                this.#fail();
                return;
            }

            await this.#queue(() => {
                if (this.#readyState === CLOSED) return;
                this.#readyState = OPEN;
                events().fireEvent(this, 'open');
            });
            if (this.#readyState === CLOSED) return;

            try {
                await this.#read(response);
            } catch {
                if (this.#readyState === CLOSED) return;
            }
            if (this.#readyState === CLOSED) return;
            this.#controller = undefined;
            await this.#queueError();
            await this.#waitToReconnect();
        }
    }

    async #read(response: Response): Promise<void> {
        const body = ReflectApply(responseBody, response, []);
        if (body === null) return;
        const reader = acquireDefaultReader(body);
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let data = '';
        let eventType = '';
        let skipNextLF = false;

        const processField = async (line: string) => {
            if (line === '') {
                this.#lastEventId = this.#lastEventIdBuffer;
                if (data !== '') {
                    const message =
                        data[data.length - 1] === '\n'
                            ? StringPrototypeSlice(data, 0, data.length - 1)
                            : data;
                    const event = new MessageEvent(eventType === '' ? 'message' : eventType, {
                        data: message,
                        origin: this.#origin(ReflectApply(responseURL, response, []) as string),
                        lastEventId: this.#lastEventId,
                    });
                    data = '';
                    eventType = '';
                    await this.#queue(() => {
                        if (this.#readyState !== CLOSED) events().fireTrustedEvent(this, event);
                    });
                    return;
                }
                data = '';
                eventType = '';
                return;
            }
            if (StringPrototypeCharCodeAt(line, 0) === 0x3a) return;
            const colon = StringPrototypeIndexOf(line, ':');
            const field = colon < 0 ? line : StringPrototypeSlice(line, 0, colon);
            let value = colon < 0 ? '' : StringPrototypeSlice(line, colon + 1);
            if (value[0] === ' ') value = StringPrototypeSlice(value, 1);
            if (field === 'event') eventType = value;
            else if (field === 'data') data += `${value}\n`;
            else if (field === 'id') {
                if (StringPrototypeIndexOf(value, '\0') < 0) this.#lastEventIdBuffer = value;
            } else if (field === 'retry' && hasOnlyASCIIDigits(value)) {
                const retry = Number(value);
                if (NumberIsSafeInteger(retry)) this.#reconnectionTime = retry;
            }
        };

        const consume = async (text: string, end: boolean) => {
            buffer += text;
            let start = 0;
            let index = 0;
            if (skipNextLF && buffer.length > 0) {
                if (StringPrototypeCharCodeAt(buffer, 0) === 0x0a) {
                    index = 1;
                    start = 1;
                }
                skipNextLF = false;
            }
            while (index < buffer.length && this.#readyState !== CLOSED) {
                const code = StringPrototypeCharCodeAt(buffer, index);
                if (code === 0x0a) {
                    await processField(StringPrototypeSlice(buffer, start, index));
                    if (this.#readyState === CLOSED) return;
                    index++;
                    start = index;
                } else if (code === 0x0d) {
                    await processField(StringPrototypeSlice(buffer, start, index));
                    if (this.#readyState === CLOSED) return;
                    if (index + 1 < buffer.length) {
                        if (StringPrototypeCharCodeAt(buffer, index + 1) === 0x0a) index++;
                    } else if (!end) {
                        skipNextLF = true;
                    }
                    index++;
                    start = index;
                } else index++;
            }
            buffer = StringPrototypeSlice(buffer, start);
        };

        this.#lastEventIdBuffer = this.#lastEventId;
        try {
            while (true) {
                const entry = await readDefaultReader(reader);
                if (entry.done) {
                    await consume(decodeWith(decoder, new primordials.Uint8Array(0), false), true);
                    return;
                }
                await consume(decodeWith(decoder, entry.value, true), false);
            }
        } finally {
            releaseDefaultReader(reader);
        }
    }

    #lastEventIdBuffer = '';

    #origin(responseURL: string): string {
        const parsed = urlParse(responseURL);
        return parsed === undefined ? '' : urlGet(parsed, 'origin');
    }
}

ObjectDefineConstants();
defineInterface(EventSource.prototype, 'EventSource', [
    'url',
    'withCredentials',
    'readyState',
    'onopen',
    'onmessage',
    'onerror',
    'close',
]);

function ObjectDefineConstants(): void {
    const defineProperty = primordials.ObjectDefineProperty;
    defineProperty(EventSource, 'CONNECTING', { value: CONNECTING, enumerable: true });
    defineProperty(EventSource, 'OPEN', { value: OPEN, enumerable: true });
    defineProperty(EventSource, 'CLOSED', { value: CLOSED, enumerable: true });
    defineProperty(EventSource.prototype, 'CONNECTING', { value: CONNECTING, enumerable: true });
    defineProperty(EventSource.prototype, 'OPEN', { value: OPEN, enumerable: true });
    defineProperty(EventSource.prototype, 'CLOSED', { value: CLOSED, enumerable: true });
}
