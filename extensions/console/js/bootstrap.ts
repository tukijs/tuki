import console from 'tuki:console/console';
import { readLine } from 'tuki:console/ops';
import { primordials } from 'tuki:core/primordials';

primordials.ObjectDefineProperty(globalThis, 'console', {
    value: console,
    writable: true,
    enumerable: false,
    configurable: true,
});

const { String: StringCtor, StringPrototypeToLowerCase, StringPrototypeReplace } = primordials;

function alert(message = '') {
    readLine(StringCtor(message) + ' [Press Enter] ');
}

function confirm(message = '') {
    const answer = readLine(StringCtor(message) + ' [y/N] ');

    if (answer == null) return false;

    const normalized = StringPrototypeToLowerCase(StringPrototypeReplace(answer, /^\s+|\s+$/g, ''));

    return normalized === 'y' || normalized === 'yes';
}

function prompt(message = '', defaultValue = '') {
    const text = StringCtor(message);
    const fallback = StringCtor(defaultValue);
    const answer = readLine(text + (fallback === '' ? ' ' : ' [' + fallback + '] '));

    return answer == null ? null : answer === '' ? fallback : answer;
}

const dialogs = { alert, confirm, prompt };

for (const name of primordials.ObjectKeys(dialogs)) {
    primordials.ObjectDefineProperty(globalThis, name, {
        value: dialogs[name],
        writable: true,
        enumerable: false,
        configurable: true,
    });
}
