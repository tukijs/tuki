//! Plaintext byte streams: TCP, Unix domain sockets and Windows named pipes.
//! All share the same JavaScript socket handle.

use std::{
    io,
    net::{Shutdown, SocketAddr},
};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(unix)]
use std::path::PathBuf;

use socket2::SockRef;
use tokio::net::{TcpListener, TcpStream};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
#[cfg(windows)]
use tokio::{
    net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions},
    sync::Mutex,
};

pub enum Stream {
    Tcp(TcpStream),
    #[cfg(unix)]
    Unix(UnixStream),
    #[cfg(windows)]
    PipeServer(NamedPipeServer),
    #[cfg(windows)]
    PipeClient(NamedPipeClient),
}

impl Stream {
    pub async fn readable(&self) -> io::Result<()> {
        match self {
            Self::Tcp(stream) => stream.readable().await,
            #[cfg(unix)]
            Self::Unix(stream) => stream.readable().await,
            #[cfg(windows)]
            Self::PipeServer(stream) => stream.readable().await,
            #[cfg(windows)]
            Self::PipeClient(stream) => stream.readable().await,
        }
    }

    pub fn try_read(&self, bytes: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Tcp(stream) => stream.try_read(bytes),
            #[cfg(unix)]
            Self::Unix(stream) => stream.try_read(bytes),
            #[cfg(windows)]
            Self::PipeServer(stream) => pipe_read(stream.try_read(bytes)),
            #[cfg(windows)]
            Self::PipeClient(stream) => pipe_read(stream.try_read(bytes)),
        }
    }

    pub async fn writable(&self) -> io::Result<()> {
        match self {
            Self::Tcp(stream) => stream.writable().await,
            #[cfg(unix)]
            Self::Unix(stream) => stream.writable().await,
            #[cfg(windows)]
            Self::PipeServer(stream) => stream.writable().await,
            #[cfg(windows)]
            Self::PipeClient(stream) => stream.writable().await,
        }
    }

    pub fn try_write(&self, bytes: &[u8]) -> io::Result<usize> {
        match self {
            Self::Tcp(stream) => stream.try_write(bytes),
            #[cfg(unix)]
            Self::Unix(stream) => stream.try_write(bytes),
            #[cfg(windows)]
            Self::PipeServer(stream) => stream.try_write(&bytes[..bytes.len().min(64 * 1024)]),
            #[cfg(windows)]
            Self::PipeClient(stream) => stream.try_write(&bytes[..bytes.len().min(64 * 1024)]),
        }
    }

    pub fn close(&self) {
        match self {
            Self::Tcp(stream) => {
                let _ = SockRef::from(stream).shutdown(Shutdown::Both);
            }
            #[cfg(unix)]
            Self::Unix(stream) => {
                let _ = SockRef::from(stream).shutdown(Shutdown::Both);
            }
            // Mio normally lets pending writes finish after drop. Explicit
            // destroy must cancel them too, even if the peer never reads.
            #[cfg(windows)]
            Self::PipeServer(stream) => cancel_pipe(stream),
            #[cfg(windows)]
            Self::PipeClient(stream) => cancel_pipe(stream),
        }
    }

    pub async fn shutdown(&self) -> io::Result<()> {
        match self {
            Self::Tcp(stream) => SockRef::from(stream).shutdown(Shutdown::Write),
            #[cfg(unix)]
            Self::Unix(stream) => SockRef::from(stream).shutdown(Shutdown::Write),
            #[cfg(windows)]
            Self::PipeServer(_) | Self::PipeClient(_) => {
                // Mio buffers overlapped writes. Wait until it will accept another
                // write before the JS socket closes. A zero-byte write transfers
                // no data and detects a still-pending write even on stale readiness.
                loop {
                    self.writable().await?;
                    match self.try_write(&[]) {
                        Ok(_) => return Ok(()),
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                        Err(error) if pipe_eof(&error) => return Ok(()),
                        Err(error) => return Err(error),
                    }
                }
            }
        }
    }

    /// The TCP socket, for options that only apply to TCP. Node ignores `setNoDelay()`
    /// and `setKeepAlive()` on pipes.
    pub fn tcp(&self) -> Option<&TcpStream> {
        match self {
            Self::Tcp(stream) => Some(stream),
            #[cfg(unix)]
            Self::Unix(_) => None,
            #[cfg(windows)]
            Self::PipeServer(_) | Self::PipeClient(_) => None,
        }
    }
}

