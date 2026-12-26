//! Exchange delivery and connection supervision. No engine values cross threads.
use std::{
    convert::Infallible,
    net::{SocketAddr, TcpListener as StdListener},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use crate::body::{IncomingSource, OutgoingBody, RequestCompletion, RequestLifetime};
use crate::credit::{Credit, CreditGuard};
use base64::{Engine, engine::general_purpose::STANDARD};
use hyper::{
    Request, Response, StatusCode,
    body::{Body, Incoming},
    header::{HeaderMap, HeaderName, HeaderValue},
    service::service_fn,
};
use hyper_util::{
    rt::{TokioExecutor, TokioIo, TokioTimer},
    server::conn::auto,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::{TcpListener, TcpStream},
    runtime::{Handle, RuntimeFlavor},
    sync::{Mutex, mpsc, oneshot, watch},
    task::JoinSet,
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{handshake::server::create_response_with_body, protocol::Role},
};
use tokio_util::task::AbortOnDropHandle;
use tuki_core::{
    op, ops,
    scheduling::TaskId,
    state,
    values::{
        Array, Ctx, Error, FromJs, Function, IntoJs, NativeObject, Promise, Result, Value, Values,
    },
};
use tuki_fetch::websocket;
use tuki_streams::native::{readable_handle, writable_handle};

struct Shared {
    tls: Option<tuki_tls::Config>,
    tls_timeout: u32,
    version: u32,
    shutdown: watch::Sender<u8>,
    pending: Arc<AtomicUsize>,
}

pub struct ServerHandle {
    shared: Arc<Shared>,
    listener: Option<StdListener>,
    tx: Option<mpsc::Sender<Exchange>>,
    rx: Arc<Mutex<mpsc::Receiver<Exchange>>>,
    max_connections: usize,
    referenced: bool,
    run_id: Option<TaskId>,
    next_id: Option<TaskId>,
}

pub struct Ticket {
    reply: Option<oneshot::Sender<Response<OutgoingBody>>>,
    done: Arc<RequestCompletion>,
    head: bool,
    // Only the Fetch-based server needs lazy metadata. The Node HTTP/2
    // adapter continues to receive its existing eager exchange tuple.
    metadata: Option<RequestMetadata>,
    upgrade: Option<Upgrade>,
}

struct Upgrade {
    on_upgrade: hyper::upgrade::OnUpgrade,
    response: Response<OutgoingBody>,
    protocols: Vec<String>,
    finished: mpsc::UnboundedSender<oneshot::Receiver<()>>,
    shutdown: watch::Receiver<u8>,
}

struct RequestMetadata {
    headers: HeaderMap,
    peer: SocketAddr,
}

struct Exchange {
    request: Request<Incoming>,
    peer: SocketAddr,
    url: String,
    ticket: Ticket,
}

/// The most exchanges that can wait in `server_next`'s queue before connections stop
/// reading requests.
const QUEUE_LIMIT: usize = 64;

/// How connection tasks hand exchanges to JavaScript.
#[derive(Clone)]
enum Delivery {
    /// The queue that `server_next` reads. The Node HTTP/2 adapter uses it.
    Queue(mpsc::Sender<Exchange>),
    /// The fetch server's event source, which runs its callback for each exchange.
    Events(Arc<EventDelivery>),
}

struct EventDelivery {
    events: ops::EventSender<FetchExchange>,
    credit: Arc<Credit>,
    // The source's future waits for this channel to close, so the source ends once
    // the supervisor and every connection have dropped their delivery.
    _open: mpsc::Sender<()>,
}

impl Delivery {
    /// Hand an exchange to JavaScript. Returns false if it can no longer be delivered.
    async fn send(&self, exchange: Exchange) -> bool {
        match self {
            Self::Queue(tx) => tx.send(exchange).await.is_ok(),
            Self::Events(delivery) => {
                // Events go straight into the event loop's unbounded completion queue. Credit
                // bounds how many wait there, as the queue's capacity does.
                if !delivery.events.is_open() {
                    return false;
                }
                let credit = delivery.credit.acquire().await;
                delivery.events.send(FetchExchange {
                    exchange,
                    _credit: credit,
                })
            }
        }
    }
}

fn response(status: StatusCode) -> Response<OutgoingBody> {
    let mut response = Response::new(OutgoingBody::empty());
    *response.status_mut() = status;
    response
}

/// The origin parsed for the last request on a connection, keyed by its Host header.
/// Clients send the same Host header on every request of a connection, so most requests
/// reuse the origin instead of parsing a complete URL.
#[derive(Default)]
struct OriginCache(StdMutex<Option<(HeaderValue, String)>>);

impl OriginCache {
    fn url(&self, host: &HeaderValue, target: &str) -> Option<String> {
        let cached = self.0.lock().ok()?;
        let (cached_host, origin) = cached.as_ref()?;
        if cached_host != host {
            return None;
        }
        let mut url = String::with_capacity(origin.len() + target.len());
        url.push_str(origin);
        url.push_str(target);
        Some(url)
    }

    fn set(&self, host: &HeaderValue, origin: &str) {
        if let Ok(mut cached) = self.0.lock() {
            *cached = Some((host.clone(), origin.to_owned()));
        }
    }
}

/// Whether the URL parser keeps a request target that starts with `/` unchanged. The
/// accepted characters are ASCII and outside every percent-encode set of the path and
/// query. A segment that starts with a dot and a percent sign in the path are rejected,
/// because they may form a dot segment that the parser removes.
fn is_plain_target(target: &[u8]) -> bool {
    let mut in_query = false;
    let mut previous = 0;

    for &byte in target {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' => {}
            b'-' | b'_' | b'~' | b'!' | b'$' | b'&' | b'(' | b')' | b'*' | b'+' | b',' => {}
            b';' | b'=' | b':' | b'@' | b'/' => {}
            b'.' if in_query || previous != b'/' => {}
            b'%' if in_query => {}
            b'?' => in_query = true,
            _ => return false,
        }
        previous = byte;
    }

    true
}

