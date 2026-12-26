use std::{
    collections::BTreeMap,
    env, fs, io,
    path::{Path, PathBuf},
};

mod compile;
mod config;
mod panic;
mod permissions;
mod release;
mod scripts;
mod standalone;
mod upgrade;
mod watch;

use clap::{Args, CommandFactory, FromArgMatches, Parser};
use tuki_runtime::{
    ProcessChdir, ProcessConfig, ProcessSignalEvents, ProcessUmask, error::TukiError,
};

#[derive(Parser, Debug)]
#[command(
    name = "tuki",
    version = tuki_runtime::version::version(),
    after_help = "Run without a file, --eval, or --print to start the REPL.\n\nCommands:\n  run [-n] <SCRIPT> [ARGS]...          Run a package.json script or node_modules/.bin executable\n  compile [OPTIONS] <ENTRYPOINT>       Build a standalone executable\n  upgrade [--version X.Y.Z] [--force]  Install a published Tuki release",
    disable_version_flag = true,
    about = "A lightweight JavaScript and TypeScript runtime",
    long_about = None,
)]
struct Cli {
    #[command(flatten)]
    runtime: RuntimeFlags,

    #[command(flatten)]
    permission_flags: permissions::PermissionFlags,

    /// Read settings from this file instead of the nearest tuki.json or tuki.jsonc
    #[arg(long, value_name = "FILE", conflicts_with = "no_config")]
    config: Option<String>,

    /// Do not read tuki.json or tuki.jsonc
    #[arg(long)]
    no_config: bool,

    /// Seed Math.random() for reproducible execution (does not affect cryptography)
    #[arg(long, allow_hyphen_values = true, value_name = "SEED")]
    random_seed: Option<i64>,

    /// SQLite file used by localStorage
    #[arg(long, value_name = "FILE")]
    localstorage_file: Option<String>,

    /// Zero-fill new Buffer instances (Tuki always zero-fills them)
    #[arg(long)]
    zero_fill_buffers: bool,

    /// Set the process title shown by tools such as ps
    #[arg(long, value_name = "TITLE", allow_hyphen_values = true)]
    title: Option<String>,

    /// Load environment variables from a dotenv file (repeatable)
    #[arg(long, value_name = "FILE")]
    env_file: Vec<String>,

    /// Load a dotenv file if it exists (repeatable)
    #[arg(long, value_name = "FILE")]
    env_file_if_exists: Vec<String>,

    /// Evaluate inline JavaScript
    #[arg(
        short = 'e',
        long,
        value_name = "CODE",
        allow_hyphen_values = true,
        conflicts_with = "print"
    )]
    eval: Option<String>,

    /// Evaluate inline JavaScript and print its completion value
    #[arg(short = 'p', long, value_name = "CODE", allow_hyphen_values = true)]
    print: Option<String>,

    /// Preload a module with CommonJS require (repeatable)
    #[arg(short = 'r', long, value_name = "MODULE")]
    require: Vec<String>,

    /// Preload an ES module (repeatable)
    #[arg(long, value_name = "MODULE")]
    import: Vec<String>,

    /// Restart the script when source files in its directory change
    #[arg(long, conflicts_with_all = ["eval", "print"])]
    watch: bool,

    /// Watch additional files or directories (repeatable)
    #[arg(long, value_name = "PATH", requires = "watch")]
    watch_path: Vec<String>,

    // One trailing positional must include the entrypoint itself. With
    // separate FILE and ARGS positionals, clap still interprets a known
    // runtime flag immediately after FILE (e.g. script --help).
    /// Script path followed by arguments passed to the script
    #[arg(value_name = "FILE_OR_ARG", trailing_var_arg = true)]
    args: Vec<String>,

    /// Print version
    #[arg(
        short = 'v',
        long = "version",
        short_alias = 'V',
        action = clap::ArgAction::Version
    )]
    version: Option<bool>,

    // Split from the first positional after parsing. Inline evaluation also uses this
    // field for its first forwarded argument.
    #[arg(skip)]
    file: Option<String>,
}

