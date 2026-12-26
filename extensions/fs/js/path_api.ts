// Path-based operations shared by node:fs and node:fs/promises. Argument handling,
// error reporting, Stats and Dirent follow Node's lib/fs.js, lib/internal/fs/promises.js
// and lib/internal/fs/utils.js.
//
// Each `*Async` function validates its arguments synchronously and returns a promise.
// Callback APIs call it directly, so validation errors throw as in Node, and promise APIs
// call it from an async function, so the same errors reject.

import {
    fdSync,
    fdAsync,
    pathSync,
    pathAsync,
    pathTimesSync,
    pathTimesAsync,
    internalModuleStat,
    readFileSync as nativeReadFileSync,
    readFileAsync as nativeReadFileAsync,
    writeFileSync as nativeWriteFileSync,
    writeFileAsync as nativeWriteFileAsync,
} from 'tuki:fs/ops';
import { primordials } from 'tuki:core/primordials';
import { lazyModule } from 'tuki:core/lazy';
import {
    invalidArgValue,
    validateBoolean,
    validateInt32,
    validateInteger,
    validateUint32,
} from 'tuki:node/errors';
import { nativePath } from 'tuki:node/path-impl';
import {
    constants,
    encodeName,
    getOptions,
    getValidatedPath,
    getValidMode,
    parseFileMode,
    readResult,
    rethrowFsError,
    fsPromise,
    stringToFlags,
    toUnixTimestamp,
    writeData,
} from 'tuki:fs/helpers';

const {
    BigInt,
    Date,
    Number,
    Symbol,
    ArrayPrototypePop,
    ArrayPrototypePush,
    FunctionPrototypeCall,
    MathMax,
    MathRound,
    ObjectDefineProperties,
    ObjectDefineProperty,
    ObjectSetPrototypeOf,
    PromisePrototypeThen,
} = primordials;
const { join: pathJoin, relative: pathRelative } = nativePath;

// Operation numbers shared with src/path_ops.rs.
const STAT = 0;
const LSTAT = 1;
const READDIR = 2;
const MKDIR = 3;
const REALPATH = 4;
const READLINK = 5;
const MKDTEMP = 6;
const ACCESS = 7;
const RENAME = 8;
const COPYFILE = 9;
const UNLINK = 10;
const RMDIR = 11;
const RM = 12;
const TRUNCATE = 13;
const CHMOD = 14;
const LINK = 15;
const SYMLINK = 16;
const CHOWN = 17;

// Flag shared by CHMOD and CHOWN to act on a symbolic link itself.
const NO_FOLLOW = 1;

const {
    F_OK,
    S_IFMT,
    S_IFREG,
    S_IFDIR,
    S_IFCHR,
    S_IFBLK,
    S_IFIFO,
    S_IFLNK,
    S_IFSOCK,
    UV_DIRENT_FILE,
    UV_DIRENT_DIR,
    UV_DIRENT_LINK,
    UV_DIRENT_FIFO,
    UV_DIRENT_SOCKET,
    UV_DIRENT_CHAR,
    UV_DIRENT_BLOCK,
} = constants;

function runSync(operation: number, path: string, dest = '', flags = 0, mode = 0, length = 0) {
    try {
        return pathSync(operation, path, dest, flags, mode, length);
    } catch (error) {
        rethrowFsError(error);
    }
}

function runAsync(operation: number, path: string, dest = '', flags = 0, mode = 0, length = 0) {
    return PromisePrototypeThen(
        fsPromise(() => pathAsync(operation, path, dest, flags, mode, length)),
        undefined,
        rethrowFsError,
    );
}

function then(promise: Promise<any>, onFulfilled: (value: any) => any) {
    return PromisePrototypeThen(promise, onFulfilled);
}

function StatsBase(dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks) {
    this.dev = dev;
    this.mode = mode;
    this.nlink = nlink;
    this.uid = uid;
    this.gid = gid;
    this.rdev = rdev;
    this.blksize = blksize;
    this.ino = ino;
    this.size = size;
    this.blocks = blocks;
}

