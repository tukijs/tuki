// META: {"mode": "differential"}
import { Console } from 'node:console';
import { test, assertStrictEquals as equal } from '../../harness/mod.mjs';

// Run before the harness prints its first protocol record. Writing to process.stdout
// can itself import the formatter through Node streams and events.
const output = firstWrite();

function firstWrite() {
    const chunks = [];
    const stream = {
        write(chunk) {
            chunks.push(chunk);
        },
        once() {},
        removeListener() {},
        listenerCount() {
            return 0;
        },
    };
    const logger = new Console(stream);
    logger.log('plain');
    class LateConstructor {
        toString() {
            return 'custom';
        }
    }
    const original = Map.prototype.set;
    const names = ['custom', 'defaultOptions', 'colors', 'styles'];
    const fail = () => {
        throw new Error('used a modified intrinsic');
    };

    try {
        globalThis.LateConstructor = LateConstructor;
        Map.prototype.set = fail;
        for (const name of names) {
            Object.defineProperty(Function.prototype, name, { configurable: true, set: fail });
        }
        logger.log('%s', new LateConstructor());
        logger.log({ value: 42 });
    } finally {
        for (const name of names) delete Function.prototype[name];
        Map.prototype.set = original;
        delete globalThis.LateConstructor;
    }

    return chunks.join('');
}

test('first formatted write uses captured intrinsics and bootstrap constructor names', async () => {
    equal(output, 'plain\ncustom\n{ value: 42 }\n');
    const { inspect } = await import('node:util');
    equal(inspect.custom, Symbol.for('nodejs.util.inspect.custom'));
    equal(Object.keys(inspect).join(','), 'custom,colors,styles');
});
