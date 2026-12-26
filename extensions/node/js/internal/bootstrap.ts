import { lazyModule } from 'tuki:core/lazy';
import { commonjsBuiltin } from 'tuki:core/ops';
import { navigatorIdentity, osAvailableParallelism, processCwd } from 'tuki:node/ops';
import { primordials } from 'tuki:core/primordials';
import { registerInspectCwd } from 'tuki:inspect/config';

registerInspectCwd(() => {
    const process = globalThis.process;

    return typeof process?.cwd === 'function' ? process.cwd() : processCwd();
});

const {
    ObjectDefineProperty,
    ObjectFreeze,
    ObjectGetOwnPropertyDescriptor,
    ReflectApply,
    StringPrototypeSlice,
    StringPrototypeToUpperCase,
    TypeError,
} = primordials;

// Node defines these globals as accessors. Assignment replaces the value but keeps the
// accessor. The modules load on first access so unused globals cost nothing at startup.
function defineLazyGlobal(name: string, load: () => unknown): void {
    let loaded = false;
    let value: unknown;

    ObjectDefineProperty(globalThis, name, {
        get: {
            get() {
                if (!loaded) {
                    value = load();
                    loaded = true;
                }

                return value;
            },
        }.get,
        set: {
            set(replacement: unknown) {
                value = replacement;
                loaded = true;
            },
        }.set,
        enumerable: false,
        configurable: true,
    });
}

defineLazyGlobal('Buffer', () => commonjsBuiltin('node:buffer').Buffer);
const loadProcess = lazyModule<typeof import('tuki:node/process-core')>('tuki:node/process-core');
defineLazyGlobal('process', () => loadProcess().default);

// Node's legacy global is the global object itself, not a wrapper.
ObjectDefineProperty(globalThis, 'global', {
    value: globalThis,
    writable: true,
    enumerable: true,
    configurable: true,
});

const loadLocks = lazyModule<typeof import('tuki:workers/locks')>('tuki:workers/locks');
const initializeNavigator = {};
const DateTimeFormat = Intl.DateTimeFormat;
const resolvedOptions = DateTimeFormat.prototype.resolvedOptions;

let identity: [string, string, string] | undefined;

function hostIdentity(): [string, string, string] {
    return (identity ??= navigatorIdentity());
}

function defaultLanguage(): string {
    return ReflectApply(resolvedOptions, new DateTimeFormat(), []).locale || 'en-US';
}

function navigatorPlatform(platform: string, arch: string): string {
    switch (platform) {
        case 'darwin':
            return 'MacIntel';
        case 'win32':
            return 'Win32';
        case 'linux':
            return `Linux ${arch === 'x64' ? 'x86_64' : arch === 'ia32' ? 'i686' : arch}`;
        case 'freebsd':
        case 'openbsd': {
            const name = platform === 'freebsd' ? 'FreeBSD' : 'OpenBSD';
            return `${name} ${arch === 'x64' ? 'amd64' : arch === 'ia32' ? 'i386' : arch}`;
        }
        case 'sunos':
            return `SunOS ${arch === 'ia32' ? 'i86pc' : arch}`;
        case 'aix':
            return 'AIX';
        default:
            return `${StringPrototypeToUpperCase(platform[0])}${StringPrototypeSlice(platform, 1)} ${arch}`;
    }
}

class Navigator {
    #parallelism: number | undefined;
    #languages: readonly string[] | undefined;
    #userAgent: string | undefined;
    #platform: string | undefined;

    constructor(token: object | undefined = undefined) {
        if (token !== initializeNavigator) {
            const error = new TypeError('Illegal constructor') as TypeError & { code: string };
            error.code = 'ERR_ILLEGAL_CONSTRUCTOR';
            throw error;
        }
    }

    get locks() {
        if (!(#parallelism in this)) throw new TypeError('Illegal invocation');
        return loadLocks().locks;
    }

    get hardwareConcurrency(): number {
        return (this.#parallelism ??= osAvailableParallelism());
    }

    get language(): string {
        return defaultLanguage();
    }

    get languages(): readonly string[] {
        return (this.#languages ??= ObjectFreeze([defaultLanguage()]));
    }

    get userAgent(): string {
        return (this.#userAgent ??= `Tuki/${hostIdentity()[2]}`);
    }

    get platform(): string {
        if (this.#platform === undefined) {
            const metadata = hostIdentity();
            this.#platform = navigatorPlatform(metadata[0], metadata[1]);
        }

        return this.#platform;
    }
}

const navigatorMembers = [
    'hardwareConcurrency',
    'language',
    'languages',
    'userAgent',
    'platform',
    'locks',
];

for (let index = 0; index < navigatorMembers.length; index++) {
    ObjectDefineProperty(Navigator.prototype, navigatorMembers[index], { enumerable: true });
}

const navigatorInstance = new Navigator(initializeNavigator);

ObjectDefineProperty(globalThis, 'Navigator', {
    value: Navigator,
    writable: true,
    enumerable: false,
    configurable: true,
});

ObjectDefineProperty(globalThis, 'navigator', {
    get: ObjectGetOwnPropertyDescriptor(
        {
            get navigator() {
                return navigatorInstance;
            },
        },
        'navigator',
    ).get,
    enumerable: true,
    configurable: true,
});
