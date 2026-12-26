use std::{
    borrow::Cow,
    path::PathBuf,
    rc::Rc,
    sync::{Arc, Mutex},
};

use oxc_resolver::FileSystem as _;

use super::{
    engine::Engine,
    event_loop::{self, EntryKind, EventLoop},
    host::{HostState, Services},
};
use crate::{
    error::TukiError,
    extension::{Extension, Registry},
    module_loader::{
        analysis::ModuleFormat,
        builtins::BUILTIN_MODULES,
        commonjs,
        evaluation::{self, SyncLoad},
        files::ModuleFiles,
        graph::ModuleGraph,
        loader,
        resolver::{ModuleResolution, ResolutionError, ResolveMode},
        source::{self, ModuleSource, SourceMetadata, SourceOrigin},
        source_map::{self, SourceMapState},
    },
    permissions::PermissionsContainer,
    state::State,
    types::Result,
    values::{self, Ctx, Function, IntoJs, Object, Persistent, Promise, Uint8Array},
    vfs::{FileAccessLog, Vfs},
};

struct FetchHandler {
    receiver: Persistent,
    function: Persistent,
    dispatch: Persistent,
}

/// A revocable cross-thread interrupt capability. It never grants access to JS values.
#[derive(Clone)]
pub struct InterruptHandle(Arc<Mutex<Option<usize>>>);

impl InterruptHandle {
    pub fn request(&self) {
        let slot = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(address) = *slot {
            // SAFETY: Tuki revokes the slot under this same lock before destroying
            // the VM. LibJS explicitly permits request_interrupt on other threads.
            unsafe { (&*(address as *const libjs_sys::libjs_rust::api::Vm)).request_interrupt() };
        }
    }
}

pub struct Tuki {
    // Rust services drop before the engine. Drop releases every JavaScript value they or
    // the host state retain while the VM still exists.
    state: Rc<State>,
    resolution: Rc<ModuleResolution>,
    _source_maps: Rc<SourceMapState>,
    event_loop: EventLoop,
    fetch_handler: Option<FetchHandler>,
    engine: Engine,
    interrupt: InterruptHandle,
}

impl Tuki {
    pub fn builder() -> RuntimeBuilder {
        RuntimeBuilder::default()
    }

    pub fn new() -> Result<Self> {
        Self::builder().build()
    }

    fn construct(builder: RuntimeBuilder) -> Result<Self> {
        let RuntimeBuilder {
            extensions,
            state: mut initial_state,
            permissions,
            package_resolution,
            sloppy_imports,
            tsconfig_path,
            random_seed,
            expose_gc,
            vfs,
            file_access_log,
        } = builder;
        let core = Extension {
            modules: BUILTIN_MODULES,
            bootstrap: &["tuki:core/bootstrap"],
            ..Extension::new("core")
        };
        let registry = Rc::new(Registry::new(core, extensions)?);
        let engine = Engine::new()?;
        let resolution = Rc::new(ModuleResolution::new(
            registry,
            package_resolution,
            sloppy_imports,
            tsconfig_path,
            ModuleFiles::new(vfs, file_access_log),
        )?);
        let event_loop = EventLoop::new();
        let source_maps = source_map::new_state();
        initial_state.insert_initial(permissions);
        let state = Rc::new(initial_state);

        HostState::set_services(
            engine.vm(),
            Services {
                event_loop: Rc::downgrade(event_loop.state()),
                state: Rc::downgrade(&state),
                resolution: Rc::downgrade(&resolution),
                source_maps: Rc::downgrade(&source_maps),
            },
        )
        .map_err(|error| TukiError::Engine(error.to_string()))?;
        event_loop.install_async_wait_hooks(engine.vm());
        loader::install(engine.vm());

        // From here on, Drop releases whatever a failed initialization retained.
        let interrupt =
            InterruptHandle(Arc::new(Mutex::new(Some(engine.vm() as *const _ as usize))));
        let runtime = Self {
            state,
            resolution,
            _source_maps: source_maps,
            event_loop,
            fetch_handler: None,
            engine,
            interrupt,
        };

        runtime.engine.with(|ctx| -> Result<()> {
            let configure = (|| -> values::Result<()> {
                let global = ctx.global()?;
                if let Some(seed) = random_seed {
                    // SplitMix64 is deterministic on every target. Only the explicitly
                    // seeded Math.random path is replaced; crypto keeps its OS CSPRNG.
                    let state = std::cell::Cell::new(seed);
                    let random = Function::new(ctx, "random", 0, move |args| {
                        let next = state.get().wrapping_add(0x9e3779b97f4a7c15);
                        state.set(next);
                        let mut z = next;
                        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
                        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
                        z ^= z >> 31;
                        Ok(args.ctx().number((z >> 11) as f64 / 9007199254740992.0))
                    })?;
                    let math: Object = global.get("Math")?;
                    math.set("random", random)?;
                }
                if expose_gc {
                    let gc = Function::new(ctx, "gc", 0, |args| {
                        let ctx = args.ctx();
                        ctx.vm().heap().collect_garbage();
                        Ok(ctx.undefined())
                    })?;
                    global.define_hidden("gc", gc)?;
                }
                Ok(())
            })();
            configure.map_err(|error| event_loop::exception(ctx, error))
        })?;
        runtime.initialize()?;

        Ok(runtime)
    }

