//! Datagram transport shared by tuki:udp and node:dgram. No JS values cross threads.
use socket2::{Domain, Protocol, SockRef, Socket, Type};
use std::{
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
};
use tokio::{
    net::{UdpSocket, lookup_host},
    sync::watch,
};
use tuki_core::{
    bytes::Bytes,
    extension, op, ops,
    scheduling::TaskId,
    values::{Ctx, Error, IntoJs, NativeObject, Promise, Result, Value},
};

struct Outcome<T>(io::Result<T>);
impl<'js, T: IntoJs<'js>> IntoJs<'js> for Outcome<T> {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        match self.0 {
            Ok(value) => vec![value.into_js(ctx)?, ctx.null()].into_js(ctx),
            Err(error) => {
                let detail = vec![
                    error.to_string().into_js(ctx)?,
                    error.raw_os_error().into_js(ctx)?,
                    format!("{:?}", error.kind()).into_js(ctx)?,
                ]
                .into_js(ctx)?;
                vec![ctx.undefined(), detail].into_js(ctx)
            }
        }
    }
}

struct Handle {
    socket: Option<Arc<UdpSocket>>,
    closed: watch::Sender<bool>,
    receive: Option<TaskId>,
    writable: Option<TaskId>,
    connect: Option<TaskId>,
    referenced: bool,
}
impl Handle {
    fn socket(&self) -> Result<Arc<UdpSocket>> {
        self.socket
            .clone()
            .ok_or_else(|| Error::message("UDP socket is closed"))
    }
    fn close(&mut self) {
        self.closed.send_replace(true);
        self.socket.take();
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        self.close();
    }
}

struct Address(SocketAddr);
impl<'js> IntoJs<'js> for Address {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        vec![
            (match self.0 {
                SocketAddr::V6(addr) if addr.scope_id() != 0 => {
                    format!("{}%{}", addr.ip(), addr.scope_id())
                }
                addr => addr.ip().to_string(),
            })
            .into_js(ctx)?,
            u32::from(self.0.port()).into_js(ctx)?,
            (if self.0.is_ipv4() { "IPv4" } else { "IPv6" }).into_js(ctx)?,
        ]
        .into_js(ctx)
    }
}

struct Bound(UdpSocket);
impl<'js> IntoJs<'js> for Bound {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let addr = self
            .0
            .local_addr()
            .map_err(|e| Error::message(e.to_string()))?;
        let handle = NativeObject::new(
            ctx,
            Handle {
                socket: Some(Arc::new(self.0)),
                closed: watch::channel(false).0,
                receive: None,
                writable: None,
                connect: None,
                referenced: true,
            },
        )?;
        vec![handle.into_js(ctx)?, Address(addr).into_js(ctx)?].into_js(ctx)
    }
}

struct Datagram(Bytes, SocketAddr);
impl<'js> IntoJs<'js> for Datagram {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        vec![self.0.into_js(ctx)?, Address(self.1).into_js(ctx)?].into_js(ctx)
    }
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidInput.into()
}
fn literal(host: &str, port: u32) -> io::Result<SocketAddr> {
    let port = u16::try_from(port).map_err(|_| invalid())?;
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(SocketAddr::new(ip, port));
    }
    // Numeric IPv6 scope IDs are supported without a DNS lookup.
    if host.contains(':') {
        return format!("[{host}]:{port}").parse().map_err(|_| invalid());
    }
    Err(invalid())
}

async fn resolve(host: &str, port: u16, family: u32) -> io::Result<SocketAddr> {
    lookup_host((host, port))
        .await?
        .find(|addr| {
            family == 0 || (family == 4 && addr.is_ipv4()) || (family == 6 && addr.is_ipv6())
        })
        .ok_or_else(|| io::ErrorKind::AddrNotAvailable.into())
}

