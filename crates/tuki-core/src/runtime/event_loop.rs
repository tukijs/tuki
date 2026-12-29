use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, VecDeque},
    ffi::c_void,
    fmt::Display,
    future::Future,
    rc::Rc,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use libjs_sys::libjs_rust::api::{
    self, AsyncWaitHostHooks, AsyncWaitQueue, Gc, HeapFunction, Realm, Vm,
};
use tokio::{
    sync::{Notify, mpsc},
    task::JoinHandle,
    time::{Instant, sleep_until},
};

use super::{
    engine::Engine,
    host::{self, HostState, Job, Tick},
};
use crate::{
    error::TukiError,
    types::Result,
    values::{self, Ctx, Error, Function, IntoJs, Object, Promise, PromiseStatus, Value},
};

pub type TaskId = u32;

/// How the entrypoint ran, which decides whether ticks or promise jobs run first after it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryKind {
    /// ES module evaluation runs inside promise jobs, so pending jobs drain before ticks.
    Module,
    /// A CommonJS entrypoint runs synchronously, so pending ticks run before promise jobs.
    Script,
}

#[derive(Clone, Copy, Debug)]
pub enum TimerKind {
    Timeout(Duration),
    Interval(Duration),
    Immediate,
}

/// A message from a Tokio task to the event loop.
enum Completion {
    /// A native operation finished and its promise can settle.
    Settle(TaskId, Box<dyn AsyncCompletion>),
    /// An event source produced a value for its callback.
    Event(TaskId, Box<dyn SourceEvent>),
    /// An event source's future ended. No more events follow from it.
    SourceEnded(TaskId),
}

/// A timer's deadline in loop milliseconds, then its arming order, so timers with equal
/// deadlines run in the order they were armed.
type TimerKey = (u64, u64);

/// Where an armed timeout or interval sits in the timer queue.
#[derive(Clone, Copy)]
struct TimerSlot {
    /// Loop milliseconds when the timer was armed. Node exposes this as `_idleStart`.
    start: u64,
    key: TimerKey,
}

enum PendingKind {
    Timer(TimerKind),
    Async,
    /// A persistent event source whose callback runs for each event it sends. The flag
    /// is shared with its senders and cleared when the source closes or ends.
    Source(Arc<AtomicBool>),
    /// The timeout of an `Atomics.waitAsync()` wait, by the engine's wait ID.
    AsyncWaitTimeout(u64),
}

struct PendingTask {
    kind: PendingKind,
    /// Set for armed timeouts and intervals.
    timer: Option<TimerSlot>,
    handle: Option<JoinHandle<()>>,
    /// Whether the task keeps the event loop alive.
    referenced: bool,
}

struct Inner {
    next_id: TaskId,
    /// Pending host work. JavaScript values for each task live in the host state.
    pending: HashMap<TaskId, PendingTask>,
    /// How many pending tasks do not keep the event loop alive.
    unreferenced: usize,
    tx: mpsc::UnboundedSender<Completion>,
    /// Set by an exit request. Execution stops at the next host boundary.
    exit: Option<i32>,
    exit_code: Option<i32>,
    /// The zero point of loop time, which counts whole milliseconds like libuv's.
    origin: Instant,
    /// Armed timeouts and intervals. The loop runs them itself instead of spawning a
    /// sleep for each, so every timer that is due runs in the same timers phase.
    timers: BTreeMap<TimerKey, TaskId>,
    timer_sequence: u64,
    /// Immediates in scheduling order. Cancelled ones are skipped when popped.
    immediates: VecDeque<TaskId>,
}

impl Inner {
    fn insert(&mut self, id: TaskId, task: PendingTask) {
        if !task.referenced {
            self.unreferenced += 1;
        }

        if let Some(previous) = self.pending.insert(id, task)
            && !previous.referenced
        {
            self.unreferenced -= 1;
        }
    }

    fn remove(&mut self, id: TaskId) -> Option<PendingTask> {
        let task = self.pending.remove(&id)?;

        if !task.referenced {
            self.unreferenced -= 1;
        }

        if let Some(timer) = task.timer {
            self.timers.remove(&timer.key);
        }

        Some(task)
    }

    /// Milliseconds since the loop was created.
    fn clock(&self) -> u64 {
        u64::try_from(self.origin.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn arm_timer(&mut self, id: TaskId, start: u64, delay: Duration) -> TimerSlot {
        let delay = u64::try_from(delay.as_millis()).unwrap_or(u64::MAX);

        self.timer_sequence += 1;

        let key = (start.saturating_add(delay), self.timer_sequence);

        self.timers.insert(key, id);

        TimerSlot { start, key }
    }

    /// The earliest timer due at or before `now`, removed from the queue.
    fn pop_due_timer(&mut self, now: u64) -> Option<TaskId> {
        let entry = self.timers.first_entry()?;

        if entry.key().0 > now {
            return None;
        }

        Some(entry.remove())
    }

    fn next_deadline(&self) -> Option<Instant> {
        let (&(deadline, _), _) = self.timers.first_key_value()?;

        Some(self.origin + Duration::from_millis(deadline))
    }
}

/// Rust-side event loop state shared with native operations.
pub(crate) struct LoopState(RefCell<Inner>);

impl LoopState {
    fn next_id(&self) -> values::Result<TaskId> {
        let mut inner = self.0.borrow_mut();
        let id = inner
            .next_id
            .checked_add(1)
            .ok_or_else(|| Error::message("Task ID limit reached"))?;

        inner.next_id = id;

        Ok(id)
    }

    fn cancel_all(&self) {
        let pending: Vec<_> = {
            let mut inner = self.0.borrow_mut();

            inner.unreferenced = 0;
            inner.timers.clear();
            inner.immediates.clear();
            inner.pending.drain().collect()
        };

        for (_, task) in pending {
            if let PendingKind::Source(open) = &task.kind {
                open.store(false, Ordering::Release);
            }

            if let Some(handle) = task.handle {
                handle.abort();
            }
        }
    }

    fn exit_requested(&self) -> Option<i32> {
        self.0.borrow().exit
    }

    fn has_pending_tasks(&self) -> bool {
        let inner = self.0.borrow();

        inner.pending.len() > inner.unreferenced
    }
}

trait SourceEvent: Send {
    fn into_value<'js>(self: Box<Self>, ctx: Ctx<'js>) -> values::Result<Value<'js>>;
}

impl<T> SourceEvent for T
where
    T: Send + 'static + for<'js> IntoJs<'js>,
{
    fn into_value<'js>(self: Box<Self>, ctx: Ctx<'js>) -> values::Result<Value<'js>> {
        (*self).into_js(ctx)
    }
}

/// Sends events from a native future to the callback of its event source. Events
/// arrive in the order they were sent, in order with other native completions. Clones
/// may be moved to other tasks and threads.
pub struct EventSender<T> {
    id: TaskId,
    tx: mpsc::UnboundedSender<Completion>,
    open: Arc<AtomicBool>,
    _event: std::marker::PhantomData<fn(T)>,
}

impl<T> Clone for EventSender<T> {
    fn clone(&self) -> Self {
        Self {
            id: self.id,
            tx: self.tx.clone(),
            open: self.open.clone(),
            _event: std::marker::PhantomData,
        }
    }
}

impl<T> EventSender<T>
where
    T: Send + 'static + for<'js> IntoJs<'js>,
{
    /// Queue an event for the callback. Returns false, and drops the event, once the
    /// source has closed, its future has ended or the runtime has stopped. An event sent
    /// while the source closes may instead be dropped on the runtime's thread.
    pub fn send(&self, event: T) -> bool {
        self.is_open()
            && self
                .tx
                .send(Completion::Event(self.id, Box::new(event)))
                .is_ok()
    }

    /// Whether the source still accepts events.
    pub fn is_open(&self) -> bool {
        self.open.load(Ordering::Acquire)
    }
}

/// Reports the end of an event source, including when its future is dropped.
struct SourceGuard {
    id: TaskId,
    tx: mpsc::UnboundedSender<Completion>,
    open: Arc<AtomicBool>,
}

impl Drop for SourceGuard {
    fn drop(&mut self) {
        self.open.store(false, Ordering::Release);
        let _ = self.tx.send(Completion::SourceEnded(self.id));
    }
}

trait AsyncCompletion: Send {
    fn settle(self: Box<Self>, ctx: Ctx<'_>, promise: Promise<'_>) -> values::Result<()>;
}

impl<T> AsyncCompletion for std::result::Result<T, String>
where
    T: Send + 'static + for<'js> IntoJs<'js>,
{
    fn settle(self: Box<Self>, ctx: Ctx<'_>, promise: Promise<'_>) -> values::Result<()> {
        let result = match *self {
            Ok(value) => value.into_js(ctx),
            Err(message) => Err(Error::message(message)),
        };

        match result {
            Ok(value) => promise.resolve(value),
            Err(error) => promise.reject(error.into_value(ctx)),
        }?;

        Ok(())
    }
}

