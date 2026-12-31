//! Raw TCP transport. Native handles own sockets; no engine values cross threads.
use socket2::{SockRef, TcpKeepalive};
use std::{
    io,
    net::{Shutdown, SocketAddr, ToSocketAddrs},
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, ReadHalf},
    net::{TcpListener, TcpSocket, TcpStream},
    sync::{Mutex, Notify, mpsc, oneshot, watch},
};
use tuki_core::{
    bytes::{Bytes, with_bytes},
    extension, op, ops,
    scheduling::TaskId,
    state,
    values::{
        Ctx, Error, FromJs, Function, IntoJs, NativeObject, Promise, Result, Uint8Array, Value,
    },
};

// Preserve OS error metadata for the public API and future Node adapter.
struct Io<T>(io::Result<T>);

impl<'js, T: IntoJs<'js>> IntoJs<'js> for Io<T> {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        match self.0 {
            Ok(value) => vec![value.into_js(ctx)?, ctx.null()].into_js(ctx),
            Err(error) => vec![ctx.undefined(), error_detail(ctx, &error)?].into_js(ctx),
        }
    }
}

/// The message, OS error number and kind that `TransportError` takes.
fn error_detail<'js>(ctx: Ctx<'js>, error: &io::Error) -> Result<Value<'js>> {
    vec![
        error.to_string().into_js(ctx)?,
        error.raw_os_error().into_js(ctx)?,
        format!("{:?}", error.kind()).into_js(ctx)?,
    ]
    .into_js(ctx)
}

mod secure;
mod stream;
use secure::{PrefixedStream, SecureConnected, SecureIo};
use stream::{Connected, Listener, Stream};

struct SocketHandle {
    stream: Option<Arc<Stream>>,
    secure: Option<Arc<SecureIo>>,
    read_cancel: watch::Sender<()>,
    handshake: Option<TaskId>,
    closed: watch::Sender<bool>,
    hold: Option<TaskId>,
    reader: Option<Reader>,
    referenced: bool,
}

/// The persistent reader of a socket, an event source that delivers each chunk to a
/// JavaScript callback. Every start grants one read, so the reader never reads ahead of
/// the stream's demand.
struct Reader {
    start: Arc<Notify>,
    /// Closes when the reader's future has ended and released the socket.
    done: watch::Receiver<()>,
}

impl SocketHandle {
    fn close(&mut self) {
        self.closed.send_replace(true);
        if let Some(secure) = self.secure.take() {
            let _ = secure.control.shutdown(Shutdown::Both);
        }
        if let Some(stream) = self.stream.take() {
            stream.close();
        }
    }
    fn stream(&self) -> Result<Arc<Stream>> {
        self.stream
            .clone()
            .ok_or_else(|| Error::message("Socket is closed"))
    }
}

impl Drop for SocketHandle {
    fn drop(&mut self) {
        self.close();
    }
}

struct ListenerHandle {
    listener: Option<Arc<Listener>>,
    closed: watch::Sender<bool>,
    task: Option<TaskId>,
    referenced: bool,
}
impl Drop for ListenerHandle {
    fn drop(&mut self) {
        self.closed.send_replace(true);
    }
}

fn address<'js>(ctx: Ctx<'js>, addr: SocketAddr) -> Result<Value<'js>> {
    vec![
        addr.ip().to_string().into_js(ctx)?,
        u32::from(addr.port()).into_js(ctx)?,
        (if addr.is_ipv4() { "IPv4" } else { "IPv6" }).into_js(ctx)?,
    ]
    .into_js(ctx)
}

fn optional_address<'js>(ctx: Ctx<'js>, addr: Option<SocketAddr>) -> Result<Value<'js>> {
    match addr {
        Some(addr) => address(ctx, addr),
        None => Ok(ctx.undefined()),
    }
}

impl<'js> IntoJs<'js> for Connected {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let handle = NativeObject::new(
            ctx,
            SocketHandle {
                stream: Some(Arc::new(self.stream)),
                secure: None,
                read_cancel: watch::channel(()).0,
                handshake: None,
                closed: watch::channel(false).0,
                hold: None,
                reader: None,
                referenced: true,
            },
        )?;
        vec![
            handle.into_js(ctx)?,
            optional_address(ctx, self.local)?,
            optional_address(ctx, self.peer)?,
        ]
        .into_js(ctx)
    }
}

struct Bound(Listener);
impl<'js> IntoJs<'js> for Bound {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        // Pipe servers report their path where TCP servers report an address.
        let local = match &self.0 {
            Listener::Tcp(listener) => {
                let local = listener
                    .local_addr()
                    .map_err(|e| Error::message(e.to_string()))?;
                address(ctx, local)?
            }
            #[cfg(unix)]
            Listener::Unix { path, .. } => path.to_string_lossy().into_js(ctx)?,
            #[cfg(windows)]
            Listener::Pipe { path, .. } => path.as_str().into_js(ctx)?,
        };
        let handle = NativeObject::new(
            ctx,
            ListenerHandle {
                listener: Some(Arc::new(self.0)),
                closed: watch::channel(false).0,
                task: None,
                referenced: true,
            },
        )?;
        vec![handle.into_js(ctx)?, local].into_js(ctx)
    }
}