/// An accepted or connected stream with the addresses JavaScript reports. IPC
/// streams have no IP addresses, so Node reports them as undefined.
pub struct Connected {
    pub stream: Stream,
    pub local: Option<SocketAddr>,
    pub peer: Option<SocketAddr>,
}

impl Connected {
    pub fn new(stream: TcpStream) -> io::Result<Self> {
        let peer = stream.peer_addr()?;
        Self::accepted(stream, peer)
    }

    pub fn accepted(stream: TcpStream, peer: SocketAddr) -> io::Result<Self> {
        // Snapshot addresses before dispatching to JS. A queued connection may have
        // been reset by then, and getpeername can fail even though accept succeeded.
        let local = stream.local_addr()?;
        Ok(Self {
            stream: Stream::Tcp(stream),
            local: Some(local),
            peer: Some(peer),
        })
    }

    #[cfg(unix)]
    pub fn unix(stream: UnixStream) -> Self {
        Self::ipc(Stream::Unix(stream))
    }

    #[cfg(any(unix, windows))]
    fn ipc(stream: Stream) -> Self {
        Self {
            stream,
            local: None,
            peer: None,
        }
    }
}

pub enum Listener {
    Tcp(TcpListener),
    #[cfg(unix)]
    Unix {
        listener: UnixListener,
        path: PathBuf,
        identity: (u64, u64),
    },
    #[cfg(windows)]
    Pipe {
        listener: Mutex<NamedPipeServer>,
        path: String,
        name: String,
    },
}

impl Listener {
    pub async fn accept(&self) -> io::Result<Connected> {
        match self {
            Self::Tcp(listener) => {
                let (stream, peer) = listener.accept().await?;
                Connected::accepted(stream, peer)
            }
            #[cfg(unix)]
            Self::Unix { listener, .. } => {
                let (stream, _) = listener.accept().await?;
                Ok(Connected::unix(stream))
            }
            #[cfg(windows)]
            Self::Pipe { listener, name, .. } => {
                let mut listener = listener.lock().await;
                loop {
                    match listener.connect().await {
                        Ok(()) => break,
                        // The client disconnected before this instance accepted it.
                        // libuv replaces the instance and keeps listening.
                        Err(error) if pipe_eof(&error) => {
                            *listener = ServerOptions::new().create(name)?;
                        }
                        Err(error) => return Err(error),
                    }
                }
                // Keep at least one instance of the pipe available at all times.
                // Only the first instance uses first_pipe_instance.
                let next = ServerOptions::new().create(name)?;
                let stream = std::mem::replace(&mut *listener, next);
                Ok(Connected::ipc(Stream::PipeServer(stream)))
            }
        }
    }
}

#[cfg(unix)]
impl Drop for Listener {
    fn drop(&mut self) {
        // libuv removes a pipe's socket file when the server closes, so the path can be
        // listened on again.
        if let Self::Unix { path, identity, .. } = self {
            remove_socket_file(path, *identity);
        }
    }
}

#[cfg(unix)]
fn remove_socket_file(path: &std::path::Path, identity: (u64, u64)) {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let _gate = tuki_core::permissions::PATH_GATE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if std::fs::symlink_metadata(path).is_ok_and(|metadata| {
        metadata.file_type().is_socket() && (metadata.dev(), metadata.ino()) == identity
    }) {
        let _ = std::fs::remove_file(path);
    }
}

/// Bind a Unix domain socket server at `path`. `readable` and `writable` grant those
/// permissions to all users, like Node's `readableAll` and `writableAll`.
#[cfg(unix)]
pub fn bind_path(path: &str, backlog: u32, readable: bool, writable: bool) -> io::Result<Listener> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let socket = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)?;
    socket.bind(&socket2::SockAddr::unix(path)?)?;

    let path = PathBuf::from(path);
    let metadata = std::fs::symlink_metadata(&path)?;
    let identity = (metadata.dev(), metadata.ino());
    let listener = (|| {
        if readable || writable {
            let mut mode = std::fs::metadata(&path)?.permissions().mode();
            if readable {
                mode |= 0o444;
            }
            if writable {
                mode |= 0o222;
            }
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode))?;
        }

        socket.listen(backlog.min(i32::MAX as u32) as i32)?;
        socket.set_nonblocking(true)?;
        UnixListener::from_std(socket.into())
    })();

    match listener {
        Ok(listener) => Ok(Listener::Unix {
            listener,
            path,
            identity,
        }),
        Err(error) => {
            // The bind created the file. Remove it so a failed listen leaves nothing behind.
            if std::fs::symlink_metadata(&path)
                .is_ok_and(|metadata| (metadata.dev(), metadata.ino()) == identity)
            {
                let _ = std::fs::remove_file(&path);
            }
            Err(error)
        }
    }
}

