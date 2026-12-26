//! The host process title behind `process.title`.
//!
//! Changing the title is opt-in because it changes the whole host process. The
//! standalone CLI enables it; an embedder must not have its process renamed silently.
//! Without it, each runtime keeps its own title in JavaScript.
//!
//! As in libuv, Unix targets write the title over the memory that holds the original
//! argument strings, which is what `ps` reports. A longer title is truncated to that
//! size. Linux also renames the calling thread. Windows sets the console title.

use std::sync::Mutex;

use tuki_core::op;

struct HostTitle {
    title: String,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    area: ArgumentArea,
}

/// The original argument strings, as an address so the static is `Send`.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[derive(Clone, Copy)]
struct ArgumentArea {
    start: usize,
    /// Bytes from `start`, including the final NUL.
    capacity: usize,
}

static HOST_TITLE: Mutex<Option<HostTitle>> = Mutex::new(None);

/// Let `process.title` read and change the title of the host process, in every runtime.
/// Returns false when the platform is unsupported; `process.title` then stays local to
/// each runtime. Calling it again has no effect.
///
/// # Safety
///
/// Only the executable that owns the process may call this. On Unix, changing the
/// title overwrites the original argument strings, so after the first change the caller
/// must not read the arguments again (for example with [`std::env::args`]) and no other
/// code may change or read that memory.
pub unsafe fn enable_host_process_title() -> bool {
    let mut host = lock();

    if host.is_some() {
        return true;
    }

    *host = initial_title();
    host.is_some()
}

/// Change the host title and return the title it stored, which may be truncated.
/// Returns `None` when [`enable_host_process_title`] was not called.
pub fn set_host_process_title(title: &str) -> Option<String> {
    let mut host = lock();
    let host = host.as_mut()?;

    // Like libuv, which receives a C string, a title ends at its first NUL.
    let title = title.split('\0').next().unwrap_or_default();

    host.title = apply(host, title);
    Some(host.title.clone())
}

fn lock() -> std::sync::MutexGuard<'static, Option<HostTitle>> {
    HOST_TITLE.lock().unwrap_or_else(|error| error.into_inner())
}

/// The host title, or `None` when the host title is not enabled.
#[op]
pub fn process_title() -> Option<String> {
    lock().as_ref().map(|host| host.title.clone())
}

/// Change the host title. Returns `None` when the host title is not enabled.
#[op(permissions(sys))]
pub fn process_set_title(title: String) -> Option<String> {
    set_host_process_title(&title)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn initial_title() -> Option<HostTitle> {
    let area = argument_area()?;

    // SAFETY: `argument_area` returns the live argument strings, and the first one is
    // NUL-terminated within the area.
    let first = unsafe { std::ffi::CStr::from_ptr(area.start as *const libc::c_char) };

    Some(HostTitle {
        title: first.to_string_lossy().into_owned(),
        area,
    })
}

#[cfg(windows)]
fn initial_title() -> Option<HostTitle> {
    use windows_sys::Win32::System::Console::GetConsoleTitleW;

    let mut buffer = vec![0u16; 1024];
    // SAFETY: The buffer is valid for `buffer.len()` UTF-16 units.
    let length = unsafe { GetConsoleTitleW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;

    Some(HostTitle {
        title: String::from_utf16_lossy(&buffer[..length.min(buffer.len())]),
    })
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn initial_title() -> Option<HostTitle> {
    None
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn apply(host: &HostTitle, title: &str) -> String {
    let area = host.area;
    let mut length = title.len().min(area.capacity - 1);

    // Keep the stored title valid UTF-8. libuv may cut a character in half.
    while !title.is_char_boundary(length) {
        length -= 1;
    }

    // SAFETY: The area is the process's own argument memory, `capacity` bytes long and
    // writable. The caller of `enable_host_process_title` promised that nothing else
    // reads or writes it, and the mutex serializes our own writes.
    unsafe {
        let start = area.start as *mut u8;
        std::ptr::copy_nonoverlapping(title.as_ptr(), start, length);
        std::ptr::write_bytes(start.add(length), 0, area.capacity - length);
    }

    #[cfg(target_os = "linux")]
    if let Ok(name) = std::ffi::CString::new(&title[..length]) {
        // SAFETY: PR_SET_NAME reads a NUL-terminated string and truncates it to 15 bytes.
        unsafe { libc::prctl(libc::PR_SET_NAME, name.as_ptr()) };
    }

    title[..length].to_owned()
}

#[cfg(windows)]
fn apply(_host: &HostTitle, title: &str) -> String {
    use windows_sys::Win32::System::Console::SetConsoleTitleW;

    let wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `wide` is NUL-terminated. A process without a console ignores the call.
    unsafe { SetConsoleTitleW(wide.as_ptr()) };

    title.to_owned()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn apply(_host: &HostTitle, title: &str) -> String {
    title.to_owned()
}

/// The kernel reports where the argument strings start and end in `/proc/self/stat`.
#[cfg(target_os = "linux")]
fn argument_area() -> Option<ArgumentArea> {
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;

    // The command name may contain spaces and parentheses, so count fields after the
    // last ')'. That text starts at field 3, and arg_start and arg_end are fields 48 and 49.
    let fields: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
    let start: usize = fields.get(45)?.parse().ok()?;
    let end: usize = fields.get(46)?.parse().ok()?;

    (start != 0 && end > start).then_some(ArgumentArea {
        start,
        capacity: end - start,
    })
}

/// Like libuv, use the strings from the first argument to the end of the last one that
/// directly follows it.
#[cfg(target_os = "macos")]
fn argument_area() -> Option<ArgumentArea> {
    // SAFETY: These return the process's argc and argv, which stay valid for its lifetime.
    let (count, argv) = unsafe { (*libc::_NSGetArgc(), *libc::_NSGetArgv()) };

    if count < 1 || argv.is_null() {
        return None;
    }

    let mut end = 0;
    let mut start = 0;

    for index in 0..count as usize {
        // SAFETY: `index` is below argc, and each argument is a NUL-terminated string.
        let argument = unsafe { *argv.add(index) };

        if argument.is_null() {
            break;
        }

        let address = argument as usize;

        if index == 0 {
            start = address;
        } else if address != end {
            break;
        }

        // SAFETY: The argument is NUL-terminated.
        end = address + unsafe { libc::strlen(argument) } + 1;
    }

    Some(ArgumentArea {
        start,
        capacity: end - start,
    })
}
