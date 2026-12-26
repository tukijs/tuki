//! Shared RFC 6455 transport for the WebSocket client and the HTTP server.
use std::{
    future::Future,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch},
    time::{Instant, timeout},
};
use tokio_tungstenite::{
    Connector, WebSocketStream, connect_async_tls_with_config,
    tungstenite::{
        self, Message,
        client::IntoClientRequest,
        protocol::{CloseFrame, WebSocketConfig, frame::coding::CloseCode},
    },
};
use tuki_core::{
    bytes::Bytes,
    op, ops,
    values::{Ctx, Error, Function, IntoJs, NativeObject, Result, Value},
};

const MAX_MESSAGE: usize = 16 * 1024 * 1024;
const MAX_QUEUED: usize = 16 * 1024 * 1024;
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
pub struct SocketOptions {
    pub max_payload_length: usize,
    pub backpressure_limit: usize,
    pub close_on_backpressure_limit: bool,
    pub idle_timeout: Duration,
    pub send_pings: bool,
    pub notify_ping: bool,
    pub notify_pong: bool,
    pub notify_drain: bool,
    pub server: bool,
}

impl Default for SocketOptions {
    fn default() -> Self {
        Self {
            max_payload_length: MAX_MESSAGE,
            backpressure_limit: MAX_QUEUED,
            close_on_backpressure_limit: false,
            idle_timeout: Duration::ZERO,
            send_pings: false,
            notify_ping: false,
            notify_pong: false,
            notify_drain: false,
            server: false,
        }
    }
}

impl SocketOptions {
    pub fn config(self) -> WebSocketConfig {
        WebSocketConfig::default()
            .read_buffer_size(8 * 1024)
            .max_message_size(Some(self.max_payload_length))
            // Control frames are limited independently to 125 bytes.
            .max_frame_size(Some(self.max_payload_length.max(125)))
            .max_write_buffer_size(if self.backpressure_limit == 0 {
                usize::MAX
            } else {
                self.backpressure_limit.saturating_add(256 * 1024)
            })
    }
}

#[derive(Default)]
struct QueueState {
    buffered: usize,
    backpressured: bool,
    closed: bool,
}

pub struct Socket {
    commands: mpsc::Sender<Command>,
    abort: watch::Sender<bool>,
    pause: watch::Sender<bool>,
    queue: Arc<Mutex<QueueState>>,
    options: SocketOptions,
}

impl Socket {
    fn enqueue(&self, message: Message) -> i64 {
        let size = message.len();
        // Keep the failed-send marker and byte accounting under the same lock. Otherwise
        // a successful write could clear backpressure before the sender marks itself blocked.
        let mut queue = self.queue.lock().unwrap_or_else(PoisonError::into_inner);
        if queue.closed {
            return -1;
        }
        let total = queue.buffered.checked_add(size);
        if total.is_none_or(|total| {
            self.options.backpressure_limit != 0 && total > self.options.backpressure_limit
        }) {
            // A message larger than the entire limit cannot be retried after a drain.
            if queue.buffered != 0 && size <= self.options.backpressure_limit {
                queue.backpressured = true;
            }
            if self.options.close_on_backpressure_limit {
                queue.closed = true;
                self.abort.send_replace(true);
            }
            return -1;
        }
        match self.commands.try_send(Command::Data(message, size)) {
            Ok(()) => {
                queue.buffered = total.unwrap_or(queue.buffered);
                size as i64
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                queue.backpressured = true;
                if self.options.close_on_backpressure_limit {
                    queue.closed = true;
                    self.abort.send_replace(true);
                }
                -1
            }
            Err(mpsc::error::TrySendError::Closed(_)) => -1,
        }
    }
}

enum Command {
    Data(Message, usize),
    Close(Option<CloseFrame>),
}

enum Kind {
    Open(String),
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Drain,
    Close(u16, String, bool),
}

struct Event {
    kind: Kind,
    // Bound unread native events to one message per socket.
    _credit: Option<OwnedSemaphorePermit>,
}

