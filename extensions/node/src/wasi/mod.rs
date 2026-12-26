//! `node:wasi`: WASI preview 1 for WebAssembly instances, with the behavior of Node's
//! uvwasi-based implementation.
//!
//! Each `wasiImport` function is an op that works on the guest memory given to
//! `finalizeBindings()`. Installed separately so the `node` extension does not depend on
//! `wasm`.

mod abi;
mod host;
mod memory;
mod path;
mod syscalls;
mod table;

use tuki_core::{
    extension, op, termination,
    values::{Ctx, IntoJs, NativeObject, Persistent, Result, Value, engine},
};
use tuki_wasm::memory::HostMemory;

use abi::*;
use memory::GuestMemory;
use syscalls::Strings;
use table::{Access, Entry, FdTable, max_rights};

/// What an op returns when no memory has been set, so that JavaScript throws
/// `ERR_WASI_NOT_STARTED`. WASI errors are all below it.
const NOT_STARTED: u32 = u32::MAX;

pub struct Wasi {
    argv: Strings,
    environ: Strings,
    table: FdTable,
    /// The handle of the guest's `WebAssembly.Memory`, which keeps the memory alive.
    memory: Option<(Persistent, HostMemory)>,
}

/// A C string copy of a JavaScript string, which ends at its first NUL.
fn c_bytes(value: &str) -> Vec<u8> {
    let bytes = value.as_bytes();
    let end = bytes
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(bytes.len());
    bytes[..end].to_vec()
}

impl Wasi {
    /// uvwasi_init().
    fn new(
        ctx: Ctx<'_>,
        args: &[String],
        env: &[String],
        preopens: &[String],
        stdio: [u32; 3],
    ) -> std::result::Result<Self, Errno> {
        let mut table = FdTable::new();
        let names = ["<stdin>", "<stdout>", "<stderr>"];

        for (fd, name) in stdio.into_iter().zip(names) {
            // Tuki's descriptors are its own, so the guest gets a duplicate of the host
            // file. Closing it in the guest leaves the runtime's descriptor open.
            let file = crate::descriptor::duplicate(ctx, fd).map_err(|_| EBADF)?;
            let filetype = host::filetype(&file)?;
            let (base, inheriting) = max_rights(&file, Access::ReadWrite, filetype)?;
            let name = name.as_bytes().to_vec();
            let mut entry = Entry::new(file, name.clone(), name, filetype);
            entry.rights_base = base;
            entry.rights_inheriting = inheriting;
            table.insert(entry);
        }

        for pair in preopens.chunks(2) {
            let [mapped, real] = pair else {
                return Err(EINVAL);
            };
            let real_path = host::realpath(&host::host_path(&c_bytes(real)))?;
            let file = host::open_preopen(&host::host_path(&real_path))?;
            if host::filetype(&file)? != FILETYPE_DIRECTORY {
                return Err(ENOTDIR);
            }

            let mut entry = Entry::new(file, c_bytes(mapped), real_path, FILETYPE_DIRECTORY);
            entry.rights_base = RIGHTS_DIRECTORY_BASE;
            entry.rights_inheriting = RIGHTS_DIRECTORY_INHERITING;
            entry.preopen = true;
            table.insert(entry);
        }

        Ok(Self {
            argv: Strings::new(args),
            environ: Strings::new(env),
            table,
            memory: None,
        })
    }

    fn guest_memory(&self) -> Option<GuestMemory> {
        let (_, memory) = self.memory.as_ref()?;
        // SAFETY: The persistent handle keeps the memory alive, and the region is only
        // used during this call, while no WebAssembly code runs on this thread.
        let (base, len) = unsafe { memory.region() };

        Some(unsafe { GuestMemory::new(base, len) })
    }
}

type State<'js> = NativeObject<'js, Wasi>;

