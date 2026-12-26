//! `Blob` and `File` from the File API, with object URLs in the `blob-url` extension.
//!
//! Blob contents live in Rust as shared, immutable [`Bytes`] parts. Slicing, streaming,
//! structured cloning, and object URLs share them without copying. Reading them into
//! JavaScript copies once, because LibJS array buffers cannot adopt Rust memory.

mod data;
pub mod url;

use std::io::Write;
use std::{collections::HashMap, sync::Arc};

use base64::{engine::general_purpose::STANDARD, write::EncoderWriter};
use tuki_core::{
    bytes::with_bytes,
    extension, op, state,
    structured_data::{mark_serializable, register_serializable},
    values::{
        Array, Ctx, Error, FromJs, Function, IntoJs, NativeObject, Object, Result, Uint8Array,
        Value,
    },
};
use tuki_streams::native::{Bytes, readable_handle};
use tuki_url_native::Url;

pub use data::{BlobData, BlobHandle};

/// The object URLs of a runtime. Entries hold the blob contents, not the JavaScript
/// objects, and the runtime drops them when it shuts down.
/// https://w3c.github.io/FileAPI/#url-model
#[derive(Default)]
struct ObjectUrls(HashMap<String, (BlobHandle, String)>);

fn initialize(ctx: Ctx<'_>) -> Result<()> {
    state::with_state(ctx, |state| {
        state.insert(ObjectUrls::default())?;

        Ok(())
    })
}

/// The contents of the blob behind an object URL, for future URL fetching. The URL must
/// not have a fragment.
pub fn resolve_object_url(ctx: Ctx<'_>, url: &str) -> Result<Option<BlobHandle>> {
    state::with_state(ctx, |state| {
        Ok(state
            .get::<ObjectUrls>()?
            .0
            .get(url)
            .map(|(data, _)| data.clone()))
    })
}

/// Resolve the immutable data and MIME type together for a Fetch response.
pub fn resolve_object_url_with_type(
    ctx: Ctx<'_>,
    url: &str,
) -> Result<Option<(BlobHandle, String)>> {
    state::with_state(ctx, |state| {
        Ok(state.get::<ObjectUrls>()?.0.get(url).cloned())
    })
}

/// The contents of a `Blob` handle from `tuki:blob/private`.
pub fn blob_data(handle: &NativeObject<'_, BlobHandle>) -> Result<BlobHandle> {
    Ok(Arc::clone(&*handle.borrow()?))
}

/// A blob handle over `data`, which `tuki:blob/private` accepts.
pub fn create_handle<'js>(ctx: Ctx<'js>, data: BlobData) -> Result<NativeObject<'js, BlobHandle>> {
    NativeObject::new(ctx, Arc::new(data))
}

/// Create blob contents from processed blob parts: strings, `Uint8Array` views of buffer
/// sources, and blob handles. Strings are encoded as UTF-8 and buffer sources are copied.
/// https://w3c.github.io/FileAPI/#process-blob-parts
#[op]
fn blob_create<'js>(
    ctx: Ctx<'js>,
    parts: Object<'js>,
    native_endings: bool,
) -> Result<NativeObject<'js, BlobHandle>> {
    let length = Array::length(&parts)?;
    let mut bytes = Vec::new();

    for index in 0..length {
        let part = parts.get::<Value<'js>>(&index.to_string())?;

        if let Some(text) = part.as_string() {
            let text = if native_endings {
                data::native_line_endings(&text)
            } else {
                text
            };

            bytes.push(Bytes::from(text));
        } else if let Ok(blob) = NativeObject::<BlobHandle>::from_js(ctx, part.clone()) {
            bytes.extend(blob.borrow()?.parts().iter().cloned());
        } else {
            let view = Uint8Array::from_js(ctx, part)?;

            // SAFETY: The blob constructor passes views of buffers that were checked to be
            // unshared, and only this copy runs while the bytes are borrowed.
            let copy = unsafe { with_bytes(&view, Bytes::copy_from_slice)? };

            bytes.push(copy);
        }
    }

    create_handle(ctx, BlobData::new(bytes))
}

/// The bytes from `start` to `end`, which the caller already made relative and clamped.
#[op]
fn blob_slice<'js>(
    ctx: Ctx<'js>,
    blob: NativeObject<'js, BlobHandle>,
    start: f64,
    end: f64,
) -> Result<NativeObject<'js, BlobHandle>> {
    let slice = blob.borrow()?.slice(start as u64, end as u64);

    create_handle(ctx, slice)
}

#[op]
fn blob_size(blob: NativeObject<'_, BlobHandle>) -> Result<f64> {
    Ok(blob.borrow()?.size() as f64)
}

#[op]
fn blob_bytes<'js>(ctx: Ctx<'js>, blob: NativeObject<'js, BlobHandle>) -> Result<Uint8Array<'js>> {
    let data = blob_data(&blob)?;

    match data.parts() {
        [] => Uint8Array::new(ctx, &[]),
        [part] => Uint8Array::new(ctx, part),
        _ => Uint8Array::new(ctx, &data.to_vec()),
    }
}

#[op]
fn blob_text(blob: NativeObject<'_, BlobHandle>) -> Result<String> {
    Ok(blob.borrow()?.text())
}