    fn initialize(&self) -> Result<()> {
        self.engine.with(|ctx| {
            let result = (|| -> values::Result<()> {
                for extension in &self.resolution.registry.extensions {
                    if let Some(initialize) = extension.initialize {
                        initialize(ctx)?;
                    }

                    for bootstrap in extension.bootstrap {
                        evaluation::evaluate_sync(ctx, bootstrap, SyncLoad::Internal)?;
                    }
                }

                Ok(())
            })();

            result.map_err(|error| event_loop::exception(ctx, error))?;

            // Promise jobs queued by bootstrap code run before any user code.
            EventLoop::drain_jobs(ctx)
        })
    }

    fn source_identity(&self, path: &str) -> std::io::Result<String> {
        source::canonical_source_identity(self.resolution.vfs().map(|vfs| &**vfs), path)
    }

    /// The embedded filesystem this runtime was built with.
    pub fn vfs(&self) -> Option<&Arc<Vfs>> {
        self.resolution.vfs()
    }

    /// Find the files that the modules at `entrypoints` import, require or refer to
    /// with `new URL(..., import.meta.url)`, as `tuki compile` embeds them. Only
    /// literal specifiers are followed.
    pub fn collect_module_graph(&self, entrypoints: &[PathBuf]) -> Result<ModuleGraph> {
        crate::module_loader::graph::collect(&self.resolution, entrypoints)
    }

    /// Transform the TypeScript or JSX module at `path` ahead of time, as loading it
    /// would, and name it `identity` in its source map. Returns `None` for modules
    /// that need no transform.
    #[cfg(feature = "typescript")]
    pub fn compile_module_ahead(
        &self,
        path: &std::path::Path,
        identity: &str,
    ) -> Result<Option<source::CompiledModule>> {
        source::compile_ahead(&self.resolution, path, identity)
    }

    /// Resolve without loading or evaluating a module. Referrers use canonical module identities.
    pub fn resolve_module(
        &self,
        referrer: &str,
        specifier: &str,
        mode: ResolveMode,
    ) -> std::result::Result<String, ResolutionError> {
        self.resolution.resolve(referrer, specifier, mode, true)
    }

    /// Whether this runtime has compiled the JavaScript built-in `name`. Tests use it to
    /// check that lazily loaded modules stay unloaded. It is not a stable interface.
    #[doc(hidden)]
    pub fn builtin_declared(&self, name: &str) -> bool {
        loader::is_declared(self.engine.vm(), name)
    }

    /// Run a full garbage collection.
    pub fn run_gc(&self) {
        self.engine.collect_garbage();
    }

