//! Path-based filesystem operations.
//!
//! Each operation returns a typed value. Failures throw (or reject with) the libuv error
//! context from `tuki_node::uv`, which the JavaScript layer turns into Node's errors. The
//! system call names follow the ones Node reports for the same operation.

use std::{
    collections::hash_map::RandomState,
    fs::{self, Metadata, OpenOptions},
    hash::{BuildHasher, Hasher},
    io,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use tuki_core::{
    op, ops,
    values::{Ctx, Error, IntoJs, Promise, Result, Value},
    vfs::Vfs,
};

use crate::embedded;

/// A failed system call and the paths Node reports with it.
pub(crate) struct FsError {
    error: io::Error,
    syscall: &'static str,
    path: Option<String>,
    dest: Option<String>,
    denied: bool,
}

impl FsError {
    pub(crate) fn new(error: io::Error, syscall: &'static str, path: &Path) -> Self {
        Self {
            error,
            syscall,
            path: Some(path.to_string_lossy().into_owned()),
            dest: None,
            denied: false,
        }
    }

    pub(crate) fn with_dest(mut self, dest: &Path) -> Self {
        self.dest = Some(dest.to_string_lossy().into_owned());
        self
    }

    /// An error without a path, as Node reports failed reads of open files.
    pub(crate) fn without_path(error: io::Error, syscall: &'static str) -> Self {
        Self {
            error,
            syscall,
            path: None,
            dest: None,
            denied: false,
        }
    }

    pub(crate) fn denied(message: String, path: &Path) -> Self {
        let mut error = Self::new(
            io::Error::new(io::ErrorKind::PermissionDenied, message),
            "fs",
            path,
        );
        error.denied = true;
        error
    }

    pub(crate) fn throw(self, ctx: Ctx<'_>) -> Error {
        if self.denied {
            return Error::message(self.error.to_string()).with_code("ERR_ACCESS_DENIED");
        }
        tuki_node::uv::throw_context(
            ctx,
            &self.error,
            self.syscall,
            self.path.as_deref(),
            self.dest.as_deref(),
        )
    }
}

pub(crate) type FsResult<T> = std::result::Result<T, FsError>;

/// Attach a system call and path to an I/O result.
pub(crate) trait Syscall<T> {
    fn syscall(self, syscall: &'static str, path: &Path) -> FsResult<T>;
}

impl<T> Syscall<T> for io::Result<T> {
    fn syscall(self, syscall: &'static str, path: &Path) -> FsResult<T> {
        self.map_err(|error| FsError::new(error, syscall, path))
    }
}

/// The result of an asynchronous operation. Converting a failure rejects the promise
/// with the error context.
pub(crate) struct Outcome<T>(pub(crate) FsResult<T>);

impl<'js, T: IntoJs<'js>> IntoJs<'js> for Outcome<T> {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        match self.0 {
            Ok(value) => value.into_js(ctx),
            Err(error) => Err(error.throw(ctx)),
        }
    }
}

pub(crate) enum Output {
    Undefined,
    Text(String),
    /// See [`stats`] for the layout.
    Stats(Vec<f64>),
    /// Alternating entry names and `UV_DIRENT_*` types.
    Entries(Vec<Entry>),
}

pub(crate) enum Entry {
    Name(String),
    Type(u32),
}

impl<'js> IntoJs<'js> for Entry {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        match self {
            Self::Name(name) => name.into_js(ctx),
            Self::Type(kind) => kind.into_js(ctx),
        }
    }
}

impl<'js> IntoJs<'js> for Output {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        match self {
            Self::Undefined => Ok(ctx.undefined()),
            Self::Text(text) => text.into_js(ctx),
            Self::Stats(values) => values.into_js(ctx),
            Self::Entries(entries) => entries.into_js(ctx),
        }
    }
}

