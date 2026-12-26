import { builtinModules, createRequire, isBuiltin, Module, runMainFile } from 'tuki:core/commonjs';
import {
    commonjsBuiltin,
    setSourceMapSupport,
    sourceMapId,
    sourceMapPayload,
    sourceMapSupport,
    stripTypescriptTypes,
} from 'tuki:core/ops';
import { primordials } from 'tuki:core/primordials';
import {
    codedError,
    invalidArgType,
    invalidArgValue,
    validateBoolean,
    validateObject,
    validateString,
} from 'tuki:node/errors';
import { nativePath } from 'tuki:node/path-impl';
import { registerHooks } from 'tuki:node/module-hooks';
import { SourceMap } from 'tuki:node/source-map';
import process from 'node:process';
import { optionalEnv } from 'tuki:node/process-core';

const {
    Error,
    SyntaxError,
    TypeError,
    ArrayIsArray,
    ArrayPrototypePush,
    ArrayPrototypeSlice,
    ArrayPrototypeUnshift,
    JSONParse,
    ObjectCreate,
    ObjectFreeze,
    ReflectApply,
    RegExpPrototypeExec,
    Map,
    MapPrototypeDelete,
    MapPrototypeGet,
    MapPrototypeSet,
    StringPrototypeCharAt,
    StringPrototypeIncludes,
    StringPrototypeIndexOf,
    StringPrototypeSlice,
    StringPrototypeSplit,
    StringPrototypeStartsWith,
} = primordials;

// node:url and node:fs live in optional extensions, so they load on first use.
function url(): typeof import('node:url') {
    return commonjsBuiltin('node:url').default as typeof import('node:url');
}

type NodeURL = InstanceType<ReturnType<typeof url>['URL']>;

function isURL(value: unknown): value is NodeURL {
    return value instanceof url().URL;
}

function fs(): typeof import('node:fs') {
    return commonjsBuiltin('node:fs').default as typeof import('node:fs');
}

const emittedWarnings = ObjectCreate(null);

function warnOnce(key: string, message: string, type = 'Warning', code: string = key): void {
    if (emittedWarnings[key]) {
        return;
    }

    emittedWarnings[key] = true;

    if (type === 'ExperimentalWarning') {
        process.emitWarning(message, type);
    } else {
        process.emitWarning(message, type, code);
    }
}

let sourceMapsSupport = supportObject(sourceMapSupport());

function supportObject([enabled, nodeModules, generatedCode]: boolean[]) {
    return ObjectFreeze({ __proto__: null, enabled, nodeModules, generatedCode });
}

/** The same frozen object until the support changes, as in Node. */
export function getSourceMapsSupport() {
    const current = sourceMapSupport();

    if (
        current[0] !== sourceMapsSupport.enabled ||
        current[1] !== sourceMapsSupport.nodeModules ||
        current[2] !== sourceMapsSupport.generatedCode
    ) {
        sourceMapsSupport = supportObject(current);
    }

    return sourceMapsSupport;
}

/**
 * Choose whether modules compiled from now on record the maps their `sourceMappingURL`
 * comments link to, and whether stack traces use recorded maps. Tuki's own TypeScript
 * maps always apply.
 */
export function setSourceMapsSupport(enabled: unknown, options: unknown = {}): void {
    validateBoolean(enabled, 'enabled');
    validateObject(options, 'options');

    const { nodeModules = false, generatedCode = false } = options as {
        nodeModules?: unknown;
        generatedCode?: unknown;
    };

    validateBoolean(nodeModules, 'options.nodeModules');
    validateBoolean(generatedCode, 'options.generatedCode');
    setSourceMapSupport(enabled, nodeModules, generatedCode);
}

const leadingProtocol = /^\w+:\/\//;
const sourceMapCache = new Map<string, { id: number; sourceMap: SourceMap }>();

function isUnderNodeModules(path: string): boolean {
    return (
        StringPrototypeIncludes(path, '/node_modules/') ||
        (process.platform === 'win32' && StringPrototypeIncludes(path, '\\node_modules\\'))
    );
}

