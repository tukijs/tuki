import { primordials } from 'tuki:core/primordials';
import { queueNextTick } from 'tuki:node/ops';
import { codedError, invalidArgType } from 'tuki:node/errors';
import { Readable, Writable, Duplex } from 'tuki:node-stream/core';
import { isReadableStream, isWritableStream, streamClosedPromise } from 'tuki:streams/private';

import {
    createAbortSignal,
    signalAbort,
    addAbortAlgorithm,
    removeAbortAlgorithm,
    isAborted,
    abortReason,
} from 'tuki:events/algorithms';

const {
    ArrayIsArray,
    ArrayPrototypeIncludes,
    ArrayPrototypePush,
    ArrayPrototypeSlice,
    ArrayPrototypePop,
    Promise: PromiseCtor,
    PromisePrototypeThen,
    Error,
    ReflectApply,
    SymbolIterator,
    SymbolAsyncIterator,
} = primordials;
const noop = () => {};
const streamError = (code, message) => codedError(Error, code, message);

function abortError(signal) {
    const error = streamError('ABORT_ERR', 'The operation was aborted') as Error & {
        cause: unknown;
    };
    error.name = 'AbortError';
    error.cause = abortReason(signal);
    return error;
}

export function finished(stream, options, callback?) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    options ??= {};
    if (typeof callback !== 'function')
        throw invalidArgType('callback', 'of type function', callback);
    const signal = options.signal;
    let done = false;
    let detached = false;
    let release = noop;
    const cleanups = [];
    function cleanup() {
        if (detached) return;
        detached = true;
        for (let i = 0; i < cleanups.length; i++) cleanups[i]();
    }
    function settle(error?) {
        if (done || detached) return;
        done = true;
        release();
        if (options.cleanup) cleanup();
        ReflectApply(callback, stream, [error]);
    }
    function aborted() {
        settle(abortError(signal));
    }
    if (signal) {
        addAbortAlgorithm(signal, aborted);
        ArrayPrototypePush(cleanups, () => removeAbortAlgorithm(signal, aborted));
        if (isAborted(signal)) {
            queueNextTick(aborted);
            return cleanup;
        }
    }

    if (isReadableStream(stream) || isWritableStream(stream)) {
        PromisePrototypeThen(streamClosedPromise(stream), () => settle(), settle);
        return cleanup;
    }

    if (typeof stream?.on !== 'function') {
        cleanup();
        throw invalidArgType('stream', 'a stream', stream);
    }
    const readable =
        options.readable !== false &&
        (stream._readableState !== undefined || typeof stream.readable === 'boolean');
    const writable =
        options.writable !== false &&
        (stream._writableState !== undefined || typeof stream.writable === 'boolean');
    let readDone = !readable || stream.readableEnded === true;
    let writeDone = !writable || stream.writableFinished === true;
    function check() {
        if (stream.errored != null && options.error !== false) {
            settle(stream.errored);
            return;
        }
        if (readDone && writeDone) settle();
    }
    function end() {
        readDone = true;
        check();
    }
    function finish() {
        writeDone = true;
        check();
    }
    function close() {
        if (stream.errored != null && options.error !== false) settle(stream.errored);
        else if (readDone && writeDone) settle();
        else settle(streamError('ERR_STREAM_PREMATURE_CLOSE', 'Premature close'));
    }
    function error(reason) {
        settle(reason);
    }
    function listen(name, fn) {
        stream.on(name, fn);
        ArrayPrototypePush(cleanups, () => stream.removeListener(name, fn));
    }
    listen('end', end);
    listen('finish', finish);
    listen('close', close);
    if (options.error !== false) listen('error', error);
    queueNextTick(() => {
        if (stream.closed || stream.destroyed) close();
        else check();
    });
    return cleanup;
}

export function finishedPromise(stream, options?) {
    return new PromiseCtor<void>((resolve, reject) => {
        finished(stream, options, (error) => (error ? reject(error) : resolve()));
    });
}

function asReadable(value) {
    if (isReadableStream(value)) return Readable.fromWeb(value);
    if (typeof value?.pipe === 'function' && typeof value?.on === 'function') return value;
    return Readable.from(value);
}
function asWritable(value) {
    return isWritableStream(value) ? Writable.fromWeb(value) : value;
}
function iterable(value) {
    return (
        typeof value?.[SymbolAsyncIterator] === 'function' ||
        typeof value?.[SymbolIterator] === 'function'
    );
}

