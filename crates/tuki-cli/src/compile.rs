//! `tuki compile`: build a standalone executable that runs an application without Tuki
//! or the project being installed.
//!
//! The command loads the entrypoint's module graph with the runtime's own resolver,
//! compiles TypeScript and JSX ahead of time, and stores the modules and other files in
//! a read-only filesystem. libsui adds that payload to a copy of a Tuki executable: this
//! one, or the published executable of the same version for another platform.

use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    ffi::OsString,
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

use clap::Parser;
use tuki_runtime::vfs::{FileAccessLog, VfsBuilder};

use crate::{
    RuntimeFlags,
    config::{self, Assets, Config},
    release::{self, Result, TARGETS},
    standalone::{EmbeddedOptions, SECTION},
};

#[derive(Parser, Debug)]
#[command(
    name = "tuki compile",
    about = "Build a standalone executable that runs a script without Tuki installed"
)]
struct Args {
    /// The module the executable runs [default: compile.entrypoint in tuki.json]
    #[arg(value_name = "ENTRYPOINT")]
    entrypoint: Option<String>,

    /// The executable to write [default: the entrypoint's name]
    #[arg(short, long, value_name = "PATH")]
    output: Option<String>,

    /// The platform to build for [default: this platform]
    #[arg(long, value_name = "TARGET", value_parser = TARGETS)]
    target: Option<String>,

    /// Embed files, directories or glob patterns that no module imports (repeatable)
    #[arg(long, value_name = "PATH")]
    include: Vec<String>,

    /// Leave out files, directories or glob patterns from --include, packages and
    /// assets (repeatable)
    #[arg(long, value_name = "PATH")]
    exclude: Vec<String>,

    /// Embed a file, directory or glob pattern for node:sea, under KEY if given
    /// (repeatable)
    #[arg(long, value_name = "[KEY=]PATH")]
    asset: Vec<String>,

    /// Read settings from this file instead of the nearest tuki.json or tuki.jsonc
    #[arg(long, value_name = "FILE", conflicts_with = "no_config")]
    config: Option<String>,

    /// Do not read tuki.json or tuki.jsonc
    #[arg(long)]
    no_config: bool,

    #[command(flatten)]
    runtime: RuntimeFlags,
}

/// Paths and patterns from the command line, relative to the working directory, or from
/// the configuration file, relative to its directory.
struct Patterns {
    base: PathBuf,
    values: Vec<String>,
}

/// The settings of one compilation, after the command line overrides the
/// configuration file.
struct Settings {
    entrypoint: PathBuf,
    output: PathBuf,
    target: Option<String>,
    include: Patterns,
    exclude: Patterns,
    assets: Vec<AssetSpec>,
    runtime: RuntimeFlags,
}

struct AssetSpec {
    base: PathBuf,
    key: Option<String>,
    path: String,
}

pub fn command(args: impl IntoIterator<Item = OsString>) -> Result<()> {
    let args = Args::parse_from(std::iter::once(OsString::from("tuki compile")).chain(args));
    let config = config::load(&config::Selection::new(
        args.config.as_deref(),
        args.no_config,
    ))?;
    let settings = settings(args, config.as_ref())?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;

    runtime.block_on(compile(settings))
}