#[cfg(not(any(unix, windows)))]
pub fn bind_path(_: &str, _: u32, _: bool, _: bool) -> io::Result<Listener> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "IPC servers are not supported on this platform",
    ))
}

#[cfg(unix)]
pub async fn connect_path(path: &str) -> io::Result<Connected> {
    UnixStream::connect(path).await.map(Connected::unix)
}

#[cfg(not(any(unix, windows)))]
pub async fn connect_path(_: &str) -> io::Result<Connected> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "IPC sockets are not supported on this platform",
    ))
}

// Win32 named pipe errors. Keep them local to the pipe transport so they do
// not affect TCP or other Windows error translations.
#[cfg(windows)]
const ERROR_ACCESS_DENIED: i32 = 5;
#[cfg(windows)]
const ERROR_BROKEN_PIPE: i32 = 109;
#[cfg(windows)]
const ERROR_PIPE_BUSY: i32 = 231;
#[cfg(windows)]
const ERROR_NO_DATA: i32 = 232;
#[cfg(windows)]
const ERROR_PIPE_NOT_CONNECTED: i32 = 233;

#[cfg(windows)]
fn cancel_pipe(pipe: &impl AsRawHandle) {
    // SAFETY: the borrowed pipe owns a live handle for the call. Passing a null
    // OVERLAPPED cancels its pending I/O without freeing any operation buffers.
    // Tokio/Mio still owns those buffers until their completion arrives.
    unsafe {
        windows_sys::Win32::System::IO::CancelIoEx(pipe.as_raw_handle(), std::ptr::null());
    }
}

#[cfg(windows)]
fn pipe_eof(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED)
    ) || error.kind() == io::ErrorKind::BrokenPipe
}

#[cfg(windows)]
fn pipe_read(result: io::Result<usize>) -> io::Result<usize> {
    match result {
        Err(error) if pipe_eof(&error) => Ok(0),
        result => result,
    }
}

#[cfg(windows)]
fn pipe_path(path: &str) -> io::Result<String> {
    // ClientOptions can open arbitrary files. Accept only the local Windows
    // pipe namespace, not filesystem paths or remote SMB shares.
    let prefix = path.get(..9);
    if path.len() <= 9
        || path.contains('\0')
        || !prefix.is_some_and(|prefix| {
            prefix.eq_ignore_ascii_case(r"\\.\pipe\") || prefix.eq_ignore_ascii_case(r"\\?\pipe\")
        })
    {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    // The verbatim namespace avoids Win32 normalization of incoming paths.
    Ok(format!(r"\\?\pipe\{}", &path[9..]))
}

#[cfg(windows)]
pub fn bind_path(
    path: &str,
    _backlog: u32,
    readable: bool,
    writable: bool,
) -> io::Result<Listener> {
    let name = pipe_path(path)?;
    // Do not silently broaden the operating system's default pipe ACL.
    if readable || writable {
        return Err(io::Error::from(io::ErrorKind::Unsupported));
    }
    let listener = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&name)
        .map_err(|error| {
            if error.raw_os_error() == Some(ERROR_ACCESS_DENIED) {
                io::Error::from(io::ErrorKind::AddrInUse)
            } else {
                error
            }
        })?;
    Ok(Listener::Pipe {
        listener: Mutex::new(listener),
        path: path.to_owned(),
        name,
    })
}

#[cfg(windows)]
pub async fn connect_path(path: &str) -> io::Result<Connected> {
    let name = pipe_path(path)?;
    loop {
        match ClientOptions::new().open(&name) {
            Ok(stream) => return Ok(Connected::ipc(Stream::PipeClient(stream))),
            // A client can race the creation of the next instance. Wait only
            // for busy pipes, not for missing paths. The connect op can cancel
            // this future, including while it is waiting.
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            Err(error) => return Err(error),
        }
    }
}
