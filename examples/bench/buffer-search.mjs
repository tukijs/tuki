// Run directly with a release CLI or Node. Setup and two warm-up batches are untimed.
import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';

const size = 64 * 1024;
const data = Buffer.alloc(size, 0x61);
const delimiter = Buffer.from('\r\n\r\n');
const framed = Buffer.from(data);
delimiter.copy(framed, size - delimiter.length);
const prefix = Buffer.from('aaaab');
const wide = Buffer.from('a'.repeat(size / 2), 'utf16le');
const small = Buffer.from('GET / HTTP/1.1\r\n');
const headers = Buffer.from(
    'GET / HTTP/1.1\r\n' + 'X-Example: request-header-value\r\n'.repeat(100) + '\r\n',
);
const cases = [
    ['header-end', 512, () => headers.indexOf(delimiter), headers.length - delimiter.length],
    ['buffer-miss', 32, () => data.indexOf(delimiter), -1],
    ['string-late', 32, () => framed.indexOf('\r\n\r\n'), size - delimiter.length],
    ['reverse-miss', 32, () => data.lastIndexOf(delimiter), -1],
    ['repeated-prefix', 16, () => data.includes(prefix), false],
    ['utf16le-miss', 32, () => wide.indexOf('xy', 0, 'utf16le'), -1],
    ['small-early', 20000, () => small.indexOf('GET'), 0],
    ['numeric-control', 32, () => data.indexOf(13), -1],
];

for (const [name, iterations, search, expected] of cases) {
    function batch() {
        for (let i = 0; i < iterations; i++) {
            if (search() !== expected) throw new Error('Incorrect search result for ' + name);
        }
    }
    batch();
    batch();
    const start = performance.now();
    batch();
    const ms = performance.now() - start;
    console.log(JSON.stringify({ name, iterations, ms }));
}