// Callback and promise entrypoints share this pipeline, with failure teardown of all
// participating streams. Functions receive an async iterable and an abort signal.
function startPipeline(stages, options, callback) {
    if (stages.length < 2) throw invalidArgType('streams', 'at least two pipeline stages', stages);
    const streams = [];
    const cleanups = [];
    const pipelineSignal = createAbortSignal();
    const signal = options?.signal;
    let failed = false,
        setup = true,
        pending = 0,
        value,
        last;
    const end = options?.end !== false;
    const abort = () => fail(abortError(signal));
    function cleanup() {
        if (signal) removeAbortAlgorithm(signal, abort);
        for (let i = 0; i < cleanups.length; i++) cleanups[i]();
    }
    function fail(error) {
        if (failed) return;
        failed = true;
        signalAbort(pipelineSignal, error);
        for (let i = 0; i < streams.length; i++) {
            const stream = streams[i];
            // Destroy may deliver the error after cleanup. Keep an error listener
            // installed so failure is reported through the pipeline callback.
            if (!stream.destroyed) {
                stream.on('error', noop);
                stream.destroy?.(error);
            }
        }
        cleanup();
        queueNextTick(() => callback(error));
    }
    function check() {
        if (!setup && !failed && pending === 0) {
            failed = true;
            cleanup();
            queueNextTick(() => callback(undefined, value));
        }
    }
    function observe(stream, read, write) {
        ArrayPrototypePush(streams, stream);
        pending++;
        const detach = finished(stream, { readable: read, writable: write }, (error) => {
            if (error) fail(error);
            else {
                pending--;
                check();
            }
        });
        ArrayPrototypePush(cleanups, detach);
    }
    try {
        const source =
            typeof stages[0] === 'function' ? stages[0]({ signal: pipelineSignal }) : stages[0];
        let current = asReadable(source);
        observe(current, true, false);
        for (let i = 1; i < stages.length; i++) {
            const stage = stages[i];
            const final = i === stages.length - 1;
            if (typeof stage === 'function') {
                const result = stage(current, { signal: pipelineSignal });
                if (final && !iterable(result) && !isReadableStream(result)) {
                    pending++;
                    PromisePrototypeThen(
                        primordials.PromiseResolve(result),
                        (result) => {
                            value = result;
                            pending--;
                            check();
                        },
                        fail,
                    );
                    last = current;
                } else {
                    current = asReadable(result);
                    observe(current, true, false);
                    last = current;
                    if (final) {
                        // Drain a final iterable so that pipeline completion is observable.
                        pending++;
                        async function consume() {
                            for await (const _ of current) {
                            }
                        }
                        PromisePrototypeThen(
                            consume(),
                            () => {
                                pending--;
                                check();
                            },
                            fail,
                        );
                    }
                }
            } else {
                const destination = asWritable(stage);
                if (
                    typeof destination?.write !== 'function' ||
                    typeof destination?.on !== 'function'
                ) {
                    throw invalidArgType('destination', 'a writable stream', stage);
                }
                if (final && !end) {
                    ArrayPrototypePush(streams, destination);
                    destination.on('error', fail);
                    ArrayPrototypePush(cleanups, () => destination.removeListener('error', fail));
                } else observe(destination, !final, true);
                current.pipe(destination, { end: !final || end });
                current = destination;
                last = destination;
            }
        }
        if (signal) {
            addAbortAlgorithm(signal, abort);
            if (isAborted(signal)) abort();
        }
    } catch (error) {
        fail(error);
    }
    setup = false;
    check();
    return last;
}

function parseStages(args, promise) {
    let callback;
    if (!promise) {
        callback = ArrayPrototypePop(args);
        if (typeof callback !== 'function')
            throw invalidArgType('callback', 'of type function', callback);
    }
    let options = {};
    const tail = args[args.length - 1];
    if (
        tail &&
        typeof tail === 'object' &&
        !ArrayIsArray(tail) &&
        typeof tail.write !== 'function' &&
        !isWritableStream(tail) &&
        !iterable(tail) &&
        !isReadableStream(tail)
    )
        options = ArrayPrototypePop(args);
    const stages = args.length === 1 && ArrayIsArray(args[0]) ? ArrayPrototypeSlice(args[0]) : args;
    return { stages, options, callback };
}

