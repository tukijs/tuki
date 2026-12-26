use std::{
    cell::{OnceCell, RefCell},
    collections::HashMap,
    path::{Path, PathBuf},
    rc::Rc,
};

use crate::values::{Error, NativeErrorKind};
use oxc_resolver::{ResolveError, ResolveOptions, ResolverGeneric};

use super::{
    analysis::{MediaType, PackageType},
    files::ModuleFiles,
    identity,
};

type PackageResolver = ResolverGeneric<ModuleFiles>;
use crate::extension::Registry;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResolveMode {
    Import,
    Require,
}

#[derive(Debug, thiserror::Error)]
#[error("{code}: {message}")]
pub struct ResolutionError {
    pub code: &'static str,
    pub message: String,
}

impl ResolutionError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// An `Error` with a Node-style message and a `code` property.
    pub(crate) fn into_plain_error(self) -> Error {
        Error::message(self.message).with_code(self.code)
    }

    /// The error thrown for a failed import or resolution. Attribute and specifier
    /// errors are `TypeError`s, as in Node. The message includes the code.
    pub(crate) fn into_js_error(self) -> Error {
        let kind = if self.code.starts_with("ERR_IMPORT_ATTRIBUTE")
            || matches!(
                self.code,
                "ERR_PACKAGE_IMPORT_NOT_DEFINED"
                    | "ERR_INVALID_MODULE_SPECIFIER"
                    | "ERR_INVALID_FILE_URL_PATH"
            ) {
            NativeErrorKind::TypeError
        } else {
            NativeErrorKind::Error
        };
        let message = self.to_string();

        Error::Native {
            kind,
            message,
            code: Some(self.code),
        }
    }
}

type ResolveResult<T> = std::result::Result<T, ResolutionError>;

struct PackageResolvers {
    import: PackageResolver,
    require: PackageResolver,
    require_exact: PackageResolver,
    import_exact: PackageResolver,
    npm_import: PackageResolver,
    npm_require: PackageResolver,
    npm_import_exact: PackageResolver,
    npm_require_exact: PackageResolver,
}

impl PackageResolvers {
    fn options(mode: ResolveMode) -> ResolveOptions {
        ResolveOptions {
            condition_names: vec![
                "node".into(),
                match mode {
                    ResolveMode::Import => "import".into(),
                    ResolveMode::Require => "require".into(),
                },
                "module-sync".into(),
                "node-addons".into(),
            ],
            fully_specified: mode == ResolveMode::Import,
            node_path: mode == ResolveMode::Require,
            builtin_modules: true,
            ..ResolveOptions::default()
        }
    }

    fn new(files: &ModuleFiles) -> Self {
        let import = PackageResolver::new_with_file_system(
            files.clone(),
            Self::options(ResolveMode::Import),
        );
        let require = import.clone_with_options(Self::options(ResolveMode::Require));

        let exact_options = |mode| {
            let mut options = Self::options(mode);

            options.fully_specified = true;
            options.extensions.clear();
            options.main_files.clear();
            options.main_fields.clear();

            options
        };
        let require_exact = import.clone_with_options(exact_options(ResolveMode::Require));
        let import_exact = import.clone_with_options(exact_options(ResolveMode::Import));

        let npm_options = |mut options: ResolveOptions| {
            options.builtin_modules = false;
            options.node_path = false;
            options
        };
        let npm_import = import.clone_with_options(npm_options(Self::options(ResolveMode::Import)));
        let npm_require =
            import.clone_with_options(npm_options(Self::options(ResolveMode::Require)));
        let npm_import_exact =
            import.clone_with_options(npm_options(exact_options(ResolveMode::Import)));
        let npm_require_exact =
            import.clone_with_options(npm_options(exact_options(ResolveMode::Require)));

        Self {
            import,
            require,
            require_exact,
            import_exact,
            npm_import,
            npm_require,
            npm_import_exact,
            npm_require_exact,
        }
    }
}

pub(crate) struct ModuleResolution {
    pub registry: Rc<Registry>,
    packages: bool,
    resolvers: OnceCell<PackageResolvers>,
    scopes: RefCell<HashMap<PathBuf, std::result::Result<Option<PackageType>, String>>>,
    pub json_sources: RefCell<HashMap<String, String>>,
    pub commonjs: super::commonjs::CommonJs,
    cwd: PathBuf,
    sloppy_imports: bool,
    tsconfig_path: Option<PathBuf>,
    files: ModuleFiles,
    #[cfg(feature = "typescript")]
    project_jsx: OnceCell<std::result::Result<tuki_transpiler::JsxTransformOptions, String>>,
}

