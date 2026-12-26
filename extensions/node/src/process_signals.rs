//! Process-wide signal handling is opt-in. The standalone CLI enables it;
//! an embedded VM must not silently replace the host application's handlers.
use std::{
    collections::HashMap,
    io,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::watch;
use tuki_core::{
    op, ops, state,
    values::{Ctx, Error, Promise, Result},
};

/// Opt in to process-wide signal events for a runtime that owns signal handling.
/// Only one runtime may subscribe to a particular signal at a time.
pub struct ProcessSignalEvents;

const LIMIT: usize = 128;
static ACTIVE: [AtomicBool; LIMIT] = [const { AtomicBool::new(false) }; LIMIT];
static COUNTS: [AtomicUsize; LIMIT] = [const { AtomicUsize::new(0) }; LIMIT];

fn record(number: usize) {
    // No allocation, locking or VM access in the OS handler. Each subscription
    // observes a counter rather than consuming a global flag.
    if let Some(counter) = COUNTS.get(number) {
        counter.fetch_add(1, Ordering::Relaxed);
    }
}

struct Subscription {
    _registration: platform::Registration,
    seen: Arc<AtomicUsize>,
    close: watch::Sender<bool>,
}
impl Drop for Subscription {
    fn drop(&mut self) {
        self.close.send_replace(true);
    }
}

#[derive(Default)]
pub(crate) struct Subscriptions(HashMap<i32, Subscription>);

#[op]
pub fn process_signal_start(ctx: Ctx<'_>, number: i32) -> Result<bool> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "signals",
        "process.on",
    )?;
    if !platform::supported(number) {
        return Ok(false);
    }
    state::with_state(ctx, |state| {
        if state.get::<ProcessSignalEvents>().is_err() {
            return Ok(false);
        }
        let mut subscriptions = state.get_mut::<Subscriptions>()?;
        if subscriptions.0.contains_key(&number) {
            return Ok(true);
        }
        let seen = Arc::new(AtomicUsize::new(
            COUNTS[number as usize].load(Ordering::Relaxed),
        ));
        let registration = platform::Registration::new(number)
            .map_err(|e| crate::uv::throw_context(ctx, &e, "uv_signal_start", None, None))?;
        let close = watch::channel(false).0;
        subscriptions.0.insert(
            number,
            Subscription {
                _registration: registration,
                seen,
                close,
            },
        );
        Ok(true)
    })
}

#[op]
pub fn process_signal_wait<'js>(ctx: Ctx<'js>, number: i32) -> Result<Promise<'js>> {
    let (seen, mut close) = state::with_state(ctx, |state| {
        let subscriptions = state.get::<Subscriptions>()?;
        let subscription = subscriptions
            .0
            .get(&number)
            .ok_or_else(|| Error::message("Signal subscription is closed"))?;
        Ok((subscription.seen.clone(), subscription.close.subscribe()))
    })?;
    // A signal listener does not by itself keep a Node process alive. Polling is
    // confined to active subscriptions; no extra native thread is needed.
    let (promise, _) = ops::spawn_tracked(
        ctx,
        async move {
            loop {
                if *close.borrow() {
                    return Ok::<bool, io::Error>(false);
                }
                let count = COUNTS[number as usize].load(Ordering::Relaxed);
                if count != seen.load(Ordering::Relaxed) {
                    seen.store(count, Ordering::Relaxed);
                    return Ok(true);
                }
                tokio::select! {
                    biased;
                    _ = close.changed() => return Ok(false),
                    _ = tokio::time::sleep(Duration::from_millis(10)) => {}
                }
            }
        },
        false,
    )?;
    Ok(promise)
}

#[op]
pub fn process_signal_stop(ctx: Ctx<'_>, number: i32) -> Result<()> {
    let removed = state::with_state(ctx, |state| {
        Ok(state.get_mut::<Subscriptions>()?.0.remove(&number))
    })?;
    drop(removed);
    Ok(())
}

#[cfg(unix)]
mod platform {
    use super::{ACTIVE, LIMIT, Ordering, io, record};

