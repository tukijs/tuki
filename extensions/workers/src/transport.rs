//! Native worker ownership and message queues. Only owned serialization records, and
//! the shared memory they name, cross OS threads; VM-local handles stay on the owner thread.
use libjs_sys::libjs_rust::api;
use std::{
    any::Any,
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    rc::Rc,
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    thread::JoinHandle,
};
use tokio::sync::Notify;
use tuki_core::{
    Tuki,
    error::TukiError,
    module_loader::resolver,
    op, ops,
    runtime::tuki::InterruptHandle,
    state,
    stdio::{self, StdioRedirect, StdioStream},
    structured_data::{
        AgentMessage, SharedInterface, SharedState, data_clone_exception,
        deserialize_agent_message, register_shared_interface, serialize_agent_message,
    },
    termination,
    values::{
        Array, Ctx, Error, FromJs, Function, Object, Persistent, Promise, Result, Uint8Array,
        Value, engine,
    },
};

use crate::locks::{LockClient, LockGroup};

type Bytes = Vec<u8>;
type Shared = Arc<Mailbox>;
enum Packet {
    /// A broadcast delivers one message to every other port of its channel. A message
    /// that transfers ports holds `[value, ports]`, so the receiver gets every listed port.
    Message(Arc<AgentMessage>, bool),
    /// Output a Node worker wrote to its standard output or error.
    Stdio(StdioStream, Bytes),
    /// A Node worker's heap total, used and external bytes, for `getHeapStatistics()`.
    HeapStatistics(Vec<f64>),
    Online,
    Error(String),
    Exit(i32),
}

#[derive(Default)]
struct Mailbox {
    queue: Mutex<VecDeque<Packet>>,
    closed: AtomicBool,
    notify: Notify,
}
impl Mailbox {
    fn push(&self, packet: Packet) {
        let mut queue = self.queue.lock().unwrap();
        if !self.closed.load(Ordering::Acquire) {
            queue.push_back(packet);
            // A transferred port's old owner may still wait on the inbox, so every
            // waiter is woken and checks the queue itself.
            self.notify.notify_waiters();
        }
    }
    fn close(&self) {
        let _queue = self.queue.lock().unwrap();
        self.closed.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }
    async fn ready(&self) -> bool {
        loop {
            let notified = self.notify.notified();
            if !self.queue.lock().unwrap().is_empty() {
                return true;
            }
            if self.closed.load(Ordering::Acquire) {
                return false;
            }
            notified.await;
        }
    }
}

#[derive(Default)]
struct Control {
    cancelled: AtomicBool,
    wake: Notify,
    interrupt: Mutex<Option<InterruptHandle>>,
}
impl Control {
    fn stop(&self) {
        self.cancelled.store(true, Ordering::Release);
        if let Some(handle) = self.interrupt.lock().unwrap().as_ref() {
            handle.request();
        }
        self.wake.notify_one();
    }
    fn attach(&self, handle: InterruptHandle) {
        let mut slot = self.interrupt.lock().unwrap();
        if self.cancelled.load(Ordering::Acquire) {
            handle.request();
        }
        *slot = Some(handle);
    }
}

struct Port {
    inbox: Shared,
    peer: Option<Shared>,
    broadcast: Option<String>,
    referenced: bool,
    pending: Option<u32>,
    /// Releases the task that keeps the event loop alive for a referenced port that
    /// waits for no message.
    hold: Option<Arc<Notify>>,
    close_peer: bool,
}
impl Port {
    fn new(inbox: Shared, peer: Option<Shared>, close_peer: bool) -> Self {
        Self {
            inbox,
            peer,
            broadcast: None,
            referenced: true,
            pending: None,
            hold: None,
            close_peer,
        }
    }
}
impl Port {
    /// Release the port without closing its channel, after its mailboxes moved to
    /// another runtime.
    fn detach(mut self) {
        self.close_peer = false;
        self.peer = None;
        self.inbox = Arc::new(Mailbox::default());
    }
}
impl Drop for Port {
    fn drop(&mut self) {
        if let Some(hold) = self.hold.take() {
            hold.notify_one();
        }
        self.inbox.close();
        if let Some(name) = &self.broadcast {
            let mut registry = broadcasts().lock().unwrap();
            if let Some(entries) = registry.get_mut(name) {
                entries.retain(|entry| {
                    entry
                        .upgrade()
                        .is_some_and(|mailbox| !mailbox.closed.load(Ordering::Acquire))
                });
                if entries.is_empty() {
                    registry.remove(name);
                }
            }
        }
        if self.close_peer
            && let Some(peer) = &self.peer
        {
            peer.close();
        }
    }
}