/// Run a syscall with the guest memory and return its WASI errno.
fn call(
    state: &State<'_>,
    syscall: impl FnOnce(&mut Wasi, &GuestMemory) -> host::HostResult<()>,
) -> Result<u32> {
    let mut wasi = state.borrow_mut()?;
    let Some(memory) = wasi.guest_memory() else {
        return Ok(NOT_STARTED);
    };

    Ok(match syscall(&mut wasi, &memory) {
        Ok(()) => u32::from(ESUCCESS),
        Err(errno) => u32::from(errno),
    })
}

/// The 64 bits of a BigInt argument, as Node's `Uint64Value()` and `Int64Value()` read them.
fn bits(value: &Value<'_>) -> Result<u64> {
    let ctx = value.ctx();
    // SAFETY: The value and its VM are live for this call.
    let raw = unsafe { engine::raw(value) };
    let vm = unsafe { engine::vm(ctx) };

    raw.to_bigint_int64(vm)
        .map(|bits| bits as u64)
        .map_err(|throw| unsafe { engine::exception(ctx, throw) })
}

/// A new WASI state, or the WASI errno that `uvwasi_init()` failed with.
#[op]
fn wasi_new<'js>(
    ctx: Ctx<'js>,
    args: Vec<String>,
    env: Vec<String>,
    preopens: Vec<String>,
    stdin: u32,
    stdout: u32,
    stderr: u32,
) -> Result<Value<'js>> {
    use tuki_core::permissions::{PermissionKind, check_category};
    // WASI grants directory capabilities. The guest can resolve paths and
    // create links below a preopen without consulting the runtime policy.
    if !preopens.is_empty() {
        check_category(ctx, PermissionKind::Read, "WASI preopen")?;
        check_category(ctx, PermissionKind::Write, "WASI preopen")?;
    }
    match Wasi::new(ctx, &args, &env, &preopens, [stdin, stdout, stderr]) {
        Ok(wasi) => NativeObject::new(ctx, wasi)?.into_js(ctx),
        Err(errno) => Ok(ctx.number(f64::from(errno))),
    }
}

/// Use the memory of a `WebAssembly.Memory` handle. Returns false for other values.
#[op]
fn wasi_set_memory(state: State<'_>, handle: Value<'_>) -> Result<bool> {
    let Some(memory) = HostMemory::from_handle(&handle) else {
        return Ok(false);
    };

    state.borrow_mut()?.memory = Some((Persistent::save(handle), memory));
    Ok(true)
}

#[op]
fn wasi_args_get(state: State<'_>, argv: u32, buffer: u32) -> Result<u32> {
    call(&state, |wasi, memory| wasi.args_get(memory, argv, buffer))
}

#[op]
fn wasi_args_sizes_get(state: State<'_>, count: u32, size: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.args_sizes_get(memory, count, size)
    })
}

#[op]
fn wasi_clock_res_get(state: State<'_>, clock: u32, resolution: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.clock_res_get(memory, clock, resolution)
    })
}

#[op]
fn wasi_clock_time_get(
    state: State<'_>,
    clock: u32,
    _precision: Value<'_>,
    time: u32,
) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.clock_time_get(memory, clock, time)
    })
}

#[op]
fn wasi_environ_get(state: State<'_>, environ: u32, buffer: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.environ_get(memory, environ, buffer)
    })
}

#[op]
fn wasi_environ_sizes_get(state: State<'_>, count: u32, size: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.environ_sizes_get(memory, count, size)
    })
}

#[op]
fn wasi_fd_advise(
    state: State<'_>,
    fd: u32,
    offset: Value<'_>,
    len: Value<'_>,
    advice: u32,
) -> Result<u32> {
    let (offset, len) = (bits(&offset)?, bits(&len)?);
    call(&state, |wasi, _| wasi.fd_advise(fd, offset, len, advice))
}

#[op]
fn wasi_fd_allocate(state: State<'_>, fd: u32, offset: Value<'_>, len: Value<'_>) -> Result<u32> {
    let (offset, len) = (bits(&offset)?, bits(&len)?);
    call(&state, |wasi, _| wasi.fd_allocate(fd, offset, len))
}