// Binding is synchronous for the native Tuki API, but the listener is nonblocking.
// The VM runs inside the same Tokio runtime used by spawn_tracked.
fn bind_address(
    address: SocketAddr,
    backlog: u32,
    ipv6_only: bool,
    reuse_port: bool,
) -> io::Result<Bound> {
    let socket = socket2::Socket::new(
        socket2::Domain::for_address(address),
        socket2::Type::STREAM,
        Some(socket2::Protocol::TCP),
    )?;
    #[cfg(unix)]
    socket.set_reuse_address(true)?;
    if reuse_port {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        socket.set_reuse_port(true)?;
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        return Err(io::ErrorKind::Unsupported.into());
    }
    if address.is_ipv6() {
        socket.set_only_v6(ipv6_only)?;
    }
    socket.bind(&address.into())?;
    socket.listen(backlog.min(i32::MAX as u32) as i32)?;
    socket.set_nonblocking(true)?;
    TcpListener::from_std(socket.into()).map(|listener| Bound(Listener::Tcp(listener)))
}

fn bind_addresses(
    policy: &tuki_core::permissions::PermissionsContainer,
    host: &str,
    addresses: impl Iterator<Item = SocketAddr>,
    backlog: u32,
    ipv6_only: bool,
    reuse_port: bool,
) -> io::Result<Bound> {
    let mut last = None;
    for address in addresses {
        if let Err(error) = tuki_core::permissions::check_resolved_net(
            policy,
            tuki_core::permissions::PermissionKind::NetListen,
            host,
            address,
        ) {
            last = Some(error);
            continue;
        }
        match bind_address(address, backlog, ipv6_only, reuse_port) {
            Ok(listener) => return Ok(listener),
            Err(error) => last = Some(error),
        }
    }
    Err(last.unwrap_or_else(|| io::ErrorKind::AddrNotAvailable.into()))
}

#[op]
fn tcp_bind<'js>(ctx: Ctx<'js>, hostname: String, port: u32) -> Result<Value<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    tuki_core::permissions::check_net_listen(ctx, &hostname, port, "tcp_bind")?;
    let policy = tuki_core::permissions::current(ctx)?;
    // DNS for a bind hostname may block, just as in tuki:http. Node's
    // asynchronous listener API uses tcp_bind_options instead.
    let result = (hostname.as_str(), port)
        .to_socket_addrs()
        .and_then(|addresses| bind_addresses(&policy, &hostname, addresses, 511, false, false));
    Io(result).into_js(ctx)
}

#[op]
fn tcp_connect<'js>(ctx: Ctx<'js>, hostname: String, port: u32) -> Result<Promise<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    tuki_core::permissions::check_net_connect(ctx, &hostname, port, "tcp_connect")?;
    let policy = tuki_core::permissions::current(ctx)?;
    let cache = tuki_core::dns_cache::cache(ctx)?;
    ops::spawn(ctx, async move {
        let result = async {
            let mut addresses = cache.resolve(&hostname, port).await?;
            addresses.retain(|addr| {
                tuki_core::permissions::check_resolved_net(
                    &policy,
                    tuki_core::permissions::PermissionKind::NetConnect,
                    &hostname,
                    *addr,
                )
                .is_ok()
            });
            if addresses.is_empty() {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            let result = TcpStream::connect(addresses.as_slice())
                .await
                .and_then(Connected::new);
            if result.is_err() {
                cache.invalidate(&hostname);
            }
            result
        }
        .await;
        Ok::<_, String>(Io(result))
    })
}

// A native resolution token binds the checked hostname to the selected IP.
// Node's BlockList can inspect the address without forcing a second DNS lookup
// or granting access to an unrelated literal IP.
#[derive(Clone)]
struct ResolvedConnect {
    host: String,
    address: SocketAddr,
}

impl<'js> IntoJs<'js> for ResolvedConnect {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        vec![
            self.address.ip().to_string().into_js(ctx)?,
            (if self.address.is_ipv4() { 4u32 } else { 6u32 }).into_js(ctx)?,
            NativeObject::new(ctx, self)?.into_js(ctx)?,
        ]
        .into_js(ctx)
    }
}

#[op]
fn tcp_resolve_connect<'js>(
    ctx: Ctx<'js>,
    host: String,
    port: u32,
    family: u32,
) -> Result<Promise<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    tuki_core::permissions::check_net_connect(ctx, &host, port, "tcp_resolve_connect")?;
    let policy = tuki_core::permissions::current(ctx)?;
    let cache = tuki_core::dns_cache::cache(ctx)?;
    ops::spawn(ctx, async move {
        let result = cache.resolve(&host, port).await.and_then(|addresses| {
            addresses
                .into_iter()
                .find(|addr| {
                    (family == 0
                        || (family == 4 && addr.is_ipv4())
                        || (family == 6 && addr.is_ipv6()))
                        && tuki_core::permissions::check_resolved_net(
                            &policy,
                            tuki_core::permissions::PermissionKind::NetConnect,
                            &host,
                            *addr,
                        )
                        .is_ok()
                })
                .ok_or_else(|| io::ErrorKind::AddrNotAvailable.into())
        });
        Ok::<_, String>(Io(result.map(|address| ResolvedConnect { host, address })))
    })
}

struct PendingConnect {
    cancel: watch::Sender<bool>,
    task: TaskId,
}
impl Drop for PendingConnect {
    fn drop(&mut self) {
        self.cancel.send_replace(true);
    }
}