// A resolved destination retains its original checked hostname. Only native
// resolution can construct this handle; callers cannot claim an arbitrary IP
// belongs to an allowed host.
struct ResolvedDestination {
    host: String,
    address: SocketAddr,
}
impl<'js> IntoJs<'js> for ResolvedDestination {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let ip = match self.address {
            SocketAddr::V6(addr) if addr.scope_id() != 0 => {
                format!("{}%{}", addr.ip(), addr.scope_id())
            }
            addr => addr.ip().to_string(),
        };
        let port = u32::from(self.address.port());
        let family = if self.address.is_ipv4() {
            "IPv4"
        } else {
            "IPv6"
        };
        vec![
            ip.into_js(ctx)?,
            port.into_js(ctx)?,
            family.into_js(ctx)?,
            NativeObject::new(ctx, self)?.into_js(ctx)?,
        ]
        .into_js(ctx)
    }
}

#[op]
fn udp_resolve<'js>(ctx: Ctx<'js>, host: String, family: u32, port: u32) -> Result<Promise<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    tuki_core::permissions::check_net(ctx, &host, port, "udp_resolve")?;
    let cache = tuki_core::dns_cache::cache(ctx)?;
    ops::spawn(ctx, async move {
        let result = cache.resolve(&host, port).await.and_then(|addresses| {
            addresses
                .into_iter()
                .find(|addr| {
                    family == 0
                        || (family == 4 && addr.is_ipv4())
                        || (family == 6 && addr.is_ipv6())
                })
                .ok_or_else(|| io::ErrorKind::AddrNotAvailable.into())
        });
        Ok::<_, String>(Outcome(
            result.map(|address| ResolvedDestination { host, address }),
        ))
    })
}

// The parameters mirror the private JavaScript call, which avoids reading an options object.
#[allow(clippy::too_many_arguments)]
#[op]
fn udp_bind<'js>(
    ctx: Ctx<'js>,
    host: String,
    port: u32,
    family: u32,
    reuse_addr: bool,
    reuse_port: bool,
    ipv6_only: bool,
    recv_buffer: u32,
    send_buffer: u32,
) -> Result<Promise<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    tuki_core::permissions::check_net(ctx, &host, port, "udp_bind")?;
    ops::spawn(ctx, async move {
        let result = async {
            let addr = resolve(&host, port, family).await?;
            let socket = Socket::new(Domain::for_address(addr), Type::DGRAM, Some(Protocol::UDP))?;
            socket.set_reuse_address(reuse_addr)?;
            if reuse_port {
                #[cfg(any(
                    target_os = "linux",
                    target_os = "android",
                    target_os = "macos",
                    target_os = "freebsd"
                ))]
                socket.set_reuse_port(true)?;
                #[cfg(not(any(
                    target_os = "linux",
                    target_os = "android",
                    target_os = "macos",
                    target_os = "freebsd"
                )))]
                return Err(io::ErrorKind::Unsupported.into());
            }
            if addr.is_ipv6() {
                socket.set_only_v6(ipv6_only)?;
            }
            if recv_buffer != 0 {
                socket.set_recv_buffer_size(recv_buffer as usize)?;
            }
            if send_buffer != 0 {
                socket.set_send_buffer_size(send_buffer as usize)?;
            }
            socket.bind(&addr.into())?;
            socket.set_nonblocking(true)?;
            UdpSocket::from_std(socket.into()).map(Bound)
        }
        .await;
        Ok::<_, String>(Outcome(result))
    })
}