impl<'js> IntoJs<'js> for Event {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        match self.kind {
            Kind::Open(protocol) => vec!["open".into_js(ctx)?, protocol.into_js(ctx)?],
            Kind::Text(text) => vec!["message".into_js(ctx)?, text.into_js(ctx)?],
            Kind::Binary(bytes) => vec!["message".into_js(ctx)?, Bytes(bytes).into_js(ctx)?],
            Kind::Ping(bytes) => vec!["ping".into_js(ctx)?, Bytes(bytes).into_js(ctx)?],
            Kind::Pong(bytes) => vec!["pong".into_js(ctx)?, Bytes(bytes).into_js(ctx)?],
            Kind::Drain => vec!["drain".into_js(ctx)?],
            Kind::Close(code, reason, clean) => vec![
                "close".into_js(ctx)?,
                u32::from(code).into_js(ctx)?,
                reason.into_js(ctx)?,
                clean.into_js(ctx)?,
            ],
        }
        .into_js(ctx)
    }
}

type End = (u16, String, bool);

fn abnormal() -> End {
    (1006, String::new(), false)
}

async fn emit(events: &ops::EventSender<Event>, credit: &Arc<Semaphore>, kind: Kind) -> bool {
    let Ok(permit) = credit.clone().acquire_owned().await else {
        return false;
    };
    events.send(Event {
        kind,
        _credit: Some(permit),
    })
}

struct Idle {
    timeout: Duration,
    send_pings: bool,
    deadline: Option<Instant>,
    ping_at: Option<Instant>,
}

impl Idle {
    fn new(options: SocketOptions) -> Self {
        let mut idle = Self {
            timeout: options.idle_timeout,
            send_pings: options.send_pings,
            deadline: None,
            ping_at: None,
        };
        idle.touch();
        idle
    }

    fn touch(&mut self) {
        if self.timeout.is_zero() {
            return;
        }
        let now = Instant::now();
        self.deadline = Some(now + self.timeout);
        self.ping_at = self.send_pings.then(|| now + self.timeout / 2);
    }
}

async fn send_close<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut WebSocketStream<S>,
    code: CloseCode,
    reason: &'static str,
) {
    let _ = timeout(
        WRITE_TIMEOUT,
        stream.send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        }))),
    )
    .await;
}

