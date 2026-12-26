//! The permission policy belongs to the host, independently of the JavaScript
//! extension set. Native ops can borrow the runtime's container through
//! FromArg, or opt in to generated checks using the op macro.
pub use tuki_permissions::*;

use crate::{
    module_loader::source_map,
    state,
    values::{Arguments, Ctx, Error, FromArg, Result},
};

pub fn current(ctx: Ctx<'_>) -> Result<PermissionsContainer> {
    state::with_state(ctx, |state| {
        Ok(state.get::<PermissionsContainer>()?.clone())
    })
}

impl<'js> FromArg<'js> for PermissionsContainer {
    fn from_arg(arguments: &mut Arguments<'js>) -> Result<Self> {
        current(arguments.ctx())
    }
}

pub fn origin(ctx: Ctx<'_>, api: &str) -> (Option<String>, Vec<PermissionFrame>) {
    (
        Some(api.to_owned()),
        source_map::permission_frames(ctx).unwrap_or_default(),
    )
}

pub fn request(
    ctx: Ctx<'_>,
    descriptor: &PermissionDescriptor,
    api: &str,
) -> Result<PermissionStatus> {
    Ok(current(ctx)?.request(descriptor, || origin(ctx, api)))
}

pub fn check(ctx: Ctx<'_>, descriptor: &PermissionDescriptor, api: &str) -> Result<()> {
    current(ctx)?
        .check(descriptor, || origin(ctx, api))
        .map_err(|error| Error::message(error.to_string()).with_code("ERR_ACCESS_DENIED"))
}

pub fn check_category(ctx: Ctx<'_>, kind: PermissionKind, api: &str) -> Result<()> {
    check(ctx, &PermissionDescriptor::category(kind), api)
}

pub fn check_resource(ctx: Ctx<'_>, kind: PermissionKind, resource: &str, api: &str) -> Result<()> {
    let permissions = current(ctx)?;
    if permissions.allows_all(kind) {
        return Ok(());
    }
    let descriptor = PermissionDescriptor::new(kind, resource)
        .map_err(|error| Error::message(error.to_string()).with_code("ERR_ACCESS_DENIED"))?;
    permissions
        .check(&descriptor, || origin(ctx, api))
        .map_err(|error| Error::message(error.to_string()).with_code("ERR_ACCESS_DENIED"))
}

pub fn check_net(ctx: Ctx<'_>, host: &str, port: u16, api: &str) -> Result<()> {
    if current(ctx)?.allows_all(PermissionKind::Net) {
        return Ok(());
    }
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let resource = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    check_resource(ctx, PermissionKind::Net, &resource, api)
}
