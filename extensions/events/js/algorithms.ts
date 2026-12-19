// The algorithms behind the event and abort interfaces of the DOM Standard:
// https://dom.spec.whatwg.org/#events
// https://dom.spec.whatwg.org/#aborting-ongoing-activities
//
// Interface members load this module on first use, after user code has run, so its
// top-level code uses only primordials. There is no node tree, so the path of an event
// holds only its target and no target has a parent.
//
// The named exports are private to Tuki. Extensions that implement Fetch, Streams, or other
// event targets use them to fire events and to follow or signal abort.
import { eventTimeStamp, scheduleUnreferencedTimeout } from 'tuki:events/ops';
import { queueMicrotask } from 'tuki:core/microtasks';
import { primordials } from 'tuki:core/primordials';
import { requiredArguments, isObject } from 'tuki:webidl/interfaces';
import {
    createDictionaryConverter,
    ENFORCE_RANGE,
    toBoolean,
    toDOMString,
    toSequence,
    toUSVString,
    toUnsignedLongLong,
} from 'tuki:webidl/conversions';
import {
    AT_TARGET,
    INTERNAL,
    NONE,
    Event,
    abortErrorReason,
    createAbortSignal,
    eventState,
    isAbortSignal,
    isEvent,
    isEventTarget,
    setCanceledFlag,
    signalState,
    targetState,
} from 'tuki:events/interfaces';
import type {
    AbortSignal,
    CustomEventState,
    EventHandler,
    EventState,
    ProgressEventState,
    EventTarget,
    Listener,
    TargetState,
} from 'tuki:events/interfaces';

interface EventInit {
    readonly bubbles: boolean;
    readonly cancelable: boolean;
    readonly composed: boolean;
}

interface CustomEventInit extends EventInit {
    readonly detail: unknown;
}

interface ProgressEventInit extends EventInit {
    readonly lengthComputable: boolean;
    readonly loaded: number;
    readonly total: number;
}

interface MessageEventInit extends EventInit {
    readonly data: unknown;
    readonly origin: string;
    readonly lastEventId: string;
    readonly source: unknown;
    readonly ports: unknown[];
}

export interface MessageEventState extends EventState {
    data: unknown;
    origin: string;
    lastEventId: string;
    source: unknown;
    ports: unknown[];
}

interface EventListenerOptions {
    readonly capture: boolean;
}

interface AddEventListenerOptions extends EventListenerOptions {
    readonly once: boolean;
    readonly passive?: boolean;
    readonly signal?: AbortSignal;
}

const {
    DOMException,
    Map,
    MathMin,
    ObjectFreeze,
    ReflectApply,
    Set,
    TypeError,
    WeakRef,
    ArrayPrototypeIndexOf,
    ArrayPrototypeSlice,
    ArrayPrototypeSplice,
    MapPrototypeGet,
    MapPrototypeSet,
    SetPrototypeAdd,
    SetPrototypeDelete,
    WeakRefPrototypeDeref,
} = primordials;

// Timers take 32-bit delays, so longer timeouts wait in several steps.
const MAX_TIMER_DELAY = 0xffffffff;

function toAbortSignal(value: unknown, context: string): AbortSignal {
    if (!isAbortSignal(value)) {
        throw new TypeError(`${context} is not of type 'AbortSignal'.`);
    }

    return value;
}

const toEventInit = createDictionaryConverter<EventInit>('EventInit', [
    { key: 'bubbles', converter: toBoolean, defaultValue: false },
    { key: 'cancelable', converter: toBoolean, defaultValue: false },
    { key: 'composed', converter: toBoolean, defaultValue: false },
]);

const toCustomEventInit = createDictionaryConverter<CustomEventInit>(
    'CustomEventInit',
    [{ key: 'detail', converter: (value: unknown) => value, defaultValue: null }],
    toEventInit,
);

const toProgressEventInit = createDictionaryConverter<ProgressEventInit>(
    'ProgressEventInit',
    [
        { key: 'lengthComputable', converter: toBoolean, defaultValue: false },
        { key: 'loaded', converter: toUnsignedLongLong, defaultValue: 0 },
        { key: 'total', converter: toUnsignedLongLong, defaultValue: 0 },
    ],
    toEventInit,
);

