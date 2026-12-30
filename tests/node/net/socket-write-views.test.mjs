import { createServer, connect } from 'node:net';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { test, assertStrictEquals as equal } from '../../harness/mod.mjs';

test('TCP writes respect view offsets and preserve partial-write byte order', async () => {
    const server = createServer((socket) => {
        socket.on('data', (chunk) => socket.write(chunk));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = connect(server.address().port, '127.0.0.1');
    const parts = [];
    client.on('data', (chunk) => parts.push(chunk));
    const ended = once(client, 'end');
    const backing = Buffer.alloc(1024 * 1024 + 4, 0xa5);
    const data = backing.subarray(2, backing.length - 2);
    data[0] = 0;
    data[data.length - 1] = 255;

    try {
        await once(client, 'connect');
        client.end(data);
        await ended;

        const result = Buffer.concat(parts);
        equal(result.length, data.length);
        equal(result.equals(data), true);
        equal(backing[0], 0xa5);
        equal(backing[backing.length - 1], 0xa5);
    } finally {
        client.destroy();
        await new Promise((resolve) => server.close(resolve));
    }
});

test('TCP writes use captured view and buffer accessors', async () => {
    const server = createServer((socket) => socket.pipe(socket));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = connect(server.address().port, '127.0.0.1');
    const received = [];
    client.on('data', (chunk) => received.push(chunk));
    const ended = once(client, 'end');
    const data = Buffer.from([127, 7, 255, 128]).subarray(1, 3);
    const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
    const descriptors = [
        [ArrayBuffer.prototype, 'resizable'],
        [ArrayBuffer.prototype, 'detached'],
        [typedArrayPrototype, 'buffer'],
        [typedArrayPrototype, 'byteOffset'],
        [typedArrayPrototype, 'byteLength'],
    ].map(([prototype, key]) => [prototype, key, Object.getOwnPropertyDescriptor(prototype, key)]);

    try {
        await once(client, 'connect');
        try {
            for (const [prototype, key] of descriptors) {
                Object.defineProperty(prototype, key, {
                    configurable: true,
                    get() {
                        throw new Error('Modified accessor ' + key);
                    },
                });
            }
            client.write(data);
        } finally {
            for (const [prototype, key, descriptor] of descriptors) {
                Object.defineProperty(prototype, key, descriptor);
            }
        }
        client.end();
        await ended;
        equal(Buffer.concat(received).toString('hex'), '07ff');
    } finally {
        client.destroy();
        await new Promise((resolve) => server.close(resolve));
    }
});
