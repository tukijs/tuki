import { primordials } from 'tuki:core/primordials';
import { internalEnvironment } from 'tuki:node/environment';
import { channel } from 'node:diagnostics_channel';
import { commonjsBuiltin } from 'tuki:core/ops';
import { console, configureConsole, refreshBuiltinObjectNames } from 'tuki:console/console';
import { processPrintDiagnostic } from 'tuki:node/ops';
import { registerWarningWriter, isDefaultStdio } from 'tuki:node/stdio-config';
import { consoleColorsEnabled, getColorDepth } from 'tuki:node/tty-color';

let processModule: any;

function processObject() {
    return (processModule ??= commonjsBuiltin('node:process').default);
}

const channels = {
    __proto__: null,
    log: channel('console.log'),
    info: channel('console.info'),
    debug: channel('console.debug'),
    warn: channel('console.warn'),
    error: channel('console.error'),
};

// Node globals are installed after the independent console has bootstrapped.
refreshBuiltinObjectNames();

configureConsole({
    stdout: () => processObject().stdout,
    stderr: () => processObject().stderr,
    shouldColorize(stream: any, native: boolean) {
        if (native) {
            return consoleColorsEnabled();
        }
        if (
            primordials.ObjectGetOwnPropertyDescriptor(internalEnvironment(), 'FORCE_COLOR')
                ?.value !== undefined
        ) {
            return getColorDepth() > 2;
        }
        return (
            stream?.isTTY &&
            (typeof stream.getColorDepth === 'function' ? stream.getColorDepth() > 2 : true)
        );
    },
    emitWarning: (message) => processObject().emitWarning(message),
    publish(name, args) {
        const diagnostics = channels[name];
        if (diagnostics.hasSubscribers) diagnostics.publish(args);
    },
    clear(stream: any) {
        if (
            stream?.isTTY &&
            typeof stream.write === 'function' &&
            primordials.ObjectGetOwnPropertyDescriptor(internalEnvironment(), 'TERM')?.value !==
                'dumb'
        ) {
            stream.write('\x1b[1;1H');
            stream.write('\x1b[0J');
        }
    },
});

const writeWarning = console.error;
registerWarningWriter((message) => {
    if (isDefaultStdio(2, console._stderr) && processPrintDiagnostic(message)) return;
    writeWarning(message);
});