/// The channel of a MessagePort that a message transfers. The receiver takes it once.
/// If the message is dropped unreceived, the port closes as a dropped port would.
struct TransferredPort {
    channel: Mutex<Option<(Shared, Option<Shared>, bool)>>,
    // Set once the sender detached the port, so a failed send leaves its channel open.
    committed: AtomicBool,
}
impl Drop for TransferredPort {
    fn drop(&mut self) {
        if !self.committed.load(Ordering::Acquire) {
            return;
        }
        if let Some((inbox, peer, close_peer)) = self.channel.lock().unwrap().take() {
            inbox.close();
            if close_peer && let Some(peer) = peer {
                peer.close();
            }
        }
    }
}

/// The ports that the current send lists for transfer, and those its value contains.
#[derive(Default)]
struct Transfer {
    listed: HashSet<u32>,
    shared: Vec<(u32, Arc<TransferredPort>)>,
}

/// The JavaScript side of the MessagePort objects of a runtime: the map from each port
/// to its id, and the function that creates a port for an id.
struct PortObjects {
    ids: Persistent,
    create: Persistent,
    /// Detaches the JavaScript object of a port that `structuredClone()` transferred.
    detach: Persistent,
}

fn port_id(ctx: Ctx<'_>, ids: &Persistent, object: &Object<'_>) -> Result<Option<u32>> {
    let map = ids.restore::<Object<'_>>(ctx)?.as_value();
    // SAFETY: Both values are rooted by their handles for the duration of the lookup.
    let (map, key) = unsafe { (engine::raw(&map), engine::raw(&object.as_value())) };
    let map = map
        .as_object()
        .downcast::<api::WeakMap>()
        .ok_or_else(|| Error::message("Invalid MessagePort registry"))?;

    Ok(map
        .weak_map_get(key.as_object().upcast())
        .filter(|value| value.is_number())
        .map(|value| value.as_f64() as u32))
}

impl SharedInterface for PortObjects {
    fn share(&self, ctx: Ctx<'_>, object: &Object<'_>) -> Result<Option<SharedState>> {
        let Some(id) = port_id(ctx, &self.ids, object)? else {
            return Ok(None);
        };

        state::with_state(ctx, |state| {
            let mut workers = state.get_mut::<Workers>()?;
            let Workers {
                ports, transfer, ..
            } = &mut *workers;
            let listed = transfer
                .as_ref()
                .is_some_and(|transfer| transfer.listed.contains(&id));

            if !listed {
                return Err(data_clone_exception(
                    ctx,
                    "Object that needs transfer was found in message but not listed in transferList",
                ));
            }

            let port = ports.get(&id).ok_or_else(missing)?;
            let transferred = Arc::new(TransferredPort {
                channel: Mutex::new(Some((
                    port.inbox.clone(),
                    port.peer.clone(),
                    port.close_peer,
                ))),
                committed: AtomicBool::new(false),
            });

            if let Some(transfer) = transfer.as_mut() {
                transfer.shared.push((id, transferred.clone()));
            }

            Ok(Some(transferred as SharedState))
        })
    }

    fn is_transferable(&self, ctx: Ctx<'_>, object: &Object<'_>) -> Result<bool> {
        let Some(id) = port_id(ctx, &self.ids, object)? else {
            return Ok(false);
        };

        state::with_state(ctx, |state| {
            Ok(state.get::<Workers>()?.ports.contains_key(&id))
        })
    }

    // The transfer steps of `structuredClone()`. The copy takes over the channel, so
    // messages that wait in the inbox go to it.
    fn transfer(&self, ctx: Ctx<'_>, object: &Object<'_>) -> Result<SharedState> {
        let detached = match port_id(ctx, &self.ids, object)? {
            Some(id) => take_port(ctx, id)?,
            None => None,
        };
        let Some(port) = detached else {
            return Err(data_clone_exception(
                ctx,
                "MessagePort in transfer list is already detached",
            ));
        };
        let transferred = Arc::new(TransferredPort {
            channel: Mutex::new(Some((
                port.inbox.clone(),
                port.peer.clone(),
                port.close_peer,
            ))),
            committed: AtomicBool::new(true),
        });

        port.detach();
        self.detach
            .restore::<Function<'_>>(ctx)?
            .call(ctx.undefined(), &[object.as_value()])?;

        Ok(transferred as SharedState)
    }

