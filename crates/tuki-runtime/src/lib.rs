//! The standard Tuki API set, assembled from statically linked extensions.

pub use tuki_core::module_loader::syntax::eval_has_module_syntax;
pub use tuki_core::runtime::tuki::{RuntimeBuilder, Tuki};
pub use tuki_core::{engine, error, http, module_loader, permissions, types, version, vfs};

#[cfg(feature = "node")]
pub use tuki_node::{
    ProcessChdir, ProcessConfig, ProcessSignalEvents, ProcessUmask, enable_host_process_title,
    parse_env, set_host_process_title,
};

/// Select the extensions enabled at compile time for this standard runtime.
/// Use the core builder to select a different set for an individual instance.
pub fn builder() -> RuntimeBuilder {
    let builder = Tuki::builder()
        .package_resolution(true)
        .extension(tuki_runtime_api::init());
    #[cfg(feature = "workers")]
    let builder = builder
        .state(tuki_workers::WorkerFactory(build_worker))
        .extension(tuki_workers::init());

    #[cfg(feature = "webidl")]
    let builder = builder.extension(tuki_webidl::init());

    #[cfg(feature = "events")]
    let builder = builder.extension(tuki_events::init());
    #[cfg(feature = "performance")]
    let builder = builder.extension(tuki_performance::init());
    #[cfg(feature = "url")]
    let builder = builder.extension(tuki_url::init());
    #[cfg(feature = "structured-clone")]
    let builder = builder.extension(tuki_structured_clone::init());
    #[cfg(feature = "streams")]
    let builder = builder.extension(tuki_streams::init());
    #[cfg(feature = "blob")]
    let builder = builder.extension(tuki_blob::init());
    #[cfg(feature = "encoding")]
    let builder = builder.extension(tuki_encoding::init());
    #[cfg(feature = "wasm")]
    let builder = builder.extension(tuki_wasm::init());
    #[cfg(feature = "node")]
    let builder = builder
        .extension(tuki_node::init())
        .extension(tuki_node::dns::init())
        .extension(tuki_node::ffi::init())
        .extension(tuki_node::sqlite::init());
    #[cfg(feature = "napi")]
    let builder = builder.extension(tuki_napi::init());
    #[cfg(feature = "inspect")]
    let builder = builder.extension(tuki_inspect::init());
    #[cfg(feature = "console")]
    let builder = builder.extension(tuki_console::init());
    #[cfg(all(feature = "node", feature = "console"))]
    let builder = builder.extension(tuki_node::console::init());
    #[cfg(feature = "timers")]
    let builder = builder.extension(tuki_timers::init());
    #[cfg(feature = "fs")]
    let builder = builder.extension(tuki_fs::init());
    #[cfg(feature = "crypto")]
    let builder = builder.extension(tuki_crypto::init());
    #[cfg(all(feature = "crypto", feature = "node"))]
    let builder = builder.extension(tuki_node::crypto::init());
    #[cfg(all(feature = "wasm", feature = "node"))]
    let builder = builder.extension(tuki_node::wasi::init());

    #[cfg(all(feature = "streams", feature = "encoding"))]
    let builder = builder.extension(tuki_streams::encoding::init());

    #[cfg(all(feature = "blob", feature = "url"))]
    let builder = builder.extension(tuki_blob::url::init());

    #[cfg(feature = "fetch")]
    let builder = builder.extension(tuki_fetch::init());

    #[cfg(feature = "tls")]
    let builder = builder.extension(tuki_tls::init());

    #[cfg(feature = "tcp")]
    let builder = builder.extension(tuki_tcp::init());

    #[cfg(feature = "udp")]
    let builder = builder.extension(tuki_udp::init());

    #[cfg(feature = "http")]
    let builder = builder.extension(tuki_http::init());

    #[cfg(all(feature = "blob", feature = "node"))]
    let builder = builder.extension(tuki_node::stream::init());
    #[cfg(all(feature = "blob", feature = "node"))]
    let builder = builder.extension(tuki_node::zlib::init());

    #[cfg(all(feature = "tcp", feature = "blob", feature = "node"))]
    let builder = builder.extension(tuki_node::net::init());

    #[cfg(all(feature = "tcp", feature = "blob", feature = "node"))]
    let builder = builder.extension(tuki_node::tls::init());
    #[cfg(all(feature = "http", feature = "tcp", feature = "node"))]
    let builder = builder.extension(tuki_node::http::init());

    #[cfg(all(feature = "udp", feature = "node"))]
    let builder = builder.extension(tuki_node::dgram::init());

    #[cfg(all(feature = "url", feature = "node"))]
    let builder = builder.extension(tuki_node::url::init());

    #[cfg(all(feature = "timers", feature = "node"))]
    let builder = builder.extension(tuki_node::test_runner::init());

    builder
}

#[cfg(feature = "workers")]
fn build_worker(
    initial: tuki_workers::WorkerInitialState,
    context: tuki_workers::WorkerContext,
) -> Result<Tuki, error::TukiError> {
    let builder = builder()
        .sloppy_imports(context.sloppy_imports())
        .tsconfig_path(context.tsconfig_path())
        .vfs(context.vfs())
        .permissions(context.permissions())
        .state(context);
    #[cfg(feature = "node")]
    let builder = if let Some(initial) = initial {
        let config = initial
            .downcast::<ProcessConfig>()
            .map_err(|_| error::TukiError::Engine("Invalid worker initial state".into()))?;
        builder.state(*config)
    } else {
        builder
    };
    #[cfg(not(feature = "node"))]
    if initial.is_some() {
        return Err(error::TukiError::Engine(
            "Unsupported worker initial state".into(),
        ));
    }
    builder.build()
}
