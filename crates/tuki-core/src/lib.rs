extern crate self as tuki_core;

// These crates provide symbols that LibJS links against without naming them in Rust.
use libjs_sys::libgc_rust as _;
use libjs_sys::libtextcodec_rust as _;
use libjs_sys::libunicode_rust as _;

pub use tuki_macros::{builtin_modules, extension, generate_ops_module, op};

pub mod bytes;
pub mod dns_cache;
pub mod engine;
pub mod error;
pub mod extension;
pub mod module_loader;
pub mod ops;
pub mod paths;
pub mod permissions;
pub mod realms;
pub mod repl;
pub mod runtime;
pub mod scheduling;
pub mod state;
pub mod stdio;
pub mod structured_data;
pub mod termination;
pub mod types;
pub mod values;
pub mod version;
pub mod vfs;

pub use http;
pub use runtime::tuki::{RuntimeBuilder, Tuki};
