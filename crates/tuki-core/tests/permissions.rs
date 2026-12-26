use std::sync::{Arc, Mutex};

use tuki_core::{
    Tuki,
    extension::Extension,
    op,
    permissions::{
        PermissionDecision, PermissionDescriptor, PermissionKind, PermissionPrompter,
        PermissionRequest, PermissionsContainer,
    },
    values::{Ctx, Result},
};

#[op(permissions(env(name)))]
fn guarded(name: String) -> String {
    name
}

#[op(permissions(worker))]
fn guarded_category() -> bool {
    true
}

#[op]
fn injected(permissions: PermissionsContainer) -> bool {
    permissions.allows_all(PermissionKind::Worker)
}

#[op]
fn unrestricted() -> bool {
    true
}

fn install(ctx: Ctx<'_>) -> Result<()> {
    let global = ctx.global()?;
    global.set(guarded::NAME, guarded::create(ctx)?)?;
    global.set(guarded_category::NAME, guarded_category::create(ctx)?)?;
    global.set(injected::NAME, injected::create(ctx)?)?;
    global.set(unrestricted::NAME, unrestricted::create(ctx)?)?;
    Ok(())
}

struct Prompter(Arc<Mutex<Vec<PermissionRequest>>>);

impl PermissionPrompter for Prompter {
    fn prompt(&self, request: &PermissionRequest) -> PermissionDecision {
        self.0.lock().unwrap().push(request.clone());
        PermissionDecision::Allow
    }
}

#[tokio::test]
async fn op_permissions_use_the_runtime_policy_and_capture_the_origin() {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let policy = PermissionsContainer::builder()
        .deny(PermissionDescriptor::new(PermissionKind::Env, "SECRET").unwrap())
        .deny(PermissionDescriptor::category(PermissionKind::Worker))
        .prompter(Prompter(requests.clone()))
        .build();
    let mut runtime = Tuki::builder()
        .permissions(policy)
        .extension(Extension {
            initialize: Some(install),
            ..Extension::new("permission-test")
        })
        .build()
        .unwrap();
    runtime
        .execute_main(
            r#"
        const assert = (value) => { if (!value) throw Error('Assertion failed') };
        const denied = (fn) => {
            try { fn(); } catch (error) { assert(error.code === 'ERR_ACCESS_DENIED'); return; }
            throw Error('Unexpected grant');
        };
        assert(unrestricted());
        assert(!injected());
        assert(injected.length === 0);
        denied(() => guardedCategory());
        denied(() => guarded('SECRET'));
        function origin() { assert(guarded('PUBLIC') === 'PUBLIC'); }
        origin();
        origin();
        "#,
            Some("permission-origin.js"),
        )
        .await
        .unwrap();

    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].descriptor.kind(), PermissionKind::Env);
    assert!(
        requests[0]
            .stack
            .iter()
            .any(|frame| frame.function.as_deref() == Some("origin"))
    );
}