// Operation numbers shared with `path_api.ts`.
pub(crate) const STAT: u32 = 0;
pub(crate) const LSTAT: u32 = 1;
pub(crate) const READDIR: u32 = 2;
pub(crate) const MKDIR: u32 = 3;
pub(crate) const REALPATH: u32 = 4;
pub(crate) const READLINK: u32 = 5;
pub(crate) const MKDTEMP: u32 = 6;
pub(crate) const ACCESS: u32 = 7;
pub(crate) const RENAME: u32 = 8;
pub(crate) const COPYFILE: u32 = 9;
pub(crate) const UNLINK: u32 = 10;
pub(crate) const RMDIR: u32 = 11;
pub(crate) const RM: u32 = 12;
pub(crate) const TRUNCATE: u32 = 13;
pub(crate) const CHMOD: u32 = 14;
pub(crate) const LINK: u32 = 15;
pub(crate) const SYMLINK: u32 = 16;
pub(crate) const CHOWN: u32 = 17;

// libuv's `uv_dirent_type_t` values, which Node's Dirent uses.
pub(crate) const DIRENT_UNKNOWN: u32 = 0;
pub(crate) const DIRENT_FILE: u32 = 1;
pub(crate) const DIRENT_DIR: u32 = 2;
pub(crate) const DIRENT_LINK: u32 = 3;
#[cfg(unix)]
const DIRENT_FIFO: u32 = 4;
#[cfg(unix)]
const DIRENT_SOCKET: u32 = 5;
#[cfg(unix)]
const DIRENT_CHAR: u32 = 6;
#[cfg(unix)]
const DIRENT_BLOCK: u32 = 7;

pub(crate) fn dirent_type(file_type: fs::FileType) -> u32 {
    if file_type.is_file() {
        return DIRENT_FILE;
    }

    if file_type.is_dir() {
        return DIRENT_DIR;
    }

    if file_type.is_symlink() {
        return DIRENT_LINK;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;

        if file_type.is_fifo() {
            return DIRENT_FIFO;
        }

        if file_type.is_socket() {
            return DIRENT_SOCKET;
        }

        if file_type.is_char_device() {
            return DIRENT_CHAR;
        }

        if file_type.is_block_device() {
            return DIRENT_BLOCK;
        }
    }

    DIRENT_UNKNOWN
}

#[cfg(windows)]
fn time_spec(time: io::Result<SystemTime>) -> (f64, f64) {
    let Ok(time) = time else {
        return (0.0, 0.0);
    };

    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => (
            duration.as_secs() as f64,
            f64::from(duration.subsec_nanos()),
        ),
        Err(error) => {
            // Before the epoch: keep the nanoseconds positive like a `timespec`.
            let duration = error.duration();
            let nanoseconds = duration.subsec_nanos();
            let seconds = duration.as_secs() as f64;

            if nanoseconds == 0 {
                (-seconds, 0.0)
            } else {
                (-seconds - 1.0, f64::from(1_000_000_000 - nanoseconds))
            }
        }
    }
}

/// The values of Node's `Stats` constructor, with each time as seconds and nanoseconds:
/// `dev, mode, nlink, uid, gid, rdev, blksize, ino, size, blocks`, then access,
/// modification, change and birth times.
pub(crate) fn stats(metadata: &Metadata) -> Vec<f64> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        let (birth_seconds, birth_nanoseconds) = birth_time(metadata);

        vec![
            metadata.dev() as f64,
            f64::from(metadata.mode()),
            metadata.nlink() as f64,
            f64::from(metadata.uid()),
            f64::from(metadata.gid()),
            metadata.rdev() as f64,
            metadata.blksize() as f64,
            metadata.ino() as f64,
            metadata.size() as f64,
            metadata.blocks() as f64,
            metadata.atime() as f64,
            metadata.atime_nsec() as f64,
            metadata.mtime() as f64,
            metadata.mtime_nsec() as f64,
            metadata.ctime() as f64,
            metadata.ctime_nsec() as f64,
            birth_seconds,
            birth_nanoseconds,
        ]
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;

        let file_type = metadata.file_type();
        let permissions = if metadata.permissions().readonly() {
            0o444
        } else {
            0o666
        };
        let mode = if file_type.is_symlink() {
            0o120000 | permissions
        } else if file_type.is_dir() {
            0o040000 | permissions | 0o111
        } else {
            0o100000 | permissions
        };
        let (access_seconds, access_nanoseconds) = time_spec(metadata.accessed());
        let (modify_seconds, modify_nanoseconds) = time_spec(metadata.modified());
        let (birth_seconds, birth_nanoseconds) = time_spec(metadata.created());

        vec![
            0.0,
            f64::from(mode),
            1.0,
            0.0,
            0.0,
            0.0,
            4096.0,
            0.0,
            metadata.file_size() as f64,
            0.0,
            access_seconds,
            access_nanoseconds,
            modify_seconds,
            modify_nanoseconds,
            modify_seconds,
            modify_nanoseconds,
            birth_seconds,
            birth_nanoseconds,
        ]
    }
}

