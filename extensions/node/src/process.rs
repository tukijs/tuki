//! Native support for `node:process`.
//!
//! Configuration comes from the embedding application. Nothing here reads the host
//! argument list or environment, and nothing here exits the host process.

use std::time::Instant;

use tuki_core::module_loader::source_map::{SourceMapSupport, SourceMaps};
use tuki_core::{
    engine, scheduling, state, termination,
    values::{Array, Ctx, Function, Object, Result},
    version,
};

/// Process metadata visible to JavaScript through `process`.
///
/// Embedded runtimes start with empty arguments and an empty environment. The
/// standalone CLI fills this from the host process. Each runtime owns its copy, so
/// `process.env` changes never reach the host or another runtime.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProcessConfig {
    /// `process.argv`. Node places the executable and script path first.
    pub argv: Vec<String>,
    /// `process.argv0`, the original first argument before path resolution.
    pub argv0: String,
    /// `process.execArgv`, runtime options that preceded the script path.
    pub exec_argv: Vec<String>,
    /// `process.execPath`, the absolute path of the executable.
    pub exec_path: String,
    /// The initial `process.env` entries, in insertion order.
    pub env: Vec<(String, String)>,
}

impl ProcessConfig {
    /// The value of an environment entry. Later entries replace earlier ones.
    pub(crate) fn variable(&self, name: &str) -> Option<&str> {
        self.env
            .iter()
            .rev()
            .find(|(key, _)| {
                if cfg!(windows) {
                    key.eq_ignore_ascii_case(name)
                } else {
                    key == name
                }
            })
            .map(|(_, value)| value.as_str())
    }
}

/// The time origin for `process.uptime()` and `process.hrtime()`.
pub(crate) struct ProcessClock(Instant);

/// Explicit opt-in to changing the host process umask (standalone main thread only).
pub struct ProcessUmask;

/// Explicit opt-in to changing the host working directory (standalone main thread only).
pub struct ProcessChdir;

pub(crate) fn install(ctx: Ctx<'_>) -> Result<()> {
    let exec_argv = state::with_state(ctx, |state| {
        state.insert(ProcessClock(Instant::now()))?;
        state.insert(crate::process_signals::Subscriptions::default())?;

        Ok(state
            .get::<ProcessConfig>()
            .map(|config| config.exec_argv.clone())
            .unwrap_or_default())
    })?;

    let support = source_map_support(SourceMaps::support(ctx)?, &exec_argv);

    SourceMaps::set_support(ctx, support)
}

/// Apply the source map flags in `exec_argv`. The last flag wins.
fn source_map_support(mut support: SourceMapSupport, exec_argv: &[String]) -> SourceMapSupport {
    for argument in exec_argv {
        match argument.as_str() {
            "--enable-source-maps" => {
                support = SourceMapSupport {
                    enabled: true,
                    node_modules: true,
                    generated_code: true,
                };
            }
            "--no-enable-source-maps" => support.enabled = false,
            _ => {}
        }
    }

    support
}

fn elapsed(ctx: Ctx<'_>) -> Result<std::time::Duration> {
    state::with_state(ctx, |state| Ok(state.get::<ProcessClock>()?.0.elapsed()))
}

