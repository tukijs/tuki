//! Whole-file reads and writes for `readFile`, `writeFile` and `appendFile`.

use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::Path,
};

use tuki_core::{
    bytes::{Bytes, with_bytes},
    op, ops,
    values::{Ctx, IntoJs, Promise, Result, Uint8Array, Value},
    vfs::Vfs,
};

use crate::{
    embedded,
    path_ops::{FsError, FsResult, Outcome, Syscall},
};

/// Open options for numeric open flags, which JavaScript derives from Node's flag strings
/// with `fs.constants`.
#[cfg(unix)]
fn open_options(flags: i32, mode: u32) -> OpenOptions {
    use std::os::unix::fs::OpenOptionsExt;

    let mut options = OpenOptions::new();

    match flags & libc::O_ACCMODE {
        libc::O_WRONLY => options.write(true),
        libc::O_RDWR => options.read(true).write(true),
        _ => options.read(true),
    };

    // The access mode is set above. The remaining bits, such as O_CREAT and O_APPEND,
    // pass to open(2) unchanged.
    options.custom_flags(flags & !libc::O_ACCMODE);
    options.mode(mode);
    options
}

#[cfg(windows)]
const CREAT: i32 = 0x0100;
#[cfg(windows)]
const EXCL: i32 = 0x0400;

/// Open options for libuv's Windows open flags (`UV_FS_O_*`).
#[cfg(windows)]
fn open_options(flags: i32, _mode: u32) -> OpenOptions {
    const WRONLY: i32 = 0x0001;
    const RDWR: i32 = 0x0002;
    const APPEND: i32 = 0x0008;
    const TRUNC: i32 = 0x0200;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

    use std::os::windows::fs::OpenOptionsExt;

    let mut options = OpenOptions::new();

    // Like libuv, allow opening directories so that reading one fails with EISDIR.
    options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS);

    match flags & (WRONLY | RDWR) {
        WRONLY => options.write(true),
        RDWR => options.read(true).write(true),
        _ => options.read(true),
    };

    if flags & APPEND != 0 {
        options.append(true);
    }

    if flags & CREAT != 0 && flags & EXCL != 0 {
        options.create_new(true);
    } else if flags & CREAT != 0 {
        options.create(true);
    }

    if flags & TRUNC != 0 {
        options.truncate(true);
    }

    options
}

pub(crate) fn open(path: &Path, flags: i32, mode: u32) -> FsResult<File> {
    // Like libuv, report creating over a directory as EISDIR.
    #[cfg(windows)]
    if flags & CREAT != 0 && flags & EXCL == 0 && path.is_dir() {
        // ERROR_INVALID_FUNCTION is the Windows error that libuv names EISDIR.
        let error = std::io::Error::from_raw_os_error(1);

        return Err(FsError::new(error, "open", path));
    }

    open_options(flags, mode).open(path).syscall("open", path)
}

/// Writes `bytes` to a file opened with `flags`. Like Node, opening names the path and a
/// failed write does not.
fn write_file(
    access: &crate::access::Access,
    vfs: Option<&Vfs>,
    path: &str,
    bytes: &[u8],
    flags: i32,
    mode: u32,
) -> FsResult<()> {
    if embedded::embedded(vfs, Path::new(path)).is_some() {
        return Err(FsError::new(
            tuki_core::vfs::read_only(),
            "open",
            Path::new(path),
        ));
    }

    let mut file = access.open(Path::new(path), || open(Path::new(path), flags, mode))?;

    file.write_all(bytes)
        .map_err(|error| FsError::without_path(error, "write"))
}

/// Reads a whole file. Reading a directory fails in `read`, as in Node.
fn read_file(
    access: &crate::access::Access,
    vfs: Option<&Vfs>,
    path: &str,
    flags: i32,
) -> FsResult<Vec<u8>> {
    if let Some(vfs) = embedded::embedded(vfs, Path::new(path)) {
        return embedded::read_file(vfs, Path::new(path), flags);
    }

    let mut file = access.open(Path::new(path), || open(Path::new(path), flags, 0o666))?;
    let mut bytes = Vec::new();

    file.read_to_end(&mut bytes)
        .map_err(|error| FsError::without_path(error, "read"))?;

    Ok(bytes)
}