/// Like libuv, report the change time when the file system has no birth time.
#[cfg(unix)]
fn birth_time(metadata: &Metadata) -> (f64, f64) {
    use std::os::unix::fs::MetadataExt;

    match metadata
        .created()
        .map(|time| time.duration_since(UNIX_EPOCH))
    {
        Ok(Ok(duration)) => (
            duration.as_secs() as f64,
            f64::from(duration.subsec_nanos()),
        ),
        _ => (metadata.ctime() as f64, metadata.ctime_nsec() as f64),
    }
}

fn read_dir(path: &Path) -> FsResult<Output> {
    let mut found = Vec::new();

    let entries = fs::read_dir(path);
    // libuv's Windows scandir reports UV_ENOTDIR for a non-directory, while
    // FindFirstFileW fails with codes libuv otherwise translates to ENOENT.
    #[cfg(windows)]
    let entries = entries.map_err(|error| {
        if fs::metadata(path).is_ok_and(|metadata| !metadata.is_dir()) {
            io::Error::from(io::ErrorKind::NotADirectory)
        } else {
            error
        }
    });

    for entry in entries.syscall("scandir", path)? {
        let entry = entry.syscall("scandir", path)?;
        let kind = entry.file_type().map_or(DIRENT_UNKNOWN, dirent_type);

        found.push((entry.file_name(), kind));
    }

    // libuv sorts entries by their bytes with scandir(3) on Unix. Windows keeps the order
    // the file system returns.
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;

        found.sort_unstable_by(|(left, _), (right, _)| left.as_bytes().cmp(right.as_bytes()));
    }

    let mut entries = Vec::with_capacity(found.len() * 2);

    for (name, kind) in found {
        entries.push(Entry::Name(name.to_string_lossy().into_owned()));
        entries.push(Entry::Type(kind));
    }

    Ok(Output::Entries(entries))
}

fn create_directory(path: &Path, mode: u32) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();

    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;

        builder.mode(mode);
    }

    #[cfg(not(unix))]
    let _ = mode;

    builder.create(path)
}

/// Creates `path` and its missing parents. Returns the first directory created, which
/// Node's recursive `mkdir` reports. Errors name the requested path, as in Node.
fn mkdir_recursive(access: &crate::access::Access, path: &Path, mode: u32) -> FsResult<Output> {
    let mut missing = Vec::new();
    let mut current = path;

    loop {
        match fs::metadata(current) {
            Ok(metadata) if metadata.is_dir() => break,
            Ok(_) => {
                let kind = if current == path {
                    io::ErrorKind::AlreadyExists
                } else {
                    io::ErrorKind::NotADirectory
                };

                return Err(FsError::new(kind.into(), "mkdir", path));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                missing.push(current);

                match current.parent() {
                    Some(parent) if !parent.as_os_str().is_empty() => current = parent,
                    _ => break,
                }
            }
            Err(error) => return Err(FsError::new(error, "mkdir", path)),
        }
    }

    let first = missing
        .last()
        .map(|first| first.to_string_lossy().into_owned());

    for directory in missing.into_iter().rev() {
        access.check_current(tuki_core::permissions::PermissionKind::Write, directory)?;
        match create_directory(directory, mode) {
            Ok(()) => {}
            // Another process may create a directory at the same time.
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && directory.is_dir() => {}
            Err(error) => return Err(FsError::new(error, "mkdir", path)),
        }
    }

    Ok(first.map_or(Output::Undefined, Output::Text))
}

