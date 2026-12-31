// META: {"mode":"differential"}
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { Buffer } from 'node:buffer';
import { test, assertEquals } from '../../harness/mod.mjs';

test('TCP sends fixed, resizable and shared views with their original offsets', async () => {
    const server = createServer((socket) => socket.pipe(socket));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = connect(server.address().port, '127.0.0.1');
    const received = [];
    client.on('data', (chunk) => received.push(chunk));
    const ended = once(client, 'end');
    const kinds = [
        new ArrayBuffer(20),
        new ArrayBuffer(20, { maxByteLength: 64 }),
        new SharedArrayBuffer(20),
        new SharedArrayBuffer(20, { maxByteLength: 64 }),
    ];

    try {
        await once(client, 'connect');
        client.cork();
        for (let i = 0; i < kinds.length; i++) {
            const view = Buffer.from(kinds[i], 5, 4);
            view.set([i, 255, 0, 3]);
            client.write(view);
        }
        client.end();
        await ended;
        assertEquals(
            [...Buffer.concat(received)],
            [0, 255, 0, 3, 1, 255, 0, 3, 2, 255, 0, 3, 3, 255, 0, 3],
        );
    } finally {
        client.destroy();
        await new Promise((resolve) => server.close(resolve));
    }
});
