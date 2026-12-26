//! HTTP transport for Fetch. JavaScript owns request/response semantics; Rust owns
//! the connection pool, redirects, cancellation of the initial exchange and response bytes.
use std::{
    io,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll},
};

use futures_core::Stream;
use reqwest::{
    Client, Method, Response, Url,
    header::{HeaderMap, HeaderName, HeaderValue},
    redirect::Policy,
};
use tokio::{
    io::{AsyncRead, AsyncSeekExt, ReadBuf},
    sync::Notify,
};
use tuki_core::{
    bytes::Bytes as JsBytes,
    op, ops, state,
    values::{Ctx, Error, IntoJs, NativeObject, Object, Promise, Result, Value},
    version,
};
use tuki_streams::native::{ByteSource, Bytes, readable_handle};

#[derive(Default)]
pub struct FetchClient(Option<Client>);

pub fn initialize(ctx: Ctx<'_>) -> Result<()> {
    state::with_state(ctx, |state| {
        state.insert(FetchClient::default())?;
        Ok(())
    })
}

struct CachedResolver(tuki_core::dns_cache::Cache);
impl reqwest::dns::Resolve for CachedResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        let cache = self.0.clone();
        Box::pin(async move {
            let addresses = cache.resolve(&host, 0).await?;
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn client(ctx: Ctx<'_>) -> Result<Client> {
    let cache = tuki_core::dns_cache::cache(ctx)?;
    state::with_state(ctx, |state| {
        let mut client = state.get_mut::<FetchClient>()?;
        if client.0.is_none() {
            let mut builder = Client::builder()
                .dns_resolver(Arc::new(CachedResolver(cache)))
                .redirect(Policy::none())
                .no_proxy()
                .user_agent(format!("Tuki/{}", version::version()));

            // The default roots, and the certificates of NODE_EXTRA_CA_CERTS as in Node.
            for certificate in tuki_tls::extra_ca_certificates() {
                let certificate = reqwest::Certificate::from_der(certificate)
                    .map_err(|error| Error::type_error(error.to_string()))?;

                builder = builder.add_root_certificate(certificate);
            }

            client.0 = Some(
                builder
                    .build()
                    .map_err(|error| Error::type_error(error.to_string()))?,
            );
        }
        Ok(client.0.as_ref().unwrap().clone())
    })
}

#[derive(Default)]
pub struct Abort {
    aborted: AtomicBool,
    notify: Notify,
}

#[op]
pub fn fetch_abort_handle<'js>(ctx: Ctx<'js>) -> Result<NativeObject<'js, Arc<Abort>>> {
    NativeObject::new(ctx, Arc::new(Abort::default()))
}

#[op]
pub fn fetch_abort(handle: NativeObject<'_, Arc<Abort>>) -> Result<()> {
    let abort = handle.borrow()?;
    abort.aborted.store(true, Ordering::Release);
    abort.notify.notify_one();
    Ok(())
}

type ResponseChunks =
    Pin<Box<dyn Stream<Item = std::result::Result<Bytes, reqwest::Error>> + Send>>;

struct HttpSource(ResponseChunks);

impl ByteSource for HttpSource {
    fn poll_read(&mut self, cx: &mut Context<'_>, _: usize) -> Poll<io::Result<Option<Bytes>>> {
        match self.0.as_mut().poll_next(cx) {
            Poll::Ready(Some(Ok(bytes))) => Poll::Ready(Ok(Some(bytes))),
            Poll::Ready(Some(Err(error))) => Poll::Ready(Err(io::Error::other(error))),
            Poll::Ready(None) => Poll::Ready(Ok(None)),
            Poll::Pending => Poll::Pending,
        }
    }
}

// Local responses use the same native stream interface as HTTP bodies.
struct FileSource {
    file: tokio::fs::File,
    remaining: u64,
}