const toMessageEventInit = createDictionaryConverter<MessageEventInit>(
    'MessageEventInit',
    [
        { key: 'data', converter: (value: unknown) => value, defaultValue: null },
        { key: 'origin', converter: toUSVString, defaultValue: '' },
        { key: 'lastEventId', converter: toDOMString, defaultValue: '' },
        { key: 'source', converter: (value: unknown) => value, defaultValue: null },
        {
            key: 'ports',
            converter: (value, context) => toSequence(value, (port) => port, context),
            defaultValue: [],
        },
    ],
    toEventInit,
);

const toEventListenerOptions = createDictionaryConverter<EventListenerOptions>(
    'EventListenerOptions',
    [{ key: 'capture', converter: toBoolean, defaultValue: false }],
);

const toAddEventListenerOptions = createDictionaryConverter<AddEventListenerOptions>(
    'AddEventListenerOptions',
    [
        { key: 'once', converter: toBoolean, defaultValue: false },
        { key: 'passive', converter: toBoolean },
        { key: 'signal', converter: toAbortSignal },
    ],
    toEventListenerOptions,
);

// https://dom.spec.whatwg.org/#inner-event-creation-steps
function createEventState(type: string, init: EventInit): EventState {
    return {
        type,
        target: null,
        currentTarget: null,
        pathTarget: null,
        eventPhase: NONE,
        bubbles: init.bubbles,
        cancelable: init.cancelable,
        composed: init.composed,
        isTrusted: false,
        timeStamp: eventTimeStamp(),
        initialized: true,
        dispatching: false,
        stopPropagation: false,
        stopImmediatePropagation: false,
        canceled: false,
        inPassiveListener: false,
    };
}

// https://dom.spec.whatwg.org/#dom-event-event
function constructEvent(argumentCount: number, type: unknown, eventInitDict: unknown): EventState {
    const context = "Failed to construct 'Event'";

    requiredArguments(argumentCount, 1, context);

    const name = toDOMString(type, `${context}: parameter 1`);
    const init = toEventInit(eventInitDict, `${context}: parameter 2`);

    return createEventState(name, init);
}

function constructCustomEvent(
    argumentCount: number,
    type: unknown,
    eventInitDict: unknown,
): CustomEventState {
    const context = "Failed to construct 'CustomEvent'";

    requiredArguments(argumentCount, 1, context);

    const name = toDOMString(type, `${context}: parameter 1`);
    const init = toCustomEventInit(eventInitDict, `${context}: parameter 2`);
    const state = createEventState(name, init) as CustomEventState;

    state.detail = init.detail;

    return state;
}

// https://xhr.spec.whatwg.org/#dom-progressevent-progressevent
function constructProgressEvent(
    argumentCount: number,
    type: unknown,
    eventInitDict: unknown,
): ProgressEventState {
    const context = "Failed to construct 'ProgressEvent'";

    requiredArguments(argumentCount, 1, context);

    const name = toDOMString(type, `${context}: parameter 1`);
    const init = toProgressEventInit(eventInitDict, `${context}: parameter 2`);
    const state = createEventState(name, init) as ProgressEventState;

    state.lengthComputable = init.lengthComputable;
    state.loaded = init.loaded;
    state.total = init.total;

    return state;
}

// https://html.spec.whatwg.org/multipage/comms.html#dom-messageevent
function constructMessageEvent(
    argumentCount: number,
    type: unknown,
    eventInitDict: unknown,
): MessageEventState {
    const context = "Failed to construct 'MessageEvent'";
    requiredArguments(argumentCount, 1, context);

    const name = toDOMString(type, `${context}: parameter 1`);
    const init = toMessageEventInit(eventInitDict, `${context}: parameter 2`);
    const state = createEventState(name, init) as MessageEventState;
    state.data = init.data;
    state.origin = init.origin;
    state.lastEventId = init.lastEventId;
    state.source = init.source;
    state.ports = init.ports;

    return state;
}

// https://dom.spec.whatwg.org/#concept-event-initialize
function initializeEvent(state: EventState, type: string, bubbles: boolean, cancelable: boolean) {
    state.initialized = true;
    state.stopPropagation = false;
    state.stopImmediatePropagation = false;
    state.canceled = false;
    state.isTrusted = false;
    state.target = null;
    state.type = type;
    state.bubbles = bubbles;
    state.cancelable = cancelable;
}