/// Queues of `Atomics.waitAsync()` waits that another thread completed. The engine hands
/// them over from that thread, and the loop dispatches them on its own.
#[derive(Default)]
struct AsyncWaitWakeups {
    queues: Mutex<Vec<AsyncWaitQueue>>,
    notify: Notify,
}

impl AsyncWaitWakeups {
    fn take(&self) -> Vec<AsyncWaitQueue> {
        core::mem::take(&mut *self.queues.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

pub struct EventLoop {
    state: Rc<LoopState>,
    rx: mpsc::UnboundedReceiver<Completion>,
    async_waits: Arc<AsyncWaitWakeups>,
}

impl EventLoop {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::unbounded_channel();

        Self {
            state: Rc::new(LoopState(RefCell::new(Inner {
                next_id: 0,
                pending: HashMap::new(),
                unreferenced: 0,
                tx,
                exit: None,
                exit_code: None,
                origin: Instant::now(),
                timers: BTreeMap::new(),
                timer_sequence: 0,
                immediates: VecDeque::new(),
            }))),
            rx,
            async_waits: Arc::default(),
        }
    }

    /// Has `vm` schedule the jobs of `Atomics.waitAsync()` on this loop. Pending waits do
    /// not keep the loop alive, as in Node.
    pub(crate) fn install_async_wait_hooks(&self, vm: &Vm) {
        let wakeups = Arc::into_raw(self.async_waits.clone());
        let hooks = AsyncWaitHostHooks {
            data: wakeups.cast_mut().cast(),
            wake: wake_async_waits,
            destroy: destroy_async_wait_wakeups,
            enqueue_resolution: resolve_async_wait,
            schedule_timeout: schedule_async_wait_timeout,
            cancel_timeout: cancel_async_wait_timeout,
        };

        // SAFETY: The wakeups are synchronized, so wake() can run on any thread, and the
        // hooks own the reference passed as their data until destroy(). The hooks queue
        // no realm: a timeout keeps only the wait ID, which the engine looks up.
        unsafe { vm.set_async_wait_hooks(hooks) };
    }

    /// Complete the waits that other threads notified.
    fn dispatch_async_waits(&self) {
        for queue in self.async_waits.take() {
            queue.dispatch();
        }
    }

    pub(crate) fn state(&self) -> &Rc<LoopState> {
        &self.state
    }

    pub fn queue_tick<'js>(
        ctx: Ctx<'js>,
        callback: Function<'js>,
        arguments: Option<Object<'js>>,
    ) -> values::Result<()> {
        ctx.ensure_same_vm(callback.ctx())?;

        if let Some(arguments) = &arguments {
            ctx.ensure_same_vm(arguments.ctx())?;
        }

        let host = HostState::get(ctx.vm())?;

        host.ticks.borrow_mut(ctx.vm()).push_back(Tick {
            context: host.async_context.get(),
            callback: callback.raw(),
            arguments: arguments.map(|arguments| arguments.raw()),
        });

        Ok(())
    }

    pub(crate) fn enqueue_microtask(ctx: Ctx<'_>, callback: Function<'_>) -> values::Result<()> {
        ctx.ensure_same_vm(callback.ctx())?;

        let host = HostState::get(ctx.vm())?;

        host.jobs
            .borrow_mut(ctx.vm())
            .push_back(Job::Callback(callback.raw(), host.async_context.get()));

        Ok(())
    }

    fn run_ticks(state: &LoopState, ctx: Ctx<'_>) -> Result<()> {
        let host = HostState::get(ctx.vm())?;

        loop {
            if state.exit_requested().is_some() {
                return Ok(());
            }

            // Release the queue borrow before the callback, which may queue more ticks.
            let tick = host.ticks.borrow_mut(ctx.vm()).pop_front();
            let Some(tick) = tick else {
                return Ok(());
            };
            let _guard = host.enter_context(tick.context);
            let callback = Function::from_raw(ctx, tick.callback);
            let this = ctx.undefined();

            let result = match tick.arguments {
                None => callback.call(this, &[]),
                Some(arguments) => {
                    let arguments = Object::from_raw(ctx, arguments);
                    let length = values::Array::length(&arguments)?;
                    let list = values::Values::new(ctx);

                    for index in 0..length.min(u64::from(u32::MAX)) as u32 {
                        list.push(arguments.get_index::<Value>(index)?)?;
                    }

                    callback.call_values(this, &list)
                }
            };

            if let Err(error) = result {
                handle_exception(ctx, error, "uncaughtException")?;
            }
        }
    }

    /// Run queued promise jobs and microtasks until the queue is empty.
    pub(crate) fn drain_jobs(ctx: Ctx<'_>) -> Result<()> {
        let vm = ctx.vm();
        let host = HostState::get(vm)?;

        loop {
            let job = host.jobs.borrow_mut(vm).pop_front();
            let Some(job) = job else {
                break;
            };

            let context = match &job {
                Job::Engine(_, context) | Job::Callback(_, context) => *context,
            };
            let _guard = host.enter_context(context);
            let result = match job {
                Job::Engine(job, _) => {
                    let _job_scope = host.enter_engine_job();
                    HeapFunction::call(job, vm).map(|_| ())
                }
                Job::Callback(callback, _) => api::call(
                    vm,
                    api::Value::from_object(callback),
                    api::Value::UNDEFINED,
                    &[],
                )
                .map(|_| ()),
            };

            if let Err(thrown) = result {
                handle_exception(ctx, Error::from_throw(ctx, thrown), "uncaughtException")?;
            }
        }

        vm.run_queued_finalization_registry_cleanup_jobs();
        if let Err(error) = crate::ops::native_addon_checkpoint(ctx) {
            handle_exception(ctx, error, "uncaughtException")?;
        }

        Ok(())
    }

    /// Run ticks, then promise jobs, until neither queue has work. Promise jobs can
    /// queue ticks, and ticks can queue promise jobs.
    fn checkpoint(state: &LoopState, ctx: Ctx<'_>) -> Result<()> {
        let host = HostState::get(ctx.vm())?;

        loop {
            Self::run_ticks(state, ctx)?;

            // Work queued before an exit request must not run after it.
            if state.exit_requested().is_some() {
                return Ok(());
            }

            Self::drain_jobs(ctx)?;

            if (host.ticks.borrow().is_empty() && host.jobs.borrow().is_empty())
                || state.exit_requested().is_some()
            {
                return Ok(());
            }
        }
    }

    fn check_rejections(ctx: Ctx<'_>) -> Result<()> {
        let host = HostState::get(ctx.vm())?;
        // Take only one at a time: a rejection listener can handle other pending
        // rejections before they have been reported.
        loop {
            let promise = {
                let mut pending = host.rejections.borrow_mut(ctx.vm());
                if pending.is_empty() {
                    None
                } else {
                    let (promise, context) = pending.remove(0);
                    Some((Promise::from_raw(ctx, promise), context))
                }
            };
            let Some((promise, context)) = promise else {
                break;
            };
            let _guard = host.enter_context(context);
            let reason = promise.result();
            if !emit_lifecycle(
                ctx,
                "unhandledRejection",
                &[reason.clone(), promise.as_value()],
            )? && !emit_lifecycle(
                ctx,
                "uncaughtException",
                &[reason.clone(), ctx.string("unhandledRejection")],
            )? {
                return Err(TukiError::UnhandledPromiseRejection(describe(ctx, reason)));
            }
        }

        let handled = {
            let mut pending = host.handled_rejections.borrow_mut(ctx.vm());
            pending
                .drain(..)
                .map(|promise| Promise::from_raw(ctx, promise))
                .collect::<Vec<_>>()
        };
        for promise in handled {
            emit_lifecycle(ctx, "rejectionHandled", &[promise.as_value()])?;
        }
        Ok(())
    }

    /// Stop the current execution with `code` and return the error to propagate.
    /// LibJS interrupts are uncatchable and permanent: the VM runs no more JavaScript.
    pub(crate) fn request_exit(ctx: Ctx<'_>, code: i32) -> Error {
        if let Ok(state) = host::event_loop(ctx) {
            state.0.borrow_mut().exit = Some(code);
        }

        ctx.vm().request_interrupt();

        Error::from_raw(ctx, ctx.vm().interrupt_exception())
    }

    pub(crate) fn set_exit_code(ctx: Ctx<'_>, code: Option<i32>) -> values::Result<()> {
        host::event_loop(ctx)?.0.borrow_mut().exit_code = code;

        Ok(())
    }

    pub fn exit_code(&self) -> Option<i32> {
        self.state.0.borrow().exit_code
    }

    /// The exit requested by JavaScript, if any.
    pub(crate) fn exit_requested(&self) -> Option<i32> {
        self.state.exit_requested()
    }

    pub fn has_pending_tasks(&self) -> bool {
        self.state.has_pending_tasks()
    }

    pub(crate) fn active_resources(ctx: Ctx<'_>) -> values::Result<Vec<String>> {
        let state = host::event_loop(ctx)?;
        let inner = state.0.borrow();
        let mut resources = inner
            .pending
            .values()
            .filter(|task| task.referenced)
            .map(|task| {
                let kind = match &task.kind {
                    PendingKind::Timer(TimerKind::Immediate) => "Immediate",
                    PendingKind::Timer(_) => "Timeout",
                    PendingKind::Async => "Async",
                    PendingKind::Source(_) => "EventSource",
                    PendingKind::AsyncWaitTimeout(_) => "AtomicsWaitTimeout",
                };
                kind.to_owned()
            })
            .collect::<Vec<_>>();
        resources.sort_unstable();

        Ok(resources)
    }

    pub(crate) fn schedule_timer<'js>(
        ctx: Ctx<'js>,
        callback: Function<'js>,
        kind: TimerKind,
    ) -> values::Result<TaskId> {
        ctx.ensure_same_vm(callback.ctx())?;

        let state = host::event_loop(ctx)?;
        let host = HostState::get(ctx.vm())?;
        let id = state.next_id()?;
        let timer = {
            let mut inner = state.0.borrow_mut();

            match kind {
                TimerKind::Timeout(delay) | TimerKind::Interval(delay) => {
                    let start = inner.clock();

                    Some(inner.arm_timer(id, start, delay))
                }
                TimerKind::Immediate => {
                    inner.immediates.push_back(id);

                    None
                }
            }
        };

        host.timers.borrow_mut(ctx.vm()).insert(id, callback.raw());
        host.capture_task_context(ctx.vm(), id);
        state.0.borrow_mut().insert(
            id,
            PendingTask {
                kind: PendingKind::Timer(kind),
                timer,
                handle: None,
                referenced: true,
            },
        );

        Ok(id)
    }