    /// Evaluate an ES module once for embedded Fetch dispatch, without running CLI shutdown.
    ///
    /// Requires the Fetch extension, an active Tokio runtime, and a default export with a
    /// callable `fetch` property. Top-level await is supported. Use a fresh runtime for
    /// this mode; ordinary `execute_main_module` remains the CLI-style entrypoint.
    pub async fn load_main_module(&mut self, path: &str) -> Result<()> {
        self.ensure_usable()?;
        if self.fetch_handler.is_some() {
            return Err(TukiError::Exception(
                "A fetch entrypoint is already loaded".into(),
            ));
        }
        if !self
            .resolution
            .registry
            .extensions
            .iter()
            .any(|extension| extension.name == "fetch")
        {
            return Err(TukiError::Exception(
                "Fetch extension is not enabled".into(),
            ));
        }
        let identity = self
            .resolution
            .resolve(
                "tuki:main",
                &self.source_identity(path)?,
                ResolveMode::Import,
                false,
            )
            .map_err(TukiError::from)?;
        if source::entry_format(&self.resolution, &identity)? != ModuleFormat::Esm {
            return Err(TukiError::Exception(
                "Fetch entrypoint must be an ES module".into(),
            ));
        }

        let (evaluation, namespace, dispatch) = self.engine.with(|ctx| {
            let result = (|| -> values::Result<_> {
                let interfaces =
                    evaluation::evaluate_sync(ctx, "tuki:fetch/interfaces", SyncLoad::Internal)?;
                let dispatch: Function = interfaces.get("dispatchEmbeddedFetch")?;
                let module = loader::load_module(ctx, "tuki:main", &identity, &[], None)?;
                let promise = evaluation::evaluate(ctx, module)?;
                let namespace = Object::from_raw(ctx, module.get_module_namespace(ctx.vm()));
                Ok((
                    Persistent::save(promise.as_value()),
                    Persistent::save(namespace.as_value()),
                    Persistent::save(dispatch.as_value()),
                ))
            })();
            result.map_err(|error| event_loop::exception(ctx, error))
        })?;
        self.event_loop
            .run_embedded(&self.engine, &evaluation)
            .await?;

        self.fetch_handler = Some(self.engine.with(|ctx| {
            let result = (|| -> values::Result<_> {
                let namespace: Object = namespace.restore(ctx)?;
                let receiver: Object = namespace.get("default")?;
                let function: Function = receiver.get("fetch")?;
                Ok(FetchHandler {
                    receiver: Persistent::save(receiver.as_value()),
                    function: Persistent::save(function.as_value()),
                    dispatch,
                })
            })();
            result.map_err(|error| event_loop::exception(ctx, error))
        })?);
        Ok(())
    }

