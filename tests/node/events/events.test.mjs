// META: {"mode": "differential"}
import events, {
    addAbortListener,
    EventEmitter,
    EventEmitterAsyncResource,
    once,
    on,
    errorMonitor,
    getEventListeners,
    listenerCount,
} from 'node:events';
import bare from 'events';
import { createRequire } from 'node:module';
import {
    AsyncLocalStorage,
    AsyncResource,
    createHook,
    executionAsyncId,
    executionAsyncResource,
} from 'node:async_hooks';
import { test, assert, assertStrictEquals as equal, assertThrows } from '../../harness/mod.mjs';

const require = createRequire(import.meta.url);

test('addAbortListener is exported and resists stopImmediatePropagation in order', () => {
    equal(events.addAbortListener, addAbortListener);

    const controller = new AbortController();
    const calls = [];
    controller.signal.addEventListener('abort', (event) => {
        calls.push('first');
        event.stopImmediatePropagation();
    });
    const disposable = addAbortListener(controller.signal, () => calls.push('internal'));
    controller.signal.addEventListener('abort', () => calls.push('last'));

    equal(Object.getPrototypeOf(disposable), null);
    equal(Object.getOwnPropertyDescriptor(disposable, Symbol.dispose).enumerable, true);
    controller.abort();
    equal(calls.join(','), 'first,internal');
    disposable[Symbol.dispose]();
});

test('addAbortListener survives a capture listener stopping immediate propagation', () => {
    const controller = new AbortController();
    const calls = [];
    controller.signal.addEventListener(
        'abort',
        (event) => {
            calls.push('capture');
            event.stopImmediatePropagation();
        },
        { capture: true },
    );
    addAbortListener(controller.signal, () => calls.push('internal'));
    controller.signal.addEventListener('abort', () => calls.push('ordinary'));
    controller.abort();
    equal(calls.join(','), 'capture,internal');
});

test('addAbortListener disposal removes the registered listener', () => {
    const controller = new AbortController();
    let calls = 0;
    const disposable = addAbortListener(controller.signal, () => calls++);

    disposable[Symbol.dispose]();
    disposable[Symbol.dispose]();
    controller.abort();
    equal(calls, 0);
});

test('addAbortListener queues an already-aborted signal callback without an event', async () => {
    const signal = AbortSignal.abort();
    let calls = 0;
    let argumentCount = -1;
    const disposable = addAbortListener(signal, function (...args) {
        calls++;
        argumentCount = args.length;
    });

    equal(Object.getPrototypeOf(disposable), null);
    equal(calls, 0);
    disposable[Symbol.dispose]();
    await new Promise((resolve) => queueMicrotask(resolve));
    equal(calls, 1);
    equal(argumentCount, 0);
});

test('addAbortListener validates the signal and listener', () => {
    assertThrows(() => addAbortListener({}, () => {}), { code: 'ERR_INVALID_ARG_TYPE' });
    assertThrows(() => addAbortListener(new AbortController().signal, null), {
        code: 'ERR_INVALID_ARG_TYPE',
    });
});

test('identity, inheritance, listener ordering and mutation during dispatch', () => {
    equal(events, bare);
    equal(events, EventEmitter);
    equal(events.EventEmitterAsyncResource, EventEmitterAsyncResource);
    equal(require('node:events').EventEmitterAsyncResource, EventEmitterAsyncResource);
    equal(require('events').EventEmitterAsyncResource, EventEmitterAsyncResource);
    const emitter = new EventEmitter();
    const calls = [];
    const second = () => calls.push('second');
    emitter.on('x', () => {
        calls.push('first');
        emitter.off('x', second);
    });
    emitter.on('x', second);
    emitter.prependOnceListener('x', () => calls.push('once'));
    equal(emitter.emit('x'), true);
    equal(emitter.emit('x'), true);
    equal(calls.join(','), 'once,first,second,first');
    equal(emitter.listenerCount('x'), 1);
    equal(emitter.emit('missing'), false);
    emitter.removeAllListeners();
    equal(emitter.eventNames().length, 0);
});

