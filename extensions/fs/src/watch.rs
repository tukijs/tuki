//! File system change notifications for `fs.watch()`.
//!
//! libuv shares one inotify descriptor or FSEvents stream across a loop's watchers, and
//! Linux limits inotify instances per user (128 by default). Each runtime here also owns
//! a single `notify` watcher and dispatches its events to the `fs.watch()` subscriptions
//! whose paths they fall under.

use std::{
    collections::HashMap,
    fs, io,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher, event::ModifyKind};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tuki_core::{
    op, ops,
    scheduling::TaskId,
    state,
    values::{Ctx, Error, Promise, Result},
};

use crate::path_ops::FsError;

/// What a subscription receives, in the form Node's `FSWatcher` emits.
enum Notification {
    Rename(String),
    Change(String),
    Error(String),
}

struct Subscription {
    /// The canonical watched path, which is how the platform reports event paths.
    root: PathBuf,
    recursive: bool,
    directory: bool,
    sender: UnboundedSender<Notification>,
}

impl Subscription {
    /// The name Node reports for a change at `path`, or `None` when the subscription
    /// does not cover it.
    fn filename(&self, path: &Path) -> Option<String> {
        let basename = || {
            self.root
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
        };

        if path == self.root {
            return basename();
        }

        if !self.directory {
            return None;
        }

        let relative = path.strip_prefix(&self.root).ok()?;

        let nested = relative
            .components()
            .filter(|component| matches!(component, Component::Normal(_)))
            .count()
            > 1;

        if nested && !self.recursive {
            return None;
        }

        Some(relative.to_string_lossy().into_owned())
    }
}

type Subscriptions = Arc<Mutex<HashMap<u32, Subscription>>>;

struct Handle {
    receiver: Arc<tokio::sync::Mutex<UnboundedReceiver<Notification>>>,
    referenced: bool,
    pending: Option<TaskId>,
}

#[derive(Default)]
pub struct Watchers {
    watcher: Option<RecommendedWatcher>,
    subscriptions: Subscriptions,
    handles: HashMap<u32, Handle>,
    next_id: u32,
}

fn lock(subscriptions: &Subscriptions) -> std::sync::MutexGuard<'_, HashMap<u32, Subscription>> {
    subscriptions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// libuv reports creation, deletion and renaming as `rename`, and everything else that
/// alters an entry as `change`. Reads are not reported.
fn classify(kind: &EventKind) -> Option<fn(String) -> Notification> {
    match kind {
        EventKind::Create(_) | EventKind::Remove(_) => Some(Notification::Rename),
        EventKind::Modify(ModifyKind::Name(_)) => Some(Notification::Rename),
        EventKind::Modify(_) | EventKind::Any => Some(Notification::Change),
        EventKind::Access(_) | EventKind::Other => None,
    }
}

fn dispatch(subscriptions: &Subscriptions, event: notify::Result<Event>) {
    let subscriptions = lock(subscriptions);

    let event = match event {
        Ok(event) => event,
        Err(error) => {
            let message = error.to_string();

            for subscription in subscriptions.values() {
                let covered = error.paths.is_empty()
                    || error
                        .paths
                        .iter()
                        .any(|path| subscription.filename(path).is_some());

                if covered {
                    let _ = subscription
                        .sender
                        .send(Notification::Error(message.clone()));
                }
            }

            return;
        }
    };

    let Some(change) = classify(&event.kind) else {
        return;
    };

    for path in &event.paths {
        for subscription in subscriptions.values() {
            if let Some(filename) = subscription.filename(path) {
                let _ = subscription.sender.send(change(filename));
            }
        }
    }
}

fn watch_error(error: notify::Error, path: &str) -> FsError {
    let error = match error.kind {
        notify::ErrorKind::Io(error) => error,
        notify::ErrorKind::PathNotFound => io::ErrorKind::NotFound.into(),
        #[cfg(unix)]
        notify::ErrorKind::MaxFilesWatch => io::Error::from_raw_os_error(libc::ENOSPC),
        _ => io::Error::other(error.to_string()),
    };

    FsError::new(error, "watch", Path::new(path))
}