async fn exchange<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: WebSocketStream<S>,
    mut commands: mpsc::Receiver<Command>,
    queue: &Mutex<QueueState>,
    events: &ops::EventSender<Event>,
    credit: &Arc<Semaphore>,
    options: SocketOptions,
    mut pause: watch::Receiver<bool>,
) -> End {
    let mut paused = *pause.borrow_and_update();
    let mut closing = None;
    let mut idle = Idle::new(options);
    loop {
        // Observe a pause requested during a preceding write before reading another frame.
        let now_paused = *pause.borrow_and_update();
        if paused && !now_paused {
            idle.touch();
        }
        paused = now_paused;
        tokio::select! {
            command = commands.recv(), if closing.is_none() => {
                match command {
                    Some(Command::Data(message, size)) => {
                        let result = timeout(WRITE_TIMEOUT, stream.send(message)).await;
                        let drained = {
                            let mut queue = queue.lock().unwrap_or_else(PoisonError::into_inner);
                            queue.buffered = queue.buffered.saturating_sub(size);
                            std::mem::take(&mut queue.backpressured)
                        };
                        if !matches!(result, Ok(Ok(()))) { return abnormal(); }
                        idle.touch();
                        if drained && options.notify_drain && !emit(events, credit, Kind::Drain).await {
                            return abnormal();
                        }
                    }
                    Some(Command::Close(frame)) => {
                        if !matches!(timeout(WRITE_TIMEOUT, stream.send(Message::Close(frame))).await, Ok(Ok(()))) {
                            return abnormal();
                        }
                        closing = Some(Instant::now() + CLOSE_TIMEOUT);
                    }
                    None => return abnormal(),
                }
            }
            changed = pause.changed() => {
                if changed.is_err() { return abnormal(); }
            }
            incoming = stream.next(), if !paused || closing.is_some() => {
                if incoming.as_ref().is_some_and(|message| message.is_ok()) {
                    idle.touch();
                }
                match incoming {
                    Some(Ok(Message::Text(text))) if closing.is_none() => {
                        if !emit(events, credit, Kind::Text(text.to_string())).await { return abnormal(); }
                    }
                    Some(Ok(Message::Binary(bytes))) if closing.is_none() => {
                        if !emit(events, credit, Kind::Binary(bytes.to_vec())).await { return abnormal(); }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        // Tungstenite queues the required close reply automatically.
                        let result = timeout(WRITE_TIMEOUT, stream.flush()).await;
                        let clean = matches!(result, Ok(Ok(())) | Ok(Err(tungstenite::Error::ConnectionClosed)));
                        let (code, reason) = frame.map_or((1005, String::new()), |frame| {
                            (u16::from(frame.code), frame.reason.to_string())
                        });
                        return (code, reason, clean);
                    }
                    Some(Ok(Message::Ping(bytes))) => {
                        // Flush the protocol-required automatic pong before notifying user code.
                        if !matches!(timeout(WRITE_TIMEOUT, stream.flush()).await, Ok(Ok(()))) {
                            return abnormal();
                        }
                        if closing.is_none() && options.notify_ping &&
                            !emit(events, credit, Kind::Ping(bytes.to_vec())).await {
                            return abnormal();
                        }
                    }
                    Some(Ok(Message::Pong(bytes))) => {
                        if closing.is_none() && options.notify_pong &&
                            !emit(events, credit, Kind::Pong(bytes.to_vec())).await {
                            return abnormal();
                        }
                    }
                    Some(Err(tungstenite::Error::Capacity(_))) => {
                        send_close(&mut stream, CloseCode::Size, "Message too large").await;
                        return if options.server {
                            (1009, "Message too large".into(), false)
                        } else {
                            abnormal()
                        };
                    }
                    Some(Ok(_)) => {},
                    _ => return abnormal(),
                }
            }
            _ = tokio::time::sleep_until(idle.ping_at.unwrap_or_else(Instant::now)), if closing.is_none() && !paused && idle.ping_at.is_some() => {
                idle.ping_at = None;
                // Do not extend the deadline until real traffic or a pong arrives.
                if !matches!(timeout(WRITE_TIMEOUT, stream.send(Message::Ping(Vec::new().into()))).await, Ok(Ok(()))) {
                    return abnormal();
                }
            }
            _ = tokio::time::sleep_until(idle.deadline.unwrap_or_else(Instant::now)), if closing.is_none() && !paused && idle.deadline.is_some() => {
                send_close(&mut stream, CloseCode::Away, "Idle timeout").await;
                closing = Some(Instant::now() + CLOSE_TIMEOUT);
                idle.deadline = None;
                idle.ping_at = None;
            }
            _ = tokio::time::sleep_until(closing.unwrap_or_else(Instant::now)), if closing.is_some() => return abnormal(),
        }
    }
}

