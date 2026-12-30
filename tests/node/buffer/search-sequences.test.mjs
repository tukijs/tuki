// META: {"mode": "differential"}
import { Buffer } from 'node:buffer';
import { test, assertStrictEquals as equal } from '../../harness/mod.mjs';

test('byte searches respect view bounds, overlapping candidates and offsets', () => {
    const bytes = Buffer.from('!abababa!').subarray(1, 8);
    const needle = new Uint8Array([0, 97, 98, 97, 0]).subarray(1, 4);
    Object.defineProperty(needle, 'length', { value: 0 });
    equal(bytes.indexOf(needle, 1), 2);
    equal(bytes.lastIndexOf(needle, -2), 4);
    equal(bytes.lastIndexOf(needle, 3), 2);
    equal(bytes.indexOf('aba', -3), 4);
    equal(bytes.includes('aba', 5), false);
    equal(bytes.indexOf('a!'), -1);
    equal(bytes.lastIndexOf('!a'), -1);
    equal(bytes.indexOf(Buffer.from('a')), 0);
    equal(bytes.lastIndexOf('a'), 6);
    equal(bytes.indexOf(Buffer.alloc(0), 8), 7);
    equal(bytes.lastIndexOf('', -1), 6);
});

test('search compares every byte of UTF-16 code units on aligned boundaries', () => {
    const bytes = Buffer.from('ašaaš', 'utf16le');
    equal(bytes.indexOf('š', 0, 'utf16le'), 2);
    equal(bytes.lastIndexOf('a', undefined, 'ucs2'), 6);
    equal(bytes.indexOf('aš', 2, 'utf16le'), 6);
    equal(bytes.includes('šš', 0, 'utf16le'), false);
    equal(Buffer.from([0, 97, 0, 0]).indexOf('a', 0, 'utf16le'), -1);
});

test('shared and aliased needles reflect changes between searches', () => {
    const data = Buffer.from(new SharedArrayBuffer(8));
    data.set([1, 2, 1, 2, 1, 3, 1, 2]);
    const needle = data.subarray(0, 2);
    equal(data.lastIndexOf(needle), 6);
    needle[1] = 3;
    equal(data.indexOf(needle, 1), 4);
    equal(data.lastIndexOf(needle), 4);
});

test('long byte searches use the view window and find the last overlapping match', () => {
    const storage = Buffer.alloc(776, 0x61);
    const bytes = storage.subarray(4, 772);
    const rawNeedle = new Uint8Array([0xff, 0x61, 0x62, 0x61, 0xff]);
    const needle = rawNeedle.subarray(1, 4);
    for (const key of ['length', 'buffer', 'byteOffset', 'byteLength']) {
        Object.defineProperty(needle, key, {
            get() {
                throw new Error('search read a shadowed ' + key);
            },
        });
    }
    bytes.write('abababa', 500);
    storage.write('aba', 773);

    equal(bytes.indexOf(needle), 500);
    equal(bytes.indexOf('aba', 501), 502);
    equal(bytes.lastIndexOf(needle), 504);
    equal(bytes.lastIndexOf(needle, 503), 502);
    equal(bytes.lastIndexOf(needle, -267), 500);
    equal(bytes.indexOf('aba', 505), -1);
    equal(bytes.indexOf('aab', 501), -1);

    // Both views share the same backing store and may overlap.
    equal(bytes.indexOf(bytes.subarray(500, 503)), 500);
    equal(bytes.lastIndexOf(bytes.subarray(500, 503)), 504);
});

test('long shared and resizable searches see changes to bytes and current bounds', () => {
    const shared = Buffer.from(new SharedArrayBuffer(1024));
    const needle = Buffer.from([1, 2]);
    shared.set(needle, 800);
    equal(shared.indexOf(needle), 800);
    equal(shared.lastIndexOf(needle, 799), -1);

    const sharedNeedle = new Uint8Array(new SharedArrayBuffer(2));
    sharedNeedle.set(needle);
    const owned = Buffer.from(shared);
    equal(owned.lastIndexOf(sharedNeedle), 800);
    sharedNeedle[1] = 3;
    equal(owned.lastIndexOf(sharedNeedle), -1);

    const rab = new ArrayBuffer(1024, { maxByteLength: 2048 });
    const tracking = new Uint8Array(rab);
    tracking.set(needle, 800);
    equal(Buffer.prototype.indexOf.call(tracking, needle), 800);
    rab.resize(512);
    equal(Buffer.prototype.lastIndexOf.call(tracking, needle), -1);
});