impl ModuleResolution {
    pub fn new(
        registry: Rc<Registry>,
        packages: bool,
        sloppy_imports: bool,
        tsconfig_path: Option<PathBuf>,
        files: ModuleFiles,
    ) -> std::io::Result<Self> {
        let cwd = std::env::current_dir()?;

        Ok(Self {
            registry,
            packages,
            resolvers: OnceCell::new(),
            scopes: RefCell::new(HashMap::new()),
            json_sources: RefCell::new(HashMap::new()),
            commonjs: Default::default(),
            tsconfig_path: tsconfig_path.map(|path| cwd.join(path)),
            cwd,
            sloppy_imports,
            files,
            #[cfg(feature = "typescript")]
            project_jsx: OnceCell::new(),
        })
    }

    /// The files of this runtime: its embedded filesystem, if any, over the host's.
    pub(crate) fn files(&self) -> &ModuleFiles {
        &self.files
    }

    /// The embedded filesystem of a standalone executable.
    pub fn vfs(&self) -> Option<&std::sync::Arc<crate::vfs::Vfs>> {
        self.files.vfs()
    }

    fn package_resolvers(&self) -> &PackageResolvers {
        self.resolvers
            .get_or_init(|| PackageResolvers::new(&self.files))
    }

    pub fn sloppy_imports(&self) -> bool {
        self.sloppy_imports
    }

    /// The project file selected with `RuntimeBuilder::tsconfig_path`, if any.
    pub fn tsconfig_path(&self) -> Option<&Path> {
        self.tsconfig_path.as_deref()
    }

    /// JSX options for files without a runtime pragma. They come from the selected
    /// project file, or from `tsconfig.json` or `jsconfig.json` in the working
    /// directory. The file is read once, on first use.
    #[cfg(feature = "typescript")]
    pub(crate) fn project_jsx_options(
        &self,
    ) -> std::result::Result<tuki_transpiler::JsxTransformOptions, String> {
        self.project_jsx
            .get_or_init(|| {
                let path = self.project_file()?;
                let config = self
                    .package_resolvers()
                    .import
                    .resolve_tsconfig(&path)
                    .map_err(|cause| project_file_error(&path, cause))?;

                super::jsx::project_options(&config.path, &config.compiler_options)
            })
            .clone()
    }

    #[cfg(feature = "typescript")]
    fn project_file(&self) -> std::result::Result<PathBuf, String> {
        if let Some(path) = &self.tsconfig_path {
            return Ok(path.clone());
        }

        ["tsconfig.json", "jsconfig.json"]
            .into_iter()
            .map(|name| self.cwd.join(name))
            .find(|path| self.files.is_file(path))
            .ok_or_else(|| {
                format!(
                    "JSX requires a @jsxImportSource, @jsx or @jsxRuntime pragma, or \
                     compilerOptions.jsx in tsconfig.json or jsconfig.json, and {} has neither \
                     file",
                    self.cwd.display()
                )
            })
    }

    /// The file a missing path import refers to when sloppy imports are enabled.
    /// Files inside `node_modules` keep Node's resolution rules.
    fn sloppy_target(&self, referrer: &Path, path: &Path) -> Option<PathBuf> {
        if !self.sloppy_imports || in_node_modules(referrer) {
            return None;
        }

        sloppy_candidates(&self.files, path)
            .into_iter()
            .find(|candidate| self.files.is_file(candidate))
    }

    /// Release prepared sources that were never executed.
    pub fn release(&self) {
        self.commonjs.release();
    }

    pub fn require_injected(&self, identity: &str) {
        self.commonjs.inject(identity);
    }

    pub fn resolve(
        &self,
        base: &str,
        name: &str,
        mode: ResolveMode,
        metadata: bool,
    ) -> ResolveResult<String> {
        self.resolve_with_extensions(base, name, mode, metadata, None)
    }

