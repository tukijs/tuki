import { primordials } from 'tuki:core/primordials';
import { lazyModule } from 'tuki:core/lazy';
import { queueMicrotask } from 'tuki:core/microtasks';
import { EventTarget } from 'tuki:events/interfaces';
import { defineInterface, requiredArguments } from 'tuki:webidl/interfaces';
import { performanceNow, performanceTimeOrigin, cloneDetail } from 'tuki:performance/ops';

const {
    ArrayPrototypePush,
    ArrayPrototypeSlice,
    ArrayPrototypeFilter,
    ArrayPrototypeSort,
    ArrayPrototypeIncludes,
    Set,
    SetPrototypeAdd,
    SetPrototypeDelete,
    SetPrototypeValues,
    SetIteratorPrototypeNext,
    ObjectFreeze,
    ReflectApply,
    TypeError,
    DOMException,
    NumberIsFinite,
    String: StringCtor,
} = primordials;

const internal = {};
const origin = performanceTimeOrigin();
let timeline: PerformanceEntry[] = [];

type Conversions = typeof import('tuki:webidl/conversions');
type DictionaryConverter<T> = import('tuki:webidl/conversions').DictionaryConverter<T>;

const loadConversions = lazyModule<Conversions>('tuki:webidl/conversions');
let toMarkOptions: DictionaryConverter<MarkOptions> | undefined;
let toMeasureOptions: DictionaryConverter<MeasureOptions> | undefined;
let toObserverOptions: DictionaryConverter<ObserverOptions> | undefined;

function markOptionsConverter(): DictionaryConverter<MarkOptions> {
    if (toMarkOptions === undefined) {
        const { createDictionaryConverter, toDouble } = loadConversions();
        toMarkOptions = createDictionaryConverter<MarkOptions>('PerformanceMarkOptions', [
            { key: 'detail', converter: (value) => value, defaultValue: null },
            { key: 'startTime', converter: toDouble },
        ]);
    }

    return toMarkOptions;
}

function measureOptionsConverter(): DictionaryConverter<MeasureOptions> {
    if (toMeasureOptions === undefined) {
        const { createDictionaryConverter, toDouble, toDOMString } = loadConversions();
        const toMark = (value: unknown, context: string) =>
            typeof value === 'number' ? toDouble(value, context) : toDOMString(value, context);
        toMeasureOptions = createDictionaryConverter<MeasureOptions>('PerformanceMeasureOptions', [
            { key: 'detail', converter: (value) => value },
            { key: 'duration', converter: toDouble },
            { key: 'end', converter: toMark },
            { key: 'start', converter: toMark },
        ]);
    }

    return toMeasureOptions;
}

interface ObserverOptions {
    entryTypes?: string[];
    type?: string;
    buffered?: boolean;
}

function observerOptionsConverter(): DictionaryConverter<ObserverOptions> {
    if (toObserverOptions === undefined) {
        const { createDictionaryConverter, toBoolean, toDOMString, toSequence } = loadConversions();
        toObserverOptions = createDictionaryConverter<ObserverOptions>('PerformanceObserverInit', [
            { key: 'buffered', converter: toBoolean },
            {
                key: 'entryTypes',
                converter: (value, context) => toSequence(value, toDOMString, context),
            },
            { key: 'type', converter: toDOMString },
        ]);
    }

    return toObserverOptions;
}

function string(value: unknown): string {
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    return StringCtor(value);
}

function timestamp(value: number): number {
    if (!NumberIsFinite(value) || value < 0) throw new TypeError('Invalid performance timestamp');
    return value;
}

function sorted(entries: PerformanceEntry[]): PerformanceEntry[] {
    return ArrayPrototypeSort(entries, (a, b) => a.startTime - b.startTime);
}

export class PerformanceEntry {
    #name: string;
    #type: string;
    #start: number;
    #duration: number;

    constructor(token: unknown, name?: string, type?: string, start?: number, duration?: number) {
        if (token !== internal) throw new TypeError('Illegal constructor');
        this.#name = name!;
        this.#type = type!;
        this.#start = start!;
        this.#duration = duration!;
    }

    get name() {
        return this.#name;
    }
    get entryType() {
        return this.#type;
    }
    get startTime() {
        return this.#start;
    }
    get duration() {
        return this.#duration;
    }

    toJSON() {
        return {
            name: this.#name,
            entryType: this.#type,
            startTime: this.#start,
            duration: this.#duration,
        };
    }
}
defineInterface(PerformanceEntry.prototype, 'PerformanceEntry', [
    'name',
    'entryType',
    'startTime',
    'duration',
    'toJSON',
]);

interface MarkOptions {
    startTime?: number;
    detail?: unknown;
}

