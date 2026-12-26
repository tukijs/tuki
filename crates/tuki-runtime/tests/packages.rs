#![cfg(feature = "standard")]

mod support;

use support::Fixture;

#[path = "support/execute.rs"]
mod execute;
use execute::run;
use tuki_core::module_loader::{identity::source_identity, resolver::ResolveMode};

fn package(fixture: &Fixture, name: &str, config: &str, source: &str) {
    fixture.write(&format!("node_modules/{name}/package.json"), config);
    fixture.write(&format!("node_modules/{name}/index.js"), source);
}

#[tokio::test]
async fn packages_scopes_nested_dependencies_subpaths_and_conditions() {
    let fixture = Fixture::new();

    package(
        &fixture,
        "basic",
        r###"{ "name": "basic", "type": "module", "exports": "./index.js" }"###,
        "export const value = 42;",
    );
    package(
        &fixture,
        "@scope/pkg",
        r###"{ "type": "module", "exports": { "./feature": "./index.js" } }"###,
        "export const scoped = true;",
    );
    package(
        &fixture,
        "outer",
        r###"{ "type": "module", "main": "index.js" }"###,
        r###"
            import { nested } from 'inner';

            export { nested };
        "###,
    );
    fixture.write(
        "node_modules/outer/node_modules/inner/package.json",
        r###"{ "type": "module" }"###,
    );
    fixture.write(
        "node_modules/outer/node_modules/inner/index.js",
        "export const nested = 'inner';",
    );
    fixture.write(
        "node_modules/conditions/package.json",
        r###"
        {
            "type": "module",
            "exports": {
                "import": "./import.mjs",
                "require": "./require.cjs",
                "default": "./default.mjs"
            }
        }
    "###,
    );
    fixture.write(
        "node_modules/conditions/import.mjs",
        "export default 'import';",
    );
    fixture.write(
        "node_modules/conditions/require.cjs",
        "module.exports = 'require';",
    );
    fixture.write(
        "node_modules/conditions/default.mjs",
        "export default 'default';",
    );

    let mut runtime = tuki_runtime::builder().build().unwrap();

    fixture
        .run_entry(
            &mut runtime,
            "main.js",
            r###"
        import { value } from 'basic';
        import { scoped } from '@scope/pkg/feature';
        import { nested } from 'outer';
        import condition from 'conditions';

        equal(value, 42);
        equal(scoped, true);
        equal(nested, 'inner');
        equal(condition, 'import');
        equal((await import('basic')).value, value);
    "###,
        )
        .await
        .unwrap();

    let base = source_identity(None, fixture.path("main.js").to_str().unwrap(), true).unwrap();
    let required = runtime
        .resolve_module(&base, "conditions", ResolveMode::Require)
        .unwrap();

    assert!(required.ends_with("/require.cjs"), "{required}");
}

#[tokio::test]
async fn legacy_main_and_require_extension_and_directory_rules() {
    let fixture = Fixture::new();

    package(
        &fixture,
        "legacy",
        r###"{ "type": "module", "main": "lib/start" }"###,
        "",
    );
    fixture.write(
        "node_modules/legacy/lib/start.js",
        "export default 'legacy';",
    );
    fixture.write("relative.js", "export default 1;");
    fixture.write("directory/index.js", "export default 2;");

    let mut runtime = tuki_runtime::builder().build().unwrap();

    fixture
        .run_entry(
            &mut runtime,
            "main.js",
            r###"
        import legacy from 'legacy';

        equal(legacy, 'legacy');

        for (const [specifier, code] of [
            ['./relative', 'ERR_MODULE_NOT_FOUND'],
            ['./directory', 'ERR_UNSUPPORTED_DIR_IMPORT'],
        ]) {
            let caught;

            try {
                await import(specifier);
            } catch (error) {
                caught = error;
            }

            equal(caught.code, code);
        }
    "###,
        )
        .await
        .unwrap();

    let base = source_identity(None, fixture.path("main.js").to_str().unwrap(), true).unwrap();

    for (request, suffix) in [
        ("./relative", "/relative.js"),
        ("./directory", "/directory/index.js"),
    ] {
        let resolved = runtime
            .resolve_module(&base, request, ResolveMode::Require)
            .unwrap();

        assert!(resolved.ends_with(suffix), "{resolved}");
    }
}