fn request_url(
    request: &Request<Incoming>,
    local: SocketAddr,
    secure: bool,
    origins: &OriginCache,
) -> Option<String> {
    let path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str())
        .unwrap_or("/");
    if !path.starts_with('/') {
        return None;
    }
    let host = request.headers().get("host");
    if let Some(host) = host
        && is_plain_target(path.as_bytes())
        && let Some(url) = origins.url(host, path)
    {
        return Some(url);
    }
    let authority = match host {
        Some(value) => value
            .to_str()
            .ok()?
            .parse::<http::uri::Authority>()
            .ok()?
            .to_string(),
        None => request
            .uri()
            .authority()
            .map(ToString::to_string)
            .unwrap_or_else(|| local.to_string()),
    };
    if authority.contains('@') {
        return None;
    }
    let url = url::Url::parse(&format!(
        "{}://{authority}{path}",
        if secure { "https" } else { "http" }
    ))
    .ok()?;
    if url.host().is_none() || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    // The origin may be reused only if the whole authority ended up in it.
    if let Some(host) = host
        && &url[url::Position::BeforePath..] == path
    {
        origins.set(host, &url[..url::Position::BeforePath]);
    }
    Some(url.into())
}

async fn dispatch(
    mut request: Request<Incoming>,
    url: Option<String>,
    peer: SocketAddr,
    delivery: Delivery,
    pending: Arc<AtomicUsize>,
    upgrade_connection: Option<(
        mpsc::UnboundedSender<oneshot::Receiver<()>>,
        watch::Receiver<u8>,
    )>,
) -> std::result::Result<Response<OutgoingBody>, Infallible> {
    if request.method() == hyper::Method::CONNECT {
        return Ok(response(StatusCode::NOT_IMPLEMENTED));
    }
    let Some(url) = url else {
        return Ok(response(StatusCode::BAD_REQUEST));
    };
    let upgrade = upgrade_connection
        .and_then(|(finished, shutdown)| prepare_upgrade(&mut request, finished, shutdown));
    let head = request.method() == hyper::Method::HEAD;
    let (lifetime, done) = RequestLifetime::new(pending);
    let (reply, receive) = oneshot::channel();
    let exchange = Exchange {
        request,
        peer,
        url,
        ticket: Ticket {
            reply: Some(reply),
            done,
            head,
            metadata: None,
            upgrade,
        },
    };
    if !delivery.send(exchange).await {
        return Ok(response(StatusCode::SERVICE_UNAVAILABLE));
    }
    let mut result = receive
        .await
        .unwrap_or_else(|_| response(StatusCode::INTERNAL_SERVER_ERROR));
    result.body_mut().attach(lifetime);
    Ok(result)
}