#[op]
fn udp_connect<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, Handle>,
    host: String,
    port: u32,
    family: u32,
) -> Result<Promise<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    tuki_core::permissions::check_net(ctx, &host, port, "udp_connect")?;
    let cache = tuki_core::dns_cache::cache(ctx)?;
    let (socket, mut closed, referenced) = {
        let h = handle.borrow()?;
        (h.socket()?, h.closed.subscribe(), h.referenced)
    };
    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let result = if *closed.borrow() {
                Ok(None)
            } else {
                tokio::select! {
                    biased;
                    _ = closed.changed() => Ok(None),
                    result = async {
                        let addr = cache.resolve(&host, port).await?.into_iter()
                            .find(|addr| family == 0 || (family == 4 && addr.is_ipv4()) || (family == 6 && addr.is_ipv6()))
                            .ok_or_else(|| io::Error::from(io::ErrorKind::AddrNotAvailable))?;
                        socket.connect(addr).await?;
                        socket.peer_addr().map(|addr| Some(Address(addr)))
                    } => result,
                }
            };
            Ok::<_, String>(Outcome(result))
        },
        referenced,
    )?;
    handle.borrow_mut()?.connect = Some(task);
    Ok(promise)
}

#[op]
fn udp_receive<'js>(ctx: Ctx<'js>, handle: NativeObject<'js, Handle>) -> Result<Promise<'js>> {
    let (socket, mut closed, referenced) = {
        let h = handle.borrow()?;
        (h.socket()?, h.closed.subscribe(), h.referenced)
    };
    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let result = if *closed.borrow() {
                Ok(None)
            } else {
                tokio::select! {
                    biased;
                    _ = closed.changed() => Ok(None),
                    result = async {
                        // One receive consumes exactly one packet, including zero-length packets.
                        // 65536 bytes covers the maximum ordinary IPv4/IPv6 UDP payload.
                        let mut bytes = vec![0; 65536];
                        let (n, from) = socket.recv_from(&mut bytes).await?;
                        bytes.truncate(n);
                        Ok(Some(Datagram(Bytes(bytes), from)))
                    } => result,
                }
            };
            Ok::<_, String>(Outcome(result))
        },
        referenced,
    )?;
    handle.borrow_mut()?.receive = Some(task);
    Ok(promise)
}

#[op]
fn udp_send<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, Handle>,
    bytes: Bytes,
    host: String,
    port: u32,
    resolved: Option<NativeObject<'js, ResolvedDestination>>,
) -> Result<Value<'js>> {
    let resolved = resolved
        .map(|handle| -> Result<_> {
            let destination = handle.borrow()?;
            if u32::from(destination.address.port()) != port {
                return Err(Error::type_error("Mismatched destination port"));
            }
            tuki_core::permissions::check_net(
                ctx,
                &destination.host,
                destination.address.port(),
                "udp_send",
            )?;
            Ok(destination.address)
        })
        .transpose()?;
    if resolved.is_none() && !host.is_empty() {
        let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
        tuki_core::permissions::check_net(ctx, &host, port, "udp_send")?;
    }
    let socket = handle.borrow()?.socket()?;
    let result = if let Some(address) = resolved {
        socket.try_send_to(&bytes.0, address)
    } else if host.is_empty() {
        socket.try_send(&bytes.0)
    } else {
        literal(&host, port).and_then(|addr| socket.try_send_to(&bytes.0, addr))
    };
    let result = match result {
        Ok(n) if n == bytes.0.len() => Ok(true),
        Ok(_) => Err(io::ErrorKind::WriteZero.into()),
        Err(e) if e.kind() == io::ErrorKind::WouldBlock => Ok(false),
        Err(e) => Err(e),
    };
    Outcome(result).into_js(ctx)
}

#[op]
fn udp_writable<'js>(ctx: Ctx<'js>, handle: NativeObject<'js, Handle>) -> Result<Promise<'js>> {
    let (socket, mut closed, referenced) = {
        let h = handle.borrow()?;
        (h.socket()?, h.closed.subscribe(), h.referenced)
    };
    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let result = if *closed.borrow() {
                Ok(false)
            } else {
                tokio::select! {
                    biased;
                    _ = closed.changed() => Ok(false),
                    result = socket.writable() => result.map(|_| true),
                }
            };
            Ok::<_, String>(Outcome(result))
        },
        referenced,
    )?;
    handle.borrow_mut()?.writable = Some(task);
    Ok(promise)
}

