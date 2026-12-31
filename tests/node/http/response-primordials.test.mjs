// META: {"runtimes":["tuki"]}
import { ServerResponse } from 'node:http';
import { test, assertStrictEquals as equal, assertThrows } from '../../harness/mod.mjs';

function response() {
    return new ServerResponse({ method: 'GET', httpVersion: '1.1', headers: {} });
}

test('HTTP response headers use captured date, map and regular expression intrinsics', () => {
    const message = response();
    const originalNow = Date.now;
    const originalDate = Date.prototype.toUTCString;
    const originalTest = RegExp.prototype.test;
    const originalExec = RegExp.prototype.exec;
    const methods = ['get', 'set', 'has', 'delete', 'entries', 'values', 'keys'];
    const originals = methods.map((name) => Map.prototype[name]);
    const iterator = Map.prototype[Symbol.iterator];
    const unexpected = () => {
        throw new Error('Modified intrinsic was called');
    };

    try {
        Date.now = unexpected;
        Date.prototype.toUTCString = unexpected;
        RegExp.prototype.test = unexpected;
        RegExp.prototype.exec = unexpected;
        for (const name of methods) Map.prototype[name] = unexpected;
        Map.prototype[Symbol.iterator] = unexpected;

        message.setHeader('X-Test', 'safe');
        equal(message.getHeader('x-test'), 'safe');
        equal(message.getHeaderNames()[0], 'x-test');
        equal(message.getRawHeaderNames()[0], 'X-Test');
        equal(message.getHeaders()['x-test'], 'safe');
        message.removeHeader('x-test');
        message.writeHead(200, { 'Content-Length': '0' });
        equal(message.headersSent, true);
    } finally {
        Date.now = originalNow;
        Date.prototype.toUTCString = originalDate;
        RegExp.prototype.test = originalTest;
        RegExp.prototype.exec = originalExec;
        for (let index = 0; index < methods.length; index++) {
            Map.prototype[methods[index]] = originals[index];
        }
        Map.prototype[Symbol.iterator] = iterator;
    }
});

test('HTTP serialization revalidates header arrays changed after setHeader', () => {
    const message = response();
    const values = ['safe'];
    message.setHeader('X-Test', values);
    values[0] = 'unsafe\r\nInjected: value';

    const error = assertThrows(() => message.writeHead(200));

    equal(error.code, 'ERR_INVALID_CHAR');
});

test('chunk framing uses captured Buffer and typed array operations', () => {
    const message = response();
    const bytes = Buffer.from([0, 255, 13, 10, 128]);
    const writes = [];
    message.socket = {
        write(chunk, callback) {
            writes.push(chunk);
            callback();
            return true;
        },
    };
    message.writeHead(200);
    const concat = Buffer.concat;
    const from = Buffer.from;
    const allocUnsafe = Buffer.allocUnsafe;
    const set = Uint8Array.prototype.set;
    const toString = Number.prototype.toString;
    const unexpected = () => {
        throw new Error('Modified framing intrinsic was called');
    };
    try {
        Buffer.concat = unexpected;
        Buffer.from = unexpected;
        Buffer.allocUnsafe = unexpected;
        Uint8Array.prototype.set = unexpected;
        Number.prototype.toString = unexpected;
        message.write(bytes);
        message.end();
    } finally {
        Buffer.concat = concat;
        Buffer.from = from;
        Buffer.allocUnsafe = allocUnsafe;
        Uint8Array.prototype.set = set;
        Number.prototype.toString = toString;
    }

    const wire = Buffer.concat(writes);
    const start = wire.indexOf('\r\n\r\n') + 4;
    equal(wire.subarray(start).toString('hex'), '350d0a00ff0d0a800d0a300d0a0d0a');
});