/** The source map of a module, by file path or URL. Node returns undefined for any failure. */
export function findSourceMap(sourceURL: unknown): SourceMap | undefined {
    if (typeof sourceURL !== 'string' || StringPrototypeStartsWith(sourceURL, 'node:')) {
        return undefined;
    }

    if (!getSourceMapsSupport().nodeModules && isUnderNodeModules(sourceURL)) {
        return undefined;
    }

    let key = sourceURL;

    if (RegExpPrototypeExec(leadingProtocol, key) === null) {
        try {
            key = url().pathToFileURL(key).href;
        } catch {
            return undefined;
        }
    }

    const id = sourceMapId(key);

    if (id === undefined) {
        MapPrototypeDelete(sourceMapCache, key);
        return undefined;
    }

    const cached = MapPrototypeGet(sourceMapCache, key);

    if (cached !== undefined && cached.id === id) {
        return cached.sourceMap;
    }

    const payload = sourceMapPayload(key);

    if (payload === undefined) {
        return undefined;
    }

    const sourceMap = new SourceMap(JSONParse(payload[0]), { lineLengths: payload[1] });

    MapPrototypeSet(sourceMapCache, key, { id, sourceMap });

    return sourceMap;
}

export const constants = ObjectFreeze({
    __proto__: null,
    compileCacheStatus: ObjectFreeze({
        __proto__: null,
        FAILED: 0,
        ENABLED: 1,
        ALREADY_ENABLED: 2,
        DISABLED: 3,
    }),
});

/** Tuki has no on-disk compile cache, so enabling it always fails. */
export function enableCompileCache(_options?: unknown) {
    return {
        status: constants.compileCacheStatus.FAILED,
        message: 'Tuki does not support the module compile cache',
    };
}

export function flushCompileCache(): void {}

export function getCompileCacheDir(): undefined {
    return undefined;
}

/**
 * Tuki has no customization hooks. Registering warns once and does nothing, so code
 * that registers optional hooks keeps running.
 */
export function register(specifier: unknown, _parentURL?: unknown, _options?: unknown): void {
    if (typeof specifier !== 'string' && !isURL(specifier)) {
        throw invalidArgType('specifier', 'of type string or an instance of URL', specifier);
    }

    warnOnce('TUKI_MODULE_HOOKS', 'module.register() hooks are not supported by Tuki');
}

function typeScriptSyntaxError(code: string, message: string) {
    return codedError(SyntaxError, code, message);
}

/**
 * Remove TypeScript types. `strip` mode blanks them out so positions stay the same, and
 * `transform` mode also compiles syntax such as enums.
 */
export function stripTypeScriptTypes(code: unknown, options: unknown = {}): string {
    validateString(code, 'code');
    validateObject(options, 'options');

    const {
        mode = 'strip',
        sourceMap = false,
        sourceUrl = '',
    } = options as { mode?: unknown; sourceMap?: unknown; sourceUrl?: unknown };

    if (mode !== 'strip' && mode !== 'transform') {
        throw invalidArgValue('options.mode', mode, "must be one of: 'strip', 'transform'");
    }

    if (mode === 'strip' && sourceMap !== false && sourceMap !== undefined) {
        throw invalidArgValue('options.sourceMap', sourceMap, 'must be one of: false, undefined');
    }

    validateBoolean(sourceMap, 'options.sourceMap');
    validateString(sourceUrl, 'options.sourceUrl');
    warnOnce(
        'stripTypeScriptTypes',
        'stripTypeScriptTypes is an experimental feature and might change at any time',
        'ExperimentalWarning',
    );

    const result = stripTypescriptTypes(code, mode === 'transform', sourceMap, sourceUrl);

    if (result[0] === 'invalid') {
        throw typeScriptSyntaxError('ERR_INVALID_TYPESCRIPT_SYNTAX', result[1]);
    }

    if (result[0] === 'unsupported') {
        throw typeScriptSyntaxError('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX', result[1]);
    }

    if (result[0] !== 'ok') {
        throw codedError(
            Error,
            'ERR_NOT_IMPLEMENTED',
            'module.stripTypeScriptTypes requires TypeScript support in this Tuki build',
        );
    }

    const output = result[1];

    // A source map names the source itself, so Node adds no sourceURL comment with one.
    if (sourceMap) {
        return `${output}\n\n//# sourceMappingURL=${result[2]}`;
    }

    return sourceUrl === '' ? output : `${output}\n\n//# sourceURL=${sourceUrl}`;
}

/**
 * Built-in ES module namespaces in Tuki are created from the CommonJS exports when they
 * load, so there is nothing to synchronize afterwards.
 */
export function syncBuiltinESMExports(): void {}

// Node's NODE_PATH, ~/.node_modules, ~/.node_libraries and <prefix>/lib/node. Tuki
// reports them but does not search them.
export const globalPaths: string[] = [];

