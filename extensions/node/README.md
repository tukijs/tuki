# tuki-node

Selected Node.js compatibility APIs and process configuration.

## API

The extension installs the `Buffer`, `process`, `global`, `Navigator` and `navigator` globals. It provides `node:buffer`, `node:process`, `node:module`, `node:os`, `node:path` (including `node:path/posix` and `node:path/win32`), `node:querystring`, `node:events`, and `node:util`. The crate also contains the separate `node-crypto` and `node-url` extensions for `node:crypto` and `node:url`.

## Integration

Runtime extension name: `node`. Required extensions: [`encoding`](../encoding), [`webidl`](../webidl), [`blob`](../blob), [`workers`](../workers), [`events`](../events), and [`inspect`](../inspect).

Included by the standard runtime through its `node` Cargo feature. Embedders using the minimal core builder must register `tuki_node::init()` and all required dependencies (including transitive ones).

Buffer and process are installed as lazy globals and share identity with their module exports. `node:buffer` also exports the same `Blob` and `File` constructors installed by the Blob extension rather than defining separate classes. `resolveObjectURL()` returns a Blob for a registered object URL, or `undefined` after revocation or for an unknown URL. The legacy `global` alias is identical to `globalThis`. The embedder supplies `ProcessConfig` separately for each runtime. `process.nextTick()` and exit requests delegate to core scheduling and termination.

`process.getActiveResourcesInfo()` returns a sorted snapshot of referenced scheduler tasks.
The navigator exposes `hardwareConcurrency`, `language`, `languages`, `platform`, and
`userAgent`. It shares the affinity-aware CPU count operation with `node:os`, uses LibJS's
default Intl locale, and reports `Tuki/<version>` rather than impersonating Node.
The language list is frozen. CPU count and host identity are resolved lazily.
`navigator.locks` shares a native lock manager with descendant worker runtimes and `node:worker_threads.locks`.

The `node-crypto` descriptor, registered using `tuki_node::crypto::init()`, requires `crypto`, `encoding` and `node`. The standard runtime installs it when both `crypto` and `node` features are enabled. It reuses native operations from [`tuki-crypto`](../crypto).

`node:os` collects CPU times, memory, network interfaces, account information and other host data only when requested. Like Node, `cpus()` returns a fresh array of plain objects on every call, so reading only `length` still collects a full snapshot. On macOS the processor model and nominal speed are read once, because they do not change while the process runs. `availableParallelism()` independently uses Rust's affinity-aware system estimate. Only stable OS identity is cached. `tmpdir()` and `homedir()` respect the per-runtime process environment, and a set but empty `HOME` or `USERPROFILE` is returned as is, as in libuv. Failed system calls throw Node's `SystemError` with the libuv error name, number and message. The constant groups have null prototypes and Node's key order. Windows load averages are zero, as in Node. Apple Silicon CPU frequency is estimated at 2400 MHz if unavailable, as in libuv. Linux ARM model labels and Windows machine/edition names may differ from Node.

The path API is lexical and independent of filesystem access. The standard operations use Node 24's implementation. `matchesGlob()` validates arguments in JavaScript and uses a native Rust port of Node 24.22.1's minimatch, with a bounded cache per runtime. It supports extglobs, brace alternatives and ranges, globstar, POSIX classes, Unicode and explicit POSIX/Windows paths. Large compiled patterns bypass the cache. See [glob APIs](../../apps/website/content/docs/glob.mdx) for limits and [matcher evaluation](../../apps/website/content/docs/benchmarks/glob.mdx) for the crate comparison and measurements.

These modules implement subsets of Node's APIs. Tuki reports its actual version in `process.versions.tuki`. Node and V8 version fields are fixed compatibility values, not engine identification.

See [runtime extensions](../../apps/website/content/docs/extensions.mdx), and [Node compatibility](../../apps/website/content/docs/node-compat.mdx).

