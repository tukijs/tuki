use std::io::{self, IsTerminal};

use tuki_core::values::{self, Ctx};
use tuki_core::{extension, op};

pub mod console;
pub mod crypto;
pub mod descriptor;
mod dotenv;
mod glob;
mod host_title;
mod os;
mod process;
mod vm;
mod worker_threads;
use vm::{vm_compile_function, vm_create_context, vm_run_script, vm_validate_script};
use worker_threads::{worker_mark_uncloneable, worker_mark_untransferable, worker_spawn};
mod process_signals;
pub use process_signals::ProcessSignalEvents;
use process_signals::{process_signal_start, process_signal_stop, process_signal_wait};
pub mod dgram;
pub mod dns;
pub mod ffi;
pub mod http;
pub mod net;
mod repl;
mod sea;
pub mod sqlite;
pub mod stream;
pub mod test_runner;
pub mod tls;
pub mod url;
pub mod uv;
#[cfg(feature = "wasi")]
pub mod wasi;
pub mod zlib;

pub use dotenv::parse_env;
use glob::{glob_compile, glob_match, glob_parts, glob_sets, glob_test, path_match_glob};
pub use host_title::{enable_host_process_title, set_host_process_title};
use host_title::{process_set_title, process_title};
use os::{
    console_windows_color_depth, os_available_parallelism, os_constants, os_cpus, os_endianness,
    os_free_memory, os_get_priority, os_hostname, os_information, os_loadavg,
    os_network_interfaces, os_set_priority, os_total_memory, os_uptime, os_user_info,
};
pub use process::{ProcessChdir, ProcessConfig, ProcessUmask};
use process::{
    navigator_identity, process_active_resources_info, process_chdir, process_check_env,
    process_config, process_credentials, process_cwd, process_dlopen, process_env_allowed,
    process_exit, process_groups, process_hrtime, process_kill, process_memory_usage,
    process_permission_drop, process_permission_has, process_permissions_enabled,
    process_print_diagnostic, process_print_warning, process_register_lifecycle,
    process_resource_usage, process_rss, process_set_exit_code, process_umask, process_uptime,
    queue_next_tick,
};
use sea::{sea_asset, sea_asset_keys, sea_is_sea};

#[op]
fn buffer_find_bytes(
    haystack: values::Uint8Array<'_>,
    needle: values::Uint8Array<'_>,
    start: usize,
    end: usize,
    forward: bool,
) -> values::Result<Option<f64>> {
    tuki_core::bytes::find_owned_byte_sequence(&haystack, &needle, start, end, forward)
}

#[op]
fn parse_env_entries(content: String) -> Vec<String> {
    parse_env(&content)
        .into_iter()
        .flat_map(|(key, value)| [key, value])
        .collect()
}

#[op]
fn read_env_file(ctx: Ctx<'_>, path: String) -> values::Result<String> {
    use tuki_core::permissions::{self, PermissionDescriptor, PermissionKind};
    let policy = permissions::current(ctx)?;
    let path = if policy.is_enabled() {
        std::path::absolute(path)?.to_string_lossy().into_owned()
    } else {
        path
    };
    permissions::check_resource(ctx, PermissionKind::Read, &path, "process.loadEnvFile")?;
    let _gate = policy.is_enabled().then(|| {
        permissions::PATH_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    });
    if !policy.allows_all(PermissionKind::Read) {
        let desc = PermissionDescriptor::new(PermissionKind::Read, &path)?;
        if !policy.query(&desc).granted() {
            return Err(
                values::Error::message(format!("Requires {desc}")).with_code("ERR_ACCESS_DENIED")
            );
        }
    }
    let bytes = std::fs::read(&path)
        .map_err(|error| uv::throw_context(ctx, &error, "open", Some(&path), None))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[op]
fn util_system_errors<'js>(ctx: Ctx<'js>) -> values::Result<Vec<values::Value<'js>>> {
    let mut entries = Vec::new();
    for entry in uv::error_table() {
        entries.push(ctx.number(f64::from(entry.errno)));
        entries.push(ctx.string(entry.code));
        entries.push(ctx.string(entry.message));
    }
    Ok(entries)
}

fn initialize(ctx: Ctx<'_>) -> values::Result<()> {
    process::install(ctx)
}

/// A worker's standard streams are redirected and never host terminals.
#[op]
fn console_is_terminal(ctx: Ctx<'_>) -> bool {
    tuki_core::stdio::redirected(ctx).is_none() && io::stdout().is_terminal()
}

