// Event, CustomEvent, EventTarget, AbortController, and AbortSignal from the DOM Standard:
// https://dom.spec.whatwg.org/#events
// https://dom.spec.whatwg.org/#aborting-ongoing-activities
//
// Bootstrap evaluates this module to define the globals, so it holds only the interface
// objects. Each object keeps its internal slots in a state record. The algorithms that
// convert arguments, dispatch events, and abort signals are in `tuki:events/algorithms`,
// which methods load on first use, before reading any argument.
import { lazyModule } from 'tuki:core/lazy';
import { primordials } from 'tuki:core/primordials';
import {
    checkInternalConstruction,
    constructInternally,
    defineInterface,
    illegalInvocation,
    isObject,
} from 'tuki:webidl/interfaces';

type Algorithms = (typeof import('tuki:events/algorithms'))['algorithms'];

// An event listener: https://dom.spec.whatwg.org/#concept-event-listener
export interface Listener {
    readonly type: string;
    readonly callback: object;
    readonly capture: boolean;
    readonly passive: boolean;
    readonly once: boolean;
    readonly signal: AbortSignal | null;
    removed: boolean;
    // The abort algorithm that removes the listener when its signal aborts.
    abortAlgorithm: (() => void) | null;
    // Internal listeners may run after stopImmediatePropagation() was called.
    readonly resistStopImmediatePropagation: boolean;
}

// An event handler of an `onevent` attribute:
// https://html.spec.whatwg.org/multipage/webappapis.html#event-handlers
export interface EventHandler {
    value: object | null;
    listener: Listener | null;
}

export interface EventState {
    type: string;
    target: EventTarget | null;
    currentTarget: EventTarget | null;
    // The target of the event's path while it is being dispatched, and null otherwise.
    pathTarget: EventTarget | null;
    eventPhase: number;
    bubbles: boolean;
    cancelable: boolean;
    readonly composed: boolean;
    isTrusted: boolean;
    readonly timeStamp: number;
    initialized: boolean;
    dispatching: boolean;
    stopPropagation: boolean;
    stopImmediatePropagation: boolean;
    canceled: boolean;
    inPassiveListener: boolean;
}

export interface CustomEventState extends EventState {
    detail: unknown;
}

export interface ProgressEventState extends EventState {
    lengthComputable: boolean;
    loaded: number;
    total: number;
}

export interface TargetState {
    // Listeners by type, created when the first listener is added.
    listeners: Map<string, Listener[]> | null;
    handlers: Map<string, EventHandler> | null;
}

export interface SignalState {
    aborted: boolean;
    reason: unknown;
    algorithms: (() => void)[] | null;
    dependent: boolean;
    // Signals that this dependent signal follows.
    sources: AbortSignal[] | null;
    // Dependent signals that follow this signal. They are held weakly, so a long-lived
    // signal does not keep every signal created by `AbortSignal.any()` alive.
    dependents: WeakRef<AbortSignal>[] | null;
    pruneDependentsAt: number;
    // Dependent signals that must stay alive while this signal can abort them, because
    // they have abort listeners or algorithms.
    retained: Set<AbortSignal> | null;
    isRetained: boolean;
}

const {
    ArrayPrototypeSlice,
    DOMException,
    ObjectDefineProperty,
    ObjectFreeze,
    ObjectGetOwnPropertyDescriptor,
} = primordials;

export const NONE = 0;
export const CAPTURING_PHASE = 1;
export const AT_TARGET = 2;
export const BUBBLING_PHASE = 3;

// Passed as the type to the Event constructor by CustomEvent and by internal construction,
// together with a complete state record. User code cannot reach this object, so it cannot
// skip the conversions.
export const INTERNAL = ObjectFreeze({ __proto__: null });

const loadAlgorithms =
    lazyModule<typeof import('tuki:events/algorithms')>('tuki:events/algorithms');
let algorithmsCache: Algorithms | undefined;

function algorithms(): Algorithms {
    algorithmsCache ??= loadAlgorithms().algorithms;

    return algorithmsCache;
}

