use std::io::{self, IsTerminal};

use tuki_core::values::{self, Ctx};
use tuki_core::{extension, op, state};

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
use worker_threads::{worker_mark_uncloneable, worker_spawn};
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
    os_available_parallelism, os_constants, os_cpus, os_endianness, os_free_memory,
    os_get_priority, os_hostname, os_information, os_loadavg, os_network_interfaces,
    os_set_priority, os_total_memory, os_uptime, os_user_info,
};
pub use process::{ProcessChdir, ProcessConfig, ProcessUmask};
use process::{
    navigator_identity, process_chdir, process_config, process_credentials, process_cwd,
    process_dlopen, process_exit, process_groups, process_hrtime, process_kill,
    process_memory_usage, process_print_warning, process_register_lifecycle,
    process_resource_usage, process_rss, process_set_exit_code, process_umask, process_uptime,
    queue_next_tick,
};
use sea::{sea_asset, sea_asset_keys, sea_is_sea};

#[op]
fn parse_env_entries(content: String) -> Vec<String> {
    parse_env(&content)
        .into_iter()
        .flat_map(|(key, value)| [key, value])
        .collect()
}

#[op]
fn read_env_file(ctx: Ctx<'_>, path: String) -> values::Result<String> {
    let bytes = std::fs::read(&path)
        .map_err(|error| uv::throw_context(ctx, &error, "open", Some(&path), None))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

// Terminal columns, not UTF-16 units. Ignore C0/C1 controls without joining
// Unicode sequences across them. ANSI escape sequences are stripped in JS.
#[op]
fn util_string_width(value: String) -> u32 {
    terminal_columns(&value)
}

fn terminal_columns(value: &str) -> u32 {
    use unicode_width::UnicodeWidthStr;

    value
        .split(char::is_control)
        .map(UnicodeWidthStr::width)
        .sum::<usize>() as u32
}

#[op]
fn util_type_brand(value: values::Value<'_>, kind: String) -> bool {
    value.has_util_brand(&kind)
}

/// `[state, result]` for a promise, where state is 0 pending, 1 fulfilled or 2 rejected.
/// Empty for other values. Reads the internal slots without running user code.
#[op]
fn util_promise_details<'js>(value: values::Value<'js>) -> Vec<values::Value<'js>> {
    let Some(promise) = values::Promise::from_value(value.clone()) else {
        return Vec::new();
    };
    let ctx = value.ctx();

    match promise.status() {
        values::PromiseStatus::Pending => vec![ctx.number(0.0)],
        values::PromiseStatus::Fulfilled => vec![ctx.number(1.0), promise.result()],
        values::PromiseStatus::Rejected => vec![ctx.number(2.0), promise.result()],
    }
}

/// `[target, handler]` for a proxy and an empty list for other values.
#[op]
fn util_proxy_details<'js>(value: values::Value<'js>) -> Vec<values::Value<'js>> {
    value
        .proxy_details()
        .map(|(target, handler)| vec![target, handler])
        .unwrap_or_default()
}

/// `[isKeyValue, ...entries]` for a Map or Set iterator, with the entries V8's previewEntries
/// reports, and an empty list for other values. The iterator does not advance.
#[op]
fn util_preview_entries<'js>(value: values::Value<'js>) -> Vec<values::Value<'js>> {
    let Some((entries, is_key_value)) = value.collection_iterator_preview() else {
        return Vec::new();
    };

    let mut result = Vec::with_capacity(entries.len() + 1);
    result.push(value.ctx().boolean(is_key_value));
    result.extend(entries);
    result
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

/// Whether `node:util` colors inspected values by default. Color settings come from the
/// runtime's process environment, not the host's.
#[op]
fn console_colors_enabled(ctx: Ctx<'_>) -> values::Result<bool> {
    // A worker's stdout is a pipe to the parent thread, never a terminal.
    let terminal = tuki_core::stdio::redirected(ctx).is_none() && io::stdout().is_terminal();

    state::with_state(ctx, |state| {
        let config = state.get::<ProcessConfig>().ok();
        let variable = |name: &str| config.as_ref().and_then(|config| config.variable(name));

        Ok(console_colors(variable, terminal))
    })
}

/// Whether `console` output is colored, following Node's `getColorDepth() > 2` check
/// for its default `colorMode: 'auto'`.
fn console_colors<'a>(variable: impl Fn(&str) -> Option<&'a str>, terminal: bool) -> bool {
    let set = |name: &str| variable(name).is_some_and(|value| !value.is_empty());

    if let Some(force) = variable("FORCE_COLOR") {
        return matches!(force, "" | "1" | "true" | "2" | "3");
    }

    if !terminal || set("NODE_DISABLE_COLORS") || set("NO_COLOR") {
        return false;
    }

    let term = variable("TERM");

    if term == Some("dumb") {
        return false;
    }

    // Windows 10 and later terminals support at least 256 colors.
    if cfg!(windows) || set("TMUX") {
        return true;
    }

    if set("CI") {
        const CI_SERVICES: [&str; 8] = [
            "APPVEYOR",
            "BUILDKITE",
            "CIRCLECI",
            "DRONE",
            "GITEA_ACTIONS",
            "GITHUB_ACTIONS",
            "GITLAB_CI",
            "TRAVIS",
        ];

        return CI_SERVICES.iter().any(|name| variable(name).is_some())
            || variable("CI_NAME") == Some("codeship");
    }

    if let Some(version) = variable("TEAMCITY_VERSION") {
        return teamcity_supports_color(version);
    }

    if matches!(
        variable("TERM_PROGRAM"),
        Some("iTerm.app" | "HyperTerm" | "MacTerm" | "Apple_Terminal")
    ) {
        return true;
    }

    if matches!(variable("COLORTERM"), Some("truecolor" | "24bit")) {
        return true;
    }

    if let Some(term) = term
        && color_terminal(term)
    {
        return true;
    }

    set("COLORTERM")
}