    /// The loop time at which a pending timeout or interval was armed.
    pub(crate) fn timer_start(ctx: Ctx<'_>, id: TaskId) -> values::Result<Option<u64>> {
        let state = host::event_loop(ctx)?;
        let inner = state.0.borrow();

        Ok(inner
            .pending
            .get(&id)
            .and_then(|task| task.timer)
            .map(|timer| timer.start))
    }

    /// Move a pending timeout or interval so it is due `delay` milliseconds after `start`,
    /// as assigning Node's `_idleStart` does. Other timers are ignored.
    pub(crate) fn set_timer_start(ctx: Ctx<'_>, id: TaskId, start: u64) -> values::Result<()> {
        let state = host::event_loop(ctx)?;
        let mut inner = state.0.borrow_mut();
        let Some(task) = inner.pending.get(&id) else {
            return Ok(());
        };
        let (PendingKind::Timer(TimerKind::Timeout(delay) | TimerKind::Interval(delay)), Some(old)) =
            (&task.kind, task.timer)
        else {
            return Ok(());
        };
        let delay = *delay;

        inner.timers.remove(&old.key);

        let slot = inner.arm_timer(id, start, delay);

        if let Some(task) = inner.pending.get_mut(&id) {
            task.timer = Some(slot);
        }

        Ok(())
    }