export class PerformanceMark extends PerformanceEntry {
    #detail: unknown;
    constructor(name: unknown, options?: MarkOptions) {
        requiredArguments(arguments.length, 1, 'PerformanceMark');
        const convert = markOptionsConverter();
        const text = string(name);
        const converted = convert(options, 'PerformanceMark options');
        const start =
            converted.startTime === undefined ? performanceNow() : timestamp(converted.startTime);
        super(internal, text, 'mark', start, 0);
        this.#detail = converted.detail == null ? null : cloneDetail(converted.detail);
    }
    get detail() {
        return this.#detail;
    }
    toJSON() {
        return { ...super.toJSON(), detail: this.#detail };
    }
}
defineInterface(PerformanceMark.prototype, 'PerformanceMark', ['detail', 'toJSON']);

export class PerformanceMeasure extends PerformanceEntry {
    #detail: unknown;
    constructor(
        token: unknown,
        name?: string,
        start?: number,
        duration?: number,
        detail?: unknown,
    ) {
        super(token, name, 'measure', start, duration);
        this.#detail = detail == null ? null : cloneDetail(detail);
    }
    get detail() {
        return this.#detail;
    }
    toJSON() {
        return { ...super.toJSON(), detail: this.#detail };
    }
}
defineInterface(PerformanceMeasure.prototype, 'PerformanceMeasure', ['detail', 'toJSON']);

function findMark(name: string): number {
    for (let i = timeline.length - 1; i >= 0; i--) {
        const entry = timeline[i];
        if (entry.entryType === 'mark' && entry.name === name) return entry.startTime;
    }
    throw new DOMException('The mark ' + name + ' does not exist.', 'SyntaxError');
}

function resolveTime(value: string | number): number {
    return typeof value === 'string' ? findMark(value) : timestamp(value);
}

interface MeasureOptions {
    start?: number | string;
    end?: number | string;
    duration?: number;
    detail?: unknown;
}

export class Performance extends EventTarget {
    constructor(token?: unknown) {
        if (token !== internal) throw new TypeError('Illegal constructor');
        super();
    }

    now(): number {
        return performanceNow();
    }
    get timeOrigin(): number {
        return origin;
    }

    mark(name: unknown, options?: MarkOptions): PerformanceMark {
        requiredArguments(arguments.length, 1, 'Performance.mark');
        const entry = new PerformanceMark(name, options);
        publish(entry);
        return entry;
    }

    measure(
        name: unknown,
        startOrOptions?: string | MeasureOptions,
        endMark?: string,
    ): PerformanceMeasure {
        requiredArguments(arguments.length, 1, 'Performance.measure');
        const convert = measureOptionsConverter();
        const text = string(name);
        const dictionary =
            startOrOptions == null ||
            typeof startOrOptions === 'object' ||
            typeof startOrOptions === 'function';
        const options = dictionary
            ? convert(startOrOptions, 'Performance.measure options')
            : undefined;
        const firstMark = dictionary ? undefined : string(startOrOptions);
        const lastMark = endMark === undefined ? undefined : string(endMark);
        let start = 0;
        let end = performanceNow();
        let detail: unknown = null;
        if (options !== undefined) {
            const hasStart = options.start !== undefined;
            const hasEnd = options.end !== undefined;
            const hasDuration = options.duration !== undefined;
            if (hasStart || hasEnd || hasDuration || options.detail !== undefined) {
                if (lastMark !== undefined)
                    throw new TypeError('Cannot combine measure options and an end mark');
                if ((!hasStart && !hasEnd) || (hasStart && hasEnd && hasDuration)) {
                    throw new TypeError('Invalid measure options');
                }
            }

            if (lastMark !== undefined) end = findMark(lastMark);
            else if (hasEnd) end = resolveTime(options.end!);
            else if (hasStart && hasDuration) {
                end = resolveTime(options.start!) + timestamp(options.duration!);
            }

            if (hasStart) start = resolveTime(options.start!);
            else if (hasDuration && hasEnd) start = end - timestamp(options.duration!);
            detail = options.detail;
        } else {
            if (lastMark !== undefined) end = findMark(lastMark);
            if (firstMark !== undefined) start = findMark(firstMark);
        }
        const entry = new PerformanceMeasure(internal, text, start, end - start, detail);
        publish(entry);
        return entry;
    }