const typeChecks = {
    isDirectory: S_IFDIR,
    isFile: S_IFREG,
    isBlockDevice: S_IFBLK,
    isCharacterDevice: S_IFCHR,
    isSymbolicLink: S_IFLNK,
    isFIFO: S_IFIFO,
    isSocket: S_IFSOCK,
};

for (const name in typeChecks) {
    const property = typeChecks[name];

    StatsBase.prototype[name] = function () {
        return this._checkModeProperty(property);
    };
}

// Node rounds the milliseconds itself because Date truncates them.
function dateFromMs(ms) {
    return new Date(MathRound(Number(ms)));
}

function setOwnProperty(object, key, value) {
    return ObjectDefineProperty(object, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
    })[key];
}

function lazyDate(name: string, msName: string) {
    return {
        __proto__: null,
        enumerable: true,
        configurable: true,
        get() {
            return setOwnProperty(this, name, dateFromMs(this[msName]));
        },
        set(value) {
            setOwnProperty(this, name, value);
        },
    };
}

const lazyDateFields = {
    __proto__: null,
    atime: lazyDate('atime', 'atimeMs'),
    mtime: lazyDate('mtime', 'mtimeMs'),
    ctime: lazyDate('ctime', 'ctimeMs'),
    birthtime: lazyDate('birthtime', 'birthtimeMs'),
};

export function Stats(
    dev,
    mode,
    nlink,
    uid,
    gid,
    rdev,
    blksize,
    ino,
    size,
    blocks,
    atimeMs,
    mtimeMs,
    ctimeMs,
    birthtimeMs,
) {
    FunctionPrototypeCall(
        StatsBase,
        this,
        dev,
        mode,
        nlink,
        uid,
        gid,
        rdev,
        blksize,
        ino,
        size,
        blocks,
    );
    this.atimeMs = atimeMs;
    this.mtimeMs = mtimeMs;
    this.ctimeMs = ctimeMs;
    this.birthtimeMs = birthtimeMs;
}

ObjectSetPrototypeOf(Stats.prototype, StatsBase.prototype);
ObjectSetPrototypeOf(Stats, StatsBase);
ObjectDefineProperties(Stats.prototype, lazyDateFields);

// Types missing from the platform have undefined constants, so their checks are false.
Stats.prototype._checkModeProperty = function (property) {
    return (this.mode & S_IFMT) === property;
};

function BigIntStats(
    dev,
    mode,
    nlink,
    uid,
    gid,
    rdev,
    blksize,
    ino,
    size,
    blocks,
    atimeNs,
    mtimeNs,
    ctimeNs,
    birthtimeNs,
) {
    FunctionPrototypeCall(
        StatsBase,
        this,
        dev,
        mode,
        nlink,
        uid,
        gid,
        rdev,
        blksize,
        ino,
        size,
        blocks,
    );
    this.atimeMs = atimeNs / 1_000_000n;
    this.mtimeMs = mtimeNs / 1_000_000n;
    this.ctimeMs = ctimeNs / 1_000_000n;
    this.birthtimeMs = birthtimeNs / 1_000_000n;
    this.atimeNs = atimeNs;
    this.mtimeNs = mtimeNs;
    this.ctimeNs = ctimeNs;
    this.birthtimeNs = birthtimeNs;
}

ObjectSetPrototypeOf(BigIntStats.prototype, StatsBase.prototype);
ObjectSetPrototypeOf(BigIntStats, StatsBase);
ObjectDefineProperties(BigIntStats.prototype, lazyDateFields);

BigIntStats.prototype._checkModeProperty = function (property) {
    if (property === undefined) {
        return false;
    }

    return (this.mode & BigInt(S_IFMT)) === BigInt(property);
};

function msFromTimeSpec(seconds: number, nanoseconds: number) {
    return seconds * 1_000 + nanoseconds / 1_000_000;
}

function nsFromTimeSpec(seconds: number, nanoseconds: number) {
    return BigInt(seconds) * 1_000_000_000n + BigInt(nanoseconds);
}