    /// Invoke the loaded module's `default.fetch(request)` on this VM.
    ///
    /// Requests require an absolute HTTP(S) URI. The body is copied into the VM;
    /// an empty input is represented as a null Fetch body. The returned HTTP response
    /// has owned, buffered bytes, including when JavaScript returns a stream.
    /// There is no listener, HTTP framing, or implicit 500 response: handler errors
    /// are returned to the Rust caller. Calls are sequential on a runtime. Dropping
    /// an in-flight dispatch future cancels native work; discard that runtime.
    pub async fn dispatch_fetch<B: AsRef<[u8]>>(
        &mut self,
        request: http::Request<B>,
    ) -> Result<http::Response<Vec<u8>>> {
        self.ensure_usable()?;
        let handler = self.fetch_handler.as_ref().ok_or_else(|| {
            TukiError::Exception("Call load_main_module before dispatch_fetch".into())
        })?;
        let (parts, body) = request.into_parts();
        if !matches!(parts.uri.scheme_str(), Some("http" | "https"))
            || parts.uri.authority().is_none()
        {
            return Err(TukiError::Exception(
                "Fetch request requires an absolute HTTP(S) URI".into(),
            ));
        }
        let (names, values): (Vec<_>, Vec<_>) = parts
            .headers
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_owned(),
                    value
                        .as_bytes()
                        .iter()
                        .map(|&byte| char::from(byte))
                        .collect::<String>(),
                )
            })
            .unzip();
        let evaluation = self.engine.with(|ctx| {
            let result = (|| -> values::Result<_> {
                let dispatch: Function = handler.dispatch.restore(ctx)?;
                let body = if body.as_ref().is_empty() {
                    ctx.null()
                } else {
                    Uint8Array::new(ctx, body.as_ref())?.as_value()
                };
                let promise = dispatch.call(
                    ctx.undefined(),
                    &[
                        handler.receiver.value(ctx)?,
                        handler.function.value(ctx)?,
                        ctx.string(&parts.uri.to_string()),
                        ctx.string(parts.method.as_str()),
                        names.into_js(ctx)?,
                        values.into_js(ctx)?,
                        body,
                    ],
                )?;
                Ok(Persistent::save(promise))
            })();
            result.map_err(|error| event_loop::exception(ctx, error))
        })?;
        self.event_loop
            .run_embedded(&self.engine, &evaluation)
            .await?;
        let (status, names, values, body) = self.engine.with(|ctx| {
            let result = (|| -> values::Result<_> {
                let promise: Promise = evaluation.restore(ctx)?;
                let result = promise
                    .result()
                    .as_object()
                    .ok_or_else(|| values::Error::type_error("Invalid embedded fetch result"))?;
                let status: u32 = result.get("status")?;
                let names: Vec<String> = result.get("names")?;
                let values: Vec<String> = result.get("values")?;
                let bytes: crate::bytes::Bytes = result.get("bytes")?;
                Ok((status, names, values, bytes.0))
            })();
            result.map_err(|error| event_loop::exception(ctx, error))
        })?;
        let mut response = http::Response::new(body);
        *response.status_mut() = u16::try_from(status)
            .ok()
            .and_then(|status| http::StatusCode::from_u16(status).ok())
            .ok_or_else(|| TukiError::Exception("Invalid fetch response status".into()))?;
        for (name, value) in names.into_iter().zip(values) {
            let name = http::HeaderName::from_bytes(name.as_bytes())
                .map_err(|error| TukiError::Exception(error.to_string()))?;
            let bytes = value
                .chars()
                .map(|character| u8::try_from(character as u32))
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|_| TukiError::Exception("Invalid fetch response header value".into()))?;
            let value = http::HeaderValue::from_bytes(&bytes)
                .map_err(|error| TukiError::Exception(error.to_string()))?;
            response.headers_mut().append(name, value);
        }
        Ok(response)
    }

    pub async fn execute_main_module(&mut self, path: &str) -> Result<()> {
        self.ensure_usable()?;

        let identity = self
            .resolution
            .resolve(
                "tuki:main",
                &self.source_identity(path)?,
                ResolveMode::Import,
                false,
            )
            .map_err(TukiError::from)?;
        let format = source::entry_format(&self.resolution, &identity)?;
        let entry = if format == ModuleFormat::CommonJs {
            EntryKind::Script
        } else {
            EntryKind::Module
        };
        let evaluation = self.engine.with(|ctx| -> Result<Persistent> {
            if format == ModuleFormat::CommonJs {
                if let Err(error) = commonjs::run_main(ctx, &identity) {
                    event_loop::handle_exception(ctx, error, "uncaughtException")?;
                }
                let promise = Promise::new(ctx)?;
                promise.resolve(ctx.undefined())?;
                return Ok(Persistent::save(promise.as_value()));
            }
            let promise = evaluation::import_module(ctx, "tuki:main", &identity)
                .map_err(|error| event_loop::exception(ctx, error))?;
            Ok(Persistent::save(promise.as_value()))
        });

        self.run_evaluation(evaluation, entry).await
    }

    /// Run a classic Web Worker entry as a script rather than a module.
    pub async fn execute_classic_script(&mut self, path: &str) -> Result<()> {
        self.ensure_usable()?;
        let identity = self.source_identity(path)?;
        let code = self
            .resolution
            .files()
            .read_to_string(&crate::module_loader::identity::file_path(&identity)?)?;
        let evaluation = self.engine.with(|ctx| -> Result<Persistent> {
            let source = libjs_sys::ak::Utf16String::from_utf8(&code);
            let script = libjs_sys::libjs_rust::api::Script::parse_with_filename(
                ctx.vm(),
                &source,
                ctx.realm()?,
                &identity,
            )
            .map_err(|errors| {
                event_loop::exception(ctx, evaluation::parse_error(&identity, &errors))
            })?;
            if let Err(error) = ctx.vm().run_script(script, None) {
                event_loop::handle_exception(
                    ctx,
                    values::Error::from_throw(ctx, error),
                    "uncaughtException",
                )?;
            }
            let promise = Promise::new(ctx)?;
            promise.resolve(ctx.undefined())?;
            Ok(Persistent::save(promise.as_value()))
        });
        self.run_evaluation(evaluation, EntryKind::Script).await
    }

    pub async fn execute_main(&mut self, code: &str, path: Option<&str>) -> Result<()> {
        // Built-in names are trusted by the resolver, including for cached modules.
        if path.is_some_and(|path| path.starts_with("tuki:") || path.starts_with("node:")) {
            return Err(TukiError::Exception(
                "Reserved entrypoint module name".into(),
            ));
        }

        let identity = path.map(|path| self.source_identity(path)).transpose()?;

        self.execute_source(
            ModuleSource {
                metadata: SourceMetadata {
                    identity: identity.as_deref().unwrap_or("tuki:main"),
                    origin: SourceOrigin::Memory,
                    content_type: None,
                },
                text: Cow::Borrowed(code),
            },
            false,
        )
        .await
    }

    /// Evaluate an ES module before the main entrypoint, retaining pending host work.
    /// The caller must subsequently execute the entrypoint or drop the runtime.
    pub async fn preload(&mut self, code: &str, path: &str) -> Result<()> {
        if path.starts_with("tuki:") || path.starts_with("node:") {
            return Err(TukiError::Exception("Reserved preload module name".into()));
        }
        let identity = self.source_identity(path)?;
        self.execute_source(
            ModuleSource {
                metadata: SourceMetadata {
                    identity: &identity,
                    origin: SourceOrigin::Memory,
                    content_type: None,
                },
                text: Cow::Borrowed(code),
            },
            true,
        )
        .await
    }

    async fn execute_source(&mut self, source: ModuleSource<'_>, preload: bool) -> Result<()> {
        self.ensure_usable()?;

        let evaluation = self.engine.with(|ctx: Ctx<'_>| {
            let result = (|| -> values::Result<Persistent> {
                let module = source::declare(ctx, source)?.raw(ctx)?;
                let promise = evaluation::evaluate(ctx, module)?;

                Ok(Persistent::save(promise.as_value()))
            })();

            result.map_err(|error| event_loop::exception(ctx, error))
        });

        if preload {
            let result = match evaluation {
                Ok(evaluation) => self.event_loop.run_preload(&self.engine, &evaluation).await,
                Err(error) => match self.event_loop.exit_requested() {
                    Some(code) => Err(TukiError::Exit(code)),
                    None => Err(error),
                },
            };
            if result.is_err() {
                self.event_loop.cancel_all(self.engine.vm());
            }
            result
        } else {
            self.run_evaluation(evaluation, EntryKind::Module).await
        }
    }

    /// LibJS interrupts cannot be cleared, so an exited runtime runs no more code.
    fn ensure_usable(&self) -> Result<()> {
        if self.engine.vm().interrupt_requested() {
            return Err(TukiError::Terminated);
        }

        Ok(())
    }

    async fn run_evaluation(
        &mut self,
        evaluation: Result<Persistent>,
        entry: EntryKind,
    ) -> Result<()> {
        let result = match evaluation {
            Ok(evaluation) => {
                self.event_loop
                    .run_entry(&self.engine, &evaluation, entry)
                    .await
            }
            // A synchronous entrypoint can request an exit before the loop starts.
            Err(error) => match self.event_loop.exit_requested() {
                Some(code) => Err(TukiError::Exit(code)),
                None => {
                    // A synchronous CommonJS evaluation can fail before run_entry.
                    if !self.engine.vm().interrupt_requested() {
                        let notification = self.engine.with(|ctx| {
                            event_loop::emit_lifecycle(ctx, "exit", &[ctx.number(1.0)])
                        });
                        if let Some(code) = self.event_loop.exit_requested() {
                            Err(TukiError::Exit(code))
                        } else {
                            match notification {
                                Ok(_) => Err(error),
                                Err(error) => Err(error),
                            }
                        }
                    } else {
                        Err(error)
                    }
                }
            },
        };

        if result.is_err() {
            self.event_loop.cancel_all(self.engine.vm());
        }

        result
    }

    /// Obtain a revocable handle that can interrupt this runtime from another thread.
    pub fn interrupt_handle(&self) -> InterruptHandle {
        self.interrupt.clone()
    }

    /// The exit code JavaScript set for normal completion, such as `process.exitCode`.
    /// An explicit exit request is reported as [`TukiError::Exit`] instead.
    pub fn exit_code(&self) -> Option<i32> {
        self.event_loop.exit_code()
    }
}

