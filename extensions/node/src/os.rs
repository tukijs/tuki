//! On-demand host queries. No OS probes run when the extension is installed.
use std::{io, net::IpAddr, sync::OnceLock};

use tuki_core::{
    op,
    values::{Ctx, IntoJs, Object, Result, Value},
};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as platform;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;

mod constants;

pub(super) struct Cpu {
    model: String,
    speed: u32,
    // user, nice, system, idle, IRQ in milliseconds
    times: [u64; 5],
}

pub(super) struct User {
    uid: i64,
    gid: i64,
    username: String,
    homedir: String,
    shell: Option<String>,
}

pub(super) struct Interface {
    name: String,
    address: IpAddr,
    mask: IpAddr,
    mac: [u8; 6],
    internal: bool,
    scope: u32,
}

enum Field {
    Text(String),
    Number(f64),
    Bool(bool),
}

impl<'js> IntoJs<'js> for Field {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        match self {
            Self::Text(value) => value.into_js(ctx),
            Self::Number(value) => value.into_js(ctx),
            Self::Bool(value) => value.into_js(ctx),
        }
    }
}

/// Throws the libuv error context that `node:os` turns into a `SystemError`.
fn system_error(ctx: Ctx<'_>, syscall: &str) -> impl FnOnce(io::Error) -> tuki_core::values::Error {
    move |error| crate::uv::throw_context(ctx, &error, syscall, None, None)
}

#[op]
pub fn os_available_parallelism() -> f64 {
    std::thread::available_parallelism().map_or(1, usize::from) as f64
}

#[op]
pub fn os_endianness() -> &'static str {
    if cfg!(target_endian = "little") {
        "LE"
    } else {
        "BE"
    }
}

#[op]
pub fn os_information(ctx: Ctx<'_>) -> Result<Vec<String>> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "os-release",
        "os_information",
    )?;
    // These values describe the running kernel and do not change during a process.
    static INFORMATION: OnceLock<Vec<String>> = OnceLock::new();
    if let Some(info) = INFORMATION.get() {
        return Ok(info.clone());
    }
    let info = platform::information().map_err(system_error(ctx, "uv_os_uname"))?;
    Ok(INFORMATION.get_or_init(|| info).clone())
}

#[op]
pub fn os_cpus(ctx: Ctx<'_>) -> Result<Vec<Field>> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "cpus",
        "os_cpus",
    )?;
    // Like Node, return a fresh snapshot. Flatten the values instead of creating
    // two native JS objects for each logical processor at the binding boundary.
    let cpus = platform::cpus().unwrap_or_default();
    let mut result = Vec::with_capacity(cpus.len() * 7);
    for cpu in cpus {
        result.push(Field::Text(cpu.model));
        result.push(Field::Number(f64::from(cpu.speed)));
        for time in cpu.times {
            result.push(Field::Number(time as f64));
        }
    }
    Ok(result)
}

#[op]
pub fn os_free_memory(ctx: Ctx<'_>) -> Result<f64> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "memory",
        "os_free_memory",
    )?;
    Ok(platform::memory(false) as f64)
}

#[op]
pub fn os_total_memory(ctx: Ctx<'_>) -> Result<f64> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "memory",
        "os_total_memory",
    )?;
    Ok(platform::memory(true) as f64)
}

#[op]
pub fn os_loadavg(ctx: Ctx<'_>) -> Result<Vec<f64>> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "loadavg",
        "os_loadavg",
    )?;
    Ok(platform::loadavg().to_vec())
}

#[op]
pub fn os_uptime(ctx: Ctx<'_>) -> Result<f64> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "uptime",
        "os_uptime",
    )?;
    platform::uptime().map_err(system_error(ctx, "uv_uptime"))
}

#[op]
pub fn os_hostname(ctx: Ctx<'_>) -> Result<String> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "hostname",
        "os_hostname",
    )?;
    platform::hostname().map_err(system_error(ctx, "uv_os_gethostname"))
}

#[op]
pub fn os_user_info(ctx: Ctx<'_>) -> Result<Object<'_>> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "userInfo",
        "os_user_info",
    )?;
    let user = platform::user().map_err(system_error(ctx, "uv_os_get_passwd"))?;
    let object = Object::new(ctx)?;
    object.set("uid", user.uid as f64)?;
    object.set("gid", user.gid as f64)?;
    object.set("username", user.username)?;
    object.set("homedir", user.homedir)?;
    object.set("shell", user.shell)?;
    Ok(object)
}

fn prefix_length(mask: IpAddr) -> Option<u32> {
    match mask {
        IpAddr::V4(mask) => {
            let bits = u32::from(mask);
            let prefix = bits.leading_ones();
            (bits.count_ones() == prefix).then_some(prefix)
        }
        IpAddr::V6(mask) => {
            let bits = u128::from(mask);
            let prefix = bits.leading_ones();
            (bits.count_ones() == prefix).then_some(prefix)
        }
    }
}

#[op]
pub fn os_network_interfaces(ctx: Ctx<'_>) -> Result<Vec<Field>> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "networkInterfaces",
        "os_network_interfaces",
    )?;
    let interfaces = platform::interfaces().map_err(system_error(ctx, "uv_interface_addresses"))?;
    let mut result = Vec::with_capacity(interfaces.len() * 8);
    for entry in interfaces {
        let address = entry.address.to_string();
        let cidr = prefix_length(entry.mask)
            .map(|prefix| format!("{address}/{prefix}"))
            .unwrap_or_default();
        let mac = entry.mac.map(|byte| format!("{byte:02x}")).join(":");
        result.push(Field::Text(entry.name));
        result.push(Field::Text(address));
        result.push(Field::Text(entry.mask.to_string()));
        result.push(Field::Text(
            if entry.address.is_ipv4() {
                "IPv4"
            } else {
                "IPv6"
            }
            .into(),
        ));
        result.push(Field::Text(mac));
        result.push(Field::Bool(entry.internal));
        result.push(Field::Number(f64::from(entry.scope)));
        result.push(Field::Text(cidr));
    }
    Ok(result)
}

#[op]
pub fn os_get_priority(ctx: Ctx<'_>, pid: i32) -> Result<i32> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "priority",
        "os_get_priority",
    )?;
    platform::get_priority(pid).map_err(system_error(ctx, "uv_os_getpriority"))
}

#[op]
pub fn os_set_priority(ctx: Ctx<'_>, pid: i32, priority: i32) -> Result<()> {
    tuki_core::permissions::check_resource(
        ctx,
        tuki_core::permissions::PermissionKind::Sys,
        "priority",
        "os_set_priority",
    )?;
    platform::set_priority(pid, priority).map_err(system_error(ctx, "uv_os_setpriority"))
}

#[op]
pub fn os_constants(ctx: Ctx<'_>) -> Result<Object<'_>> {
    constants::create(ctx)
}