    /// Restart a timeout or interval without changing its public ID.
    /// Existing tasks keep their captured async context. A completed timeout
    /// is a new activation and captures the current context.
    pub(crate) fn refresh_timer<'js>(
        ctx: Ctx<'js>,
        id: TaskId,
        callback: Function<'js>,
        kind: TimerKind,
        referenced: bool,
    ) -> values::Result<()> {
        ctx.ensure_same_vm(callback.ctx())?;
        let delay = match kind {
            TimerKind::Timeout(delay) | TimerKind::Interval(delay) => delay,
            TimerKind::Immediate => return Err(Error::type_error("Cannot refresh an immediate")),
        };
        let state = host::event_loop(ctx)?;
        let host = HostState::get(ctx.vm())?;
        {
            let inner = state.0.borrow();
            if id == 0
                || id > inner.next_id
                || inner.pending.get(&id).is_some_and(|task| {
                    !matches!(
                        task.kind,
                        PendingKind::Timer(TimerKind::Timeout(_) | TimerKind::Interval(_))
                    )
                })
            {
                return Err(Error::type_error("Invalid timeout handle"));
            }
        }
        let (was_pending, timer) = {
            let mut inner = state.0.borrow_mut();
            let was_pending = inner.remove(id).is_some();
            let start = inner.clock();

            (was_pending, inner.arm_timer(id, start, delay))
        };
        host.timers.borrow_mut(ctx.vm()).insert(id, callback.raw());
        if !was_pending {
            host.capture_task_context(ctx.vm(), id);
        }
        state.0.borrow_mut().insert(
            id,
            PendingTask {
                kind: PendingKind::Timer(kind),
                timer: Some(timer),
                handle: None,
                referenced,
            },
        );
        Ok(())
    }

    /// Choose whether a pending timer keeps the event loop alive. Unknown or completed
    /// timers are ignored.
    pub(crate) fn set_timer_referenced(
        ctx: Ctx<'_>,
        id: TaskId,
        referenced: bool,
    ) -> values::Result<()> {
        let state = host::event_loop(ctx)?;
        let mut inner = state.0.borrow_mut();
        let Some(task) = inner.pending.get_mut(&id) else {
            return Ok(());
        };

        if !matches!(task.kind, PendingKind::Timer(_)) || task.referenced == referenced {
            return Ok(());
        }

        task.referenced = referenced;

        if referenced {
            inner.unreferenced -= 1;
        } else {
            inner.unreferenced += 1;
        }

        Ok(())
    }

    pub(crate) fn timer_has_ref(ctx: Ctx<'_>, id: TaskId) -> values::Result<bool> {
        let state = host::event_loop(ctx)?;
        let inner = state.0.borrow();

        Ok(inner
            .pending
            .get(&id)
            .is_some_and(|task| matches!(task.kind, PendingKind::Timer(_)) && task.referenced))
    }

    pub(crate) fn cancel_timer(ctx: Ctx<'_>, id: TaskId, immediate: bool) -> values::Result<()> {
        let state = host::event_loop(ctx)?;
        let host = HostState::get(ctx.vm())?;
        let removed = {
            let mut inner = state.0.borrow_mut();
            let matches = match inner.pending.get(&id) {
                Some(PendingTask {
                    kind: PendingKind::Timer(kind),
                    ..
                }) => matches!(kind, TimerKind::Immediate) == immediate,
                _ => false,
            };

            if matches { inner.remove(id) } else { None }
        };

        if let Some(task) = removed {
            if let Some(handle) = task.handle {
                handle.abort();
            }

            host.timers.borrow_mut(ctx.vm()).remove(&id);
            host.task_contexts.borrow_mut(ctx.vm()).remove(&id);
        }

        Ok(())
    }

    /// Abort pending native work and release every JavaScript value the host retains.
    pub(crate) fn cancel_all(&self, vm: &Vm) {
        cancel_all(&self.state, vm);
    }

    /// Run a timeout, interval or immediate taken from its queue. Cancelled ones are skipped.
    fn run_timer(&self, ctx: Ctx<'_>, id: TaskId) -> Result<()> {
        let host = HostState::get(ctx.vm())?;
        let Some(pending) = self.state.0.borrow_mut().remove(id) else {
            return Ok(());
        };
        let kind = match pending.kind {
            PendingKind::Timer(kind) => kind,
            PendingKind::AsyncWaitTimeout(wait) => {
                // The engine checks the deadline itself, and schedules another timeout if
                // the loop's whole-millisecond clock fired this one early.
                ctx.vm().async_wait_timer_fired(wait);
                ctx.vm().timeout_async_wait(wait);
                return Ok(());
            }
            PendingKind::Async | PendingKind::Source(_) => return Ok(()),
        };
        let context = if matches!(kind, TimerKind::Interval(_)) {
            host.task_contexts.borrow().get(&id).copied()
        } else {
            host.task_contexts.borrow_mut(ctx.vm()).remove(&id)
        };
        let _guard = host.enter_context(context);
        let callback = match kind {
            TimerKind::Interval(delay) => {
                // Rearm before the callback, so it can clear or refresh its own interval.
                let mut inner = self.state.0.borrow_mut();
                let start = inner.clock();
                let timer = inner.arm_timer(id, start, delay);

                inner.insert(
                    id,
                    PendingTask {
                        kind: PendingKind::Timer(kind),
                        timer: Some(timer),
                        handle: None,
                        referenced: pending.referenced,
                    },
                );
                drop(inner);
                host.timers.borrow().get(&id).copied()
            }
            _ => host.timers.borrow_mut(ctx.vm()).remove(&id),
        };
        let Some(callback) = callback else {
            return Ok(());
        };
        let callback = Function::from_raw(ctx, callback);
        let this = ctx.global()?.as_value();

        if let Err(error) = callback.call(this, &[]) {
            handle_exception(ctx, error, "uncaughtException")?;
        }

        Ok(())
    }

    fn settle(&self, ctx: Ctx<'_>, completion: Completion) -> Result<()> {
        let (id, result) = match completion {
            Completion::Settle(id, result) => (id, result),
            Completion::Event(id, event) => return self.dispatch_event(ctx, id, event),
            Completion::SourceEnded(id) => {
                Self::release_source(ctx, &self.state, id)?;

                return Ok(());
            }
        };
        let host = HostState::get(ctx.vm())?;
        let Some(pending) = self.state.0.borrow_mut().remove(id) else {
            // A stale completion from a cancelled task.
            return Ok(());
        };

        if !matches!(pending.kind, PendingKind::Async) {
            return Ok(());
        }

        let context = host.task_contexts.borrow_mut(ctx.vm()).remove(&id);
        let _guard = host.enter_context(context);
        let promise = host.promises.borrow_mut(ctx.vm()).remove(&id);
        let Some(promise) = promise else {
            return Ok(());
        };

        result
            .settle(ctx, Promise::from_raw(ctx, promise))
            .map_err(|error| exception(ctx, error))
    }

    /// Run an event source's callback with one event, in the context it was opened in.
    fn dispatch_event(&self, ctx: Ctx<'_>, id: TaskId, event: Box<dyn SourceEvent>) -> Result<()> {
        let host = HostState::get(ctx.vm())?;
        let open = matches!(
            self.state.0.borrow().pending.get(&id),
            Some(PendingTask {
                kind: PendingKind::Source(_),
                ..
            })
        );

        if !open {
            // An event that was queued before its source was closed.
            return Ok(());
        }

        let Some(callback) = host.sources.borrow().get(&id).copied() else {
            return Ok(());
        };
        let context = host.task_contexts.borrow().get(&id).copied();
        let _guard = host.enter_context(context);
        let callback = Function::from_raw(ctx, callback);
        let result = event
            .into_value(ctx)
            .and_then(|value| callback.call(ctx.undefined(), &[value]));

        if let Err(error) = result {
            handle_exception(ctx, error, "uncaughtException")?;
        }

        Ok(())
    }

    /// Forget an event source and release its callback. Unknown IDs are ignored.
    fn release_source(ctx: Ctx<'_>, state: &LoopState, id: TaskId) -> values::Result<()> {
        let removed = {
            let mut inner = state.0.borrow_mut();
            let is_source = matches!(
                inner.pending.get(&id),
                Some(PendingTask {
                    kind: PendingKind::Source(_),
                    ..
                })
            );

            if is_source { inner.remove(id) } else { None }
        };
        let Some(task) = removed else {
            return Ok(());
        };

        if let PendingKind::Source(open) = &task.kind {
            open.store(false, Ordering::Release);
        }

        if let Some(handle) = task.handle {
            handle.abort();
        }

        let host = HostState::get(ctx.vm())?;

        host.sources.borrow_mut(ctx.vm()).remove(&id);
        host.task_contexts.borrow_mut(ctx.vm()).remove(&id);

        Ok(())
    }

    /// Drive the entrypoint's evaluation and all host work it schedules.
    pub(crate) async fn run_entry(
        &mut self,
        engine: &Engine,
        evaluation: &values::Persistent,
        entry: EntryKind,
    ) -> Result<()> {
        let exit_notified = std::cell::Cell::new(false);
        let mut result = self
            .run_tasks(engine, evaluation, entry, false, &exit_notified, false)
            .await;

        // Fatal JavaScript errors still produce a synchronous exit notification.
        // An explicit process.exit() already emitted it before interrupting the VM.
        if result.is_err()
            && !exit_notified.get()
            && self.exit_requested().is_none()
            && !engine.vm().interrupt_requested()
            && let Err(error) = engine.with(|ctx| emit_lifecycle(ctx, "exit", &[ctx.number(1.0)]))
        {
            result = Err(error);
        }

        // An exit request replaces whichever error unwound the execution.
        match self.exit_requested() {
            Some(code) => Err(TukiError::Exit(code)),
            None => result,
        }
    }

    /// Settle a preload without draining or cancelling work needed by the entrypoint.
    pub(crate) async fn run_preload(
        &mut self,
        engine: &Engine,
        evaluation: &values::Persistent,
    ) -> Result<()> {
        let result = self
            .run_tasks(
                engine,
                evaluation,
                EntryKind::Module,
                true,
                &std::cell::Cell::new(false),
                false,
            )
            .await;
        match self.exit_requested() {
            Some(code) => Err(TukiError::Exit(code)),
            None => result,
        }
    }

    /// Await an embedding operation without CLI exit events or draining unrelated work.
    /// The host observes this promise's rejection instead of emitting uncaughtException.
    pub(crate) async fn run_embedded(
        &mut self,
        engine: &Engine,
        evaluation: &values::Persistent,
    ) -> Result<()> {
        engine.with(|ctx| -> Result<()> {
            let promise: Promise = evaluation.restore(ctx)?;
            promise.mark_handled();
            Ok(())
        })?;
        let result = self
            .run_tasks(
                engine,
                evaluation,
                EntryKind::Module,
                true,
                &std::cell::Cell::new(false),
                true,
            )
            .await;
        if let Some(code) = self.exit_requested() {
            return Err(TukiError::Exit(code));
        }
        result?;
        engine.with(|ctx| {
            let promise: Promise = evaluation.restore(ctx)?;
            if promise.status() == PromiseStatus::Rejected {
                return Err(exception(ctx, Error::throw(promise.result())));
            }
            Ok(())
        })
    }

    async fn run_tasks(
        &mut self,
        engine: &Engine,
        evaluation: &values::Persistent,
        entry: EntryKind,
        preload: bool,
        exit_notified: &std::cell::Cell<bool>,
        embedded: bool,
    ) -> Result<()> {
        const BATCH_SIZE: usize = 256;

        let mut guard = RunGuard {
            state: self.state.clone(),
            vm: engine.vm(),
            armed: true,
        };
        let main_completed = std::cell::Cell::new(false);
        let state = self.state.clone();
        let stop = || (preload && main_completed.get()) || state.exit_requested().is_some();
        // An explicitly awaited host request can depend on unref'ed work.
        let has_work = || {
            if embedded {
                !state.0.borrow().pending.is_empty()
            } else {
                state.has_pending_tasks()
            }
        };
        let checkpoint = |ctx: Ctx<'_>| -> Result<()> {
            let host = HostState::get(ctx.vm())?;
            loop {
                Self::checkpoint(&state, ctx)?;
                if state.exit_requested().is_some() {
                    return Ok(());
                }
                if !main_completed.get() {
                    let promise: Promise = evaluation.restore(ctx)?;
                    match promise.status() {
                        PromiseStatus::Pending => {}
                        PromiseStatus::Fulfilled => main_completed.set(true),
                        PromiseStatus::Rejected => {
                            promise.mark_handled();
                            if !embedded {
                                handle_exception(
                                    ctx,
                                    Error::throw(promise.result()),
                                    "uncaughtException",
                                )?;
                            }
                            main_completed.set(true);
                        }
                    }
                }
                Self::check_rejections(ctx)?;
                // Listeners can schedule ticks, jobs and further rejections.
                if state.exit_requested().is_some()
                    || (host.ticks.borrow().is_empty()
                        && host.jobs.borrow().is_empty()
                        && host.rejections.borrow().is_empty()
                        && host.handled_rejections.borrow().is_empty())
                {
                    return Ok(());
                }
            }
        };

        engine.with(|ctx| {
            if entry == EntryKind::Module {
                Self::drain_jobs(ctx)?;
            }

            checkpoint(ctx)
        })?;

        let inspector = engine.with(crate::inspector::current);
        loop {
            if inspector.is_some() {
                engine.with(|ctx| {
                    if let Some(debugger) = ctx.vm().debugger() {
                        // Use the engine's evaluation guard outside bytecode dispatch too.
                        debugger.poll_host(ctx.vm());
                    }
                });
            }
            if (preload && main_completed.get()) || self.exit_requested().is_some() {
                break;
            }
            if !has_work() {
                if !preload && main_completed.get() {
                    engine.with(|ctx| -> Result<()> {
                        let code = self.exit_code().unwrap_or(0);
                        emit_lifecycle(ctx, "beforeExit", &[ctx.number(f64::from(code))])?;
                        checkpoint(ctx)
                    })?;
                    // beforeExit may schedule referenced work. Emit it again on
                    // the next transition to idle, not for every microtask.
                    if self.exit_requested().is_some() {
                        break;
                    }
                    if self.has_pending_tasks() {
                        continue;
                    }
                    exit_notified.set(true);
                    engine.with(|ctx| {
                        emit_lifecycle(
                            ctx,
                            "exit",
                            &[ctx.number(f64::from(self.exit_code().unwrap_or(0)))],
                        )
                    })?;
                }
                break;
            }

            let (immediates_ready, deadline) = {
                let inner = self.state.0.borrow();

                (!inner.immediates.is_empty(), inner.next_deadline())
            };
            let first = if immediates_ready {
                // The check phase has work, so poll for I/O without blocking. Yielding lets
                // other Tokio tasks on this thread make progress first.
                tokio::task::yield_now().await;
                self.rx.try_recv().ok()
            } else {
                tokio::select! {
                    biased;
                    task = self.rx.recv() => Some(task.ok_or(TukiError::EventLoopClosed)?),
                    _ = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                        None
                    }
                    _ = async {
                        match &inspector {
                            Some(inspector) => inspector.notified().await,
                            None => std::future::pending::<()>().await,
                        }
                    } => None,
                    _ = engine.adapter().wait() => None,
                    _ = self.async_waits.notify.notified() => None,
                }
            };

            // Collector maintenance runs between host tasks, never inside a callback.
            engine.adapter().dispatch()?;

            // One iteration runs libuv's phases in order: due timers, I/O completions,
            // then the immediates that were queued before the check phase began.
            let processed = engine.with(|ctx| -> Result<usize> {
                let now = self.state.0.borrow().clock();

                while !stop() {
                    let id = self.state.0.borrow_mut().pop_due_timer(now);
                    let Some(id) = id else {
                        break;
                    };

                    self.run_timer(ctx, id)?;
                    checkpoint(ctx)?;
                }

                let mut processed = 0;

                if !stop() {
                    self.dispatch_async_waits();
                    checkpoint(ctx)?;
                }

                if let Some(mut completion) = first {
                    loop {
                        if stop() {
                            break;
                        }

                        self.settle(ctx, completion)?;
                        checkpoint(ctx)?;

                        processed += 1;

                        if processed == BATCH_SIZE || !has_work() {
                            break;
                        }

                        match self.rx.try_recv() {
                            Ok(next) => completion = next,
                            Err(_) => break,
                        }
                    }
                }

                // Immediates queued by these callbacks wait for the next iteration.
                let queued = self.state.0.borrow().immediates.len();

                for _ in 0..queued {
                    if stop() {
                        break;
                    }

                    let id = self.state.0.borrow_mut().immediates.pop_front();
                    let Some(id) = id else {
                        break;
                    };

                    self.run_timer(ctx, id)?;
                    checkpoint(ctx)?;
                }

                Ok(processed)
            })?;

            // A full batch may have starved other Tokio tasks on this thread.
            if processed == BATCH_SIZE {
                tokio::task::yield_now().await;
            }
        }

        if main_completed.get() || self.exit_requested().is_some() {
            if preload && self.exit_requested().is_none() {
                guard.armed = false;
            }
            Ok(())
        } else {
            Err(TukiError::UnsettledTopLevelAwait)
        }
    }

    pub(crate) fn set_async_referenced(
        ctx: Ctx<'_>,
        id: TaskId,
        referenced: bool,
    ) -> values::Result<()> {
        let state = host::event_loop(ctx)?;
        let mut inner = state.0.borrow_mut();
        let Some(task) = inner.pending.get_mut(&id) else {
            return Ok(());
        };
        if !matches!(task.kind, PendingKind::Async | PendingKind::Source(_))
            || task.referenced == referenced
        {
            return Ok(());
        }
        task.referenced = referenced;
        if referenced {
            inner.unreferenced -= 1;
        } else {
            inner.unreferenced += 1;
        }
        Ok(())
    }

    pub(crate) fn spawn_op<'js, F, T, E>(ctx: Ctx<'js>, future: F) -> values::Result<Promise<'js>>
    where
        F: Future<Output = std::result::Result<T, E>> + Send + 'static,
        T: Send + 'static + for<'a> IntoJs<'a>,
        E: Display + Send + 'static,
    {
        Self::spawn_tracked_op(ctx, future, true).map(|(promise, _)| promise)
    }

    pub(crate) fn spawn_tracked_op<'js, F, T, E>(
        ctx: Ctx<'js>,
        future: F,
        referenced: bool,
    ) -> values::Result<(Promise<'js>, TaskId)>
    where
        F: Future<Output = std::result::Result<T, E>> + Send + 'static,
        T: Send + 'static + for<'a> IntoJs<'a>,
        E: Display + Send + 'static,
    {
        let runtime = tokio::runtime::Handle::try_current()
            .map_err(|_| Error::message("No active Tokio runtime"))?;
        let state = host::event_loop(ctx)?;
        let host = HostState::get(ctx.vm())?;
        let promise = Promise::new(ctx)?;
        let id = state.next_id()?;
        let guard = CompletionGuard {
            id,
            tx: state.0.borrow().tx.clone(),
            completed: false,
        };
        let handle = runtime.spawn(async move {
            let result = future.await.map_err(|error| error.to_string());

            guard.complete(Box::new(result));
        });

        host.promises.borrow_mut(ctx.vm()).insert(id, promise.raw());
        host.capture_task_context(ctx.vm(), id);
        state.0.borrow_mut().insert(
            id,
            PendingTask {
                kind: PendingKind::Async,
                timer: None,
                handle: Some(handle),
                referenced,
            },
        );

        Ok((promise, id))
    }
}