#[tuki_core::op]
pub fn process_config(ctx: Ctx<'_>) -> Result<Object<'_>> {
    // Copy the configuration so no state borrow is held while creating JS values.
    let config = state::with_state(ctx, |state| {
        Ok(state
            .get::<ProcessConfig>()
            .map(|config| config.clone())
            .unwrap_or_default())
    })?;
    let object = Object::new(ctx)?;
    let env = Array::from_iter(
        ctx,
        config
            .env
            .iter()
            .filter(|(name, _)| {
                !name.eq_ignore_ascii_case("TUKI_IPC_PORT")
                    && !name.eq_ignore_ascii_case("TUKI_IPC_TOKEN")
            })
            .map(|(name, value)| vec![name.as_str(), value.as_str()]),
    )?;

    object.set("argv", config.argv)?;
    object.set("argv0", config.argv0)?;
    object.set("execArgv", config.exec_argv)?;
    object.set("execPath", config.exec_path)?;
    object.set("env", env)?;
    object.set("pid", std::process::id())?;
    object.set("ppid", parent_id())?;
    object.set("platform", platform())?;
    object.set("arch", arch())?;
    object.set("tukiVersion", version::version())?;
    object.set("tukiCommitHash", version::commit_hash())?;
    object.set("libjsVersion", engine::version())?;

    let has_fetch = tuki_core::ops::has_extension(ctx, "fetch")?;
    let has_http = tuki_core::ops::has_extension(ctx, "http")?;
    let versions = Object::new(ctx)?;
    for &(name, version) in version::dependency_versions() {
        let present = match name {
            "rustls" | "reqwest" => has_fetch,
            "hyper" => has_http || has_fetch,
            "ring" => has_fetch,
            _ => true,
        };
        if present && let Some(version) = version {
            versions.set(name, version)?;
        }
    }
    object.set("dependencyVersions", versions)?;
    let features = Object::new(ctx)?;
    // Tuki caches evaluated builtin modules, not Node-style compiled builtin code.
    features.set("cached_builtins", false)?;
    features.set("debug", version::debug_build())?;
    features.set("inspector", false)?;
    features.set(
        "ipv6",
        has_fetch || has_http || tuki_core::ops::has_extension(ctx, "node-stream")?,
    )?;
    features.set("require_module", true)?;
    features.set("tls", has_fetch)?;
    features.set("tls_alpn", has_fetch)?;
    features.set("tls_sni", has_fetch)?;
    features.set("tls_ocsp", false)?;
    features.set("uv", false)?;
    if version::typescript_enabled() {
        features.set("typescript", "transform")?;
    } else {
        features.set("typescript", false)?;
    }
    object.set("features", features)?;
    object.set(
        "hostUmask",
        state::with_state(ctx, |state| Ok(state.get::<ProcessUmask>().is_ok()))?,
    )?;
    object.set(
        "hostChdir",
        state::with_state(ctx, |state| Ok(state.get::<ProcessChdir>().is_ok()))?,
    )?;
    object.set(
        "signalEvents",
        state::with_state(ctx, |state| {
            Ok(state.get::<crate::ProcessSignalEvents>().is_ok())
        })?,
    )?;

    Ok(object)
}

#[tuki_core::op]
pub fn process_permissions_enabled(ctx: Ctx<'_>) -> Result<bool> {
    Ok(tuki_core::permissions::current(ctx)?.is_enabled())
}

#[tuki_core::op]
pub fn process_env_allowed(ctx: Ctx<'_>, name: String) -> Result<bool> {
    use tuki_core::permissions::{PermissionDescriptor, PermissionKind, current};
    let container = current(ctx)?;
    if container.allows_all(PermissionKind::Env) {
        return Ok(true);
    }
    Ok(PermissionDescriptor::new(PermissionKind::Env, &name)
        .is_ok_and(|descriptor| container.query(&descriptor).granted()))
}

#[tuki_core::op]
pub fn process_check_env(ctx: Ctx<'_>, name: String) -> Result<()> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Env,
        &name,
        "process.env",
    )
}

fn node_scope(scope: &str) -> &'static [tuki_core::permissions::PermissionKind] {
    use tuki_core::permissions::PermissionKind::*;
    match scope {
        "fs.read" => &[Read],
        "fs.write" => &[Write],
        "child" => &[Run],
        "worker" => &[Worker],
        "addons" => &[Addons],
        "ffi" => &[Ffi],
        "net" => &[Net],
        "net-connect" => &[NetConnect],
        "net-listen" => &[NetListen],
        "inspector" => &[Inspector],
        _ => &[],
    }
}

#[tuki_core::op]
pub fn process_permission_has(
    ctx: Ctx<'_>,
    scope: String,
    resource: tuki_core::values::Opt<String>,
) -> Result<bool> {
    use tuki_core::permissions::{PermissionDescriptor, current};
    let container = current(ctx)?;
    let kinds = node_scope(&scope);
    if kinds.is_empty() {
        return Ok(false);
    }
    Ok(kinds.iter().all(|kind| {
        let descriptor = match resource.0.as_deref() {
            Some(resource) => PermissionDescriptor::new(*kind, resource),
            None => Ok(PermissionDescriptor::category(*kind)),
        };
        descriptor.is_ok_and(|descriptor| container.query(&descriptor).granted())
    }))
}

