# tuki-events

DOM event and abort interfaces without a document tree.

## API

`Event`, `CustomEvent`, `MessageEvent`, `ProgressEvent`, `EventTarget`, `AbortController` and `AbortSignal`.

## Integration

Runtime extension name: `events`. Required extensions: [`webidl`](../webidl).

Included by the standard runtime through its `events` Cargo feature. Embedders using the minimal core builder must register `tuki_events::init()` and all required dependencies (including transitive ones).

The runtime initializes the interfaces at startup and loads dispatch and abort algorithms on demand. Native operations supply timestamps and unreferenced timeout scheduling for `AbortSignal.timeout()`. The global object is not an EventTarget, and this extension does not implement Node's EventEmitter.

See [runtime extensions](../../apps/website/content/docs/extensions.mdx), and [events and abort signals](../../apps/website/content/docs/events.mdx).