fn real_path_text(path: PathBuf) -> String {
    let text = path.to_string_lossy();

    #[cfg(windows)]
    {
        if let Some(path) = text.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{path}");
        }

        if let Some(path) = text.strip_prefix(r"\\?\") {
            return path.to_owned();
        }
    }

    text.into_owned()
}

/// `fs.realpathSync()` and `fs.realpath()` resolve paths in JavaScript in Node. A missing
/// component fails in `lstat`, with the resolved path of that component.
fn realpath_component_error(path: &Path, error: io::Error) -> FsError {
    let Ok(absolute) = std::path::absolute(path) else {
        return FsError::new(error, "lstat", path);
    };
    let mut resolved = PathBuf::new();

    for component in absolute.components() {
        resolved.push(component);

        match fs::symlink_metadata(&resolved) {
            Err(error) => return FsError::new(error, "lstat", &resolved),
            // Like Node, keep the caller's spelling of ordinary components and only
            // follow links. Canonicalizing every component would expand Windows short
            // names and add the `\\?\` prefix to the reported path.
            Ok(metadata) if metadata.file_type().is_symlink() => {
                if let Ok(canonical) = fs::canonicalize(&resolved) {
                    resolved = PathBuf::from(real_path_text(canonical));
                }
            }
            Ok(_) => {}
        }
    }

    FsError::new(error, "lstat", &absolute)
}

/// The native forms expand Windows short names, like `uv_fs_realpath()`.
fn realpath(path: &Path, native: bool) -> FsResult<Output> {
    let resolved = if native {
        fs::canonicalize(path)
    } else {
        tuki_core::paths::real_path(path)
    };

    match resolved {
        Ok(resolved) => Ok(Output::Text(real_path_text(resolved))),
        Err(error) if native => Err(FsError::new(error, "realpath", path)),
        Err(error) => Err(realpath_component_error(path, error)),
    }
}

/// Six random characters, like the `XXXXXX` that `mkdtemp(3)` replaces. Exclusive
/// creation guarantees uniqueness; the randomness only avoids predictable names.
fn random_suffix(attempt: u32) -> String {
    const CHARACTERS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

    let mut hasher = RandomState::new().build_hasher();

    hasher.write_u32(attempt);
    hasher.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos()),
    );

    let mut value = hasher.finish();
    let mut suffix = String::with_capacity(6);

    for _ in 0..6 {
        let index = (value % CHARACTERS.len() as u64) as usize;

        suffix.push(char::from(CHARACTERS[index]));
        value /= CHARACTERS.len() as u64;
    }

    suffix
}

fn mkdtemp(prefix: &str) -> FsResult<Output> {
    let template = || format!("{prefix}XXXXXX");

    for attempt in 0..100 {
        let candidate = format!("{prefix}{}", random_suffix(attempt));

        match create_directory(Path::new(&candidate), 0o700) {
            Ok(()) => return Ok(Output::Text(candidate)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(FsError::new(error, "mkdtemp", Path::new(&template()))),
        }
    }

    Err(FsError::new(
        io::ErrorKind::AlreadyExists.into(),
        "mkdtemp",
        Path::new(&template()),
    ))
}

fn access(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};

        let path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;

        // SAFETY: CString provides a valid NUL-terminated path for this call.
        if unsafe { libc::access(path.as_ptr(), mode as libc::c_int) } != 0 {
            return Err(io::Error::last_os_error());
        }

        Ok(())
    }

    #[cfg(windows)]
    {
        let metadata = fs::metadata(path)?;

        if mode & 2 != 0 && metadata.permissions().readonly() {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }

        Ok(())
    }
}

fn chmod(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        fs::set_permissions(path, fs::Permissions::from_mode(mode))
    }

    #[cfg(windows)]
    {
        let mut permissions = fs::metadata(path)?.permissions();

        permissions.set_readonly(mode & 0o200 == 0);
        fs::set_permissions(path, permissions)
    }
}

/// `lchmod` exists only on macOS, which is the only platform where Node exposes it.
fn lchmod(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let path = c_path(path)?;
        // SAFETY: the path is a valid NUL-terminated string for the duration of the call.
        let result = unsafe {
            libc::fchmodat(
                libc::AT_FDCWD,
                path.as_ptr(),
                mode as libc::mode_t,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if result < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, mode);
        Err(io::ErrorKind::Unsupported.into())
    }
}

