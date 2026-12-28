// META: {"mode": "differential"}
import { callbackify } from 'node:util';
import { test, assertStrictEquals as equal, assertThrows } from '../../harness/mod.mjs';

test('callbackify rejects invalid returns and propagates then errors synchronously', async () => {
    let calls = 0;
    const callback = () => calls++;
    for (const value of [42, null, undefined, { then: true }]) {
        assertThrows(() => callbackify(() => value)(callback), TypeError);
    }
    const failure = new Error('then failed');
    const result = {
        then() {
            throw failure;
        },
    };
    equal(
        assertThrows(() => callbackify(() => result)(callback), Error),
        failure,
    );
    await new Promise((resolve) => setImmediate(resolve));
    equal(calls, 0);
});

test('callbackify subscribes to thenables immediately but defers the callback', async () => {
    const order = [];
    const result = {
        then(resolve) {
            equal(this, result);
            order.push('then');
            resolve(42);
        },
    };
    const wrapped = callbackify(() => result);
    const receiver = {};
    const done = new Promise((resolve) => {
        wrapped.call(receiver, function (error, value) {
            order.push('callback');
            resolve([this, error, value]);
        });
        order.push('returned');
    });
    const [context, error, value] = await done;
    equal(order.join(), 'then,returned,callback');
    equal(context, receiver);
    equal(error, null);
    equal(value, 42);
});

test('callbackify keeps native promise results and wraps falsy rejections', async () => {
    const value = await new Promise((resolve) => {
        callbackify(() => Promise.resolve(7))((error, result) => resolve([error, result]));
    });
    equal(value[0], null);
    equal(value[1], 7);
    const failure = await new Promise((resolve) => {
        callbackify(() => Promise.reject(false))(resolve);
    });
    equal(failure.code, 'ERR_FALSY_VALUE_REJECTION');
    equal(failure.reason, false);
});