#[op]
fn wasi_fd_close(state: State<'_>, fd: u32) -> Result<u32> {
    call(&state, |wasi, _| wasi.fd_close(fd))
}

#[op]
fn wasi_fd_datasync(state: State<'_>, fd: u32) -> Result<u32> {
    call(&state, |wasi, _| wasi.fd_datasync(fd))
}

#[op]
fn wasi_fd_fdstat_get(state: State<'_>, fd: u32, buffer: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.fd_fdstat_get(memory, fd, buffer)
    })
}

#[op]
fn wasi_fd_fdstat_set_flags(state: State<'_>, fd: u32, flags: u32) -> Result<u32> {
    call(&state, |wasi, _| wasi.fd_fdstat_set_flags(fd, flags))
}

#[op]
fn wasi_fd_fdstat_set_rights(
    state: State<'_>,
    fd: u32,
    base: Value<'_>,
    inheriting: Value<'_>,
) -> Result<u32> {
    let (base, inheriting) = (bits(&base)?, bits(&inheriting)?);
    call(&state, |wasi, _| {
        wasi.fd_fdstat_set_rights(fd, base, inheriting)
    })
}

#[op]
fn wasi_fd_filestat_get(state: State<'_>, fd: u32, buffer: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.fd_filestat_get(memory, fd, buffer)
    })
}

#[op]
fn wasi_fd_filestat_set_size(state: State<'_>, fd: u32, size: Value<'_>) -> Result<u32> {
    let size = bits(&size)?;
    call(&state, |wasi, _| wasi.fd_filestat_set_size(fd, size))
}

#[op]
fn wasi_fd_filestat_set_times(
    state: State<'_>,
    fd: u32,
    atim: Value<'_>,
    mtim: Value<'_>,
    flags: u32,
) -> Result<u32> {
    let (atim, mtim) = (bits(&atim)?, bits(&mtim)?);
    call(&state, |wasi, _| {
        wasi.fd_filestat_set_times(fd, atim, mtim, flags)
    })
}

#[op]
fn wasi_fd_pread(
    state: State<'_>,
    fd: u32,
    iovs: u32,
    len: u32,
    offset: Value<'_>,
    nread: u32,
) -> Result<u32> {
    let offset = bits(&offset)?;
    call(&state, |wasi, memory| {
        wasi.fd_pread(memory, fd, iovs, len, offset, nread)
    })
}

#[op]
fn wasi_fd_prestat_get(state: State<'_>, fd: u32, buffer: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.fd_prestat_get(memory, fd, buffer)
    })
}

#[op]
fn wasi_fd_prestat_dir_name(state: State<'_>, fd: u32, path: u32, len: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.fd_prestat_dir_name(memory, fd, path, len)
    })
}

#[op]
fn wasi_fd_pwrite(
    state: State<'_>,
    fd: u32,
    iovs: u32,
    len: u32,
    offset: Value<'_>,
    written: u32,
) -> Result<u32> {
    let offset = bits(&offset)?;
    call(&state, |wasi, memory| {
        wasi.fd_pwrite(memory, fd, iovs, len, offset, written)
    })
}

#[op]
fn wasi_fd_read(state: State<'_>, fd: u32, iovs: u32, len: u32, nread: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.fd_read(memory, fd, iovs, len, nread)
    })
}

#[op]
fn wasi_fd_readdir(
    state: State<'_>,
    fd: u32,
    buffer: u32,
    len: u32,
    cookie: Value<'_>,
    bufused: u32,
) -> Result<u32> {
    let cookie = bits(&cookie)?;
    call(&state, |wasi, memory| {
        wasi.fd_readdir(memory, fd, buffer, len, cookie, bufused)
    })
}

#[op]
fn wasi_fd_renumber(state: State<'_>, from: u32, to: u32) -> Result<u32> {
    call(&state, |wasi, _| wasi.fd_renumber(from, to))
}

