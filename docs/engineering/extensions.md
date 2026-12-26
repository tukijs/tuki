# Extensions and built-in APIs

## Native operations

Use the existing `#[op]` procedural macro for native operations.

Synchronous operations may access the `Ctx` and JavaScript values directly.

Asynchronous operations must:

- Return an ordinary Rust future producing a `Result`.
- Use owned Rust arguments.
- Satisfy the scheduler's `Send` and lifetime requirements.
- Perform asynchronous work through Tokio.
- Return Rust-owned results to the event loop.
- Resolve or reject JavaScript promises on the owning runtime thread.

Never move context-bound JavaScript values into Tokio tasks.

Never bypass lifetime or thread-safety restrictions using unsafe code merely to satisfy the compiler.

Use `Persistent` when JavaScript values must survive individual context executions. Restore persistent values only within their owning runtime.

Register native operations through `generate_ops_module!`.

Prefer reusable native operations over separate implementations for each JavaScript API.

## JavaScript built-ins

Implement JavaScript-facing APIs in JavaScript where practical.

Rust should provide native functionality that JavaScript cannot implement efficiently or safely, such as filesystem access, networking, cryptography, and runtime scheduling.

Use the existing primordials module when implementing built-ins.

Capture required intrinsic constructors, functions, and prototype methods before user code executes.

Do not depend on mutable global objects or prototype methods that user code can override.
Use captured static functions such as `ArrayIsArray`, uncurried methods such as
`StringPrototypeSplit`, and captured constructors. Do not read methods from a captured
constructor or its prototype after bootstrap. Avoid implicit array iteration, spread, and
array destructuring for internal data where a user-replaced iterator would run.
Add regression tests that replace affected intrinsics before calling the built-in, including
before its first import when the module is lazy. Restore the intrinsics after the test.

Avoid unnecessary JavaScript wrapper functions and intermediate allocations, particularly in frequently executed APIs.

Prefer shared implementations when Web APIs and Node.js APIs require equivalent functionality.

Do not expose internal native operations directly to userland.

## Console

The `console` extension depends on `inspect`, not `node`. The inspector owns the shared
value formatter, argument validators, brands and native inspection operations. Node's
private utilities and public `node:util/types` re-export the same implementation.

Console writes to a sink with a callable `write()` method or a function receiving a
newline-terminated string. The global console uses the native print operation until
the optional `node-console` descriptor configures its process streams, warnings,
diagnostics and colors. The standard runtime installs this adapter when both features
are enabled. Do not import private Node modules directly from the console extension.

## Web IDL

The `webidl` extension owns Web IDL conversions in `tuki:webidl/conversions` and interface
helpers in `tuki:webidl/interfaces`. Web API extensions that use them declare it as a
dependency and need a grant from it. Do not add an IDL parser or binding generator. Call
converters by hand in the order the IDL declares, and keep API-specific logic out of the
extension. Node argument validation stays in the Node extensions and must not use these
converters.

Keep `tuki:webidl/interfaces` small, because bootstrap modules import it. Load
`tuki:webidl/conversions` lazily from APIs that bootstrap, before reading any argument.
Copy functions out of a lazily loaded namespace once instead of reading the namespace on
every call. `DOMException` and `QuotaExceededError` stay in core. See `apps/website/content/docs/webidl.mdx`.

## Events

The `events` extension owns `Event`, `CustomEvent`, `MessageEvent`, `EventTarget`,
`AbortController`, and `AbortSignal` in `tuki:events/interfaces`. Follow the DOM and HTML
Standard algorithms. There is no
node tree, and the global object is not an `EventTarget`. Do not add Node's `EventEmitter`
here. Listener exceptions are reported by throwing them again from a microtask after the
dispatch. `AbortSignal.timeout()` uses unreferenced core timers through
`scheduling::set_timer_referenced`, so timeout signals never keep a runtime alive. Signals
from `AbortSignal.any()` are weak in their sources unless they have abort listeners or
algorithms. Bootstrap evaluates only the interface shells. Argument conversion, dispatch,
and abort logic live in `tuki:events/algorithms`, which members load through
`tuki:core/lazy` before reading any argument. Future Fetch and Streams extensions use the
helpers exported there through a grant from `events`. See `apps/website/content/docs/events.mdx`.

## Structured cloning

`tuki_core::structured_data` implements HTML structured serialization, adapted from
LibWeb's `structured_serialize` at the pinned Ladybird revision. Do not link LibWeb. The
`structured-clone` extension only converts arguments and defines `structuredClone()`.
Future message channels must reuse the core algorithms instead of adding a public
serialization API. Detect values by internal slots, never by globals or prototypes.
Core registers the `DOMException` interfaces at bootstrap for cloning and for
`DataCloneError`. Within `structuredClone()`, buffer transfers move data blocks without copying and detach nothing when validation or serialization fails. Worker messaging uses a separate thread-safe representation. It copies transferred ArrayBuffers before detaching the originals and moves MessagePort endpoints between runtimes. See `apps/website/content/docs/structured-clone.mdx`.

## Cryptography

The `crypto` extension owns native crypto operations and Web Crypto.
It must not depend on `node`. `node:crypto` is the separate `node-crypto` extension in
`tuki-node`, which uses the private crypto operations through a grant. The standard runtime
installs it only when both features are enabled. Web IDL conversions come from the
`webidl` extension.

Bootstrap evaluates only `tuki:crypto/interfaces`. `tuki:crypto/random` and
`tuki:crypto/algorithms` load through `tuki:core/lazy` on first use. Interface methods must
load them before reading any argument so first calls keep the specified conversion order,
exceptions, and rejections. Applications that never call `SubtleCrypto` must not compile
the algorithms.

Use maintained RustCrypto crates and the operating system CSPRNG through `getrandom`. Do not
implement algorithms manually or fall back to weaker randomness. Compare secrets in
constant time. Wrap native secret copies in `zeroize` types. Validate KDF parameters
before calling crates that can panic or allocate infallibly.

Inputs up to 16 KiB are processed inline and settle from the event loop. Larger inputs and
all KDF work run on the blocking pool behind the per-runtime job limit. Copy inputs into
owned buffers before spawning. Match Node 24 validation order, error classes, and codes.
Do not claim FIPS compliance or OpenSSL behavior. See `apps/website/content/docs/crypto.mdx`.

## Error handling

Use `TukiError` for runtime-level errors and `tuki_core::values::Result` for native operations and other JavaScript-facing code.

Retrieve JavaScript exceptions before leaving their owning context.

Preserve exception messages and stack traces where possible.

Use appropriate JavaScript error types, including `TypeError`, `RangeError`, and `Error`.

Asynchronous failures should reject their corresponding promises instead of terminating the runtime unnecessarily.

Do not use `unwrap()`, `expect()`, `panic!()`, or `unreachable!()` for recoverable runtime errors.

User-provided input must not cause Rust panics.