// Assigned by the static blocks below, which can read the private fields. The state
// accessors also perform the brand checks of interface members.
export let isEvent: (value: unknown) => value is Event;
export let eventState: (value: unknown) => EventState;
export let isEventTarget: (value: unknown) => value is EventTarget;
export let targetState: (value: unknown) => TargetState;
let globalEventTarget: object | undefined;
let globalTargetState: TargetState | undefined;

// A worker global is an existing host object, not an EventTarget constructed by JS.
export function registerGlobalEventTarget(target: object): void {
    if (globalEventTarget !== undefined)
        throw new TypeError('Global event target already registered');
    globalEventTarget = target;
    globalTargetState = { listeners: null, handlers: null };
}
export let isAbortSignal: (value: unknown) => value is AbortSignal;
export let signalState: (value: unknown) => SignalState;
export let createAbortSignal: () => AbortSignal;
let customEventState: (value: unknown) => CustomEventState;
let abortControllerSignal: (value: unknown) => AbortSignal;

// https://dom.spec.whatwg.org/#set-the-canceled-flag
export function setCanceledFlag(state: EventState): void {
    if (state.cancelable && !state.inPassiveListener) {
        state.canceled = true;
    }
}

export function abortErrorReason(): DOMException {
    return new DOMException('signal is aborted without reason', 'AbortError');
}

// https://dom.spec.whatwg.org/#interface-event
export class Event {
    #state: EventState;

    constructor(type: unknown, eventInitDict: unknown = undefined) {
        this.#state =
            type === INTERNAL
                ? (eventInitDict as EventState)
                : algorithms().constructEvent(arguments.length, type, eventInitDict);

        ObjectDefineProperty(this, 'isTrusted', isTrustedDescriptor);
    }

    static {
        isEvent = (value): value is Event => isObject(value) && #state in value;
        eventState = (value) => {
            if (!isEvent(value)) {
                throw illegalInvocation('Event');
            }

            return value.#state;
        };
    }

    get type(): string {
        return eventState(this).type;
    }

    get target(): EventTarget | null {
        return eventState(this).target;
    }

    get srcElement(): EventTarget | null {
        return eventState(this).target;
    }

    get currentTarget(): EventTarget | null {
        return eventState(this).currentTarget;
    }

    // https://dom.spec.whatwg.org/#dom-event-composedpath
    composedPath(): EventTarget[] {
        const state = eventState(this);

        if (state.pathTarget === null || state.currentTarget === null) {
            return [];
        }

        return [state.currentTarget];
    }

    get eventPhase(): number {
        return eventState(this).eventPhase;
    }

    stopPropagation(): void {
        eventState(this).stopPropagation = true;
    }

    get cancelBubble(): boolean {
        return eventState(this).stopPropagation;
    }

    set cancelBubble(value: boolean) {
        const state = eventState(this);

        if (value) {
            state.stopPropagation = true;
        }
    }

    stopImmediatePropagation(): void {
        const state = eventState(this);

        state.stopPropagation = true;
        state.stopImmediatePropagation = true;
    }

    get bubbles(): boolean {
        return eventState(this).bubbles;
    }

    get cancelable(): boolean {
        return eventState(this).cancelable;
    }

    get returnValue(): boolean {
        return !eventState(this).canceled;
    }

    set returnValue(value: boolean) {
        const state = eventState(this);

        if (!value) {
            setCanceledFlag(state);
        }
    }

    preventDefault(): void {
        setCanceledFlag(eventState(this));
    }

    get defaultPrevented(): boolean {
        return eventState(this).canceled;
    }

    get composed(): boolean {
        return eventState(this).composed;
    }

    get timeStamp(): number {
        return eventState(this).timeStamp;
    }

    initEvent(type: unknown, bubbles: unknown = undefined, cancelable: unknown = undefined): void {
        const state = eventState(this);

        algorithms().initEvent(state, arguments.length, type, bubbles, cancelable);
    }

    declare readonly NONE: number;
    declare readonly CAPTURING_PHASE: number;
    declare readonly AT_TARGET: number;
    declare readonly BUBBLING_PHASE: number;
    declare readonly isTrusted: boolean;
}

