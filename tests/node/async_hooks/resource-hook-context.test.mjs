import {
    AsyncLocalStorage,
    AsyncResource,
    createHook,
    executionAsyncId,
    executionAsyncResource,
    triggerAsyncId,
} from 'node:async_hooks';
import { test, assertEquals, assertStrictEquals as equal } from '../../harness/mod.mjs';

test('before and after hooks observe resource IDs but caller storage', () => {
    const storage = new AsyncLocalStorage();
    const resource = storage.run('resource', () => new AsyncResource('Resource', 7));
    const inner = storage.run('inner', () => new AsyncResource('Inner', 8));
    const outerId = executionAsyncId();
    const outerResource = executionAsyncResource();
    const events = [];
    let childTrigger;
    const marker = new Error('marker');

    const record = (phase, target) => {
        events.push([
            phase,
            target === resource ? 'resource' : 'inner',
            executionAsyncId() === target.asyncId(),
            executionAsyncResource() === target,
            triggerAsyncId() === target.triggerAsyncId(),
            storage.getStore(),
        ]);
    };

    const hook = createHook({
        before(id) {
            if (id === resource.asyncId()) {
                record('before', resource);
                childTrigger = new AsyncResource('Child').triggerAsyncId();
                inner.runInAsyncScope(() => record('body', inner));
                record('resumed', resource);
            } else if (id === inner.asyncId()) {
                record('before', inner);
            }
        },
        after(id) {
            if (id === resource.asyncId()) record('after', resource);
            if (id === inner.asyncId()) record('after', inner);
        },
    }).enable();

    let caught;
    try {
        storage.run('caller', () =>
            resource.runInAsyncScope(() => {
                record('body', resource);
                throw marker;
            }),
        );
    } catch (error) {
        caught = error;
    } finally {
        hook.disable();
    }

    equal(caught, marker);
    equal(childTrigger, resource.asyncId());
    equal(executionAsyncId(), outerId);
    equal(executionAsyncResource(), outerResource);
    equal(storage.getStore(), undefined);
    assertEquals(events, [
        ['before', 'resource', true, true, true, 'caller'],
        ['before', 'inner', true, true, true, 'caller'],
        ['body', 'inner', true, true, true, 'inner'],
        ['after', 'inner', true, true, true, 'caller'],
        ['resumed', 'resource', true, true, true, 'caller'],
        ['body', 'resource', true, true, true, 'resource'],
        ['after', 'resource', true, true, true, 'caller'],
    ]);
});