#[op]
fn udp_close(ctx: Ctx<'_>, handle: NativeObject<'_, Handle>) -> Result<()> {
    let mut h = handle.borrow_mut()?;
    // An explicit close must settle the pending receive even after unref().
    for task in [h.receive, h.writable, h.connect].into_iter().flatten() {
        ops::set_referenced(ctx, task, true)?;
    }
    h.close();
    Ok(())
}

#[op]
fn udp_ref(ctx: Ctx<'_>, handle: NativeObject<'_, Handle>, referenced: bool) -> Result<()> {
    let mut h = handle.borrow_mut()?;
    h.referenced = referenced;
    for task in [h.receive, h.writable, h.connect].into_iter().flatten() {
        ops::set_referenced(ctx, task, referenced)?;
    }
    Ok(())
}

#[op]
fn udp_address<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, Handle>,
    peer: bool,
) -> Result<Value<'js>> {
    let socket = handle.borrow()?.socket()?;
    Outcome(
        if peer {
            socket.peer_addr()
        } else {
            socket.local_addr()
        }
        .map(Address),
    )
    .into_js(ctx)
}

#[cfg(unix)]
fn disconnect(socket: &UdpSocket) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    // SAFETY: the initialized sockaddr is valid for the duration of connect.
    let mut addr: libc::sockaddr = unsafe { std::mem::zeroed() };
    addr.sa_family = libc::AF_UNSPEC as _;
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    {
        addr.sa_len = std::mem::size_of_val(&addr) as u8;
    }
    loop {
        // SAFETY: addr is initialized and outlives the call.
        let result =
            unsafe { libc::connect(socket.as_raw_fd(), &addr, std::mem::size_of_val(&addr) as _) };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EINTR) => continue,
            // Like libuv, treat these as success: the kernel dissolves the association
            // before rejecting AF_UNSPEC (macOS and the BSDs report EAFNOSUPPORT or EINVAL).
            Some(libc::EAFNOSUPPORT) => return Ok(()),
            #[cfg(any(
                target_os = "macos",
                target_os = "ios",
                target_os = "freebsd",
                target_os = "openbsd",
                target_os = "netbsd",
                target_os = "dragonfly"
            ))]
            Some(libc::EINVAL) => return Ok(()),
            _ => return Err(error),
        }
    }
}

#[cfg(windows)]
fn disconnect(socket: &UdpSocket) -> io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{AF_UNSPEC, SOCKADDR, WSAGetLastError, connect};
    // SAFETY: sockaddr is initialized and remains live through the Winsock call.
    let mut addr: SOCKADDR = unsafe { std::mem::zeroed() };
    addr.sa_family = AF_UNSPEC as _;
    let result = unsafe {
        connect(
            socket.as_raw_socket() as _,
            &addr,
            std::mem::size_of_val(&addr) as i32,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(unsafe { WSAGetLastError() }))
    }
}

#[op]
fn udp_disconnect<'js>(ctx: Ctx<'js>, handle: NativeObject<'js, Handle>) -> Result<Value<'js>> {
    let socket = handle.borrow()?.socket()?;
    Outcome(disconnect(&socket).map(|_| true)).into_js(ctx)
}

#[op]
fn udp_option<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, Handle>,
    option: String,
    value: u32,
) -> Result<Value<'js>> {
    let socket = handle.borrow()?.socket()?;
    let sock = SockRef::from(&*socket);
    let v6 = socket
        .local_addr()
        .map_err(|e| Error::message(e.to_string()))?
        .is_ipv6();
    let result: io::Result<u32> = match option.as_str() {
        "broadcast" => sock.set_broadcast(value != 0).map(|_| value),
        "ttl" if v6 => sock.set_unicast_hops_v6(value).map(|_| value),
        "ttl" => sock.set_ttl_v4(value).map(|_| value),
        "multicastTTL" if v6 => sock.set_multicast_hops_v6(value).map(|_| value),
        "multicastTTL" => sock.set_multicast_ttl_v4(value).map(|_| value),
        "multicastLoopback" if v6 => sock.set_multicast_loop_v6(value != 0).map(|_| value),
        "multicastLoopback" => sock.set_multicast_loop_v4(value != 0).map(|_| value),
        "recvBuffer" => sock.set_recv_buffer_size(value as usize).map(|_| value),
        "sendBuffer" => sock.set_send_buffer_size(value as usize).map(|_| value),
        "getRecvBuffer" => sock.recv_buffer_size().map(|n| n as u32),
        "getSendBuffer" => sock.send_buffer_size().map(|n| n as u32),
        _ => Err(invalid()),
    };
    Outcome(result).into_js(ctx)
}