impl ByteSource for FileSource {
    fn poll_read(&mut self, cx: &mut Context<'_>, max: usize) -> Poll<io::Result<Option<Bytes>>> {
        if self.remaining == 0 {
            return Poll::Ready(Ok(None));
        }
        let size = max
            .clamp(1, 64 * 1024)
            .min(self.remaining.min(usize::MAX as u64) as usize);
        let mut bytes = vec![0; size];
        let mut buffer = ReadBuf::new(&mut bytes);
        match Pin::new(&mut self.file).poll_read(cx, &mut buffer) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) => {
                let length = buffer.filled().len();
                if length == 0 {
                    return Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "File changed during fetch",
                    )));
                }
                self.remaining -= length as u64;
                bytes.truncate(length);
                Poll::Ready(Ok(Some(Bytes::from(bytes))))
            }
        }
    }
}

enum LocalBody {
    Blob(tuki_blob::BlobData),
    File(FileSource),
    Empty,
}

struct LocalResponse {
    url: String,
    mime_type: String,
    size: u64,
    range: Option<(u64, u64)>,
    body: LocalBody,
}

impl<'js> IntoJs<'js> for LocalResponse {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let (status, reason, length) = if let Some((start, end)) = self.range {
            (206u32, "Partial Content", end - start)
        } else {
            (200u32, "OK", self.size)
        };
        // The Fetch standard's blob scheme fetch sets `Content-Type` to the Blob's type even
        // when that type is the empty string.
        let mut names = vec!["content-length".to_owned(), "content-type".to_owned()];
        let mut values = vec![length.to_string(), self.mime_type];
        if let Some((start, end)) = self.range {
            names.push("content-range".to_owned());
            values.push(format!("bytes {start}-{}/{}", end - 1, self.size));
        }
        let body = match self.body {
            LocalBody::Blob(data) => readable_handle(ctx, data.source())?,
            LocalBody::File(source) => readable_handle(ctx, source)?,
            LocalBody::Empty => ctx.null(),
        };
        vec![
            status.into_js(ctx)?,
            reason.into_js(ctx)?,
            vec![self.url].into_js(ctx)?,
            names.into_js(ctx)?,
            values.into_js(ctx)?,
            body,
        ]
        .into_js(ctx)
    }
}

// One inclusive HTTP byte range, represented internally as a half-open interval.
fn local_range(headers: &HeaderMap, size: u64) -> std::result::Result<Option<(u64, u64)>, String> {
    let Some(value) = headers.get("range") else {
        return Ok(None);
    };
    if headers.get_all("range").iter().count() != 1 || size == 0 {
        return Err("Invalid or unsatisfiable byte range".into());
    }
    let invalid = || "Invalid or unsatisfiable byte range".to_owned();
    let value = value.to_str().map_err(|_| invalid())?;
    let value = value.strip_prefix("bytes=").ok_or_else(invalid)?;
    let (start, end) = value.split_once('-').ok_or_else(invalid)?;
    let parse = |part: &str| -> std::result::Result<u64, String> {
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(invalid());
        }
        part.parse().map_err(|_| invalid())
    };
    let (start, end) = if start.is_empty() {
        let suffix = parse(end)?;
        if suffix == 0 {
            return Err(invalid());
        }
        (size.saturating_sub(suffix), size)
    } else {
        let start = parse(start)?;
        let end = if end.is_empty() {
            size
        } else {
            parse(end)?.saturating_add(1).min(size)
        };
        (start, end)
    };
    if start >= end || start >= size {
        return Err(invalid());
    }
    Ok(Some((start, end)))
}

fn blob_response(
    ctx: Ctx<'_>,
    mut url: Url,
    method: &Method,
    headers: &HeaderMap,
) -> Result<LocalResponse> {
    if method != Method::GET {
        return Err(Error::type_error("Blob URLs require GET"));
    }
    url.set_fragment(None);
    let (data, mime_type) = tuki_blob::resolve_object_url_with_type(ctx, url.as_str())?
        .ok_or_else(|| Error::type_error("Unknown or revoked object URL"))?;
    let size = data.size();
    let range = local_range(headers, size).map_err(Error::type_error)?;
    let (start, end) = range.unwrap_or((0, size));
    Ok(LocalResponse {
        url: url.to_string(),
        mime_type,
        size,
        range,
        body: LocalBody::Blob(data.slice(start, end)),
    })
}