/// Runtime flags that `tuki.json` can also set and that `tuki compile` stores in the
/// executable it builds.
#[derive(Args, Debug, Clone, Default)]
pub struct RuntimeFlags {
    /// Disable LibJS's optimizing JIT and execute using the interpreter
    #[arg(long)]
    pub jitless: bool,

    /// Expose the synchronous global gc() function
    #[arg(long)]
    pub expose_gc: bool,

    /// Apply linked source maps in node_modules and generated code too
    #[arg(long, overrides_with = "no_enable_source_maps")]
    pub enable_source_maps: bool,

    /// Ignore sourceMappingURL comments (TypeScript maps still apply)
    #[arg(long, overrides_with = "enable_source_maps")]
    pub no_enable_source_maps: bool,

    /// Suppress default warning output (warning events still fire)
    #[arg(long)]
    pub no_warnings: bool,

    /// Print warning stack traces
    #[arg(long)]
    pub trace_warnings: bool,

    /// Suppress deprecation warnings
    #[arg(long)]
    pub no_deprecation: bool,

    /// Turn deprecation warnings into exceptions
    #[arg(long)]
    pub throw_deprecation: bool,

    /// Print deprecation warning stack traces
    #[arg(long)]
    pub trace_deprecation: bool,

    /// Emit pending deprecation warnings
    #[arg(long)]
    pub pending_deprecation: bool,

    /// Resolve missing relative imports to .ts, .js, .mts or .mjs files and index files
    #[arg(long)]
    pub sloppy_imports: bool,

    /// Read JSX options from this file instead of ./tsconfig.json or ./jsconfig.json
    #[arg(long, value_name = "FILE")]
    pub tsconfig_path: Option<String>,
}

impl RuntimeFlags {
    /// Apply the settings of a configuration file that no flag overrides.
    pub fn apply(&mut self, config: &config::Config) {
        let settings = &config.runtime;

        for (flag, setting) in [
            (&mut self.jitless, settings.jitless),
            (&mut self.expose_gc, settings.expose_gc),
            (&mut self.no_warnings, settings.no_warnings),
            (&mut self.trace_warnings, settings.trace_warnings),
            (&mut self.no_deprecation, settings.no_deprecation),
            (&mut self.throw_deprecation, settings.throw_deprecation),
            (&mut self.trace_deprecation, settings.trace_deprecation),
            (&mut self.pending_deprecation, settings.pending_deprecation),
            (&mut self.sloppy_imports, settings.sloppy_imports),
        ] {
            *flag |= setting.unwrap_or(false);
        }

        if !self.enable_source_maps && !self.no_enable_source_maps {
            match settings.enable_source_maps {
                Some(true) => self.enable_source_maps = true,
                Some(false) => self.no_enable_source_maps = true,
                None => {}
            }
        }

        if self.tsconfig_path.is_none()
            && let Some(path) = &settings.tsconfig_path
        {
            self.tsconfig_path = Some(config.resolve(path).to_string_lossy().into_owned());
        }
    }

    /// The boolean flags in `process.execArgv` form.
    pub fn switches(&self) -> Vec<String> {
        [
            (self.expose_gc, "--expose-gc"),
            (self.enable_source_maps, "--enable-source-maps"),
            (self.no_enable_source_maps, "--no-enable-source-maps"),
            (self.no_warnings, "--no-warnings"),
            (self.trace_warnings, "--trace-warnings"),
            (self.no_deprecation, "--no-deprecation"),
            (self.throw_deprecation, "--throw-deprecation"),
            (self.trace_deprecation, "--trace-deprecation"),
            (self.pending_deprecation, "--pending-deprecation"),
            (self.sloppy_imports, "--sloppy-imports"),
        ]
        .into_iter()
        .filter(|(enabled, _)| *enabled)
        .map(|(_, flag)| flag.to_owned())
        .collect()
    }
}

/// The name the process was started with and the path of its executable.
pub(crate) fn executable_paths() -> (String, String) {
    let argv0 = env::args_os()
        .next()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    let exec_path = env::current_exe()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| argv0.clone());

    (argv0, exec_path)
}