// https://dom.spec.whatwg.org/#dom-event-initevent
function initEvent(
    state: EventState,
    argumentCount: number,
    type: unknown,
    bubbles: unknown,
    cancelable: unknown,
): void {
    const context = "Failed to execute 'initEvent' on 'Event'";

    requiredArguments(argumentCount, 1, context);

    const name = toDOMString(type, `${context}: parameter 1`);
    const bubblesValue = toBoolean(bubbles);
    const cancelableValue = toBoolean(cancelable);

    if (!state.dispatching) {
        initializeEvent(state, name, bubblesValue, cancelableValue);
    }
}

// https://dom.spec.whatwg.org/#dom-customevent-initcustomevent
function initCustomEvent(
    state: CustomEventState,
    argumentCount: number,
    type: unknown,
    bubbles: unknown,
    cancelable: unknown,
    detail: unknown,
): void {
    const context = "Failed to execute 'initCustomEvent' on 'CustomEvent'";

    requiredArguments(argumentCount, 1, context);

    const name = toDOMString(type, `${context}: parameter 1`);
    const bubblesValue = toBoolean(bubbles);
    const cancelableValue = toBoolean(cancelable);

    if (!state.dispatching) {
        initializeEvent(state, name, bubblesValue, cancelableValue);
        state.detail = detail === undefined ? null : detail;
    }
}

// https://dom.spec.whatwg.org/#concept-event-dispatch
//
// The path holds one struct for the target, so both passes run at the target: capture
// listeners first, then the others.
function dispatch(event: Event, record: EventState, target: EventTarget, state: TargetState) {
    record.dispatching = true;
    record.pathTarget = target;

    record.eventPhase = AT_TARGET;
    invoke(event, record, target, state, true);

    record.eventPhase = AT_TARGET;
    invoke(event, record, target, state, false);

    record.eventPhase = NONE;
    record.currentTarget = null;
    record.pathTarget = null;
    record.dispatching = false;
    record.stopPropagation = false;
    record.stopImmediatePropagation = false;

    return !record.canceled;
}

// https://dom.spec.whatwg.org/#concept-event-listener-invoke
function invoke(
    event: Event,
    record: EventState,
    target: EventTarget,
    state: TargetState,
    capturing: boolean,
): void {
    record.target = target;

    const stoppedAtStart = record.stopPropagation;

    record.currentTarget = target;

    // A copy, so listeners added during the dispatch do not run in it.
    const listeners = listenersOf(state, record.type, capturing);

    if (listeners === undefined) {
        return;
    }

    // https://dom.spec.whatwg.org/#concept-event-listener-inner-invoke
    for (let index = 0; index < listeners.length; index++) {
        const listener = listeners[index];

        if (listener.removed || listener.capture !== capturing) {
            continue;
        }

        if (
            (stoppedAtStart || record.stopImmediatePropagation) &&
            !listener.resistStopImmediatePropagation
        ) {
            continue;
        }

        if (listener.once) {
            removeListener(target, state, listener);
        }

        if (listener.passive) {
            record.inPassiveListener = true;
        }

        try {
            callListener(listener.callback, event, target);
        } catch (error) {
            reportException(error);
        }

        record.inPassiveListener = false;
    }
}

// https://webidl.spec.whatwg.org/#call-a-user-objects-operation
function callListener(callback: object, event: Event, currentTarget: EventTarget): void {
    if (typeof callback === 'function') {
        ReflectApply(callback, currentTarget, [event]);

        return;
    }

    const handleEvent = (callback as { handleEvent?: unknown }).handleEvent;

    if (typeof handleEvent !== 'function') {
        throw new TypeError("The listener's 'handleEvent' property is not a function.");
    }

    ReflectApply(handleEvent, callback, [event]);
}

// Returns a copy of the listeners for a pass, or undefined when no listener would run in
// it. Skipping the copy for an empty pass is not observable.
function listenersOf(state: TargetState, type: string, capture: boolean): Listener[] | undefined {
    const list = state.listeners === null ? undefined : MapPrototypeGet(state.listeners, type);

    if (list === undefined) {
        return undefined;
    }

    for (let index = 0; index < list.length; index++) {
        if (list[index].capture === capture) {
            return ArrayPrototypeSlice(list);
        }
    }

    return undefined;
}