#[allow(clippy::too_many_arguments)]
async fn connect_with_options(
    policy: tuki_core::permissions::PermissionsContainer,
    cache: tuki_core::dns_cache::Cache,
    host: String,
    port: u16,
    local: String,
    local_port: u16,
    family: u32,
    attempt_timeout_ms: u32,
    resolved: Option<SocketAddr>,
) -> io::Result<Connected> {
    let mut last = None;
    let mut addresses: Vec<_> = match resolved {
        Some(address) => vec![address],
        None => cache.resolve(&host, port).await?,
    }
    .into_iter()
    .filter(|address| (family != 4 || address.is_ipv4()) && (family != 6 || address.is_ipv6()))
    .collect();
    if attempt_timeout_ms != 0 && addresses.len() > 1 {
        // Preserve DNS order within each family and alternate families, starting
        // with the family of the first resolved address.
        let ipv4_first = addresses[0].is_ipv4();
        let (mut first, mut second): (
            std::collections::VecDeque<_>,
            std::collections::VecDeque<_>,
        ) = addresses
            .drain(..)
            .partition(|address| address.is_ipv4() == ipv4_first);
        while !first.is_empty() || !second.is_empty() {
            if let Some(address) = first.pop_front() {
                addresses.push(address);
            }
            if let Some(address) = second.pop_front() {
                addresses.push(address);
            }
        }
    }
    let count = addresses.len();
    for (index, address) in addresses.into_iter().enumerate() {
        if let Err(error) = tuki_core::permissions::check_resolved_net(
            &policy,
            tuki_core::permissions::PermissionKind::NetConnect,
            &host,
            address,
        ) {
            last = Some(error);
            continue;
        }
        let connect = async {
            let socket = if address.is_ipv4() {
                TcpSocket::new_v4()?
            } else {
                TcpSocket::new_v6()?
            };
            if !local.is_empty() || local_port != 0 {
                let ip: std::net::IpAddr = if local.is_empty() {
                    if address.is_ipv4() {
                        std::net::Ipv4Addr::UNSPECIFIED.into()
                    } else {
                        std::net::Ipv6Addr::UNSPECIFIED.into()
                    }
                } else {
                    local
                        .parse()
                        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?
                };
                socket.bind(SocketAddr::new(ip, local_port))?;
            }
            socket.connect(address).await.and_then(Connected::new)
        };
        let result = if attempt_timeout_ms != 0 && index + 1 < count {
            match tokio::time::timeout(
                Duration::from_millis(u64::from(attempt_timeout_ms)),
                connect,
            )
            .await
            {
                Ok(result) => result,
                Err(_) => Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Address connection attempt timed out",
                )),
            }
        } else {
            connect.await
        };
        match result {
            Ok(stream) => return Ok(stream),
            Err(error) => last = Some(error),
        }
    }
    cache.invalidate(&host);
    Err(last
        .unwrap_or_else(|| io::Error::new(io::ErrorKind::AddrNotAvailable, "No matching address")))
}

// The parameters mirror the private JavaScript call, which avoids reading an options object.
#[allow(clippy::too_many_arguments)]
#[op]
fn tcp_connect_start<'js>(
    ctx: Ctx<'js>,
    hostname: String,
    port: u32,
    local: String,
    local_port: u32,
    family: u32,
    referenced: bool,
    attempt_timeout_ms: u32,
    resolved: Option<NativeObject<'js, ResolvedConnect>>,
) -> Result<Value<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    let (hostname, resolved) = if let Some(resolved) = resolved {
        let resolved = resolved.borrow()?;
        if resolved.address.port() != port {
            return Err(Error::type_error("Mismatched destination port"));
        }
        (resolved.host.clone(), Some(resolved.address))
    } else {
        (hostname, None)
    };
    tuki_core::permissions::check_net_connect(ctx, &hostname, port, "tcp_connect_start")?;
    let policy = tuki_core::permissions::current(ctx)?;
    let local_port =
        u16::try_from(local_port).map_err(|_| Error::range_error("Invalid local port"))?;
    let cache = tuki_core::dns_cache::cache(ctx)?;
    let (cancel, mut closed) = watch::channel(false);
    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let result = if *closed.borrow() {
                Ok(None)
            } else {
                tokio::select! {
                    biased;
                    _ = closed.changed() => Ok(None),
                    result = connect_with_options(policy, cache, hostname, port, local, local_port, family, attempt_timeout_ms, resolved) => result.map(Some),
                }
            };
            Ok::<_, String>(Io(result))
        },
        referenced,
    )?;
    let handle = NativeObject::new(ctx, PendingConnect { cancel, task })?;
    vec![handle.into_js(ctx)?, promise.into_js(ctx)?].into_js(ctx)
}

#[op]
fn tcp_connect_cancel(handle: NativeObject<'_, PendingConnect>) -> Result<()> {
    handle.borrow()?.cancel.send_replace(true);
    Ok(())
}

#[op]
fn tcp_connect_ref(
    ctx: Ctx<'_>,
    handle: NativeObject<'_, PendingConnect>,
    referenced: bool,
) -> Result<()> {
    ops::set_referenced(ctx, handle.borrow()?.task, referenced)
}