impl Drop for Tuki {
    fn drop(&mut self) {
        *self
            .interrupt
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = None;
        let vm = self.engine.vm();

        // Abort native futures first so none completes into a VM that is going away.
        self.event_loop.cancel_all(vm);
        self.resolution.release();
        self.engine.with(|ctx| {
            if let Err(error) = crate::ops::native_addon_shutdown(ctx) {
                eprintln!("Native addon shutdown: {error}");
            }
        });

        // Extension state and the embedded handler may hold Persistent values.
        self.fetch_handler = None;
        self.state.clear();

        if let Ok(host) = HostState::get(vm) {
            host.release(vm);
        }
    }
}

#[derive(Default)]
pub struct RuntimeBuilder {
    extensions: Vec<Extension>,
    state: State,
    permissions: PermissionsContainer,
    package_resolution: bool,
    sloppy_imports: bool,
    tsconfig_path: Option<PathBuf>,
    random_seed: Option<u64>,
    expose_gc: bool,
    vfs: Option<Arc<Vfs>>,
    file_access_log: Option<Arc<FileAccessLog>>,
}

impl RuntimeBuilder {
    /// Serve paths below the embedded root from `vfs`, the application of a standalone
    /// executable. Workers inherit it.
    pub fn vfs(mut self, vfs: Option<Arc<Vfs>>) -> Self {
        self.vfs = vfs;

        self
    }