/** Builds Stats from the 18 values the native operation returns. */
export function statsFromValues(values: number[], bigint: boolean) {
    if (bigint) {
        return new BigIntStats(
            BigInt(values[0]),
            BigInt(values[1]),
            BigInt(values[2]),
            BigInt(values[3]),
            BigInt(values[4]),
            BigInt(values[5]),
            BigInt(values[6]),
            BigInt(values[7]),
            BigInt(values[8]),
            BigInt(values[9]),
            nsFromTimeSpec(values[10], values[11]),
            nsFromTimeSpec(values[12], values[13]),
            nsFromTimeSpec(values[14], values[15]),
            nsFromTimeSpec(values[16], values[17]),
        );
    }

    return new Stats(
        values[0],
        values[1],
        values[2],
        values[3],
        values[4],
        values[5],
        values[6],
        values[7],
        values[8],
        values[9],
        msFromTimeSpec(values[10], values[11]),
        msFromTimeSpec(values[12], values[13]),
        msFromTimeSpec(values[14], values[15]),
        msFromTimeSpec(values[16], values[17]),
    );
}

const kType = Symbol('type');

export class Dirent {
    name: string | Uint8Array;
    parentPath: string;
    declare [kType]: number;

    constructor(name, type, path) {
        this.name = name;
        this.parentPath = path;
        this[kType] = type;
    }

    isDirectory() {
        return this[kType] === UV_DIRENT_DIR;
    }

    isFile() {
        return this[kType] === UV_DIRENT_FILE;
    }

    isBlockDevice() {
        return this[kType] === UV_DIRENT_BLOCK;
    }

    isCharacterDevice() {
        return this[kType] === UV_DIRENT_CHAR;
    }

    isSymbolicLink() {
        return this[kType] === UV_DIRENT_LINK;
    }

    isFIFO() {
        return this[kType] === UV_DIRENT_FIFO;
    }

    isSocket() {
        return this[kType] === UV_DIRENT_SOCKET;
    }
}

function statOptions(options) {
    return {
        bigint: options != null && Boolean(options.bigint),
        throwIfNoEntry: options == null || options.throwIfNoEntry !== false,
    };
}

function statSyncWith(operation: number, path, options) {
    const { bigint, throwIfNoEntry } = statOptions(options);
    const validated = getValidatedPath(path);
    let values;

    try {
        values = pathSync(operation, validated, '', 0, 0, 0);
    } catch (error) {
        // Without `throwIfNoEntry`, Node returns undefined for ENOENT, and `stat` also
        // for ENOTDIR.
        const code = error?.code;

        if (!throwIfNoEntry && (code === 'ENOENT' || (code === 'ENOTDIR' && operation === STAT))) {
            return undefined;
        }

        rethrowFsError(error);
    }

    return statsFromValues(values, bigint);
}

function statAsyncWith(operation: number, path, options) {
    const { bigint } = statOptions(options);

    return then(runAsync(operation, getValidatedPath(path)), (values) =>
        statsFromValues(values, bigint),
    );
}

/** The 18 raw `stat()` values for a validated path, for callers that compare them. */
export function statValuesAsync(path: string): Promise<number[]> {
    return runAsync(STAT, path);
}

export function statSync(path, options = { bigint: false, throwIfNoEntry: true }) {
    return statSyncWith(STAT, path, options);
}

export function statAsync(path, options) {
    return statAsyncWith(STAT, path, options);
}

export function lstatSync(path, options = { bigint: false, throwIfNoEntry: true }) {
    return statSyncWith(LSTAT, path, options);
}

export function lstatAsync(path, options) {
    return statAsyncWith(LSTAT, path, options);
}

export function accessSync(path, mode) {
    runSync(ACCESS, getValidatedPath(path), '', 0, getValidMode(mode, F_OK));
}

export function accessAsync(path, mode) {
    return runAsync(ACCESS, getValidatedPath(path), '', 0, getValidMode(mode, F_OK));
}