function hasListeners(state: TargetState, type: string): boolean {
    const list = state.listeners === null ? undefined : MapPrototypeGet(state.listeners, type);

    return list !== undefined && list.length > 0;
}

function findListener(
    state: TargetState,
    type: string,
    callback: object,
    capture: boolean,
): Listener | undefined {
    const list = state.listeners === null ? undefined : MapPrototypeGet(state.listeners, type);

    if (list === undefined) {
        return undefined;
    }

    for (let index = 0; index < list.length; index++) {
        const listener = list[index];

        if (listener.callback === callback && listener.capture === capture) {
            return listener;
        }
    }

    return undefined;
}

// https://dom.spec.whatwg.org/#add-an-event-listener
function addListener(target: EventTarget, state: TargetState, listener: Listener): void {
    const { signal } = listener;

    if (signal !== null && signalState(signal).aborted) {
        return;
    }

    if (findListener(state, listener.type, listener.callback, listener.capture)) {
        return;
    }

    state.listeners ??= new Map();

    let list = MapPrototypeGet(state.listeners, listener.type);

    if (list === undefined) {
        list = [];
        MapPrototypeSet(state.listeners, listener.type, list);
    }

    list[list.length] = listener;

    if (signal !== null) {
        listener.abortAlgorithm = () => removeListener(target, state, listener);
        addAbortAlgorithm(signal, listener.abortAlgorithm);
    }

    if (listener.type === 'abort' && isAbortSignal(target)) {
        updateRetention(target);
    }
}

// https://dom.spec.whatwg.org/#remove-an-event-listener
function removeListener(target: EventTarget, state: TargetState, listener: Listener): void {
    listener.removed = true;

    const list = MapPrototypeGet(state.listeners!, listener.type)!;
    const index = ArrayPrototypeIndexOf(list, listener);

    if (index !== -1) {
        ArrayPrototypeSplice(list, index, 1);
    }

    // The specification leaves the abort algorithm on the signal, where it would do nothing.
    // Removing it keeps long-lived signals from accumulating them.
    if (listener.signal !== null && listener.abortAlgorithm !== null) {
        removeAbortAlgorithm(listener.signal, listener.abortAlgorithm);
        listener.abortAlgorithm = null;
    }

    if (listener.type === 'abort' && isAbortSignal(target)) {
        updateRetention(target);
    }
}

// `EventListener?`: a callback interface accepts any object, including functions.
function toEventListener(value: unknown, context: string): object | null {
    if (value === undefined || value === null) {
        return null;
    }

    if (!isObject(value)) {
        throw new TypeError(`${context} is not of type 'EventListener'.`);
    }

    return value;
}

// https://dom.spec.whatwg.org/#dom-eventtarget-addeventlistener
function addEventListener(
    target: EventTarget,
    state: TargetState,
    argumentCount: number,
    type: unknown,
    callback: unknown,
    options: unknown,
): void {
    const context = "Failed to execute 'addEventListener' on 'EventTarget'";

    requiredArguments(argumentCount, 2, context);

    const name = toDOMString(type, `${context}: parameter 1`);
    const listenerCallback = toEventListener(callback, `${context}: parameter 2`);

    // `(AddEventListenerOptions or boolean)`: objects, undefined, and null convert to the
    // dictionary, and other values to a boolean.
    let capture: boolean;
    let once = false;
    let passive = false;
    let signal: AbortSignal | null = null;

    if (options === undefined || options === null || isObject(options)) {
        const dictionary = toAddEventListenerOptions(options, `${context}: parameter 3`);

        capture = dictionary.capture;
        once = dictionary.once;
        passive = dictionary.passive ?? false;
        signal = dictionary.signal ?? null;
    } else {
        capture = toBoolean(options);
    }

    if (listenerCallback === null) {
        return;
    }

    addListener(target, state, {
        type: name,
        callback: listenerCallback,
        capture,
        passive,
        once,
        signal,
        removed: false,
        abortAlgorithm: null,
        resistStopImmediatePropagation: false,
    });
}