    fn revive<'js>(&self, ctx: Ctx<'js>, shared: &SharedState) -> Result<Value<'js>> {
        let transferred = Arc::clone(shared)
            .downcast::<TransferredPort>()
            .map_err(|_| Error::message("Unknown shared MessagePort"))?;
        let (inbox, peer, close_peer) = transferred
            .channel
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| Error::message("The MessagePort was already received"))?;
        let id = state::with_state(ctx, |state| {
            state
                .get_mut::<Workers>()?
                .add(Port::new(inbox, peer, close_peer))
        })?;
        let create = self.create.restore::<Function<'js>>(ctx)?;

        create.call(ctx.undefined(), &[ctx.number(f64::from(id))])
    }
}

/// Register the MessagePort map and factory of this runtime, so ports can be transferred.
#[op]
pub fn worker_register_ports(
    ctx: Ctx<'_>,
    ids: Object<'_>,
    create: Function<'_>,
    detach: Function<'_>,
) -> Result<()> {
    let objects = PortObjects {
        ids: Persistent::save(ids.as_value()),
        create: Persistent::save(create.as_value()),
        detach: Persistent::save(detach.as_value()),
    };

    register_shared_interface(ctx, "MessagePort", Rc::new(objects))
}

/// Remove a port from this runtime, and release the tasks that wait for it.
fn take_port(ctx: Ctx<'_>, id: u32) -> Result<Option<Port>> {
    let detached = state::with_state(ctx, |state| {
        let mut workers = state.get_mut::<Workers>()?;
        Ok(workers.ports.remove(&id))
    })?;
    let Some(mut port) = detached else {
        return Ok(None);
    };

    if let Some(task) = port.pending.take() {
        ops::set_referenced(ctx, task, false)?;
    }
    if let Some(hold) = port.hold.take() {
        hold.notify_one();
    }

    Ok(Some(port))
}

/// Serialize `value` for another runtime, moving the ports of `transfer` with it. Ports
/// in the value move to the receiver, and other listed ports close. `source` is the port
/// that sends the message, which cannot transfer itself.
fn serialize_transfer(
    ctx: Ctx<'_>,
    value: &Value<'_>,
    transfer: &[u32],
    source: Option<u32>,
) -> Result<AgentMessage> {
    if transfer.is_empty() {
        return serialize_agent_message(value);
    }

    state::with_state(ctx, |state| {
        let mut workers = state.get_mut::<Workers>()?;
        let mut listed = HashSet::new();

        for id in transfer {
            if Some(*id) == source {
                return Err(data_clone_exception(
                    ctx,
                    "Transfer list contains source port",
                ));
            }
            if !workers.ports.contains_key(id) || !listed.insert(*id) {
                return Err(data_clone_exception(
                    ctx,
                    "MessagePort in transfer list is already detached",
                ));
            }
        }

        workers.transfer = Some(Transfer {
            listed,
            shared: Vec::new(),
        });

        Ok(())
    })?;

    let result = serialize_agent_message(value);
    let finished = state::with_state(ctx, |state| Ok(state.get_mut::<Workers>()?.transfer.take()))?;
    let message = result?;
    let shared = finished.map(|transfer| transfer.shared).unwrap_or_default();

    for id in transfer {
        let Some(port) = take_port(ctx, *id)? else {
            continue;
        };

        match shared.iter().find(|(shared_id, _)| shared_id == id) {
            Some((_, transferred)) => {
                transferred.committed.store(true, Ordering::Release);
                port.detach();
            }
            None => drop(port),
        }
    }

    Ok(message)
}

struct Child {
    control: Arc<Control>,
    heap: Arc<HeapRequests>,
    join: JoinHandle<()>,
}

/// Requests from the parent for a worker's heap statistics. LibGC's census must run on the
/// worker's own thread, so the worker answers from an unreferenced task in its event loop.
#[derive(Default)]
struct HeapRequests {
    pending: AtomicU32,
    wake: Notify,
}

impl HeapRequests {
    fn request(&self) {
        self.pending.fetch_add(1, Ordering::AcqRel);
        self.wake.notify_one();
    }

    async fn next(&self) -> u32 {
        loop {
            let count = self.pending.swap(0, Ordering::AcqRel);

            if count > 0 {
                return count;
            }

            self.wake.notified().await;
        }
    }
}

