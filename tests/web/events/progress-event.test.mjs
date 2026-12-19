import { test, assertThrows, assertEquals as equal } from '../../harness/mod.mjs';

test('ProgressEvent stores progress state and inherits Event options', () => {
    const event = new ProgressEvent('progress', {
        bubbles: true,
        cancelable: true,
        composed: true,
        lengthComputable: true,
        loaded: 5,
        total: 10,
    });

    equal(event.type, 'progress');
    equal(event.bubbles, true);
    equal(event.cancelable, true);
    equal(event.composed, true);
    equal(event.lengthComputable, true);
    equal(event.loaded, 5);
    equal(event.total, 10);
    equal(Object.prototype.toString.call(event), '[object ProgressEvent]');
});

test('ProgressEvent converts dictionary members once in Web IDL order', () => {
    const order = [];
    new ProgressEvent('progress', {
        get bubbles() {
            order.push('bubbles');
            return false;
        },
        get cancelable() {
            order.push('cancelable');
            return false;
        },
        get composed() {
            order.push('composed');
            return false;
        },
        get lengthComputable() {
            order.push('lengthComputable');
            return true;
        },
        get loaded() {
            order.push('loaded');
            return 1;
        },
        get total() {
            order.push('total');
            return 2;
        },
    });

    equal(order.join(','), 'bubbles,cancelable,composed,lengthComputable,loaded,total');
});

test('ProgressEvent methods and attributes reject unbranded receivers', () => {
    const loaded = Object.getOwnPropertyDescriptor(ProgressEvent.prototype, 'loaded').get;
    const initEvent = Event.prototype.stopPropagation;

    assertThrows(() => loaded.call({}), TypeError);
    assertThrows(() => initEvent.call({}), TypeError);
});