The `node-url` descriptor, registered using `tuki_node::url::init()`, requires `url`
and `node`. The standard runtime installs it when both features are enabled.
Its exported constructors share identity with the Web globals. Legacy URL parsing
and `node:querystring` follow Node 24.22.1 independently of WHATWG parsing. File URL
helpers support explicit POSIX/Windows selection, and `fileURLToPathBuffer()`
preserves decoded bytes. See [URLs](../../apps/website/content/docs/url.mdx) for supported APIs and limits.

### Portable utilities

`node:util` includes formatting and inspection, TextEncoder/TextDecoder (identical to
the Web globals), `promisify()`, `callbackify()`, `inherits()`, `toUSVString()`,
`stripVTControlCharacters()`, `styleText()`, `parseArgs()`, `parseEnv()`,
`MIMEType`, `MIMEParams`, and a subset of `types` using ECMAScript brand checks.
MIME parsing shares the Web MIME algorithm used by Fetch. Predicates that require
engine introspection (such as proxy and promise detection) remain unsupported.

`process.loadEnvFile(path)` reads a dotenv file into the runtime's own environment
without overwriting existing keys or mutating the host. It currently accepts string
paths only. `process.getBuiltinModule(id)` returns only installed public Node modules,
with the same identity as CommonJS exports. The dotenv parser is shared with the CLI.

`node:events` provides `EventEmitter`, `EventEmitterAsyncResource`, listener management, error monitoring, `captureRejections`, `addAbortListener()`, and promise and async-iterator event consumption. `listenerCount()` and `getEventListeners()` also accept an `EventTarget`. Listener limits are configurable, but limit warnings and iterator backpressure are unsupported.

`node:assert` and `node:assert/strict` provide callable assertions, equality checks, exception/rejection matching and regex assertions. Deep comparison is shared with `util.isDeepStrictEqual()`. Engine-opaque objects, exact Node diagnostic diffs, partialDeepStrictEqual and Assert configuration are not yet supported.

`node:string_decoder` exposes StringDecoder using the shared Buffer codecs and encoding validation. It retains only incomplete UTF-8/UTF-16LE sequences or Base64 groups (at most four bytes), accepts Buffer, typed-array and DataView inputs, and supports reuse after end(). Undocumented native decoder internals are not exposed.

`node:async_hooks` implements `AsyncLocalStorage` with host-backed propagation across
promise callbacks, `await`, timers, microtasks, ticks and native tasks. It includes `run`,
`getStore`, `enterWith`, `disable`, `exit`, static `bind` and `snapshot` (also available as
an instance convenience method). Node 24 differential tests cover storage scopes and
asynchronous boundaries. `AsyncResource` captures async context, allocates an async ID and accepts `triggerAsyncId`. Hooks receive lifecycle events for explicitly created resources. Built-in resources do not emit those events, and destruction requires an explicit `emitDestroy()` call. See [async context](../../apps/website/content/docs/async-context.mdx).

The shared dotenv parser follows Node 24's actual native parser, including its permissive variable names, quote handling, carriage-return removal and duplicate assignments. Node startup options remain unsupported.

`node:module` provides synchronous `registerHooks()` for module resolution and loading. Its source map APIs include `getSourceMapsSupport()`, `setSourceMapsSupport()` and `findSourceMap()`. Asynchronous `register()` hooks remain unsupported. See [module loading](../../apps/website/content/docs/modules.mdx).

### Source layout

Related TypeScript modules live in family directories (`buffer/`, `path/`, `url/`, `querystring/`, `assert/`, `util/`, `stream/`). Shared helpers and bootstrap code live in `internal/`. Single-file modules remain at the root. Public module names and private registry identities are independent of filesystem paths.

### Node streams

The `node-stream` descriptor is registered when both Node and Blob are enabled (Blob depends
on Web Streams). Embedders register `tuki_node::stream::init()` with `node`, `streams`, `blob`
and `encoding`. See `js/stream/` for event-driven Readable, Writable, Duplex, Transform,
PassThrough, callback and promise pipeline/finished, Web adapters and consumers. The
implementation is a compatibility subset. `stream.compose()` and
`Readable.prototype.compose()` support Node and Web stream chains, iterable sources and
async-generator transform stages. Function-based source and destination adapters, legacy
callable constructors, writev batching, experimental iterable operators, exact lifecycle
ordering and full cancellation parity remain unsupported. Web `finished()` observes
completion without taking a lock.

