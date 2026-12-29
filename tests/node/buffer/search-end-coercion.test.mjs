// META: {"runtimes":["tuki"]}
import { Buffer } from 'node:buffer';
import { test, assertStrictEquals as equal } from '../../harness/mod.mjs';

// Tuki accepts an exclusive search end in addition to Node's offset and encoding.
test('search observes the needle length after coercing the exclusive end', () => {
    const bytes = Buffer.from('abba');
    for (const method of ['indexOf', 'lastIndexOf']) {
        const backing = new ArrayBuffer(2, { maxByteLength: 4 });
        const needle = new Uint8Array(backing);
        needle.set([97, 99]);
        let calls = 0;
        const end = {
            valueOf() {
                calls++;
                backing.resize(1);
                return 4;
            },
        };
        equal(bytes[method](needle, undefined, end), 0);
        equal(calls, 1);
    }
});

test('coercion can empty the needle before any byte is read', () => {
    const bytes = Buffer.from('abc');
    const backing = new ArrayBuffer(1, { maxByteLength: 2 });
    const needle = new Uint8Array(backing);
    const end = {
        valueOf() {
            backing.resize(0);
            return 3;
        },
    };
    equal(bytes.indexOf(needle, 1, end), 1);
});
