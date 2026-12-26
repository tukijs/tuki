// META: {"runtimes":["tuki"]}
import { test, assertStrictEquals as equal } from '../../harness/mod.mjs';
import { readFile } from 'node:fs/promises';

test('next tick keeps the runtime alive and orders against host callbacks', async () => {
    const order = [];

    const immediateDone = new Promise((resolve) => {
        setImmediate(() => {
            order.push('immediate');
            Promise.resolve().then(() => {
                order.push('immediate-promise');
                resolve();
            });
            process.nextTick(() => order.push('immediate-tick'));
        });
    });

    await readFile(import.meta.filename);

    order.push('native');
    const nativeDone = new Promise((resolve) => {
        process.nextTick(() => {
            order.push('native-tick');
            resolve();
        });
    });
    Promise.resolve().then(() => order.push('native-promise'));

    await Promise.all([immediateDone, nativeDone]);

    // A ready I/O completion may run before the check phase. Neither host
    // callback may interrupt the other's tick and promise checkpoint.
    const immediateOrder = 'immediate,immediate-tick,immediate-promise';
    const nativeOrder = 'native,native-promise,native-tick';
    equal(
        order.join(','),
        order[0] === 'immediate'
            ? `${immediateOrder},${nativeOrder}`
            : `${nativeOrder},${immediateOrder}`,
    );
});
