use std::{fmt::Display, future::Future};

use tuki_macros::generate_ops_module;

use crate::values::{Ctx, Function, IntoJs, Promise, Result};

mod async_context;
mod dom_exception;
mod microtasks;
mod modules;
mod primordials;
mod stack;
use async_context::{get_async_context, set_async_context};
use dom_exception::register_dom_exception;
use microtasks::enqueue_microtask;
use modules::{
    builtin_modules, commonjs_builtin, commonjs_compile, commonjs_identity, commonjs_imported_json,
    commonjs_load, commonjs_load_source, commonjs_lookup_paths, commonjs_require_module,
    commonjs_resolve, commonjs_resolve_extensions, is_builtin_module, module_default_resolve,
    module_format, module_hooked_identity, register_module_hooks, register_webassembly_loader,
    strip_typescript_types,
};
use primordials::uncurry_this;
use stack::{
    capture_stack_frames, map_stack_frames, set_source_map_support, source_map_id,
    source_map_payload, source_map_support, stack_frames,
};

generate_ops_module!(
    ops = [
        get_async_context,
        set_async_context,
        enqueue_microtask,
        commonjs_resolve,
        commonjs_resolve_extensions,
        commonjs_compile,
        commonjs_load,
        commonjs_load_source,
        commonjs_imported_json,
        commonjs_require_module,
        commonjs_builtin,
        commonjs_identity,
        commonjs_lookup_paths,
        builtin_modules,
        is_builtin_module,
        strip_typescript_types,
        register_webassembly_loader,
        register_module_hooks,
        module_default_resolve,
        module_format,
        module_hooked_identity,
        stack_frames,
        capture_stack_frames,
        map_stack_frames,
        source_map_support,
        set_source_map_support,
        source_map_id,
        source_map_payload,
        register_dom_exception,
        uncurry_this,
    ],
    name = CoreOps
);

/// Schedule an owned native future on the current runtime's host event loop. The
/// returned promise settles on the runtime's thread after the future completes.
pub fn spawn<'js, F, T, E>(ctx: Ctx<'js>, future: F) -> Result<Promise<'js>>
where
    F: Future<Output = std::result::Result<T, E>> + Send + 'static,
    T: Send + 'static + for<'a> IntoJs<'a>,
    E: Display + Send + 'static,
{
    crate::runtime::event_loop::EventLoop::spawn_op(ctx, future)
}

/// Schedule a native operation whose event-loop reference can be changed by its owner.
pub fn spawn_tracked<'js, F, T, E>(
    ctx: Ctx<'js>,
    future: F,
    referenced: bool,
) -> Result<(Promise<'js>, crate::scheduling::TaskId)>
where
    F: Future<Output = std::result::Result<T, E>> + Send + 'static,
    T: Send + 'static + for<'a> IntoJs<'a>,
    E: Display + Send + 'static,
{
    crate::runtime::event_loop::EventLoop::spawn_tracked_op(ctx, future, referenced)
}

pub use crate::runtime::event_loop::EventSender;

/// Open a persistent event source for native work that produces many results, such as
/// reads from a socket. `start` receives the sender and returns an owned future that
/// runs on Tokio. `callback` runs on the runtime's thread with each event, in the async
/// context that is current when the source opens. Unlike [`spawn`], an event creates no
/// promise or task. The source ends when its future returns or [`close_source`] closes
/// it. [`set_referenced`] changes whether it keeps the event loop alive.
pub fn spawn_source<'js, T, F, Fut>(
    ctx: Ctx<'js>,
    callback: Function<'js>,
    referenced: bool,
    start: F,
) -> Result<crate::scheduling::TaskId>
where
    T: Send + 'static + for<'a> IntoJs<'a>,
    F: FnOnce(EventSender<T>) -> Fut,
    Fut: Future<Output = ()> + Send + 'static,
{
    crate::runtime::event_loop::EventLoop::spawn_source_op(ctx, callback, referenced, start)
}

/// Close an event source and cancel its future. Events it sent but the callback has
/// not received yet are discarded. Unknown and ended sources are ignored.
pub fn close_source(ctx: Ctx<'_>, id: crate::scheduling::TaskId) -> Result<()> {
    crate::runtime::event_loop::EventLoop::close_source(ctx, id)
}

/// Change only the reference status of a pending asynchronous operation.
pub fn set_referenced(ctx: Ctx<'_>, id: crate::scheduling::TaskId, referenced: bool) -> Result<()> {
    crate::runtime::event_loop::EventLoop::set_async_referenced(ctx, id, referenced)
}

/// Whether an extension was selected for this runtime, independent of what the
/// embedding binary was compiled with.
pub fn has_extension(ctx: Ctx<'_>, name: &str) -> Result<bool> {
    Ok(crate::runtime::host::resolution(ctx)?
        .registry
        .extensions
        .iter()
        .any(|extension| extension.name == name))
}

/// Native addon loading is supplied by an optional extension, never by core.
pub type NativeAddonLoader = for<'js> fn(
    Ctx<'js>,
    &std::path::Path,
    crate::values::Value<'js>,
) -> Result<crate::values::Value<'js>>;

struct NativeAddonSupport(NativeAddonLoader);