export function pipeline(...args) {
    const { stages, options, callback } = parseStages(args, false);
    return startPipeline(stages, options, callback);
}
export function pipelinePromise(...args) {
    return new PromiseCtor((resolve, reject) => {
        const { stages, options } = parseStages(args, true);
        startPipeline(stages, options, (error, value) => (error ? reject(error) : resolve(value)));
    });
}

export function compose(...streams) {
    return composeStreams(streams);
}

function composeNodeStream(value, index) {
    if (isNodeStream(value)) return value;
    if (isReadableStream(value?.readable) && isWritableStream(value?.writable)) {
        return Duplex.fromWeb(value);
    }
    if (isReadableStream(value)) return Readable.fromWeb(value);
    if (isWritableStream(value)) return Writable.fromWeb(value);
    if (index === 0 && iterable(value)) return Readable.from(value);
    return value;
}

function isNodeStream(value) {
    return typeof value?.pipe === 'function' && typeof value?.on === 'function';
}

function composeDuplex(head, tail, stages) {
    const writable = typeof head?.write === 'function' && head.writable !== false;
    const readable = typeof tail?.read === 'function' && tail.readable !== false;
    let composed;
    let pendingDrain;
    let pendingFinish;

    function onData(chunk) {
        if (!composed.push(chunk)) tail.pause?.();
    }
    function onEnd() {
        composed.push(null);
    }
    function onError(error) {
        composed.destroy(error);
    }
    function detach() {
        if (pendingDrain !== undefined) {
            head.removeListener('drain', pendingDrain);
            pendingDrain = undefined;
        }
        if (pendingFinish !== undefined) {
            head.removeListener('finish', pendingFinish);
            pendingFinish = undefined;
        }
        if (readable) {
            tail.removeListener('data', onData);
            tail.removeListener('end', onEnd);
            tail.removeListener('error', onError);
        }
    }

    composed = new Duplex({
        readable,
        writable,
        readableObjectMode: readable && tail.readableObjectMode === true,
        writableObjectMode: writable && head.writableObjectMode === true,
        read() {
            tail.resume?.();
        },
        write(chunk, encoding, callback) {
            if (!writable) {
                callback(
                    streamError('ERR_STREAM_CANNOT_PIPE', 'The composed stream is not writable'),
                );
                return;
            }
            if (head.write(chunk, encoding)) callback();
            else {
                pendingDrain = () => {
                    pendingDrain = undefined;
                    callback();
                };
                head.once('drain', pendingDrain);
            }
        },
        final(callback) {
            if (!writable || head.writableFinished) {
                callback();
                return;
            }
            pendingFinish = () => {
                pendingFinish = undefined;
                callback();
            };
            head.once('finish', pendingFinish);
            head.end();
        },
        destroy(error, callback) {
            detach();
            for (let index = 0; index < stages.length; index++) {
                const stage = stages[index];
                if (typeof stage?.destroy === 'function' && !stage.destroyed) {
                    stage.destroy(error);
                }
            }
            callback(error);
        },
    });

    if (readable) {
        tail.on('data', onData);
        tail.once('end', onEnd);
        tail.once('error', onError);
    }

    return composed;
}

export function composeStreams(input, options?) {
    if (!ArrayIsArray(input) || input.length === 0) {
        throw streamError(
            'ERR_MISSING_ARGS',
            'The "streams" argument must contain at least one stream',
        );
    }

    const stages = ArrayPrototypeSlice(input);
    for (let index = 0; index < stages.length; index++) {
        stages[index] = composeNodeStream(stages[index], index);
    }

    const head = stages[0];
    if (!isNodeStream(head)) {
        throw invalidArgType('streams[0]', 'a readable or writable stream', head);
    }
    if (stages.length === 1) return head;

    let tail = head;
    if (stages.length > 1) {
        const args = ArrayPrototypeSlice(stages);
        if (options !== undefined) ArrayPrototypePush(args, options);
        ArrayPrototypePush(args, (error) => {
            if (error !== undefined && error !== null) composed.destroy(error);
        });
        tail = ReflectApply(pipeline, undefined, args);
        if (tail === undefined) tail = stages[stages.length - 1];
    }

    if (!ArrayPrototypeIncludes(stages, tail)) ArrayPrototypePush(stages, tail);
    const composed = composeDuplex(head, tail, stages);
    return composed;
}