    pub(crate) fn resolve_with_extensions(
        &self,
        base: &str,
        name: &str,
        mode: ResolveMode,
        metadata: bool,
        extensions: Option<&[String]>,
    ) -> ResolveResult<String> {
        let error = |code, message: String| {
            ResolutionError::new(
                code,
                format!("{message} (requested {name:?} from {base:?})"),
            )
        };

        if !name.starts_with("npm:")
            && let Some(result) = self.registry.resolve(base, name)
        {
            return result
                .map(str::to_owned)
                .map_err(|cause| error("ERR_ACCESS_DENIED", cause.to_string()));
        }

        if name.starts_with("node:") || name.starts_with("tuki:") {
            return Err(error(
                "ERR_UNKNOWN_BUILTIN_MODULE",
                "Unknown reserved module".into(),
            ));
        }

        // npm: explicitly selects installed package resolution, never a builtin or
        // another URL scheme. The canonical result is the ordinary package file URL.
        let npm = name.strip_prefix("npm:");
        let name = npm.unwrap_or(name);
        if npm.is_some() && (name.starts_with(['.', '/', '#']) || name.contains([':', '\\'])) {
            return Err(error(
                "ERR_INVALID_MODULE_SPECIFIER",
                "npm: requires a package specifier".into(),
            ));
        }

        if name.is_empty() || name.contains('\0') {
            return Err(error(
                "ERR_INVALID_MODULE_SPECIFIER",
                "Invalid module specifier".into(),
            ));
        }

        let is_path = matches!(name, "." | "..")
            || name.starts_with("./")
            || name.starts_with("../")
            || name.starts_with('/')
            || Path::new(name).is_absolute();

        if mode == ResolveMode::Import && (is_path || identity::is_file_url(name)) {
            let mut url = if identity::is_file_url(name) {
                identity::parse_file_url(name)
            } else {
                if Path::new(name).is_absolute() && !name.starts_with('/') {
                    identity::file_url(Path::new(name))
                } else {
                    let parent = if base.starts_with("file:") {
                        identity::parse_file_url(base)
                    } else {
                        if base != "tuki:main" {
                            return Err(error(
                                "ERR_UNSUPPORTED_RESOLVE_REQUEST",
                                "Relative resolution requires a filesystem origin".into(),
                            ));
                        }

                        identity::file_url(&self.cwd.join("__entry__.js"))
                    };

                    parent.and_then(|parent| {
                        tuki_url_native::Url::parse(name, Some(parent.as_str()))
                            .map_err(|cause| std::io::Error::other(cause.to_string()))
                    })
                }
            }
            .map_err(|cause| error("ERR_INVALID_MODULE_SPECIFIER", cause.to_string()))?;
            let mut path = identity::file_path(url.as_str())
                .map_err(|cause| error("ERR_INVALID_FILE_URL_PATH", cause.to_string()))?;
            let referrer = identity::file_path(base).unwrap_or_else(|_| self.cwd.clone());

            if let Some(target) = self.sloppy_target(&referrer, &path) {
                url = sloppy_url(&url, &target)
                    .map_err(|cause| error("ERR_INVALID_FILE_URL_PATH", cause.to_string()))?;
                path = target;
            }

            if !metadata && self.files.is_dir(&path) {
                return Err(error(
                    "ERR_UNSUPPORTED_DIR_IMPORT",
                    format!("Directory import: {}", path.display()),
                ));
            }

            self.files.note_links(&path);

            return identity::canonical_url(self.vfs().map(|vfs| &**vfs), url, !metadata)
                .map_err(|cause| error("ERR_MODULE_NOT_FOUND", cause.to_string()));
        }

        // URL schemes do not fall through to package resolution. Windows absolute paths
        // are handled as filesystem paths rather than drive-letter URL schemes.
        if !is_path && tuki_url_native::Url::parse(name, None).is_ok() {
            return Err(error(
                "ERR_UNSUPPORTED_ESM_URL_SCHEME",
                "Unsupported module URL scheme".into(),
            ));
        }

        if !self.packages && !is_path && !identity::is_file_url(name) {
            return Err(error(
                "ERR_MODULE_NOT_FOUND",
                "Package resolution is disabled".into(),
            ));
        }

        let has_suffix = name.char_indices().any(|(index, character)| {
            matches!(character, '?' | '#') && !(index == 0 && name.starts_with('#'))
        });

        if has_suffix && name.starts_with('#') {
            return Err(error(
                "ERR_PACKAGE_IMPORT_NOT_DEFINED",
                "Package import suffixes are not supported".into(),
            ));
        }
        if has_suffix && mode == ResolveMode::Require {
            return Err(error(
                "MODULE_NOT_FOUND",
                "Require requests do not use URL suffixes".into(),
            ));
        }
        let package_name = name
            .match_indices('/')
            .nth(usize::from(name.starts_with('@')))
            .map_or(name, |(end, _)| &name[..end]);

        if !name.starts_with('#') && package_name.contains(['?', '#']) {
            return Err(error(
                "ERR_MODULE_NOT_FOUND",
                "Cannot find package with a URL suffix in its name".into(),
            ));
        }

        validate_package_specifier(name)
            .map_err(|message| error("ERR_INVALID_MODULE_SPECIFIER", message))?;
        let parent = if base.starts_with("file:") {
            identity::file_path(base)
                .map_err(|cause| error("ERR_INVALID_FILE_URL_PATH", cause.to_string()))?
        } else {
            self.cwd.join("__entry__.js")
        };
        let directory = parent.parent().unwrap_or(&self.cwd);
        let resolvers = self.package_resolvers();
        let custom;
        let resolver = match (mode, extensions, npm.is_some()) {
            (ResolveMode::Import, _, false) => &resolvers.import,
            (ResolveMode::Import, _, true) => &resolvers.npm_import,
            (ResolveMode::Require, None, false) => &resolvers.require,
            (ResolveMode::Require, None, true) => &resolvers.npm_require,
            (ResolveMode::Require, Some(extensions), force_package) => {
                let base = if force_package {
                    &resolvers.npm_require
                } else {
                    &resolvers.require
                };
                let mut options = base.options().clone();
                options.extensions = extensions.to_vec();
                custom = base.clone_with_options(options);
                &custom
            }
        };
        let result = resolver.resolve(directory, name).or_else(|cause| {
            // Oxc caches missing filesystem entries. CommonJS callers can create a
            // file after a failed require(), so retry path misses with a fresh cache.
            if mode == ResolveMode::Require
                && is_path
                && matches!(&cause, ResolveError::NotFound(_))
            {
                let fresh = PackageResolver::new_with_file_system(
                    self.files.clone(),
                    resolver.options().clone(),
                );
                let result = fresh.resolve(directory, name);
                if result.is_ok() {
                    resolver.clear_cache();
                }
                return result;
            }
            Err(cause)
        });
        let result = match result {
            Err(ResolveError::NotFound(_)) if mode == ResolveMode::Require && is_path => {
                match self.sloppy_target(&parent, &directory.join(name)) {
                    Some(target) => {
                        self.files.note_links(&target);

                        let url = identity::file_url(&target).and_then(|url| {
                            identity::canonical_url(self.vfs().map(|vfs| &**vfs), url, true)
                        });

                        return url.map_err(|cause| error("MODULE_NOT_FOUND", cause.to_string()));
                    }
                    None => result,
                }
            }
            result => result,
        };
        let resolved = match result {
            Ok(resolved) => resolved,
            Err(ResolveError::Builtin {
                resolved,
                is_runtime_module,
            }) => {
                if npm.is_some() {
                    return Err(error(
                        "ERR_MODULE_NOT_FOUND",
                        "Expected an installed package".into(),
                    ));
                }
                let target = if is_runtime_module {
                    resolved.as_str()
                } else {
                    resolved.strip_prefix("node:").unwrap_or(&resolved)
                };

                if self.registry.resolve(base, target).is_none() {
                    return Err(error(
                        "ERR_UNKNOWN_BUILTIN_MODULE",
                        "Unknown or namespace-only built-in".into(),
                    ));
                }

                return self
                    .resolve(base, target, mode, metadata)
                    .map_err(|cause| error(cause.code, cause.message));
            }
            Err(cause) => return Err(error(resolve_error_code(&cause, mode), cause.to_string())),
        };
        // Oxc permits legacy entrypoint searching at bare package roots, including
        // roots with exports. Package map targets must use exact files in both modes.
        let package_map = name.starts_with('#')
            || (!is_path
                && resolved
                    .package_json()
                    .is_some_and(|package| package.exports().is_some()));
        if package_map && has_suffix {
            return Err(error(
                "ERR_PACKAGE_PATH_NOT_EXPORTED",
                "Package export keys do not ignore URL suffixes".into(),
            ));
        }
        let resolved = if package_map {
            let exact = match (mode, npm.is_some()) {
                (ResolveMode::Import, false) => &resolvers.import_exact,
                (ResolveMode::Require, false) => &resolvers.require_exact,
                (ResolveMode::Import, true) => &resolvers.npm_import_exact,
                (ResolveMode::Require, true) => &resolvers.npm_require_exact,
            };

            exact
                .resolve(directory, name)
                .map_err(|cause| error(resolve_error_code(&cause, mode), cause.to_string()))?
        } else {
            resolved
        };
        let mut url = identity::file_url(resolved.path())
            .map_err(|cause| error("ERR_INVALID_FILE_URL_PATH", cause.to_string()))?;

        if let Some(query) = resolved.query() {
            url.set_search(Some(query));
        }
        if let Some(fragment) = resolved.fragment() {
            url.set_hash(Some(fragment));
        }

        // Oxc already resolves symlinks and caches the real path. Canonicalizing
        // again would repeat filesystem work on every import.meta.resolve call.
        Ok(url.into())
    }

