//! Runtime-owned file descriptors. All operations on one open file are serialized.
use crate::{
    ops::open,
    path_ops::{FsError, FsResult, Outcome, stats},
};
use std::{
    collections::HashMap,
    fs::{File, FileTimes},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tuki_core::{
    bytes::Bytes,
    op, ops, state,
    values::{Ctx, Error, IntoJs, Promise, Result, Value},
    vfs::Vfs,
};

use crate::{embedded, path_ops::Syscall};

/// A read-only file of a standalone executable's embedded filesystem.
struct EmbeddedFile {
    vfs: Arc<Vfs>,
    path: PathBuf,
    position: u64,
}

enum Handle {
    Host(File, bool, bool),
    Embedded(EmbeddedFile),
}

type Entry = Arc<Mutex<Handle>>;
struct Table {
    next: u32,
    entries: HashMap<u32, Entry>,
}
impl Default for Table {
    fn default() -> Self {
        Self {
            next: 3,
            entries: HashMap::new(),
        }
    }
}
#[derive(Default, Clone)]
struct Descriptors(Arc<Mutex<Table>>);

pub fn initialize(ctx: Ctx<'_>) -> Result<()> {
    state::with_state(ctx, |state| {
        state.insert(Descriptors::default())?;
        state.insert(crate::watch::Watchers::default())?;
        state.insert(tuki_node::descriptor::DescriptorProvider(
            duplicate_for_child,
        ))?;
        Ok(())
    })
}
fn table(ctx: Ctx<'_>) -> Result<Descriptors> {
    state::with_state(ctx, |state| Ok(state.get::<Descriptors>()?.clone()))
}
fn duplicate_for_child(ctx: Ctx<'_>, fd: u32) -> Result<File> {
    let entry = entry(&table(ctx)?, fd, "spawn").map_err(|e| e.throw(ctx))?;
    let handle = entry
        .lock()
        .map_err(|_| err(io::Error::other("file lock poisoned"), "spawn").throw(ctx))?;
    match &*handle {
        Handle::Host(file, _, _) => file.try_clone().map_err(|e| err(e, "spawn").throw(ctx)),
        // Child processes cannot read the embedded filesystem.
        Handle::Embedded(_) => Err(err(bad_fd(), "spawn").throw(ctx)),
    }
}

fn bad_fd() -> io::Error {
    #[cfg(unix)]
    {
        io::Error::from_raw_os_error(libc::EBADF)
    }
    #[cfg(not(unix))]
    {
        io::Error::from_raw_os_error(6)
    }
}
fn err(error: io::Error, operation: &'static str) -> FsError {
    FsError::without_path(error, operation)
}
fn insert(table: &Descriptors, handle: Handle) -> FsResult<u32> {
    let mut table = table
        .0
        .lock()
        .map_err(|_| err(io::Error::other("descriptor table poisoned"), "open"))?;
    let fd = table.next;
    if fd > i32::MAX as u32 {
        return Err(err(io::Error::other("descriptor table exhausted"), "open"));
    }
    table.next += 1;
    table.entries.insert(fd, Arc::new(Mutex::new(handle)));
    Ok(fd)
}
fn standard(fd: u32) -> io::Result<File> {
    #[cfg(unix)]
    {
        use std::os::fd::AsFd;
        let owned = match fd {
            0 => io::stdin().as_fd().try_clone_to_owned()?,
            1 => io::stdout().as_fd().try_clone_to_owned()?,
            2 => io::stderr().as_fd().try_clone_to_owned()?,
            _ => return Err(bad_fd()),
        };
        Ok(File::from(owned))
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsHandle;
        let owned = match fd {
            0 => io::stdin().as_handle().try_clone_to_owned()?,
            1 => io::stdout().as_handle().try_clone_to_owned()?,
            2 => io::stderr().as_handle().try_clone_to_owned()?,
            _ => return Err(bad_fd()),
        };
        Ok(File::from(owned))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = fd;
        Err(bad_fd())
    }
}
fn entry(table: &Descriptors, fd: u32, operation: &'static str) -> FsResult<Entry> {
    if fd <= 2 {
        return standard(fd)
            .map(|f| Arc::new(Mutex::new(Handle::Host(f, false, false))))
            .map_err(|e| err(e, operation));
    }
    table
        .0
        .lock()
        .map_err(|_| err(io::Error::other("descriptor table poisoned"), operation))?
        .entries
        .get(&fd)
        .cloned()
        .ok_or_else(|| err(bad_fd(), operation))
}
fn remove(table: &Descriptors, fd: u32) -> FsResult<Entry> {
    // The standard descriptors belong to the embedder, not the VM.
    table
        .0
        .lock()
        .map_err(|_| err(io::Error::other("descriptor table poisoned"), "close"))?
        .entries
        .remove(&fd)
        .ok_or_else(|| err(bad_fd(), "close"))
}
/// Open a host file, or an embedded file for reading.
fn open_handle(vfs: Option<Arc<Vfs>>, path: &Path, flags: i32, mode: u32) -> FsResult<Handle> {
    let Some(vfs) = vfs.filter(|vfs| vfs.contains(path)) else {
        return open(path, flags, mode)
            .map(|file| Handle::Host(file, crate::ops::reads(flags), embedded::writes(flags)));
    };
    let canonical = vfs.canonicalize(path).syscall("open", path)?;

    if embedded::writes(flags) {
        return Err(FsError::new(tuki_core::vfs::read_only(), "open", path));
    }

    Ok(Handle::Embedded(EmbeddedFile {
        vfs,
        path: canonical,
        position: 0,
    }))
}

#[op]
pub fn fd_open(ctx: Ctx<'_>, path: String, flags: i32, mode: u32) -> Result<u32> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    crate::ops::check_open_permissions(ctx, &path, flags, "fd_open", &mut access)?;
    let table = table(ctx)?;
    let vfs = tuki_core::vfs::current(ctx)?;
    access
        .open(Path::new(&path), || {
            open_handle(vfs, Path::new(&path), flags, mode)
        })
        .and_then(|handle| insert(&table, handle))
        .map_err(|e| e.throw(ctx))
}
#[op]
pub fn fd_open_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    flags: i32,
    mode: u32,
) -> Result<Promise<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    crate::ops::check_open_permissions(ctx, &path, flags, "fd_open_async", &mut access)?;
    let table = table(ctx)?;
    let vfs = tuki_core::vfs::current(ctx)?;
    ops::spawn(ctx, async move {
        tokio::task::spawn_blocking(move || {
            Outcome(
                access
                    .open(Path::new(&path), || {
                        open_handle(vfs, Path::new(&path), flags, mode)
                    })
                    .and_then(|handle| insert(&table, handle)),
            )
        })
        .await
        .map_err(|e| e.to_string())
    })
}
#[op]
pub fn fd_close(ctx: Ctx<'_>, fd: u32) -> Result<()> {
    remove(&table(ctx)?, fd).map(drop).map_err(|e| e.throw(ctx))
}
#[op]
pub fn fd_close_async<'js>(ctx: Ctx<'js>, fd: u32) -> Result<Promise<'js>> {
    let removed = remove(&table(ctx)?, fd);
    ops::spawn(ctx, async move {
        tokio::task::spawn_blocking(move || Outcome(removed.map(drop)))
            .await
            .map_err(|e| e.to_string())
    })
}
enum Output {
    Unit,
    Count(u32),
    Data(Bytes),
    Stat(Vec<f64>),
}
impl<'js> IntoJs<'js> for Output {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        match self {
            Self::Unit => ().into_js(ctx),
            Self::Count(n) => n.into_js(ctx),
            Self::Data(b) => b.into_js(ctx),
            Self::Stat(s) => s.into_js(ctx),
        }
    }
}
fn name(operation: &str) -> Option<&'static str> {
    Some(match operation {
        "read" | "readFile" => "read",
        "write" | "writeFile" => "write",
        "fstat" => "fstat",
        "fsync" => "fsync",
        "fdatasync" => "fdatasync",
        "ftruncate" => "ftruncate",
        "fchmod" => "fchmod",
        "fchown" => "fchown",
        "futimes" => "futimes",
        _ => return None,
    })
}
fn position(
    file: &mut File,
    pos: f64,
    operation: impl FnOnce(&mut File) -> io::Result<Output>,
) -> io::Result<Output> {
    if pos < 0.0 {
        return operation(file);
    }
    let previous = file.stream_position()?;
    file.seek(SeekFrom::Start(pos as u64))?;
    let result = operation(file);
    let restore = file.seek(SeekFrom::Start(previous));
    match result {
        Err(error) => Err(error),
        Ok(value) => {
            restore?;
            Ok(value)
        }
    }
}
fn timestamp(seconds: f64) -> io::Result<SystemTime> {
    let duration =
        Duration::try_from_secs_f64(seconds.abs()).map_err(|_| io::ErrorKind::InvalidInput)?;
    (if seconds < 0.0 {
        UNIX_EPOCH.checked_sub(duration)
    } else {
        UNIX_EPOCH.checked_add(duration)
    })
    .ok_or_else(|| io::ErrorKind::InvalidInput.into())
}
fn execute(
    entry: Entry,
    operation: &str,
    pos: f64,
    a: f64,
    b: f64,
    bytes: Bytes,
) -> io::Result<Output> {
    let mut handle = entry
        .lock()
        .map_err(|_| io::Error::other("file lock poisoned"))?;
    match &mut *handle {
        Handle::Host(file, _, _) => execute_host(file, operation, pos, a, b, bytes),
        Handle::Embedded(file) => execute_embedded(file, operation, pos, a),
    }
}