// https://dom.spec.whatwg.org/#dom-eventtarget-removeeventlistener
function removeEventListener(
    target: EventTarget,
    state: TargetState,
    argumentCount: number,
    type: unknown,
    callback: unknown,
    options: unknown,
): void {
    const context = "Failed to execute 'removeEventListener' on 'EventTarget'";

    requiredArguments(argumentCount, 2, context);

    const name = toDOMString(type, `${context}: parameter 1`);
    const listenerCallback = toEventListener(callback, `${context}: parameter 2`);
    let capture: boolean;

    if (options === undefined || options === null || isObject(options)) {
        capture = toEventListenerOptions(options, `${context}: parameter 3`).capture;
    } else {
        capture = toBoolean(options);
    }

    if (listenerCallback === null) {
        return;
    }

    const listener = findListener(state, name, listenerCallback, capture);

    if (listener !== undefined) {
        removeListener(target, state, listener);
    }
}

// https://dom.spec.whatwg.org/#dom-eventtarget-dispatchevent
function dispatchEvent(
    target: EventTarget,
    state: TargetState,
    argumentCount: number,
    event: unknown,
): boolean {
    const context = "Failed to execute 'dispatchEvent' on 'EventTarget'";

    requiredArguments(argumentCount, 1, context);

    if (!isEvent(event)) {
        throw new TypeError(`${context}: parameter 1 is not of type 'Event'.`);
    }

    const record = eventState(event);

    if (record.dispatching || !record.initialized) {
        throw new DOMException(
            `${context}: The event is already being dispatched.`,
            'InvalidStateError',
        );
    }

    record.isTrusted = false;

    return dispatch(event, record, target, state);
}

// https://dom.spec.whatwg.org/#concept-event-fire
//
// Fires a trusted `Event` that does not bubble and cannot be canceled. Returns false when a
// listener canceled it.
export function fireEvent(target: EventTarget, type: string): boolean {
    const record = createEventState(type, { bubbles: false, cancelable: false, composed: false });

    record.isTrusted = true;

    return dispatch(new Event(INTERNAL, record), record, target, targetState(target));
}

// Dispatch a host-created specialized event (such as a MessageEvent).
export function fireTrustedEvent(target: EventTarget, event: Event): boolean {
    const record = eventState(event);
    record.isTrusted = true;
    return dispatch(event, record, target, targetState(target));
}

// https://html.spec.whatwg.org/multipage/webappapis.html#report-the-exception
//
// The exception is thrown again from a microtask, so it becomes an uncaught exception of
// the runtime after the dispatch has finished, as in Node.js.
export function reportException(error: unknown): void {
    queueMicrotask(() => {
        throw error;
    });
}

function eventHandlerOf(target: EventTarget, type: string): EventHandler {
    const state = targetState(target);

    state.handlers ??= new Map();

    let handler = MapPrototypeGet(state.handlers, type);

    if (handler === undefined) {
        handler = { value: null, listener: null };
        MapPrototypeSet(state.handlers, type, handler);
    }

    return handler;
}

// Event handler attributes, such as `AbortSignal.prototype.onabort`:
// https://html.spec.whatwg.org/multipage/webappapis.html#event-handler-idl-attributes
export function getEventHandler(target: EventTarget, type: string): object | null {
    const handlers = targetState(target).handlers;
    const handler = handlers === null ? undefined : MapPrototypeGet(handlers, type);

    return handler === undefined ? null : handler.value;
}

export function setEventHandler(target: EventTarget, type: string, value: unknown): void {
    const handler = eventHandlerOf(target, type);
    const state = targetState(target);

    // `[LegacyTreatNonObjectAsNull]`: values that are not objects remove the handler.
    if (!isObject(value)) {
        // https://html.spec.whatwg.org/multipage/webappapis.html#deactivate-an-event-handler
        handler.value = null;

        if (handler.listener !== null) {
            removeListener(target, state, handler.listener);
            handler.listener = null;
        }

        return;
    }

    handler.value = value;

    // https://html.spec.whatwg.org/multipage/webappapis.html#activate-an-event-handler
    if (handler.listener !== null) {
        return;
    }

    // https://html.spec.whatwg.org/multipage/webappapis.html#the-event-handler-processing-algorithm
    const callback = function (this: EventTarget, event: Event): void {
        const handlerCallback = handler.value;

        // A handler that is an object without [[Call]] does nothing when invoked.
        if (typeof handlerCallback !== 'function') {
            return;
        }

        const result = ReflectApply(handlerCallback, this, [event]);

        if (result === false) {
            setCanceledFlag(eventState(event));
        }
    };

    handler.listener = {
        type,
        callback,
        capture: false,
        passive: false,
        once: false,
        signal: null,
        removed: false,
        abortAlgorithm: null,
        resistStopImmediatePropagation: false,
    };
    addListener(target, state, handler.listener);
}

