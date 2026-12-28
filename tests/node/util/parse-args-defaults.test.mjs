// META: {"mode": "differential"}
import { parseArgs } from 'node:util';
import { test, assertStrictEquals as equal, assertThrows } from '../../harness/mod.mjs';

test('parseArgs validates defaults even when an argument overrides them', () => {
    for (const flag of [
        { type: 'boolean', default: 'false' },
        { type: 'string', default: null },
        { type: 'string', default: ['text'] },
        { type: 'boolean', multiple: true, default: false },
        { type: 'boolean', multiple: true, default: [true, 'false'] },
        { type: 'string', multiple: true, default: ['text', 1] },
    ]) {
        const args = flag.type === 'boolean' ? ['--flag'] : ['--flag', 'value'];
        for (const input of [[], args]) {
            assertThrows(() => parseArgs({ args: input, options: { flag } }), {
                code: 'ERR_INVALID_ARG_TYPE',
            });
        }
    }
});

test('parseArgs applies only own defaults and keeps valid values intact', () => {
    const names = ['one', 'two'];
    const inherited = Object.create({ default: true });
    inherited.type = 'boolean';
    const options = {
        inherited,
        verbose: { type: 'boolean', default: false },
        name: { type: 'string', multiple: true, default: names },
    };
    const { values } = parseArgs({ args: [], options });
    equal(Object.hasOwn(values, 'inherited'), false);
    equal(values.verbose, false);
    equal(values.name, names);
    const explicit = parseArgs({ args: ['--verbose', '--name=three'], options });
    equal(explicit.values.verbose, true);
    equal(explicit.values.name.join(), 'three');
    equal(names.join(), 'one,two');
});