// Validate the original wire headers, not the mutable JS Request headers.
fn prepare_upgrade(
    request: &mut Request<Incoming>,
    finished: mpsc::UnboundedSender<oneshot::Receiver<()>>,
    shutdown: watch::Receiver<u8>,
) -> Option<Upgrade> {
    if request.version() != http::Version::HTTP_11 || !request.body().is_end_stream() {
        return None;
    }
    let headers = request.headers();
    if headers.get_all("sec-websocket-key").iter().count() != 1
        || headers.get_all("sec-websocket-version").iter().count() != 1
        || STANDARD
            .decode(headers.get("sec-websocket-key")?.as_bytes())
            .ok()?
            .len()
            != 16
    {
        return None;
    }
    let response = create_response_with_body(request, OutgoingBody::empty).ok()?;
    let mut protocols = Vec::new();
    for value in headers.get_all("sec-websocket-protocol") {
        for protocol in value.to_str().ok()?.split(',').map(str::trim) {
            if protocol.is_empty() || protocols.iter().any(|value| value == protocol) {
                return None;
            }
            protocols.push(protocol.to_owned());
        }
    }
    Some(Upgrade {
        on_upgrade: hyper::upgrade::on(request),
        response,
        protocols,
        finished,
        shutdown,
    })
}

trait HttpIo: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> HttpIo for T {}

async fn connection(
    socket: TcpStream,
    peer: SocketAddr,
    local: SocketAddr,
    delivery: Delivery,
    shared: Arc<Shared>,
    mut shutdown: watch::Receiver<u8>,
) {
    let secure = shared.tls.is_some();
    let mut version = shared.version;
    let socket: Box<dyn HttpIo> = if let Some(config) = shared.tls.clone() {
        if *shutdown.borrow() != 0 {
            return;
        }
        let stream = tokio::select! {
            biased;
            _ = shutdown.changed() => return,
            result = tuki_tls::handshake(socket, config, String::new(), shared.tls_timeout) => match result {
                Ok(stream) => stream,
                Err(_) => return,
            },
        };
        let h2 = stream.get_ref().1.alpn_protocol() == Some(b"h2");
        if version == 2 && !h2 {
            return;
        }
        version = if h2 { 2 } else { 1 };
        Box::new(stream)
    } else {
        Box::new(socket)
    };
    let pending = shared.pending.clone();
    let origins = OriginCache::default();
    let (finished, mut upgraded) = mpsc::unbounded_channel();
    let upgrade_shutdown = shutdown.clone();
    let service = service_fn(move |request| {
        // The URL is built before the future, so the cache is never borrowed across an await.
        let url = request_url(&request, local, secure, &origins);
        let upgrade = if request.headers().contains_key("sec-websocket-key")
            && matches!(&delivery, Delivery::Events(_))
        {
            Some((finished.clone(), upgrade_shutdown.clone()))
        } else {
            None
        };
        dispatch(
            request,
            url,
            peer,
            delivery.clone(),
            pending.clone(),
            upgrade,
        )
    });
    let mut builder = auto::Builder::new(TokioExecutor::new());
    builder
        .http1()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(10));
    builder.http2().max_concurrent_streams(128);
    let builder = match version {
        1 => builder.http1_only(),
        2 => builder.http2_only(),
        _ => builder,
    };
    let connection = builder.serve_connection_with_upgrades(TokioIo::new(socket), service);
    tokio::pin!(connection);
    let mut draining = false;
    loop {
        let mode = *shutdown.borrow_and_update();
        if mode == 2 {
            return;
        }
        if mode == 1 && !draining {
            draining = true;
            connection.as_mut().graceful_shutdown();
        }
        tokio::select! {
            _ = &mut connection => {
                // Count an upgraded connection against the original connection limit until
                // its WebSocket closes. A forced shutdown also cancels its event source.
                if let Ok(finished) = upgraded.try_recv() {
                    tokio::select! {
                        _ = finished => {},
                        _ = shutdown.wait_for(|mode| *mode == 2) => {},
                    }
                }
                return;
            },
            changed = shutdown.changed() => if changed.is_err() { return; },
        }
    }
}

async fn supervise(
    listener: StdListener,
    delivery: Delivery,
    shared: Arc<Shared>,
    max_connections: usize,
) -> std::result::Result<(), String> {
    let listener = TcpListener::from_std(listener).map_err(|error| error.to_string())?;
    let local = listener.local_addr().map_err(|error| error.to_string())?;
    let mut shutdown = shared.shutdown.subscribe();
    let mut connections = JoinSet::new();
    while *shutdown.borrow_and_update() == 0 {
        tokio::select! {
            biased;
            changed = shutdown.changed() => if changed.is_err() { break; },
            _ = connections.join_next(), if !connections.is_empty() => {},
            incoming = listener.accept(), if connections.len() < max_connections => {
                let (socket, peer) = incoming.map_err(|error| error.to_string())?;
                let _ = socket.set_nodelay(true);
                connections.spawn(connection(socket, peer, local, delivery.clone(), shared.clone(), shared.shutdown.subscribe()));
            }
        }
    }
    drop(listener);
    drop(delivery);
    // JoinSet aborts every child if the owning runtime cancels this future.
    while !connections.is_empty() {
        if *shutdown.borrow_and_update() == 2 {
            connections.abort_all();
        }
        tokio::select! {
            _ = connections.join_next() => {},
            _ = shutdown.changed() => {},
        }
    }
    Ok(())
}