pub(crate) fn reads(flags: i32) -> bool {
    #[cfg(unix)]
    {
        flags & libc::O_ACCMODE != libc::O_WRONLY
    }
    #[cfg(windows)]
    {
        flags & 3 != 1
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = flags;
        true
    }
}

/// Check all capabilities granted by open flags. A nominal read may truncate a
/// file and a nominal write may open a descriptor for reading.
pub(crate) fn check_open_permissions(
    ctx: Ctx<'_>,
    path: &str,
    flags: i32,
    api: &str,
    access: &mut crate::access::Access,
) -> Result<()> {
    use tuki_core::permissions::PermissionKind;
    if reads(flags) {
        access.check(ctx, PermissionKind::Read, path, api)?;
    }
    if embedded::writes(flags) {
        access.check(ctx, PermissionKind::Write, path, api)?;
    }
    Ok(())
}

fn join_error(error: tokio::task::JoinError) -> String {
    error.to_string()
}

#[op]
pub fn read_file_sync<'js>(ctx: Ctx<'js>, path: String, flags: i32) -> Result<Value<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    access.check(
        ctx,
        tuki_core::permissions::PermissionKind::Read,
        &path,
        "read_file_sync",
    )?;
    check_open_permissions(ctx, &path, flags, "read_file_sync", &mut access)?;
    let vfs = tuki_core::vfs::current(ctx)?;

    match read_file(&access, vfs.as_deref(), &path, flags) {
        Ok(bytes) => Bytes(bytes).into_js(ctx),
        Err(error) => Err(error.throw(ctx)),
    }
}

#[op]
pub fn read_file_async<'js>(ctx: Ctx<'js>, path: String, flags: i32) -> Result<Promise<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    access.check(
        ctx,
        tuki_core::permissions::PermissionKind::Read,
        &path,
        "read_file_async",
    )?;
    check_open_permissions(ctx, &path, flags, "read_file_async", &mut access)?;
    let vfs = tuki_core::vfs::current(ctx)?;

    ops::spawn(ctx, async move {
        tokio::task::spawn_blocking(move || {
            Outcome(read_file(&access, vfs.as_deref(), &path, flags).map(Bytes))
        })
        .await
        .map_err(join_error)
    })
}

#[op]
pub fn write_file_sync<'js>(
    ctx: Ctx<'js>,
    path: String,
    bytes: Uint8Array<'js>,
    flags: i32,
    mode: u32,
) -> Result<()> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    access.check(
        ctx,
        tuki_core::permissions::PermissionKind::Write,
        &path,
        "write_file_sync",
    )?;
    check_open_permissions(ctx, &path, flags, "write_file_sync", &mut access)?;
    let vfs = tuki_core::vfs::current(ctx)?;
    // SAFETY: The private wrapper snapshots shared inputs. Only Rust filesystem
    // work runs while the rooted bytes are borrowed.
    let result = unsafe {
        with_bytes(&bytes, |bytes| {
            write_file(&access, vfs.as_deref(), &path, bytes, flags, mode)
        })
    }?;

    result.map_err(|error| error.throw(ctx))
}

#[op]
pub fn write_file_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    bytes: Bytes,
    flags: i32,
    mode: u32,
) -> Result<Promise<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    access.check(
        ctx,
        tuki_core::permissions::PermissionKind::Write,
        &path,
        "write_file_async",
    )?;
    check_open_permissions(ctx, &path, flags, "write_file_async", &mut access)?;
    let vfs = tuki_core::vfs::current(ctx)?;

    ops::spawn(ctx, async move {
        tokio::task::spawn_blocking(move || {
            Outcome(write_file(
                &access,
                vfs.as_deref(),
                &path,
                &bytes.0,
                flags,
                mode,
            ))
        })
        .await
        .map_err(join_error)
    })
}