/// The host environment, with entries from dotenv files that it does not already set.
pub(crate) fn host_environment(file_env: &[(String, String)]) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = env::vars_os()
        // Windows keeps the working directory of each drive in hidden variables such as
        // `=C:`. libuv leaves them out of Node's process.env, and child processes cannot
        // be given them back as ordinary variables.
        .filter(|(name, _)| !(cfg!(windows) && name.to_string_lossy().starts_with('=')))
        .map(|(name, value)| {
            (
                name.to_string_lossy().into_owned(),
                value.to_string_lossy().into_owned(),
            )
        })
        .collect();
    for (key, value) in file_env {
        if !env.iter().any(|(name, _)| env_name_eq(name, key)) {
            env.push((key.clone(), value.clone()));
        }
    }

    env
}

/// Build `process` metadata from the host, as Node does for its own entrypoint.
fn process_config(
    cli: &Cli,
    file_env: &[(String, String)],
    exec_argv: Vec<String>,
) -> ProcessConfig {
    let (argv0, exec_path) = executable_paths();

    let mut argv = Vec::with_capacity(cli.args.len() + 2);

    argv.push(exec_path.clone());
    if let Some(file) = &cli.file {
        if cli.eval.is_some() || cli.print.is_some() {
            argv.push(file.clone());
        } else {
            let script = std::path::absolute(Path::new(file))
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_else(|_| file.clone());
            argv.push(script);
        }
    }
    argv.extend(cli.args.iter().cloned());

    ProcessConfig {
        argv,
        argv0,
        exec_argv,
        exec_path,
        env: host_environment(file_env),
    }
}

fn env_name_eq(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn env_files<'a>(cli: &'a Cli, matches: &clap::ArgMatches) -> Vec<(usize, &'a String, bool)> {
    let mut files = Vec::new();
    for (id, paths, optional) in [
        ("env_file", &cli.env_file, false),
        ("env_file_if_exists", &cli.env_file_if_exists, true),
    ] {
        if let Some(indices) = matches.indices_of(id) {
            files.extend(
                indices
                    .zip(paths)
                    .map(|(index, path)| (index, path, optional)),
            );
        }
    }
    files.sort_by_key(|(index, _, _)| *index);
    files
}

fn runtime_args(cli: &Cli, matches: &clap::ArgMatches) -> Vec<String> {
    let mut flags = Vec::new();
    if cli.runtime.jitless {
        flags.push("--jitless".into());
    }
    if let Some(seed) = cli.random_seed {
        flags.push(format!("--random-seed={seed}"));
    }
    if let Some(path) = &cli.localstorage_file {
        flags.push(format!("--localstorage-file={path}"));
    }
    if let Some(title) = &cli.title {
        flags.push(format!("--title={title}"));
    }
    if let Some(path) = &cli.runtime.tsconfig_path {
        flags.push(format!("--tsconfig-path={path}"));
    }
    flags.extend(cli.runtime.switches());
    if cli.zero_fill_buffers {
        flags.push("--zero-fill-buffers".into());
    }
    for (_, path, optional) in env_files(cli, matches) {
        flags.push(format!(
            "{}={path}",
            if optional {
                "--env-file-if-exists"
            } else {
                "--env-file"
            }
        ));
    }
    for (flag, modules) in [("--require", &cli.require), ("--import", &cli.import)] {
        for module in modules {
            flags.push(flag.into());
            flags.push(module.clone());
        }
    }
    for (flag, code) in [("--eval", &cli.eval), ("--print", &cli.print)] {
        if let Some(code) = code {
            flags.push(flag.into());
            flags.push(code.clone());
        }
    }
    flags
}

fn read_env_files(cli: &Cli, matches: &clap::ArgMatches) -> Result<Vec<(String, String)>, String> {
    let mut entries = BTreeMap::new();
    for (_, path, optional) in env_files(cli, matches) {
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(err) if optional && err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => return Err(format!("{path}: {err}")),
        };
        for (name, value) in tuki_runtime::parse_env(&String::from_utf8_lossy(&bytes)) {
            let key = if cfg!(windows) {
                name.to_ascii_uppercase()
            } else {
                name
            };
            entries.insert(key, value);
        }
    }
    Ok(entries.into_iter().collect())
}