#[op]
pub fn server_bind<'js>(
    ctx: Ctx<'js>,
    hostname: String,
    port: u32,
    max_connections: u32,
    tls: Option<NativeObject<'js, tuki_tls::Config>>,
    tls_timeout: u32,
    version: u32,
) -> Result<Value<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    if max_connections == 0 {
        return Err(Error::range_error("maxConnections must be positive"));
    }
    if version > 2 {
        return Err(Error::range_error("Invalid HTTP version"));
    }
    let tls = if let Some(handle) = tls {
        let config = handle.borrow()?.clone();
        config.server()?;
        Some(config)
    } else {
        None
    };
    tuki_core::permissions::check_net(ctx, &hostname, port, "server_bind")?;
    let listener = StdListener::bind((hostname.as_str(), port))
        .map_err(|error| Error::message(error.to_string()))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| Error::message(error.to_string()))?;
    let local = listener
        .local_addr()
        .map_err(|error| Error::message(error.to_string()))?;
    let (shutdown, _) = watch::channel(0);
    let (tx, rx) = mpsc::channel(QUEUE_LIMIT);
    let handle = NativeObject::new(
        ctx,
        ServerHandle {
            shared: Arc::new(Shared {
                tls,
                tls_timeout,
                version,
                shutdown,
                pending: Arc::new(AtomicUsize::new(0)),
            }),
            listener: Some(listener),
            tx: Some(tx),
            rx: Arc::new(Mutex::new(rx)),
            max_connections: max_connections as usize,
            referenced: true,
            run_id: None,
            next_id: None,
        },
    )?;
    vec![
        handle.into_js(ctx)?,
        local.ip().to_string().into_js(ctx)?,
        (local.port() as u32).into_js(ctx)?,
    ]
    .into_js(ctx)
}

// Socket I/O and HTTP parsing are a large share of every exchange. On a single-threaded
// host runtime they would compete with JavaScript for the VM thread, so servers run their
// connections on a separate runtime instead. Exchanges still reach JavaScript only through
// the bounded delivery. JavaScript dispatch stays the bottleneck with one I/O thread.
const IO_WORKER_THREADS: usize = 1;

struct IoRuntime(Option<tokio::runtime::Runtime>);

impl Drop for IoRuntime {
    fn drop(&mut self) {
        // The owning runtime may drop its state inside the host runtime, where a blocking
        // shutdown panics. Connection tasks hold no engine values and need no cleanup.
        if let Some(runtime) = self.0.take() {
            runtime.shutdown_background();
        }
    }
}

/// The runtime for connection tasks: the host runtime when it already has worker
/// threads, otherwise one I/O runtime per Tuki runtime, created by its first server.
fn io_handle(ctx: Ctx<'_>) -> Result<Handle> {
    let host = Handle::try_current().map_err(|_| Error::message("No active Tokio runtime"))?;

    if host.runtime_flavor() != RuntimeFlavor::CurrentThread {
        return Ok(host);
    }

    state::with_state(ctx, |state| {
        if let Ok(runtime) = state.get::<IoRuntime>()
            && let Some(runtime) = &runtime.0
        {
            return Ok(runtime.handle().clone());
        }

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(IO_WORKER_THREADS)
            .thread_name("tuki-http")
            .enable_all()
            .build()
            .map_err(|error| Error::message(format!("Failed to start HTTP I/O: {error}")))?;
        let handle = runtime.handle().clone();

        state.insert(IoRuntime(Some(runtime)))?;

        Ok(handle)
    })
}