    /// Record the files and links that module resolution reads, for tools that
    /// package an application.
    pub fn file_access_log(mut self, log: Arc<FileAccessLog>) -> Self {
        self.file_access_log = Some(log);

        self
    }

    /// Enable bare package and package-import resolution for this instance.
    /// Relative imports remain available. This is not a filesystem sandbox.
    pub fn package_resolution(mut self, enabled: bool) -> Self {
        self.package_resolution = enabled;

        self
    }

    /// Resolve missing relative and `file:` imports to TypeScript or JavaScript
    /// sources, like Deno's `--unstable-sloppy-imports`. Files inside
    /// `node_modules` keep Node's resolution rules.
    pub fn sloppy_imports(mut self, enabled: bool) -> Self {
        self.sloppy_imports = enabled;

        self
    }

    /// Read JSX options from this TypeScript or JavaScript project file instead of
    /// `tsconfig.json` or `jsconfig.json` in the working directory. A relative path
    /// is relative to the working directory. Files with a JSX runtime pragma do not
    /// need a project file.
    pub fn tsconfig_path(mut self, path: Option<PathBuf>) -> Self {
        self.tsconfig_path = path;

        self
    }

    /// Set the host-controlled capability policy for this runtime. Extensions
    /// must consult the container for every capability they expose.
    pub fn permissions(mut self, permissions: PermissionsContainer) -> Self {
        self.permissions = permissions;
        self
    }

    pub fn extension(mut self, extension: Extension) -> Self {
        self.extensions.push(extension);

        self
    }

    pub fn state<T: 'static>(mut self, value: T) -> Self {
        self.state.insert_initial(value);

        self
    }

    /// Use a deterministic Math.random sequence in the primary realm.
    pub fn random_seed(mut self, seed: Option<u64>) -> Self {
        self.random_seed = seed;
        self
    }

    /// Expose synchronous garbage collection to JavaScript in the primary realm.
    pub fn expose_gc(mut self, enabled: bool) -> Self {
        self.expose_gc = enabled;
        self
    }

    pub fn build(self) -> Result<Tuki> {
        Tuki::construct(self)
    }
}
