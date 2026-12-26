//! Unsafe C ABI calls. The caller owns native signatures and pointer lifetimes.
//! Libffi CIFs and dynamic-library handles remain on the VM thread.
use libffi::middle::{Arg, Cif, CodePtr, Type, arg};
use libloading::Library;
use std::{
    ffi::{CStr, c_char, c_void},
    ptr,
};
use tuki_core::{
    bytes::{self, Bytes},
    extension, op,
    values::{
        Array, ArrayBuffer, Ctx, Error, IntoJs, NativeObject, Object, Result, Uint8Array, Value,
    },
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Void,
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    I64,
    U64,
    F32,
    F64,
    Pointer,
}

impl Kind {
    fn parse(name: &str) -> Result<Self> {
        Ok(match name {
            "void" => Self::Void,
            "i8" | "int8" => Self::I8,
            "u8" | "uint8" | "bool" => Self::U8,
            "char" => {
                if c_char::MIN == 0 {
                    Self::U8
                } else {
                    Self::I8
                }
            }
            "i16" | "int16" => Self::I16,
            "u16" | "uint16" => Self::U16,
            "i32" | "int32" => Self::I32,
            "u32" | "uint32" => Self::U32,
            "i64" | "int64" => Self::I64,
            "u64" | "uint64" => Self::U64,
            "f32" | "float" | "float32" => Self::F32,
            "f64" | "double" | "float64" => Self::F64,
            "pointer" | "ptr" | "string" | "str" | "buffer" | "arraybuffer" | "function" => {
                Self::Pointer
            }
            _ => return Err(Error::type_error(format!("Unknown FFI type: {name}"))),
        })
    }
    fn ffi(self) -> Type {
        match self {
            Self::Void => Type::void(),
            Self::I8 => Type::i8(),
            Self::U8 => Type::u8(),
            Self::I16 => Type::i16(),
            Self::U16 => Type::u16(),
            Self::I32 => Type::i32(),
            Self::U32 => Type::u32(),
            Self::I64 => Type::i64(),
            Self::U64 => Type::u64(),
            Self::F32 => Type::f32(),
            Self::F64 => Type::f64(),
            Self::Pointer => Type::pointer(),
        }
    }
    fn size(self) -> usize {
        match self {
            Self::Void => 0,
            Self::I8 | Self::U8 => 1,
            Self::I16 | Self::U16 => 2,
            Self::I32 | Self::U32 | Self::F32 => 4,
            Self::I64 | Self::U64 | Self::F64 => 8,
            Self::Pointer => std::mem::size_of::<usize>(),
        }
    }
}

enum Scalar {
    I8(i8),
    U8(u8),
    I16(i16),
    U16(u16),
    I32(i32),
    U32(u32),
    I64(i64),
    U64(u64),
    F32(f32),
    F64(f64),
    Pointer(*mut c_void),
}
fn invalid() -> Error {
    Error::type_error("Invalid FFI argument")
}
fn address(text: &str) -> Result<usize> {
    text.parse()
        .map_err(|_| Error::range_error("Invalid native pointer"))
}

