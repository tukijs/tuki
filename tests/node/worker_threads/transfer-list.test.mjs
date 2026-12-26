import assert from 'node:assert/strict';
import { once } from 'node:events';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';

import { test } from '../../harness/mod.mjs';

// Answers each message on the port it received through workerData, then signals the
// parent through the shared buffer so the parent can wait synchronously like esbuild does.
const echoWorker = `
    const { workerData, parentPort } = require('node:worker_threads');

    parentPort.on('message', ({ shared, value, buffer }) => {
        workerData.port.postMessage({ doubled: value * 2, byteLength: buffer.byteLength });

        const view = new Int32Array(shared);
        Atomics.store(view, 0, 1);
        Atomics.notify(view, 0);
    });
`;

test('a MessagePort can be transferred to a worker through workerData', async () => {
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(echoWorker, {
        eval: true,
        workerData: { port: port2 },
        transferList: [port2],
    });
    const shared = new SharedArrayBuffer(4);
    const buffer = new ArrayBuffer(8);

    try {
        worker.postMessage({ shared, value: 21, buffer }, [buffer]);

        assert.equal(buffer.byteLength, 0);
        assert.equal(Atomics.wait(new Int32Array(shared), 0, 0, 10_000), 'ok');
        assert.deepEqual(receiveMessageOnPort(port1), {
            message: { doubled: 42, byteLength: 8 },
        });
    } finally {
        port1.close();
        await worker.terminate();
    }
});

test('a MessagePort that is not in the transfer list cannot be cloned', async () => {
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker('', { eval: true });

    try {
        assert.throws(() => worker.postMessage({ port1 }), { name: 'DataCloneError' });
        assert.throws(() => port1.postMessage(port2), { name: 'DataCloneError' });
    } finally {
        port1.close();
        await worker.terminate();
    }
});

test('a port can travel through another port', async () => {
    const outer = new MessageChannel();
    const inner = new MessageChannel();
    const received = once(outer.port2, 'message');

    outer.port1.postMessage({ port: inner.port2 }, [inner.port2]);

    const [{ port }] = await received;
    const message = once(port, 'message');

    inner.port1.postMessage('through');

    assert.deepEqual(await message, ['through']);

    port.close();
    inner.port1.close();
    outer.port1.close();
});

test('a port cannot be transferred through itself', () => {
    const { port1, port2 } = new MessageChannel();

    try {
        assert.throws(() => port1.postMessage(null, [port1]), { name: 'DataCloneError' });
    } finally {
        port1.close();
        port2.close();
    }
});

test('transferring a buffer does not invoke a replaced Array iterator', () => {
    const { port1, port2 } = new MessageChannel();
    const buffer = new ArrayBuffer(8);
    const iterator = Array.prototype[Symbol.iterator];

    try {
        Array.prototype[Symbol.iterator] = () => {
            throw new Error('unexpected array iteration');
        };
        port1.postMessage(buffer, [buffer]);
    } finally {
        Array.prototype[Symbol.iterator] = iterator;
        port1.close();
    }

    try {
        assert.equal(buffer.byteLength, 0);
        assert.equal(receiveMessageOnPort(port2).message.byteLength, 8);
    } finally {
        port2.close();
    }
});