/// The source of the module that runs `--eval` and `--print` input as Node does.
fn eval_driver(code: &str, print: bool, script: bool) -> String {
    let options = serde_json::json!({ "source": code, "print": print, "script": script });

    format!("const options = {options};\n{}", include_str!("eval.mjs"))
}

/// Run inline code like Node: as a script with the `[eval]` CommonJS bindings, or as the
/// ES module `[eval1]` when it uses module syntax. Built-in modules are globals in both.
async fn evaluate_inline(
    tuki: &mut tuki_runtime::Tuki,
    code: &str,
    print: bool,
) -> Result<(), TukiError> {
    if !tuki_runtime::eval_has_module_syntax(code) {
        return tuki
            .execute_main(&eval_driver(code, print, true), Some("[eval]-wrapper.mjs"))
            .await;
    }

    if print {
        return tuki
            .execute_main(
                "const error = new Error('--print cannot be used with ESM input');\n\
                 error.code = 'ERR_EVAL_ESM_CANNOT_PRINT';\nthrow error;",
                Some("[eval]-wrapper.mjs"),
            )
            .await;
    }

    tuki.preload(&eval_driver(code, false, false), "[eval]-wrapper.mjs")
        .await?;
    tuki.execute_main(code, Some("[eval1]")).await
}

/// Run the entrypoint and return its exit code. The runtime is dropped before the
/// caller exits, so retained JavaScript values are released first.
async fn run(
    cli: &Cli,
    file_env: &[(String, String)],
    exec_argv: Vec<String>,
    policy: tuki_runtime::permissions::PermissionsContainer,
) -> i32 {
    let mut tuki = match tuki_runtime::builder()
        .permissions(policy)
        .state(process_config(cli, file_env, exec_argv))
        .state(ProcessSignalEvents)
        .state(ProcessUmask)
        .state(ProcessChdir)
        .random_seed(cli.random_seed.map(|seed| seed as u64))
        .expose_gc(cli.runtime.expose_gc)
        .sloppy_imports(cli.runtime.sloppy_imports)
        .tsconfig_path(cli.runtime.tsconfig_path.as_ref().map(PathBuf::from))
        .build()
    {
        Ok(tuki) => tuki,
        Err(err) => {
            eprintln!("{err}");
            return 1;
        }
    };

    // `process_config` has read the arguments, so the title may now overwrite them.
    if let Some(title) = &cli.title {
        tuki_runtime::set_host_process_title(title);
    }

    if !cli.require.is_empty() || !cli.import.is_empty() {
        let mut source = String::from(
            "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\n",
        );
        for module in &cli.require {
            source.push_str(&format!(
                "require({});\n",
                serde_json::to_string(module).unwrap()
            ));
        }
        for module in &cli.import {
            source.push_str(&format!(
                "await import({});\n",
                serde_json::to_string(module).unwrap()
            ));
        }
        if let Err(err) = tuki.preload(&source, "__tuki_preload__.mjs").await {
            return match err {
                TukiError::Exit(code) => code,
                err => {
                    eprintln!("{err}");
                    1
                }
            };
        }
    }

    let inline = cli
        .eval
        .as_deref()
        .map(|code| (code, false))
        .or(cli.print.as_deref().map(|code| (code, true)));
    let result = if let Some((code, print)) = inline {
        evaluate_inline(&mut tuki, code, print).await
    } else if let Some(file) = &cli.file {
        tuki.execute_main_module(file).await
    } else {
        tuki.execute_main(
            "import { start } from 'node:repl';\nstart({ useGlobal: true });",
            Some("__tuki_repl__.mjs"),
        )
        .await
    };

    match result {
        Ok(()) => tuki.exit_code().unwrap_or(0),
        Err(TukiError::Exit(code)) => code,
        Err(err) => {
            eprintln!("{err}");
            1
        }
    }
}