    getEntries(): PerformanceEntry[] {
        return sorted(ArrayPrototypeSlice(timeline));
    }
    getEntriesByType(type: unknown): PerformanceEntry[] {
        const text = string(type);
        return sorted(ArrayPrototypeFilter(timeline, (entry) => entry.entryType === text));
    }
    getEntriesByName(name: unknown, type?: unknown): PerformanceEntry[] {
        const text = string(name);
        const kind = type === undefined ? undefined : string(type);
        return sorted(
            ArrayPrototypeFilter(
                timeline,
                (entry) => entry.name === text && (kind === undefined || entry.entryType === kind),
            ),
        );
    }
    clearMarks(name?: unknown): void {
        const text = name === undefined ? undefined : string(name);
        timeline = ArrayPrototypeFilter(
            timeline,
            (entry) => entry.entryType !== 'mark' || (text !== undefined && entry.name !== text),
        );
    }
    clearMeasures(name?: unknown): void {
        const text = name === undefined ? undefined : string(name);
        timeline = ArrayPrototypeFilter(
            timeline,
            (entry) => entry.entryType !== 'measure' || (text !== undefined && entry.name !== text),
        );
    }
    toJSON() {
        return { timeOrigin: origin };
    }
}
defineInterface(Performance.prototype, 'Performance', [
    'now',
    'timeOrigin',
    'mark',
    'measure',
    'getEntries',
    'getEntriesByType',
    'getEntriesByName',
    'clearMarks',
    'clearMeasures',
    'toJSON',
]);

export const performance = new Performance(internal);

export class PerformanceObserverEntryList {
    #entries: PerformanceEntry[];
    constructor(token: unknown, entries?: PerformanceEntry[]) {
        if (token !== internal) throw new TypeError('Illegal constructor');
        this.#entries = sorted(entries!);
    }
    getEntries() {
        return ArrayPrototypeSlice(this.#entries);
    }
    getEntriesByType(type: unknown) {
        const text = string(type);
        return ArrayPrototypeFilter(this.#entries, (entry) => entry.entryType === text);
    }
    getEntriesByName(name: unknown, type?: unknown) {
        const text = string(name);
        const kind = type === undefined ? undefined : string(type);
        return ArrayPrototypeFilter(
            this.#entries,
            (entry) => entry.name === text && (kind === undefined || entry.entryType === kind),
        );
    }
}
defineInterface(PerformanceObserverEntryList.prototype, 'PerformanceObserverEntryList', [
    'getEntries',
    'getEntriesByType',
    'getEntriesByName',
]);

const observers = new Set<PerformanceObserver>();
let enqueue: (observer: PerformanceObserver, entry: PerformanceEntry) => void;

function publish(entry: PerformanceEntry) {
    ArrayPrototypePush(timeline, entry);
    const iterator = SetPrototypeValues(observers);
    while (true) {
        const result = SetIteratorPrototypeNext(iterator);
        if (result.done) break;
        enqueue(result.value, entry);
    }
}

const supported = ObjectFreeze(['mark', 'measure']);

export class PerformanceObserver {
    #callback: Function;
    #types: string[] = [];
    #records: PerformanceEntry[] = [];
    #scheduled = false;
    #mode: 'single' | 'multiple' | undefined;

    constructor(callback: Function) {
        if (typeof callback !== 'function')
            throw new TypeError('PerformanceObserver callback must be a function');
        this.#callback = callback;
    }
    static get supportedEntryTypes() {
        return supported;
    }

    static {
        enqueue = (observer, entry) => {
            if (!ArrayPrototypeIncludes(observer.#types, entry.entryType)) return;
            ArrayPrototypePush(observer.#records, entry);
            observer.#schedule();
        };
    }

    #schedule() {
        if (this.#scheduled) return;
        this.#scheduled = true;
        queueMicrotask(() => {
            this.#scheduled = false;
            const records = this.takeRecords();
            if (records.length)
                ReflectApply(this.#callback, this, [
                    new PerformanceObserverEntryList(internal, records),
                    this,
                    { droppedEntriesCount: 0 },
                ]);
        });
    }

    observe(options?: unknown) {
        // Check the receiver before converting any user-controlled dictionary members.
        if (!(#mode in this)) throw new TypeError('Illegal invocation');
        const converted = observerOptionsConverter()(
            options,
            'PerformanceObserver.observe options',
        );
        const single = converted.type !== undefined;
        if (single === (converted.entryTypes !== undefined))
            throw new TypeError('Specify type or entryTypes');
        if (!single && converted.buffered !== undefined)
            throw new TypeError('buffered requires type');
        const mode = single ? 'single' : 'multiple';
        if (this.#mode !== undefined && mode !== this.#mode) {
            throw new DOMException('Cannot change observer mode', 'InvalidModificationError');
        }
        this.#mode = mode;
        if (single) {
            const type = converted.type!;
            if (!ArrayPrototypeIncludes(supported, type)) return;
            if (!ArrayPrototypeIncludes(this.#types, type)) ArrayPrototypePush(this.#types, type);
            if (converted.buffered) {
                for (let i = 0; i < timeline.length; i++) {
                    const entry = timeline[i];
                    if (entry.entryType === type) ArrayPrototypePush(this.#records, entry);
                }
                if (this.#records.length) this.#schedule();
            }
        } else {
            const types = converted.entryTypes!;
            const result: string[] = [];
            for (let i = 0; i < types.length; i++) {
                const type = types[i];
                if (
                    ArrayPrototypeIncludes(supported, type) &&
                    !ArrayPrototypeIncludes(result, type)
                ) {
                    ArrayPrototypePush(result, type);
                }
            }
            // Unsupported or empty lists do not replace an existing observation.
            if (result.length === 0) return;
            this.#types = result;
        }
        SetPrototypeAdd(observers, this);
    }

    disconnect() {
        SetPrototypeDelete(observers, this);
        this.#records = [];
        this.#types = [];
        this.#mode = undefined;
    }
    takeRecords() {
        const records = this.#records;
        this.#records = [];
        return records;
    }
}
defineInterface(PerformanceObserver.prototype, 'PerformanceObserver', [
    'observe',
    'disconnect',
    'takeRecords',
]);