export function existsSync(path) {
    let validated;

    try {
        validated = getValidatedPath(path);
    } catch {
        return false;
    }

    return internalModuleStat(validated) >= 0;
}

export function chmodSync(path, mode) {
    path = getValidatedPath(path);
    mode = parseFileMode(mode, 'mode');
    runSync(CHMOD, path, '', 0, mode);
}

export function chmodAsync(path, mode) {
    path = getValidatedPath(path);
    mode = parseFileMode(mode, 'mode');

    return runAsync(CHMOD, path, '', 0, mode);
}

// Node exposes lchmod only where the platform defines O_SYMLINK, which means macOS.
export const hasLchmod = constants.O_SYMLINK !== undefined;

export function lchmodSync(path, mode) {
    path = getValidatedPath(path);
    mode = parseFileMode(mode, 'mode');
    runSync(CHMOD, path, '', NO_FOLLOW, mode);
}

export function lchmodAsync(path, mode) {
    path = getValidatedPath(path);
    mode = parseFileMode(mode, 'mode');

    return runAsync(CHMOD, path, '', NO_FOLLOW, mode);
}

const kMaxUserId = 2 ** 32 - 1;

function chownArguments(path, uid, gid) {
    path = getValidatedPath(path);
    validateInteger(uid, 'uid', -1, kMaxUserId);
    validateInteger(gid, 'gid', -1, kMaxUserId);

    // -1 keeps an id unchanged. The native operation receives it as an unsigned value.
    return [path, uid >>> 0, gid] as const;
}

export function chownSync(path, uid, gid) {
    const chown = chownArguments(path, uid, gid);
    const validated = chown[0];
    const user = chown[1];
    const group = chown[2];

    runSync(CHOWN, validated, '', 0, user, group);
}

export function chownAsync(path, uid, gid) {
    const chown = chownArguments(path, uid, gid);
    const validated = chown[0];
    const user = chown[1];
    const group = chown[2];

    return runAsync(CHOWN, validated, '', 0, user, group);
}

export function lchownSync(path, uid, gid) {
    const chown = chownArguments(path, uid, gid);
    const validated = chown[0];
    const user = chown[1];
    const group = chown[2];

    runSync(CHOWN, validated, '', NO_FOLLOW, user, group);
}

export function lchownAsync(path, uid, gid) {
    const chown = chownArguments(path, uid, gid);
    const validated = chown[0];
    const user = chown[1];
    const group = chown[2];

    return runAsync(CHOWN, validated, '', NO_FOLLOW, user, group);
}

function timesSync(path, atime, mtime, follow: boolean) {
    path = getValidatedPath(path);
    atime = toUnixTimestamp(atime);
    mtime = toUnixTimestamp(mtime);
    try {
        pathTimesSync(path, atime, mtime, follow);
    } catch (error) {
        rethrowFsError(error);
    }
}

function timesAsync(path, atime, mtime, follow: boolean) {
    path = getValidatedPath(path);
    atime = toUnixTimestamp(atime);
    mtime = toUnixTimestamp(mtime);

    return PromisePrototypeThen(
        fsPromise(() => pathTimesAsync(path, atime, mtime, follow)),
        undefined,
        rethrowFsError,
    );
}

export function utimesSync(path, atime, mtime) {
    timesSync(path, atime, mtime, true);
}

export function utimesAsync(path, atime, mtime) {
    return timesAsync(path, atime, mtime, true);
}

export function lutimesSync(path, atime, mtime) {
    timesSync(path, atime, mtime, false);
}

export function lutimesAsync(path, atime, mtime) {
    return timesAsync(path, atime, mtime, false);
}

const loadCp = lazyModule<typeof import('tuki:fs/cp')>('tuki:fs/cp');

function cpArguments(src, dest, options) {
    const implementation = loadCp();
    options = implementation.validateCpOptions(options);

    return [
        implementation,
        getValidatedPath(src, 'src'),
        getValidatedPath(dest, 'dest'),
        options,
    ] as const;
}