impl EventLoop {
    /// Open an event source. `start` receives the sender and returns the future that
    /// produces events. `callback` runs on the runtime's thread for each event, in the
    /// async context that was current here. The source stays open until its future
    /// ends or it is closed.
    pub(crate) fn spawn_source_op<'js, T, F, Fut>(
        ctx: Ctx<'js>,
        callback: Function<'js>,
        referenced: bool,
        start: F,
    ) -> values::Result<TaskId>
    where
        T: Send + 'static + for<'a> IntoJs<'a>,
        F: FnOnce(EventSender<T>) -> Fut,
        Fut: Future<Output = ()> + Send + 'static,
    {
        ctx.ensure_same_vm(callback.ctx())?;

        let runtime = tokio::runtime::Handle::try_current()
            .map_err(|_| Error::message("No active Tokio runtime"))?;
        let state = host::event_loop(ctx)?;
        let host = HostState::get(ctx.vm())?;
        let id = state.next_id()?;
        let tx = state.0.borrow().tx.clone();
        let open = Arc::new(AtomicBool::new(true));
        let guard = SourceGuard {
            id,
            tx: tx.clone(),
            open: open.clone(),
        };
        let future = start(EventSender {
            id,
            tx,
            open: open.clone(),
            _event: std::marker::PhantomData,
        });
        let handle = runtime.spawn(async move {
            let _guard = guard;

            future.await;
        });

        host.sources.borrow_mut(ctx.vm()).insert(id, callback.raw());
        host.capture_task_context(ctx.vm(), id);
        state.0.borrow_mut().insert(
            id,
            PendingTask {
                kind: PendingKind::Source(open),
                timer: None,
                handle: Some(handle),
                referenced,
            },
        );

        Ok(id)
    }

    /// Close an event source. Its future is cancelled and events it already sent are
    /// discarded. Unknown and ended sources are ignored.
    pub(crate) fn close_source(ctx: Ctx<'_>, id: TaskId) -> values::Result<()> {
        let state = host::event_loop(ctx)?;

        Self::release_source(ctx, &state, id)
    }
}

unsafe fn wake_async_waits(data: *mut c_void, queue: AsyncWaitQueue) {
    // SAFETY: The data is the reference that install_async_wait_hooks() gave the hooks,
    // which stays alive until destroy().
    let wakeups = unsafe { &*data.cast_const().cast::<AsyncWaitWakeups>() };

    wakeups
        .queues
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .push(queue);
    wakeups.notify.notify_one();
}

unsafe fn destroy_async_wait_wakeups(data: *mut c_void) {
    // SAFETY: The engine calls this once, after the last wake(), with the reference that
    // install_async_wait_hooks() gave the hooks.
    drop(unsafe { Arc::from_raw(data.cast_const().cast::<AsyncWaitWakeups>()) });
}