fn settings(args: Args, config: Option<&Config>) -> Result<Settings> {
    let cwd = std::env::current_dir()?;
    let compile = config.map(|config| &config.compile);
    let from_config = |value: Option<&String>| {
        config
            .zip(value)
            .map(|(config, value)| config.resolve(value))
    };
    let entrypoint = match args.entrypoint {
        Some(entrypoint) => cwd.join(entrypoint),
        None => from_config(compile.and_then(|compile| compile.entrypoint.as_ref()))
            .ok_or("no entrypoint; pass one or set compile.entrypoint in tuki.json")?,
    };
    let target = args
        .target
        .or_else(|| compile.and_then(|compile| compile.target.clone()));
    let windows = target
        .as_deref()
        .map_or(cfg!(windows), |target| target.contains("windows"));
    let mut output = match args.output {
        Some(output) => cwd.join(output),
        None => match from_config(compile.and_then(|compile| compile.output.as_ref())) {
            Some(output) => output,
            None => cwd.join(
                entrypoint
                    .file_stem()
                    .ok_or("the entrypoint has no file name")?,
            ),
        },
    };

    if windows
        && output
            .extension()
            .is_none_or(|extension| extension != "exe")
    {
        let mut name = output.clone().into_os_string();

        name.push(".exe");
        output = PathBuf::from(name);
    }

    let patterns = |values: Vec<String>, configured: Option<&Vec<String>>| match (
        values.is_empty(),
        config.zip(configured),
    ) {
        (true, Some((config, configured))) => Patterns {
            base: config.directory().to_path_buf(),
            values: configured.clone(),
        },
        _ => Patterns {
            base: cwd.clone(),
            values,
        },
    };
    let include = patterns(
        args.include,
        compile.and_then(|compile| compile.include.as_ref()),
    );
    let exclude = patterns(
        args.exclude,
        compile.and_then(|compile| compile.exclude.as_ref()),
    );
    let assets = if !args.asset.is_empty() {
        args.asset
            .iter()
            .map(|spec| parse_asset(&cwd, spec))
            .collect()
    } else {
        match config.zip(compile.and_then(|compile| compile.assets.as_ref())) {
            Some((config, Assets::List(paths))) => paths
                .iter()
                .map(|path| AssetSpec {
                    base: config.directory().to_path_buf(),
                    key: None,
                    path: path.clone(),
                })
                .collect(),
            Some((config, Assets::Map(map))) => map
                .iter()
                .map(|(key, path)| AssetSpec {
                    base: config.directory().to_path_buf(),
                    key: Some(key.clone()),
                    path: path.clone(),
                })
                .collect(),
            None => Vec::new(),
        }
    };
    let mut runtime = args.runtime;

    if let Some(config) = config {
        if config.permissions.is_some() {
            return Err("tuki compile does not support permission policies yet".into());
        }
        runtime.apply(config);
    }

    Ok(Settings {
        entrypoint,
        output,
        target,
        include,
        exclude,
        assets,
        runtime,
    })
}

/// `KEY=PATH` names an asset. A plain path is its own key.
fn parse_asset(base: &Path, spec: &str) -> AssetSpec {
    match spec.split_once('=') {
        Some((key, path)) if !key.is_empty() && !path.is_empty() => AssetSpec {
            base: base.to_path_buf(),
            key: Some(key.to_owned()),
            path: path.to_owned(),
        },
        _ => AssetSpec {
            base: base.to_path_buf(),
            key: None,
            path: spec.to_owned(),
        },
    }
}

fn is_glob(value: &str) -> bool {
    value.contains(['*', '?', '[', '{'])
}

/// A path with `/` separators, as glob patterns and embedded paths spell it.
fn slashes(path: &Path) -> String {
    let text = path.to_string_lossy();

    if cfg!(windows) {
        text.replace('\\', "/")
    } else {
        text.into_owned()
    }
}

/// `fs::canonicalize` without the `\\?\` prefix Windows adds, so that canonical paths
/// compare with the module paths the runtime reports, which come from `file:` URLs.
fn canonicalize(path: impl AsRef<Path>) -> std::io::Result<PathBuf> {
    let canonical = fs::canonicalize(path)?;

    #[cfg(windows)]
    if let Some(text) = canonical.to_str() {
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{rest}")));
        }

        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(rest));
        }
    }

    Ok(canonical)
}

/// Resolve the links in the longest existing prefix of `path`, so that patterns compare
/// with the canonical paths of embedded files.
fn canonical_prefix(path: &Path) -> PathBuf {
    let mut existing = path;
    let mut rest = Vec::new();

    loop {
        if let Ok(canonical) = canonicalize(existing) {
            let mut result = canonical;

            result.extend(rest.iter().rev());
            return result;
        }

        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_owned());
                existing = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// A glob pattern as an absolute canonical directory and the pattern below it.
fn split_glob(base: &Path, pattern: &str) -> (PathBuf, String) {
    let pattern = pattern.replace('\\', "/");
    let absolute = Path::new(&pattern).is_absolute();
    let segments: Vec<&str> = pattern.split('/').collect();
    let literal = segments
        .iter()
        .take_while(|segment| !is_glob(segment))
        .count()
        .min(segments.len().saturating_sub(1));
    let prefix: PathBuf = segments[..literal].iter().collect();
    let directory = if absolute && literal == 0 {
        PathBuf::from("/")
    } else {
        base.join(prefix)
    };
    let directory = canonical_prefix(&normalize(&directory));
    let rest = segments[literal..].join("/");

    (directory, rest)
}

/// Remove `.` and `..` components without touching the filesystem.
fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();

    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            component => result.push(component),
        }
    }

    result
}