#[tuki_core::op]
pub fn process_permission_drop(
    ctx: Ctx<'_>,
    scope: String,
    resource: tuki_core::values::Opt<String>,
) -> Result<()> {
    use tuki_core::permissions::{PermissionDescriptor, current};
    let container = current(ctx)?;
    for kind in node_scope(&scope) {
        let descriptor = match resource.0.as_deref() {
            Some(resource) => PermissionDescriptor::new_denial(*kind, resource)?,
            None => PermissionDescriptor::category(*kind),
        };
        container.drop_permission(&descriptor);
    }
    Ok(())
}

#[tuki_core::op]
pub fn process_dlopen<'js>(ctx: Ctx<'js>, module: Object<'js>, filename: String) -> Result<()> {
    let exports: tuki_core::values::Value<'js> = module.get("exports")?;
    let exports = tuki_core::ops::load_native_addon(ctx, std::path::Path::new(&filename), exports)?;
    module.set("exports", exports)
}

#[tuki_core::op]
pub fn process_umask(ctx: Ctx<'_>, mask: Option<u32>) -> Result<u32> {
    if mask.is_some() {
        tuki_core::permissions::check_resource(
            ctx,
            tuki_core::permissions::PermissionKind::Sys,
            "umask",
            "process.umask",
        )?;
    }
    if mask.is_some() && !state::with_state(ctx, |state| Ok(state.get::<ProcessUmask>().is_ok()))? {
        return Err(tuki_core::values::Error::message(
            "Changing the host umask is unavailable",
        ));
    }
    #[cfg(unix)]
    {
        // Serialize our own reads and writes. Linux exposes a non-mutating getter.
        // On other Unix targets temporarily apply the most restrictive mask, not
        // zero, to avoid opening a window with weaker creation permissions.
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = LOCK.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(mask) = mask {
            return Ok(unsafe { libc::umask((mask & 0o777) as libc::mode_t) } as u32);
        }
        #[cfg(target_os = "linux")]
        if let Ok(status) = std::fs::read_to_string("/proc/self/status")
            && let Some(value) = status.lines().find_map(|line| line.strip_prefix("Umask:"))
            && let Ok(mask) = u32::from_str_radix(value.trim(), 8)
        {
            return Ok(mask);
        }
        let previous = unsafe { libc::umask(0o777) };
        unsafe { libc::umask(previous) };
        Ok(previous as u32)
    }
    #[cfg(not(unix))]
    {
        // Unix creation masks have no equivalent effect on Windows ACLs.
        if mask.is_some() {
            return Err(tuki_core::values::Error::message(
                "Changing umask is not supported on this platform",
            ));
        }
        Ok(0)
    }
}

#[tuki_core::op]
pub fn process_cwd() -> Result<String> {
    Ok(std::env::current_dir()?.to_string_lossy().into_owned())
}

/// Changes the working directory of the whole host process.
#[tuki_core::op]
pub fn process_chdir(ctx: Ctx<'_>, directory: String) -> Result<()> {
    use tuki_core::permissions::{self, PathAuthorization, PermissionKind};
    let authorization =
        PathAuthorization::new(ctx, PermissionKind::Read, Some(&directory), "process.chdir")?;
    permissions::check_resource(ctx, PermissionKind::Sys, "chdir", "process.chdir")?;
    if !state::with_state(ctx, |state| Ok(state.get::<ProcessChdir>().is_ok()))? {
        return Err(tuki_core::values::Error::message(
            "Changing the host working directory is unavailable",
        ));
    }
    let _gate = authorization.lock().map_err(|e| {
        permissions::path_denial(ctx, &e)
            .unwrap_or_else(|| tuki_core::values::Error::message(e.to_string()))
    })?;
    let sys = permissions::PermissionDescriptor::new(PermissionKind::Sys, "chdir")?;
    if !permissions::current(ctx)?.query(&sys).granted() {
        return Err(
            tuki_core::values::Error::message("Requires sys access to chdir")
                .with_code("ERR_ACCESS_DENIED"),
        );
    }
    std::env::set_current_dir(&directory).map_err(|error| {
        // libuv reports the previous directory as the path and the argument as dest.
        let current = std::env::current_dir()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default();
        crate::uv::throw_context(ctx, &error, "chdir", Some(&current), Some(&directory))
    })
}