### Upstream source notices

When adapting Node.js source code, preserve the applicable upstream copyright and full license notice in the adapted file, together with its source path and version. This includes the dotenv parser and the existing Node-derived path and URL implementations. API compatibility alone does not imply that an implementation is copied from Node.js.

### Process standard streams

With the `node-stream` descriptor installed, `process.stdin`, `process.stdout` and
`process.stderr` expose host-owned standard descriptors (fd 0, 1 and 2). Global
process access is lazy. Explicit named imports construct wrappers but never start
reading. All access paths share the same per-runtime objects. Files write synchronously.
On POSIX, terminals write synchronously and pipes or sockets write asynchronously. On
Windows, terminals write asynchronously and pipes write synchronously. Write callbacks
run after `write()` returns. Pending referenced writes drain on natural termination,
while `process.exit()` can discard asynchronous output. Destroying a wrapper never
closes the host descriptor.

Stdin uses demand-driven native reads and tracked references. Pause removes the
pending read's reference. Resuming restores it unless explicitly unreferenced. A paused
read may still buffer one chunk. Unix uses readiness polling without changing descriptor
flags. Windows uses a dedicated cancellable synchronous I/O worker. The host must
coordinate other stdin readers and pipe writers. Windows console encoding and device cancellation
parity remain unverified. `isTTY` is true for terminals and absent for redirected
streams. Terminal streams use the shared `node:tty` implementation.

### Terminal streams

`node:tty` exposes isatty, ReadStream and WriteStream. When the standard descriptors
are terminals, process stdio uses these classes. Raw mode uses native terminal settings
and restores the saved mode on stream destruction or runtime teardown. Window dimensions,
resize events (unreferenced 200ms polling while listeners exist), ANSI cursor operations
and color-depth heuristics are implemented. Unix descriptors are borrowed. Windows
supports standard console descriptors only. Windows VT output and Unicode console behavior,
color detection and Node's net.Socket inheritance are not fully compatible. Concurrent
embedders must coordinate raw-mode changes and access to host descriptors.

### Child processes

`node:child_process` provides spawn, spawnSync, ChildProcess, exec, execFile and their synchronous variants. Subprocess pipes use Node Streams with backpressure. Synchronous capture drains both output pipes on a separate Tokio runtime. Options include env, cwd (file URL when node:url is installed), shell, timeout, maxBuffer, killSignal, detached, windowsHide, windowsVerbatimArguments, Unix argv0/uid/gid, and AbortSignal for asynchronous spawn. Buffered execution includes custom util.promisify results with a child property. The supervisor reaps children while the runtime is alive. Dropping an unreferenced runtime does not explicitly kill the child.

The three standard streams support pipe/inherit/ignore, numeric runtime filesystem descriptors and objects exposing a numeric fd. The filesystem provider duplicates the host file, preserving the caller's ownership and shared file offset. Signals are sent under the lock used to reap the child, and kill reports the OS outcome. Windows supports forceful termination rather than Unix signal semantics. The Tokio process feature adds signal-hook-registry on Unix.

Basic Tuki-to-Tuki fork and spawn with a fourth 'ipc' stdio entry support JSON messages, send callbacks, connected/channel, disconnect and message events, with matching process APIs in the child. The local TCP listener authenticates the child with a random per-child token. Messages have a 16 MiB frame limit. Child IPC starts unreferenced and is referenced when message/disconnect listeners are added. Process is an EventEmitter with runtime lifecycle integration.

The IPC protocol is not Node wire-compatible. Advanced serialization, native handle transfer, extra arbitrary child descriptors, IPC at indices other than 3, and Windows argv0 overrides are unsupported. Exact Node error and event ordering, cross-platform signal handling and shell quoting still need conformance validation.

