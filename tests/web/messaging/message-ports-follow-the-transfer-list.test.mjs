// META: {"runtimes":["tuki"]}
// Node 24 does not detach the transfer list of a message posted from a closed port.
import { test, assert, assertStrictEquals as equal } from '../../harness/mod.mjs';

function nextMessage(port) {
    return new Promise((resolve) => {
        port.onmessage = resolve;
    });
}

function assertDetached(port) {
    try {
        structuredClone(0, { transfer: [port] });
    } catch (error) {
        equal(error.name, 'DataCloneError');
        return;
    }

    throw new Error('Expected the port to be detached');
}

test('message events list every transferred port in transfer list order', async () => {
    const { port1: sender, port2: receiver } = new MessageChannel();
    const referenced = new MessageChannel();
    const unreferenced = new MessageChannel();
    const received = nextMessage(receiver);

    sender.postMessage({ port: referenced.port1 }, [unreferenced.port1, referenced.port1]);
    const event = await received;

    equal(event.ports.length, 2);
    equal(event.data.port, event.ports[1]);
    assert(Object.isFrozen(event.ports));

    const answer = nextMessage(unreferenced.port2);
    event.ports[0].postMessage('through the unreferenced port');
    equal((await answer).data, 'through the unreferenced port');

    for (const port of [sender, receiver, referenced.port2, unreferenced.port2, ...event.ports]) {
        port.close();
    }
});

test('message events without transferred ports have an empty port list', async () => {
    const { port1, port2 } = new MessageChannel();
    const received = nextMessage(port2);

    port1.postMessage('plain');
    const event = await received;

    equal(event.data, 'plain');
    equal(event.ports.length, 0);
    port1.close();
    port2.close();
});

test('posting from a closed port still detaches its transfer list', () => {
    const closed = new MessageChannel().port1;
    const { port1, port2 } = new MessageChannel();
    const buffer = new ArrayBuffer(8);

    closed.close();
    closed.postMessage(0, [buffer, port1, port2]);

    equal(buffer.byteLength, 0);
    assertDetached(port1);
    assertDetached(port2);
});

test('posting from a closed port preserves transfer semantics with a replaced iterator', () => {
    const { port1, port2 } = new MessageChannel();
    const buffer = new ArrayBuffer(8);
    const iterator = Array.prototype[Symbol.iterator];
    port1.close();

    try {
        Array.prototype[Symbol.iterator] = () => {
            throw new Error('unexpected array iteration');
        };
        port1.postMessage(0, [buffer]);
    } finally {
        Array.prototype[Symbol.iterator] = iterator;
        port2.close();
    }

    equal(buffer.byteLength, 0);
});