export function isAborted(signal: AbortSignal): boolean {
    return signalState(signal).aborted;
}

export function abortReason(signal: AbortSignal): unknown {
    return signalState(signal).reason;
}

// https://dom.spec.whatwg.org/#abortsignal-signal-abort
export function signalAbort(signal: AbortSignal, reason: unknown): void {
    const state = signalState(signal);

    if (state.aborted) {
        return;
    }

    state.aborted = true;
    state.reason = reason === undefined ? abortErrorReason() : reason;

    const dependentsToAbort: AbortSignal[] = [];
    const dependents = state.dependents;

    if (dependents !== null) {
        for (let index = 0; index < dependents.length; index++) {
            const dependent = WeakRefPrototypeDeref(dependents[index]);

            if (dependent === undefined) {
                continue;
            }

            const dependentState = signalState(dependent);

            if (!dependentState.aborted) {
                dependentState.aborted = true;
                dependentState.reason = state.reason;
                dependentsToAbort[dependentsToAbort.length] = dependent;
            }
        }
    }

    // An aborted signal cannot abort again, and `AbortSignal.any()` returns early for
    // aborted signals, so it no longer needs its dependents.
    state.dependents = null;
    state.retained = null;

    runAbortSteps(signal);

    for (let index = 0; index < dependentsToAbort.length; index++) {
        runAbortSteps(dependentsToAbort[index]);
    }
}

// https://dom.spec.whatwg.org/#run-the-abort-steps
function runAbortSteps(signal: AbortSignal): void {
    const state = signalState(signal);
    const algorithms = state.algorithms;

    state.algorithms = null;
    updateRetention(signal);
    state.sources = null;

    if (algorithms !== null) {
        for (let index = 0; index < algorithms.length; index++) {
            algorithms[index]();
        }
    }

    fireEvent(signal, 'abort');
}

// https://dom.spec.whatwg.org/#abortsignal-add
export function addAbortAlgorithm(signal: AbortSignal, algorithm: () => void): void {
    const state = signalState(signal);

    if (state.aborted) {
        return;
    }

    state.algorithms ??= [];
    state.algorithms[state.algorithms.length] = algorithm;
    updateRetention(signal);
}

// https://dom.spec.whatwg.org/#abortsignal-remove
export function removeAbortAlgorithm(signal: AbortSignal, algorithm: () => void): void {
    const algorithms = signalState(signal).algorithms;

    if (algorithms === null) {
        return;
    }

    const index = ArrayPrototypeIndexOf(algorithms, algorithm);

    if (index !== -1) {
        ArrayPrototypeSplice(algorithms, index, 1);
        updateRetention(signal);
    }
}

// https://dom.spec.whatwg.org/#create-a-dependent-abort-signal
export function createDependentAbortSignal(signals: readonly AbortSignal[]): AbortSignal {
    const result = createAbortSignal();
    const resultState = signalState(result);

    for (let index = 0; index < signals.length; index++) {
        const state = signalState(signals[index]);

        if (state.aborted) {
            resultState.aborted = true;
            resultState.reason = state.reason;

            return result;
        }
    }

    resultState.dependent = true;
    resultState.sources = [];

    for (let index = 0; index < signals.length; index++) {
        const signal = signals[index];
        const state = signalState(signal);

        if (!state.dependent) {
            linkSource(result, signal);
            continue;
        }

        const sources = state.sources!;

        for (let source = 0; source < sources.length; source++) {
            linkSource(result, sources[source]);
        }
    }

    return result;
}

function linkSource(dependent: AbortSignal, source: AbortSignal): void {
    const sources = signalState(dependent).sources!;

    if (ArrayPrototypeIndexOf(sources, source) !== -1) {
        return;
    }

    sources[sources.length] = source;

    const sourceState = signalState(source);

    sourceState.dependents ??= [];

    if (sourceState.dependents.length >= sourceState.pruneDependentsAt) {
        pruneDependents(sourceState);
    }

    sourceState.dependents[sourceState.dependents.length] = new WeakRef(dependent);
}