impl Scalar {
    fn parse(kind: Kind, value: Value<'_>) -> Result<Self> {
        fn integer(value: &Value<'_>, min: f64, max: f64) -> Result<f64> {
            let n = value.as_number().ok_or_else(invalid)?;
            if !n.is_finite() || n.fract() != 0.0 || n < min || n > max {
                return Err(Error::range_error("FFI integer out of range"));
            }
            Ok(n)
        }
        macro_rules! int {
            ($variant:ident,$ty:ty) => {
                Self::$variant(integer(&value, <$ty>::MIN as f64, <$ty>::MAX as f64)? as $ty)
            };
        }
        Ok(match kind {
            Kind::I8 => int!(I8, i8),
            Kind::U8 => int!(U8, u8),
            Kind::I16 => int!(I16, i16),
            Kind::U16 => int!(U16, u16),
            Kind::I32 => int!(I32, i32),
            Kind::U32 => int!(U32, u32),
            Kind::I64 => Self::I64(
                value
                    .as_string()
                    .ok_or_else(invalid)?
                    .parse()
                    .map_err(|_| Error::range_error("Invalid int64"))?,
            ),
            Kind::U64 => Self::U64(
                value
                    .as_string()
                    .ok_or_else(invalid)?
                    .parse()
                    .map_err(|_| Error::range_error("Invalid uint64"))?,
            ),
            Kind::F32 => Self::F32(value.as_number().ok_or_else(invalid)? as f32),
            Kind::F64 => Self::F64(value.as_number().ok_or_else(invalid)?),
            Kind::Pointer => {
                Self::Pointer(address(&value.as_string().ok_or_else(invalid)?)? as *mut c_void)
            }
            Kind::Void => return Err(invalid()),
        })
    }
    fn arg(&self) -> Arg<'_> {
        match self {
            Self::I8(v) => arg(v),
            Self::U8(v) => arg(v),
            Self::I16(v) => arg(v),
            Self::U16(v) => arg(v),
            Self::I32(v) => arg(v),
            Self::U32(v) => arg(v),
            Self::I64(v) => arg(v),
            Self::U64(v) => arg(v),
            Self::F32(v) => arg(v),
            Self::F64(v) => arg(v),
            Self::Pointer(v) => arg(v),
        }
    }
    unsafe fn write(self, target: *mut u8) {
        // SAFETY: the caller guarantees a writable range for the selected type.
        unsafe {
            match self {
                Self::I8(v) => ptr::write_unaligned(target.cast(), v),
                Self::U8(v) => ptr::write_unaligned(target.cast(), v),
                Self::I16(v) => ptr::write_unaligned(target.cast(), v),
                Self::U16(v) => ptr::write_unaligned(target.cast(), v),
                Self::I32(v) => ptr::write_unaligned(target.cast(), v),
                Self::U32(v) => ptr::write_unaligned(target.cast(), v),
                Self::I64(v) => ptr::write_unaligned(target.cast(), v),
                Self::U64(v) => ptr::write_unaligned(target.cast(), v),
                Self::F32(v) => ptr::write_unaligned(target.cast(), v),
                Self::F64(v) => ptr::write_unaligned(target.cast(), v),
                Self::Pointer(v) => ptr::write_unaligned(target.cast(), v),
            }
        }
    }
}

struct Loaded(Option<Library>);
struct Prepared {
    cif: Cif,
    pointer: usize,
    arguments: Vec<Kind>,
    result: Kind,
}

fn open_library(path: Option<String>) -> Result<Library> {
    // SAFETY: loading arbitrary native libraries is explicitly the FFI contract.
    unsafe {
        match path {
            Some(path) => Library::new(path).map_err(|e| Error::message(e.to_string())),
            None => {
                #[cfg(unix)]
                {
                    Ok(libloading::os::unix::Library::this().into())
                }
                #[cfg(windows)]
                {
                    Err(Error::type_error("A library path is required on Windows"))
                }
            }
        }
    }
}
fn symbol(library: &Library, name: &str) -> Result<usize> {
    if name.is_empty() || name.as_bytes().contains(&0) {
        return Err(Error::type_error("Invalid native symbol name"));
    }
    // SAFETY: only the address is extracted here, never called until the user
    // supplies an explicit signature.
    let pointer = unsafe {
        *library
            .get::<*mut c_void>(name.as_bytes())
            .map_err(|e| Error::message(e.to_string()))?
    };
    if pointer.is_null() {
        return Err(Error::message("Native symbol is null"));
    }
    Ok(pointer as usize)
}
fn closed() -> Error {
    Error::message("Dynamic library is closed")
}

