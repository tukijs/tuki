use tuki_core::{
    extension, op,
    permissions::{self, PermissionDescriptor, PermissionKind, PermissionState, PermissionStatus},
    values::{Ctx, Error, Object, Opt, Result},
};

fn descriptor(name: &str, resource: Option<&str>) -> Result<PermissionDescriptor> {
    let kind = PermissionKind::from_name(name)
        .ok_or_else(|| Error::type_error(format!("Unknown permission: {name}")))?;
    match resource {
        Some(resource) => PermissionDescriptor::new(kind, resource)
            .map_err(|error| Error::type_error(error.to_string())),
        None => Ok(PermissionDescriptor::category(kind)),
    }
}

fn status(ctx: Ctx<'_>, status: PermissionStatus) -> Result<Object<'_>> {
    let object = Object::new(ctx)?;
    let state = match status.state {
        PermissionState::Granted => "granted",
        PermissionState::Denied => "denied",
        PermissionState::Prompt => "prompt",
    };
    object.define("state", state)?;
    object.define("partial", status.partial)?;
    Ok(object)
}

#[op]
fn query_permission(ctx: Ctx<'_>, name: String, resource: Opt<String>) -> Result<Object<'_>> {
    let descriptor = descriptor(&name, resource.0.as_deref())?;
    status(ctx, permissions::current(ctx)?.query(&descriptor))
}

#[op]
fn request_permission(ctx: Ctx<'_>, name: String, resource: Opt<String>) -> Result<Object<'_>> {
    let descriptor = descriptor(&name, resource.0.as_deref())?;
    status(
        ctx,
        permissions::request(ctx, &descriptor, "Tuki.permissions.request")?,
    )
}

#[op]
fn revoke_permission(ctx: Ctx<'_>, name: String, resource: Opt<String>) -> Result<Object<'_>> {
    let descriptor = descriptor(&name, resource.0.as_deref())?;
    status(ctx, permissions::current(ctx)?.revoke(&descriptor))
}

extension! {
    name = "runtime",
    ops = [query_permission, request_permission, revoke_permission],
    modules = {
        tuki {
            Strict "runtime" => ts("mod.ts"),
        }
    },
}