/// Change ownership. An id of -1 (passed as `u32::MAX`) leaves that id unchanged.
fn chown(path: &Path, uid: u32, gid: f64, follow: bool) -> io::Result<()> {
    #[cfg(unix)]
    {
        let path = c_path(path)?;
        let gid = gid as i64 as libc::gid_t;
        // SAFETY: the path is a valid NUL-terminated string for the duration of the call.
        let result = unsafe {
            if follow {
                libc::chown(path.as_ptr(), uid as libc::uid_t, gid)
            } else {
                libc::lchown(path.as_ptr(), uid as libc::uid_t, gid)
            }
        };
        if result < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    // libuv treats ownership changes on Windows as successful no-ops.
    #[cfg(windows)]
    {
        let _ = (uid, gid);
        if follow {
            fs::metadata(path)?;
        } else {
            fs::symlink_metadata(path)?;
        }
        Ok(())
    }
}

#[cfg(unix)]
fn c_path(path: &Path) -> io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;

    std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
}

/// Set access and modification times in seconds since the epoch.
fn set_times(path: &Path, atime: f64, mtime: f64, follow: bool) -> io::Result<()> {
    #[cfg(unix)]
    {
        // libuv splits fractional seconds the same way.
        fn timespec(seconds: f64) -> libc::timespec {
            let whole = seconds.floor();
            libc::timespec {
                tv_sec: whole as libc::time_t,
                tv_nsec: ((seconds - whole) * 1e9) as _,
            }
        }

        let path = c_path(path)?;
        let times = [timespec(atime), timespec(mtime)];
        let flags = if follow { 0 } else { libc::AT_SYMLINK_NOFOLLOW };
        // SAFETY: the path is NUL-terminated and `times` holds the two required entries.
        let result =
            unsafe { libc::utimensat(libc::AT_FDCWD, path.as_ptr(), times.as_ptr(), flags) };
        if result < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;

        const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

        // Backup semantics allow opening directories. The reparse flag opens the link itself.
        let mut flags = FILE_FLAG_BACKUP_SEMANTICS;
        if !follow {
            flags |= FILE_FLAG_OPEN_REPARSE_POINT;
        }
        let file = OpenOptions::new()
            .access_mode(FILE_WRITE_ATTRIBUTES)
            .custom_flags(flags)
            .open(path)?;
        file.set_times(
            fs::FileTimes::new()
                .set_accessed(system_time(atime)?)
                .set_modified(system_time(mtime)?),
        )
    }
}

#[cfg(windows)]
fn system_time(seconds: f64) -> io::Result<SystemTime> {
    let duration = std::time::Duration::try_from_secs_f64(seconds.abs())
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    if seconds < 0.0 {
        UNIX_EPOCH.checked_sub(duration)
    } else {
        UNIX_EPOCH.checked_add(duration)
    }
    .ok_or_else(|| io::ErrorKind::InvalidInput.into())
}

#[cfg(unix)]
fn same_file(source: &Metadata, target: &Metadata, _path: &Path, _dest: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;

    source.dev() == target.dev() && source.ino() == target.ino()
}

#[cfg(windows)]
fn same_file(_source: &Metadata, _target: &Metadata, path: &Path, dest: &Path) -> bool {
    matches!(
        (fs::canonicalize(path), fs::canonicalize(dest)),
        (Ok(source), Ok(target)) if source == target
    )
}

const COPYFILE_EXCL: u32 = 1;
const COPYFILE_FICLONE_FORCE: u32 = 4;