#[op]
fn tcp_bind_options<'js>(
    ctx: Ctx<'js>,
    hostname: String,
    port: u32,
    backlog: u32,
    ipv6_only: bool,
    reuse_port: bool,
) -> Result<Promise<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    tuki_core::permissions::check_net_listen(ctx, &hostname, port, "tcp_bind_options")?;
    let policy = tuki_core::permissions::current(ctx)?;
    ops::spawn(ctx, async move {
        let result = async {
            let addresses = tokio::net::lookup_host((hostname.as_str(), port)).await?;
            bind_addresses(
                &policy, &hostname, addresses, backlog, ipv6_only, reuse_port,
            )
        }
        .await;
        Ok::<_, String>(Io(result))
    })
}

#[op]
fn tcp_accept<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, ListenerHandle>,
) -> Result<Promise<'js>> {
    let (listener, mut closed, referenced) = {
        let h = handle.borrow()?;
        (h.listener.clone(), h.closed.subscribe(), h.referenced)
    };
    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let result = match listener {
                Some(listener) if !*closed.borrow() => tokio::select! {
                    biased;
                    _ = closed.changed() => Ok(None),
                    result = listener.accept() => result.map(Some),
                },
                _ => Ok(None),
            };
            Ok::<_, String>(Io(result))
        },
        referenced,
    )?;
    handle.borrow_mut()?.task = Some(task);
    Ok(promise)
}

#[op]
fn tcp_listener_close(ctx: Ctx<'_>, handle: NativeObject<'_, ListenerHandle>) -> Result<()> {
    let mut h = handle.borrow_mut()?;
    h.closed.send_replace(true);
    h.listener.take();
    if let Some(task) = h.task {
        ops::set_referenced(ctx, task, true)?;
    }
    Ok(())
}

#[op]
fn tcp_listener_ref(
    ctx: Ctx<'_>,
    handle: NativeObject<'_, ListenerHandle>,
    referenced: bool,
) -> Result<()> {
    let mut h = handle.borrow_mut()?;
    h.referenced = referenced;
    if let Some(task) = h.task {
        ops::set_referenced(ctx, task, referenced)?;
    }
    Ok(())
}

// A socket keeps the runtime alive even while paused or half-closed. Individual
// read/readiness operations do not own event-loop liveness.
#[op]
fn tcp_hold(ctx: Ctx<'_>, handle: NativeObject<'_, SocketHandle>) -> Result<()> {
    let mut h = handle.borrow_mut()?;
    if h.hold.is_some() || (h.stream.is_none() && h.secure.is_none()) {
        return Ok(());
    }
    let mut closed = h.closed.subscribe();
    let (_, task) = ops::spawn_tracked(
        ctx,
        async move {
            if !*closed.borrow() {
                let _ = closed.changed().await;
            }
            Ok::<(), String>(())
        },
        h.referenced,
    )?;
    h.hold = Some(task);
    Ok(())
}

#[op]
fn tcp_socket_ref(
    ctx: Ctx<'_>,
    handle: NativeObject<'_, SocketHandle>,
    referenced: bool,
) -> Result<()> {
    let mut h = handle.borrow_mut()?;
    h.referenced = referenced;
    for task in [h.hold, h.handshake].into_iter().flatten() {
        ops::set_referenced(ctx, task, referenced)?;
    }
    Ok(())
}
#[op]
fn tcp_tls_upgrade<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, SocketHandle>,
    config: NativeObject<'js, tuki_tls::Config>,
    servername: String,
    timeout: u32,
    prefix: Bytes,
) -> Result<Promise<'js>> {
    let config = config.borrow()?.clone();
    let verify = config.verifies_peer();

    let (stream, mut closed, referenced) = {
        let mut h = handle.borrow_mut()?;
        let stream = h
            .stream
            .take()
            .ok_or_else(|| Error::message("Socket is not an idle plaintext connection"))?;

        let stream = match Arc::try_unwrap(stream) {
            Ok(Stream::Tcp(stream)) => stream,
            #[cfg(unix)]
            Ok(stream @ Stream::Unix(_)) => {
                h.stream = Some(Arc::new(stream));
                return Err(Error::message("TLS over IPC sockets is not supported"));
            }
            #[cfg(windows)]
            Ok(stream @ (Stream::PipeServer(_) | Stream::PipeClient(_))) => {
                h.stream = Some(Arc::new(stream));
                return Err(Error::message("TLS over IPC sockets is not supported"));
            }
            Err(stream) => {
                h.stream = Some(stream);
                return Err(Error::message("Cannot upgrade a socket with active I/O"));
            }
        };

        (stream, h.closed.subscribe(), h.referenced)
    };

    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let result = if *closed.borrow() {
                Err(io::ErrorKind::Interrupted.into())
            } else {
                tokio::select! {
                    biased;

                    _ = closed.changed() => {
                        Err(io::ErrorKind::Interrupted.into())
                    },

                    result = tuki_tls::handshake(
                        PrefixedStream::new(stream, prefix.0),
                        config,
                        servername.clone(),
                        timeout,
                    ) => result.map(|stream| SecureConnected {
                        stream,
                        verify,
                        servername,
                        referenced,
                    }),
                }
            };

            Ok::<_, String>(Io(result))
        },
        referenced,
    )?;

    handle.borrow_mut()?.handshake = Some(task);

    Ok(promise)
}