/// Start accepting connections. With a callback, each exchange runs it as an event and
/// `server_next` receives nothing. Without one, exchanges wait for `server_next`.
#[op]
pub fn server_run<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, ServerHandle>,
    on_exchange: Option<Function<'js>>,
) -> Result<Promise<'js>> {
    let io = io_handle(ctx)?;
    let (listener, tx, shared, max, referenced) = {
        let mut handle = handle.borrow_mut()?;
        let listener = handle
            .listener
            .take()
            .ok_or_else(|| Error::message("Server already started"))?;
        let tx = handle
            .tx
            .take()
            .ok_or_else(|| Error::message("Server already started"))?;
        (
            listener,
            tx,
            handle.shared.clone(),
            handle.max_connections,
            handle.referenced,
        )
    };
    let delivery = match on_exchange {
        Some(callback) => {
            drop(tx);
            Delivery::Events(open_events(ctx, &handle, callback, referenced, max)?)
        }
        None => Delivery::Queue(tx),
    };
    // The listener registers with the runtime that first polls it, so the whole accept
    // loop runs there. Cancelling the host operation aborts the loop and its connections.
    let supervisor = AbortOnDropHandle::new(io.spawn(supervise(listener, delivery, shared, max)));
    let run = async move {
        match supervisor.await {
            Ok(result) => result,
            Err(error) => Err(error.to_string()),
        }
    };
    let (promise, id) = ops::spawn_tracked(ctx, run, referenced)?;
    handle.borrow_mut()?.run_id = Some(id);
    Ok(promise)
}

/// Open the event source that delivers exchanges to `callback`. Connection tasks send
/// events from the I/O runtime directly, so no host task has to wait for them.
fn open_events<'js>(
    ctx: Ctx<'js>,
    handle: &NativeObject<'js, ServerHandle>,
    callback: Function<'js>,
    referenced: bool,
    max_connections: usize,
) -> Result<Arc<EventDelivery>> {
    let (open, mut closed) = mpsc::channel::<()>(1);
    let mut delivery = None;
    let id = ops::spawn_source(ctx, callback, referenced, |events| {
        delivery = Some(Arc::new(EventDelivery {
            events,
            // An HTTP/1 connection dispatches one request at a time, so this allows one
            // waiting exchange per connection. A smaller limit makes connections queue
            // for credit while the runtime has capacity, which raises tail latency.
            credit: Credit::new(max_connections),
            _open: open,
        }));
        async move {
            let _ = closed.recv().await;
        }
    })?;
    handle.borrow_mut()?.next_id = Some(id);
    delivery.ok_or_else(|| Error::message("Failed to open the exchange source"))
}

fn request_header_arrays(headers: &HeaderMap) -> (Vec<String>, Vec<String>) {
    let mut names = Vec::with_capacity(headers.len());
    let mut values = Vec::with_capacity(headers.len());
    for (name, value) in headers {
        names.push(name.as_str().to_owned());
        values.push(
            value
                .as_bytes()
                .iter()
                .map(|byte| char::from(*byte))
                .collect::<String>(),
        );
    }
    (names, values)
}

impl<'js> IntoJs<'js> for Exchange {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let Exchange {
            request,
            peer,
            url,
            ticket,
        } = self;
        let (parts, incoming) = request.into_parts();
        let (names, values) = request_header_arrays(&parts.headers);
        let version = match parts.version {
            http::Version::HTTP_2 => 2,
            _ => 1,
        };
        let body = if parts.method == hyper::Method::GET
            || parts.method == hyper::Method::HEAD
            || incoming.is_end_stream()
        {
            ctx.null()
        } else {
            readable_handle(ctx, IncomingSource(incoming))?
        };
        vec![
            NativeObject::new(ctx, ticket)?.into_js(ctx)?,
            parts.method.as_str().into_js(ctx)?,
            url.into_js(ctx)?,
            names.into_js(ctx)?,
            values.into_js(ctx)?,
            body,
            peer.ip().to_string().into_js(ctx)?,
            (peer.port() as u32).into_js(ctx)?,
            (if peer.is_ipv4() { "IPv4" } else { "IPv6" }).into_js(ctx)?,
            (version as u32).into_js(ctx)?,
        ]
        .into_js(ctx)
    }
}

// The native HTTP handler often does not inspect headers or the peer address.
// Move those into the ticket rather than allocating JS strings and arrays.
struct FetchExchange {
    exchange: Exchange,
    // Released once JavaScript receives the exchange, or when the event is discarded.
    _credit: CreditGuard,
}