#[op]
fn ffi_open<'js>(ctx: Ctx<'js>, path: Option<String>) -> Result<NativeObject<'js, Loaded>> {
    use tuki_core::permissions::{PermissionKind, check_category, check_resource};
    match path.as_deref() {
        // A bare library name is resolved by the OS loader; a filesystem rule
        // cannot authorize an unknown resolved path.
        Some(path) if std::path::Path::new(path).is_absolute() => {
            check_resource(ctx, PermissionKind::Ffi, path, "ffi.open")?
        }
        _ => check_category(ctx, PermissionKind::Ffi, "ffi.open")?,
    }
    NativeObject::new(ctx, Loaded(Some(open_library(path)?)))
}
#[op]
fn ffi_close(handle: NativeObject<'_, Loaded>) -> Result<()> {
    handle.borrow_mut()?.0.take();
    Ok(())
}
#[op]
fn ffi_symbol(handle: NativeObject<'_, Loaded>, name: String) -> Result<String> {
    let h = handle.borrow()?;
    Ok(symbol(h.0.as_ref().ok_or_else(closed)?, &name)?.to_string())
}
#[op]
fn ffi_prepare<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, Loaded>,
    name: String,
    arguments: Vec<String>,
    result: String,
) -> Result<Value<'js>> {
    let result = Kind::parse(&result)?;
    let arguments = arguments
        .iter()
        .map(|s| Kind::parse(s))
        .collect::<Result<Vec<_>>>()?;
    if arguments.contains(&Kind::Void) {
        return Err(Error::type_error("void cannot be an argument type"));
    }
    let pointer = symbol(handle.borrow()?.0.as_ref().ok_or_else(closed)?, &name)?;
    let cif = Cif::new(arguments.iter().map(|kind| kind.ffi()), result.ffi());
    let prepared = NativeObject::new(
        ctx,
        Prepared {
            cif,
            pointer,
            arguments,
            result,
        },
    )?;
    vec![prepared.into_js(ctx)?, pointer.to_string().into_js(ctx)?].into_js(ctx)
}

#[op]
fn ffi_invoke<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, Loaded>,
    prepared: NativeObject<'js, Prepared>,
    values: Object<'js>,
    _roots: Object<'js>,
) -> Result<Value<'js>> {
    let h = handle.borrow()?;
    if h.0.is_none() {
        return Err(closed());
    }
    let p = prepared.borrow()?;
    if Array::length(&values)? != p.arguments.len() as u64 {
        return Err(Error::type_error("Incorrect FFI argument count"));
    }
    let mut scalars = Vec::with_capacity(p.arguments.len());
    for (i, kind) in p.arguments.iter().enumerate() {
        scalars.push(Scalar::parse(*kind, values.get_index(i as u32)?)?);
    }
    let args: Vec<_> = scalars.iter().map(Scalar::arg).collect();
    let pointer = CodePtr(p.pointer as *mut c_void);
    // SAFETY: libffi handles ABI-specific register/stack layout. The user is
    // responsible for the actual C function matching the declared signature.
    // The library borrow and rooted JS arguments stay alive throughout.
    unsafe {
        Ok(match p.result {
            Kind::Void => {
                p.cif.call::<()>(pointer, &args);
                ctx.undefined()
            }
            Kind::I8 => ctx.number(p.cif.call::<i8>(pointer, &args) as f64),
            Kind::U8 => ctx.number(p.cif.call::<u8>(pointer, &args) as f64),
            Kind::I16 => ctx.number(p.cif.call::<i16>(pointer, &args) as f64),
            Kind::U16 => ctx.number(p.cif.call::<u16>(pointer, &args) as f64),
            Kind::I32 => ctx.number(p.cif.call::<i32>(pointer, &args) as f64),
            Kind::U32 => ctx.number(p.cif.call::<u32>(pointer, &args) as f64),
            Kind::I64 => ctx.string(&p.cif.call::<i64>(pointer, &args).to_string()),
            Kind::U64 => ctx.string(&p.cif.call::<u64>(pointer, &args).to_string()),
            Kind::F32 => ctx.number(p.cif.call::<f32>(pointer, &args) as f64),
            Kind::F64 => ctx.number(p.cif.call::<f64>(pointer, &args)),
            Kind::Pointer => {
                ctx.string(&(p.cif.call::<*mut c_void>(pointer, &args) as usize).to_string())
            }
        })
    }
}

fn range(pointer: &str, offset: usize, length: usize) -> Result<*mut u8> {
    let pointer = address(pointer)?;
    if pointer == 0 && (length != 0 || offset != 0) {
        return Err(Error::range_error("Null native pointer"));
    }
    let start = pointer
        .checked_add(offset)
        .ok_or_else(|| Error::range_error("Native pointer overflow"))?;
    start
        .checked_add(length)
        .filter(|_| length <= isize::MAX as usize)
        .ok_or_else(|| Error::range_error("Native memory range overflow"))?;
    Ok(start as *mut u8)
}
#[op(permissions(ffi))]
fn ffi_raw_pointer(array: Uint8Array<'_>) -> Result<String> {
    Ok(bytes::raw_pointer(&array)?.to_string())
}