    pub fn package_type(&self, path: &Path) -> ResolveResult<Option<PackageType>> {
        let directory = path.parent().unwrap_or(&self.cwd);

        self.scope(directory)
            .map_err(|message| ResolutionError::new("ERR_INVALID_PACKAGE_CONFIG", message))
    }

    fn scope(&self, directory: &Path) -> std::result::Result<Option<PackageType>, String> {
        if directory
            .file_name()
            .is_some_and(|name| name == "node_modules")
        {
            return Ok(None);
        }
        if let Some(cached) = self.scopes.borrow().get(directory) {
            return cached.clone();
        }

        let config = directory.join("package.json");
        let result = match oxc_resolver::FileSystem::read_to_string(&self.files, &config) {
            Ok(text) => {
                serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}'))
                    .map(
                        |value| match value.get("type").and_then(serde_json::Value::as_str) {
                            Some("module") => Some(PackageType::Module),
                            Some("commonjs") => Some(PackageType::CommonJs),
                            _ => None,
                        },
                    )
                    .map_err(|cause| format!("{}: {cause}", config.display()))
            }
            Err(cause) if cause.kind() == std::io::ErrorKind::NotFound => directory
                .parent()
                .map_or(Ok(None), |parent| self.scope(parent)),
            Err(cause) => Err(format!("{}: {cause}", config.display())),
        };