/// Start watching `path` and return the subscription id.
#[op]
pub fn fs_watch_start(
    ctx: Ctx<'_>,
    path: String,
    recursive: bool,
    persistent: bool,
) -> Result<u32> {
    let mut access = crate::access::Access::new(ctx)?;
    let path = access.path(path)?;
    access.check(
        ctx,
        tuki_core::permissions::PermissionKind::Read,
        &path,
        "watch",
    )?;
    let started = access
        .run(|| {
            let (root, directory) = fs::metadata(&path)
                .and_then(|metadata| Ok((fs::canonicalize(&path)?, metadata.is_dir())))
                .map_err(|error| FsError::new(error, "watch", Path::new(&path)))?;
            Ok(state::with_state(ctx, |state| {
                let mut watchers = state.get_mut::<Watchers>()?;
                let watchers = &mut *watchers;

                if watchers.watcher.is_none() {
                    let subscriptions = watchers.subscriptions.clone();
                    let handler = move |event| dispatch(&subscriptions, event);

                    match notify::recommended_watcher(handler) {
                        Ok(watcher) => watchers.watcher = Some(watcher),
                        Err(error) => return Ok(Err(watch_error(error, &path))),
                    }
                }

                let mode = if recursive {
                    RecursiveMode::Recursive
                } else {
                    RecursiveMode::NonRecursive
                };

                // A path already watched recursively covers a later non-recursive watch.
                let covered = lock(&watchers.subscriptions)
                    .values()
                    .any(|subscription| subscription.root == root && subscription.recursive);

                if !covered
                    && let Some(watcher) = watchers.watcher.as_mut()
                    && let Err(error) = watcher.watch(&root, mode)
                {
                    return Ok(Err(watch_error(error, &path)));
                }

                let id = watchers.next_id;
                watchers.next_id += 1;

                let (sender, receiver) = mpsc::unbounded_channel();

                lock(&watchers.subscriptions).insert(
                    id,
                    Subscription {
                        root: root.clone(),
                        recursive,
                        directory,
                        sender,
                    },
                );
                watchers.handles.insert(
                    id,
                    Handle {
                        receiver: Arc::new(tokio::sync::Mutex::new(receiver)),
                        referenced: persistent,
                        pending: None,
                    },
                );

                Ok(Ok(id))
            }))
        })
        .map_err(|error| error.throw(ctx))??;

    started.map_err(|error| error.throw(ctx))
}

/// Wait for the next changes as alternating kinds and file names. An empty list means
/// the watcher was closed.
#[op]
pub fn fs_watch_wait<'js>(ctx: Ctx<'js>, id: u32) -> Result<Promise<'js>> {
    let (receiver, referenced) = state::with_state(ctx, |state| {
        let watchers = state.get::<Watchers>()?;
        let handle = watchers
            .handles
            .get(&id)
            .ok_or_else(|| Error::message("The watcher is closed"))?;

        Ok((handle.receiver.clone(), handle.referenced))
    })?;

    let (promise, task) = ops::spawn_tracked(
        ctx,
        async move {
            let mut receiver = receiver.lock().await;
            let mut changes = Vec::new();

            let Some(first) = receiver.recv().await else {
                return Ok::<_, String>(changes);
            };

            let mut push = |change| {
                let (kind, value) = match change {
                    Notification::Rename(name) => ("rename", name),
                    Notification::Change(name) => ("change", name),
                    Notification::Error(message) => ("error", message),
                };

                changes.push(kind.to_owned());
                changes.push(value);
            };

            push(first);

            while let Ok(change) = receiver.try_recv() {
                push(change);
            }

            Ok(changes)
        },
        referenced,
    )?;

    state::with_state(ctx, |state| {
        if let Some(handle) = state.get_mut::<Watchers>()?.handles.get_mut(&id) {
            handle.pending = Some(task);
        }

        Ok(())
    })?;

    Ok(promise)
}

#[op]
pub fn fs_watch_ref(ctx: Ctx<'_>, id: u32, referenced: bool) -> Result<()> {
    let pending = state::with_state(ctx, |state| {
        let mut watchers = state.get_mut::<Watchers>()?;
        let Some(handle) = watchers.handles.get_mut(&id) else {
            return Ok(None);
        };

        handle.referenced = referenced;

        Ok(handle.pending)
    })?;

    if let Some(task) = pending {
        ops::set_referenced(ctx, task, referenced)?;
    }

    Ok(())
}

#[op]
pub fn fs_watch_close(ctx: Ctx<'_>, id: u32) -> Result<()> {
    state::with_state(ctx, |state| {
        let mut watchers = state.get_mut::<Watchers>()?;
        let watchers = &mut *watchers;

        watchers.handles.remove(&id);

        let mut subscriptions = lock(&watchers.subscriptions);

        // Dropping the sender ends the pending wait.
        let Some(removed) = subscriptions.remove(&id) else {
            return Ok(());
        };

        let still_watched = subscriptions
            .values()
            .any(|subscription| subscription.root == removed.root);

        drop(subscriptions);

        if !still_watched && let Some(watcher) = watchers.watcher.as_mut() {
            // The path may already be gone, which also ends the platform watch.
            let _ = watcher.unwatch(&removed.root);
        }

        Ok(())
    })
}