function initPaths(): void {
    const home = optionalEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME');
    const prefix = nativePath.resolve(process.execPath, '..', '..');
    const paths = [nativePath.resolve(prefix, 'lib', 'node')];

    if (home) {
        ArrayPrototypeUnshift(paths, nativePath.resolve(home, '.node_libraries'));
        ArrayPrototypeUnshift(paths, nativePath.resolve(home, '.node_modules'));
    }

    const nodePath = optionalEnv('NODE_PATH');
    const extra = nodePath ? StringPrototypeSplit(nodePath, nativePath.delimiter) : [];
    const resolved = [];

    for (const entry of extra) {
        if (entry) {
            ArrayPrototypePush(resolved, entry);
        }
    }

    globalPaths.length = 0;

    for (const entry of [...resolved, ...paths]) {
        ArrayPrototypePush(globalPaths, entry);
    }
}

initPaths();

function isRelativeRequest(request: string): boolean {
    if (StringPrototypeCharAt(request, 0) !== '.') {
        return false;
    }

    if (request.length === 1) {
        return true;
    }

    const second = StringPrototypeCharAt(request, 1);

    return second === '.' || second === '/' || (process.platform === 'win32' && second === '\\');
}

function resolveLookupPaths(request: unknown, parent?: any): string[] | null {
    validateString(request, 'request');

    if (isBuiltin(request)) {
        return null;
    }

    if (!isRelativeRequest(request)) {
        const parentPaths = parent?.paths;
        const paths =
            ArrayIsArray(parentPaths) && parentPaths.length > 0
                ? [...parentPaths, ...globalPaths]
                : ArrayPrototypeSlice(globalPaths);

        return paths.length > 0 ? paths : null;
    }

    if (!parent?.id || !parent.filename) {
        return ['.'];
    }

    return [nativePath.dirname(parent.filename)];
}

/** Resolve `request` as a file or directory inside each of `paths`, without node_modules. */
function findPath(request: unknown, paths: unknown, _isMain?: unknown): string | false {
    validateString(request, 'request');

    const absolute = nativePath.isAbsolute(request);
    const searchPaths = absolute ? [''] : paths;

    if (!ArrayIsArray(searchPaths)) {
        return false;
    }

    for (const directory of searchPaths) {
        const candidate = nativePath.resolve(directory, request);
        const require = createRequire(nativePath.join(nativePath.dirname(candidate), 'noop.js'));

        try {
            return require.resolve(candidate);
        } catch (error) {
            if (error?.code !== 'MODULE_NOT_FOUND') {
                throw error;
            }
        }
    }

    return false;
}

/** 0 for a file, 1 for a directory and a negative errno on failure, as in Node. */
function stat(filename: unknown): number {
    validateString(filename, 'filename');

    try {
        return fs().statSync(filename).isDirectory() ? 1 : 0;
    } catch (error) {
        return typeof error?.errno === 'number' ? error.errno : -2;
    }
}

function invalidPackageConfig(path: string, message: string) {
    return codedError(
        Error,
        'ERR_INVALID_PACKAGE_CONFIG',
        `Invalid package config ${path}.${message ? ` ${message}` : ''}`,
    );
}

/** The fields of `<directory>/package.json` that module resolution uses. */
function readPackage(directory: unknown) {
    validateString(directory, 'path');

    const pjsonPath = nativePath.resolve(directory, 'package.json');
    let text: string;

    try {
        text = fs().readFileSync(pjsonPath, 'utf8');
    } catch {
        return { __proto__: null, type: 'none', exists: false, pjsonPath };
    }

    let parsed: any;

    try {
        parsed = JSONParse(text);
    } catch (error) {
        throw invalidPackageConfig(pjsonPath, error.message);
    }

    const result: Record<string, unknown> = { __proto__: null } as any;

    for (const key of ['name', 'main', 'exports', 'imports']) {
        if (parsed?.[key] !== undefined) {
            result[key] = parsed[key];
        }
    }

    const type = parsed?.type;

    result.type = type === 'module' || type === 'commonjs' ? type : 'none';
    result.exists = true;
    result.pjsonPath = pjsonPath;

    return result;
}

function preloadModules(requests: unknown): void {
    if (!ArrayIsArray(requests)) {
        return;
    }

    const require = createRequire(nativePath.join(process.cwd(), '[preload]'));

    for (const request of requests) {
        require(request);
    }
}