// `isTrusted` is [LegacyUnforgeable], so every event has it as an own property. All events
// share one getter.
const isTrustedDescriptor = ObjectFreeze({
    __proto__: null,
    get: ObjectGetOwnPropertyDescriptor(
        {
            get isTrusted(): boolean {
                return eventState(this).isTrusted;
            },
        },
        'isTrusted',
    ).get,
    set: undefined,
    enumerable: true,
    configurable: false,
} as PropertyDescriptor);

// https://html.spec.whatwg.org/multipage/comms.html#messageevent
export class MessageEvent extends Event {
    #data: unknown;
    #origin: string;
    #lastEventId: string;
    #source: unknown;
    #ports: readonly unknown[];

    constructor(type: unknown, init: any = undefined) {
        const state = algorithms().constructMessageEvent(arguments.length, type, init);
        super(INTERNAL, state);
        this.#data = state.data;
        this.#origin = state.origin;
        this.#lastEventId = state.lastEventId;
        this.#source = state.source;
        this.#ports = ObjectFreeze(ArrayPrototypeSlice(state.ports));
    }

    get data() {
        return this.#data;
    }
    get origin() {
        return this.#origin;
    }
    get lastEventId() {
        return this.#lastEventId;
    }
    get source() {
        return this.#source;
    }
    get ports() {
        return this.#ports;
    }
}

export class CustomEvent extends Event {
    #state: CustomEventState;

    constructor(type: unknown, eventInitDict: unknown = undefined) {
        const state = algorithms().constructCustomEvent(arguments.length, type, eventInitDict);

        super(INTERNAL, state);
        this.#state = state;
    }

    static {
        customEventState = (value) => {
            if (!isObject(value) || !(#state in value)) {
                throw illegalInvocation('CustomEvent');
            }

            return (value as CustomEvent).#state;
        };
    }

    get detail(): unknown {
        return customEventState(this).detail;
    }

    initCustomEvent(
        type: unknown,
        bubbles: unknown = undefined,
        cancelable: unknown = undefined,
        detail: unknown = null,
    ): void {
        const state = customEventState(this);

        algorithms().initCustomEvent(state, arguments.length, type, bubbles, cancelable, detail);
    }
}

// https://xhr.spec.whatwg.org/#interface-progressevent
export class ProgressEvent extends Event {
    #state: ProgressEventState;

    constructor(type: unknown, eventInitDict: unknown = undefined) {
        const state = algorithms().constructProgressEvent(arguments.length, type, eventInitDict);

        super(INTERNAL, state);
        this.#state = state;
    }

    get lengthComputable(): boolean {
        return this.#state.lengthComputable;
    }

    get loaded(): number {
        return this.#state.loaded;
    }

    get total(): number {
        return this.#state.total;
    }
}

// https://dom.spec.whatwg.org/#interface-eventtarget
export class EventTarget {
    #state: TargetState = { listeners: null, handlers: null };

    constructor() {}

    static {
        isEventTarget = (value): value is EventTarget =>
            isObject(value) && (#state in value || value === globalEventTarget);
        targetState = (value) => {
            if (globalTargetState !== undefined && value === globalEventTarget)
                return globalTargetState;
            if (!isEventTarget(value)) {
                throw illegalInvocation('EventTarget');
            }

            return value.#state;
        };
    }

    addEventListener(type: unknown, callback: unknown, options: unknown = undefined): void {
        const state = targetState(this);

        algorithms().addEventListener(this, state, arguments.length, type, callback, options);
    }

    removeEventListener(type: unknown, callback: unknown, options: unknown = undefined): void {
        const state = targetState(this);

        algorithms().removeEventListener(this, state, arguments.length, type, callback, options);
    }

    dispatchEvent(event: Event): boolean {
        const state = targetState(this);

        return algorithms().dispatchEvent(this, state, arguments.length, event);
    }
}

// https://dom.spec.whatwg.org/#interface-AbortSignal
export class AbortSignal extends EventTarget {
    #state: SignalState = {
        aborted: false,
        reason: undefined,
        algorithms: null,
        dependent: false,
        sources: null,
        dependents: null,
        pruneDependentsAt: 16,
        retained: null,
        isRetained: false,
    };

    constructor() {
        checkInternalConstruction();
        super();
    }

    static {
        isAbortSignal = (value): value is AbortSignal => isObject(value) && #state in value;
        signalState = (value) => {
            if (!isAbortSignal(value)) {
                throw illegalInvocation('AbortSignal');
            }

            return value.#state;
        };
        createAbortSignal = () => constructInternally(AbortSignal);
    }