extension! {
    name = "node",
    state = initialize,
    dependencies = ["encoding", "webidl", "blob", "events", "workers", "inspect"],
    grants = ["fs", "node-crypto", "node-console", "node-url", "node-stream", "node-net", "node-dgram", "node-dns", "node-ffi", "node-sqlite", "node-test", "node-tls", "node-http", "node-zlib", "node-wasi"],
    ops = [
        buffer_find_bytes,
        console_is_terminal,
        console_windows_color_depth,
        util_system_errors,
        navigator_identity,
        parse_env_entries,
        read_env_file,
        process_config,
        process_check_env, process_env_allowed, process_permission_has, process_permission_drop, process_permissions_enabled,
        process_cwd,
        process_chdir,
        process_umask,
        process_title,
        process_set_title,
        process_dlopen,
        sea_asset,
        sea_asset_keys,
        sea_is_sea,
        process_exit,
        process_active_resources_info,
        process_hrtime,
        process_memory_usage,
        process_resource_usage,
        process_rss,
        process_set_exit_code,
        process_uptime,
        process_kill,
        process_credentials,
        process_groups,
        process_print_warning,
        process_print_diagnostic,
        process_register_lifecycle,
        process_signal_start,
        process_signal_wait,
        process_signal_stop,
        queue_next_tick,
        os_available_parallelism,
        os_constants,
        os_cpus,
        os_endianness,
        os_free_memory,
        os_get_priority,
        os_hostname,
        os_information,
        os_loadavg,
        os_network_interfaces,
        os_set_priority,
        os_total_memory,
        os_uptime,
        os_user_info,
        path_match_glob,
        glob_compile,
        glob_match,
        glob_parts,
        glob_sets,
        glob_test,
        vm_create_context,
        vm_validate_script,
        vm_run_script,
        vm_compile_function,
        worker_spawn,
        worker_mark_uncloneable, worker_mark_untransferable,
    ],
    modules = {
        tuki {
            Private "node/buffer" => ts("buffer/core.ts"),
            Private "node/buffer-accessors" => ts("buffer/accessors.ts"),
            Private "node/bootstrap" => ts("internal/bootstrap.ts"),
            Private "node/process-core" => ts("process/core.ts"),
            Private "node/environment" => ts("process/environment.ts"),
            Private "node/warnings" => ts("process/warnings.ts"),
            Private "node/stdio-config" => ts("process/stdio_config.ts"),
            Private "node/mime" => ts("util/mime.ts"),
            Private "node/heap-statistics" => ts("internal/heap_statistics.ts"),
            Private "node/util-brands" => ts("inspect/brands.ts"),
            Private "node/inspect" => ts("inspect/inspect.ts"),
            Private "node/tty-color" => ts("tty/color.ts"),
            Private "node/domain-context" => ts("internal/domain_context.ts"),
            Private "node/source-map" => ts("module/source_map.ts"),
            Private "node/module-hooks" => ts("module/hooks.ts"),
            Private "node/errors" => ts("inspect/errors.ts"),
            Private "node/comparisons" => ts("internal/comparisons.ts"),
            Private "node/querystring-encoding" => ts("querystring/encoding.ts"),
            Private "node/path-impl" => ts("path/impl.ts"),
            Private "node/path-glob" => ts("path/glob.ts"),
        }
        node {
            "buffer" => ts("buffer/mod.ts"),
            "module" => ts("module/mod.ts"),
            "punycode" => ts("punycode.ts"),
            "os" => ts("os.ts"),
            "path" => ts("path/mod.ts"),
            "path/posix" => ts("path/posix.ts"),
            "path/win32" => ts("path/win32.ts"),
            "process" => ts("process/mod.ts"),
            "util" => ts("util/mod.ts"),
            "util/types" => ts("inspect/types.ts"),
            "v8" => ts("v8.ts"),
            "inspector" => ts("inspector/mod.ts"),
            "inspector/promises" => ts("inspector/promises.ts"),
            "events" => ts("events.ts"),
            "domain" => ts("domain.ts"),
            "vm" => ts("vm/mod.ts"),
            "async_hooks" => ts("async_hooks.ts"),
            "diagnostics_channel" => ts("diagnostics_channel/mod.ts"),
            "trace_events" => ts("trace_events/mod.ts"),
            "worker_threads" => ts("worker_threads/mod.ts"),
            "assert" => ts("assert/mod.ts"),
            "assert/strict" => ts("assert/strict.ts"),
            "string_decoder" => ts("string_decoder.ts"),
            "querystring" => ts("querystring/mod.ts"),
            "sys" => ts("legacy/sys.ts"),
            Strict "sea" => ts("sea.ts"),
        }
    },
    bootstrap = ["tuki:node/bootstrap"],
}
