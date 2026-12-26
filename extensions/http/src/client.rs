//! Multiplexed HTTP/2 client sessions. All wire protocol work stays in Hyper.
use crate::body::{IncomingSource, OutgoingBody};
use hyper::{
    Request, Response,
    body::{Body, Incoming},
    client::conn::http2,
};
use hyper_util::rt::{TokioExecutor, TokioIo};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    sync::watch,
};
use tuki_core::{
    op, ops,
    scheduling::TaskId,
    values::{Ctx, Error, IntoJs, NativeObject, Promise, Result, Value},
};
use tuki_streams::native::{readable_handle, writable_handle};

trait Io: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Io for T {}
type Driver = http2::Connection<TokioIo<Box<dyn Io>>, OutgoingBody, TokioExecutor>;
type Sender = http2::SendRequest<OutgoingBody>;

pub struct Session {
    sender: Option<Sender>,
    stop: watch::Sender<bool>,
    task: TaskId,
    referenced: bool,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.stop.send_replace(true);
    }
}

struct Connected(Sender, Driver);
impl<'js> IntoJs<'js> for Connected {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let (stop, mut cancel) = watch::channel(false);
        let (driver, task) = ops::spawn_tracked(
            ctx,
            async move {
                tokio::select! {
                    result = self.1 => result.map_err(|e| e.to_string()),
                    _ = cancel.changed() => Ok(()),
                }
            },
            true,
        )?;
        let session = NativeObject::new(
            ctx,
            Session {
                sender: Some(self.0),
                stop,
                task,
                referenced: true,
            },
        )?;
        vec![session.into_js(ctx)?, driver.into_js(ctx)?].into_js(ctx)
    }
}

#[op]
pub fn h2_connect<'js>(
    ctx: Ctx<'js>,
    host: String,
    port: u32,
    tls: Option<NativeObject<'js, tuki_tls::Config>>,
    name: String,
    timeout: u32,
) -> Result<Promise<'js>> {
    let port = u16::try_from(port).map_err(|_| Error::range_error("Invalid port"))?;
    tuki_core::permissions::check_net(ctx, &host, port, "http2.connect")?;
    let tls = tls
        .map(|handle| -> Result<_> {
            let config = handle.borrow()?.clone();
            config.client()?;
            Ok(config)
        })
        .transpose()?;
    let cache = tuki_core::dns_cache::cache(ctx)?;
    let (promise, _) = ops::spawn_tracked(
        ctx,
        async move {
            let addresses = cache
                .resolve(&host, port)
                .await
                .map_err(|e| e.to_string())?;
            let stream = TcpStream::connect(addresses.as_slice())
                .await
                .map_err(|e| e.to_string())?;
            let _ = stream.set_nodelay(true);
            let stream: Box<dyn Io> = if let Some(config) = tls {
                let secure = tuki_tls::handshake(stream, config, name, timeout)
                    .await
                    .map_err(|e| e.to_string())?;
                if secure.get_ref().1.alpn_protocol() != Some(b"h2") {
                    return Err("Peer did not negotiate HTTP/2".to_owned());
                }
                Box::new(secure)
            } else {
                Box::new(stream)
            };
            let (sender, driver) = http2::handshake(TokioExecutor::new(), TokioIo::new(stream))
                .await
                .map_err(|e| e.to_string())?;
            Ok(Connected(sender, driver))
        },
        true,
    )?;
    Ok(promise)
}

struct Reply(Response<Incoming>);
impl<'js> IntoJs<'js> for Reply {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let (parts, body) = self.0.into_parts();
        let mut pairs = Vec::new();
        for (name, value) in &parts.headers {
            pairs.push(name.as_str().to_owned());
            pairs.push(
                value
                    .as_bytes()
                    .iter()
                    .map(|b| char::from(*b))
                    .collect::<String>(),
            );
        }
        let source = if body.is_end_stream() {
            ctx.null()
        } else {
            readable_handle(ctx, IncomingSource(body))?
        };
        vec![
            (parts.status.as_u16() as u32).into_js(ctx)?,
            pairs.into_js(ctx)?,
            source,
        ]
        .into_js(ctx)
    }
}

#[op]
pub fn h2_request<'js>(
    ctx: Ctx<'js>,
    session: NativeObject<'js, Session>,
    method: String,
    url: String,
    pairs: Vec<String>,
    end_stream: bool,
) -> Result<Value<'js>> {
    let (mut sender, referenced) = {
        let session = session.borrow()?;
        (
            session
                .sender
                .as_ref()
                .ok_or_else(|| Error::message("HTTP/2 session closed"))?
                .clone(),
            session.referenced,
        )
    };
    let (body, sink) = if end_stream {
        (OutgoingBody::empty(), ctx.null())
    } else {
        let (body, sink) = OutgoingBody::channel();
        (body, writable_handle(ctx, sink)?)
    };
    if !pairs.len().is_multiple_of(2) {
        return Err(Error::type_error("Invalid headers"));
    }
    let mut builder = Request::builder()
        .method(method.as_str())
        .uri(url)
        .version(http::Version::HTTP_2);
    for pair in pairs.as_chunks::<2>().0 {
        let bytes = pair[1]
            .chars()
            .map(|c| u8::try_from(c as u32).map_err(|_| Error::type_error("Invalid header value")))
            .collect::<Result<Vec<_>>>()?;
        builder = builder.header(
            pair[0].as_str(),
            http::HeaderValue::from_bytes(&bytes).map_err(|e| Error::type_error(e.to_string()))?,
        );
    }
    let request = builder
        .body(body)
        .map_err(|e| Error::type_error(e.to_string()))?;
    let (response, _) = ops::spawn_tracked(
        ctx,
        async move {
            sender.ready().await.map_err(|e| e.to_string())?;
            sender
                .send_request(request)
                .await
                .map(Reply)
                .map_err(|e| e.to_string())
        },
        referenced,
    )?;
    vec![sink, response.into_js(ctx)?].into_js(ctx)
}

#[op]
pub fn h2_close(session: NativeObject<'_, Session>, force: bool) -> Result<()> {
    let mut session = session.borrow_mut()?;
    session.sender.take();
    if force {
        session.stop.send_replace(true);
    }
    Ok(())
}

#[op]
pub fn h2_ref(ctx: Ctx<'_>, session: NativeObject<'_, Session>, referenced: bool) -> Result<()> {
    let mut session = session.borrow_mut()?;
    session.referenced = referenced;
    ops::set_referenced(ctx, session.task, referenced)
}