    // https://dom.spec.whatwg.org/#dom-abortsignal-abort
    static abort(reason: unknown = undefined): AbortSignal {
        const signal = createAbortSignal();
        const state = signal.#state;

        state.aborted = true;
        state.reason = reason === undefined ? abortErrorReason() : reason;

        return signal;
    }

    static timeout(milliseconds: unknown): AbortSignal {
        return algorithms().timeoutSignal(arguments.length, milliseconds);
    }

    static any(signals: unknown): AbortSignal {
        return algorithms().anySignal(arguments.length, signals);
    }

    get aborted(): boolean {
        return signalState(this).aborted;
    }

    get reason(): unknown {
        return signalState(this).reason;
    }

    // https://dom.spec.whatwg.org/#dom-abortsignal-throwifaborted
    throwIfAborted(): void {
        const state = signalState(this);

        if (state.aborted) {
            throw state.reason;
        }
    }

    get onabort(): object | null {
        signalState(this);

        return algorithms().getEventHandler(this, 'abort');
    }

    set onabort(value: unknown) {
        signalState(this);
        algorithms().setEventHandler(this, 'abort', value);
    }
}

// https://dom.spec.whatwg.org/#interface-abortcontroller
export class AbortController {
    #signal: AbortSignal;

    constructor() {
        this.#signal = createAbortSignal();
    }

    static {
        abortControllerSignal = (value) => {
            if (!isObject(value) || !(#signal in value)) {
                throw illegalInvocation('AbortController');
            }

            return (value as AbortController).#signal;
        };
    }

    get signal(): AbortSignal {
        return abortControllerSignal(this);
    }

    // https://dom.spec.whatwg.org/#dom-abortcontroller-abort
    abort(reason: unknown = undefined): void {
        const signal = abortControllerSignal(this);

        algorithms().signalAbort(signal, reason);
    }
}

function defineProperties(target: object, names: readonly string[], values: readonly number[]) {
    for (let index = 0; index < names.length; index++) {
        ObjectDefineProperty(target, names[index], {
            __proto__: null,
            value: values[index],
            writable: false,
            enumerable: true,
            configurable: false,
        } as PropertyDescriptor);
    }
}

const phaseNames = ['NONE', 'CAPTURING_PHASE', 'AT_TARGET', 'BUBBLING_PHASE'];
const phases = [NONE, CAPTURING_PHASE, AT_TARGET, BUBBLING_PHASE];

defineProperties(Event, phaseNames, phases);
defineProperties(Event.prototype, phaseNames, phases);
defineInterface(Event.prototype, 'Event', [
    'type',
    'target',
    'srcElement',
    'currentTarget',
    'composedPath',
    'eventPhase',
    'stopPropagation',
    'cancelBubble',
    'stopImmediatePropagation',
    'bubbles',
    'cancelable',
    'returnValue',
    'preventDefault',
    'defaultPrevented',
    'composed',
    'timeStamp',
    'initEvent',
]);
defineInterface(CustomEvent.prototype, 'CustomEvent', ['detail', 'initCustomEvent']);
defineInterface(ProgressEvent.prototype, 'ProgressEvent', ['lengthComputable', 'loaded', 'total']);
defineInterface(MessageEvent.prototype, 'MessageEvent', [
    'data',
    'origin',
    'lastEventId',
    'source',
    'ports',
]);
defineInterface(EventTarget.prototype, 'EventTarget', [
    'addEventListener',
    'removeEventListener',
    'dispatchEvent',
]);
defineInterface(AbortSignal.prototype, 'AbortSignal', [
    'aborted',
    'reason',
    'throwIfAborted',
    'onabort',
]);
defineInterface(AbortController.prototype, 'AbortController', ['signal', 'abort']);

// Static operations are enumerable too. Their other attributes stay as defined.
const staticOperations = ['abort', 'timeout', 'any'];

for (let index = 0; index < staticOperations.length; index++) {
    ObjectDefineProperty(AbortSignal, staticOperations[index], {
        __proto__: null,
        enumerable: true,
    } as PropertyDescriptor);
}