fn copy_file(path: &Path, dest: &Path, flags: u32) -> io::Result<()> {
    let source = fs::metadata(path)?;

    // The standard library clones files on macOS when the file system supports it. Other
    // platforms always copy, so a required clone fails like libuv without reflink
    // support: ENOTSUP on Unix and ENOSYS on Windows.
    if flags & COPYFILE_FICLONE_FORCE != 0 && !cfg!(target_os = "macos") {
        #[cfg(unix)]
        return Err(io::Error::from_raw_os_error(libc::EOPNOTSUPP));

        #[cfg(windows)]
        return Err(io::Error::from(io::ErrorKind::Unsupported));
    }

    if flags & COPYFILE_EXCL != 0 {
        let mut reader = fs::File::open(path)?;
        let mut writer = OpenOptions::new().write(true).create_new(true).open(dest)?;
        let result = io::copy(&mut reader, &mut writer)
            .and_then(|_| writer.set_permissions(source.permissions()));

        drop(writer);

        if result.is_err() {
            let _ = fs::remove_file(dest);
        }

        return result;
    }

    // Copying a file onto itself would truncate it before reading.
    if let Ok(target) = fs::metadata(dest)
        && same_file(&source, &target, path, dest)
    {
        return Ok(());
    }

    fs::copy(path, dest).map(|_| ())
}

fn unlink(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;

        if fs::symlink_metadata(path)?.file_type().is_symlink_dir() {
            return fs::remove_dir(path);
        }
    }

    fs::remove_file(path)
}

/// Follows Node's `rm`: `lstat` first, then a directory needs `recursive`. A directory
/// without it fails with EISDIR from `rm`, which JavaScript reports as `ERR_FS_EISDIR`.
fn rm(path: &Path, recursive: bool, force: bool) -> FsResult<Output> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if force && error.kind() == io::ErrorKind::NotFound => {
            return Ok(Output::Undefined);
        }
        Err(error) => return Err(FsError::new(error, "lstat", path)),
    };

    let result = if metadata.is_dir() {
        if !recursive {
            return Err(FsError::new(io::ErrorKind::IsADirectory.into(), "rm", path));
        }

        fs::remove_dir_all(path)
    } else {
        unlink(path)
    };

    match result {
        Err(error) if force && error.kind() == io::ErrorKind::NotFound => Ok(Output::Undefined),
        result => result.syscall("rm", path).map(|()| Output::Undefined),
    }
}

/// Node 24 still accepts `rmdir(path, { recursive: true })`, which removes a directory
/// tree like `rm` and fails for other files like `rmdir`.
fn rmdir_recursive(path: &Path) -> FsResult<Output> {
    let metadata = fs::symlink_metadata(path).syscall("lstat", path)?;

    if metadata.is_dir() {
        fs::remove_dir_all(path).syscall("rm", path)?;
    } else {
        fs::remove_dir(path).syscall("rmdir", path)?;
    }

    Ok(Output::Undefined)
}

/// Like Node, open the file first and only then apply the length. A negative length
/// only checks that the file opens, for callers that reject the length afterwards.
fn truncate(path: &Path, length: f64) -> FsResult<Output> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .syscall("open", path)?;

    if length >= 0.0 {
        file.set_len(length as u64)
            .map_err(|error| FsError::without_path(error, "ftruncate"))?;
    }

    Ok(Output::Undefined)
}

#[cfg(unix)]
fn symlink(target: &Path, path: &Path, _kind: u32) -> io::Result<()> {
    std::os::unix::fs::symlink(target, path)
}

#[cfg(windows)]
fn symlink(target: &Path, path: &Path, kind: u32) -> io::Result<()> {
    const DIRECTORY: u32 = 1;
    const JUNCTION: u32 = 3;

    let directory = match kind {
        DIRECTORY | JUNCTION => true,
        0 => path
            .parent()
            .map_or_else(|| target.to_owned(), |parent| parent.join(target))
            .is_dir(),
        _ => false,
    };

    if directory {
        std::os::windows::fs::symlink_dir(target, path)
    } else {
        std::os::windows::fs::symlink_file(target, path)
    }
}