/// Wait for the next heap requests, answer them and wait again. The task does not keep
/// the worker alive.
fn answer_heap_requests(ctx: Ctx<'_>, requests: Arc<HeapRequests>, parent: Shared) -> Result<()> {
    let waiting = requests.clone();
    let (promise, _) = ops::spawn_tracked(
        ctx,
        async move { Ok::<u32, String>(waiting.next().await) },
        false,
    )?;

    let answer = Function::new(ctx, "answerHeapRequests", 1, move |args| {
        let ctx = args.ctx();
        let count = u32::from_js(ctx, args.next())?;
        let heap = ctx.heap_statistics();
        let values = vec![heap.total as f64, heap.used as f64, heap.external as f64];

        for _ in 0..count {
            parent.push(Packet::HeapStatistics(values.clone()));
        }

        answer_heap_requests(ctx, requests.clone(), parent.clone())?;

        Ok(ctx.undefined())
    })?;
    // The wait is only cancelled when the runtime shuts down.
    let ignore = Function::new(ctx, "ignoreHeapRequests", 1, |args| {
        Ok(args.ctx().undefined())
    })?;

    promise.observe(answer, ignore)
}

/// Factory supplied by an embedding application, rather than depending on tuki-runtime.
pub type WorkerInitialState = Option<Box<dyn Any + Send>>;

#[derive(Clone, Copy)]
pub struct WorkerFactory(
    pub fn(WorkerInitialState, WorkerContext) -> std::result::Result<Tuki, TukiError>,
);

pub struct WorkerLaunch {
    pub entry: String,
    pub eval: bool,
    pub name: String,
    pub web: bool,
    pub classic: bool,
    /// Node's `resourceLimits`, reported to the worker but not enforced.
    pub resource_limits: Option<Vec<f64>>,
    pub permissions: Option<String>,
}

pub struct WorkerContext {
    id: u32,
    name: String,
    data: Arc<AgentMessage>,
    web: bool,
    resource_limits: Option<Vec<f64>>,
    inbox: Shared,
    peer: Shared,
    locks: LockGroup,
    heap: Arc<HeapRequests>,
    sloppy_imports: bool,
    tsconfig_path: Option<PathBuf>,
    vfs: Option<Arc<tuki_core::vfs::Vfs>>,
    permissions: tuki_core::permissions::PermissionsContainer,
}

impl WorkerContext {
    /// The policy derived from the spawning runtime.
    pub fn permissions(&self) -> tuki_core::permissions::PermissionsContainer {
        self.permissions.clone()
    }

    /// The parent runtime's embedded filesystem. Workers of a standalone executable
    /// load their modules from it.
    pub fn vfs(&self) -> Option<Arc<tuki_core::vfs::Vfs>> {
        self.vfs.clone()
    }

    /// Whether the parent runtime enabled sloppy imports. Workers inherit it.
    pub fn sloppy_imports(&self) -> bool {
        self.sloppy_imports
    }

    /// The parent runtime's explicit JSX project file. Workers inherit it.
    pub fn tsconfig_path(&self) -> Option<PathBuf> {
        self.tsconfig_path.clone()
    }
}

#[derive(Default)]
struct Workers {
    id: u32,
    name: String,
    data: Option<Arc<AgentMessage>>,
    web: bool,
    resource_limits: Option<Vec<f64>>,
    parent: Option<u32>,
    next: u32,
    ports: HashMap<u32, Port>,
    children: HashMap<u32, Child>,
    transfer: Option<Transfer>,
}
impl Workers {
    fn add(&mut self, port: Port) -> Result<u32> {
        self.next = self
            .next
            .checked_add(1)
            .ok_or_else(|| Error::message("Too many message ports"))?;
        self.ports.insert(self.next, port);
        Ok(self.next)
    }
}
impl Drop for Workers {
    fn drop(&mut self) {
        for child in self.children.values() {
            child.control.stop();
        }
        self.ports.clear();
        for (_, child) in self.children.drain() {
            let _ = child.join.join();
        }
    }
}
static NEXT_THREAD: AtomicU32 = AtomicU32::new(1);
type Broadcasts = HashMap<String, Vec<Weak<Mailbox>>>;
fn broadcasts() -> &'static Mutex<Broadcasts> {
    static REGISTRY: OnceLock<Mutex<Broadcasts>> = OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}
fn missing() -> Error {
    Error::message("Message port is closed")
}

