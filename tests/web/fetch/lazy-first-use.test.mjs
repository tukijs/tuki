// META: {"runtimes":["tuki"]}
import { test, assertStrictEquals as equal } from '../../harness/mod.mjs';

// Exercise the first use before the test harness writes to Node stdio.
const result = exercise();

function exercise() {
    const originals = [WeakMap.prototype.set, Map.prototype.get, globalThis.URL];
    const unexpected = () => {
        throw new Error('Fetch read a changed intrinsic');
    };
    let source;
    try {
        WeakMap.prototype.set = unexpected;
        Map.prototype.get = unexpected;
        globalThis.URL = unexpected;

        const order = [];
        source = new EventSource(
            {
                toString() {
                    order.push('url');
                    return 'http://127.0.0.1:9/events#fragment';
                },
            },
            {
                get withCredentials() {
                    order.push('options');
                    return true;
                },
            },
        );
        const handler = () => {};
        source.onmessage = handler;
        const response = Response.redirect('https://example.com');
        return {
            order,
            sameHandler: source.onmessage === handler,
            sourceURL: source.url,
            withCredentials: source.withCredentials,
            readyState: source.readyState,
            redirect: response.headers.get('location'),
        };
    } finally {
        source?.close();
        [WeakMap.prototype.set, Map.prototype.get, globalThis.URL] = originals;
    }
}

test('first Fetch and EventSource operations use captured intrinsics', () => {
    equal(result.order.join(','), 'url,options');
    equal(result.sameHandler, true);
    equal(result.sourceURL, 'http://127.0.0.1:9/events');
    equal(result.withCredentials, true);
    equal(result.readyState, EventSource.CONNECTING);
    equal(result.redirect, 'https://example.com/');
});