#[allow(clippy::too_many_arguments)] // Native path operations share one dispatch function.
fn execute(
    authorization: &crate::access::Access,
    vfs: Option<&Vfs>,
    operation: u32,
    path_text: &str,
    dest: &str,
    flags: u32,
    mode: u32,
    length: f64,
) -> FsResult<Output> {
    let path = Path::new(path_text);
    let dest = Path::new(dest);

    if let Some(result) = embedded::path_operation(vfs, operation, path, dest, flags, mode) {
        return result;
    }

    let done = |result: io::Result<()>, syscall: &'static str| {
        result.syscall(syscall, path).map(|()| Output::Undefined)
    };
    let done_with_dest = |result: io::Result<()>, syscall: &'static str| {
        result
            .map_err(|error| FsError::new(error, syscall, path).with_dest(dest))
            .map(|()| Output::Undefined)
    };

    match operation {
        STAT => fs::metadata(path)
            .syscall("stat", path)
            .map(|metadata| Output::Stats(stats(&metadata))),
        LSTAT => fs::symlink_metadata(path)
            .syscall("lstat", path)
            .map(|metadata| Output::Stats(stats(&metadata))),
        READDIR => read_dir(path),
        MKDIR if flags & 1 != 0 => mkdir_recursive(authorization, path, mode),
        MKDIR => done(create_directory(path, mode), "mkdir"),
        REALPATH => realpath(path, flags & 1 != 0),
        READLINK => fs::read_link(path)
            .syscall("readlink", path)
            .map(|target| Output::Text(target.to_string_lossy().into_owned())),
        MKDTEMP => mkdtemp(path_text),
        ACCESS => done(access(path, mode), "access"),
        RENAME => done_with_dest(fs::rename(path, dest), "rename"),
        COPYFILE => done_with_dest(copy_file(path, dest, flags), "copyfile"),
        UNLINK => done(unlink(path), "unlink"),
        RMDIR if flags & 1 != 0 => rmdir_recursive(path),
        RMDIR => done(fs::remove_dir(path), "rmdir"),
        RM => rm(path, flags & 1 != 0, flags & 2 != 0),
        TRUNCATE => truncate(path, length),
        CHMOD if flags & 1 != 0 => done(lchmod(path, mode), "lchmod"),
        CHMOD => done(chmod(path, mode), "chmod"),
        CHOWN if flags & 1 != 0 => done(chown(path, mode, length, false), "lchown"),
        CHOWN => done(chown(path, mode, length, true), "chown"),
        LINK => done_with_dest(fs::hard_link(path, dest), "link"),
        SYMLINK => done_with_dest(symlink(path, dest, flags), "symlink"),
        _ => Err(FsError::new(io::ErrorKind::InvalidInput.into(), "fs", path)),
    }
}

fn check_path_permissions(
    ctx: Ctx<'_>,
    operation: u32,
    path: &str,
    dest: &str,
    mode: u32,
    flags: u32,
    access: &mut crate::access::Access,
) -> Result<()> {
    use tuki_core::permissions::PermissionKind::*;
    let mut check = |kind, path| access.check(ctx, kind, path, "fs");
    match operation {
        STAT | LSTAT | READDIR | REALPATH | READLINK => check(Read, path),
        ACCESS => {
            check(Read, path)?;
            if mode & 2 != 0 {
                check(Write, path)?;
            }
            Ok(())
        }
        COPYFILE => {
            check(Read, path)?;
            check(Write, dest)
        }
        LINK => {
            check(Read, path)?;
            check(Write, path)?;
            check(Write, dest)
        }
        RENAME => {
            check(Read, path)?;
            check(Write, path)?;
            check(Write, dest)
        }
        SYMLINK => check(Write, dest),
        MKDTEMP => {
            // The generated directory is a sibling of the prefix.
            let parent = Path::new(path)
                .parent()
                .and_then(Path::to_str)
                .filter(|path| !path.is_empty())
                .unwrap_or(".");
            check(Write, parent)
        }
        MKDIR if flags & 1 != 0 => {
            check(Write, path)?;
            let mut parent = Path::new(path).parent();
            while let Some(directory) = parent.filter(|p| !p.as_os_str().is_empty()) {
                if directory.exists() {
                    break;
                }
                let text = directory
                    .to_str()
                    .ok_or_else(|| Error::type_error("Invalid directory"))?;
                check(Write, text)?;
                parent = directory.parent();
            }
            Ok(())
        }
        MKDIR | UNLINK | RMDIR | RM | TRUNCATE | CHMOD | CHOWN => check(Write, path),
        _ => Ok(()),
    }
}