#[op]
fn wasi_fd_seek(
    state: State<'_>,
    fd: u32,
    offset: Value<'_>,
    whence: u32,
    result: u32,
) -> Result<u32> {
    let offset = bits(&offset)? as i64;
    call(&state, |wasi, memory| {
        wasi.fd_seek(memory, fd, offset, whence, result)
    })
}

#[op]
fn wasi_fd_sync(state: State<'_>, fd: u32) -> Result<u32> {
    call(&state, |wasi, _| wasi.fd_sync(fd))
}

#[op]
fn wasi_fd_tell(state: State<'_>, fd: u32, result: u32) -> Result<u32> {
    call(&state, |wasi, memory| wasi.fd_tell(memory, fd, result))
}

#[op]
fn wasi_fd_write(state: State<'_>, fd: u32, iovs: u32, len: u32, written: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.fd_write(memory, fd, iovs, len, written)
    })
}

#[op]
fn wasi_path_create_directory(state: State<'_>, fd: u32, path: u32, len: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.path_create_directory(memory, fd, path, len)
    })
}

#[op]
fn wasi_path_filestat_get(
    state: State<'_>,
    fd: u32,
    flags: u32,
    path: u32,
    len: u32,
    buffer: u32,
) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.path_filestat_get(memory, fd, flags, path, len, buffer)
    })
}

#[op]
#[allow(clippy::too_many_arguments)]
fn wasi_path_filestat_set_times(
    state: State<'_>,
    fd: u32,
    flags: u32,
    path: u32,
    len: u32,
    atim: Value<'_>,
    mtim: Value<'_>,
    fst_flags: u32,
) -> Result<u32> {
    let (atim, mtim) = (bits(&atim)?, bits(&mtim)?);
    call(&state, |wasi, memory| {
        wasi.path_filestat_set_times(memory, fd, flags, path, len, atim, mtim, fst_flags)
    })
}

#[op]
#[allow(clippy::too_many_arguments)]
fn wasi_path_link(
    state: State<'_>,
    old_fd: u32,
    old_flags: u32,
    old_path: u32,
    old_len: u32,
    new_fd: u32,
    new_path: u32,
    new_len: u32,
) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.path_link(
            memory, old_fd, old_flags, old_path, old_len, new_fd, new_path, new_len,
        )
    })
}

#[op]
#[allow(clippy::too_many_arguments)]
fn wasi_path_open(
    state: State<'_>,
    dirfd: u32,
    dirflags: u32,
    path: u32,
    len: u32,
    oflags: u32,
    base: Value<'_>,
    inheriting: Value<'_>,
    fdflags: u32,
    result: u32,
) -> Result<u32> {
    let (base, inheriting) = (bits(&base)?, bits(&inheriting)?);
    call(&state, |wasi, memory| {
        wasi.path_open(
            memory, dirfd, dirflags, path, len, oflags, base, inheriting, fdflags, result,
        )
    })
}

#[op]
#[allow(clippy::too_many_arguments)]
fn wasi_path_readlink(
    state: State<'_>,
    fd: u32,
    path: u32,
    len: u32,
    buffer: u32,
    buffer_len: u32,
    bufused: u32,
) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.path_readlink(memory, fd, path, len, buffer, buffer_len, bufused)
    })
}

#[op]
fn wasi_path_remove_directory(state: State<'_>, fd: u32, path: u32, len: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.path_remove_directory(memory, fd, path, len)
    })
}

#[op]
#[allow(clippy::too_many_arguments)]
fn wasi_path_rename(
    state: State<'_>,
    old_fd: u32,
    old_path: u32,
    old_len: u32,
    new_fd: u32,
    new_path: u32,
    new_len: u32,
) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.path_rename(memory, old_fd, old_path, old_len, new_fd, new_path, new_len)
    })
}

#[op]
fn wasi_path_symlink(
    state: State<'_>,
    old_path: u32,
    old_len: u32,
    fd: u32,
    new_path: u32,
    new_len: u32,
) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.path_symlink(memory, old_path, old_len, fd, new_path, new_len)
    })
}