#[op(permissions(ffi))]
fn ffi_read<'js>(
    ctx: Ctx<'js>,
    pointer: String,
    offset: usize,
    kind: String,
) -> Result<Value<'js>> {
    let kind = Kind::parse(&kind)?;
    let p = range(&pointer, offset, kind.size())?;
    // SAFETY: raw memory validity is the responsibility of the caller.
    unsafe {
        Ok(match kind {
            Kind::I8 => ctx.number(ptr::read_unaligned(p.cast::<i8>()) as f64),
            Kind::U8 => ctx.number(ptr::read_unaligned(p.cast::<u8>()) as f64),
            Kind::I16 => ctx.number(ptr::read_unaligned(p.cast::<i16>()) as f64),
            Kind::U16 => ctx.number(ptr::read_unaligned(p.cast::<u16>()) as f64),
            Kind::I32 => ctx.number(ptr::read_unaligned(p.cast::<i32>()) as f64),
            Kind::U32 => ctx.number(ptr::read_unaligned(p.cast::<u32>()) as f64),
            Kind::I64 => ctx.string(&ptr::read_unaligned(p.cast::<i64>()).to_string()),
            Kind::U64 => ctx.string(&ptr::read_unaligned(p.cast::<u64>()).to_string()),
            Kind::F32 => ctx.number(ptr::read_unaligned(p.cast::<f32>()) as f64),
            Kind::F64 => ctx.number(ptr::read_unaligned(p.cast::<f64>())),
            _ => return Err(invalid()),
        })
    }
}
#[op(permissions(ffi))]
fn ffi_write(pointer: String, offset: usize, kind: String, value: Value<'_>) -> Result<()> {
    let kind = Kind::parse(&kind)?;
    let scalar = Scalar::parse(kind, value)?;
    let p = range(&pointer, offset, kind.size())?;
    unsafe {
        scalar.write(p);
    }
    Ok(())
}
#[op(permissions(ffi))]
fn ffi_string(pointer: String) -> Result<Option<String>> {
    let p = address(&pointer)?;
    if p == 0 {
        return Ok(None);
    }
    // SAFETY: the caller promises a live NUL-terminated native string.
    Ok(Some(
        unsafe { CStr::from_ptr(p as *const c_char) }
            .to_string_lossy()
            .into_owned(),
    ))
}
#[op(permissions(ffi))]
fn ffi_copy<'js>(ctx: Ctx<'js>, pointer: String, length: usize) -> Result<ArrayBuffer<'js>> {
    let p = range(&pointer, 0, length)?;
    let mut bytes = vec![0u8; length];
    if length != 0 {
        unsafe {
            ptr::copy_nonoverlapping(p, bytes.as_mut_ptr(), length);
        }
    }
    ArrayBuffer::new(ctx, &bytes)
}
#[op(permissions(ffi))]
fn ffi_export(pointer: String, length: usize, bytes: Bytes) -> Result<()> {
    if bytes.0.len() > length {
        return Err(Error::range_error("Native destination is too small"));
    }
    let p = range(&pointer, 0, length)?;
    if !bytes.0.is_empty() {
        unsafe {
            ptr::copy_nonoverlapping(bytes.0.as_ptr(), p, bytes.0.len());
        }
    }
    Ok(())
}
#[op(fast)]
fn ffi_pointer_bits() -> u32 {
    usize::BITS
}
#[op(fast)]
fn ffi_char_signed() -> bool {
    c_char::MIN != 0
}
#[op]
fn ffi_suffix() -> String {
    if cfg!(target_os = "macos") {
        "dylib"
    } else if cfg!(windows) {
        "dll"
    } else {
        "so"
    }
    .to_owned()
}

extension! {
    name = "node-ffi",
    dependencies = ["node", "encoding"],
    ops = [ffi_open,ffi_close,ffi_symbol,ffi_prepare,ffi_invoke,ffi_raw_pointer,ffi_read,ffi_write,
        ffi_string,ffi_copy,ffi_export,ffi_pointer_bits,ffi_char_signed,ffi_suffix],
    modules = {
        node { Strict "ffi" => ts("ffi/mod.ts"), }
    },
}