/// A FileReader data URL, base64-encoded directly from the shared Blob parts.
#[op]
fn blob_data_url(blob: NativeObject<'_, BlobHandle>, mime_type: String) -> Result<String> {
    let data = blob.borrow()?;
    let media_type = if mime_type.is_empty() { "" } else { &mime_type };
    let prefix = format!("data:{media_type};base64,");
    let byte_len: usize = data
        .size()
        .try_into()
        .map_err(|_| Error::message("Blob is too large to encode as a data URL"))?;
    let encoded_len = byte_len
        .checked_add(2)
        .and_then(|length| length.checked_div(3))
        .and_then(|length| length.checked_mul(4))
        .ok_or_else(|| Error::message("Blob is too large to encode as a data URL"))?;
    let capacity = prefix
        .len()
        .checked_add(encoded_len)
        .ok_or_else(|| Error::message("Blob is too large to encode as a data URL"))?;
    let mut output = Vec::new();
    output
        .try_reserve_exact(capacity)
        .map_err(|error| Error::message(error.to_string()))?;
    output.extend_from_slice(prefix.as_bytes());

    {
        let mut encoder = EncoderWriter::new(&mut output, &STANDARD);
        for part in data.parts() {
            encoder
                .write_all(part)
                .map_err(|error| Error::message(error.to_string()))?;
        }
        encoder
            .finish()
            .map_err(|error| Error::message(error.to_string()))?;
    }

    String::from_utf8(output)
        .map_err(|error| Error::message(format!("Base64 encoding produced invalid UTF-8: {error}")))
}

/// A FileReader binary string, where each byte is one code unit in the range 0..255.
#[op]
fn blob_binary_string(blob: NativeObject<'_, BlobHandle>) -> Result<String> {
    let data = blob.borrow()?;
    let byte_len: usize = data
        .size()
        .try_into()
        .map_err(|_| Error::message("Blob is too large to read as a binary string"))?;
    let utf8_len = data.parts().iter().try_fold(byte_len, |length, part| {
        let non_ascii = part.iter().filter(|byte| **byte >= 0x80).count();
        length
            .checked_add(non_ascii)
            .ok_or_else(|| Error::message("Blob is too large to read as a binary string"))
    })?;
    let mut output = String::new();
    output
        .try_reserve_exact(utf8_len)
        .map_err(|error| Error::message(error.to_string()))?;

    for part in data.parts() {
        for byte in part.iter() {
            output.push(char::from(*byte));
        }
    }

    Ok(output)
}

#[op]
fn blob_stream<'js>(ctx: Ctx<'js>, blob: NativeObject<'js, BlobHandle>) -> Result<Value<'js>> {
    let source = blob.borrow()?.source();

    readable_handle(ctx, source)
}

#[op]
fn blob_register_serializable(deserialize: Function<'_>) -> Result<u32> {
    register_serializable(deserialize)
}

#[op]
fn blob_mark_serializable(object: Object<'_>, identifier: u32) -> Result<()> {
    mark_serializable(object, identifier)
}

/// https://w3c.github.io/FileAPI/#unicodeBlobURL
#[op]
fn object_url_create(
    ctx: Ctx<'_>,
    blob: NativeObject<'_, BlobHandle>,
    mime_type: String,
) -> Result<String> {
    let mut random = [0u8; 16];

    getrandom::fill(&mut random)
        .map_err(|error| Error::message(format!("Random number generation failed: {error}")))?;

    let uuid = uuid::Builder::from_random_bytes(random).into_uuid();
    // Tuki has no document, so the origin of its environment is opaque and serializes as
    // "null".
    let url = format!("blob:null/{}", uuid.hyphenated());
    let data = blob_data(&blob)?;

    state::with_state(ctx, |state| {
        state
            .get_mut::<ObjectUrls>()?
            .0
            .insert(url.clone(), (data, mime_type));

        Ok(())
    })?;

    Ok(url)
}

/// Remove an entry. `url` is the parsed blob URL serialized without its fragment.
#[op]
fn object_url_revoke(ctx: Ctx<'_>, url: String) -> Result<()> {
    let removed = state::with_state(ctx, |state| {
        Ok(state.get_mut::<ObjectUrls>()?.0.remove(&url))
    })?;

    // The contents may hold the last reference to large buffers. Drop them after the state
    // borrow ends.
    drop(removed);

    Ok(())
}

/// Resolve an object URL to its shared Blob handle, size, and MIME type.
#[op]
fn object_url_resolve<'js>(ctx: Ctx<'js>, url: String) -> Result<Vec<Value<'js>>> {
    let Ok(mut parsed) = Url::parse(&url, None) else {
        return Ok(Vec::new());
    };
    if parsed.protocol() != "blob:" {
        return Ok(Vec::new());
    }
    parsed.set_search(None);
    parsed.set_hash(None);

    let Some((data, mime_type)) = resolve_object_url_with_type(ctx, parsed.href())? else {
        return Ok(Vec::new());
    };
    let size = data.size() as f64;
    let blob = NativeObject::new(ctx, data)?;

    Ok(vec![
        blob.into_js(ctx)?,
        ctx.number(size),
        ctx.string(&mime_type),
    ])
}

extension! {
    name = "blob",
    dependencies = ["webidl", "encoding", "streams", "events"],
    grants = ["blob-url", "fetch", "node-stream", "node"],
    ops = [
        blob_create,
        blob_slice,
        blob_size,
        blob_bytes,
        blob_text,
        blob_data_url,
        blob_binary_string,
        blob_stream,
        blob_register_serializable,
        blob_mark_serializable,
        object_url_create,
        object_url_revoke,
        object_url_resolve,
    ],
    modules = {
        tuki {
            Private "blob/interfaces" => ts("interfaces.ts"),
            Private "blob/private" => ts("private.ts"),
            Private "blob/bootstrap" => ts("bootstrap.ts"),
        }
    },
    bootstrap = ["tuki:blob/bootstrap"],
    state = initialize,
}