// Cancellation is scoped to the outstanding read; it does not close the socket.
#[op]
fn tcp_cancel_read(handle: NativeObject<'_, SocketHandle>) -> Result<()> {
    handle.borrow()?.read_cancel.send_replace(());
    Ok(())
}

const MAX_READ: u32 = 64 * 1024;

/// One read buffer shared by the plain sockets of a runtime. A read copies out only the
/// bytes it received, so most reads avoid allocating and zeroing a 64 KiB buffer.
#[derive(Clone)]
struct ReadBuffer(Arc<StdMutex<Vec<u8>>>);

fn read_buffer(ctx: Ctx<'_>) -> Result<ReadBuffer> {
    state::with_state(ctx, |state| {
        if let Ok(buffer) = state.get::<ReadBuffer>() {
            return Ok(buffer.clone());
        }

        let buffer = ReadBuffer(Arc::new(StdMutex::new(Vec::new())));
        state.insert(buffer.clone())?;

        Ok(buffer)
    })
}

/// Reads the bytes that are available now, up to `limit`. An empty result means end of
/// stream.
fn read_ready(stream: &Stream, buffer: &ReadBuffer, limit: usize) -> io::Result<Vec<u8>> {
    // The lock is held only for this non-blocking read. When sockets of one runtime are
    // polled on several threads, a busy buffer is replaced with a private one.
    let Ok(mut shared) = buffer.0.try_lock() else {
        let mut bytes = vec![0; limit];
        let n = stream.try_read(&mut bytes)?;
        bytes.truncate(n);
        return Ok(bytes);
    };

    if shared.len() < limit {
        shared.resize(limit, 0);
    }

    let n = stream.try_read(&mut shared[..limit])?;

    Ok(shared[..n].to_vec())
}

#[op]
fn tcp_read<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, SocketHandle>,
    size: u32,
) -> Result<Promise<'js>> {
    let (stream, secure, mut closed, mut read_cancel) = {
        let h = handle.borrow()?;
        (
            h.stream.clone(),
            h.secure.clone(),
            h.closed.subscribe(),
            h.read_cancel.subscribe(),
        )
    };
    let buffer = read_buffer(ctx)?;
    let (promise, _) = ops::spawn_tracked(
        ctx,
        async move {
            let result = if *closed.borrow() {
                Ok(None)
            } else {
                tokio::select! {
                    biased;
                    _ = closed.changed() => Ok(None),
                    _ = read_cancel.changed() => Ok(None),
                    result = async {
                        let limit = size.clamp(1, MAX_READ) as usize;
                        if let Some(secure) = secure {
                            let mut bytes = vec![0; limit];
                            let n = secure.read(&mut bytes).await?;
                            if n == 0 { return Ok(None); }
                            bytes.truncate(n);
                            return Ok(Some(Bytes(bytes)));
                        }
                        let stream = stream.ok_or_else(||io::Error::from(io::ErrorKind::NotConnected))?;
                        loop {
                            stream.readable().await?;
                            match read_ready(&stream, &buffer, limit) {
                                Ok(bytes) if bytes.is_empty() => return Ok(None),
                                Ok(bytes) => return Ok(Some(Bytes(bytes))),
                                Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                                Err(e) => return Err(e),
                            }
                        }
                    } => result,
                }
            };
            Ok::<_, String>(Io(result))
        },
        false,
    )?;
    Ok(promise)
}

/// What a socket reader delivers: a chunk, the end of the stream, or a read error.
enum ReadEvent {
    Data(Vec<u8>),
    End,
    Failed(io::Error),
}

impl<'js> IntoJs<'js> for ReadEvent {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        match self {
            ReadEvent::Data(bytes) => Bytes(bytes).into_js(ctx),
            ReadEvent::End => Ok(ctx.undefined()),
            ReadEvent::Failed(error) => error_detail(ctx, &error),
        }
    }
}

async fn read_chunk(
    stream: Option<&Stream>,
    secure: Option<&SecureIo>,
    buffer: &ReadBuffer,
) -> io::Result<Vec<u8>> {
    let limit = MAX_READ as usize;

    if let Some(secure) = secure {
        let mut bytes = vec![0; limit];
        let n = secure.read(&mut bytes).await?;

        bytes.truncate(n);

        return Ok(bytes);
    }

    let stream = stream.ok_or_else(|| io::Error::from(io::ErrorKind::NotConnected))?;

    loop {
        stream.readable().await?;

        match read_ready(stream, buffer, limit) {
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
            result => return result,
        }
    }
}