function debug(): void {
    warnOnce('DEP0077', 'Module._debug is deprecated.');
}

function nearestPackageJson(start: string): string | undefined {
    let directory = start;

    while (true) {
        const candidate = nativePath.join(directory, 'package.json');

        if (stat(candidate) === 0) {
            return candidate;
        }

        const parent = nativePath.dirname(directory);

        if (parent === directory) {
            return undefined;
        }

        directory = parent;
    }
}

function packageName(specifier: string): string {
    const separator = StringPrototypeIndexOf(specifier, '/');

    if (StringPrototypeStartsWith(specifier, '@')) {
        const scopeEnd = StringPrototypeIndexOf(specifier, '/', separator + 1);

        return scopeEnd === -1 ? specifier : StringPrototypeSlice(specifier, 0, scopeEnd);
    }

    return separator === -1 ? specifier : StringPrototypeSlice(specifier, 0, separator);
}

/** The package.json that owns `specifier`, resolved from `base`. */
export function findPackageJSON(specifier: unknown, base: unknown = 'data:'): string | undefined {
    if (arguments.length === 0) {
        throw codedError(
            TypeError,
            'ERR_MISSING_ARGS',
            'The "specifier" argument must be specified',
        );
    }

    if (isURL(specifier)) {
        specifier = specifier.href;
    }

    validateString(specifier, 'specifier');

    let parentURL: NodeURL;

    if (isURL(base)) {
        parentURL = base;
    } else {
        validateString(base, 'base');
        parentURL = nativePath.isAbsolute(base) ? url().pathToFileURL(base) : new (url().URL)(base);
    }

    const bare =
        specifier !== '' &&
        StringPrototypeCharAt(specifier, 0) !== '.' &&
        StringPrototypeCharAt(specifier, 0) !== '/' &&
        !url().URL.canParse(specifier);

    if (bare) {
        const name = packageName(specifier);
        let directory = nativePath.dirname(url().fileURLToPath(parentURL));

        while (true) {
            const candidate = nativePath.join(directory, 'node_modules', name, 'package.json');

            if (stat(candidate) === 0) {
                return candidate;
            }

            const parent = nativePath.dirname(directory);

            if (parent === directory) {
                break;
            }

            directory = parent;
        }

        throw codedError(
            Error,
            'ERR_MODULE_NOT_FOUND',
            `Cannot find package '${name}' imported from ${url().fileURLToPath(parentURL)}`,
        );
    }

    const target = url().fileURLToPath(new (url().URL)(specifier, parentURL));

    return nearestPackageJson(stat(target) === 1 ? target : nativePath.dirname(target));
}

/** Run a file as the main entry point, as `node <file>` does. */
function moduleRunMain(main: unknown = process.argv[1]): void {
    validateString(main, 'main');

    const filename = ReflectApply(Module._resolveFilename, Module, [
        nativePath.resolve(main),
        null,
        true,
    ]);

    runMainFile(filename);
}

const statics = {
    SourceMap,
    _debug: debug,
    _findPath: findPath,
    _initPaths: initPaths,
    _pathCache: ObjectCreate(null),
    _preloadModules: preloadModules,
    _readPackage: readPackage,
    _resolveLookupPaths: resolveLookupPaths,
    _stat: stat,
    constants,
    enableCompileCache,
    findPackageJSON,
    findSourceMap,
    flushCompileCache,
    getCompileCacheDir,
    getSourceMapsSupport,
    globalPaths,
    register,
    registerHooks,
    runMain: moduleRunMain,
    setSourceMapsSupport,
    stripTypeScriptTypes,
    syncBuiltinESMExports,
};

for (const name in statics) {
    (Module as any)[name] = statics[name];
}

export {
    builtinModules,
    createRequire,
    isBuiltin,
    Module,
    registerHooks,
    SourceMap,
    moduleRunMain as runMain,
};

export const _cache = Module._cache;
export const _extensions = Module._extensions;
export const _load = Module._load;
export const _resolveFilename = Module._resolveFilename;
export const _nodeModulePaths = Module._nodeModulePaths;
// Like Node, _readPackage, _stat, wrap and wrapper exist only on Module.
export {
    debug as _debug,
    findPath as _findPath,
    initPaths as _initPaths,
    preloadModules as _preloadModules,
    resolveLookupPaths as _resolveLookupPaths,
};
export const _pathCache = statics._pathCache;

export default Module;