/// Node's `TERM` name table and patterns for terminals with at least 16 colors.
fn color_terminal(term: &str) -> bool {
    const NAMES: [&str; 17] = [
        "eterm",
        "cons25",
        "console",
        "cygwin",
        "dtterm",
        "gnome",
        "hurd",
        "jfbterm",
        "konsole",
        "kterm",
        "mlterm",
        "mosh",
        "putty",
        "st",
        "rxvt-unicode-24bit",
        "terminator",
        "xterm-kitty",
    ];
    const PREFIXES: [&str; 5] = ["rxvt", "screen", "xterm", "vt100", "vt220"];
    const CONTAINS: [&str; 4] = ["ansi", "color", "linux", "direct"];

    if term.contains("truecolor") {
        return true;
    }

    let term = term.to_ascii_lowercase();

    NAMES.contains(&term.as_str())
        || PREFIXES.iter().any(|prefix| term.starts_with(prefix))
        || CONTAINS.iter().any(|part| term.contains(part))
        || console_size_name(&term)
}

/// Matches `/^con[0-9]*x[0-9]/`, such as `con132x43`.
fn console_size_name(term: &str) -> bool {
    let Some(rest) = term.strip_prefix("con") else {
        return false;
    };
    let rest = rest.trim_start_matches(|character: char| character.is_ascii_digit());

    rest.strip_prefix('x')
        .and_then(|rest| rest.chars().next())
        .is_some_and(|character| character.is_ascii_digit())
}

/// Matches `/^(9\.(0*[1-9]\d*)\.|\d{2,}\.)/`. TeamCity 9.1 added ANSI colors.
fn teamcity_supports_color(version: &str) -> bool {
    let major_digits = version.chars().take_while(char::is_ascii_digit).count();

    if major_digits >= 2 {
        return version[major_digits..].starts_with('.');
    }

    let Some(minor) = version.strip_prefix("9.") else {
        return false;
    };
    let minor_digits = minor.chars().take_while(char::is_ascii_digit).count();

    !minor[..minor_digits].trim_start_matches('0').is_empty()
        && minor[minor_digits..].starts_with('.')
}

extension! {
    name = "node",
    state = initialize,
    dependencies = ["encoding", "webidl", "blob", "url", "events", "workers"],
    grants = ["fs", "node-crypto", "console", "node-url", "node-stream", "node-net", "node-dgram", "node-dns", "node-ffi", "node-sqlite", "node-test", "node-tls", "node-http", "node-zlib", "node-wasi"],
    ops = [
        console_colors_enabled,
        util_type_brand,
        util_string_width,
        util_promise_details,
        util_proxy_details,
        util_preview_entries,
        util_system_errors,
        navigator_identity,
        parse_env_entries,
        read_env_file,
        process_config,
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
        worker_mark_uncloneable,
    ],
    modules = {
        tuki {
            Private "node/buffer" => ts("buffer/core.ts"),
            Private "node/buffer-accessors" => ts("buffer/accessors.ts"),
            Private "node/bootstrap" => ts("internal/bootstrap.ts"),
            Private "node/process-core" => ts("process/core.ts"),
            Private "node/warnings" => ts("process/warnings.ts"),
            Private "node/stdio-config" => ts("process/stdio_config.ts"),
            Private "node/mime" => ts("util/mime.ts"),
            Private "node/heap-statistics" => ts("internal/heap_statistics.ts"),
            Private "node/util-brands" => ts("util/brands.ts"),
            Private "node/inspect" => ts("util/inspect.ts"),
            Private "node/tty-color" => ts("tty/color.ts"),
            Private "node/domain-context" => ts("internal/domain_context.ts"),
            Private "node/source-map" => ts("module/source_map.ts"),
            Private "node/module-hooks" => ts("module/hooks.ts"),
            Private "node/errors" => ts("internal/errors.ts"),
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
            "util/types" => ts("util/types.ts"),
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

#[cfg(test)]
mod tests {
    use super::{console_size_name, teamcity_supports_color, terminal_columns};

    #[test]
    fn unicode_terminal_columns() {
        for (text, width) in [
            ("ASCII", 5),
            ("界", 2),
            ("e\u{301}", 1),
            ("🚀", 2),
            ("👩‍💻", 2),
            ("🇳🇵", 2),
            ("1️⃣", 2),
            ("\u{1b}a\n\u{85}", 1),
        ] {
            assert_eq!(terminal_columns(text), width, "{text:?}");
        }
    }

    #[test]
    fn console_size_names_follow_node_pattern() {
        assert!(console_size_name("con132x43"));
        assert!(console_size_name("conx2"));
        assert!(!console_size_name("con132x"));
        assert!(!console_size_name("console"));
    }

    #[test]
    fn teamcity_versions_follow_node_pattern() {
        assert!(teamcity_supports_color("9.1.0"));
        assert!(teamcity_supports_color("9.01."));
        assert!(teamcity_supports_color("10.0"));
        assert!(!teamcity_supports_color("9.0.5"));
        assert!(!teamcity_supports_color("9.0"));
        assert!(!teamcity_supports_color("8.10."));
        assert!(!teamcity_supports_color("10"));
    }
}