/// Open the socket's reader. `callback` receives a Uint8Array for each chunk, undefined
/// at the end of the stream, or an error detail array. The reader ends after the end of
/// the stream, an error, closing the socket or `tcp_read_stop`. It does not keep the
/// runtime alive. The socket's hold does that.
#[op]
fn tcp_read_open<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, SocketHandle>,
    callback: Function<'js>,
) -> Result<()> {
    let (stream, secure, mut closed, mut cancel) = {
        let h = handle.borrow()?;

        if h.reader.is_some() {
            return Err(Error::message("Socket reader is already open"));
        }

        if h.stream.is_none() && h.secure.is_none() {
            return Err(Error::message("Socket is closed"));
        }

        (
            h.stream.clone(),
            h.secure.clone(),
            h.closed.subscribe(),
            h.read_cancel.subscribe(),
        )
    };
    let buffer = read_buffer(ctx)?;
    let start = Arc::new(Notify::new());
    let (done_tx, done) = watch::channel(());
    let requests = start.clone();

    ops::spawn_source(ctx, callback, false, move |events| async move {
        loop {
            if *closed.borrow() {
                break;
            }

            tokio::select! {
                biased;
                _ = closed.changed() => break,
                _ = cancel.changed() => break,
                _ = requests.notified() => {}
            }

            let result = tokio::select! {
                biased;
                _ = closed.changed() => break,
                _ = cancel.changed() => break,
                result = read_chunk(stream.as_deref(), secure.as_deref(), &buffer) => result,
            };
            let event = match result {
                Ok(bytes) if bytes.is_empty() => ReadEvent::End,
                Ok(bytes) => ReadEvent::Data(bytes),
                Err(error) => ReadEvent::Failed(error),
            };
            let more = matches!(event, ReadEvent::Data(_));

            if !events.send(event) || !more {
                break;
            }
        }

        // Release the socket before reporting that the reader is done, so a TLS upgrade
        // waiting on it can take the stream.
        drop(stream);
        drop(secure);
        drop(done_tx);
    })?;

    handle.borrow_mut()?.reader = Some(Reader { start, done });

    Ok(())
}

/// Let the reader read one more chunk. Requests made before it delivers a chunk
/// count once.
#[op]
fn tcp_read_start(handle: NativeObject<'_, SocketHandle>) -> Result<()> {
    if let Some(reader) = &handle.borrow()?.reader {
        reader.start.notify_one();
    }

    Ok(())
}

/// Stop the reader. The promise settles after the reader has released the socket and
/// every chunk it read has been delivered to its callback.
#[op]
fn tcp_read_stop<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, SocketHandle>,
) -> Result<Promise<'js>> {
    let mut done = {
        let mut h = handle.borrow_mut()?;

        h.read_cancel.send_replace(());
        h.reader.take().map(|reader| reader.done)
    };
    let (promise, _) = ops::spawn_tracked(
        ctx,
        async move {
            if let Some(done) = &mut done {
                // The sender closes when the reader ends. Its chunks were queued before
                // this completion, so they reach JavaScript first.
                while done.changed().await.is_ok() {}
            }

            Ok::<(), String>(())
        },
        false,
    )?;

    Ok(promise)
}

/// Writes what the socket accepts now. Returns the number of bytes written, or an error
/// detail array. Writes happen once per chunk, so they skip the `Io` pair.
#[op]
fn tcp_write<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, SocketHandle>,
    bytes: Uint8Array<'js>,
) -> Result<Value<'js>> {
    let h = handle.borrow()?;
    let result = if let Some(secure) = &h.secure {
        let snapshot = Bytes::from_js(ctx, bytes.as_value())?;

        secure.write(snapshot.0)
    } else {
        let stream = h.stream()?;

        // SAFETY: private transport callers snapshot shared inputs before calling this op.
        // try_write neither enters JS nor retains the rooted view after the syscall.
        match unsafe { with_bytes(&bytes, |bytes| stream.try_write(bytes)) }? {
            Ok(n) => u32::try_from(n).map_err(|_| io::ErrorKind::InvalidData.into()),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(0),
            Err(e) => Err(e),
        }
    };

    match result {
        Ok(count) => count.into_js(ctx),
        Err(error) => error_detail(ctx, &error),
    }
}

#[op]
fn tcp_writable<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, SocketHandle>,
) -> Result<Promise<'js>> {
    let (stream, secure, mut closed) = {
        let h = handle.borrow()?;
        (h.stream.clone(), h.secure.clone(), h.closed.subscribe())
    };
    let (promise, _) = ops::spawn_tracked(
        ctx,
        async move {
            let result = if *closed.borrow() {
                Ok(false)
            } else {
                tokio::select! {
                    biased;
                    _ = closed.changed() => Ok(false),
                    result = async {
                        if let Some(secure) = secure { secure.writable().await }
                        else { stream.ok_or_else(||io::Error::from(io::ErrorKind::NotConnected))?.writable().await.map(|_|true) }
                    } => result,
                }
            };
            Ok::<_, String>(Io(result))
        },
        false,
    )?;
    Ok(promise)
}

#[op]
fn tcp_shutdown<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, SocketHandle>,
) -> Result<Promise<'js>> {
    let (secure, stream, mut closed) = {
        let h = handle.borrow()?;
        (h.secure.clone(), h.stream.clone(), h.closed.subscribe())
    };
    let (promise, _) = ops::spawn_tracked(
        ctx,
        async move {
            let result = if *closed.borrow() {
                Ok(false)
            } else {
                tokio::select! {
                    biased;
                    _ = closed.changed() => Ok(false),
                    result = async {
                        if let Some(secure) = secure { secure.shutdown().await.map(|_|true) }
                        else { stream.ok_or_else(||io::Error::from(io::ErrorKind::NotConnected))?.shutdown().await.map(|_|true) }
                    } => result,
                }
            };
            Ok::<_, String>(Io(result))
        },
        false,
    )?;
    Ok(promise)
}

