// The optional Node extension supplies its working-directory lookup for stack formatting.
let cwd: (() => string) | undefined;

export function registerInspectCwd(getCwd: () => string): void {
    cwd = getCwd;
}

export function inspectCwd(): string | undefined {
    return cwd?.();
}