test('EventEmitter warns once when an event exceeds its listener limit', async () => {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(1);
    const disabledEmitter = new EventEmitter();
    disabledEmitter.setMaxListeners(0);
    const warnings = [];
    const listener = (warning) => {
        if (warning.emitter === emitter || warning.emitter === disabledEmitter)
            warnings.push(warning);
    };

    process.on('warning', listener);

    try {
        emitter.on('event', () => {});
        emitter.on('event', () => {});
        emitter.on('event', () => {});
        disabledEmitter.on('event', () => {});
        disabledEmitter.on('event', () => {});

        // process.emitWarning() emits its event on a later tick.
        await new Promise((resolve) => setImmediate(resolve));
    } finally {
        process.off('warning', listener);
    }

    equal(warnings.length, 1);
    equal(warnings[0].name, 'MaxListenersExceededWarning');
    equal(warnings[0].emitter, emitter);
    equal(warnings[0].type, 'event');
    equal(warnings[0].count, 2);
    equal(Object.keys(warnings[0]).join(','), 'name,emitter,type,count');
});

test('EventEmitterAsyncResource emits in its async resource scope', () => {
    const emitter = new EventEmitterAsyncResource({ name: 'EventEmitterTask', triggerAsyncId: 7 });
    let observed;

    emitter.on('work', function (value) {
        observed = [
            this === emitter,
            value,
            emitter.asyncId,
            emitter.triggerAsyncId,
            executionAsyncId(),
            executionAsyncResource(),
        ];
    });
    emitter.emit('work', 42);

    equal(observed[0], true);
    equal(observed[1], 42);
    equal(observed[2], emitter.asyncId);
    equal(observed[3], 7);
    equal(observed[4], emitter.asyncId);
    equal(observed[5], emitter.asyncResource);
    equal(emitter.asyncResource.eventEmitter, emitter);
    assert(emitter instanceof EventEmitter);
    assert(emitter instanceof EventEmitterAsyncResource);
});

test('EventEmitterAsyncResource supports string names and subclass defaults', () => {
    class NamedEmitter extends EventEmitterAsyncResource {}

    const initialized = [];
    const hook = createHook({
        init(_id, type) {
            if (type === 'LegacyName' || type === 'NamedEmitter') initialized.push(type);
        },
    }).enable();
    try {
        const named = new EventEmitterAsyncResource('LegacyName');
        const subclass = new NamedEmitter();
        equal(named.asyncResource instanceof AsyncResource, true);
        equal(subclass.asyncResource instanceof AsyncResource, true);
        equal(initialized.join(','), 'LegacyName,NamedEmitter');
    } finally {
        hook.disable();
    }
});

test('EventEmitterAsyncResource validates names and trigger IDs', () => {
    class NamedEmitter extends EventEmitterAsyncResource {}

    for (const options of [undefined, null, {}, { name: 0 }, { name: false }, { name: [] }]) {
        assertThrows(() => new EventEmitterAsyncResource(options), {
            code: 'ERR_INVALID_ARG_TYPE',
        });
    }

    assert(new EventEmitterAsyncResource({ name: '' }) instanceof EventEmitter);
    assert(new NamedEmitter({ name: false }) instanceof EventEmitter);
    assertThrows(() => new NamedEmitter({ name: 12 }), { code: 'ERR_INVALID_ARG_TYPE' });
    assertThrows(() => new NamedEmitter(null), TypeError);
    assertThrows(() => new EventEmitterAsyncResource({ name: 'task', triggerAsyncId: null }), {
        code: 'ERR_INVALID_ASYNC_ID',
    });
    assertThrows(() => new EventEmitterAsyncResource({ name: 'task', triggerAsyncId: -2 }), {
        code: 'ERR_INVALID_ASYNC_ID',
    });

    const types = [];
    const hook = createHook({
        init(_id, type) {
            types.push(type);
        },
    }).enable();
    try {
        assertThrows(() => new EventEmitterAsyncResource(''), { code: 'ERR_ASYNC_TYPE' });
        new EventEmitterAsyncResource({ name: '' });
        new NamedEmitter({ name: '' });
        equal(types.join(','), 'EventEmitterAsyncResource,NamedEmitter');
    } finally {
        hook.disable();
    }
});

test('EventEmitterAsyncResource exposes the backreference through its prototype', () => {
    const emitter = new EventEmitterAsyncResource('task');
    const resource = emitter.asyncResource;
    const descriptor = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(resource),
        'eventEmitter',
    );
    equal(Object.hasOwn(resource, 'eventEmitter'), false);
    equal(descriptor.get.call(resource), emitter);
    equal(descriptor.enumerable, false);
    equal(descriptor.configurable, true);
    equal(descriptor.set, undefined);
    assertThrows(() => descriptor.get.call({}), TypeError);
});