export function cpSync(src, dest, options) {
    const copy = cpArguments(src, dest, options);
    const implementation = copy[0];
    const source = copy[1];
    const target = copy[2];
    const validated = copy[3];

    implementation.cpSync(source, target, validated);
}

export function cpAsync(src, dest, options) {
    const copy = cpArguments(src, dest, options);
    const implementation = copy[0];
    const source = copy[1];
    const target = copy[2];
    const validated = copy[3];

    return implementation.cpAsync(source, target, validated);
}

function copyFileArguments(src, dest, mode) {
    return [
        getValidatedPath(src, 'src'),
        getValidatedPath(dest, 'dest'),
        getValidMode(mode, 0),
    ] as const;
}

export function copyFileSync(src, dest, mode) {
    const copy = copyFileArguments(src, dest, mode);
    const source = copy[0];
    const target = copy[1];
    const flags = copy[2];

    runSync(COPYFILE, source, target, flags);
}

export function copyFileAsync(src, dest, mode) {
    const copy = copyFileArguments(src, dest, mode);
    const source = copy[0];
    const target = copy[1];
    const flags = copy[2];

    return runAsync(COPYFILE, source, target, flags);
}

export function linkSync(existingPath, newPath) {
    runSync(
        LINK,
        getValidatedPath(existingPath, 'existingPath'),
        getValidatedPath(newPath, 'newPath'),
    );
}

export function linkAsync(existingPath, newPath) {
    return runAsync(
        LINK,
        getValidatedPath(existingPath, 'existingPath'),
        getValidatedPath(newPath, 'newPath'),
    );
}

export function renameSync(oldPath, newPath) {
    runSync(RENAME, getValidatedPath(oldPath, 'oldPath'), getValidatedPath(newPath, 'newPath'));
}

export function renameAsync(oldPath, newPath) {
    return runAsync(
        RENAME,
        getValidatedPath(oldPath, 'oldPath'),
        getValidatedPath(newPath, 'newPath'),
    );
}

// The link kinds src/path_ops.rs understands. Only Windows distinguishes them.
function symlinkType(type): number {
    switch (type) {
        case undefined:
        case null:
            return 0;
        case 'dir':
            return 1;
        case 'file':
            return 2;
        case 'junction':
            return 3;
    }

    throw invalidArgValue(
        'type',
        type,
        "must be one of: 'dir', 'file', 'junction', null, undefined",
    );
}

function symlinkArguments(target, path, type) {
    const kind = symlinkType(type);

    return [getValidatedPath(target, 'target'), getValidatedPath(path), kind] as const;
}

export function symlinkSync(target, path, type) {
    const symlink = symlinkArguments(target, path, type);
    const source = symlink[0];
    const link = symlink[1];
    const kind = symlink[2];

    runSync(SYMLINK, source, link, kind);
}

export function symlinkAsync(target, path, type) {
    const symlink = symlinkArguments(target, path, type);
    const source = symlink[0];
    const link = symlink[1];
    const kind = symlink[2];

    return runAsync(SYMLINK, source, link, kind);
}

export function unlinkSync(path) {
    runSync(UNLINK, getValidatedPath(path));
}

export function unlinkAsync(path) {
    return runAsync(UNLINK, getValidatedPath(path));
}

function mkdirArguments(path, options) {
    let mode = 0o777;
    let recursive = false;

    if (typeof options === 'number' || typeof options === 'string') {
        mode = parseFileMode(options, 'mode');
    } else if (options) {
        if (options.recursive !== undefined) {
            recursive = options.recursive;
            validateBoolean(recursive, 'options.recursive');
        }

        if (options.mode !== undefined) {
            mode = parseFileMode(options.mode, 'options.mode');
        }
    }

    return [getValidatedPath(path), recursive ? 1 : 0, mode] as const;
}

export function mkdirSync(path, options) {
    const mkdir = mkdirArguments(path, options);
    const validated = mkdir[0];
    const flags = mkdir[1];
    const mode = mkdir[2];

    return runSync(MKDIR, validated, '', flags, mode);
}

