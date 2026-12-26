//! Subprocess transport. The Tokio supervisor owns the child and reaps it.
//! No VM values cross into native futures.
use std::{
    io,
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::{Child, ChildStdin, Command},
    sync::{Mutex, watch},
};
use tuki_core::{
    bytes::Bytes,
    op, ops,
    scheduling::TaskId,
    values::{Ctx, Error, FromJs, IntoJs, NativeObject, Object, Promise, Result, Value},
};

type Reader = Box<dyn AsyncRead + Send + Unpin>;
struct Pipe<T> {
    value: Mutex<Option<T>>,
    closed: watch::Sender<bool>,
}
impl<T> Pipe<T> {
    fn new(value: Option<T>) -> Arc<Self> {
        Arc::new(Self {
            value: Mutex::new(value),
            closed: watch::channel(false).0,
        })
    }
    fn close(&self) {
        self.closed.send_replace(true);
        if let Ok(mut value) = self.value.try_lock() {
            value.take();
        }
    }
}
pub struct ChildHandle {
    process: Arc<StdMutex<Process>>,
    stdin: Arc<Pipe<ChildStdin>>,
    stdout: Arc<Pipe<Reader>>,
    stderr: Arc<Pipe<Reader>>,
    tasks: [Option<TaskId>; 4],
    referenced: bool,
}

pub struct SpawnOptions {
    file: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Vec<String>,
    modes: Vec<String>,
    detached: bool,
    hide: bool,
    uid: Option<u32>,
    gid: Option<u32>,
    timeout: u32,
    kill_signal: i32,
    argv0: Option<String>,
    verbatim: bool,
}

impl<'js> FromJs<'js> for SpawnOptions {
    fn from_js(ctx: Ctx<'js>, value: Value<'js>) -> Result<Self> {
        let options = Object::from_js(ctx, value)?;
        Ok(Self {
            file: options.get("file")?,
            args: options.get("args")?,
            cwd: options.get("cwd")?,
            env: options.get("env")?,
            modes: options.get("modes")?,
            detached: options.get("detached")?,
            hide: options.get("hide")?,
            uid: options.get("uid")?,
            gid: options.get("gid")?,
            timeout: options.get("timeout")?,
            kill_signal: options.get("killSignal")?,
            argv0: options.get("argv0")?,
            verbatim: options.get("verbatim")?,
        })
    }
}

fn uv(ctx: Ctx<'_>, e: &io::Error, operation: &str, path: Option<&str>) -> Error {
    crate::uv::throw_context(ctx, e, operation, path, None)
}
fn stdio(ctx: Ctx<'_>, mode: &str) -> Result<Stdio> {
    match mode {
        "pipe" => Ok(Stdio::piped()),
        "inherit" => Ok(Stdio::inherit()),
        "ignore" => Ok(Stdio::null()),
        _ => {
            let fd = mode
                .strip_prefix("fd:")
                .and_then(|value| value.parse::<u32>().ok())
                .ok_or_else(|| Error::type_error("Invalid stdio mode"))?;
            Ok(Stdio::from(crate::descriptor::duplicate(ctx, fd)?))
        }
    }
}
fn resolve_stdio(ctx: Ctx<'_>, modes: &[String]) -> Result<[Stdio; 3]> {
    if modes.len() != 3 {
        return Err(Error::type_error("Invalid stdio count"));
    }
    Ok([
        stdio(ctx, &modes[0])?,
        stdio(ctx, &modes[1])?,
        stdio(ctx, &modes[2])?,
    ])
}
fn check_run(ctx: Ctx<'_>, config: &SpawnOptions) -> Result<()> {
    use tuki_core::permissions::{PermissionKind, check_category, check_resource};
    if std::path::Path::new(&config.file).is_absolute() {
        check_resource(
            ctx,
            PermissionKind::Run,
            &config.file,
            "child_process.spawn",
        )
    } else {
        // A scoped rule must name the actual executable, not an unresolved
        // PATH search or a path relative to a child-specific cwd.
        check_category(ctx, PermissionKind::Run, "child_process.spawn")
    }
}

