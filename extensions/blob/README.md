# tuki-blob

`Blob`, `File`, and `FileReader` from the File API, and object URLs.

## API

`Blob`, `File`, and `FileReader` are installed as globals. `FileReader` supports
`readAsArrayBuffer()`, `readAsBinaryString()`, `readAsDataURL()`, and `readAsText()`,
with File API ready-state and progress events. It reads Blob and File values already
provided to the runtime.

The `blob-url` extension also installs `URL.createObjectURL()` and `URL.revokeObjectURL()`.

## Integration

Runtime extension name: `blob`. Required extensions: [`webidl`](../webidl),
[`encoding`](../encoding), [`streams`](../streams), and [`events`](../events), with their
own dependencies.

The `blob-url` extension in this crate adds the `URL` static methods. It depends on `blob`
and [`url`](../url), so neither of those depends on the other. The standard runtime installs
both through its `blob` and `url` Cargo features. Embedders using the minimal core builder
register `tuki_blob::init()` and, for object URLs, `tuki_blob::url::init()`.

Blob contents are immutable Rust data shared between blobs, slices, streams, structured
clones, and object URL entries, so none of these copy bytes. Reading contents into
JavaScript copies them once. Object URLs belong to their runtime and are released when it
is dropped. `tuki_blob::resolve_object_url()` resolves object URLs for the Fetch extension.

See [runtime extensions](../../apps/website/content/docs/extensions.mdx).