/// The owner supplies a transport handshake and a cancellation future. Socket commands
/// and event delivery share the same implementation for clients and upgraded servers.
pub fn start<'js, S, Connect, Shutdown>(
    ctx: Ctx<'js>,
    callback: Function<'js>,
    referenced: bool,
    options: SocketOptions,
    connect: Connect,
    shutdown: Shutdown,
) -> Result<NativeObject<'js, Socket>>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    Connect:
        Future<Output = std::result::Result<(WebSocketStream<S>, String), String>> + Send + 'static,
    Shutdown: Future<Output = ()> + Send + 'static,
{
    let (commands, rx) = mpsc::channel(64);
    let (abort, mut cancelled) = watch::channel(false);
    let (pause, paused) = watch::channel(false);
    let queue = Arc::new(Mutex::new(QueueState::default()));
    let queued = queue.clone();
    let handle = NativeObject::new(
        ctx,
        Socket {
            commands,
            abort,
            pause,
            queue,
            options,
        },
    )?;
    ops::spawn_source(ctx, callback, referenced, move |events| async move {
        let credit = Arc::new(Semaphore::new(1));
        let run = async {
            match timeout(Duration::from_secs(30), connect).await {
                Ok(Ok((stream, protocol))) => {
                    if !emit(&events, &credit, Kind::Open(protocol)).await {
                        return abnormal();
                    }
                    exchange(stream, rx, &queued, &events, &credit, options, paused).await
                }
                _ => abnormal(),
            }
        };
        let (code, reason, clean) = tokio::select! {
            biased;
            _ = cancelled.wait_for(|cancelled| *cancelled) => abnormal(),
            _ = shutdown => abnormal(),
            end = run => end,
        };
        {
            let mut queue = queued.lock().unwrap_or_else(PoisonError::into_inner);
            queue.closed = true;
            queue.buffered = 0;
        }
        // The command receiver has been dropped before reporting the close.
        let _ = emit(&events, &credit, Kind::Close(code, reason, clean)).await;
    })?;
    Ok(handle)
}

#[op]
pub fn websocket_connect<'js>(
    ctx: Ctx<'js>,
    url: String,
    protocols: Vec<String>,
    callback: Function<'js>,
) -> Result<NativeObject<'js, Socket>> {
    let mut request = url
        .into_client_request()
        .map_err(|e| Error::type_error(e.to_string()))?;
    let uri = request.uri();
    let host = uri
        .host()
        .ok_or_else(|| Error::type_error("Missing WebSocket host"))?;
    let port = uri
        .port_u16()
        .unwrap_or(if uri.scheme_str() == Some("wss") {
            443
        } else {
            80
        });
    tuki_core::permissions::check_net(ctx, host, port, "WebSocket")?;
    request.headers_mut().insert(
        "origin",
        "null"
            .parse()
            .map_err(|_| Error::message("Invalid origin"))?,
    );
    if !protocols.is_empty() {
        request.headers_mut().insert(
            "sec-websocket-protocol",
            protocols
                .join(", ")
                .parse()
                .map_err(|_| Error::type_error("Invalid WebSocket protocols"))?,
        );
    }
    let connector = if request.uri().scheme_str() == Some("wss") {
        Connector::Rustls(tuki_tls::default_client_config()?)
    } else {
        Connector::Plain
    };
    start(
        ctx,
        callback,
        true,
        SocketOptions::default(),
        async move {
            let (stream, response) = connect_async_tls_with_config(
                request,
                Some(SocketOptions::default().config()),
                true,
                Some(connector),
            )
            .await
            .map_err(|e| e.to_string())?;
            let protocol = response
                .headers()
                .get("sec-websocket-protocol")
                .map(|value| value.to_str().map(str::to_owned))
                .transpose()
                .map_err(|e| e.to_string())?
                .unwrap_or_default();
            if !protocol.is_empty() && !protocols.contains(&protocol)
                || protocol.is_empty() && !protocols.is_empty()
            {
                return Err("Invalid negotiated WebSocket protocol".into());
            }
            if response.headers().contains_key("sec-websocket-extensions") {
                return Err("Unsupported WebSocket extension".into());
            }
            Ok((stream, protocol))
        },
        std::future::pending(),
    )
}

#[op]
pub fn websocket_send<'js>(
    ctx: Ctx<'js>,
    socket: NativeObject<'js, Socket>,
    data: Value<'js>,
) -> Result<i64> {
    use tuki_core::values::FromJs;
    let message = if let Some(text) = data.as_string() {
        Message::text(text)
    } else {
        Message::binary(Bytes::from_js(ctx, data)?.0)
    };
    Ok(socket.borrow()?.enqueue(message))
}