impl<'js> IntoJs<'js> for FetchExchange {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let Exchange {
            request,
            peer,
            url,
            mut ticket,
        } = self.exchange;
        let (parts, incoming) = request.into_parts();
        let body = if parts.method == hyper::Method::GET
            || parts.method == hyper::Method::HEAD
            || incoming.is_end_stream()
        {
            ctx.null()
        } else {
            readable_handle(ctx, IncomingSource(incoming))?
        };
        ticket.metadata = Some(RequestMetadata {
            headers: parts.headers,
            peer,
        });
        let exchange = Values::with_capacity(ctx, 4);
        exchange.append(NativeObject::new(ctx, ticket)?)?;
        exchange.append(parts.method.as_str())?;
        exchange.append(url)?;
        exchange.push(body)?;
        Ok(Array::from_values(ctx, &exchange)?.as_value())
    }
}

#[op]
pub fn request_headers<'js>(
    ctx: Ctx<'js>,
    ticket: NativeObject<'js, Ticket>,
) -> Result<Value<'js>> {
    let mut ticket = ticket.borrow_mut()?;
    let metadata = ticket
        .metadata
        .as_mut()
        .ok_or_else(|| Error::message("Missing request metadata"))?;
    let (names, values) = request_header_arrays(&metadata.headers);
    let result = vec![names.into_js(ctx)?, values.into_js(ctx)?].into_js(ctx)?;
    // The JS Request caches its Headers object. Release the native copy.
    metadata.headers = HeaderMap::new();
    Ok(result)
}

#[op]
pub fn request_peer<'js>(ctx: Ctx<'js>, ticket: NativeObject<'js, Ticket>) -> Result<Value<'js>> {
    let peer = ticket
        .borrow()?
        .metadata
        .as_ref()
        .ok_or_else(|| Error::message("Missing request metadata"))?
        .peer;
    vec![
        peer.ip().to_string().into_js(ctx)?,
        (peer.port() as u32).into_js(ctx)?,
        (if peer.is_ipv4() { "IPv4" } else { "IPv6" }).into_js(ctx)?,
    ]
    .into_js(ctx)
}

#[op]
pub fn server_next<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, ServerHandle>,
) -> Result<Promise<'js>> {
    let (rx, referenced) = {
        let handle = handle.borrow()?;
        (handle.rx.clone(), handle.referenced)
    };
    let (promise, id) = ops::spawn_tracked(
        ctx,
        async move {
            let exchange = rx.lock().await.recv().await;
            Ok::<_, String>(exchange)
        },
        referenced,
    )?;
    handle.borrow_mut()?.next_id = Some(id);
    Ok(promise)
}

#[op]
pub fn server_stop(handle: NativeObject<'_, ServerHandle>, force: bool) -> Result<()> {
    let handle = handle.borrow()?;
    handle.shared.shutdown.send_modify(|mode| {
        *mode = (*mode).max(if force { 2 } else { 1 });
    });
    Ok(())
}

#[op]
pub fn server_ref(
    ctx: Ctx<'_>,
    handle: NativeObject<'_, ServerHandle>,
    referenced: bool,
) -> Result<()> {
    let (run, next) = {
        let mut handle = handle.borrow_mut()?;
        handle.referenced = referenced;
        (handle.run_id, handle.next_id)
    };
    for id in [run, next].into_iter().flatten() {
        ops::set_referenced(ctx, id, referenced)?;
    }
    Ok(())
}

#[op]
pub fn server_pending(handle: NativeObject<'_, ServerHandle>) -> Result<f64> {
    Ok(handle.borrow()?.shared.pending.load(Ordering::Relaxed) as f64)
}

#[op]
pub fn request_status(ticket: NativeObject<'_, Ticket>) -> Result<Option<bool>> {
    Ok(ticket.borrow()?.done.status())
}

#[op]
pub fn request_done<'js>(ctx: Ctx<'js>, ticket: NativeObject<'js, Ticket>) -> Result<Promise<'js>> {
    let done = ticket.borrow()?.done.clone();
    let (promise, _) = ops::spawn_tracked(
        ctx,
        async move { Ok::<bool, String>(done.wait().await) },
        false,
    )?;
    Ok(promise)
}

fn response_headers(names: Vec<String>, values: Vec<String>) -> Result<HeaderMap> {
    if names.len() != values.len() {
        return Err(Error::type_error("Invalid response headers"));
    }
    let mut result = HeaderMap::with_capacity(names.len());
    for (name, value) in names.into_iter().zip(values) {
        let name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|e| Error::type_error(e.to_string()))?;
        // Hyper decides connection framing. Do not forward conflicting hop-by-hop headers.
        if matches!(
            name.as_str(),
            "transfer-encoding"
                | "connection"
                | "keep-alive"
                | "upgrade"
                | "trailer"
                | "proxy-connection"
        ) {
            continue;
        }
        result.append(name, header_value(value)?);
    }
    Ok(result)
}