/// Register the loader for this runtime. Call during extension initialization.
pub fn register_native_addon_loader(ctx: Ctx<'_>, loader: NativeAddonLoader) -> Result<()> {
    crate::state::with_state(ctx, |state| {
        if state.contains::<NativeAddonSupport>()? {
            return Err(crate::values::Error::message(
                "Native addon loader already registered",
            ));
        }
        state.insert(NativeAddonSupport(loader))?;
        Ok(())
    })
}

/// Dispatch native addon registration without holding a state borrow across JavaScript.
pub fn load_native_addon<'js>(
    ctx: Ctx<'js>,
    path: &std::path::Path,
    exports: crate::values::Value<'js>,
) -> Result<crate::values::Value<'js>> {
    let loader = crate::state::with_state(ctx, |state| {
        state
            .get::<NativeAddonSupport>()
            .map(|support| support.0)
            .map_err(|_| {
                crate::values::Error::message("Native addon support is not enabled")
                    .with_code("ERR_DLOPEN_DISABLED")
            })
    })?;

    use crate::permissions::{PermissionKind, check_resource, current};
    if !current(ctx)?.allows_all(PermissionKind::Addons) {
        let path = path.to_str().ok_or_else(|| {
            crate::values::Error::message("Cannot authorize a non-Unicode addon path")
                .with_code("ERR_ACCESS_DENIED")
        })?;
        check_resource(ctx, PermissionKind::Addons, path, "native addon loading")?;
    }

    // The operating system loads libraries from files, so an embedded addon is
    // copied to the host first.
    let extracted = match crate::vfs::current(ctx)? {
        Some(vfs) if vfs.contains(path) => Some(vfs.extract(path).map_err(|error| {
            crate::values::Error::message(format!(
                "Cannot extract the embedded native addon {}: {error}",
                path.display()
            ))
            .with_code("ERR_DLOPEN_FAILED")
        })?),
        _ => None,
    };

    loader(ctx, extracted.as_deref().unwrap_or(path), exports)
}

type NativeAddonCallback = for<'js> fn(Ctx<'js>) -> Result<()>;

struct NativeAddonLifecycle {
    checkpoint: NativeAddonCallback,
    shutdown: NativeAddonCallback,
}

/// Register optional owner-thread callbacks. The checkpoint runs outside the GC,
/// and shutdown runs before runtime state and the VM are destroyed.
pub fn register_native_addon_lifecycle(
    ctx: Ctx<'_>,
    checkpoint: NativeAddonCallback,
    shutdown: NativeAddonCallback,
) -> Result<()> {
    crate::state::with_state(ctx, |state| {
        if state.contains::<NativeAddonLifecycle>()? {
            return Err(crate::values::Error::message(
                "Native addon lifecycle already registered",
            ));
        }
        state.insert(NativeAddonLifecycle {
            checkpoint,
            shutdown,
        })?;
        Ok(())
    })
}

pub(crate) fn native_addon_checkpoint(ctx: Ctx<'_>) -> Result<()> {
    let callback = crate::state::with_state(ctx, |state| {
        Ok(state
            .get::<NativeAddonLifecycle>()
            .ok()
            .map(|hooks| hooks.checkpoint))
    })?;
    callback.map_or(Ok(()), |callback| callback(ctx))
}

pub(crate) fn native_addon_shutdown(ctx: Ctx<'_>) -> Result<()> {
    let callback = crate::state::with_state(ctx, |state| {
        Ok(state
            .get::<NativeAddonLifecycle>()
            .ok()
            .map(|hooks| hooks.shutdown))
    })?;
    callback.map_or(Ok(()), |callback| callback(ctx))
}

/// Resolve a public built-in namespace without looking up a mutable JS global.
pub fn builtin_namespace<'js>(ctx: Ctx<'js>, name: &str) -> Result<crate::values::Object<'js>> {
    crate::module_loader::commonjs::require_builtin(ctx, name)
}

/// A GC-rooted snapshot of the runtime's AsyncLocalStorage context.
#[derive(Clone)]
pub struct AsyncContextSnapshot(crate::values::Persistent);

pub fn capture_async_context(ctx: Ctx<'_>) -> Result<AsyncContextSnapshot> {
    let host = crate::runtime::host::HostState::get(ctx.vm())?;
    let value = host.async_context.get().map_or_else(
        || ctx.undefined(),
        |object| {
            crate::values::Value::from_raw(
                ctx,
                libjs_sys::libjs_rust::api::Value::from_object(object),
            )
        },
    );
    Ok(AsyncContextSnapshot(crate::values::Persistent::save(value)))
}

pub fn replace_async_context(
    ctx: Ctx<'_>,
    snapshot: &AsyncContextSnapshot,
) -> Result<AsyncContextSnapshot> {
    let previous = capture_async_context(ctx)?;
    let value = snapshot.0.value(ctx)?;
    let context = value.as_object().map(|object| object.raw());
    crate::runtime::host::HostState::get(ctx.vm())?
        .async_context
        .set(context);
    Ok(previous)
}

pub fn with_async_context<T>(
    ctx: Ctx<'_>,
    snapshot: &AsyncContextSnapshot,
    f: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let value = snapshot.0.value(ctx)?;
    let host = crate::runtime::host::HostState::get(ctx.vm())?;
    let _guard = host.enter_context(value.as_object().map(|object| object.raw()));
    f()
}

/// Notify LibGC of native allocations without passing native pointers into the heap.
pub fn account_external_allocation(ctx: Ctx<'_>, bytes: usize) {
    ctx.vm().heap().did_allocate_external_memory(bytes);
}