export function mkdirAsync(path, options) {
    const mkdir = mkdirArguments(path, options);
    const validated = mkdir[0];
    const flags = mkdir[1];
    const mode = mkdir[2];

    return runAsync(MKDIR, validated, '', flags, mode);
}

export function mkdtempSync(prefix, options) {
    const { encoding } = getOptions(options);

    return encodeName(runSync(MKDTEMP, getValidatedPath(prefix, 'prefix')), encoding);
}

export function mkdtempAsync(prefix, options) {
    const { encoding } = getOptions(options);

    return then(runAsync(MKDTEMP, getValidatedPath(prefix, 'prefix')), (path) =>
        encodeName(path, encoding),
    );
}

export function readlinkSync(path, options) {
    const { encoding } = getOptions(options);

    return encodeName(runSync(READLINK, getValidatedPath(path)), encoding);
}

export function readlinkAsync(path, options) {
    const { encoding } = getOptions(options);

    return then(runAsync(READLINK, getValidatedPath(path)), (target) =>
        encodeName(target, encoding),
    );
}

// Node resolves `realpathSync()` and `realpath()` in JavaScript and their native variants
// and `fs.promises.realpath()` with realpath(3). Only the reported errors differ here.
export function realpathSync(path, options, native = false) {
    const { encoding } = getOptions(options);

    return encodeName(runSync(REALPATH, getValidatedPath(path), '', native ? 1 : 0), encoding);
}

export function realpathAsync(path, options, native: boolean) {
    const { encoding } = getOptions(options);

    return then(runAsync(REALPATH, getValidatedPath(path), '', native ? 1 : 0), (resolved) =>
        encodeName(resolved, encoding),
    );
}

function rmArguments(path, options) {
    path = getValidatedPath(path);

    const force = options?.force ?? false;
    const recursive = options?.recursive ?? false;
    const maxRetries = options?.maxRetries ?? 0;
    const retryDelay = options?.retryDelay ?? 100;

    validateBoolean(force, 'options.force');
    validateBoolean(recursive, 'options.recursive');
    validateInt32(retryDelay, 'options.retryDelay', 0);
    validateUint32(maxRetries, 'options.maxRetries');

    return [path, (recursive ? 1 : 0) | (force ? 2 : 0)] as const;
}

export function rmSync(path, options) {
    const removal = rmArguments(path, options);
    const validated = removal[0];
    const flags = removal[1];

    runSync(RM, validated, '', flags);
}

export function rmAsync(path, options) {
    const removal = rmArguments(path, options);
    const validated = removal[0];
    const flags = removal[1];

    return runAsync(RM, validated, '', flags);
}

export function rmdirSync(path, options) {
    runSync(RMDIR, getValidatedPath(path), '', options?.recursive ? 1 : 0);
}

export function rmdirAsync(path, options) {
    return runAsync(RMDIR, getValidatedPath(path), '', options?.recursive ? 1 : 0);
}

function validateLength(len) {
    validateInteger(len, 'len');

    return MathMax(0, len);
}

// `truncateSync()` and `fs.promises.truncate()` open the file before they validate the
// length. A negative native length only opens the file.
export function truncateSync(path, len) {
    path = getValidatedPath(path);

    if (len === undefined) {
        len = 0;
    }

    if (typeof len !== 'number' || len !== len || len % 1 !== 0) {
        runSync(TRUNCATE, path, '', 0, 0, -1);
    }

    runSync(TRUNCATE, path, '', 0, 0, validateLength(len));
}

export function truncateAsync(path, len = 0, validateFirst: boolean) {
    path = getValidatedPath(path);

    if (validateFirst) {
        return runAsync(TRUNCATE, path, '', 0, 0, validateLength(len));
    }

    return then(runAsync(TRUNCATE, path, '', 0, 0, -1), () =>
        runAsync(TRUNCATE, path, '', 0, 0, validateLength(len)),
    );
}

function readdirOptions(options) {
    options = getOptions(options);

    if (options.recursive != null) {
        validateBoolean(options.recursive, 'options.recursive');
    }

    return {
        encoding: options.encoding,
        recursive: Boolean(options.recursive),
        withFileTypes: Boolean(options.withFileTypes),
    };
}