fn command(config: &SpawnOptions, modes: [Stdio; 3]) -> io::Result<Command> {
    if !config.env.len().is_multiple_of(2) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut cmd = Command::new(&config.file);
    #[cfg(windows)]
    if config.verbatim {
        use std::os::windows::process::CommandExt;
        for arg in &config.args {
            cmd.as_std_mut().raw_arg(arg);
        }
    } else {
        cmd.args(&config.args);
    }
    #[cfg(not(windows))]
    {
        cmd.args(&config.args);
        let _ = config.verbatim;
    }
    cmd.env_clear();
    for pair in config.env.as_chunks::<2>().0 {
        cmd.env(&pair[0], &pair[1]);
    }
    if let Some(cwd) = &config.cwd {
        cmd.current_dir(cwd);
    }
    let [stdin, stdout, stderr] = modes;
    cmd.stdin(stdin).stdout(stdout).stderr(stderr);
    #[cfg(unix)]
    {
        if let Some(argv0) = &config.argv0 {
            cmd.arg0(argv0);
        }
        if let Some(uid) = config.uid {
            cmd.uid(uid);
        }
        if let Some(gid) = config.gid {
            cmd.gid(gid);
        }
        if config.detached {
            // SAFETY: setsid is async-signal-safe and the closure allocates nothing on success.
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let _ = config.hide;
    }
    #[cfg(windows)]
    {
        let _ = config.argv0;
        if config.uid.is_some() || config.gid.is_some() {
            return Err(io::ErrorKind::Unsupported.into());
        }
        let mut flags = 0;
        if config.detached {
            flags |= 0x00000200 | 0x00000008;
        } // CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS
        if config.hide && !config.detached {
            flags |= 0x08000000;
        } // CREATE_NO_WINDOW
        cmd.creation_flags(flags);
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (config.detached, config.hide, config.uid, config.gid);
    }
    Ok(cmd)
}
fn signal(child: &mut Child, signal: i32) -> io::Result<()> {
    #[cfg(unix)]
    {
        let pid = child.id().ok_or(io::ErrorKind::NotFound)?;
        // The supervisor and kill operation share the same process lock.
        if unsafe { libc::kill(pid as i32, signal) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        if child.try_wait()?.is_some() {
            return Err(io::ErrorKind::NotFound.into());
        }
        if signal == 0 {
            return Ok(());
        }
        if !matches!(signal, 2 | 3 | 9 | 15) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        child.start_kill()
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (child, signal);
        Err(io::ErrorKind::Unsupported.into())
    }
}
struct Status {
    code: Option<i32>,
    signal: Option<i32>,
    timed_out: bool,
}
impl From<ExitStatus> for Status {
    fn from(status: ExitStatus) -> Self {
        #[cfg(unix)]
        let signal = std::os::unix::process::ExitStatusExt::signal(&status);
        #[cfg(not(unix))]
        let signal = None;
        Self {
            code: status.code(),
            signal,
            timed_out: false,
        }
    }
}
impl<'js> IntoJs<'js> for Status {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        vec![
            self.code.into_js(ctx)?,
            self.signal.into_js(ctx)?,
            self.timed_out.into_js(ctx)?,
        ]
        .into_js(ctx)
    }
}
// The same lock protects polling wait and sending a signal. A PID cannot be
// reused between reaping and kill, and kill reports the actual OS result.
struct Process {
    child: Option<Child>,
    last_signal: Option<i32>,
}
fn send_signal(process: &mut Process, number: i32) -> io::Result<bool> {
    let Some(child) = process.child.as_mut() else {
        return Ok(false);
    };
    match signal(child, number) {
        Ok(()) => {
            if number != 0 {
                process.last_signal = Some(number);
            }
            Ok(true)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        #[cfg(unix)]
        Err(error) if error.raw_os_error() == Some(libc::ESRCH) => Ok(false),
        Err(error) => Err(error),
    }
}
async fn supervise(
    process: Arc<StdMutex<Process>>,
    timeout: u32,
    kill_signal: i32,
) -> io::Result<Status> {
    use std::{
        future::{Future, poll_fn},
        task::Poll,
    };
    let wait = poll_fn(|cx| {
        let mut process = match process.lock() {
            Ok(process) => process,
            Err(_) => return Poll::Ready(Err(io::Error::other("child lock poisoned"))),
        };
        let result = {
            let Some(child) = process.child.as_mut() else {
                return Poll::Ready(Err(io::Error::other("child already reaped")));
            };
            let mut wait = std::pin::pin!(child.wait());
            wait.as_mut().poll(cx)
        };
        match result {
            Poll::Pending => Poll::Pending,
            Poll::Ready(result) => {
                process.child.take();
                Poll::Ready(result.map(|status| {
                    let status = Status::from(status);
                    #[cfg(windows)]
                    let status = if let Some(number) = process.last_signal {
                        Status {
                            code: None,
                            signal: Some(number),
                            ..status
                        }
                    } else {
                        status
                    };
                    status
                }))
            }
        }
    });
    tokio::pin!(wait);
    if timeout == 0 {
        return wait.await;
    }
    tokio::select! {
        biased;
        status = &mut wait => status,
        _ = tokio::time::sleep(Duration::from_millis(timeout as u64)) => {
            {
                let mut process = process.lock().map_err(|_| io::Error::other("child lock poisoned"))?;
                let _ = send_signal(&mut process, kill_signal);
            }
            let mut status = wait.await?;
            status.timed_out = true;
            Ok(status)
        }
    }
}

#[op]
pub fn child_spawn<'js>(ctx: Ctx<'js>, config: SpawnOptions) -> Result<Value<'js>> {
    check_run(ctx, &config)?;
    let modes = resolve_stdio(ctx, &config.modes)?;
    let mut cmd =
        command(&config, modes).map_err(|error| uv(ctx, &error, "spawn", Some(&config.file)))?;
    let mut child = cmd
        .spawn()
        .map_err(|error| uv(ctx, &error, "spawn", Some(&config.file)))?;
    let pid = child.id().unwrap_or(0);
    let stdin = Pipe::new(child.stdin.take());
    let stdout = Pipe::new(child.stdout.take().map(|pipe| Box::new(pipe) as Reader));
    let stderr = Pipe::new(child.stderr.take().map(|pipe| Box::new(pipe) as Reader));
    let process = Arc::new(StdMutex::new(Process {
        child: Some(child),
        last_signal: None,
    }));
    let (wait, task) = ops::spawn_tracked(
        ctx,
        supervise(process.clone(), config.timeout, config.kill_signal),
        true,
    )?;
    let handle = NativeObject::new(
        ctx,
        ChildHandle {
            process,
            stdin,
            stdout,
            stderr,
            tasks: [Some(task), None, None, None],
            referenced: true,
        },
    )?;
    vec![handle.into_js(ctx)?, pid.into_js(ctx)?, wait.into_js(ctx)?].into_js(ctx)
}

