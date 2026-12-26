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

    const single = compose(new PassThrough());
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
