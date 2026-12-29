// META: {"mode":"differential"}
import process, { getActiveResourcesInfo } from 'node:process';
import { test, assert, assertStrictEquals as equal } from '../../harness/mod.mjs';

function count(resources, type) {
    let result = 0;
    for (const resource of resources) {
        if (resource === type) result++;
    }
    return result;
}

test('process.getActiveResourcesInfo reports referenced timer handles', () => {
    equal(getActiveResourcesInfo, process.getActiveResourcesInfo);
    equal(getActiveResourcesInfo, globalThis.process.getActiveResourcesInfo);

    const before = getActiveResourcesInfo();
    assert(Array.isArray(before), 'returns an array');
    for (const resource of before) equal(typeof resource, 'string');

    const timeout = setTimeout(() => {}, 60_000);
    equal(count(getActiveResourcesInfo(), 'Timeout'), count(before, 'Timeout') + 1);
    timeout.unref();
    equal(count(getActiveResourcesInfo(), 'Timeout'), count(before, 'Timeout'));
    timeout.ref();
    equal(count(getActiveResourcesInfo(), 'Timeout'), count(before, 'Timeout') + 1);
    timeout[Symbol.dispose]();
    equal(count(getActiveResourcesInfo(), 'Timeout'), count(before, 'Timeout'));

    const immediate = setImmediate(() => {});
    equal(count(getActiveResourcesInfo(), 'Immediate'), count(before, 'Immediate') + 1);
    clearImmediate(immediate);
    equal(count(getActiveResourcesInfo(), 'Immediate'), count(before, 'Immediate'));
});