/// Reads of an embedded file. Its descriptor is read-only, so writes fail with EBADF.
fn execute_embedded(
    file: &mut EmbeddedFile,
    operation: &str,
    pos: f64,
    a: f64,
) -> io::Result<Output> {
    match operation {
        "read" | "readFile" => {
            let data = file.vfs.read(&file.path)?;
            let start = if pos >= 0.0 && operation == "read" {
                pos as u64
            } else {
                file.position
            };
            let start = usize::try_from(start).unwrap_or(usize::MAX).min(data.len());
            let end = if operation == "read" {
                start.saturating_add(a as usize).min(data.len())
            } else {
                data.len()
            };

            if pos < 0.0 || operation == "readFile" {
                file.position = end as u64;
            }

            Ok(Output::Data(Bytes(data[start..end].to_vec())))
        }
        "fstat" => Ok(Output::Stat(embedded::stats(
            &file.vfs.metadata(&file.path)?,
        ))),
        "fsync" | "fdatasync" => Ok(Output::Unit),
        _ => Err(bad_fd()),
    }
}

fn execute_host(
    file: &mut File,
    operation: &str,
    pos: f64,
    a: f64,
    b: f64,
    bytes: Bytes,
) -> io::Result<Output> {
    match operation {
        "read" => position(file, pos, |file| {
            let mut data = Vec::new();
            data.try_reserve_exact(a as usize)
                .map_err(|_| io::Error::other("read buffer too large"))?;
            data.resize(a as usize, 0);
            let n = file.read(&mut data)?;
            data.truncate(n);
            Ok(Output::Data(Bytes(data)))
        }),
        "write" => position(file, pos, |file| {
            Ok(Output::Count(file.write(&bytes.0)? as u32))
        }),
        "readFile" => {
            let mut data = Vec::new();
            file.read_to_end(&mut data)?;
            Ok(Output::Data(Bytes(data)))
        }
        "writeFile" => {
            file.write_all(&bytes.0)?;
            Ok(Output::Unit)
        }
        "fstat" => Ok(Output::Stat(stats(&file.metadata()?))),
        "fsync" => {
            file.sync_all()?;
            Ok(Output::Unit)
        }
        "fdatasync" => {
            file.sync_data()?;
            Ok(Output::Unit)
        }
        "ftruncate" => {
            file.set_len(a as u64)?;
            Ok(Output::Unit)
        }
        "fchmod" => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(std::fs::Permissions::from_mode(a as u32))?;
            }
            #[cfg(windows)]
            {
                let mut permissions = file.metadata()?.permissions();
                permissions.set_readonly(a as u32 & 0o222 == 0);
                file.set_permissions(permissions)?;
            }
            #[cfg(not(any(unix, windows)))]
            {
                return Err(io::ErrorKind::Unsupported.into());
            }
            Ok(Output::Unit)
        }
        "fchown" => {
            #[cfg(unix)]
            {
                use std::os::fd::AsRawFd;
                // SAFETY: borrowed descriptor remains valid under the file lock.
                if unsafe {
                    libc::fchown(
                        file.as_raw_fd(),
                        a as i64 as libc::uid_t,
                        b as i64 as libc::gid_t,
                    )
                } < 0
                {
                    return Err(io::Error::last_os_error());
                }
            }
            #[cfg(not(unix))]
            {
                let _ = b;
                return Err(io::ErrorKind::Unsupported.into());
            }
            Ok(Output::Unit)
        }
        "futimes" => {
            file.set_times(
                FileTimes::new()
                    .set_accessed(timestamp(a)?)
                    .set_modified(timestamp(b)?),
            )?;
            Ok(Output::Unit)
        }
        _ => Err(io::ErrorKind::InvalidInput.into()),
    }
}
fn check_descriptor(ctx: Ctx<'_>, entry: &Entry, operation: &str) -> Result<()> {
    use tuki_core::permissions::{PermissionKind, check_category, current};
    if !current(ctx)?.is_enabled() {
        return Ok(());
    }
    let kind = match operation {
        "fstat" => PermissionKind::Read,
        "fchmod" | "fchown" | "futimes" => PermissionKind::Write,
        // Read/write and truncate are bounded by the descriptor's open mode.
        _ => return Ok(()),
    };
    let authorized = {
        let handle = entry
            .lock()
            .map_err(|_| Error::message("file lock poisoned"))?;
        match &*handle {
            Handle::Host(_, read, write) => {
                if kind == PermissionKind::Read {
                    *read
                } else {
                    *write
                }
            }
            Handle::Embedded(_) => kind == PermissionKind::Read,
        }
    };
    if authorized {
        Ok(())
    } else {
        check_category(ctx, kind, operation)
    }
}