async fn file_response(
    mut url: Url,
    method: Method,
    headers: HeaderMap,
    permissions: tuki_core::permissions::PermissionsContainer,
) -> std::result::Result<LocalResponse, String> {
    if method != Method::GET && method != Method::HEAD {
        return Err("File URLs require GET or HEAD".into());
    }
    if url
        .host_str()
        .is_some_and(|host| !host.is_empty() && host != "localhost")
    {
        return Err("Only local file URLs are supported".into());
    }
    url.set_fragment(None);
    let path =
        tuki_core::module_loader::identity::file_path(url.as_str()).map_err(|e| e.to_string())?;
    // Authorize and open together on the blocking pool. A restricted runtime's
    // path mutations cannot interleave between these two operations.
    let open_path = path.clone();
    let file = tokio::task::spawn_blocking(move || {
        use tuki_core::permissions::{PATH_GATE, PermissionDescriptor, PermissionKind};
        let _gate = permissions
            .is_enabled()
            .then(|| PATH_GATE.lock().unwrap_or_else(|e| e.into_inner()));
        if !permissions.allows_all(PermissionKind::Read) {
            let path = open_path.to_str().ok_or("Invalid file path")?;
            let descriptor =
                PermissionDescriptor::new(PermissionKind::Read, path).map_err(|e| e.to_string())?;
            if !permissions.query(&descriptor).granted() {
                return Err(format!("Requires {descriptor}"));
            }
        }
        if !std::fs::metadata(&open_path)
            .map_err(|e| e.to_string())?
            .is_file()
        {
            return Err("Expected a regular file".into());
        }
        std::fs::File::open(&open_path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut file = tokio::fs::File::from_std(file);
    let metadata = file.metadata().await.map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Expected a regular file".into());
    }
    let size = metadata.len();
    let range = if method == Method::HEAD {
        None
    } else {
        local_range(&headers, size)?
    };
    let (start, end) = range.unwrap_or((0, size));
    if start != 0 {
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|e| e.to_string())?;
    }
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime_type = match extension.as_str() {
        "html" | "htm" => "text/html",
        "txt" | "log" => "text/plain",
        "css" => "text/css",
        "js" | "mjs" | "cjs" => "text/javascript",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
    .to_owned();
    Ok(LocalResponse {
        url: url.to_string(),
        mime_type,
        size,
        range,
        body: if method == Method::HEAD {
            LocalBody::Empty
        } else {
            LocalBody::File(FileSource {
                file,
                remaining: end - start,
            })
        },
    })
}

struct HttpResponse {
    response: Response,
    urls: Vec<String>,
    null_body: bool,
}

impl<'js> IntoJs<'js> for HttpResponse {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let status = self.response.status();
        let mut names = Vec::new();
        let mut values = Vec::new();
        for (name, value) in self.response.headers() {
            names.push(name.as_str().to_owned());
            // Fetch header values are ByteStrings, not necessarily UTF-8.
            values.push(
                value
                    .as_bytes()
                    .iter()
                    .map(|byte| char::from(*byte))
                    .collect::<String>(),
            );
        }
        let body = if self.null_body {
            ctx.null()
        } else {
            readable_handle(ctx, HttpSource(Box::pin(self.response.bytes_stream())))?
        };
        vec![
            (status.as_u16() as u32).into_js(ctx)?,
            status.canonical_reason().unwrap_or("").into_js(ctx)?,
            self.urls.into_js(ctx)?,
            names.into_js(ctx)?,
            values.into_js(ctx)?,
            body,
        ]
        .into_js(ctx)
    }
}

fn headers_from_pairs(pairs: Vec<String>) -> Result<HeaderMap> {
    if !pairs.len().is_multiple_of(2) {
        return Err(Error::type_error("Invalid header pairs"));
    }
    let mut headers = HeaderMap::new();
    for pair in pairs.as_chunks::<2>().0 {
        let name = HeaderName::from_bytes(pair[0].as_bytes())
            .map_err(|error| Error::type_error(error.to_string()))?;
        let bytes = pair[1]
            .chars()
            .map(|character| {
                u8::try_from(character as u32)
                    .map_err(|_| Error::type_error("Invalid header ByteString"))
            })
            .collect::<Result<Vec<_>>>()?;
        let value = HeaderValue::from_bytes(&bytes)
            .map_err(|error| Error::type_error(error.to_string()))?;
        headers.append(name, value);
    }
    Ok(headers)
}

fn validate_url(url: &Url) -> std::result::Result<(), String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Only HTTP and HTTPS URLs are supported by fetch".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Fetch URLs cannot contain credentials".into());
    }
    Ok(())
}

