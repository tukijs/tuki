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

test('byte search honors the explicit exclusive end and its coercion', () => {
    const data = Buffer.alloc(4096);
    const needle = Buffer.from('tag');
    data.write('tag', 255);
    data.write('tag', 1023);

    equal(data.indexOf(needle, 0, 257), -1);
    equal(data.indexOf(needle, 128, 258), 255);
    equal(data.lastIndexOf(needle, 2048, 1025), 255);
    equal(data.lastIndexOf(needle, 2048, 1026), 1023);

    let calls = 0;
    const end = {
        valueOf() {
            calls++;
            needle[0] = 0x66;
            data.write('fag', 512);
            return 2048;
        },
    };
    equal(data.indexOf(needle, 0, end), 512);
    equal(calls, 1);
});

test('long zero-position matches preserve the signed offset', () => {
    const bytes = Buffer.alloc(1024);
    const needle = Buffer.alloc(256);
    equal(Object.is(bytes.indexOf(needle, -0), -0), true);
    equal(Object.is(bytes.lastIndexOf(needle, -0), -0), true);
    equal(Object.is(bytes.indexOf(needle, 0), 0), true);
    equal(Object.is(bytes.lastIndexOf(needle, 0), 0), true);
});