function direntsFromEntries(path: string, entries, encoding) {
    const dirents = [];

    for (let index = 0; index < entries.length; index += 2) {
        ArrayPrototypePush(
            dirents,
            new Dirent(encodeName(entries[index], encoding), entries[index + 1], path),
        );
    }

    return dirents;
}

function namesFromEntries(entries, encoding) {
    const names = [];

    for (let index = 0; index < entries.length; index += 2) {
        ArrayPrototypePush(names, encodeName(entries[index], encoding));
    }

    return names;
}

interface RecursiveReaddir {
    basePath: string;
    encoding: string | undefined;
    withFileTypes: boolean;
    results: unknown[];
    queue: string[];
}

// Follows `handleDirents` and `handleFilePaths` in Node's lib/fs.js. Both descend into
// symbolic links to directories.
function addRecursiveEntries(context: RecursiveReaddir, path: string, entries) {
    for (let index = 0; index < entries.length; index += 2) {
        const name = entries[index];
        const fullPath = pathJoin(path, name);

        if (context.withFileTypes) {
            const dirent = new Dirent(encodeName(name, context.encoding), entries[index + 1], path);

            ArrayPrototypePush(context.results, dirent);

            if (dirent.isDirectory() || internalModuleStat(fullPath) === 1) {
                ArrayPrototypePush(context.queue, fullPath);
            }
        } else {
            ArrayPrototypePush(
                context.results,
                encodeName(pathRelative(context.basePath, fullPath), context.encoding),
            );

            if (internalModuleStat(fullPath) === 1) {
                ArrayPrototypePush(context.queue, fullPath);
            }
        }
    }
}

export function readdirSync(path, options) {
    const { encoding, recursive, withFileTypes } = readdirOptions(options);

    path = getValidatedPath(path);

    if (!recursive) {
        const entries = runSync(READDIR, path);

        return withFileTypes
            ? direntsFromEntries(path, entries, encoding)
            : namesFromEntries(entries, encoding);
    }

    const context: RecursiveReaddir = {
        basePath: path,
        encoding,
        withFileTypes,
        results: [],
        queue: [path],
    };

    for (let index = 0; index < context.queue.length; index++) {
        const current = context.queue[index];

        addRecursiveEntries(context, current, runSync(READDIR, current));
    }

    return context.results;
}

/** The callback form reads directories breadth first, like `readdirSync()`. */
export function readdirCallbackAsync(path, options) {
    const { encoding, recursive, withFileTypes } = readdirOptions(options);

    path = getValidatedPath(path);

    if (!recursive) {
        return then(runAsync(READDIR, path), (entries) =>
            withFileTypes
                ? direntsFromEntries(path, entries, encoding)
                : namesFromEntries(entries, encoding),
        );
    }

    const context: RecursiveReaddir = {
        basePath: path,
        encoding,
        withFileTypes,
        results: [],
        queue: [path],
    };
    let index = 0;

    function next() {
        if (index === context.queue.length) {
            return context.results;
        }

        const current = context.queue[index++];

        return then(runAsync(READDIR, current), (entries) => {
            addRecursiveEntries(context, current, entries);

            return next();
        });
    }

    return next();
}

/**
 * `fs.promises.readdir()` takes directories from the end of its queue, so its recursive
 * order differs from the other forms. It does not follow links to directories when
 * returning Dirent objects.
 */