#[op]
fn wasi_path_unlink_file(state: State<'_>, fd: u32, path: u32, len: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.path_unlink_file(memory, fd, path, len)
    })
}

#[op]
fn wasi_poll_oneoff(
    state: State<'_>,
    input: u32,
    output: u32,
    count: u32,
    nevents: u32,
) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.poll_oneoff(memory, input, output, count, nevents)
    })
}

/// Without `returnOnExit`, `proc_exit()` ends the runtime as `process.exit()` does. In a
/// worker that ends the worker; Node's uvwasi exits the whole process instead.
#[op]
fn wasi_proc_exit(ctx: Ctx<'_>, state: State<'_>, code: u32) -> Result<u32> {
    if state.borrow()?.memory.is_none() {
        return Ok(NOT_STARTED);
    }

    Err(termination::request_exit(ctx, code as i32))
}

#[op]
fn wasi_proc_raise(state: State<'_>, signal: u32) -> Result<u32> {
    call(&state, |wasi, _| wasi.proc_raise(signal))
}

#[op]
fn wasi_random_get(state: State<'_>, buffer: u32, len: u32) -> Result<u32> {
    call(&state, |wasi, memory| wasi.random_get(memory, buffer, len))
}

#[op]
fn wasi_sched_yield(state: State<'_>) -> Result<u32> {
    call(&state, |wasi, _| wasi.sched_yield())
}

#[op]
fn wasi_sock_accept(state: State<'_>, fd: u32, flags: u32, result: u32) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.sock_accept(memory, fd, flags, result)
    })
}

#[op]
#[allow(clippy::too_many_arguments)]
fn wasi_sock_recv(
    state: State<'_>,
    fd: u32,
    data: u32,
    data_len: u32,
    flags: u32,
    datalen: u32,
    roflags: u32,
) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.sock_recv(memory, fd, data, data_len, flags, datalen, roflags)
    })
}

#[op]
fn wasi_sock_send(
    state: State<'_>,
    fd: u32,
    data: u32,
    data_len: u32,
    flags: u32,
    datalen: u32,
) -> Result<u32> {
    call(&state, |wasi, memory| {
        wasi.sock_send(memory, fd, data, data_len, flags, datalen)
    })
}

#[op]
fn wasi_sock_shutdown(state: State<'_>, fd: u32, how: u32) -> Result<u32> {
    call(&state, |wasi, _| wasi.sock_shutdown(fd, how))
}

extension! {
    name = "node-wasi",
    dependencies = ["node", "wasm"],
    ops = [
        wasi_new, wasi_set_memory, wasi_args_get, wasi_args_sizes_get, wasi_clock_res_get,
        wasi_clock_time_get, wasi_environ_get, wasi_environ_sizes_get, wasi_fd_advise,
        wasi_fd_allocate, wasi_fd_close, wasi_fd_datasync, wasi_fd_fdstat_get,
        wasi_fd_fdstat_set_flags, wasi_fd_fdstat_set_rights, wasi_fd_filestat_get,
        wasi_fd_filestat_set_size, wasi_fd_filestat_set_times, wasi_fd_pread,
        wasi_fd_prestat_get, wasi_fd_prestat_dir_name, wasi_fd_pwrite, wasi_fd_read,
        wasi_fd_readdir, wasi_fd_renumber, wasi_fd_seek, wasi_fd_sync, wasi_fd_tell,
        wasi_fd_write, wasi_path_create_directory, wasi_path_filestat_get,
        wasi_path_filestat_set_times, wasi_path_link, wasi_path_open, wasi_path_readlink,
        wasi_path_remove_directory, wasi_path_rename, wasi_path_symlink,
        wasi_path_unlink_file, wasi_poll_oneoff, wasi_proc_exit, wasi_proc_raise,
        wasi_random_get, wasi_sched_yield, wasi_sock_accept, wasi_sock_recv, wasi_sock_send,
        wasi_sock_shutdown,
    ],
    modules = { node { "wasi" => ts("wasi/mod.ts"), } },
}