    pub fn supported(number: i32) -> bool {
        matches!(
            number,
            libc::SIGINT
                | libc::SIGTERM
                | libc::SIGHUP
                | libc::SIGQUIT
                | libc::SIGUSR1
                | libc::SIGUSR2
                | libc::SIGWINCH
        )
    }
    extern "C" fn handler(number: libc::c_int) {
        record(number as usize);
    }

    pub struct Registration {
        number: i32,
        previous: libc::sigaction,
    }
    impl Registration {
        pub fn new(number: i32) -> io::Result<Self> {
            if !supported(number) || number < 0 || number as usize >= LIMIT {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            let active = &ACTIVE[number as usize];
            if active
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                return Err(io::Error::new(
                    io::ErrorKind::AddrInUse,
                    "Signal is already owned by another runtime",
                ));
            }
            // SAFETY: both structures are initialized before the call. The handler
            // performs only lock-free atomic operations on static storage.
            unsafe {
                let mut action: libc::sigaction = std::mem::zeroed();
                let mut previous: libc::sigaction = std::mem::zeroed();
                action.sa_sigaction = handler as *const () as libc::sighandler_t;
                action.sa_flags = libc::SA_RESTART;
                libc::sigemptyset(&mut action.sa_mask);
                if libc::sigaction(number, &action, &mut previous) != 0 {
                    active.store(false, Ordering::Release);
                    return Err(io::Error::last_os_error());
                }
                Ok(Self { number, previous })
            }
        }
    }
    impl Drop for Registration {
        fn drop(&mut self) {
            // Do not overwrite a handler installed by the embedding application
            // after ours. The normal standalone CLI restores the exact old action.
            unsafe {
                let mut current: libc::sigaction = std::mem::zeroed();
                if libc::sigaction(self.number, std::ptr::null(), &mut current) == 0
                    && current.sa_sigaction == handler as *const () as libc::sighandler_t
                {
                    libc::sigaction(self.number, &self.previous, std::ptr::null_mut());
                }
            }
            ACTIVE[self.number as usize].store(false, Ordering::Release);
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::{ACTIVE, Ordering, io, record};
    use std::sync::Mutex;
    use windows_sys::Win32::System::Console::{
        CTRL_BREAK_EVENT, CTRL_C_EVENT, SetConsoleCtrlHandler,
    };

    static HANDLERS: Mutex<usize> = Mutex::new(0);

    pub fn supported(number: i32) -> bool {
        matches!(number, 2 | 21)
    }
    unsafe extern "system" fn handler(event: u32) -> i32 {
        let number = match event {
            CTRL_C_EVENT => 2,
            CTRL_BREAK_EVENT => 21,
            _ => return 0,
        };
        if ACTIVE[number].load(Ordering::Acquire) {
            record(number);
            1
        } else {
            0
        }
    }
    pub struct Registration {
        number: i32,
    }
    impl Registration {
        pub fn new(number: i32) -> io::Result<Self> {
            if !supported(number) {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            let mut count = HANDLERS
                .lock()
                .map_err(|_| io::Error::other("Console handler lock poisoned"))?;
            let active = &ACTIVE[number as usize];
            if active.swap(true, Ordering::AcqRel) {
                return Err(io::Error::new(
                    io::ErrorKind::AddrInUse,
                    "Signal is already owned by another runtime",
                ));
            }
            if *count == 0 && unsafe { SetConsoleCtrlHandler(Some(handler), 1) } == 0 {
                active.store(false, Ordering::Release);
                return Err(io::Error::last_os_error());
            }
            *count += 1;
            Ok(Self { number })
        }
    }
    impl Drop for Registration {
        fn drop(&mut self) {
            let Ok(mut count) = HANDLERS.lock() else {
                return;
            };
            ACTIVE[self.number as usize].store(false, Ordering::Release);
            *count = count.saturating_sub(1);
            if *count == 0 {
                unsafe {
                    SetConsoleCtrlHandler(Some(handler), 0);
                }
            }
        }
    }
}

#[cfg(not(any(unix, windows)))]
mod platform {
    use std::io;
    pub fn supported(_: i32) -> bool {
        false
    }
    pub struct Registration;
    impl Registration {
        pub fn new(_: i32) -> io::Result<Self> {
            Err(io::ErrorKind::Unsupported.into())
        }
    }
}
