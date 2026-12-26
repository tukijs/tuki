// META: {"runtimes":["tuki"]}
import {
    test,
    assertEquals,
    assertStrictEquals as equal,
    assertThrows,
} from '../../harness/mod.mjs';

test('observers convert iterable entryTypes and read dictionary members in Web IDL order', () => {
    const observer = new PerformanceObserver(() => {});
    const reads = [];
    observer.observe({
        get type() {
            reads.push('type');
            return undefined;
        },
        get entryTypes() {
            reads.push('entryTypes');
            return new Set([
                {
                    toString() {
                        reads.push('entry type conversion');
                        return 'mark';
                    },
                },
            ]);
        },
        get buffered() {
            reads.push('buffered');
            return undefined;
        },
    });

    try {
        assertEquals(reads, ['buffered', 'entryTypes', 'entry type conversion', 'type']);
        performance.mark('observer-iterable');
        equal(observer.takeRecords()[0].name, 'observer-iterable');
    } finally {
        observer.disconnect();
        performance.clearMarks('observer-iterable');
    }
});

test('bad options do not commit an observer mode', () => {
    const observer = new PerformanceObserver(() => {});
    assertThrows(() => observer.observe({ entryTypes: ['mark'], buffered: false }), TypeError);
    assertThrows(() => observer.observe({ entryTypes: { 0: 'mark', length: 1 } }), TypeError);
    assertThrows(() => observer.observe({ type: Symbol('mark') }), TypeError);

    try {
        observer.observe({ type: 'mark' });
        performance.mark('observer-after-invalid-options');
        equal(observer.takeRecords()[0].name, 'observer-after-invalid-options');
    } finally {
        observer.disconnect();
        performance.clearMarks('observer-after-invalid-options');
    }
});

test('unsupported or empty entryTypes do not overwrite an observation', () => {
    const observer = new PerformanceObserver(() => {});
    observer.observe({ entryTypes: ['mark'] });

    try {
        observer.observe({ entryTypes: ['unsupported'] });
        observer.observe({ entryTypes: [] });
        performance.mark('observer-still-active');
        equal(observer.takeRecords()[0].name, 'observer-still-active');
    } finally {
        observer.disconnect();
        performance.clearMarks('observer-still-active');
    }
});