/// Converts a ByteString, whose code points are bytes. An ASCII string already holds
/// those bytes, so the value takes its buffer without a copy.
fn header_value(value: String) -> Result<HeaderValue> {
    let bytes = if value.is_ascii() {
        value.into_bytes()
    } else {
        value
            .chars()
            .map(|c| {
                u8::try_from(c as u32).map_err(|_| Error::type_error("Invalid header ByteString"))
            })
            .collect::<Result<Vec<_>>>()?
    };
    HeaderValue::from_maybe_shared(hyper::body::Bytes::from(bytes))
        .map_err(|e| Error::type_error(e.to_string()))
}

#[op]
pub fn server_upgrade<'js>(
    ctx: Ctx<'js>,
    ticket: NativeObject<'js, Ticket>,
    callback: Function<'js>,
    names: Vec<String>,
    values: Vec<String>,
    settings: Vec<u32>,
) -> Result<Option<NativeObject<'js, websocket::Socket>>> {
    let [max_payload_length, backpressure_limit, idle_timeout, flags] = settings.as_slice() else {
        return Err(Error::type_error("Invalid WebSocket settings"));
    };
    let (max_payload_length, backpressure_limit, idle_timeout, flags) = (
        *max_payload_length,
        *backpressure_limit,
        *idle_timeout,
        *flags,
    );
    if idle_timeout > 960 || flags & !31 != 0 {
        return Err(Error::range_error("Invalid WebSocket settings"));
    }
    // The ticket is single-use. Failed handshakes leave the HTTP response available.
    let mut ticket = ticket.borrow_mut()?;
    if ticket.reply.is_none() || ticket.reply.as_ref().is_some_and(|reply| reply.is_closed()) {
        return Ok(None);
    }
    let Some(upgrade) = ticket.upgrade.as_ref() else {
        return Ok(None);
    };
    let mut headers = response_headers(names, values)?;
    for forbidden in [
        "sec-websocket-accept",
        "sec-websocket-extensions",
        "sec-websocket-version",
        "content-length",
    ] {
        if headers.contains_key(forbidden) {
            return Err(Error::type_error("Invalid WebSocket response header"));
        }
    }
    let protocol = headers
        .get("sec-websocket-protocol")
        .map(|value| value.to_str().map(str::to_owned))
        .transpose()
        .map_err(|e| Error::type_error(e.to_string()))?
        .unwrap_or_default();
    if headers.get_all("sec-websocket-protocol").iter().count() > 1
        || headers.contains_key("sec-websocket-protocol") && !upgrade.protocols.contains(&protocol)
    {
        return Err(Error::type_error("WebSocket protocol was not offered"));
    }
    let Some(mut upgrade) = ticket.upgrade.take() else {
        return Ok(None);
    };
    let (done, finished) = oneshot::channel();
    if upgrade.finished.send(finished).is_err() {
        return Ok(None);
    }
    upgrade.response.headers_mut().extend(headers.drain());
    let mut shutdown = upgrade.shutdown;
    let options = websocket::SocketOptions {
        max_payload_length: max_payload_length as usize,
        backpressure_limit: backpressure_limit as usize,
        idle_timeout: Duration::from_secs(u64::from(idle_timeout)),
        send_pings: flags & 1 != 0,
        close_on_backpressure_limit: flags & 2 != 0,
        notify_ping: flags & 4 != 0,
        notify_pong: flags & 8 != 0,
        notify_drain: flags & 16 != 0,
        server: true,
    };
    let socket = websocket::start(
        ctx,
        callback,
        false,
        options,
        async move {
            let io = upgrade
                .on_upgrade
                .await
                .map_err(|error| error.to_string())?;
            let stream = WebSocketStream::from_raw_socket(
                TokioIo::new(io),
                Role::Server,
                Some(options.config()),
            )
            .await;
            Ok((stream, protocol))
        },
        async move {
            // Hold the completion sender through the entire socket lifetime.
            let _done = done;
            let _ = shutdown.wait_for(|mode| *mode == 2).await;
        },
    )?;
    let reply = ticket
        .reply
        .take()
        .ok_or_else(|| Error::message("Response already sent"))?;
    if reply.send(upgrade.response).is_err() {
        return Ok(None);
    }
    Ok(Some(socket))
}