fn serialized_url(url: &Url) -> String {
    let mut url = url.clone();
    url.set_fragment(None);
    url.to_string()
}

fn net_descriptor(
    url: &Url,
) -> std::result::Result<tuki_core::permissions::PermissionDescriptor, String> {
    use tuki_core::permissions::{PermissionDescriptor, PermissionKind};
    let host = url.host_str().ok_or("Missing HTTP host")?;
    let port = url.port_or_known_default().ok_or("Missing HTTP port")?;
    PermissionDescriptor::new(PermissionKind::Net, &format!("{host}:{port}"))
        .map_err(|error| error.to_string())
}

struct RedirectOptions {
    mode: String,
    permission: tuki_core::permissions::PermissionsContainer,
    origin: (Option<String>, Vec<tuki_core::permissions::PermissionFrame>),
}

async fn request(
    client: Client,
    mut url: Url,
    mut method: Method,
    mut headers: HeaderMap,
    mut body: Option<Bytes>,
    replayable: bool,
    redirect: RedirectOptions,
) -> std::result::Result<HttpResponse, String> {
    let RedirectOptions {
        mode: redirect,
        permission,
        origin,
    } = redirect;
    let mut urls = vec![serialized_url(&url)];
    // The transport owns framing. Do not allow contradictory length or transfer encodings.
    if headers.contains_key("transfer-encoding") {
        return Err("Custom Transfer-Encoding is not supported".into());
    }
    let all_lengths = headers.get_all("content-length");
    let mut lengths = all_lengths.iter();
    if let Some(length) = lengths.next() {
        let length = length
            .to_str()
            .ok()
            .and_then(|text| text.parse::<usize>().ok());
        if lengths.next().is_some() || length != Some(body.as_ref().map_or(0, Bytes::len)) {
            return Err("Content-Length does not match the request body".into());
        }
    }

    loop {
        let mut outgoing = client
            .request(method.clone(), url.clone())
            .headers(headers.clone());
        if let Some(bytes) = &body {
            outgoing = outgoing.body(bytes.clone());
        }
        let response = outgoing.send().await.map_err(|error| error.to_string())?;
        let status = response.status().as_u16();
        let redirected = matches!(status, 301 | 302 | 303 | 307 | 308);

        if !redirected || redirect == "manual" {
            let null_body = method == Method::HEAD || matches!(status, 101 | 103 | 204 | 205 | 304);
            return Ok(HttpResponse {
                response,
                urls,
                null_body,
            });
        }
        if redirect == "error" {
            return Err("Fetch encountered a redirect".into());
        }
        let Some(location) = response.headers().get("location") else {
            let null_body = method == Method::HEAD;
            return Ok(HttpResponse {
                response,
                urls,
                null_body,
            });
        };
        if urls.len() > 20 {
            return Err("Too many redirects".into());
        }
        let location = location
            .to_str()
            .map_err(|_| "Invalid redirect location".to_owned())?;
        let next = url.join(location).map_err(|error| error.to_string())?;
        validate_url(&next)?;
        if !permission.allows_all(tuki_core::permissions::PermissionKind::Net) {
            let descriptor = net_descriptor(&next)?;
            let policy = permission.clone();
            let origin = origin.clone();
            tokio::task::spawn_blocking(move || policy.check(&descriptor, || origin))
                .await
                .map_err(|error| error.to_string())?
                .map_err(|error| error.to_string())?;
        }

        let rewrite = (matches!(status, 301 | 302) && method == Method::POST)
            || (status == 303 && method != Method::GET && method != Method::HEAD);
        if body.is_some() && !replayable && status != 303 {
            return Err("Cannot redirect a streaming request body".into());
        }
        if rewrite {
            method = Method::GET;
            body = None;
            for name in [
                "content-length",
                "content-type",
                "content-encoding",
                "content-language",
                "content-location",
            ] {
                headers.remove(name);
            }
        }
        if url.origin() != next.origin() {
            // Never forward credentials or a caller-supplied Host to a different origin.
            for name in [
                "authorization",
                "proxy-authorization",
                "cookie",
                "cookie2",
                "host",
            ] {
                headers.remove(name);
            }
        }
        drop(response);
        url = next;
        urls.push(serialized_url(&url));
    }
}

