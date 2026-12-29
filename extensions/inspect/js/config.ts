import { primordials } from 'tuki:core/primordials';

// Snapshot names during bootstrap. A global added by user code before the first
// formatted write must not be mistaken for a built-in constructor.
const builtInObjects = new primordials.Set<string>();

export function refreshBuiltinObjectNames(): void {
    const names = primordials.ObjectGetOwnPropertyNames(globalThis);
    const pattern = /^[A-Z][a-zA-Z0-9]+$/;
    for (let i = 0; i < names.length; i++) {
        if (primordials.RegExpPrototypeExec(pattern, names[i]) !== null) {
            primordials.SetPrototypeAdd(builtInObjects, names[i]);
        }
    }
}

refreshBuiltinObjectNames();

export function isBuiltinObjectName(name: string): boolean {
    return primordials.SetPrototypeHas(builtInObjects, name);
}

// The optional Node extension supplies its working-directory lookup for stack formatting.
let cwd: (() => string) | undefined;

export function registerInspectCwd(getCwd: () => string): void {
    cwd = getCwd;
}

export function inspectCwd(): string | undefined {
    return cwd?.();
}
