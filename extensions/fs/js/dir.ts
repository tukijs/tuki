// fs.Dir and opendir(), following Node's lib/internal/fs/dir.js. A directory handle
// reads entries in batches of `bufferSize`. Asynchronous reads queue behind one another,
// and synchronous calls during an asynchronous read throw.

import { dirClose, dirOpenAsync, dirOpenSync, dirReadAsync, dirReadSync } from 'tuki:fs/ops';
import type { NativeDir } from 'tuki:fs/ops';
import { primordials } from 'tuki:core/primordials';
import { queueNextTick } from 'tuki:node/ops';
import { codedError, validateFunction, validateUint32 } from 'tuki:node/errors';
import { nativePath } from 'tuki:node/path-impl';
import {
    encodeName,
    getOptions,
    getValidatedPath,
    rethrowFsError,
    fsPromise,
} from 'tuki:fs/helpers';
import { Dirent } from 'tuki:fs/path_api';

const {
    Error,
    TypeError,
    ArrayPrototypePush,
    ArrayPrototypeShift,
    ObjectDefineProperty,
    PromisePrototypeThen,
    PromiseReject,
    SymbolAsyncDispose,
    SymbolAsyncIterator,
    SymbolDispose,
} = primordials;

interface DirOptions {
    encoding: string;
    bufferSize: number;
    recursive?: boolean;
}

interface PendingDirectory {
    handle: NativeDir;
    path: string;
}

type Callback = (error: Error | null, value?: any) => void;

function dirClosed() {
    return codedError(Error, 'ERR_DIR_CLOSED', 'Directory handle was closed');
}

function concurrentOperation() {
    return codedError(
        Error,
        'ERR_DIR_CONCURRENT_OPERATION',
        'Cannot do synchronous work on directory handle with concurrent asynchronous operations',
    );
}

function readSync(handle: NativeDir, bufferSize: number): any[] | undefined {
    try {
        return dirReadSync(handle, bufferSize);
    } catch (error) {
        rethrowFsError(error);
    }
}

function openSync(path: string): NativeDir {
    try {
        return dirOpenSync(path);
    } catch (error) {
        rethrowFsError(error);
    }
}

function openAsync(path: string): Promise<NativeDir> {
    return PromisePrototypeThen(
        fsPromise(() => dirOpenAsync(path)),
        undefined,
        rethrowFsError,
    );
}

export class Dir {
    #handle: NativeDir;
    #path: string;
    #bufferedEntries: Dirent[] = [];
    #closed = false;
    #options: DirOptions;
    #operationQueue: (() => void)[] | null = null;
    #handlerQueue: PendingDirectory[] = [];

    constructor(handle: NativeDir, path: string, options?: unknown) {
        if (handle == null) {
            throw codedError(
                TypeError,
                'ERR_MISSING_ARGS',
                'The "handle" argument must be specified',
            );
        }

        this.#handle = handle;
        this.#path = path;
        this.#options = {
            bufferSize: 32,
            ...getOptions(options, { encoding: 'utf8' }),
        };

        try {
            validateUint32(this.#options.bufferSize, 'options.bufferSize', true);
        } catch (error) {
            dirClose(handle);
            throw error;
        }
    }

    get path(): string {
        return this.#path;
    }