/// Files and directories that `--exclude` leaves out.
struct Exclusions {
    paths: Vec<PathBuf>,
    globs: Vec<String>,
}

impl Exclusions {
    fn new(patterns: &Patterns) -> Self {
        let mut paths = Vec::new();
        let mut globs = Vec::new();

        for value in &patterns.values {
            if is_glob(value) {
                let (directory, rest) = split_glob(&patterns.base, value);

                globs.push(format!(
                    "{}/{rest}",
                    slashes(&directory).trim_end_matches('/')
                ));
            } else {
                paths.push(canonical_prefix(&normalize(&patterns.base.join(value))));
            }
        }

        Self { paths, globs }
    }

    fn excludes(&self, path: &Path) -> bool {
        let text = slashes(path);

        self.paths.iter().any(|excluded| path.starts_with(excluded))
            || self
                .globs
                .iter()
                .any(|glob| fast_glob::glob_match(glob, &text))
    }
}

/// The files to embed, by canonical path, and the links between them.
#[derive(Default)]
struct Files {
    files: BTreeSet<PathBuf>,
    symlinks: BTreeMap<PathBuf, PathBuf>,
    walked: HashSet<PathBuf>,
}

impl Files {
    fn add_file(&mut self, path: &Path) -> Result<()> {
        let canonical =
            canonicalize(path).map_err(|error| format!("{}: {error}", path.display()))?;

        if canonical.is_file() {
            self.files.insert(canonical);
        }

        Ok(())
    }

    /// Add every file below `directory` that is not excluded. `skip_packages` leaves out
    /// nested `node_modules` directories, which packages only reach through resolution.
    fn add_directory(
        &mut self,
        directory: &Path,
        exclusions: &Exclusions,
        skip_packages: bool,
        filter: &dyn Fn(&Path) -> bool,
    ) -> Result<()> {
        let directory =
            canonicalize(directory).map_err(|error| format!("{}: {error}", directory.display()))?;

        if !self.walked.insert(directory.clone()) {
            return Ok(());
        }

        let entries = fs::read_dir(&directory)
            .map_err(|error| format!("{}: {error}", directory.display()))?;

        for entry in entries {
            let entry = entry.map_err(|error| format!("{}: {error}", directory.display()))?;
            let path = entry.path();
            let kind = entry.file_type()?;

            if exclusions.excludes(&path)
                || (skip_packages && kind.is_dir() && entry.file_name() == "node_modules")
            {
                continue;
            }

            if kind.is_symlink() {
                let Ok(target) = canonicalize(&path) else {
                    // A dangling link cannot be read anyway.
                    continue;
                };

                self.symlinks.insert(path.clone(), target.clone());

                if target.is_dir() {
                    self.add_directory(&target, exclusions, skip_packages, filter)?;
                } else if target.is_file() && filter(&target) {
                    self.files.insert(target);
                }
            } else if kind.is_dir() {
                self.add_directory(&path, exclusions, skip_packages, filter)?;
            } else if kind.is_file() && filter(&path) {
                self.files.insert(path);
            }
        }

        Ok(())
    }

    /// Add the files that match `pattern` below its literal prefix.
    fn add_glob(
        &mut self,
        base: &Path,
        pattern: &str,
        exclusions: &Exclusions,
    ) -> Result<Vec<PathBuf>> {
        let (directory, rest) = split_glob(base, pattern);
        let glob = format!("{}/{rest}", slashes(&directory).trim_end_matches('/'));
        let mut found = Files::default();

        if directory.is_dir() {
            found.add_directory(&directory, exclusions, false, &|path| {
                fast_glob::glob_match(&glob, slashes(path))
            })?;
        }

        let matches: Vec<PathBuf> = found.files.iter().cloned().collect();

        self.files.extend(found.files);
        self.symlinks.extend(found.symlinks);

        Ok(matches)
    }
}