/// Real and effective user and group ids, in that order. Windows has none, and the
/// JavaScript API does not define these functions there.
#[tuki_core::op(permissions(sys(kind)))]
pub fn process_credentials(kind: String) -> Vec<f64> {
    let _ = kind;
    #[cfg(unix)]
    {
        // SAFETY: these calls only read the credentials of the current process.
        unsafe {
            vec![
                f64::from(libc::getuid()),
                f64::from(libc::geteuid()),
                f64::from(libc::getgid()),
                f64::from(libc::getegid()),
            ]
        }
    }
    #[cfg(not(unix))]
    {
        Vec::new()
    }
}

/// Supplementary group ids, followed by the effective group id like libuv.
#[tuki_core::op]
pub fn process_groups(ctx: Ctx<'_>) -> Result<Vec<f64>> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "gid",
        "process.getgroups",
    )?;
    #[cfg(unix)]
    {
        // SAFETY: a zero-sized query returns the group count without writing.
        let count = unsafe { libc::getgroups(0, std::ptr::null_mut()) };
        if count < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        let mut groups = vec![0 as libc::gid_t; count as usize];
        // SAFETY: the buffer holds exactly `count` elements.
        let written = unsafe { libc::getgroups(count, groups.as_mut_ptr()) };
        if written < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        groups.truncate(written as usize);
        // SAFETY: reads the effective group id of the current process.
        let effective = unsafe { libc::getegid() };
        if !groups.contains(&effective) {
            groups.push(effective);
        }
        Ok(groups.into_iter().map(f64::from).collect())
    }
    #[cfg(not(unix))]
    {
        Ok(Vec::new())
    }
}

/// Seconds and nanoseconds since the runtime's monotonic origin.
#[tuki_core::op]
pub fn process_hrtime(ctx: Ctx<'_>) -> Result<Vec<f64>> {
    let elapsed = elapsed(ctx)?;

    Ok(vec![
        elapsed.as_secs() as f64,
        elapsed.subsec_nanos() as f64,
    ])
}

#[tuki_core::op]
pub fn process_uptime(ctx: Ctx<'_>) -> Result<f64> {
    Ok(elapsed(ctx)?.as_secs_f64())
}

#[tuki_core::op]
pub fn process_active_resources_info(ctx: Ctx<'_>) -> Result<Vec<String>> {
    scheduling::active_resources(ctx)
}

/// Host RSS, followed by per-VM heap capacity, occupied cells, external memory,
/// and the ArrayBuffer subset of that external memory.
#[tuki_core::op]
pub fn process_memory_usage(ctx: Ctx<'_>) -> Result<Vec<f64>> {
    let heap = ctx.heap_statistics();
    Ok(vec![
        resident_set_size()? as f64,
        heap.total as f64,
        heap.used as f64,
        heap.external as f64,
        heap.array_buffers as f64,
    ])
}

/// Process-wide resource counters in Node's order and units (CPU microseconds, peak RSS KiB).
#[tuki_core::op]
pub fn process_resource_usage() -> Result<Vec<f64>> {
    resource_usage()
}

#[cfg(unix)]
fn resource_usage() -> Result<Vec<f64>> {
    // SAFETY: getrusage writes to a correctly sized, initialized rusage structure.
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }

    // Darwin reports peak RSS in bytes; Linux reports it in KiB.
    let max_rss = if cfg!(target_os = "macos") {
        usage.ru_maxrss / 1024
    } else {
        usage.ru_maxrss
    };

    Ok(vec![
        usage.ru_utime.tv_sec as f64 * 1_000_000.0 + usage.ru_utime.tv_usec as f64,
        usage.ru_stime.tv_sec as f64 * 1_000_000.0 + usage.ru_stime.tv_usec as f64,
        max_rss as f64,
        usage.ru_ixrss as f64,
        usage.ru_idrss as f64,
        usage.ru_isrss as f64,
        usage.ru_minflt as f64,
        usage.ru_majflt as f64,
        usage.ru_nswap as f64,
        usage.ru_inblock as f64,
        usage.ru_oublock as f64,
        usage.ru_msgsnd as f64,
        usage.ru_msgrcv as f64,
        usage.ru_nsignals as f64,
        usage.ru_nvcsw as f64,
        usage.ru_nivcsw as f64,
    ])
}