#[op]
pub fn server_respond<'js>(
    ctx: Ctx<'js>,
    ticket: NativeObject<'js, Ticket>,
    status: u32,
    names: Vec<String>,
    values: Vec<String>,
    has_body: bool,
    fixed: Option<Value<'js>>,
) -> Result<Value<'js>> {
    // Encode text once in Rust. Returning an encoded JS array first would copy
    // the same bytes back across the native boundary before Hyper can own them.
    let fixed = fixed
        .map(|value| {
            if let Some(text) = value.as_string() {
                Ok(tuki_streams::native::Bytes::from(text.into_bytes()))
            } else {
                tuki_core::bytes::Bytes::from_js(ctx, value)
                    .map(|bytes| tuki_streams::native::Bytes::from(bytes.0))
            }
        })
        .transpose()?;
    let status = u16::try_from(status)
        .ok()
        .and_then(|status| StatusCode::from_u16(status).ok())
        .filter(|status| status.as_u16() >= 200 && status.as_u16() <= 599)
        .ok_or_else(|| Error::type_error("Invalid HTTP response status"))?;
    let mut headers = response_headers(names, values)?;
    let head = ticket.borrow()?.head;
    // Hyper enforces a declared length, including closing truncated response streams.
    if let Some(length) = headers.get("content-length") {
        let value = length.as_bytes();
        if value.is_empty()
            || !value.iter().all(u8::is_ascii_digit)
            || length
                .to_str()
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .is_none()
        {
            return Err(Error::type_error("Invalid response Content-Length"));
        }
    }
    if status == StatusCode::NO_CONTENT {
        headers.remove("content-length");
    }
    let (body, sink) = if has_body && !head && !matches!(status.as_u16(), 204 | 205 | 304) {
        if let Some(bytes) = fixed {
            (OutgoingBody::full(bytes), None)
        } else {
            let (body, sink) = OutgoingBody::channel();
            (body, Some(sink))
        }
    } else {
        (OutgoingBody::empty(), None)
    };
    let handle = match sink {
        Some(sink) => writable_handle(ctx, sink)?,
        None => ctx.null(),
    };
    let mut response = Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    let reply = ticket
        .borrow_mut()?
        .reply
        .take()
        .ok_or_else(|| Error::message("Response already sent"))?;
    reply
        .send(response)
        .map_err(|_| Error::message("Client disconnected"))?;
    Ok(handle)
}

#[op]
pub fn request_fail(ticket: NativeObject<'_, Ticket>) -> Result<()> {
    if let Some(reply) = ticket.borrow_mut()?.reply.take() {
        let _ = reply.send(response(StatusCode::INTERNAL_SERVER_ERROR));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::is_plain_target;

    fn parsed(target: &str) -> String {
        url::Url::parse(&format!("http://example.com{target}"))
            .map(String::from)
            .unwrap_or_default()
    }

    #[test]
    fn plain_targets_are_kept_by_the_url_parser() {
        let plain = [
            "/",
            "//",
            "/index.html",
            "/a/b.c/d.",
            "/search?q=a+b&lang=en",
            "/encoded?name=%41%2e%2E",
            "/query?a=/./b/../c",
            "/query??x",
            "/empty?",
            "/user@host:8080/path;param=1",
            "/!$&()*+,;=:@-_~",
        ];
        for target in plain {
            assert!(is_plain_target(target.as_bytes()), "{target}");
            assert_eq!(parsed(target), format!("http://example.com{target}"));
        }
    }

    #[test]
    fn targets_that_the_url_parser_changes_are_not_plain() {
        let changed = [
            "/./a",
            "/a/../b",
            "/a/.",
            "/%2e/a",
            "/a/%2E%2E/b",
            "/a b",
            "/a\\b",
            "/a#b",
            "/\"quote\"",
            "/q?it's",
            "/a`b",
            "/{a}",
            "/a<b>",
            "/caf\u{e9}",
            "/a\tb",
        ];
        for target in changed {
            assert!(!is_plain_target(target.as_bytes()), "{target}");
        }
    }

    #[test]
    fn generated_plain_targets_match_the_url_parser() {
        let alphabet = b"aZ09-._~!$&'()*+,;=:@/?%#\\ \"<>`{}[]^|";
        let mut seed: u32 = 0x2545_f491;
        let mut target = Vec::new();

        for _ in 0..20_000 {
            target.clear();
            target.push(b'/');
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let length = (seed >> 16) % 12;
            for _ in 0..length {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                target.push(alphabet[(seed >> 16) as usize % alphabet.len()]);
            }
            if !is_plain_target(&target) {
                continue;
            }
            let text = std::str::from_utf8(&target).unwrap_or_default();
            assert_eq!(parsed(text), format!("http://example.com{text}"), "{text}");
        }
    }
}