#[op]
fn tcp_close(handle: NativeObject<'_, SocketHandle>) -> Result<()> {
    handle.borrow_mut()?.close();
    Ok(())
}

#[op]
fn tcp_no_delay<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, SocketHandle>,
    enabled: bool,
) -> Result<Value<'js>> {
    let h = handle.borrow()?;
    let result = if let Some(secure) = &h.secure {
        secure.control.set_tcp_nodelay(enabled)
    } else {
        match h.stream()?.tcp() {
            Some(stream) => stream.set_nodelay(enabled),
            None => Ok(()),
        }
    };
    Io(result.map(|_| true)).into_js(ctx)
}

#[op]
fn tcp_keep_alive<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, SocketHandle>,
    enabled: bool,
    delay_ms: u32,
) -> Result<Value<'js>> {
    let h = handle.borrow()?;
    let stream = h.stream.clone();
    let socket = if let Some(secure) = &h.secure {
        SockRef::from(&secure.control)
    } else {
        let stream = stream
            .as_ref()
            .ok_or_else(|| Error::message("Socket is closed"))?;
        match stream.tcp() {
            Some(stream) => SockRef::from(stream),
            None => return Io(Ok(true)).into_js(ctx),
        }
    };
    let result = socket.set_keepalive(enabled).and_then(|_| {
        if enabled && delay_ms != 0 {
            socket.set_tcp_keepalive(
                &TcpKeepalive::new().with_time(Duration::from_millis(u64::from(delay_ms))),
            )
        } else {
            Ok(())
        }
    });
    Io(result.map(|_| true)).into_js(ctx)
}

// Path transports keep OS errors separate from policy denials, including
// denials discovered after JavaScript has queued a connection or listener.
struct PathIo<T>(io::Result<T>);

impl<'js, T: IntoJs<'js>> IntoJs<'js> for PathIo<T> {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        if let Err(error) = &self.0
            && let Some(denial) = tuki_core::permissions::path_denial(ctx, error)
        {
            return Err(denial);
        }
        Io(self.0).into_js(ctx)
    }
}

fn recheck_path_network(policy: &tuki_core::permissions::PermissionsContainer) -> io::Result<()> {
    use tuki_core::permissions::{PermissionDenied, PermissionDescriptor, PermissionKind};
    if policy.allows_all(PermissionKind::Net) {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            PermissionDenied(PermissionDescriptor::category(PermissionKind::Net)),
        ))
    }
}

#[cfg(unix)]
fn snapshot_socket_path(path: String) -> Result<String> {
    // Unlike absolute(), joining cwd retains terminal separators and "/.".
    let path = if std::path::Path::new(&path).is_absolute() {
        std::path::PathBuf::from(path)
    } else {
        std::env::current_dir()?.join(path)
    };
    path.into_os_string()
        .into_string()
        .map_err(|_| Error::type_error("Invalid socket path"))
}

#[cfg(unix)]
fn recheck_socket_path(
    policy: &tuki_core::permissions::PermissionsContainer,
    kind: tuki_core::permissions::PermissionKind,
    path: &str,
    mode: tuki_core::permissions::PathAccess,
) -> io::Result<Option<tuki_core::permissions::PermissionDescriptor>> {
    use tuki_core::permissions::{PermissionDenied, PermissionDescriptor};
    if !policy.is_enabled() {
        return Ok(None);
    }
    let denied = |descriptor| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            PermissionDenied(descriptor),
        )
    };
    let descriptor = PermissionDescriptor::new_path(kind, path, mode)
        .map_err(|_| denied(PermissionDescriptor::category(kind)))?;
    if !policy.query(&descriptor).granted() {
        return Err(denied(descriptor));
    }
    // Retain the entry even for category-wide grants: a caller may revoke
    // them before close. Cleanup must still name the original entry.
    Ok(Some(descriptor))
}

#[op(permissions(net))]
fn tcp_bind_path<'js>(
    ctx: Ctx<'js>,
    path: String,
    backlog: u32,
    readable_all: bool,
    writable_all: bool,
) -> Result<Promise<'js>> {
    let policy = tuki_core::permissions::current(ctx)?;
    #[cfg(unix)]
    let path = if policy.is_enabled() {
        snapshot_socket_path(path)?
    } else {
        path
    };
    #[cfg(unix)]
    tuki_core::permissions::check_path(
        ctx,
        tuki_core::permissions::PermissionKind::Write,
        &path,
        tuki_core::permissions::PathAccess::Entry,
        "net.listen",
    )?;
    ops::spawn(ctx, async move {
        let result = (|| {
            #[cfg(unix)]
            let _gate = policy.is_enabled().then(|| {
                tuki_core::permissions::PATH_GATE
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
            });
            recheck_path_network(&policy)?;
            #[cfg(unix)]
            let entry = recheck_socket_path(
                &policy,
                tuki_core::permissions::PermissionKind::Write,
                &path,
                tuki_core::permissions::PathAccess::Entry,
            )?;
            stream::bind_path(
                &path,
                backlog,
                readable_all,
                writable_all,
                #[cfg(unix)]
                entry,
            )
            .map(Bound)
        })();
        Ok::<_, String>(PathIo(result))
    })
}