test('EventEmitterAsyncResource restores async context even when listeners throw', () => {
    const storage = new AsyncLocalStorage();
    const emitter = storage.run('creation', () => new EventEmitterAsyncResource('task'));
    const marker = new Error('listener failure');
    const event = Symbol('work');

    emitter.on(event, function (first, second) {
        equal(this, emitter);
        equal(first, 1);
        equal(second, 2);
        equal(storage.getStore(), 'creation');
        equal(executionAsyncId(), emitter.asyncId);
        throw marker;
    });

    storage.run('caller', () => {
        const callerId = executionAsyncId();
        equal(emitter.emit('missing'), false);
        equal(
            assertThrows(() => emitter.emit(event, 1, 2), Error),
            marker,
        );
        equal(storage.getStore(), 'caller');
        equal(executionAsyncId(), callerId);
    });
    equal(storage.getStore(), undefined);
});

test('EventEmitterAsyncResource forwards lifecycle hooks', async () => {
    const calls = [];
    let id;
    const hook = createHook({
        init(asyncId, type) {
            if (type === 'EmitterLifecycle') {
                id = asyncId;
                calls.push('init');
            }
        },
        before(asyncId) {
            if (asyncId === id) calls.push('before');
        },
        after(asyncId) {
            if (asyncId === id) calls.push('after');
        },
        destroy(asyncId) {
            if (asyncId === id) calls.push('destroy');
        },
    }).enable();
    try {
        const emitter = new EventEmitterAsyncResource({
            name: 'EmitterLifecycle',
            requireManualDestroy: true,
        });
        equal(emitter.asyncId, id);
        emitter.on('work', () => calls.push('listener'));
        equal(emitter.emit('work'), true);
        equal(emitter.emitDestroy(), undefined);
        await new Promise((resolve) => setImmediate(resolve));
        equal(calls.join(','), 'init,before,listener,after,destroy');
    } finally {
        hook.disable();
    }
});

test('once exposes original listeners and removes before recursive emit', () => {
    const emitter = new EventEmitter();
    let count = 0;
    const listener = () => {
        count++;
        emitter.emit('x');
    };
    emitter.once('x', listener);
    equal(emitter.listeners('x')[0], listener);
    equal(emitter.rawListeners('x')[0].listener, listener);
    emitter.emit('x');
    equal(count, 1);
});

test('unhandled error and error monitor', () => {
    const emitter = new EventEmitter();
    const error = new Error('marker');
    let observed;
    emitter.on(errorMonitor, (value) => {
        observed = value;
    });
    assertThrows(() => emitter.emit('error', error), Error);
    equal(observed, error);
    emitter.on('error', (value) => equal(value, error));
    equal(emitter.emit('error', error), true);
});

test('once and on consume events without leaking listeners', async () => {
    const emitter = new EventEmitter();
    const pending = once(emitter, 'x');
    emitter.emit('x', 42);
    equal((await pending)[0], 42);
    equal(emitter.listenerCount('error'), 0);
    const iterator = on(emitter, 'x');
    emitter.emit('x', 1);
    equal((await iterator.next()).value[0], 1);
    await iterator.return();
    equal(emitter.listenerCount('x'), 0);
    assert((await iterator.next()).done);
});

test('once accepts wrappers that forward only on and once', async () => {
    // tinypool wraps worker threads like this.
    const inner = new EventEmitter();
    const wrapper = {
        on: (name, listener) => inner.on(name, listener),
        once: (name, listener) => inner.once(name, listener),
    };
    const exited = once(wrapper, 'exit');
    inner.emit('exit', 0);
    equal((await exited)[0], 0);
    equal(inner.listenerCount('exit'), 0);

    let rejected;
    try {
        await once({}, 'exit');
    } catch (reason) {
        rejected = reason;
    }
    equal(rejected.code, 'ERR_INVALID_ARG_TYPE');
});

test('listenerCount and getEventListeners accept EventTargets', () => {
    const target = new EventTarget();
    const first = () => {};
    const second = { handleEvent() {} };

    target.addEventListener('ping', first);
    target.addEventListener('ping', second);

    equal(listenerCount(target, 'ping'), 2);
    equal(listenerCount(target, 'other'), 0);

    const listeners = getEventListeners(target, 'ping');

    equal(listeners.length, 2);
    equal(listeners[0], first);
    equal(listeners[1], second);

    target.removeEventListener('ping', first);
    equal(listenerCount(target, 'ping'), 1);

    const emitter = new EventEmitter();

    emitter.on('ping', first);
    equal(listenerCount(emitter, 'ping'), 1);
    equal(getEventListeners(emitter, 'ping')[0], first);

    assertThrows(() => listenerCount({}, 'ping'), { code: 'ERR_INVALID_ARG_TYPE' });
    assertThrows(() => getEventListeners({}, 'ping'), { code: 'ERR_INVALID_ARG_TYPE' });
});