#[op]
pub fn fd_sync<'js>(
    ctx: Ctx<'js>,
    fd: u32,
    operation: String,
    pos: f64,
    a: f64,
    b: f64,
    bytes: Bytes,
) -> Result<Value<'js>> {
    let syscall =
        name(&operation).ok_or_else(|| Error::type_error("Invalid descriptor operation"))?;
    let entry = entry(&table(ctx)?, fd, syscall).map_err(|e| e.throw(ctx))?;
    check_descriptor(ctx, &entry, &operation)?;
    Outcome(execute(entry, &operation, pos, a, b, bytes).map_err(|e| err(e, syscall))).into_js(ctx)
}
#[op]
pub fn fd_async<'js>(
    ctx: Ctx<'js>,
    fd: u32,
    operation: String,
    pos: f64,
    a: f64,
    b: f64,
    bytes: Bytes,
) -> Result<Promise<'js>> {
    let syscall =
        name(&operation).ok_or_else(|| Error::type_error("Invalid descriptor operation"))?;
    let entry = entry(&table(ctx)?, fd, syscall);
    if let Ok(entry) = &entry {
        check_descriptor(ctx, entry, &operation)?;
    }
    ops::spawn(ctx, async move {
        // Unlike ordinary files, an input terminal/pipe may block indefinitely.
        // The process.stdin stream provides the cancellable asynchronous path.
        if fd == 0 && syscall == "read" {
            return Ok(Outcome(Err(err(
                io::Error::new(
                    io::ErrorKind::Unsupported,
                    "Use process.stdin for asynchronous standard input",
                ),
                syscall,
            ))));
        }
        tokio::task::spawn_blocking(move || {
            Outcome(entry.and_then(|entry| {
                execute(entry, &operation, pos, a, b, bytes).map_err(|e| err(e, syscall))
            }))
        })
        .await
        .map_err(|e| e.to_string())
    })
}