#[op(permissions(net))]
fn tcp_connect_path_start<'js>(
    ctx: Ctx<'js>,
    path: String,
    referenced: bool,
) -> Result<Value<'js>> {
    let policy = tuki_core::permissions::current(ctx)?;
    #[cfg(unix)]
    let path = if policy.is_enabled() {
        snapshot_socket_path(path)?
    } else {
        path
    };
    #[cfg(unix)]
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Read,
        &path,
        "net.connect",
    )?;
    let (cancel, mut closed) = watch::channel(false);
    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let connect = async {
                use std::future::Future;
                #[cfg(unix)]
                let mut first = true;
                let mut future = std::pin::pin!(stream::connect_path(&path));
                std::future::poll_fn(|cx| {
                    #[cfg(unix)]
                    if std::mem::take(&mut first) {
                        use tuki_core::permissions::{PATH_GATE, PathAccess, PermissionKind};
                        let _gate = policy
                            .is_enabled()
                            .then(|| PATH_GATE.lock().unwrap_or_else(|e| e.into_inner()));
                        if let Err(error) = recheck_path_network(&policy).and_then(|()| {
                            recheck_socket_path(
                                &policy,
                                PermissionKind::Read,
                                &path,
                                PathAccess::Follow,
                            )
                            .map(|_| ())
                        }) {
                            return std::task::Poll::Ready(Err(error));
                        }
                        // UnixStream::connect initiates the OS connection on
                        // its first poll. Do not hold the gate across await.
                        return future.as_mut().poll(cx);
                    }
                    // A Windows pipe connection can retry after a busy pipe;
                    // recheck before the next attempt.
                    #[cfg(not(unix))]
                    if let Err(error) = recheck_path_network(&policy) {
                        return std::task::Poll::Ready(Err(error));
                    }
                    future.as_mut().poll(cx)
                })
                .await
            };
            let result = if *closed.borrow() {
                Ok(None)
            } else {
                tokio::select! {
                    biased;
                    _ = closed.changed() => Ok(None),
                    result = connect => result.map(Some),
                }
            };
            Ok::<_, String>(PathIo(result))
        },
        referenced,
    )?;
    let handle = NativeObject::new(ctx, PendingConnect { cancel, task })?;
    vec![handle.into_js(ctx)?, promise.into_js(ctx)?].into_js(ctx)
}

extension! {
    name = "tcp",
    dependencies = ["encoding", "timers", "tls"],
    grants = ["node-net", "node-tls"],
    ops = [tcp_tls_upgrade, tcp_cancel_read, tcp_bind, tcp_bind_options, tcp_connect, tcp_resolve_connect, tcp_connect_start, tcp_connect_cancel, tcp_connect_ref, tcp_bind_path, tcp_connect_path_start, tcp_accept, tcp_listener_close, tcp_listener_ref,
        tcp_hold, tcp_socket_ref, tcp_read, tcp_read_open, tcp_read_start, tcp_read_stop, tcp_write, tcp_writable, tcp_shutdown,
        tcp_close, tcp_no_delay, tcp_keep_alive],
    modules = {
        tuki {
            Strict "tcp" => ts("mod.ts"),
            Private "tcp/private" => ts("private.ts"),
        }
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use tuki_core::{Tuki, extension::Extension, state};

    #[cfg(unix)]
    #[test]
    fn category_wide_socket_grant_records_entry_for_cleanup() {
        use tuki_core::permissions::{PathAccess, PermissionKind, PermissionsContainer};
        let policy = PermissionsContainer::allow_all();
        let path =
            std::env::temp_dir().join(format!("tuki-category-socket-{}", std::process::id()));
        let entry = recheck_socket_path(
            &policy,
            PermissionKind::Write,
            path.to_str().unwrap(),
            PathAccess::Entry,
        )
        .unwrap()
        .expect("restricted whole-category grant must retain the entry");
        assert!(policy.query(&entry).granted());
        policy.drop_permission(&tuki_core::permissions::PermissionDescriptor::category(
            PermissionKind::Write,
        ));
        assert!(!policy.query(&entry).granted());
    }

    struct QueuedConnection(Option<Connected>);

    fn convert_queued_connection(ctx: Ctx<'_>) -> Result<()> {
        let connection = state::with_state(ctx, |state| {
            Ok(state.get_mut::<QueuedConnection>()?.0.take())
        })?
        .ok_or_else(|| Error::message("Missing queued connection"))?;
        connection.into_js(ctx)?;
        Ok(())
    }

    #[tokio::test]
    async fn accepted_connection_can_reach_js_after_a_peer_reset() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (stream, peer) = listener.accept().await.unwrap();
        let connection = Connected::accepted(stream, peer).unwrap();
        SockRef::from(&client)
            .set_linger(Some(Duration::ZERO))
            .unwrap();
        drop(client);

        // Wait for the reset before running the queued conversion on the VM thread.
        tokio::time::timeout(Duration::from_secs(2), async {
            let mut byte = [0];
            loop {
                connection.stream.readable().await.unwrap();
                match connection.stream.try_read(&mut byte) {
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
                    _ => break,
                }
            }
        })
        .await
        .unwrap();

        let runtime = Tuki::builder()
            .state(QueuedConnection(Some(connection)))
            .extension(Extension {
                initialize: Some(convert_queued_connection),
                ..Extension::new("tcp-reset-fixture")
            })
            .build()
            .unwrap();
        drop(runtime);
    }
}