    #readPromisified(): Promise<Dirent | null> {
        return new Promise((resolve, reject) => {
            this.#readImpl(false, (error, dirent) => (error ? reject(error) : resolve(dirent)));
        });
    }

    #closePromisified(): Promise<void> {
        return new Promise((resolve, reject) => {
            this.close((error) => (error ? reject(error) : resolve()));
        });
    }

    // Nested directories of a recursive read are drained synchronously, as in Node.
    #processHandlerQueue(): boolean {
        while (this.#handlerQueue.length > 0) {
            const handler = this.#handlerQueue[0];
            const result = readSync(handler.handle, this.#options.bufferSize);

            if (result === undefined) {
                ArrayPrototypeShift(this.#handlerQueue);
                dirClose(handler.handle);
            } else {
                this.processReadResult(handler.path, result);
            }

            if (this.#bufferedEntries.length > 0) {
                break;
            }
        }

        return this.#bufferedEntries.length > 0;
    }

    #nextBufferedEntry(): Dirent {
        const dirent = ArrayPrototypeShift(this.#bufferedEntries);

        if (this.#options.recursive && dirent.isDirectory()) {
            this.readSyncRecursive(dirent);
        }

        return dirent;
    }

    read(callback?: Callback): Promise<Dirent | null> | undefined {
        return this.#readImpl(true, callback);
    }

    #readImpl(maybeSync: boolean, callback?: Callback): Promise<Dirent | null> | undefined {
        if (this.#closed) {
            throw dirClosed();
        }

        if (callback === undefined) {
            return this.#readPromisified();
        }

        validateFunction(callback, 'callback');

        if (this.#operationQueue !== null) {
            ArrayPrototypePush(this.#operationQueue, () => {
                this.#readImpl(maybeSync, callback);
            });

            return;
        }

        if (this.#processHandlerQueue()) {
            let dirent: Dirent;

            try {
                dirent = this.#nextBufferedEntry();
            } catch (error) {
                callback(error);

                return;
            }

            if (maybeSync) {
                queueNextTick(() => callback(null, dirent));
            } else {
                callback(null, dirent);
            }

            return;
        }

        const finish = (error: Error | null, result?: any[]) => {
            queueNextTick(() => {
                const queue = this.#operationQueue;
                this.#operationQueue = null;

                for (const operation of queue) {
                    operation();
                }
            });

            if (error) {
                callback(error);

                return;
            }

            if (result === undefined) {
                callback(null, null);

                return;
            }

            let dirent: Dirent;

            try {
                this.processReadResult(this.#path, result);
                dirent = this.#nextBufferedEntry();
            } catch (failure) {
                callback(failure);

                return;
            }

            callback(null, dirent);
        };

        this.#operationQueue = [];
        PromisePrototypeThen(
            dirReadAsync(this.#handle, this.#options.bufferSize),
            (result) => finish(null, result),
            (error) => {
                try {
                    rethrowFsError(error);
                } catch (converted) {
                    finish(converted);
                }
            },
        );
    }

    processReadResult(path: string, result: any[]): void {
        for (let index = 0; index < result.length; index += 2) {
            ArrayPrototypePush(
                this.#bufferedEntries,
                new Dirent(
                    encodeName(result[index], this.#options.encoding),
                    result[index + 1],
                    path,
                ),
            );
        }
    }

    readSyncRecursive(dirent: Dirent): void {
        const path = nativePath.join(dirent.parentPath, dirent.name as string);
        let handle: NativeDir;

        // Node skips subdirectories that fail to open.
        try {
            handle = dirOpenSync(path);
        } catch {
            return;
        }

        ArrayPrototypePush(this.#handlerQueue, { handle, path });
    }

    readSync(): Dirent | null {
        if (this.#closed) {
            throw dirClosed();
        }

        if (this.#operationQueue !== null) {
            throw concurrentOperation();
        }

        if (this.#processHandlerQueue()) {
            return this.#nextBufferedEntry();
        }

        const result = readSync(this.#handle, this.#options.bufferSize);

        if (result === undefined) {
            return null;
        }

        this.processReadResult(this.#path, result);

        return this.#nextBufferedEntry();
    }

    close(callback?: (error?: Error | null) => void): Promise<void> | undefined {
        if (callback === undefined) {
            if (this.#closed) {
                return PromiseReject(dirClosed());
            }

            return this.#closePromisified();
        }

        validateFunction(callback, 'callback');

        if (this.#closed) {
            queueNextTick(() => callback(dirClosed()));

            return;
        }

        if (this.#operationQueue !== null) {
            ArrayPrototypePush(this.#operationQueue, () => {
                this.close(callback);
            });

            return;
        }

        this.#closeHandles();
        queueNextTick(() => callback(null));
    }

    closeSync(): void {
        if (this.#closed) {
            throw dirClosed();
        }

        if (this.#operationQueue !== null) {
            throw concurrentOperation();
        }

        this.#closeHandles();
    }

    #closeHandles(): void {
        while (this.#handlerQueue.length > 0) {
            dirClose(ArrayPrototypeShift(this.#handlerQueue).handle);
        }

        this.#closed = true;
        dirClose(this.#handle);
    }

    async *entries(): AsyncGenerator<Dirent> {
        try {
            while (true) {
                const result = await this.#readPromisified();

                if (result === null) {
                    break;
                }

                yield result;
            }
        } finally {
            await this.#closePromisified();
        }
    }

    [SymbolDispose](): void {
        if (!this.#closed) {
            this.closeSync();
        }
    }

    async [SymbolAsyncDispose](): Promise<void> {
        if (!this.#closed) {
            await this.#closePromisified();
        }
    }
}

ObjectDefineProperty(Dir.prototype, SymbolAsyncIterator, {
    configurable: true,
    writable: true,
    value: Dir.prototype.entries,
});

function dirOptions(options: unknown) {
    return getOptions(options, { encoding: 'utf8' });
}

export function opendir(path: unknown, options: unknown, callback?: Callback): void {
    callback = typeof options === 'function' ? (options as Callback) : callback;
    validateFunction(callback, 'callback');

    const validatedPath = getValidatedPath(path);
    const resolvedOptions = dirOptions(options);

    PromisePrototypeThen(
        openAsync(validatedPath),
        (handle) => {
            let dir: Dir;

            try {
                dir = new Dir(handle, validatedPath, resolvedOptions);
            } catch (error) {
                callback(error);

                return;
            }

            callback(null, dir);
        },
        (error) => {
            callback(error);
        },
    );
}

export function opendirSync(path: unknown, options?: unknown): Dir {
    const validatedPath = getValidatedPath(path);
    const resolvedOptions = dirOptions(options);

    return new Dir(openSync(validatedPath), validatedPath, resolvedOptions);
}

export async function opendirPromise(path: unknown, options?: unknown): Promise<Dir> {
    const validatedPath = getValidatedPath(path);
    const resolvedOptions = dirOptions(options);

    return new Dir(await openAsync(validatedPath), validatedPath, resolvedOptions);
}

// Node's promise API is `promisify(opendir)`, which copies the callback form's length.
ObjectDefineProperty(opendirPromise, 'length', { value: 3 });
