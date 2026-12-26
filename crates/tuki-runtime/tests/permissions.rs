use tuki_runtime::{
    builder,
    permissions::{PermissionDescriptor, PermissionKind, PermissionsContainer},
};

#[tokio::test]
async fn runtime_module_uses_the_hosts_container() {
    let policy = PermissionsContainer::builder()
        .allow(PermissionDescriptor::category(PermissionKind::Read))
        .deny(PermissionDescriptor::category(PermissionKind::Worker))
        .build();
    let mut runtime = builder().permissions(policy).build().unwrap();
    runtime.execute_main(
        r#"
        import Tuki, { permissions } from 'tuki:runtime';
        if (Tuki.permissions !== permissions) throw Error('Different permission objects');
        if ((await permissions.query({ name: 'read' })).state !== 'granted') throw Error('Missing grant');
        if (permissions.querySync({ name: 'worker' }).state !== 'denied') throw Error('Missing denial');
        if (permissions.requestSync({ name: 'worker' }).state !== 'denied') throw Error('Unexpected grant');
        if (permissions.revokeSync({ name: 'read' }).state !== 'denied') throw Error('Revoke failed');
        "#,
        Some("permission-module.js"),
    ).await.unwrap();
}

#[cfg(feature = "standard")]
#[tokio::test]
async fn module_loading_does_not_require_read_permission() {
    let fixture = support::Fixture::new();
    fixture.write("dep.cjs", "module.exports = 42;");
    fixture.write("dep.mjs", "export default 43;");
    fixture.write("secret.txt", "not readable");
    let policy = PermissionsContainer::builder()
        .deny(PermissionDescriptor::category(PermissionKind::Read))
        .build();
    let mut runtime = builder().permissions(policy).build().unwrap();
    fixture
        .run_entry(
            &mut runtime,
            "main.mjs",
            r#"
        import value from './dep.cjs';
        import { createRequire } from 'node:module';
        import { readFileSync } from 'node:fs';
        import Tuki from 'tuki:runtime';
        import process from 'node:process';

        equal(value, 42);
        equal(createRequire(import.meta.url)('./dep.cjs'), 42);
        equal((await import('./dep.mjs')).default, 43);
        equal((await Tuki.permissions.query({ name: 'read' })).state, 'denied');
        equal(process.permission.has('fs.read'), false);
        try {
            readFileSync(new URL('./secret.txt', import.meta.url));
        } catch (error) {
            equal(error.code, 'ERR_ACCESS_DENIED');
            globalThis.readDenied = true;
        }
        assert(globalThis.readDenied);
        "#,
        )
        .await
        .unwrap();
}

#[cfg(feature = "standard")]
mod support;

#[cfg(feature = "standard")]
#[tokio::test]
async fn restricted_environment_cannot_expose_hidden_target_through_proxy_traps() {
    let policy = PermissionsContainer::builder()
        .allow(PermissionDescriptor::new(PermissionKind::Env, "PUBLIC").unwrap())
        .deny(PermissionDescriptor::new(PermissionKind::Env, "SECRET").unwrap())
        .build();
    let mut runtime = builder()
        .state(tuki_runtime::ProcessConfig {
            env: vec![
                ("PUBLIC".into(), "ok".into()),
                ("SECRET".into(), "hidden".into()),
            ],
            ..Default::default()
        })
        .permissions(policy)
        .build()
        .unwrap();
    runtime
        .execute_main(
            r#"
        import process from 'node:process';
        if (process.env.PUBLIC !== 'ok') throw Error('Public env denied');
        if (Object.keys(process.env).includes('SECRET')) throw Error('Hidden env key exposed');
        Object.prototype.getPrototypeOf = target => target;
        try {
            const prototype = Object.getPrototypeOf(process.env);
            if (Object.hasOwn(prototype, 'SECRET')) throw Error('Raw environment exposed');
        } finally {
            delete Object.prototype.getPrototypeOf;
        }
        "#,
            Some("env-permissions.js"),
        )
        .await
        .unwrap();
}