#[op]
pub fn path_sync<'js>(
    ctx: Ctx<'js>,
    operation: u32,
    path: String,
    dest: String,
    flags: u32,
    mode: u32,
    length: f64,
) -> Result<Value<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = if operation == SYMLINK {
        path
    } else {
        access.path(path)?
    };
    let dest = access.path(dest)?;
    check_path_permissions(ctx, operation, &path, &dest, mode, flags, &mut access)?;
    let vfs = tuki_core::vfs::current(ctx)?;

    match access.run(|| {
        execute(
            &access,
            vfs.as_deref(),
            operation,
            &path,
            &dest,
            flags,
            mode,
            length,
        )
    }) {
        Ok(output) => output.into_js(ctx),
        Err(error) => Err(error.throw(ctx)),
    }
}

#[op]
pub fn path_async<'js>(
    ctx: Ctx<'js>,
    operation: u32,
    path: String,
    dest: String,
    flags: u32,
    mode: u32,
    length: f64,
) -> Result<Promise<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = if operation == SYMLINK {
        path
    } else {
        access.path(path)?
    };
    let dest = access.path(dest)?;
    check_path_permissions(ctx, operation, &path, &dest, mode, flags, &mut access)?;
    let vfs = tuki_core::vfs::current(ctx)?;

    ops::spawn(ctx, async move {
        tokio::task::spawn_blocking(move || {
            Outcome(access.run(|| {
                execute(
                    &access,
                    vfs.as_deref(),
                    operation,
                    &path,
                    &dest,
                    flags,
                    mode,
                    length,
                )
            }))
        })
        .await
        .map_err(|error| error.to_string())
    })
}

fn times_result(
    vfs: Option<&Vfs>,
    path: &str,
    atime: f64,
    mtime: f64,
    follow: bool,
) -> FsResult<Output> {
    let syscall = if follow { "utime" } else { "lutime" };

    if let Some(vfs) = embedded::embedded(vfs, Path::new(path)) {
        vfs.symlink_metadata(Path::new(path))
            .syscall(syscall, Path::new(path))?;

        return Err(FsError::new(
            tuki_core::vfs::read_only(),
            syscall,
            Path::new(path),
        ));
    }
    set_times(Path::new(path), atime, mtime, follow)
        .syscall(syscall, Path::new(path))
        .map(|()| Output::Undefined)
}

#[op]
pub fn path_times_sync<'js>(
    ctx: Ctx<'js>,
    path: String,
    atime: f64,
    mtime: f64,
    follow: bool,
) -> Result<Value<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    access.check(
        ctx,
        tuki_core::permissions::PermissionKind::Write,
        &path,
        "utime",
    )?;
    let vfs = tuki_core::vfs::current(ctx)?;

    Outcome(access.run(|| times_result(vfs.as_deref(), &path, atime, mtime, follow))).into_js(ctx)
}

#[op]
pub fn path_times_async<'js>(
    ctx: Ctx<'js>,
    path: String,
    atime: f64,
    mtime: f64,
    follow: bool,
) -> Result<Promise<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    access.check(
        ctx,
        tuki_core::permissions::PermissionKind::Write,
        &path,
        "utime",
    )?;
    let vfs = tuki_core::vfs::current(ctx)?;

    ops::spawn(ctx, async move {
        tokio::task::spawn_blocking(move || {
            Outcome(access.run(|| times_result(vfs.as_deref(), &path, atime, mtime, follow)))
        })
        .await
        .map_err(|error| error.to_string())
    })
}

/// Node's `internalModuleStat`, which recursive `readdir` uses to descend into symbolic
/// links to directories: 1 for a directory, 0 for another file and -1 on failure.
#[op(permissions(read(path)))]
pub fn internal_module_stat(ctx: Ctx<'_>, path: String) -> Result<i32> {
    let vfs = tuki_core::vfs::current(ctx)?;
    let metadata = match embedded::embedded(vfs.as_deref(), Path::new(&path)) {
        Some(vfs) => vfs
            .metadata(Path::new(&path))
            .map(|metadata| metadata.is_dir()),
        None => fs::metadata(path).map(|metadata| metadata.is_dir()),
    };

    Ok(match metadata {
        Ok(true) => 1,
        Ok(false) => 0,
        Err(_) => -1,
    })
}