#[tokio::test]
async fn entrypoint_identity_and_in_memory_filesystem_origins_share_resolution() {
    let fixture = Fixture::new();
    let path = fixture.path("entry.mjs");

    fixture.write(
        "entry.mjs",
        r###"
        globalThis.entryEvaluations = (globalThis.entryEvaluations || 0) + 1;

        export const value = 42;

        queueMicrotask(async () => {
            const self = await import(import.meta.url);

            if (globalThis.entryEvaluations !== 1) throw new Error('Entrypoint loaded twice');
            if (self.value !== 42) throw new Error('Wrong self import');
        });
    "###,
    );

    tuki_runtime::builder()
        .build()
        .unwrap()
        .execute_main_module(path.to_str().unwrap())
        .await
        .unwrap();

    package(
        &fixture,
        "memory",
        r###"{ "type": "module" }"###,
        "export default 9;",
    );
    let origin = fixture.path("does-not-exist.mjs");

    tuki_runtime::builder()
        .build()
        .unwrap()
        .execute_main(
            r###"
        import value from 'memory';

        if (value !== 9) throw new Error('Wrong memory origin');
    "###,
            Some(origin.to_str().unwrap()),
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn package_configuration_and_modules_are_independent_between_runtimes() {
    let fixture = Fixture::new();

    package(
        &fixture,
        "isolated",
        r###"{ "type": "module" }"###,
        r###"
        globalThis.loads = (globalThis.loads || 0) + 1;

        export default globalThis.loads;
    "###,
    );

    for _ in 0..2 {
        fixture
            .run_entry(
                &mut tuki_runtime::builder().build().unwrap(),
                "main.js",
                r###"
            import count from 'isolated';

            equal(count, 1);
        "###,
            )
            .await
            .unwrap();
    }

    let mut minimal = tuki_core::Tuki::builder().build().unwrap();
    let origin = fixture.path("memory.mjs");
    let error = minimal
        .execute_main("import 'isolated';", Some(origin.to_str().unwrap()))
        .await
        .unwrap_err()
        .to_string();

    assert!(error.contains("disabled"), "{error}");

    fixture.write("relative.mjs", "export default true;");
    minimal
        .execute_main("import './relative.mjs';", Some(origin.to_str().unwrap()))
        .await
        .unwrap();
}

// Creating symlinks on Windows requires developer mode or elevated privileges.

#[tokio::test]
async fn anonymous_memory_metadata_has_an_explicit_non_file_identity() {
    run(r###"
        equal(typeof import.meta.resolve, 'function');
    "###)
    .await;

    tuki_runtime::builder()
        .build()
        .unwrap()
        .execute_main(
            r###"
        if (import.meta.url !== 'tuki:main') throw new Error('Wrong anonymous identity');
        if (typeof import.meta.resolve !== 'function') throw new Error('Missing resolver');
    "###,
            None,
        )
        .await
        .unwrap();
}

#[test]
fn require_resolution_matches_node_without_executing_commonjs() {
    let fixture = Fixture::new();

    package(
        &fixture,
        "dual",
        r#"
        {
            "exports": {
                "import": "./index.js",
                "require": "./require.cjs"
            }
        }
    "#,
        "export default true;",
    );
    fixture.write(
        "node_modules/dual/require.cjs",
        "throw new Error('Must not execute');",
    );
    fixture.write("plain.js", "throw new Error('Must not execute');");
    fixture.write(
        "node_modules/inexact/package.json",
        r#"{ "exports": "./entry" }"#,
    );
    fixture.write(
        "node_modules/inexact/entry.js",
        "throw new Error('Must not execute');",
    );
    fixture.write("directory/index.json", "{}");
    fixture.write("main.mjs", "");
    let base = source_identity(None, fixture.path("main.mjs").to_str().unwrap(), true).unwrap();
    let runtime = tuki_runtime::builder().build().unwrap();
    let requests = ["dual", "./plain", "./directory", "buffer", "node:fs"];
    let actual: Vec<_> = requests
        .iter()
        .map(|request| {
            runtime
                .resolve_module(&base, request, ResolveMode::Require)
                .unwrap()
        })
        .collect();

    assert_eq!(
        runtime
            .resolve_module(&base, "inexact", ResolveMode::Require)
            .unwrap_err()
            .code,
        "MODULE_NOT_FOUND"
    );

    let expected = [
        source_identity(
            None,
            fixture
                .path("node_modules/dual/require.cjs")
                .to_str()
                .unwrap(),
            true,
        )
        .unwrap(),
        source_identity(None, fixture.path("plain.js").to_str().unwrap(), true).unwrap(),
        source_identity(
            None,
            fixture.path("directory/index.json").to_str().unwrap(),
            true,
        )
        .unwrap(),
        "node:buffer".to_owned(),
        "node:fs".to_owned(),
    ];

    assert_eq!(actual, expected);
}

#[tokio::test]
async fn file_entrypoints_reuse_the_engine_cache_across_host_requests() {
    let fixture = Fixture::new();
    let path = fixture.write(
        "entry.mjs",
        r#"
        globalThis.fileExecutions = (globalThis.fileExecutions || 0) + 1;

        if (globalThis.fileExecutions !== 1) throw new Error('Entrypoint executed again');
    "#,
    );
    let url = source_identity(None, path.to_str().unwrap(), true).unwrap();
    let mut runtime = tuki_runtime::builder().build().unwrap();

    runtime
        .execute_main_module(path.to_str().unwrap())
        .await
        .unwrap();
    runtime.execute_main_module(&url).await.unwrap();
}

#[test]
fn ada_file_identities_preserve_empty_query_and_fragment_markers() {
    let fixture = Fixture::new();
    let path = fixture.write("entry.mjs", "export default true;");
    let identity = source_identity(None, path.to_str().unwrap(), true).unwrap();

    for suffix in ["?", "#", "?#", "??#", "?a=%FF#b=%FF"] {
        let input = format!("{identity}{suffix}");

        assert_eq!(source_identity(None, &input, true).unwrap(), input);
    }
}

// Unix symlinks need no special privileges. Creating this Windows fixture would
// require privileges that are not available in every test environment.
#[cfg(unix)]
#[test]
fn host_paths_resolve_symlinks_before_url_dot_segments() {
    let fixture = Fixture::new();
    let expected = fixture.write("target/entry.mjs", "export default 'target';");

    fixture.write("target/nested/keep", "");
    fixture.write("entry.mjs", "export default 'wrong';");

    std::os::unix::fs::symlink(fixture.path("target/nested"), fixture.path("link")).unwrap();

    let input = fixture.path("link/../entry.mjs");

    assert_eq!(
        source_identity(None, input.to_str().unwrap(), true).unwrap(),
        source_identity(None, expected.to_str().unwrap(), true).unwrap()
    );
}

#[tokio::test]
async fn oxc_builtin_redirects_cannot_bypass_strict_registry_namespaces() {
    use tuki_core::{
        extension::Extension,
        module_loader::registry::{Access, BuiltinModule},
        module_loader::source::declare_builtin_script,
    };

    static MODULES: &[BuiltinModule] = &[BuiltinModule::new(
        "node:assert",
        None,
        Access::Strict,
        |ctx, name| declare_builtin_script(ctx, name, "export default true;"),
    )];

    let fixture = Fixture::new();

    fixture.write(
        "package.json",
        r###"
        {
            "imports": {
                "#bare": "assert",
                "#explicit": "node:assert"
            }
        }
    "###,
    );
    let extension = Extension {
        modules: MODULES,
        ..Extension::new("strict")
    };
    let mut runtime = tuki_core::Tuki::builder()
        .package_resolution(true)
        .extension(extension)
        .build()
        .unwrap();

    fixture
        .run_entry(
            &mut runtime,
            "main.js",
            r#"
        import explicit from 'node:assert';
        import mapped from '#explicit';

        equal(explicit, true);
        equal(mapped, explicit);

        for (const name of ['assert', '#bare']) {
            let failed = false;

            try {
                await import(name);
            } catch {
                failed = true;
            }

            assert(failed, name);
        }
    "#,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn npm_specifiers_bypass_builtins_and_share_package_identity() {
    let fixture = Fixture::new();
    fixture.write(
        "node_modules/fs/package.json",
        r#"{"name":"fs","exports":{"import":"./index.mjs","require":"./index.cjs"}}"#,
    );
    fixture.write(
        "node_modules/fs/index.mjs",
        "export default { package: true };",
    );
    fixture.write(
        "node_modules/fs/index.cjs",
        "module.exports = { package: true };",
    );
    fixture.write(
        "node_modules/example/package.json",
        r#"{"name":"example","type":"module","exports":"./index.js"}"#,
    );
    fixture.write("node_modules/example/index.js", "export default {};");
    let mut runtime = tuki_runtime::builder().build().unwrap();
    fixture
        .run_entry(
            &mut runtime,
            "main.mjs",
            r#"
                import nodeAssert from 'node:assert/strict';
                import fs from 'node:fs';
                import packageFs from 'npm:fs';
                import example from 'example';
                import explicitExample from 'npm:example';
                import { createRequire } from 'node:module';

                nodeAssert.equal(typeof fs.readFile, 'function');
                nodeAssert.equal(packageFs.package, true);
                nodeAssert.equal((await import('npm:fs')).default, packageFs);
                nodeAssert.equal(example, explicitExample);
                nodeAssert.equal(import.meta.resolve('example'), import.meta.resolve('npm:example'));

                const require = createRequire(import.meta.url);
                nodeAssert.equal(require('fs'), fs);
                nodeAssert.equal(require('npm:fs').package, true);
                nodeAssert.ok(require.resolve('npm:fs').endsWith('index.cjs'));
                await nodeAssert.rejects(import('npm:node:fs'));
                await nodeAssert.rejects(import('npm:./main.mjs'));
                await nodeAssert.rejects(import('npm:nonexistent-package'));
            "#,
        )
        .await
        .unwrap();
}