#[op]
pub fn child_read<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, ChildHandle>,
    fd: u32,
    size: u32,
) -> Result<Promise<'js>> {
    let (pipe, referenced) = {
        let child = handle.borrow()?;
        (
            match fd {
                1 => child.stdout.clone(),
                2 => child.stderr.clone(),
                _ => return Err(Error::range_error("Invalid child output descriptor")),
            },
            child.referenced,
        )
    };
    let mut closed = pipe.closed.subscribe();
    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let mut value = pipe.value.lock().await;
            if *closed.borrow() {
                value.take();
                return Ok::<Bytes, io::Error>(Bytes(Vec::new()));
            }
            let Some(reader) = value.as_mut() else {
                return Ok(Bytes(Vec::new()));
            };
            let mut data = vec![0; size.clamp(1, 64 * 1024) as usize];
            let result = tokio::select! {
                biased;
                _ = closed.changed() => Ok(0),
                read = reader.read(&mut data) => read,
            };
            match result {
                Ok(n) => {
                    if n == 0 {
                        value.take();
                    }
                    data.truncate(n);
                    Ok(Bytes(data))
                }
                Err(e) => {
                    value.take();
                    Err(e)
                }
            }
        },
        referenced,
    )?;
    handle.borrow_mut()?.tasks[fd as usize + 1] = Some(task);
    Ok(promise)
}
#[op]
pub fn child_write<'js>(
    ctx: Ctx<'js>,
    handle: NativeObject<'js, ChildHandle>,
    bytes: Bytes,
) -> Result<Promise<'js>> {
    let (pipe, referenced) = {
        let child = handle.borrow()?;
        (child.stdin.clone(), child.referenced)
    };
    let mut closed = pipe.closed.subscribe();
    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let mut value = pipe.value.lock().await;
            if *closed.borrow() {
                value.take();
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            let Some(writer) = value.as_mut() else {
                return Err(io::ErrorKind::BrokenPipe.into());
            };
            let result = tokio::select! {
                biased;
                _ = closed.changed() => Err(io::ErrorKind::BrokenPipe.into()),
                result = writer.write_all(&bytes.0) => result,
            };
            if result.is_err() {
                value.take();
            }
            result
        },
        referenced,
    )?;
    handle.borrow_mut()?.tasks[1] = Some(task);
    Ok(promise)
}
#[op]
pub fn child_close_pipe(handle: NativeObject<'_, ChildHandle>, fd: u32) -> Result<()> {
    let child = handle.borrow()?;
    match fd {
        0 => child.stdin.close(),
        1 => child.stdout.close(),
        2 => child.stderr.close(),
        _ => return Err(Error::range_error("Invalid child descriptor")),
    }
    Ok(())
}
#[op]
pub fn child_kill(
    ctx: Ctx<'_>,
    handle: NativeObject<'_, ChildHandle>,
    signal: i32,
) -> Result<bool> {
    let child = handle.borrow()?;
    let mut process = child
        .process
        .lock()
        .map_err(|_| Error::message("child lock poisoned"))?;
    send_signal(&mut process, signal).map_err(|e| uv(ctx, &e, "kill", None))
}
#[op]
pub fn child_ref(
    ctx: Ctx<'_>,
    handle: NativeObject<'_, ChildHandle>,
    referenced: bool,
) -> Result<()> {
    let mut child = handle.borrow_mut()?;
    child.referenced = referenced;
    for task in child.tasks.into_iter().flatten() {
        ops::set_referenced(ctx, task, referenced)?;
    }
    Ok(())
}