// Drop references to collected dependents. The threshold doubles with the live count, so
// pruning takes amortized constant time per dependent.
function pruneDependents(state: {
    dependents: WeakRef<AbortSignal>[] | null;
    pruneDependentsAt: number;
}) {
    const dependents = state.dependents!;
    const live: WeakRef<AbortSignal>[] = [];

    for (let index = 0; index < dependents.length; index++) {
        if (WeakRefPrototypeDeref(dependents[index]) !== undefined) {
            live[live.length] = dependents[index];
        }
    }

    state.dependents = live;
    state.pruneDependentsAt = live.length < 8 ? 16 : live.length * 2;
}

// A dependent signal must not be collected while it can still abort and has abort
// listeners or algorithms. Its sources hold it strongly while that is true.
function updateRetention(signal: AbortSignal): void {
    const state = signalState(signal);

    if (!state.dependent || state.sources === null) {
        return;
    }

    const needed =
        !state.aborted &&
        ((state.algorithms !== null && state.algorithms.length > 0) ||
            hasListeners(targetState(signal), 'abort'));

    if (needed === state.isRetained) {
        return;
    }

    state.isRetained = needed;

    const sources = state.sources;

    for (let index = 0; index < sources.length; index++) {
        const sourceState = signalState(sources[index]);

        if (needed) {
            sourceState.retained ??= new Set();
            SetPrototypeAdd(sourceState.retained, signal);
        } else if (sourceState.retained !== null) {
            SetPrototypeDelete(sourceState.retained, signal);
        }
    }
}

// https://dom.spec.whatwg.org/#dom-abortsignal-timeout
function timeoutSignal(argumentCount: number, milliseconds: unknown): AbortSignal {
    const context = "Failed to execute 'timeout' on 'AbortSignal'";

    requiredArguments(argumentCount, 1, context);

    let remaining = toUnsignedLongLong(milliseconds, `${context}: parameter 1`, ENFORCE_RANGE);
    const signal = createAbortSignal();

    // The timer does not keep the runtime alive, as in Node.js. It fires only while other
    // work keeps the event loop running.
    const wait = (): void => {
        const delay = MathMin(remaining, MAX_TIMER_DELAY);

        remaining -= delay;
        scheduleUnreferencedTimeout(expire, delay);
    };

    const expire = (): void => {
        if (remaining > 0) {
            wait();

            return;
        }

        signalAbort(signal, new DOMException('signal timed out', 'TimeoutError'));
    };

    wait();

    return signal;
}

// https://dom.spec.whatwg.org/#dom-abortsignal-any
function anySignal(argumentCount: number, signals: unknown): AbortSignal {
    const context = "Failed to execute 'any' on 'AbortSignal'";

    requiredArguments(argumentCount, 1, context);

    return createDependentAbortSignal(
        toSequence(signals, toAbortSignal, `${context}: parameter 1`),
    );
}

// The members that the interfaces call.
export const algorithms = ObjectFreeze({
    constructEvent,
    constructCustomEvent,
    constructProgressEvent,
    constructMessageEvent,
    initEvent,
    initCustomEvent,
    addEventListener,
    removeEventListener,
    dispatchEvent,
    getEventHandler,
    setEventHandler,
    signalAbort,
    timeoutSignal,
    anySignal,
});

// Node's addAbortListener uses a private listener flag to survive
// stopImmediatePropagation() on the AbortSignal. Keep the flag out of public
// EventTarget options.
export function addAbortListenerToSignal(target: EventTarget, callback: object): void {
    const state = targetState(target);

    addListener(target, state, {
        type: 'abort',
        callback,
        capture: false,
        passive: false,
        once: true,
        signal: null,
        removed: false,
        abortAlgorithm: null,
        resistStopImmediatePropagation: true,
    });
}

export function removeAbortListenerFromSignal(target: EventTarget, callback: object): void {
    const state = targetState(target);
    const listener = findListener(state, 'abort', callback, false);
    if (listener !== undefined) removeListener(target, state, listener);
}

export { isEvent, isEventTarget, isAbortSignal, createAbortSignal };