fn resolve_async_wait(vm: &Vm, id: u64, _realm: Gc<Realm>) {
    // The loop dispatches notified waits between its tasks, so the resolution already runs
    // as a task of its own. The main realm's context stays current on Tuki's VMs.
    vm.resolve_async_wait(id);
}

fn schedule_async_wait_timeout(vm: &Vm, wait: u64, _realm: Gc<Realm>, milliseconds: f64) -> i32 {
    let Ok(state) = host::loop_state(vm) else {
        // The runtime is shutting down, so the wait can never time out.
        return 0;
    };
    let Ok(id) = state.next_id() else {
        return 0;
    };
    let delay =
        Duration::try_from_secs_f64(milliseconds.max(0.0).ceil() / 1000.0).unwrap_or(Duration::MAX);
    let mut inner = state.0.borrow_mut();
    let start = inner.clock();
    let timer = inner.arm_timer(id, start, delay);

    inner.insert(
        id,
        PendingTask {
            kind: PendingKind::AsyncWaitTimeout(wait),
            timer: Some(timer),
            handle: None,
            referenced: false,
        },
    );

    // The engine hands the timer back to cancel_async_wait_timeout(), which reverses this.
    i32::from_ne_bytes(id.to_ne_bytes())
}

fn cancel_async_wait_timeout(vm: &Vm, _realm: Gc<Realm>, timer: i32) {
    let Ok(state) = host::loop_state(vm) else {
        return;
    };
    let id = TaskId::from_ne_bytes(timer.to_ne_bytes());
    let mut inner = state.0.borrow_mut();

    if inner
        .pending
        .get(&id)
        .is_some_and(|task| matches!(task.kind, PendingKind::AsyncWaitTimeout(_)))
    {
        inner.remove(id);
    }
}

impl Default for EventLoop {
    fn default() -> Self {
        Self::new()
    }
}

/// Invoke an optional VM-owned lifecycle dispatcher without touching mutable globals.
pub(crate) fn emit_lifecycle<'js>(ctx: Ctx<'js>, event: &str, args: &[Value<'js>]) -> Result<bool> {
    let host = HostState::get(ctx.vm())?;
    let Some(callback) = host.lifecycle.get() else {
        return Ok(false);
    };
    let callback = Function::from_raw(ctx, callback);
    let mut values = Vec::with_capacity(args.len() + 1);
    values.push(ctx.string(event));
    values.extend(args.iter().cloned());
    callback
        .call(ctx.undefined(), &values)
        .map(|value| value.as_bool().unwrap_or(false))
        .map_err(|error| exception(ctx, error))
}

/// Only use this at JS execution boundaries, not for arbitrary native failures.
pub(crate) fn handle_exception(ctx: Ctx<'_>, error: Error, origin: &str) -> Result<()> {
    if error.is_interrupt(ctx) {
        return Err(TukiError::Terminated);
    }
    let value = error.into_value(ctx);
    if emit_lifecycle(
        ctx,
        "uncaughtException",
        &[value.clone(), ctx.string(origin)],
    )? {
        Ok(())
    } else {
        Err(TukiError::Exception(describe(ctx, value)))
    }
}

/// Describe an uncaught exception for embedders, using its stack when it has one.
pub(crate) fn describe(ctx: Ctx<'_>, value: Value<'_>) -> String {
    // A terminated VM runs no getters, so formatting would only report the interrupt.
    if ctx.vm().interrupt_requested() {
        return "Execution was terminated".into();
    }

    let heading = value
        .to_string()
        .unwrap_or_else(|_| "Uncaught exception".into());

    if let Some(object) = value.as_object()
        && let Ok(Some(stack)) = object.get::<Option<String>>("stack")
    {
        // Default stacks hold only frames. A custom formatter may include the heading.
        if stack.starts_with(&heading) {
            return stack;
        }

        return format!("{heading}\n{}", stack.trim_end());
    }

    heading
}

/// Convert an exception that escaped JavaScript into a runtime error.
pub(crate) fn exception(ctx: Ctx<'_>, error: Error) -> TukiError {
    if error.is_interrupt(ctx) {
        return TukiError::Terminated;
    }

    let value = error.into_value(ctx);

    TukiError::Exception(describe(ctx, value))
}

/// Cancels host work when an execution ends, including when its future is dropped.
/// Dropping happens only at an await point, never while JavaScript runs.
struct RunGuard<'a> {
    state: Rc<LoopState>,
    vm: &'a Vm,
    armed: bool,
}

impl Drop for RunGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            cancel_all(&self.state, self.vm);
        }
    }
}

fn cancel_all(state: &LoopState, vm: &Vm) {
    state.cancel_all();

    if let Ok(host) = HostState::get(vm) {
        host.clear_tasks(vm);
    }
}

struct CompletionGuard {
    id: TaskId,
    tx: mpsc::UnboundedSender<Completion>,
    completed: bool,
}

impl CompletionGuard {
    fn complete(mut self, result: Box<dyn AsyncCompletion>) {
        self.completed = true;

        let _ = self.tx.send(Completion::Settle(self.id, result));
    }
}

