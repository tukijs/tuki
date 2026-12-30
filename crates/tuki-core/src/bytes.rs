use libjs_sys::libjs_rust::api::{ArrayBuffer, DataBlock, Gc};

use crate::values::{Ctx, Error, FromJs, IntoJs, Result, Uint8Array, Value};

/// The buffer, byte offset, and byte length of a view that is still in bounds.
fn view_range(array: &Uint8Array<'_>) -> Result<(Gc<ArrayBuffer>, usize, usize)> {
    let view = array.raw();
    let length = array.byte_length()?;

    Ok((view.viewed_array_buffer(), view.byte_offset(), length))
}

/// The start of the `length` bytes of `block` at `offset`, or a dangling pointer when the
/// range is empty. The pointer stays valid only while the block is borrowed and unchanged.
fn block_start(block: &DataBlock, offset: usize, length: usize) -> Result<*mut u8> {
    if length == 0 {
        return Ok(std::ptr::NonNull::dangling().as_ptr());
    }

    offset
        .checked_add(length)
        .filter(|end| *end <= block.size())
        .ok_or_else(|| Error::range_error("Typed array view is out of bounds"))?;

    let start = block.data_at(offset);

    debug_assert!(!start.is_null());

    Ok(start)
}

/// Borrow a rooted view without copying its backing bytes.
///
/// # Safety
///
/// The input must not be concurrently mutated. The closure must not run JavaScript
/// or otherwise mutate, detach, or resize the backing buffer. Snapshot shared inputs
/// in JavaScript before entering a native operation that uses this function.
pub unsafe fn with_bytes<T>(array: &Uint8Array<'_>, f: impl FnOnce(&[u8]) -> T) -> Result<T> {
    let (buffer, offset, length) = view_range(array)?;

    buffer.with_data_block(|block| {
        let start = block_start(block, offset, length)?;
        // SAFETY: The range lies inside the block, which stays borrowed for the closure.
        // The caller runs no JavaScript and allocates nothing on the heap while the slice
        // exists, so no collection can move or free the storage and nothing mutates it.
        let bytes = unsafe { std::slice::from_raw_parts(start, length) };

        Ok(f(bytes))
    })
}

/// Mutably borrow a rooted view without copying its backing bytes. Only the bytes
/// inside the view's offset and length are reachable through the slice. Views of a
/// `SharedArrayBuffer` are rejected, because another agent could access the memory
/// while Rust holds a mutable reference to it.
///
/// # Safety
///
/// The same requirements as [`with_bytes`] apply.
pub unsafe fn with_bytes_mut<T>(
    array: &Uint8Array<'_>,
    f: impl FnOnce(&mut [u8]) -> T,
) -> Result<T> {
    let (buffer, offset, length) = view_range(array)?;

    if buffer.is_shared_array_buffer() {
        return Err(Error::type_error(
            "Cannot write to a shared buffer directly",
        ));
    }

    buffer.with_data_block(|block| {
        let start = block_start(block, offset, length)?;
        // SAFETY: As in `with_bytes`. The buffer is also not shared with another agent and
        // the caller runs no JavaScript while the slice exists, so this is the only
        // reference to these bytes.
        let bytes = unsafe { std::slice::from_raw_parts_mut(start, length) };

        Ok(f(bytes))
    })
}

/// Search an in-bounds window of fixed, engine-owned backing stores. The result is an
/// offset relative to the haystack view, -1 for a miss, or None to use the caller's
/// regular path for unsupported views and ranges.
pub fn find_owned_byte_sequence(
    haystack: &Uint8Array<'_>,
    needle: &Uint8Array<'_>,
    start: usize,
    end: usize,
    forward: bool,
) -> Result<Option<f64>> {
    let result = with_owned_bytes(haystack, |bytes| {
        let Some(window) = bytes.get(start..end) else {
            return Ok(None);
        };
        with_owned_bytes(needle, |needle| {
            let offset = if forward {
                memchr::memmem::find(window, needle)
            } else {
                memchr::memmem::rfind(window, needle)
            };
            offset.map_or(-1.0, |offset| (start + offset) as f64)
        })
    })?;

    Ok(result.transpose()?.flatten())
}

// The only callers perform Rust searches without entering or allocating in the engine.
fn with_owned_bytes<T>(
    array: &Uint8Array<'_>,
    search: impl FnOnce(&[u8]) -> T,
) -> Result<Option<T>> {
    let buffer = array.raw().viewed_array_buffer();
    if buffer.is_shared_array_buffer() || !buffer.is_fixed_length() || buffer.is_detached() {
        return Ok(None);
    }
    let (_, offset, length) = view_range(array)?;
    buffer.with_data_block(|block| {
        if block.is_external() || block.is_in_shared_store() {
            return Ok(None);
        }
        let start = block_start(block, offset, length)?;
        // SAFETY: The rooted view is within a borrowed, fixed, engine-owned block.
        // The search calls no JS, and both views may read an overlapping block.
        let bytes = unsafe { std::slice::from_raw_parts(start, length) };
        Ok(Some(search(bytes)))
    })
}

pub struct Bytes(pub Vec<u8>);

impl<'js> IntoJs<'js> for Bytes {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        Ok(Uint8Array::new(ctx, &self.0)?.as_value())
    }
}

impl<'js> FromJs<'js> for Bytes {
    fn from_js(ctx: Ctx<'js>, value: Value<'js>) -> Result<Self> {
        let array = Uint8Array::from_js(ctx, value)?;
        let (buffer, offset, length) = view_range(&array)?;
        let mut bytes = vec![0; length];

        // The owned snapshot can move to Tokio without retaining engine memory.
        buffer.copy_to(offset, &mut bytes);

        Ok(Self(bytes))
    }
}

/// Expose a borrowed address without creating a Rust slice. Used by the explicitly
/// unsafe FFI API. The caller must keep the view alive and prevent detachment,
/// transfer, resize, or concurrent mutation for as long as the pointer is used.
/// This does not pin the backing storage or extend its lifetime.
pub fn raw_pointer(array: &Uint8Array<'_>) -> Result<usize> {
    let (buffer, offset, length) = view_range(array)?;
    if buffer.is_shared_array_buffer() {
        return Err(Error::type_error(
            "SharedArrayBuffer pointers are not supported",
        ));
    }
    if length == 0 {
        return Ok(0);
    }
    buffer.with_data_block(|block| Ok(block_start(block, offset, length)? as usize))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::engine::Engine;

    #[test]
    fn owned_search_reports_view_relative_matches_and_checked_ranges() {
        let engine = Engine::new().unwrap();
        engine.with(|ctx| {
            let data = Uint8Array::new(ctx, b"!abababa!").unwrap();
            let needle = Uint8Array::new(ctx, b"aba").unwrap();
            assert_eq!(
                find_owned_byte_sequence(&data, &needle, 2, 8, true).unwrap(),
                Some(3.0)
            );
            assert_eq!(
                find_owned_byte_sequence(&data, &needle, 0, 6, false).unwrap(),
                Some(3.0)
            );
            assert_eq!(
                find_owned_byte_sequence(&data, &needle, 0, 2, true).unwrap(),
                Some(-1.0)
            );
            assert_eq!(
                find_owned_byte_sequence(&data, &needle, 0, usize::MAX, true).unwrap(),
                None
            );
            assert_eq!(
                find_owned_byte_sequence(&data, &data, 0, 9, true).unwrap(),
                Some(0.0)
            );
        });
    }
}