/// The arguments clap parses. `node --version` and `node -v` print the Node version Tuki
/// is compatible with, as tools that check `node -v` expect.
fn cli_arguments(as_node: bool) -> Vec<std::ffi::OsString> {
    let mut arguments: Vec<_> = env::args_os().collect();

    if as_node && arguments.len() == 2 && (arguments[1] == "--version" || arguments[1] == "-v") {
        arguments.splice(1.., ["--print".into(), "process.version".into()]);
    }

    arguments
}

fn main() {
    // Installed first so that panics during startup are reported too.
    panic::install();

    // An executable built by `tuki compile` passes every argument to its application.
    if let Some(payload) = standalone::payload() {
        std::process::exit(standalone::run(payload));
    }

    // Started as `node` (through the `tuki run` shim), the arguments are Node's, so a
    // script named run or upgrade still runs.
    let as_node = scripts::invoked_as_node();

    // Reserve only the first literal argument; ./upgrade and -- upgrade remain script paths.
    let mut args = env::args_os().skip(1);
    let first = if as_node { None } else { args.next() };
    if first.as_ref().is_some_and(|arg| arg == "upgrade") {
        let code = match upgrade::command(args) {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("Upgrade failed: {error}");
                1
            }
        };
        std::process::exit(code);
    }
    if first.as_ref().is_some_and(|arg| arg == "run") {
        scripts::exit(scripts::command(args));
    }
    if first.as_ref().is_some_and(|arg| arg == "compile") {
        let code = match compile::command(args) {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("Compilation failed: {error}");
                1
            }
        };
        std::process::exit(code);
    }

    let matches = Cli::command().get_matches_from(cli_arguments(as_node));

    // SAFETY: This executable owns the process. It reads the host arguments only while
    // starting, before `process.title` or `--title` can change them.
    unsafe { tuki_runtime::enable_host_process_title() };

    let mut cli = Cli::from_arg_matches(&matches).unwrap_or_else(|err| err.exit());
    if !cli.args.is_empty() {
        cli.file = Some(cli.args.remove(0));
    }
    let config = match config::load(&config::Selection::new(
        cli.config.as_deref(),
        cli.no_config,
    )) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    };
    if let Some(config) = &config {
        cli.runtime.apply(config);
    }
    let policy = match cli
        .permission_flags
        .build(config.as_ref().and_then(|config| {
            config
                .permissions
                .as_ref()
                .map(|policy| (policy, config.directory()))
        })) {
        Ok(policy) => policy,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    };
    if policy.is_enabled() {
        // Draft implementation: remove this warning only after complete native
        // capability coverage has been reviewed.
        eprintln!("Warning: permission enforcement is experimental and incomplete.");
        if cli.watch {
            eprintln!("--watch is not supported with permissions yet");
            std::process::exit(1);
        }
    }
    if cli.watch {
        let Some(file) = &cli.file else {
            eprintln!("--watch requires a script file");
            std::process::exit(1);
        };
        let mut child_args = runtime_args(&cli, &matches);
        // The flags already include the configuration file's settings.
        child_args.push("--no-config".into());
        child_args.push("--".into());
        child_args.push(file.clone());
        child_args.extend(cli.args.iter().cloned());
        if let Some(title) = &cli.title {
            tuki_runtime::set_host_process_title(title);
        }
        let result = watch::run(
            file,
            &cli.watch_path,
            &cli.env_file,
            &cli.env_file_if_exists,
            &child_args,
        );
        let code = match result {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("{error}");
                1
            }
        };
        std::process::exit(code);
    }
    let file_env = match read_env_files(&cli, &matches) {
        Ok(entries) => entries,
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    };
    if cli.runtime.jitless {
        // SAFETY: The CLI is still single-threaded, before Tokio or LibJS
        // starts any threads. LibJS reads this option during VM creation.
        unsafe {
            env::set_var("LIBJS_JIT", "off");
            env::set_var("LIBWASM_JIT", "off");
        };
    }

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    let code = match runtime {
        Ok(runtime) => runtime.block_on(run(&cli, &file_env, runtime_args(&cli, &matches), policy)),
        Err(err) => {
            eprintln!("Failed to start the async runtime: {err}");
            1
        }
    };

    // Pending native work is abandoned here, matching `process.exit()` in Node.
    std::process::exit(code);
}