/// Start the exchange. The request arguments are owned snapshots; no JS handles enter Tokio.
#[op]
pub fn fetch_send<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, Arc<Abort>>,
    url: String,
    method: String,
    headers: Vec<String>,
    body: Option<JsBytes>,
    options: Object<'js>,
) -> Result<Promise<'js>> {
    let replayable: bool = options.get("replayable")?;
    let redirect: String = options.get("redirect")?;
    let abort = Arc::clone(&*handle.borrow()?);
    let url = Url::parse(&url).map_err(|error| Error::type_error(error.to_string()))?;
    let method = Method::from_bytes(method.as_bytes())
        .map_err(|error| Error::type_error(error.to_string()))?;
    let headers = headers_from_pairs(headers)?;
    if url.scheme() == "blob" {
        // Snapshot the object URL before yielding, so revocation cannot invalidate an
        // already-started fetch. The response retains shared immutable blob chunks.
        let response = blob_response(ctx, url, &method, &headers)?;
        return ops::spawn(ctx, async move {
            if abort.aborted.load(Ordering::Acquire) {
                Err("Fetch aborted".to_owned())
            } else {
                Ok(response)
            }
        });
    }
    if url.scheme() == "file" {
        let path = tuki_core::module_loader::identity::file_path(url.as_str())?;
        let path = path
            .to_str()
            .ok_or_else(|| Error::type_error("Invalid file path"))?;
        tuki_core::permissions::check_resource(
            ctx,
            tuki_core::permissions::PermissionKind::Read,
            path,
            "fetch",
        )?;
        let permissions = tuki_core::permissions::current(ctx)?;
        return ops::spawn(ctx, async move {
            if abort.aborted.load(Ordering::Acquire) {
                return Err("Fetch aborted".to_owned());
            }
            tokio::select! {
                biased;
                _ = abort.notify.notified() => Err("Fetch aborted".to_owned()),
                result = file_response(url, method, headers, permissions) => result,
            }
        });
    }
    validate_url(&url).map_err(Error::type_error)?;
    let permission = tuki_core::permissions::current(ctx)?;
    let origin = if permission.is_enabled() {
        let host = url
            .host_str()
            .ok_or_else(|| Error::type_error("Missing HTTP host"))?;
        let port = url
            .port_or_known_default()
            .ok_or_else(|| Error::type_error("Missing HTTP port"))?;
        tuki_core::permissions::check_net(ctx, host, port, "fetch")?;
        tuki_core::permissions::origin(ctx, "fetch redirect")
    } else {
        (None, Vec::new())
    };
    let body = body.map(|bytes| Bytes::from(bytes.0));
    let tls: Option<NativeObject<'js, tuki_tls::Config>> = options.get("tls")?;
    let client = if let Some(tls) = tls {
        let config = tls.borrow()?.client()?;
        let timeout: u32 = options.get("tlsTimeout")?;
        let cache = tuki_core::dns_cache::cache(ctx)?;
        // Custom trust and identity must not share the default client pool.
        Client::builder()
            .dns_resolver(Arc::new(CachedResolver(cache)))
            .redirect(Policy::none())
            .no_proxy()
            .user_agent(format!("Tuki/{}", version::version()))
            .connect_timeout(std::time::Duration::from_millis(u64::from(timeout)))
            .use_preconfigured_tls((*config).clone())
            .build()
            .map_err(|e| Error::type_error(e.to_string()))?
    } else {
        client(ctx)?
    };
    ops::spawn(ctx, async move {
        if abort.aborted.load(Ordering::Acquire) {
            return Err("Fetch aborted".to_owned());
        }
        tokio::select! {
            biased;
            _ = abort.notify.notified() => Err("Fetch aborted".to_owned()),
            result = request(client, url, method, headers, body, replayable, RedirectOptions { mode: redirect, permission, origin }) => result,
        }
    })
}
