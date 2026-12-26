# tuki-console

Console formatting and output for the standard runtime.

## API

The global `console` and the `node:console` module, adapted from Node's
`lib/internal/console`. Like Node, the global console is a configurable, non-enumerable global property, its methods are bound own properties, and `node:console` exports the same object and its methods. Messages use `util.format()` placeholders (`%s`, `%d`, `%i`, `%f`, `%j`, `%o`, `%O`, `%c` and `%%`). Grouping, counters, timers, assertions, traces and `console.table()` follow Node 24. Without Node, timer and counter warnings are written to the console. With the Node adapter, warnings go through `process.emitWarning()` and logging methods publish their arguments on the `console.*` diagnostics channels.

The global console writes through a native operation by default. The optional `node-console` adapter resolves Node's process streams lazily and writes through them when available.

`new Console(stdout, stderr, ignoreErrors)` and `new Console(options)` accept writable streams, objects with a callable `write()` method, or functions receiving newline-terminated strings. A callable `write()` takes precedence over a function sink. The constructor accepts the Node options `stdout`, `stderr`, `ignoreErrors`, `colorMode`, `inspectOptions` and `groupIndentation`. Like Node, a console that ignores errors still rethrows stack overflows from a writer.

Differences from Node:

- LibJS reports a stack overflow as `InternalError` instead of V8's `RangeError`.
- The global console does not include the V8 inspector methods `profile`, `profileEnd`, `timeStamp`, `context` and `createTask`.

The extension also installs synchronous terminal dialogs: `alert(message)` waits for a line, `confirm(message)` accepts y/yes (otherwise false), and `prompt(message, defaultValue)` returns the entered string or the default on an empty line. EOF returns null from prompt and false from confirm. These functions block the VM thread while reading from stdin. They flush stdout even when input is redirected.

## Integration

Runtime extension name: `console`. Required extensions: [`inspect`](../inspect).

Included by the standard runtime through its `console` Cargo feature. Embedders using the minimal core builder must register `tuki_console::init()` and all required dependencies (including transitive ones).

The standard builder installs the adapter when both the `console` and `node` features are enabled. Embedders assembling their own Node runtime can register `tuki_node::console::init()` alongside the two extensions. The `inspect` extension supplies shared formatting and argument validation. The native `print` operation writes to stdout or stderr, and `monotonicNow` provides the clock for `console.time()`.

See [runtime extensions](../../apps/website/content/docs/extensions.mdx).
