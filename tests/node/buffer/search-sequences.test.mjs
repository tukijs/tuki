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
