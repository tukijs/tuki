use tuki_core::{
    extension, op,
    permissions::{self, PermissionDescriptor, PermissionKind, PermissionState, PermissionStatus},
    values::{Ctx, Error, IntoJs, Object, Opt, Promise, Result, Value},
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
fn permission_resource(name: String, resource: String) -> Result<String> {
    if resource.is_empty() || resource.contains('\0') {
        return Err(Error::type_error("Invalid permission resource"));
    }
    let kind =
        PermissionKind::from_name(&name).ok_or_else(|| Error::type_error("Unknown permission"))?;
    match kind {
        PermissionKind::Read
        | PermissionKind::Write
        | PermissionKind::Ffi
        | PermissionKind::Addons
        | PermissionKind::Run
        | PermissionKind::Import => Ok(std::path::absolute(resource)?
            .to_string_lossy()
            .into_owned()),
        _ => Ok(resource),
    }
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

struct OwnedStatus(PermissionStatus);
impl<'js> IntoJs<'js> for OwnedStatus {
    fn into_js(self, ctx: Ctx<'js>) -> Result<Value<'js>> {
        status(ctx, self.0)?.into_js(ctx)
    }
}

#[op]
fn request_permission_async<'js>(
    ctx: Ctx<'js>,
    name: String,
    resource: Opt<String>,
) -> Result<Promise<'js>> {
    let descriptor = descriptor(&name, resource.0.as_deref())?;
    let container = permissions::current(ctx)?;
    let origin = permissions::origin(ctx, "Tuki.permissions.request");
    tuki_core::ops::spawn(ctx, async move {
        tokio::task::spawn_blocking(move || OwnedStatus(container.request(&descriptor, || origin)))
            .await
            .map_err(|error| error.to_string())
    })
}

#[op]
fn revoke_permission(ctx: Ctx<'_>, name: String, resource: Opt<String>) -> Result<Object<'_>> {
    let descriptor = descriptor(&name, resource.0.as_deref())?;
    status(ctx, permissions::current(ctx)?.revoke(&descriptor))
}

extension! {
    name = "runtime",
    ops = [permission_resource, query_permission, request_permission, request_permission_async, revoke_permission],
    modules = {
        tuki {
            Strict "runtime" => ts("mod.ts"),
        }
    },
}