/// The root directory of the package that contains `path`, inside `node_modules`.
fn package_root(path: &Path) -> Option<PathBuf> {
    let components: Vec<Component<'_>> = path.components().collect();
    let index = components
        .iter()
        .rposition(|component| component.as_os_str() == "node_modules")?;
    let name = components.get(index + 1)?;
    let length = if name.as_os_str().to_string_lossy().starts_with('@') {
        index + 3
    } else {
        index + 2
    };

    // The module itself is not the package directory.
    (length < components.len()).then(|| components[..length].iter().collect())
}

/// The deepest directory that contains every path.
fn common_ancestor<'a>(paths: impl IntoIterator<Item = &'a Path>) -> Option<PathBuf> {
    let mut common: Option<PathBuf> = None;

    for path in paths {
        let directory = path.parent().unwrap_or(path);

        common = Some(match common {
            None => directory.to_path_buf(),
            Some(common) => {
                let mut shared = PathBuf::new();

                for (left, right) in common.components().zip(directory.components()) {
                    if left != right {
                        break;
                    }

                    shared.push(left);
                }

                shared
            }
        });
    }

    common.filter(|common| common.has_root())
}

/// The `/`-separated path of `path` below `base`.
fn relative(base: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(base).ok()?;
    let segments: Vec<String> = relative
        .components()
        .map(|component| component.as_os_str().to_str().map(str::to_owned))
        .collect::<Option<_>>()?;

    Some(segments.join("/"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Format {
    MachO,
    Elf,
    Pe,
}

impl Format {
    fn name(self) -> &'static str {
        match self {
            Self::MachO => "Mach-O",
            Self::Elf => "ELF",
            Self::Pe => "PE",
        }
    }
}

/// The executable format of `target`, or of this platform.
fn format(target: Option<&str>) -> Format {
    match target {
        Some(target) if target.contains("apple") => Format::MachO,
        Some(target) if target.contains("windows") => Format::Pe,
        Some(_) => Format::Elf,
        None if cfg!(target_vendor = "apple") => Format::MachO,
        None if cfg!(windows) => Format::Pe,
        None => Format::Elf,
    }
}

/// The executable the application is added to: this one, or the published executable
/// of the same version for another platform.
async fn base_executable(target: Option<&str>) -> Result<PathBuf> {
    let Some(target) = target.filter(|target| Some(*target) != release::host_target()) else {
        return Ok(std::env::current_exe()?);
    };
    let version = tuki_runtime::version::version();
    let directory = release::cache_directory()?
        .join("runtimes")
        .join(format!("v{version}"))
        .join(target);
    let executable = directory.join(if target.contains("windows") {
        "tuki.exe"
    } else {
        "tuki"
    });

    if executable.is_file() {
        return Ok(executable);
    }

    fs::create_dir_all(&directory)?;
    eprintln!("Downloading Tuki {version} for {target}...");

    let staging = tempfile::Builder::new()
        .prefix(".download-")
        .tempdir_in(&directory)?;
    let downloaded = staging.path().join("tuki");

    release::download_executable(&release::client()?, version, target, &downloaded)
        .await
        .map_err(|error| format!("cannot download Tuki {version} for {target}: {error}"))?;

    match fs::rename(&downloaded, &executable) {
        Ok(()) => {}
        // Another compilation cached the same executable first.
        Err(_) if executable.is_file() => {}
        Err(error) => return Err(error.into()),
    }

    Ok(executable)
}

/// Add the payload to `base`, an executable in `format`.
fn embed(base: &[u8], format: Format, payload: Vec<u8>) -> Result<Vec<u8>> {
    let mut output = Vec::with_capacity(base.len() + payload.len() + 64 * 1024);
    let failed =
        |error: libsui::Error| format!("cannot add the application to the executable: {error}");
    let matches = match format {
        Format::MachO => libsui::utils::is_macho(base),
        Format::Elf => libsui::utils::is_elf(base),
        Format::Pe => libsui::utils::is_pe(base),
    };

    if !matches {
        return Err(format!(
            "the runtime executable is not a {} executable",
            format.name()
        )
        .into());
    }

    match format {
        Format::MachO => libsui::Macho::from(base.to_vec())
            .and_then(|macho| macho.write_section(SECTION, payload))
            .and_then(|macho| macho.build_and_sign(&mut output)),
        Format::Pe => libsui::PortableExecutable::from(base)
            .and_then(|pe| pe.write_resource(SECTION, payload))
            .and_then(|pe| pe.build(&mut output)),
        Format::Elf => libsui::Elf::new(base).append(SECTION, &payload, &mut output),
    }
    .map_err(failed)?;

    Ok(output)
}

/// Write the executable next to its final path, then move it into place.
fn write_executable(path: &Path, bytes: &[u8]) -> Result<()> {
    let directory = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));

    fs::create_dir_all(directory)?;

    if path.is_dir() {
        return Err(format!("{} is a directory", path.display()).into());
    }

    let mut file = tempfile::Builder::new()
        .prefix(".tuki-compile-")
        .tempfile_in(directory)?;

    file.write_all(bytes)?;
    file.as_file().sync_all()?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        fs::set_permissions(file.path(), fs::Permissions::from_mode(0o755))?;
    }

    file.persist(path).map_err(|error| error.error)?;

    Ok(())
}