export async function readdirPromise(path, options) {
    const { encoding, recursive, withFileTypes } = readdirOptions(options);

    path = getValidatedPath(path);

    const entries = await runAsync(READDIR, path);

    if (!recursive) {
        return withFileTypes
            ? direntsFromEntries(path, entries, encoding)
            : namesFromEntries(entries, encoding);
    }

    const results = [];
    const queue = [[path, entries]];

    while (queue.length > 0) {
        const entry = ArrayPrototypePop(queue);
        const current = entry[0];
        const currentEntries = entry[1];

        for (let index = 0; index < currentEntries.length; index += 2) {
            const name = currentEntries[index];
            const fullPath = pathJoin(current, name);
            let descend;

            if (withFileTypes) {
                const dirent = new Dirent(
                    encodeName(name, encoding),
                    currentEntries[index + 1],
                    current,
                );

                ArrayPrototypePush(results, dirent);
                descend = dirent.isDirectory();
            } else {
                ArrayPrototypePush(results, encodeName(pathRelative(path, fullPath), encoding));
                descend = internalModuleStat(fullPath) === 1;
            }

            if (descend) {
                ArrayPrototypePush(queue, [fullPath, await runAsync(READDIR, fullPath)]);
            }
        }
    }

    return results;
}

function validateFd(fd: number): number {
    validateInt32(fd, 'fd', 0);
    return fd;
}

function readFileArguments(path, options) {
    options = getOptions(options, { flag: 'r' });

    return [
        typeof path === 'number' ? validateFd(path) : getValidatedPath(path),
        stringToFlags(options.flag),
        options.encoding,
    ] as const;
}

export function readFileSync(path, options) {
    const read = readFileArguments(path, options);
    const validated = read[0];
    const flags = read[1];
    const encoding = read[2];
    let bytes;

    try {
        bytes =
            typeof validated === 'number'
                ? fdSync(validated, 'readFile', -1, 0, 0, new primordials.Uint8Array(0))
                : nativeReadFileSync(validated, flags);
    } catch (error) {
        rethrowFsError(error);
    }

    return readResult(bytes, encoding);
}

export function readFileAsync(path, options) {
    const read = readFileArguments(path, options);
    const validated = read[0];
    const flags = read[1];
    const encoding = read[2];

    return PromisePrototypeThen(
        fsPromise(() =>
            typeof validated === 'number'
                ? fdAsync(validated, 'readFile', -1, 0, 0, new primordials.Uint8Array(0))
                : nativeReadFileAsync(validated, flags),
        ),
        (bytes) => readResult(bytes, encoding),
        rethrowFsError,
    );
}

const writeFileDefaults = { encoding: 'utf8', mode: 0o666, flag: 'w' };
const appendFileDefaults = { encoding: 'utf8', mode: 0o666, flag: 'a' };

function writeFileArguments(path, data, options, defaults) {
    options = getOptions(options, defaults);

    const bytes = writeData(data, options.encoding);
    const flags = stringToFlags(options.flag || defaults.flag);
    const mode = parseFileMode(options.mode, 'mode', 0o666);

    return [
        typeof path === 'number' ? validateFd(path) : getValidatedPath(path),
        bytes,
        flags,
        mode,
    ] as const;
}

function writeSync(path, data, options, defaults) {
    const write = writeFileArguments(path, data, options, defaults);
    const validated = write[0];
    const bytes = write[1];
    const flags = write[2];
    const mode = write[3];

    try {
        if (typeof validated === 'number') fdSync(validated, 'writeFile', -1, 0, 0, bytes);
        else nativeWriteFileSync(validated, bytes, flags, mode);
    } catch (error) {
        rethrowFsError(error);
    }
}

function writeAsync(path, data, options, defaults) {
    const write = writeFileArguments(path, data, options, defaults);
    const validated = write[0];
    const bytes = write[1];
    const flags = write[2];
    const mode = write[3];

    return PromisePrototypeThen(
        fsPromise(() =>
            typeof validated === 'number'
                ? fdAsync(validated, 'writeFile', -1, 0, 0, bytes)
                : nativeWriteFileAsync(validated, bytes, flags, mode),
        ),
        undefined,
        rethrowFsError,
    );
}

export function writeFileSync(path, data, options) {
    writeSync(path, data, options, writeFileDefaults);
}

export function writeFileAsync(path, data, options) {
    return writeAsync(path, data, options, writeFileDefaults);
}

export function appendFileSync(path, data, options) {
    writeSync(path, data, options, appendFileDefaults);
}

export function appendFileAsync(path, data, options) {
    return writeAsync(path, data, options, appendFileDefaults);
}