impl Drop for CompletionGuard {
    fn drop(&mut self) {
        if !self.completed {
            let result: std::result::Result<(), String> =
                Err("Asynchronous operation terminated".into());

            let _ = self.tx.send(Completion::Settle(self.id, Box::new(result)));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        ffi::c_void,
        ptr::NonNull,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
    };

    use libjs_sys::libjs_rust::api::{
        ImportedModulePayload, ImportedModuleReferrer, ModuleRequest, SourceCode, SourceTextModule,
        Utf16View, finish_loading_imported_module,
    };
    use tuki_macros::{generate_ops_module, op};

    use super::*;
    use crate::{
        module_loader::{evaluation, synthetic},
        runtime::host::Services,
        state::State,
        values::{Persistent, utf16},
    };

    #[op]
    async fn double(value: u32) -> std::result::Result<u32, String> {
        Ok(value * 2)
    }

    #[op]
    async fn fail() -> std::result::Result<(), String> {
        Err("native failure".into())
    }

    struct ConversionFailure;

    impl<'js> IntoJs<'js> for ConversionFailure {
        fn into_js(self, _: Ctx<'js>) -> values::Result<Value<'js>> {
            Err(Error::type_error("conversion failure"))
        }
    }

    #[op]
    async fn bad_conversion() -> std::result::Result<ConversionFailure, String> {
        Ok(ConversionFailure)
    }

    #[op]
    async fn task_panic() -> std::result::Result<(), String> {
        // Simulates an unexpected failure in a third-party native future.
        panic!("native task panic")
    }

    generate_ops_module!(
        ops = [double, fail, bad_conversion, task_panic],
        name = TestOps
    );

    /// Resolve imports to modules registered in the host state by identity.
    fn load_registered(
        vm: &Vm,
        referrer: ImportedModuleReferrer,
        request: &ModuleRequest,
        _: Option<NonNull<c_void>>,
        payload: ImportedModulePayload,
    ) {
        let ctx = Ctx::new(vm).unwrap();
        let specifier = Utf16View::of_fly_string(&request.module_specifier).to_utf8();
        let module = HostState::get(vm)
            .ok()
            .and_then(|host| host.modules.borrow().get(&specifier).copied())
            .ok_or_else(|| Error::message(format!("unknown module {specifier}")).into_throw(ctx));

        finish_loading_imported_module(vm, referrer, request, payload, module);
    }

    // Microtask checkpoints read native state, so it must live as long as the engine.
    fn setup() -> (Engine, EventLoop, Rc<State>) {
        let engine = Engine::new().unwrap();
        let event_loop = EventLoop::new();
        let state = Rc::new(State::default());

        HostState::set_services(
            engine.vm(),
            Services {
                event_loop: Rc::downgrade(event_loop.state()),
                state: Rc::downgrade(&state),
                ..Services::default()
            },
        )
        .unwrap();
        engine.vm().set_host_load_imported_module(load_registered);
        engine.with(|ctx| {
            let module = synthetic::declare_native::<TestOps>(ctx, "test:ops")
                .unwrap()
                .raw(ctx)
                .unwrap();

            HostState::get(ctx.vm())
                .unwrap()
                .modules
                .borrow_mut(ctx.vm())
                .insert("test:ops".into(), module);
        });

        (engine, event_loop, state)
    }

    fn evaluate(engine: &Engine, identity: &str, source: &str) -> Persistent {
        engine.with(|ctx| {
            let code = SourceCode::create(utf16(identity), utf16(source));
            let module = SourceTextModule::parse(ctx.vm(), code, ctx.realm().unwrap(), identity)
                .unwrap_or_else(|_| panic!("{identity} should parse"));
            let promise = evaluation::evaluate(ctx, module.upcast()).unwrap();

            Persistent::save(promise.as_value())
        })
    }

    async fn run(
        engine: &Engine,
        event_loop: &mut EventLoop,
        evaluation: &Persistent,
    ) -> Result<()> {
        event_loop
            .run_entry(engine, evaluation, EntryKind::Module)
            .await
    }

    #[tokio::test]
    async fn macro_generated_async_operations_resolve_reject_and_convert() {
        let (engine, mut event_loop, _state) = setup();
        let evaluation = evaluate(
            &engine,
            "file:///main.mjs",
            r#"
                const { double, fail, badConversion } = await import('test:ops');
                const values = await Promise.all([double(10), double(21), double(0)]);

                if (values.join(',') !== '20,42,0') throw new Error('wrong results');

                for (const [operation, message, constructor] of [
                    [fail, 'native failure', Error],
                    [badConversion, 'conversion failure', TypeError],
                ]) {
                    let rejected = false;

                    try {
                        await operation();
                    } catch (error) {
                        if (!(error instanceof constructor) || !error.message.includes(message))
                            throw error;
                        rejected = true;
                    }
                    if (!rejected) throw new Error('operation did not reject');
                }

                let invalid = false;

                try {
                    double(Symbol());
                } catch (error) {
                    invalid = error instanceof TypeError;
                }
                if (!invalid) throw new Error('invalid argument was accepted');
            "#,
        );

        tokio::time::timeout(
            Duration::from_secs(5),
            run(&engine, &mut event_loop, &evaluation),
        )
        .await
        .unwrap()
        .unwrap();

        assert!(!event_loop.has_pending_tasks());
    }

    #[tokio::test]
    async fn panicking_native_tasks_reject_instead_of_hanging() {
        let (engine, mut event_loop, _state) = setup();
        let evaluation = evaluate(
            &engine,
            "file:///main.mjs",
            r#"
                const { taskPanic } = await import('test:ops');
                let rejected = false;

                try {
                    await taskPanic();
                } catch (error) {
                    if (!error.message.includes('Asynchronous operation terminated')) throw error;
                    rejected = true;
                }
                if (!rejected) throw new Error('panic was not propagated');
            "#,
        );

        tokio::time::timeout(
            Duration::from_secs(5),
            run(&engine, &mut event_loop, &evaluation),
        )
        .await
        .unwrap()
        .unwrap();
    }

    struct Dropped(Arc<AtomicBool>);

    impl Drop for Dropped {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn cancelling_execution_aborts_native_futures_and_ignores_their_completions() {
        let (engine, mut event_loop, _state) = setup();
        let dropped = Arc::new(AtomicBool::new(false));
        let guard = Dropped(dropped.clone());

        engine.with(|ctx| {
            let promise = EventLoop::spawn_op(ctx, async move {
                let _guard = guard;

                std::future::pending::<std::result::Result<(), String>>().await
            })
            .unwrap();

            ctx.global()
                .unwrap()
                .set("pendingOp", promise.as_value())
                .unwrap();
        });

        let evaluation = evaluate(&engine, "file:///main.mjs", "await pendingOp;");
        let result = tokio::time::timeout(
            Duration::from_millis(20),
            run(&engine, &mut event_loop, &evaluation),
        )
        .await;

        assert!(result.is_err());
        assert!(!event_loop.has_pending_tasks());

        tokio::task::yield_now().await;

        assert!(dropped.load(Ordering::SeqCst));

        let evaluation = evaluate(
            &engine,
            "file:///next.mjs",
            r#"
                const { double } = await import('test:ops');

                if ((await double(21)) !== 42) throw new Error('stale completion');
            "#,
        );

        run(&engine, &mut event_loop, &evaluation).await.unwrap();
    }

    #[tokio::test]
    async fn unhandled_native_failure_is_tracked_without_an_await() {
        let (engine, mut event_loop, _state) = setup();
        let evaluation = evaluate(
            &engine,
            "file:///main.mjs",
            r#"
                const { fail } = await import('test:ops');

                fail();
            "#,
        );
        let result = run(&engine, &mut event_loop, &evaluation).await;

        assert!(
            matches!(
                result,
                Err(TukiError::UnhandledPromiseRejection(ref message))
                    if message.contains("native failure")
            ),
            "{result:?}"
        );
    }

    #[tokio::test]
    async fn promise_callback_context_survives_gc_after_resolution_in_another_frame() {
        let (engine, mut event_loop, _state) = setup();
        let called = Arc::new(AtomicBool::new(false));
        engine.with(|ctx| {
            let frame = Object::new(ctx).unwrap();
            frame.set("marker", 42).unwrap();
            HostState::get(ctx.vm())
                .unwrap()
                .async_context
                .set(Some(frame.raw()));
            let called = called.clone();
            let check = Function::new(ctx, "checkContext", 0, move |arguments| {
                let ctx = arguments.ctx();
                let host = HostState::get(ctx.vm())?;
                let frame = Object::from_raw(ctx, host.async_context.get().unwrap());
                assert_eq!(frame.get::<i32>("marker")?, 42);
                called.store(true, Ordering::SeqCst);
                Ok(ctx.undefined())
            })
            .unwrap();
            ctx.global().unwrap().set("checkContext", check).unwrap();
        });
        let evaluation = evaluate(
            &engine,
            "file:///context.mjs",
            r#"
                const pending = new Promise((resolve) => {
                    globalThis.resolvePending = resolve;
                });

                pending.then(checkContext);
            "#,
        );
        engine.with(|ctx| {
            HostState::get(ctx.vm()).unwrap().async_context.set(None);
            let resolve: Function = ctx.global().unwrap().get("resolvePending").unwrap();
            resolve.call(ctx.undefined(), &[]).unwrap();
        });

        // The queued job has no frame. Its JobCallback custom data must trace the store.
        engine.collect_garbage();
        run(&engine, &mut event_loop, &evaluation).await.unwrap();
        assert!(called.load(Ordering::SeqCst));
        engine.with(|ctx| {
            let host = HostState::get(ctx.vm()).unwrap();
            assert!(host.async_context.get().is_none());
            assert!(host.jobs.borrow().is_empty());
            assert!(host.task_contexts.borrow().is_empty());
        });
    }

    #[tokio::test]
    async fn pending_timer_context_is_traced_and_released() {
        let (engine, event_loop, _state) = setup();
        let id = engine.with(|ctx| {
            let host = HostState::get(ctx.vm()).unwrap();
            let frame = Object::new(ctx).unwrap();
            frame.set("marker", 42).unwrap();
            host.async_context.set(Some(frame.raw()));
            let callback = Function::new(ctx, "context", 0, |arguments| {
                let ctx = arguments.ctx();
                let host = HostState::get(ctx.vm())?;
                let frame = Object::from_raw(ctx, host.async_context.get().unwrap());
                assert_eq!(frame.get::<i32>("marker")?, 42);
                Ok(ctx.undefined())
            })
            .unwrap();
            let id = EventLoop::schedule_timer(ctx, callback, TimerKind::Immediate).unwrap();
            host.async_context.set(None);
            id
        });
        engine.collect_garbage();
        engine.with(|ctx| {
            let queued = event_loop
                .state
                .0
                .borrow_mut()
                .immediates
                .pop_front()
                .unwrap();
            assert_eq!(queued, id);
            event_loop.run_timer(ctx, queued).unwrap();
            let host = HostState::get(ctx.vm()).unwrap();
            assert!(host.async_context.get().is_none());
            assert!(!host.task_contexts.borrow().contains_key(&id));

            let frame = Object::new(ctx).unwrap();
            host.async_context.set(Some(frame.raw()));
            let callback = Function::new(ctx, "cancelled", 0, |arguments| {
                Ok(arguments.ctx().undefined())
            })
            .unwrap();
            let cancelled = EventLoop::schedule_timer(
                ctx,
                callback,
                TimerKind::Timeout(Duration::from_secs(60)),
            )
            .unwrap();
            host.async_context.set(None);
            EventLoop::cancel_timer(ctx, cancelled, false).unwrap();
            assert!(!host.task_contexts.borrow().contains_key(&cancelled));
        });
    }

    /// Wait until the timer with `id` is due, then take it from the timer queue.
    async fn take_due_timer(event_loop: &EventLoop, id: TaskId) {
        let deadline = event_loop.state.0.borrow().next_deadline().unwrap();

        tokio::time::sleep_until(deadline).await;

        let mut inner = event_loop.state.0.borrow_mut();
        let now = inner.clock();

        assert_eq!(inner.pop_due_timer(now), Some(id));
    }

    #[tokio::test]
    async fn recurring_timers_stay_armed_once_while_javascript_is_blocked() {
        let (engine, event_loop, _state) = setup();
        let id = engine.with(|ctx| {
            let callback = Function::new(ctx, "callback", 0, |arguments| {
                Ok(arguments.ctx().undefined())
            })
            .unwrap();

            EventLoop::schedule_timer(ctx, callback, TimerKind::Interval(Duration::from_millis(1)))
                .unwrap()
        });

        // An overdue interval is one queue entry, so blocked JS cannot build a backlog.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(event_loop.state.0.borrow().timers.len(), 1);

        take_due_timer(&event_loop, id).await;
        engine.with(|ctx| event_loop.run_timer(ctx, id).unwrap());
        assert_eq!(event_loop.state.0.borrow().timers.len(), 1);

        engine.with(|ctx| EventLoop::cancel_timer(ctx, id, false).unwrap());
        assert!(event_loop.state.0.borrow().timers.is_empty());
        assert!(!event_loop.has_pending_tasks());
    }

    #[tokio::test]
    async fn refresh_replaces_the_queued_deadline() {
        let (engine, event_loop, _state) = setup();
        let id = engine.with(|ctx| {
            schedule_callback(ctx, "stale", TimerKind::Timeout(Duration::from_millis(1)))
        });

        tokio::time::sleep(Duration::from_millis(5)).await;

        engine.with(|ctx| {
            let replacement = Function::new(ctx, "replacement", 0, |arguments| {
                let ctx = arguments.ctx();
                ctx.global()?.set("refreshed", true)?;
                Ok(ctx.undefined())
            })
            .unwrap();
            EventLoop::refresh_timer(
                ctx,
                id,
                replacement,
                TimerKind::Timeout(Duration::from_millis(1)),
                false,
            )
            .unwrap();
            assert_eq!(event_loop.state.0.borrow().timers.len(), 1);
            assert_eq!(event_loop.state.0.borrow().unreferenced, 1);
        });

        take_due_timer(&event_loop, id).await;
        engine.with(|ctx| {
            event_loop.run_timer(ctx, id).unwrap();
            let global = ctx.global().unwrap();
            assert_eq!(global.get::<Option<bool>>("stale").unwrap(), None);
            assert_eq!(global.get::<Option<bool>>("refreshed").unwrap(), Some(true));
        });
        assert!(event_loop.state.0.borrow().timers.is_empty());
        assert!(!event_loop.has_pending_tasks());
    }

    #[tokio::test]
    async fn moving_the_start_moves_the_deadline() {
        let (engine, event_loop, _state) = setup();

        engine.with(|ctx| {
            let first =
                schedule_callback(ctx, "first", TimerKind::Timeout(Duration::from_secs(60)));
            let second =
                schedule_callback(ctx, "second", TimerKind::Timeout(Duration::from_secs(60)));
            let start = EventLoop::timer_start(ctx, first).unwrap().unwrap();

            EventLoop::set_timer_start(ctx, second, start + 5).unwrap();
            assert_eq!(
                EventLoop::timer_start(ctx, second).unwrap(),
                Some(start + 5)
            );

            let inner = event_loop.state.0.borrow();
            let deadlines: Vec<_> = inner.timers.iter().map(|(key, id)| (key.0, *id)).collect();

            assert_eq!(
                deadlines,
                [(start + 60_000, first), (start + 60_005, second)]
            );
        });
    }

    /// Append `name` to the comma separated `order` global.
    fn record(ctx: Ctx<'_>, name: &str) -> values::Result<()> {
        let global = ctx.global()?;
        let order: String = global.get("order")?;

        global.set("order", format!("{order}{name},"))
    }

    #[tokio::test]
    async fn due_timers_run_before_immediates_they_schedule() {
        let (engine, mut event_loop, _state) = setup();
        let evaluation = evaluate(&engine, "file:///main.mjs", "");

        engine.with(|ctx| {
            ctx.global().unwrap().set("order", "").unwrap();

            let first = Function::new(ctx, "first", 0, |arguments| {
                let ctx = arguments.ctx();
                let immediate = Function::new(ctx, "immediate", 0, |arguments| {
                    record(arguments.ctx(), "immediate")?;
                    Ok(arguments.ctx().undefined())
                })?;

                record(ctx, "first")?;
                EventLoop::schedule_timer(ctx, immediate, TimerKind::Immediate)?;
                Ok(ctx.undefined())
            })
            .unwrap();
            let second = Function::new(ctx, "second", 0, |arguments| {
                record(arguments.ctx(), "second")?;
                Ok(arguments.ctx().undefined())
            })
            .unwrap();
            let delay = TimerKind::Timeout(Duration::from_millis(1));
            let first = EventLoop::schedule_timer(ctx, first, delay).unwrap();

            // Arm the second timer in a later millisecond, then give it the first one's start.
            std::thread::sleep(Duration::from_millis(3));

            let second = EventLoop::schedule_timer(ctx, second, delay).unwrap();
            let start = EventLoop::timer_start(ctx, first).unwrap().unwrap();

            EventLoop::set_timer_start(ctx, second, start).unwrap();
        });

        tokio::time::timeout(
            Duration::from_secs(5),
            run(&engine, &mut event_loop, &evaluation),
        )
        .await
        .unwrap()
        .unwrap();

        engine.with(|ctx| {
            let order: String = ctx.global().unwrap().get("order").unwrap();

            assert_eq!(order, "first,second,immediate,");
        });
    }

    fn schedule_callback(ctx: Ctx<'_>, global: &'static str, kind: TimerKind) -> TaskId {
        let callback = Function::new(ctx, "callback", 0, move |arguments| {
            let ctx = arguments.ctx();

            ctx.global()?.set(global, true)?;

            Ok(ctx.undefined())
        })
        .unwrap();

        EventLoop::schedule_timer(ctx, callback, kind).unwrap()
    }

    #[tokio::test]
    async fn unreferenced_timers_do_not_keep_the_event_loop_alive() {
        let (engine, mut event_loop, _state) = setup();

        engine.with(|ctx| {
            let id = schedule_callback(ctx, "late", TimerKind::Timeout(Duration::from_secs(60)));

            EventLoop::set_timer_referenced(ctx, id, false).unwrap();
        });

        let evaluation = evaluate(&engine, "file:///main.mjs", "");

        tokio::time::timeout(
            Duration::from_secs(5),
            run(&engine, &mut event_loop, &evaluation),
        )
        .await
        .unwrap()
        .unwrap();

        // A finished execution cancels the timers that did not keep it running.
        assert!(event_loop.state.0.borrow().pending.is_empty());
        assert_eq!(event_loop.state.0.borrow().unreferenced, 0);

        engine.with(|ctx| {
            let late: Option<bool> = ctx.global().unwrap().get("late").unwrap();

            assert_eq!(late, None);
        });
    }

    #[tokio::test]
    async fn unreferenced_timers_fire_while_other_work_is_pending() {
        let (engine, mut event_loop, _state) = setup();

        engine.with(|ctx| {
            let interval = schedule_callback(
                ctx,
                "interval",
                TimerKind::Interval(Duration::from_millis(1)),
            );

            EventLoop::set_timer_referenced(ctx, interval, false).unwrap();
            schedule_callback(ctx, "done", TimerKind::Timeout(Duration::from_millis(30)));
        });

        let evaluation = evaluate(&engine, "file:///main.mjs", "");

        tokio::time::timeout(
            Duration::from_secs(5),
            run(&engine, &mut event_loop, &evaluation),
        )
        .await
        .unwrap()
        .unwrap();

        // The interval was rearmed after firing and is still unreferenced.
        assert!(!event_loop.has_pending_tasks());

        engine.with(|ctx| {
            let global = ctx.global().unwrap();
            let interval: Option<bool> = global.get("interval").unwrap();
            let done: Option<bool> = global.get("done").unwrap();

            assert_eq!(interval, Some(true));
            assert_eq!(done, Some(true));
        });
    }

    #[tokio::test]
    async fn timers_can_be_referenced_again() {
        let (engine, event_loop, _state) = setup();

        engine.with(|ctx| {
            let id = schedule_callback(ctx, "timer", TimerKind::Timeout(Duration::from_secs(60)));

            EventLoop::set_timer_referenced(ctx, id, false).unwrap();
            EventLoop::set_timer_referenced(ctx, id, false).unwrap();
            assert!(!event_loop.has_pending_tasks());

            EventLoop::set_timer_referenced(ctx, id, true).unwrap();
            assert!(event_loop.has_pending_tasks());

            EventLoop::cancel_timer(ctx, id, false).unwrap();
            assert!(!event_loop.has_pending_tasks());
            assert_eq!(event_loop.state.0.borrow().unreferenced, 0);

            // Unknown timers are ignored.
            EventLoop::set_timer_referenced(ctx, id, false).unwrap();
            assert_eq!(event_loop.state.0.borrow().unreferenced, 0);
        });
    }
}