fn ipv6_interface(value: &str) -> io::Result<u32> {
    if value.is_empty() || value == "::" {
        return Ok(0);
    }
    let index = value.rsplit_once('%').map_or(value, |(_, zone)| zone);
    index.parse().map_err(|_| invalid())
}

#[op(permissions(net))]
fn udp_membership<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, Handle>,
    group: String,
    interface: String,
    source: String,
    join: bool,
) -> Result<Value<'js>> {
    let socket = handle.borrow()?.socket()?;
    let sock = SockRef::from(&*socket);
    let result = (|| -> io::Result<bool> {
        match group.parse::<IpAddr>().map_err(|_| invalid())? {
            IpAddr::V4(group) => {
                let iface = if interface.is_empty() {
                    Ipv4Addr::UNSPECIFIED
                } else {
                    interface.parse().map_err(|_| invalid())?
                };
                if source.is_empty() {
                    if join {
                        sock.join_multicast_v4(&group, &iface)?;
                    } else {
                        sock.leave_multicast_v4(&group, &iface)?;
                    }
                } else {
                    #[cfg(any(
                        target_os = "linux",
                        target_os = "android",
                        target_os = "macos",
                        target_os = "freebsd",
                        windows
                    ))]
                    {
                        let source = source.parse().map_err(|_| invalid())?;
                        if join {
                            sock.join_ssm_v4(&source, &group, &iface)?;
                        } else {
                            sock.leave_ssm_v4(&source, &group, &iface)?;
                        }
                    }
                    #[cfg(not(any(
                        target_os = "linux",
                        target_os = "android",
                        target_os = "macos",
                        target_os = "freebsd",
                        windows
                    )))]
                    return Err(io::ErrorKind::Unsupported.into());
                }
            }
            IpAddr::V6(group) => {
                if !source.is_empty() {
                    return Err(io::ErrorKind::Unsupported.into());
                }
                let iface = ipv6_interface(&interface)?;
                if join {
                    sock.join_multicast_v6(&group, iface)?;
                } else {
                    sock.leave_multicast_v6(&group, iface)?;
                }
            }
        }
        Ok(true)
    })();
    Outcome(result).into_js(ctx)
}

#[op]
fn udp_interface<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, Handle>,
    interface: String,
) -> Result<Value<'js>> {
    let socket = handle.borrow()?.socket()?;
    let sock = SockRef::from(&*socket);
    let result = (|| -> io::Result<bool> {
        if socket.local_addr()?.is_ipv6() {
            sock.set_multicast_if_v6(ipv6_interface(&interface)?)?;
        } else {
            sock.set_multicast_if_v4(&interface.parse().map_err(|_| invalid())?)?;
        }
        Ok(true)
    })();
    Outcome(result).into_js(ctx)
}

extension! {
    name = "udp",
    dependencies = ["encoding"],
    grants = ["node-dgram"],
    ops = [udp_resolve, udp_bind, udp_connect, udp_receive, udp_send, udp_writable,
        udp_close, udp_ref, udp_address, udp_disconnect, udp_option, udp_membership, udp_interface],
    modules = {
        tuki {
            Strict "udp" => ts("mod.ts"),
            Private "udp/private" => ts("private.ts"),
        }
    },
}