pub(crate) fn install(ctx: Ctx<'_>) -> Result<()> {
    state::with_state(ctx, |state| {
        let mut workers = Workers::default();
        let mut locks = LockGroup::default();
        if let Some(context) = state.remove::<WorkerContext>()? {
            workers.id = context.id;
            locks = context.locks;
            workers.name = context.name;
            workers.data = Some(context.data);
            workers.web = context.web;
            workers.resource_limits = context.resource_limits;

            // Like Node, a worker thread's stdout and stderr go to the parent thread,
            // which exposes them as `worker.stdout` and `worker.stderr`.
            if !context.web {
                answer_heap_requests(ctx, context.heap.clone(), context.peer.clone())?;

                let parent = context.peer.clone();

                stdio::redirect(
                    ctx,
                    StdioRedirect::new(move |stream, bytes| {
                        parent.push(Packet::Stdio(stream, bytes.to_vec()));
                    }),
                )?;
            }

            let mut parent = Port::new(context.inbox, Some(context.peer), false);
            parent.referenced = false;
            workers.parent = Some(workers.add(parent)?);
        }
        state.insert(LockClient::new(locks, workers.id))?;
        state.insert(workers)?;
        Ok(())
    })
}
#[op]
pub fn worker_info<'js>(ctx: Ctx<'js>) -> Result<Object<'js>> {
    let (id, name, parent, data, resource_limits) = state::with_state(ctx, |state| {
        let workers = state.get::<Workers>()?;
        Ok((
            workers.id,
            workers.name.clone(),
            workers.parent,
            workers.data.clone(),
            workers.resource_limits.clone(),
        ))
    })?;
    let out = Object::new(ctx)?;
    out.set("id", id)?;
    out.set("name", name)?;
    out.set("parent", parent)?;
    out.set("resourceLimits", resource_limits)?;
    let data = match data {
        Some(message) => deserialize_agent_message(ctx, &message)?,
        None => ctx.null(),
    };
    out.set("data", data)?;
    Ok(out)
}
#[op]
pub fn worker_channel(ctx: Ctx<'_>) -> Result<Vec<u32>> {
    let a = Arc::new(Mailbox::default());
    let b = Arc::new(Mailbox::default());
    state::with_state(ctx, |state| {
        let mut workers = state.get_mut::<Workers>()?;
        let first = workers.add(Port::new(a.clone(), Some(b.clone()), true))?;
        let second = workers.add(Port::new(b, Some(a), true))?;
        Ok(vec![first, second])
    })
}
#[op]
pub fn worker_broadcast(ctx: Ctx<'_>, name: String) -> Result<u32> {
    let inbox = Arc::new(Mailbox::default());
    let mut port = Port::new(inbox.clone(), None, false);
    port.broadcast = Some(name.clone());
    let id = state::with_state(ctx, |state| state.get_mut::<Workers>()?.add(port))?;
    let mut registry = broadcasts().lock().unwrap();
    let entries = registry.entry(name).or_default();
    entries.retain(|entry| entry.strong_count() != 0);
    entries.push(Arc::downgrade(&inbox));
    Ok(id)
}
#[op]
pub fn worker_send(
    ctx: Ctx<'_>,
    id: u32,
    value: Value<'_>,
    transfer: Vec<u32>,
    ports: Value<'_>,
) -> Result<()> {
    let (inbox, peer, name) = state::with_state(ctx, |state| {
        let workers = state.get::<Workers>()?;
        let port = workers.ports.get(&id).ok_or_else(missing)?;
        Ok((
            port.inbox.clone(),
            port.peer.clone(),
            port.broadcast.clone(),
        ))
    })?;
    // The ports of a message event are all the ports its sender transferred, including
    // those that the value does not reference.
    let carries_ports = !transfer.is_empty();
    let value = if carries_ports {
        Array::from_iter(ctx, [value, ports])?.as_value()
    } else {
        value
    };
    let message = Arc::new(serialize_transfer(ctx, &value, &transfer, Some(id))?);
    if let Some(peer) = peer {
        peer.push(Packet::Message(message, carries_ports));
    } else if let Some(name) = name {
        let mut registry = broadcasts().lock().unwrap();
        if let Some(entries) = registry.get_mut(&name) {
            entries.retain(|entry| {
                let Some(target) = entry.upgrade() else {
                    return false;
                };
                if !Arc::ptr_eq(&target, &inbox) {
                    target.push(Packet::Message(message.clone(), false));
                }
                !target.closed.load(Ordering::Acquire)
            });
        }
    }
    Ok(())
}
#[op]
pub fn worker_wait<'js>(ctx: Ctx<'js>, id: u32) -> Result<Promise<'js>> {
    let (inbox, referenced) = state::with_state(ctx, |state| {
        let workers = state.get::<Workers>()?;
        let port = workers.ports.get(&id).ok_or_else(missing)?;
        Ok((port.inbox.clone(), port.referenced))
    })?;
    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move { Ok::<bool, String>(inbox.ready().await) },
        referenced,
    )?;
    state::with_state(ctx, |state| {
        if let Some(port) = state.get_mut::<Workers>()?.ports.get_mut(&id) {
            port.pending = Some(task);
        }
        Ok(())
    })?;
    Ok(promise)
}
#[op]
pub fn worker_take<'js>(ctx: Ctx<'js>, id: u32) -> Result<Option<Object<'js>>> {
    let packet = state::with_state(ctx, |state| {
        let workers = state.get::<Workers>()?;
        let port = workers.ports.get(&id).ok_or_else(missing)?;
        let packet = port.inbox.queue.lock().unwrap().pop_front();
        Ok(packet)
    })?;
    let Some(packet) = packet else {
        return Ok(None);
    };
    let out = Object::new(ctx)?;
    match packet {
        Packet::Message(message, carries_ports) => {
            let value = deserialize_agent_message(ctx, &message)?;

            out.set("kind", "message")?;
            if carries_ports {
                let entries = value
                    .as_object()
                    .ok_or_else(|| Error::message("Invalid transferred message"))?;
                out.set("value", entries.get::<Value<'_>>("0")?)?;
                out.set("ports", entries.get::<Value<'_>>("1")?)?;
            } else {
                out.set("value", value)?;
            }
        }
        Packet::Stdio(stream, bytes) => {
            let kind = match stream {
                StdioStream::Stdout => "stdout",
                StdioStream::Stderr => "stderr",
            };

            out.set("kind", kind)?;
            out.set("value", Uint8Array::new(ctx, &bytes)?)?;
        }
        Packet::HeapStatistics(values) => {
            out.set("kind", "heapStatistics")?;
            out.set("value", values)?;
        }
        Packet::Online => out.set("kind", "online")?,
        Packet::Error(message) => {
            out.set("kind", "error")?;
            out.set("value", message)?;
        }
        Packet::Exit(code) => {
            out.set("kind", "exit")?;
            out.set("value", code)?;
        }
    }
    Ok(Some(out))
}
#[op]
pub fn worker_ref(ctx: Ctx<'_>, id: u32, referenced: bool) -> Result<()> {
    let (pending, released, needs_hold) = state::with_state(ctx, |state| {
        let mut workers = state.get_mut::<Workers>()?;
        let Some(port) = workers.ports.get_mut(&id) else {
            return Ok((None, None, false));
        };
        port.referenced = referenced;
        let released = if referenced { None } else { port.hold.take() };
        let needs_hold = referenced && port.pending.is_none() && port.hold.is_none();
        Ok((port.pending, released, needs_hold))
    })?;
    if let Some(hold) = released {
        hold.notify_one();
    }
    if let Some(task) = pending {
        ops::set_referenced(ctx, task, referenced)?;
    }
    if needs_hold {
        hold_port(ctx, id)?;
    }
    Ok(())
}
/// Keep the event loop alive for a referenced port that is not waiting for a message,
/// as Node's MessagePort handle does, until the port is unreferenced or closed.
fn hold_port(ctx: Ctx<'_>, id: u32) -> Result<()> {
    let hold = Arc::new(Notify::new());
    let released = hold.clone();
    ops::spawn_tracked(
        ctx,
        async move {
            released.notified().await;
            Ok::<(), String>(())
        },
        true,
    )?;
    state::with_state(ctx, |state| {
        match state.get_mut::<Workers>()?.ports.get_mut(&id) {
            Some(port) => port.hold = Some(hold),
            None => hold.notify_one(),
        }
        Ok(())
    })
}
#[op]
pub fn worker_close(ctx: Ctx<'_>, id: u32) -> Result<()> {
    let (port, child) = state::with_state(ctx, |state| {
        let mut workers = state.get_mut::<Workers>()?;
        Ok((workers.ports.remove(&id), workers.children.remove(&id)))
    })?;
    drop(port);
    if let Some(child) = child {
        child.control.stop();
        let _ = child.join.join();
    }
    Ok(())
}
/// Ask a Node worker for its heap statistics, which arrive as a `heapStatistics` packet.
/// Returns false when the worker is gone.
#[op]
pub fn worker_heap_statistics(ctx: Ctx<'_>, id: u32) -> Result<bool> {
    state::with_state(ctx, |state| {
        let workers = state.get::<Workers>()?;
        let Some(child) = workers.children.get(&id) else {
            return Ok(false);
        };

        child.heap.request();

        Ok(true)
    })
}
#[op]
pub fn worker_terminate(ctx: Ctx<'_>, id: u32) -> Result<()> {
    state::with_state(ctx, |state| {
        if let Some(child) = state.get::<Workers>()?.children.get(&id) {
            child.control.stop();
        }
        Ok(())
    })
}
#[op]
pub fn worker_scope_port(ctx: Ctx<'_>) -> Result<Option<u32>> {
    scope_port(ctx)
}

fn scope_port(ctx: Ctx<'_>) -> Result<Option<u32>> {
    state::with_state(ctx, |state| {
        let workers = state.get::<Workers>()?;
        Ok(if workers.web { workers.parent } else { None })
    })
}

#[op]
pub fn worker_scope_close(ctx: Ctx<'_>) -> Result<()> {
    if scope_port(ctx)?.is_none() {
        return Err(Error::message("Not a Web Worker global scope"));
    }
    Err(termination::request_exit(ctx, 0))
}

#[op]
pub fn worker_spawn_web(
    ctx: Ctx<'_>,
    entry: String,
    name: String,
    classic: bool,
    permissions: Option<String>,
) -> Result<Vec<u32>> {
    spawn_worker(
        ctx,
        WorkerLaunch {
            entry,
            eval: false,
            name,
            web: true,
            classic,
            resource_limits: None,
            permissions,
        },
        ctx.undefined(),
        &[],
        None,
    )
}

fn worker_permissions(
    ctx: Ctx<'_>,
    json: Option<&str>,
) -> Result<tuki_core::permissions::PermissionsContainer> {
    use serde_json::Value as Json;
    use tuki_core::permissions::{
        PermissionDescriptor, PermissionKind, PermissionsBuilder, PermissionsContainer,
    };
    let parent = tuki_core::permissions::current(ctx)?;
    let Some(json) = json else {
        return Ok(parent.inherit());
    };
    let config: Json =
        serde_json::from_str(json).map_err(|error| Error::type_error(error.to_string()))?;
    let mut builder = PermissionsContainer::builder();

    fn scope(
        mut builder: PermissionsBuilder,
        kind: PermissionKind,
        value: &Json,
        deny: bool,
    ) -> Result<PermissionsBuilder> {
        let add = |builder: PermissionsBuilder, descriptor| {
            if deny {
                builder.deny(descriptor)
            } else {
                builder.allow(descriptor)
            }
        };
        match value {
            Json::Bool(true) => builder = add(builder, PermissionDescriptor::category(kind)),
            Json::Bool(false) => {}
            Json::Array(values) => {
                for value in values {
                    let value = value.as_str().ok_or_else(|| {
                        Error::type_error("Expected a permission resource string")
                    })?;
                    let descriptor = PermissionDescriptor::new(kind, value)
                        .map_err(|error| Error::type_error(error.to_string()))?;
                    builder = add(builder, descriptor);
                }
            }
            _ => return Err(Error::type_error("Expected a permission boolean or array")),
        }
        Ok(builder)
    }

    match config {
        Json::String(name) if name == "inherit" => return Ok(parent.inherit()),
        Json::String(name) if name == "none" => {}
        Json::Object(rules) => {
            for (name, value) in rules {
                let kind = PermissionKind::from_name(&name).ok_or_else(|| {
                    Error::type_error(format!("Unknown worker permission: {name}"))
                })?;
                match value {
                    Json::Bool(false) => {
                        builder = builder.deny(PermissionDescriptor::category(kind))
                    }
                    Json::Object(rule) => {
                        for (key, scope_value) in rule {
                            let deny = match key.as_str() {
                                "allow" => false,
                                "deny" => true,
                                _ => {
                                    return Err(Error::type_error(format!(
                                        "Unknown worker permission option: {key}"
                                    )));
                                }
                            };
                            builder = scope(builder, kind, &scope_value, deny)?;
                        }
                    }
                    value => builder = scope(builder, kind, &value, false)?,
                }
            }
        }
        _ => {
            return Err(Error::type_error(
                "Expected 'inherit', 'none' or worker permissions",
            ));
        }
    }
    builder
        .build_child(&parent)
        .map_err(|error| Error::message(error.to_string()).with_code("ERR_ACCESS_DENIED"))
}

/// Start a worker. `transfer` lists the MessagePort ids that `data` moves to it.
pub fn spawn_worker<'js>(
    ctx: Ctx<'js>,
    launch: WorkerLaunch,
    data: Value<'js>,
    transfer: &[u32],
    initial: WorkerInitialState,
) -> Result<Vec<u32>> {
    tuki_core::permissions::check_category(
        ctx,
        tuki_core::permissions::PermissionKind::Worker,
        "Worker",
    )?;
    let WorkerLaunch {
        entry,
        eval,
        name,
        web,
        classic,
        resource_limits,
        permissions,
    } = launch;
    let permissions = worker_permissions(ctx, permissions.as_deref())?;
    let data = Arc::new(serialize_transfer(ctx, &data, transfer, None)?);
    let factory = state::with_state(ctx, |state| {
        state
            .get::<WorkerFactory>()
            .map(|factory| *factory)
            .map_err(|_| Error::message("Worker runtime factory is not configured"))
    })?;
    let locks = state::with_state(ctx, |state| Ok(state.get::<LockClient>()?.group()))?;
    let sloppy_imports = resolver::sloppy_imports(ctx)?;
    let tsconfig_path = resolver::tsconfig_path(ctx)?;
    let vfs = tuki_core::vfs::current(ctx)?;
    let thread_id = NEXT_THREAD
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
        .map_err(|_| Error::message("Worker thread ID exhausted"))?;
    let parent = Arc::new(Mailbox::default());
    let child = Arc::new(Mailbox::default());
    let context = WorkerContext {
        id: thread_id,
        name: name.clone(),
        data,
        web,
        resource_limits,
        inbox: child.clone(),
        peer: parent.clone(),
        locks,
        heap: Arc::default(),
        sloppy_imports,
        tsconfig_path,
        vfs,
        permissions,
    };
    let control = Arc::new(Control::default());
    let stop = control.clone();
    let heap = context.heap.clone();
    let events = parent.clone();
    let join =
        std::thread::Builder::new()
            .name(if name.is_empty() {
                format!("tuki-worker-{thread_id}")
            } else {
                name
            })
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let result =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(
                        || -> std::result::Result<i32, TukiError> {
                            let executor = tokio::runtime::Builder::new_current_thread()
                                .enable_all()
                                .build()?;
                            executor.block_on(async {
                    if stop.cancelled.load(Ordering::Acquire) { return Ok(1); }
                    let mut runtime = (factory.0)(initial, context)?;
                    stop.attach(runtime.interrupt_handle());
                    if stop.cancelled.load(Ordering::Acquire) { return Ok(1); }
                    events.push(Packet::Online);
                    let result = tokio::select! {
                        biased;
                        _ = stop.wake.notified() => return Ok(1),
                        result = async {
                            if eval { runtime.execute_main(&entry, None).await }
                            else if classic { runtime.execute_classic_script(&entry).await }
                            else { runtime.execute_main_module(&entry).await }
                        } => result,
                    };
                    if stop.cancelled.load(Ordering::Acquire) { return Ok(1); }
                    match result {
                        Ok(()) => Ok(runtime.exit_code().unwrap_or(0)),
                        Err(TukiError::Exit(code)) => Ok(code),
                        Err(error) => Err(error),
                    }
                })
                        },
                    ));
                let code = match result {
                    Ok(Ok(code)) => code,
                    Ok(Err(error)) => {
                        events.push(Packet::Error(error.to_string()));
                        1
                    }
                    Err(_) => {
                        events.push(Packet::Error("Worker thread panicked".into()));
                        1
                    }
                };
                events.push(Packet::Exit(code));
                events.close();
            })
            .map_err(|error| Error::message(error.to_string()))?;
    state::with_state(ctx, |state| {
        let mut workers = state.get_mut::<Workers>()?;
        let id = workers.add(Port::new(parent, Some(child), false))?;
        workers.children.insert(
            id,
            Child {
                control,
                heap,
                join,
            },
        );
        Ok(vec![id, thread_id])
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_the_last_broadcast_port_releases_its_name() {
        let name = "tuki-workers-broadcast-cleanup-test".to_owned();
        let first = Arc::new(Mailbox::default());
        let second = Arc::new(Mailbox::default());
        let mut first_port = Port::new(first.clone(), None, false);
        first_port.broadcast = Some(name.clone());
        let mut second_port = Port::new(second.clone(), None, false);
        second_port.broadcast = Some(name.clone());
        broadcasts().lock().unwrap().insert(
            name.clone(),
            vec![Arc::downgrade(&first), Arc::downgrade(&second)],
        );

        drop(first_port);

        assert_eq!(broadcasts().lock().unwrap()[&name].len(), 1);
        assert!(first.closed.load(Ordering::Acquire));

        drop(second_port);

        assert!(!broadcasts().lock().unwrap().contains_key(&name));
        assert!(second.closed.load(Ordering::Acquire));
    }
}
