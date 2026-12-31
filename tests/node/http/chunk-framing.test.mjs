// META: {"mode":"differential"}
import { createServer, request } from 'node:http';
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { test } from '../../harness/mod.mjs';

test('chunked uploads and responses preserve sliced binary data, write callbacks and trailers', async () => {
    const sizes = [1, 15, 16, 255, 256, 8193];
    const parts = sizes.map((size) => {
        const memory = new SharedArrayBuffer(size + 5);
        const data = Buffer.from(memory, 3, size);
        for (let i = 0; i < size; i++) data[i] = i % 253;
        return data;
    });
    const expected = Buffer.concat(parts);
    const server = createServer((req, res) => {
        req.on('error', (error) => res.destroy(error));
        const received = [];
        req.on('data', (chunk) => received.push(chunk));
        req.on('end', () => {
            assert.equal(req.headers['transfer-encoding'], 'chunked');
            assert.deepEqual(Buffer.concat(received), expected);
            res.setHeader('Trailer', 'X-Complete');
            for (const chunk of parts) res.write(chunk);
            res.addTrailers({ 'X-Complete': 'yes' });
            res.end();
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const completed = [];
    try {
        const result = await new Promise((resolve, reject) => {
            const req = request(
                {
                    hostname: '127.0.0.1',
                    port: server.address().port,
                    method: 'POST',
                    agent: false,
                },
                (res) => {
                    const received = [];
                    res.on('error', reject);
                    res.on('data', (chunk) => received.push(chunk));
                    res.on('end', () =>
                        resolve({
                            status: res.statusCode,
                            framing: res.headers['transfer-encoding'],
                            bytes: Buffer.concat(received),
                            trailer: res.trailers['x-complete'],
                        }),
                    );
                },
            );
            req.on('error', reject);
            parts.forEach((chunk, index) => {
                req.write(chunk, (error) => {
                    if (error) reject(error);
                    else completed.push(index);
                });
            });
            req.end();
        });
        assert.deepEqual(result, {
            status: 200,
            framing: 'chunked',
            bytes: expected,
            trailer: 'yes',
        });
        assert.deepEqual(completed, [0, 1, 2, 3, 4, 5]);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