The frozen process.config object describes a subset of Tuki's own build settings.
It does not copy Node's config.gypi. process.umask() reads the host creation mask.
setting it on Unix requires the ProcessUmask builder state, installed by the
standalone CLI but not by worker or embedded runtimes by default. The value is
process-wide. Linux reads /proc/self/status where available. Other Unix hosts
use a temporarily restrictive mask for the query. Windows supports reading zero,
not changing Unix permissions.

Process metadata includes build-derived Ada (ada-url package version), ICU4X (`icu4x` and the `icu` compatibility alias), OXC, Tokio and LibRegex/LibUnicode/LibTextCodec versions, with HTTP/TLS dependency versions only when applicable. The Node and V8 version fields are fixed npm compatibility values. Tuki uses neither engine nor libuv and reports no libuv version. `process.release.name` is `tuki`. Features report runtime capabilities, including false for the Node CDP inspector API and libuv. `process.kill()` is a host OS signal operation (including the current host process), unlike `process.exit()` which terminates only the VM. `emitWarning()` queues a warning event and prints through the default warning listener. Warning flags can be set on process, and NODE_NO_WARNINGS=1 suppresses the default output. The CLI supports --no-warnings, --trace-warnings, --no-deprecation, --trace-deprecation and --throw-deprecation. Full Node warning stack formatting and warning redirection remain incomplete.

Process lifecycle dispatch integrates with the core event loop via an optional per-VM callback. `beforeExit` runs at idle and can schedule referenced work. The `exit` event runs synchronously before normal or explicit termination. `unhandledRejection` and `rejectionHandled` are emitted at checkpoints, and `uncaughtException` / `uncaughtExceptionMonitor` receive errors at JavaScript execution boundaries. Without a handling listener, existing fatal error behavior is preserved. The standalone CLI opts into native signal subscriptions (Unix SIGINT, SIGTERM, SIGHUP, SIGQUIT, SIGUSR1/2 and SIGWINCH; Windows console SIGINT/SIGBREAK). They are unreferenced, coalesce signals, and poll only while listeners exist. Unix restores the previous handler on last-listener removal or teardown. Embedded runtimes leave host signals alone unless configured with ProcessSignalEvents; only one runtime may own each signal. Worker events and uncaught-exception capture callbacks are not implemented. Async work queued during exit is not drained. Embedders receive lifecycle events per completed entrypoint, rather than at host process destruction.

### VM contexts

`node:vm` implements `createContext`, `isContext`, `Script`, `runInContext`, `runInNewContext`, `runInThisContext`, `compileFunction` and `constants.DONT_CONTEXTIFY` using real same-VM LibJS realms with independent intrinsics and global environments. Direct contexts expose the actual global object. Ordinary sandboxes synchronize own property descriptors at script execution boundaries. later writes by callbacks and functions are reflected on the next script execution rather than immediately. Unchanged sandbox properties do not overwrite those writes. Existing object references cross realms without serialization. `Script` validates syntax at construction and reparses each run because LibJS script records are single-use. Contexts do not bootstrap Tuki/Node APIs, and dynamic imports from VM scripts and secondary realms reject rather than pollute the main module cache. All realms share the VM's promise job queue. Timeout, breakOnSigint, restricted code generation, custom dynamic imports, contextExtensions, cached data, module classes and memory measurement are unsupported. This is not a security boundary.

### Diagnostics, tracing and workers

- [`node:diagnostics_channel`](js/diagnostics_channel/README.md) implements named channels and tracing channels. Automatic runtime instrumentation is incomplete.
- [`node:trace_events`](js/trace_events/README.md) manages enabled tracing categories without native trace collection.
- [`node:worker_threads`](js/worker_threads/README.md) uses OS-thread-owned runtimes and native messaging queues.

### Compression

[`node:zlib`](js/zlib/README.md) provides native DEFLATE, raw DEFLATE and gzip codecs with Node stream, synchronous and callback-based APIs.