struct SyncResult {
    pid: u32,
    status: Option<Status>,
    stdout: Option<Bytes>,
    stderr: Option<Bytes>,
    error: Option<String>,
}
impl<'js> IntoJs<'js> for SyncResult {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        let (code, signal) = self.status.map(|s| (s.code, s.signal)).unwrap_or_default();
        vec![
            self.pid.into_js(ctx)?,
            code.into_js(ctx)?,
            signal.into_js(ctx)?,
            self.stdout.into_js(ctx)?,
            self.stderr.into_js(ctx)?,
            self.error.into_js(ctx)?,
        ]
        .into_js(ctx)
    }
}
async fn next_read<R: AsyncRead + Unpin>(
    reader: &mut Option<R>,
    buf: &mut [u8],
) -> io::Result<usize> {
    match reader {
        Some(reader) => reader.read(buf).await,
        None => std::future::pending().await,
    }
}
async fn capture(
    mut child: Child,
    input: Bytes,
    timeout: u32,
    kill_signal: i32,
    max: u32,
) -> io::Result<SyncResult> {
    let pid = child.id().unwrap_or(0);
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let mut out = stdout.as_ref().map(|_| Vec::new());
    let mut err = stderr.as_ref().map(|_| Vec::new());
    let mut stdin = child.stdin.take();
    let writer = tokio::spawn(async move {
        if let Some(stdin) = stdin.as_mut() {
            let _ = stdin.write_all(&input.0).await;
        }
    });
    let mut status = None;
    let mut failure = None;
    let mut a = [0u8; 8192];
    let mut b = [0u8; 8192];
    let timer = tokio::time::sleep(Duration::from_millis(timeout as u64));
    tokio::pin!(timer);
    while status.is_none() || stdout.is_some() || stderr.is_some() {
        tokio::select! {
            result = child.wait(), if status.is_none() => { status = Some(Status::from(result?)); }
            result = next_read(&mut stdout, &mut a) => {
                let n = result?;
                if n == 0 { stdout = None; }
                else if let Some(out) = &mut out {
                    let room = (max as usize).saturating_sub(out.len());
                    out.extend_from_slice(&a[..n.min(room)]);
                    if n > room { failure = Some("ENOBUFS".into()); break; }
                }
            }
            result = next_read(&mut stderr, &mut b) => {
                let n = result?;
                if n == 0 { stderr = None; }
                else if let Some(err) = &mut err {
                    let room = (max as usize).saturating_sub(err.len());
                    err.extend_from_slice(&b[..n.min(room)]);
                    if n > room { failure = Some("ENOBUFS".into()); break; }
                }
            }
            _ = &mut timer, if timeout != 0 => { failure = Some("ETIMEDOUT".into()); break; }
        }
    }
    if failure.is_some() && status.is_none() {
        let delivered = signal(&mut child, kill_signal).is_ok();
        // Closing parent pipe ends prevents a child blocked on full output from
        // stalling the wait solely because capture has stopped.
        drop(stdout.take());
        drop(stderr.take());
        writer.abort();
        // Match blocking Node semantics: wait for the child even after signaling.
        let result = Status::from(child.wait().await?);
        #[cfg(windows)]
        let result = if delivered {
            Status {
                code: None,
                signal: Some(kill_signal),
                ..result
            }
        } else {
            result
        };
        #[cfg(not(windows))]
        let _ = delivered;
        status = Some(result);
    }
    writer.abort();
    Ok(SyncResult {
        pid,
        status,
        stdout: out.map(Bytes),
        stderr: err.map(Bytes),
        error: failure,
    })
}
#[op]
pub fn child_spawn_sync<'js>(
    ctx: Ctx<'js>,
    config: SpawnOptions,
    input: Bytes,
    max: u32,
) -> Result<Value<'js>> {
    // A separate runtime avoids nesting block_on inside Tuki's Tokio runtime.
    let path = config.file.clone();
    check_run(ctx, &config)?;
    let modes = resolve_stdio(ctx, &config.modes)?;
    let worker = std::thread::spawn(move || -> io::Result<SyncResult> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        runtime.block_on(async move {
            let mut cmd = command(&config, modes)?;
            let child = cmd.spawn()?;
            capture(child, input, config.timeout, config.kill_signal, max).await
        })
    });
    let result = worker
        .join()
        .map_err(|_| Error::message("spawnSync worker panicked"))?
        .map_err(|e| uv(ctx, &e, "spawnSync", Some(&path)))?;
    result.into_js(ctx)
}