        self.scopes
            .borrow_mut()
            .insert(directory.into(), result.clone());

        result
    }
}

/// Whether the runtime that owns `ctx` resolves imports sloppily.
pub fn sloppy_imports(ctx: crate::values::Ctx<'_>) -> crate::values::Result<bool> {
    Ok(crate::runtime::host::resolution(ctx)?.sloppy_imports())
}

/// The project file that the runtime owning `ctx` reads JSX options from, when one
/// was selected explicitly.
pub fn tsconfig_path(ctx: crate::values::Ctx<'_>) -> crate::values::Result<Option<PathBuf>> {
    Ok(crate::runtime::host::resolution(ctx)?
        .tsconfig_path()
        .map(Path::to_path_buf))
}

pub(crate) fn validate_attributes(
    identity: &str,
    keys: &[String],
    kind: Option<&str>,
) -> std::result::Result<(), ResolutionError> {
    if let Some(key) = keys.iter().find(|key| *key != "type") {
        return Err(ResolutionError::new(
            "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED",
            format!("Unsupported import attribute {key:?} for {identity}"),
        ));
    }

    let path = identity.split(['?', '#']).next().unwrap_or(identity);
    let json = identity.starts_with("file:") && MediaType::from_path(path) == MediaType::Json;
    let error = match kind {
        None if json => Some((
            "ERR_IMPORT_ATTRIBUTE_MISSING",
            "JSON modules require type: 'json'",
        )),
        Some("json") if !json => Some((
            "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE",
            "type: 'json' requires a JSON module",
        )),
        Some(kind) if kind != "json" => Some((
            "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED",
            "Unsupported import attribute type",
        )),
        _ => None,
    };

    match error {
        Some((code, message)) => Err(ResolutionError::new(code, format!("{identity}: {message}"))),
        None => Ok(()),
    }
}

#[cfg(feature = "typescript")]
fn project_file_error(path: &Path, error: ResolveError) -> String {
    match error {
        ResolveError::TsconfigNotFound(missing) => {
            format!("Cannot find project file {}", missing.display())
        }
        ResolveError::Json(error) => format!(
            "{}:{}:{}: {}",
            error.path.display(),
            error.line,
            error.column,
            error.message
        ),
        error => format!("{}: {error}", path.display()),
    }
}

fn in_node_modules(path: &Path) -> bool {
    path.components()
        .any(|component| component.as_os_str() == "node_modules")
}