#[cfg(windows)]
fn resource_usage() -> Result<Vec<f64>> {
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::{
            ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
            Threading::{GetCurrentProcess, GetProcessIoCounters, GetProcessTimes, IO_COUNTERS},
        },
    };

    fn microseconds(time: FILETIME) -> f64 {
        let ticks = (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
        (ticks / 10) as f64
    }

    // SAFETY: All output pointers refer to initialized structures of the required size.
    // GetCurrentProcess returns a pseudo-handle that does not need to be closed.
    unsafe {
        let process = GetCurrentProcess();
        let mut creation: FILETIME = std::mem::zeroed();
        let mut exit: FILETIME = std::mem::zeroed();
        let mut kernel: FILETIME = std::mem::zeroed();
        let mut user: FILETIME = std::mem::zeroed();
        let mut memory: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        let mut io: IO_COUNTERS = std::mem::zeroed();
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        memory.cb = size;

        if GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) == 0
            || GetProcessMemoryInfo(process, &mut memory, size) == 0
            || GetProcessIoCounters(process, &mut io) == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }

        // Match libuv's mapping. Windows does not expose the other rusage counters here.
        Ok(vec![
            microseconds(user),
            microseconds(kernel),
            (memory.PeakWorkingSetSize / 1024) as f64,
            0.0,
            0.0,
            0.0,
            0.0,
            f64::from(memory.PageFaultCount),
            0.0,
            io.ReadOperationCount as f64,
            io.WriteOperationCount as f64,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
        ])
    }
}

#[cfg(not(any(unix, windows)))]
fn resource_usage() -> Result<Vec<f64>> {
    Err(unavailable(
        "Resource usage is not available on this platform",
    ))
}

#[tuki_core::op]
pub fn process_rss() -> Result<f64> {
    Ok(resident_set_size()? as f64)
}

#[tuki_core::op]
pub fn process_exit(ctx: Ctx<'_>, code: i32) -> Result<()> {
    Err(termination::request_exit(ctx, code))
}

#[tuki_core::op]
pub fn process_set_exit_code(ctx: Ctx<'_>, code: Option<i32>) -> Result<()> {
    termination::set_exit_code(ctx, code)
}

#[tuki_core::op]
pub fn queue_next_tick<'js>(
    ctx: Ctx<'js>,
    callback: Function<'js>,
    arguments: Option<Object<'js>>,
) -> Result<()> {
    scheduling::queue_tick(ctx, callback, arguments)
}

/// Host identity for navigator, without copying the embedder's process configuration.
#[tuki_core::op]
pub fn navigator_identity() -> Vec<String> {
    vec![platform().into(), arch().into(), version::version().into()]
}

/// Node's names for the compile-time target platform.
fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// Node's names for the compile-time target architecture.
fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "x86" => "ia32",
        "aarch64" => "arm64",
        "powerpc64" => "ppc64",
        "loongarch64" => "loong64",
        other => other,
    }
}

#[cfg(unix)]
fn parent_id() -> u32 {
    std::os::unix::process::parent_id()
}

#[cfg(windows)]
fn parent_id() -> u32 {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
    };

    let current = std::process::id();

    // SAFETY: The snapshot handle is checked and closed before returning. The entry
    // size field is initialized as the Toolhelp API requires.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);

        if snapshot == INVALID_HANDLE_VALUE {
            return 0;
        }

        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        let mut parent = 0;

        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                if entry.th32ProcessID == current {
                    parent = entry.th32ParentProcessID;
                    break;
                }

                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }

        CloseHandle(snapshot);

        parent
    }
}

#[cfg(not(any(unix, windows)))]
fn parent_id() -> u32 {
    0
}

#[cfg(target_os = "linux")]
fn resident_set_size() -> Result<u64> {
    let status = std::fs::read_to_string("/proc/self/status")?;
    let kilobytes = status
        .lines()
        .find_map(|line| line.strip_prefix("VmRSS:"))
        .and_then(|value| value.trim().strip_suffix("kB"))
        .and_then(|value| value.trim().parse::<u64>().ok());

    kilobytes
        .map(|kilobytes| kilobytes * 1024)
        .ok_or_else(|| unavailable("VmRSS is missing from /proc/self/status"))
}

