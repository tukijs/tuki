// META: {"mode": "differential"}
import stream, { compose, Duplex, PassThrough, Readable, Transform } from 'node:stream';
import { Buffer } from 'node:buffer';
import { text } from 'node:stream/consumers';
import { test, assertStrictEquals as equal, assertThrows } from '../../harness/mod.mjs';

test('stream.compose chains transforms and Readable.compose adds a source', async () => {
    equal(stream.compose, compose);

    const upper = new Transform({
        transform(chunk, encoding, callback) {
            callback(null, chunk.toString().toUpperCase());
        },
    });
    const suffix = new Transform({
        transform(chunk, encoding, callback) {
            callback(null, chunk.toString() + '!');
        },
    });
    const composed = compose(upper, suffix);
    equal(composed instanceof Duplex, true);
    equal(composed.destroyed, false);
    equal(composed.writable, true);
    equal(await text(composed.end('hello')), 'HELLO!');

    const singleStream = new PassThrough();
    const single = compose(singleStream);
    equal(single, singleStream);
    equal(await text(single.end('single')), 'single');

    const source = Readable.from(['one', 'two']);
    const joined = source.compose(
        new Transform({
            transform(chunk, encoding, callback) {
                callback(null, chunk.toString().toUpperCase());
            },
        }),
    );
    equal(await text(joined), 'ONETWO');
});

test('stream.compose preserves object mode from the composed endpoints', async () => {
    const objectValue = { value: 42 };
    const objectMode = compose(
        new PassThrough({ objectMode: true }),
        new PassThrough({ objectMode: true }),
    );
    equal(objectMode.readableObjectMode, true);
    equal(objectMode.writableObjectMode, true);

    const receivedObjects = [];
    objectMode.on('data', (value) => receivedObjects.push(value));
    const objectModeEnded = new Promise((resolve) => objectMode.once('end', resolve));
    objectMode.end(objectValue);
    await objectModeEnded;
    equal(receivedObjects[0], objectValue);

    const objectToBytes = compose(
        new Transform({
            writableObjectMode: true,
            transform(value, encoding, callback) {
                callback(null, Buffer.from(value.text));
            },
        }),
        new PassThrough(),
    );
    equal(objectToBytes.writableObjectMode, true);
    equal(objectToBytes.readableObjectMode, false);
    equal(await text(objectToBytes.end({ text: 'object to bytes' })), 'object to bytes');

    const bytesToObject = compose(
        new PassThrough(),
        new Transform({
            readableObjectMode: true,
            transform(chunk, encoding, callback) {
                callback(null, { text: chunk.toString() });
            },
        }),
    );
    equal(bytesToObject.writableObjectMode, false);
    equal(bytesToObject.readableObjectMode, true);
    const receivedObject = new Promise((resolve) => bytesToObject.once('data', resolve));
    bytesToObject.end(Buffer.from('bytes to object'));
    equal((await receivedObject).text, 'bytes to object');
});

test('stream.compose accepts Web TransformStreams and async generator transforms', async () => {
    const webTransform = new TransformStream({
        transform(chunk, controller) {
            controller.enqueue(chunk.toString().toUpperCase());
        },
    });
    equal(await text(compose(Readable.from([Buffer.from('web')]), webTransform)), 'WEB');

    async function* addSuffix(source) {
        for await (const chunk of source) yield chunk.toString() + '!';
    }
    const upper = new Transform({
        transform(chunk, encoding, callback) {
            callback(null, chunk.toString().toUpperCase());
        },
    });
    equal(await text(compose(Readable.from(['generator']), addSuffix, upper)), 'GENERATOR!');
    equal(
        await text(
            compose(
                ['iterable'],
                new Transform({
                    transform(chunk, encoding, callback) {
                        callback(null, chunk.toString().toUpperCase());
                    },
                }),
            ),
        ),
        'ITERABLE',
    );
});

test('stream.compose propagates errors through the composed stream', async () => {
    const source = new Transform({
        transform(chunk, encoding, callback) {
            callback(null, chunk);
        },
    });
    const failure = new Error('compose transform failed');
    const transform = new Transform({
        transform(chunk, encoding, callback) {
            callback(failure);
        },
    });
    const composed = compose(source, transform);
    const reading = text(composed);
    composed.end('value');

    await reading.catch((error) => equal(error.message, failure.message));
    equal(source.destroyed, true);
    equal(transform.destroyed, true);
});

test('stream.compose rejects a missing stream list', () => {
    assertThrows(() => compose(), { code: 'ERR_MISSING_ARGS' });
});

test('Readable.compose aborts the composed stream when its signal fires', async () => {
    const controller = new AbortController();
    const source = new PassThrough();
    const composed = source.compose(new PassThrough(), { signal: controller.signal });
    const reading = text(composed).catch((error) => error);

    controller.abort();
    const error = await reading;
    equal(error.name, 'AbortError');
    equal(source.destroyed, true);
    equal(composed.destroyed, true);
});