/// Paths to try, in order, for a missing file or a directory. This follows Deno's
/// `--unstable-sloppy-imports` code resolution, except that extensionless requests
/// also try `.cts`. TypeScript and JSX candidates require runtime TypeScript support.
fn sloppy_candidates(files: &ModuleFiles, path: &Path) -> Vec<PathBuf> {
    const TYPESCRIPT: bool = cfg!(feature = "typescript");

    let is_directory = match oxc_resolver::FileSystem::metadata(files, path) {
        Ok(metadata) if metadata.is_file() => return Vec::new(),
        Ok(metadata) => metadata.is_dir(),
        Err(_) => false,
    };
    let Some(text) = path.to_str() else {
        return Vec::new();
    };
    let mut candidates = Vec::new();

    // A trailing separator names a directory, so only index files can match.
    if !text.ends_with('/') && !(cfg!(windows) && text.ends_with('\\')) {
        let extension = path
            .extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_ascii_lowercase);
        let (stem, replacements): (&str, &[&str]) = match extension.as_deref() {
            Some("js") if TYPESCRIPT => (&text[..text.len() - 3], &[".ts", ".tsx"]),
            Some("jsx") if TYPESCRIPT => (&text[..text.len() - 4], &[".tsx"]),
            Some("mjs") if TYPESCRIPT => (&text[..text.len() - 4], &[".mts"]),
            Some("cjs") if TYPESCRIPT => (&text[..text.len() - 4], &[".cts"]),
            _ if MediaType::from_path(text) != MediaType::Unknown => (text, &[]),
            _ if TYPESCRIPT => (
                text,
                &[".ts", ".js", ".tsx", ".jsx", ".mts", ".mjs", ".cts"],
            ),
            _ => (text, &[".js", ".mjs"]),
        };

        candidates.extend(
            replacements
                .iter()
                .map(|extension| PathBuf::from(format!("{stem}{extension}"))),
        );
    }

    if is_directory {
        let indexes: &[&str] = if TYPESCRIPT {
            &[
                "index.ts",
                "index.mts",
                "index.tsx",
                "index.js",
                "index.mjs",
                "index.jsx",
            ]
        } else {
            &["index.js", "index.mjs"]
        };

        candidates.extend(indexes.iter().map(|index| path.join(index)));
    }

    candidates
}

/// The URL of a sloppy import target. It keeps the request's query and fragment.
fn sloppy_url(
    request: &tuki_url_native::Url,
    target: &Path,
) -> std::io::Result<tuki_url_native::Url> {
    let target = identity::file_url(target)?;
    let mut url = request.clone();

    url.set_pathname(Some(target.pathname())).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid file URL path")
    })?;

    Ok(url)
}

fn validate_package_specifier(name: &str) -> std::result::Result<(), String> {
    if name.starts_with('#') {
        if name == "#" || name.starts_with("#/") {
            return Err("Invalid package import specifier".into());
        }
        return Ok(());
    }
    if matches!(name, "." | "..")
        || name.starts_with("./")
        || name.starts_with("../")
        || Path::new(name).is_absolute()
    {
        return Ok(());
    }
    let mut parts = name.split('/');
    let package = parts.next().unwrap_or_default();

    if package.is_empty()
        || package.starts_with('.')
        || name.contains('\\')
        || package.contains('%')
        || (package.starts_with('@') && parts.next().is_none_or(str::is_empty))
    {
        return Err("Invalid package name".into());
    }

    Ok(())
}

fn resolve_error_code(error: &ResolveError, mode: ResolveMode) -> &'static str {
    match error {
        ResolveError::PackagePathNotExported { .. } => "ERR_PACKAGE_PATH_NOT_EXPORTED",
        ResolveError::PackageImportNotDefined(..) => "ERR_PACKAGE_IMPORT_NOT_DEFINED",
        ResolveError::Json(_)
        | ResolveError::InvalidPackageConfig(_)
        | ResolveError::InvalidPackageConfigDefault(_)
        | ResolveError::InvalidPackageConfigDirectory(_) => "ERR_INVALID_PACKAGE_CONFIG",
        ResolveError::InvalidPackageTarget(..) => "ERR_INVALID_PACKAGE_TARGET",
        ResolveError::InvalidModuleSpecifier(..) | ResolveError::Specifier(_) => {
            "ERR_INVALID_MODULE_SPECIFIER"
        }
        _ if mode == ResolveMode::Require => "MODULE_NOT_FOUND",
        _ => "ERR_MODULE_NOT_FOUND",
    }
}
