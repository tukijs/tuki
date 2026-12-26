import nodeConsole, { Console, log } from 'node:console';

function assert(value, message) {
    if (!value) throw new Error(message);
}

function equal(actual, expected) {
    assert(actual === expected, `Expected ${expected}, got ${actual}`);
}

assert(!('process' in globalThis), 'process leaked into the console-only runtime');
assert(!('Buffer' in globalThis), 'Buffer leaked into the console-only runtime');
equal(nodeConsole, console);
equal(console.Console, Console);
equal(log, console.log);
assert(console instanceof Console, 'global console is not a Console');
equal(typeof console._stdout, 'function');
equal(typeof console._stderr, 'function');
equal('configureConsole' in (await import('node:console')), false);

console.log('native %d', 42);
console.error('native error');

const stdout = [];
const stderr = [];
const instance = Console({
    stdout: (chunk) => stdout.push(chunk),
    stderr: (chunk) => stderr.push(chunk),
    groupIndentation: 3,
    inspectOptions: { depth: 1 },
});
const detached = instance.log;
detached('%s %d', 'value', 42);
instance.group('group');
instance.log({ a: 1 });
instance.error('error');
instance.groupEnd();
instance.countReset('missing');
instance.timeEnd('missing');

equal(stdout.join(''), 'value 42\ngroup\n   { a: 1 }\n');
equal(
    stderr.join(''),
    "   error\nCount for 'missing' does not exist\nNo such label 'missing' for console.timeEnd()\n",
);

const chunks = [];
const writer = {
    write(chunk) {
        equal(this, writer);
        chunks.push(chunk);
    },
};
new Console(writer).log('write only');
new Console(writer, (chunk) => chunks.push(chunk)).warn('mixed');
new Console((chunk) => chunks.push(chunk)).log('function only');

function both() {
    throw new Error('write must take priority over the function');
}
both.write = (chunk) => chunks.push(chunk);
new Console(both, undefined, false).log('write takes priority');
equal(chunks.join(''), 'write only\nmixed\nfunction only\nwrite takes priority\n');

const boom = new Error('write failed');
const failing = () => {
    throw boom;
};
new Console(failing).log('ignored');
new Console({ write: failing }).log('ignored');
for (const sink of [failing, { write: failing }]) {
    let error;
    try {
        new Console(sink, undefined, false).log('not ignored');
    } catch (caught) {
        error = caught;
    }
    equal(error, boom);
}

let invalid;
try {
    new Console({ stdout: writer, colorMode: {} });
} catch (error) {
    invalid = error;
}
equal(invalid?.code, 'ERR_INVALID_ARG_VALUE');
equal(
    invalid?.message,
    "The argument 'colorMode' must be one of: 'auto', true, false. Received {}",
);

const original = console._stdout;
console._stdout = (chunk) => chunks.push(chunk);
try {
    console.log('reassigned');
} finally {
    console._stdout = original;
}
equal(chunks[chunks.length - 1], 'reassigned\n');

const originalMapGet = Map.prototype.get;
try {
    Map.prototype.get = () => {
        throw new Error('mutable Map.prototype.get');
    };
    instance.count('primordial');
} finally {
    Map.prototype.get = originalMapGet;
}
equal(stdout[stdout.length - 1], 'primordial: 1\n');
