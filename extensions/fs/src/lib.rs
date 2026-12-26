mod access;
mod constants;
mod dir;
mod embedded;
use dir::{dir_close, dir_open_async, dir_open_sync, dir_read_async, dir_read_sync};
mod fd;
use fd::{fd_async, fd_close, fd_close_async, fd_open, fd_open_async, fd_sync};
mod ops;
mod path_ops;
mod watch;
use watch::{fs_watch_close, fs_watch_ref, fs_watch_start, fs_watch_wait};

use constants::fs_constants;
use ops::{read_file_async, read_file_sync, write_file_async, write_file_sync};
use path_ops::{internal_module_stat, path_async, path_sync, path_times_async, path_times_sync};
use tuki_core::extension;

extension! {
    name = "fs",
    state = fd::initialize,
    dependencies = ["node", "encoding", "node-url", "node-stream"],
    ops = [
        read_file_async, read_file_sync, write_file_async, write_file_sync,
        fd_open, fd_open_async, fd_close, fd_close_async, fd_sync, fd_async,
        path_sync, path_async, path_times_sync, path_times_async, fs_constants,
        internal_module_stat, dir_open_sync, dir_open_async, dir_read_sync, dir_read_async,
        dir_close, fs_watch_start, fs_watch_wait, fs_watch_ref, fs_watch_close,
    ],
    modules = {
        tuki {
            Private "fs/glob" => ts("glob.ts"),
            Private "fs/cp" => ts("cp.ts"),
            Private "fs/file_streams" => ts("fd/streams.ts"),
            Private "fs/file_handle" => ts("fd/file_handle.ts"),
            Private "fs/fd_api" => ts("fd/api.ts"),
            Private "fs/helpers" => ts("helpers.ts"),
            Private "fs/dir" => ts("dir.ts"),
            Private "fs/watchers" => ts("watchers.ts"),
            Private "fs/path_api" => ts("path_api.ts"),
        }
        node {
            "fs" => ts("fs.ts"),
            "fs/promises" => ts("fs_promises.ts"),
            "constants" => ts("constants.ts"),
        }
    },
}