fn megabytes(bytes: usize) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}

async fn compile(settings: Settings) -> Result<()> {
    let entrypoint = canonicalize(&settings.entrypoint)
        .map_err(|error| format!("{}: {error}", settings.entrypoint.display()))?;
    let target = settings.target.as_deref().or(release::host_target());
    let base_path = base_executable(target).await?;
    let format = format(target);
    #[cfg(feature = "typescript")]
    let windows = format == Format::Pe;
    let log = Arc::new(FileAccessLog::default());
    let tuki = tuki_runtime::builder()
        .sloppy_imports(settings.runtime.sloppy_imports)
        .tsconfig_path(settings.runtime.tsconfig_path.as_ref().map(PathBuf::from))
        .file_access_log(log.clone())
        .build()?;
    let graph = tuki.collect_module_graph(std::slice::from_ref(&entrypoint))?;

    for unresolved in &graph.unresolved {
        eprintln!(
            "Warning: {} refers to {:?}, which was not embedded: {}",
            unresolved.referrer.display(),
            unresolved.specifier,
            unresolved.reason
        );
    }

    let exclusions = Exclusions::new(&settings.exclude);
    let mut files = Files::default();
    let accessed = log.snapshot();

    files.files.extend(graph.modules.iter().cloned());

    for path in graph.files.iter().chain(&accessed.files) {
        files.add_file(path)?;
    }

    // Packages may read their own files at run time, so whole packages are embedded.
    let packages: BTreeSet<PathBuf> = graph
        .modules
        .iter()
        .filter_map(|module| package_root(module))
        .collect();

    for package in &packages {
        files.add_directory(package, &exclusions, true, &|_| true)?;
    }

    for value in &settings.include.values {
        if is_glob(value) {
            files.add_glob(&settings.include.base, value, &exclusions)?;
            continue;
        }

        let path = settings.include.base.join(value);
        let metadata = fs::metadata(&path).map_err(|error| format!("{value}: {error}"))?;

        if metadata.is_dir() {
            files.add_directory(&path, &exclusions, false, &|_| true)?;
        } else {
            files.add_file(&path)?;
        }
    }

    // JSX files that only a computed import loads are compiled at run time with the
    // project's JSX options.
    let project_file = settings
        .runtime
        .tsconfig_path
        .as_ref()
        .map(PathBuf::from)
        .or_else(|| {
            ["tsconfig.json", "jsconfig.json"]
                .into_iter()
                .map(PathBuf::from)
                .find(|path| path.is_file())
        })
        .and_then(|path| canonicalize(path).ok());

    if let Some(path) = &project_file {
        files.files.insert(path.clone());
    }

    let assets = collect_assets(&settings.assets, &exclusions)?;
    let base = common_ancestor(files.files.iter().map(PathBuf::as_path))
        .ok_or("the embedded files do not share a root directory")?;
    let mut builder = VfsBuilder::new();

    for path in &files.files {
        let name = relative(&base, path)
            .ok_or_else(|| format!("{} cannot be embedded", path.display()))?;
        let bytes = fs::read(path).map_err(|error| format!("{}: {error}", path.display()))?;

        builder.add_file(&name, &bytes, is_executable(path))?;
    }

    for (link, target) in accessed.symlinks.iter().chain(&files.symlinks) {
        let Some(parent) = link.parent().and_then(|parent| canonicalize(parent).ok()) else {
            continue;
        };
        let Some(name) = link.file_name() else {
            continue;
        };
        let Ok(target) = canonicalize(target) else {
            continue;
        };

        // Links outside the application, such as /tmp on macOS, are already resolved
        // in the canonical paths of its files.
        if let (Some(link), Some(target)) = (
            relative(&base, &parent.join(name)),
            relative(&base, &target),
        ) && !link.is_empty()
            && link != target
            && !builder.has_path(&link)
        {
            builder.add_symlink(&link, &target)?;
        }
    }

    #[cfg(feature = "typescript")]
    for module in &graph.modules {
        let Some(name) = relative(&base, module) else {
            continue;
        };
        let identity = tuki_runtime::vfs::file_url(windows, &name);

        if let Some(compiled) = tuki.compile_module_ahead(module, &identity)? {
            builder.add_module(
                &name,
                &compiled.javascript,
                Some(&compiled.source_map),
                compiled.commonjs,
            )?;
        }
    }

    for (key, path) in &assets {
        let bytes = fs::read(path).map_err(|error| format!("{}: {error}", path.display()))?;

        builder.add_asset(key, &bytes)?;
    }

    let mut exec_argv = Vec::new();

    if settings.runtime.jitless {
        exec_argv.push("--jitless".to_owned());
    }
    exec_argv.extend(settings.runtime.switches());

    let options = EmbeddedOptions {
        exec_argv,
        sloppy_imports: settings.runtime.sloppy_imports,
        expose_gc: settings.runtime.expose_gc,
        jitless: settings.runtime.jitless,
        tsconfig_path: project_file.and_then(|path| relative(&base, &path)),
    };

    builder.set_options(serde_json::to_value(options)?);

    let entry = relative(&base, &entrypoint).ok_or("the entrypoint cannot be embedded")?;
    let payload = builder.build(&entry, SystemTime::now())?;
    let payload_size = payload.len();
    let base_bytes =
        fs::read(&base_path).map_err(|error| format!("{}: {error}", base_path.display()))?;
    let executable = embed(&base_bytes, format, payload)?;

    drop(tuki);
    write_executable(&settings.output, &executable)?;

    eprintln!(
        "Compiled {} to {} ({} files, {} assets, {:.1} MiB application, {:.1} MiB executable)",
        settings.entrypoint.display(),
        settings.output.display(),
        files.files.len(),
        assets.len(),
        megabytes(payload_size),
        megabytes(executable.len()),
    );

    Ok(())
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;

    fs::metadata(path).is_ok_and(|metadata| metadata.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(_: &Path) -> bool {
    false
}

/// Asset keys and the files they name.
fn collect_assets(
    specs: &[AssetSpec],
    exclusions: &Exclusions,
) -> Result<BTreeMap<String, PathBuf>> {
    let mut assets = BTreeMap::new();
    let mut add = |key: String, path: PathBuf| -> Result<()> {
        if assets.insert(key.clone(), path).is_some() {
            return Err(format!("two assets have the key {key:?}").into());
        }

        Ok(())
    };

    for spec in specs {
        let prefix = spec
            .key
            .clone()
            .unwrap_or_else(|| spec.path.replace('\\', "/"));
        let prefix = prefix.strip_prefix("./").unwrap_or(&prefix).to_owned();

        if is_glob(&spec.path) {
            let (directory, _) = split_glob(&spec.base, &spec.path);
            let base = canonical_prefix(&normalize(&spec.base));
            let mut found = Files::default();
            let matches = found.add_glob(&spec.base, &spec.path, exclusions)?;

            if matches.is_empty() {
                return Err(format!("no files match the asset pattern {:?}", spec.path).into());
            }

            for path in matches {
                let name = match &spec.key {
                    Some(key) => relative(&directory, &path).map(|name| format!("{key}/{name}")),
                    None => relative(&base, &path),
                }
                .ok_or_else(|| format!("{} has no asset key", path.display()))?;

                add(name, path)?;
            }

            continue;
        }

        let path = spec.base.join(&spec.path);
        let metadata =
            fs::metadata(&path).map_err(|error| format!("asset {}: {error}", spec.path))?;

        if metadata.is_dir() {
            let mut found = Files::default();
            let directory = canonicalize(&path)?;

            found.add_directory(&directory, exclusions, false, &|_| true)?;

            for file in found.files {
                let name = relative(&directory, &file)
                    .ok_or_else(|| format!("{} has no asset key", file.display()))?;

                add(format!("{}/{name}", prefix.trim_end_matches('/')), file)?;
            }
        } else if !exclusions.excludes(&canonical_prefix(&path)) {
            add(prefix, path)?;
        }
    }

    Ok(assets)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_package_roots() {
        let root = |path: &str| package_root(Path::new(path)).map(|path| slashes(&path));

        assert_eq!(
            root("/app/node_modules/pkg/lib/index.js").as_deref(),
            Some("/app/node_modules/pkg")
        );
        assert_eq!(
            root("/app/node_modules/@scope/pkg/index.js").as_deref(),
            Some("/app/node_modules/@scope/pkg")
        );
        assert_eq!(
            root("/app/node_modules/.pnpm/a@1/node_modules/a/index.js").as_deref(),
            Some("/app/node_modules/.pnpm/a@1/node_modules/a")
        );
        assert_eq!(root("/app/src/index.js"), None);
    }

    #[test]
    fn finds_common_ancestors() {
        let paths = [
            Path::new("/a/b/c.js"),
            Path::new("/a/b/d/e.js"),
            Path::new("/a/f.js"),
        ];

        assert_eq!(common_ancestor(paths), Some(PathBuf::from("/a")));
        assert_eq!(
            relative(Path::new("/a"), Path::new("/a/b/c.js")).as_deref(),
            Some("b/c.js")
        );
    }

    #[test]
    fn parses_asset_keys() {
        let spec = parse_asset(Path::new("/base"), "logo=img/logo.png");

        assert_eq!(spec.key.as_deref(), Some("logo"));
        assert_eq!(spec.path, "img/logo.png");
        assert_eq!(parse_asset(Path::new("/base"), "img/logo.png").key, None);
        assert_eq!(parse_asset(Path::new("/base"), "=x").key, None);
    }

    #[test]
    fn config_targets_match_published_targets() {
        let schema: serde_json::Value = serde_json::from_str(config::SCHEMA).unwrap();
        let targets: Vec<&str> = schema["properties"]["compile"]["properties"]["target"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .map(|target| target.as_str().unwrap())
            .collect();

        assert_eq!(targets, TARGETS);
    }

    #[test]
    fn excludes_paths_and_patterns() {
        let directory = tempfile::tempdir().unwrap();
        let base = canonicalize(directory.path()).unwrap();

        fs::create_dir_all(base.join("data/private")).unwrap();
        fs::write(base.join("data/a.txt"), "a").unwrap();
        fs::write(base.join("data/b.tmp"), "b").unwrap();
        fs::write(base.join("data/private/c.txt"), "c").unwrap();

        let exclusions = Exclusions::new(&Patterns {
            base: base.clone(),
            values: vec!["data/private".into(), "**/*.tmp".into()],
        });
        let mut files = Files::default();

        files
            .add_directory(&base.join("data"), &exclusions, false, &|_| true)
            .unwrap();

        assert_eq!(
            files.files.into_iter().collect::<Vec<_>>(),
            [base.join("data/a.txt")]
        );
    }
}
