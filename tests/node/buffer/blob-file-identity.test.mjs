// META: {"mode": "differential"}
import { test, assert, assertStrictEquals as equal } from '../../harness/mod.mjs';
import buffer, { Blob, File, Buffer, resolveObjectURL } from 'node:buffer';
import { createRequire } from 'node:module';

test('buffer exports the actual global Blob and File constructors', async () => {
    const require = createRequire(import.meta.url);
    for (const mod of [buffer, require('node:buffer'), require('buffer')]) {
        equal(mod.Blob, globalThis.Blob);
        equal(mod.File, globalThis.File);
    }
    equal(Blob, globalThis.Blob);
    equal(File, globalThis.File);
    equal(buffer.resolveObjectURL, resolveObjectURL);
    const blob = new Blob(['hello'], { type: 'text/plain' });
    const file = new File([blob], 'test.txt', { type: 'text/plain' });
    assert(blob instanceof Blob);
    assert(file instanceof File);
    assert(file instanceof Blob);
    equal(file.size, 5);
    equal(file.name, 'test.txt');
    equal(await file.text(), 'hello');
    equal(await blob.text(), 'hello');
    equal(Buffer.from(await blob.arrayBuffer()).toString(), 'hello');
    // The instanceof check used by Undici must accept non-Blob bodies too.
    equal(Buffer.from('{"ok":true}') instanceof Blob, false);
    equal('text' instanceof Blob, false);
    equal(undefined instanceof Blob, false);
});

test('node:buffer resolves and revokes shared Blob object URLs', async () => {
    const blob = new Blob(['shared contents'], { type: 'text/plain;charset=utf-8' });
    const id = URL.createObjectURL(blob);

    try {
        const resolved = resolveObjectURL(id);
        assert(resolved instanceof Blob);
        equal(resolved.size, blob.size);
        equal(resolved.type, blob.type);
        equal(await resolved.text(), 'shared contents');
        equal(await resolveObjectURL(`${id}?foo=bar`)?.text(), 'shared contents');
        equal(await resolveObjectURL(`${id}#foo`)?.text(), 'shared contents');
        equal(await resolveObjectURL(`${id}?foo=bar#baz`)?.text(), 'shared contents');
        equal(resolveObjectURL('blob:null/not-registered'), undefined);
    } finally {
        URL.revokeObjectURL(id);
    }

    equal(resolveObjectURL(id), undefined);
});