#[cfg(target_os = "macos")]
fn resident_set_size() -> Result<u64> {
    let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;

    // SAFETY: The buffer is large enough for PROC_PIDTASKINFO, and the result is only
    // read when the kernel reports that it wrote the whole structure.
    let written = unsafe {
        libc::proc_pidinfo(
            libc::getpid(),
            libc::PROC_PIDTASKINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };

    if written != size {
        return Err(std::io::Error::last_os_error().into());
    }

    // SAFETY: proc_pidinfo wrote a complete proc_taskinfo.
    Ok(unsafe { info.assume_init() }.pti_resident_size)
}

#[cfg(windows)]
fn resident_set_size() -> Result<u64> {
    use windows_sys::Win32::System::{
        ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        Threading::GetCurrentProcess,
    };

    // SAFETY: The counters structure is sized for the call, and the pseudo-handle
    // from GetCurrentProcess needs no cleanup.
    unsafe {
        let mut counters: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;

        counters.cb = size;

        if GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, size) == 0 {
            return Err(std::io::Error::last_os_error().into());
        }

        Ok(counters.WorkingSetSize as u64)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn resident_set_size() -> Result<u64> {
    Err(unavailable(
        "Resident set size is not available on this platform",
    ))
}

#[cfg(any(target_os = "linux", not(any(target_os = "macos", windows))))]
fn unavailable(message: &str) -> tuki_core::values::Error {
    std::io::Error::new(std::io::ErrorKind::Unsupported, message).into()
}

/// Signal a host process. Unlike process.exit(), this is explicitly an OS operation.
#[tuki_core::op]
pub fn process_kill(ctx: Ctx<'_>, pid: i32, signal: i32) -> Result<bool> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "kill",
        "process.kill",
    )?;
    let result = send_signal(pid, signal);
    result
        .map(|()| true)
        .map_err(|error| crate::uv::throw_context(ctx, &error, "kill", None, None))
}

#[cfg(unix)]
fn send_signal(pid: i32, signal: i32) -> std::io::Result<()> {
    // SAFETY: kill has no pointer arguments; the OS validates PID and permissions.
    if unsafe { libc::kill(pid, signal) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn send_signal(pid: i32, signal: i32) -> std::io::Result<()> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
            TerminateProcess,
        },
    };
    if pid <= 0 || !matches!(signal, 0 | 2 | 3 | 9 | 15) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Unsupported PID or signal",
        ));
    }
    let access =
        PROCESS_QUERY_LIMITED_INFORMATION | if signal == 0 { 0 } else { PROCESS_TERMINATE };
    // SAFETY: OpenProcess returns an owned handle, closed on every success path.
    unsafe {
        let handle = OpenProcess(access, 0, pid as u32);
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let mut code = 0;
        let result = if GetExitCodeProcess(handle, &mut code) == 0 {
            Err(std::io::Error::last_os_error())
        } else if code != 259 {
            Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "Process has exited",
            ))
        } else if signal == 0 || TerminateProcess(handle, 1) != 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        };
        CloseHandle(handle);
        result
    }
}
#[cfg(not(any(unix, windows)))]
fn send_signal(_: i32, _: i32) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}

#[tuki_core::op]
pub fn process_print_warning(ctx: Ctx<'_>, message: String) {
    write_warning(ctx, &message);
}

fn write_warning(ctx: Ctx<'_>, message: &str) {
    use std::io::Write;

    let message = tuki_core::stdio::warning_formatter(ctx)
        .map_or_else(|| message.to_owned(), |formatter| formatter.format(message));
    if let Some(redirect) = tuki_core::stdio::redirected(ctx) {
        redirect.write(
            tuki_core::stdio::StdioStream::Stderr,
            format!("{message}\n").as_bytes(),
        );

        return;
    }

    let mut stderr = std::io::stderr().lock();
    let _ = stderr.write_all(message.as_bytes());
    let _ = stderr.write_all(b"\n");
    let _ = stderr.flush();
}

#[tuki_core::op]
pub fn process_print_diagnostic(ctx: Ctx<'_>, message: String) -> bool {
    if tuki_core::stdio::warning_formatter(ctx).is_none() {
        return false;
    }
    write_warning(ctx, &message);
    true
}

#[tuki_core::op]
pub fn process_register_lifecycle(ctx: Ctx<'_>, callback: Function<'_>) -> Result<()> {
    termination::register_lifecycle_handler(ctx, callback)
}
