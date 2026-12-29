//! Host scheduling mechanisms used by JavaScript-facing extensions.

pub use crate::runtime::event_loop::{TaskId, TimerKind};
use crate::{
    runtime::event_loop::EventLoop,
    values::{Ctx, Function, Object, Result},
};

pub fn schedule_timer<'js>(
    ctx: Ctx<'js>,
    callback: Function<'js>,
    kind: TimerKind,
) -> Result<TaskId> {
    EventLoop::schedule_timer(ctx, callback, kind)
}

pub fn refresh_timer<'js>(
    ctx: Ctx<'js>,
    id: TaskId,
    callback: Function<'js>,
    kind: TimerKind,
    referenced: bool,
) -> Result<()> {
    EventLoop::refresh_timer(ctx, id, callback, kind, referenced)
}

/// The loop time in milliseconds at which a pending timeout or interval was armed, as
/// Node's `_idleStart` reports it. `None` for immediates and timers that are not pending.
pub fn timer_start(ctx: Ctx<'_>, id: TaskId) -> Result<Option<u64>> {
    EventLoop::timer_start(ctx, id)
}

/// Make a pending timeout or interval due its delay after `start`, as assigning Node's
/// `_idleStart` does. Other timers are ignored.
pub fn set_timer_start(ctx: Ctx<'_>, id: TaskId, start: u64) -> Result<()> {
    EventLoop::set_timer_start(ctx, id, start)
}

pub fn cancel_timer(ctx: Ctx<'_>, id: TaskId, immediate: bool) -> Result<()> {
    EventLoop::cancel_timer(ctx, id, immediate)
}

/// Choose whether a pending timer keeps the runtime alive. Timers are referenced when
/// scheduled. An unreferenced timer still fires while other work keeps the event loop
/// running. Unknown, cancelled, and completed timers are ignored.
pub fn set_timer_referenced(ctx: Ctx<'_>, id: TaskId, referenced: bool) -> Result<()> {
    EventLoop::set_timer_referenced(ctx, id, referenced)
}

/// Whether a currently pending timer keeps the runtime alive.
pub fn timer_has_ref(ctx: Ctx<'_>, id: TaskId) -> Result<bool> {
    EventLoop::timer_has_ref(ctx, id)
}

/// Snapshot the kinds of referenced tasks currently keeping this runtime alive.
pub fn active_resources(ctx: Ctx<'_>) -> Result<Vec<String>> {
    EventLoop::active_resources(ctx)
}

/// Queue `callback` to run at the next checkpoint, before promise jobs. Ticks run in
/// FIFO order with the elements of `arguments` as parameters and `this` undefined. A tick
/// queued by another tick runs in the same checkpoint. A throwing tick stops the execution.
pub fn queue_tick<'js>(
    ctx: Ctx<'js>,
    callback: Function<'js>,
    arguments: Option<Object<'js>>,
) -> Result<()> {
    EventLoop::queue_tick(ctx, callback, arguments)
}
