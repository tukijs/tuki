//! Directory streams for `fs.opendir()` and `fs.Dir`, which read entries in batches
//! instead of listing the whole directory like `readdir()`.

use std::{
    fs::{self, ReadDir},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use tuki_core::{
    op, ops,
    values::{Ctx, IntoJs, NativeObject, Promise, Result, Value},
    vfs::{DirEntry, Vfs},
};

use crate::{
    embedded,
    path_ops::{DIRENT_UNKNOWN, Entry, FsError, FsResult, Outcome, Syscall, dirent_type},
};

/// The entries of a host directory, or a listing of an embedded one.
pub enum Stream {
    Host(ReadDir),
    Embedded(std::vec::IntoIter<DirEntry>),
}

/// An open directory. Reads run on the blocking pool, so the stream sits behind a
/// mutex. Closing drops it, and later reads see `None`.
pub struct DirHandle {
    stream: Arc<Mutex<Option<Stream>>>,
    path: PathBuf,
}

/// The result of opening a directory, converted to a handle on the JavaScript thread.
pub struct OpenedDir {
    stream: Stream,
    path: PathBuf,
}

impl<'js> IntoJs<'js> for OpenedDir {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let handle = DirHandle {
            stream: Arc::new(Mutex::new(Some(self.stream))),
            path: self.path,
        };

        Ok(NativeObject::new(ctx, handle)?.as_value())
    }
}

fn open(vfs: Option<&Vfs>, path: &Path) -> io::Result<OpenedDir> {
    if let Some(vfs) = embedded::embedded(vfs, path) {
        return Ok(OpenedDir {
            stream: Stream::Embedded(vfs.read_dir(path)?.into_iter()),
            path: path.to_path_buf(),
        });
    }

    let stream = fs::read_dir(path);

    // libuv's Windows opendir reports UV_ENOTDIR for a non-directory, while
    // FindFirstFileW fails with codes libuv otherwise translates to ENOENT.
    #[cfg(windows)]
    let stream = stream.map_err(|error| {
        if fs::metadata(path).is_ok_and(|metadata| !metadata.is_dir()) {
            io::Error::from(io::ErrorKind::NotADirectory)
        } else {
            error
        }
    });

    Ok(OpenedDir {
        stream: Stream::Host(stream?),
        path: path.to_path_buf(),
    })
}

/// Read up to `count` entries as alternating names and `UV_DIRENT_*` types. `None`
/// means the stream is exhausted or closed.
fn read(stream: &Mutex<Option<Stream>>, path: &Path, count: usize) -> FsResult<Option<Vec<Entry>>> {
    let mut guard = stream
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(entries) = guard.as_mut() else {
        return Ok(None);
    };
    let mut found = Vec::with_capacity(count.min(1024) * 2);

    match entries {
        Stream::Host(entries) => {
            for entry in entries.by_ref().take(count) {
                let entry = entry.syscall("scandir", path)?;
                let kind = entry.file_type().map_or(DIRENT_UNKNOWN, dirent_type);

                found.push(Entry::Name(
                    entry.file_name().to_string_lossy().into_owned(),
                ));
                found.push(Entry::Type(kind));
            }
        }
        Stream::Embedded(entries) => {
            for entry in entries.by_ref().take(count) {
                found.push(Entry::Name(entry.name));
                found.push(Entry::Type(embedded::dirent_type(entry.kind)));
            }
        }
    }

    Ok((!found.is_empty()).then_some(found))
}

fn close(stream: &Mutex<Option<Stream>>) {
    stream
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
}

/// Node's synchronous `opendirSync()` reports failures without the path.
#[op]
pub fn dir_open_sync<'js>(ctx: Ctx<'js>, path: String) -> Result<Value<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    access.check(
        ctx,
        tuki_core::permissions::PermissionKind::Read,
        &path,
        "opendir",
    )?;
    let vfs = tuki_core::vfs::current(ctx)?;

    match access.run(|| {
        open(vfs.as_deref(), Path::new(&path))
            .map_err(|error| FsError::without_path(error, "opendir"))
    }) {
        Ok(opened) => opened.into_js(ctx),
        Err(error) => Err(error.throw(ctx)),
    }
}

#[op]
pub fn dir_open_async<'js>(ctx: Ctx<'js>, path: String) -> Result<Promise<'js>> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    access.check(
        ctx,
        tuki_core::permissions::PermissionKind::Read,
        &path,
        "opendir",
    )?;
    let vfs = tuki_core::vfs::current(ctx)?;

    ops::spawn(ctx, async move {
        tokio::task::spawn_blocking(move || {
            let path = Path::new(&path);

            Outcome(access.run(|| open(vfs.as_deref(), path).syscall("opendir", path)))
        })
        .await
        .map_err(|error| error.to_string())
    })
}

fn stream_of(
    handle: &NativeObject<'_, DirHandle>,
) -> Result<(Arc<Mutex<Option<Stream>>>, PathBuf)> {
    let handle = handle.borrow()?;

    Ok((handle.stream.clone(), handle.path.clone()))
}

#[op]
pub fn dir_read_sync<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, DirHandle>,
    count: u32,
) -> Result<Value<'js>> {
    let (stream, path) = stream_of(&handle)?;

    Outcome(read(&stream, &path, count as usize)).into_js(ctx)
}

#[op]
pub fn dir_read_async<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, DirHandle>,
    count: u32,
) -> Result<Promise<'js>> {
    let (stream, path) = stream_of(&handle)?;

    ops::spawn(ctx, async move {
        tokio::task::spawn_blocking(move || Outcome(read(&stream, &path, count as usize)))
            .await
            .map_err(|error| error.to_string())
    })
}

#[op]
pub fn dir_close(handle: NativeObject<'_, DirHandle>) -> Result<()> {
    let (stream, _) = stream_of(&handle)?;

    close(&stream);

    Ok(())
}