#[op]
pub fn websocket_control<'js>(
    ctx: Ctx<'js>,
    socket: NativeObject<'js, Socket>,
    data: Value<'js>,
    ping: bool,
) -> Result<i64> {
    use tuki_core::values::FromJs;
    let bytes = if let Some(text) = data.as_string() {
        text.into_bytes()
    } else {
        Bytes::from_js(ctx, data)?.0
    };
    if bytes.len() > 125 {
        return Err(Error::range_error(
            "WebSocket control payload exceeds 125 bytes",
        ));
    }
    let message = if ping {
        Message::Ping(bytes.into())
    } else {
        Message::Pong(bytes.into())
    };
    Ok(socket.borrow()?.enqueue(message))
}

#[op]
pub fn websocket_buffered(socket: NativeObject<'_, Socket>) -> Result<f64> {
    Ok(socket
        .borrow()?
        .queue
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .buffered as f64)
}

#[op]
pub fn websocket_close(socket: NativeObject<'_, Socket>, code: u32, reason: String) -> Result<()> {
    let frame = if code == 0 {
        None
    } else {
        let code = u16::try_from(code).map_err(|_| Error::range_error("Invalid close code"))?;
        let code = CloseCode::from(code);
        if !code.is_allowed() || reason.len() > 123 {
            return Err(Error::range_error("Invalid WebSocket close frame"));
        }
        Some(CloseFrame {
            code,
            reason: reason.into(),
        })
    };
    let socket = socket.borrow()?;
    if socket.commands.try_send(Command::Close(frame)).is_err() {
        socket.abort.send_replace(true);
    }
    Ok(())
}

#[op]
pub fn websocket_pause(socket: NativeObject<'_, Socket>, paused: bool) -> Result<()> {
    socket.borrow()?.pause.send_replace(paused);
    Ok(())
}

#[op]
pub fn websocket_abort(socket: NativeObject<'_, Socket>) -> Result<()> {
    socket.borrow()?.abort.send_replace(true);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn socket(
        options: SocketOptions,
        capacity: usize,
    ) -> (Socket, mpsc::Receiver<Command>, watch::Receiver<bool>) {
        let (commands, rx) = mpsc::channel(capacity);
        let (abort, cancelled) = watch::channel(false);
        let (pause, _) = watch::channel(false);
        (
            Socket {
                commands,
                abort,
                pause,
                queue: Arc::new(Mutex::new(QueueState::default())),
                options,
            },
            rx,
            cancelled,
        )
    }

    #[test]
    fn byte_backpressure_marks_retry_and_preserves_queued_count() {
        let (socket, mut rx, _) = socket(
            SocketOptions {
                backpressure_limit: 4,
                ..SocketOptions::default()
            },
            64,
        );
        assert_eq!(socket.enqueue(Message::text("1234")), 4);
        assert_eq!(socket.enqueue(Message::text("5")), -1);
        {
            let mut state = socket.queue.lock().unwrap();
            assert_eq!(state.buffered, 4);
            assert!(state.backpressured);
            let Command::Data(_, size) = rx.try_recv().unwrap() else {
                panic!("expected data")
            };
            state.buffered -= size;
            assert!(std::mem::take(&mut state.backpressured));
        }
        assert_eq!(socket.enqueue(Message::text("5")), 1);
    }

    #[test]
    fn bounded_command_queue_and_close_on_overflow() {
        let (socket, _rx, cancelled) = socket(
            SocketOptions {
                backpressure_limit: 0,
                close_on_backpressure_limit: true,
                ..SocketOptions::default()
            },
            1,
        );
        assert_eq!(socket.enqueue(Message::text("first")), 5);
        assert_eq!(socket.enqueue(Message::text("next")), -1);
        assert!(*cancelled.borrow());
        assert!(socket.queue.lock().unwrap().closed);
        assert_eq!(socket.enqueue(Message::text("after")), -1);
    }

    #[test]
    fn oversized_message_without_queued_data_does_not_request_drain() {
        let (socket, _rx, _) = socket(
            SocketOptions {
                backpressure_limit: 4,
                ..SocketOptions::default()
            },
            64,
        );
        assert_eq!(socket.enqueue(Message::text("12345")), -1);
        let state = socket.queue.lock().unwrap();
        assert_eq!(state.buffered, 0);
        assert!(!state.backpressured);
    }
}
