#![cfg(feature = "console")]

use std::sync::{Arc, Mutex};

use tuki_core::stdio::{StdioRedirect, StdioStream};
use tuki_runtime::Tuki;

#[tokio::test]
async fn console_defers_inspection_until_a_formatted_write() {
    let mut runtime = tuki_runtime::builder().build().unwrap();
    const INSPECT: &str = "tuki:inspect/inspect";

    assert!(!runtime.builtin_declared(INSPECT));
    runtime
        .execute_main("new console.Console(() => {}).log('plain');", None)
        .await
        .unwrap();
    assert!(!runtime.builtin_declared(INSPECT));
    runtime
        .execute_main("new console.Console(() => {}).log('%d', 42);", None)
        .await
        .unwrap();
    assert!(runtime.builtin_declared(INSPECT));
}

#[tokio::test]
async fn console_works_without_the_node_extension() {
    let output = Arc::new(Mutex::new(Vec::new()));
    let captured = output.clone();
    let redirect = StdioRedirect::new(move |stream, bytes| {
        captured.lock().unwrap().push((stream, bytes.to_vec()));
    });

    let mut runtime = Tuki::builder()
        .state(redirect)
        .extension(tuki_inspect::init())
        .extension(tuki_console::init())
        .build()
        .unwrap();

    runtime
        .execute_main(
            include_str!("fixtures/embedding/console/standalone.mjs"),
            None,
        )
        .await
        .unwrap();

    assert_eq!(
        *output.lock().unwrap(),
        vec![
            (StdioStream::Stdout, b"native 42\n".to_vec()),
            (StdioStream::Stderr, b"native error\n".to_vec()),
        ],
    );
}

#[cfg(not(feature = "node"))]
#[tokio::test]
async fn console_cargo_feature_does_not_install_node() {
    let mut runtime = tuki_runtime::builder().build().unwrap();
    runtime
        .execute_main(
            r#"
            import { Console } from 'node:console';

            if (!(console instanceof Console) || 'process' in globalThis || 'Buffer' in globalThis) {
                throw new Error('Unexpected console-only runtime globals');
            }
            "#,
            None,
        )
        .await
        .unwrap();
}

#[cfg(feature = "node")]
#[tokio::test]
async fn node_adapter_binds_the_global_console_to_process_streams() {
    let mut runtime = tuki_runtime::builder().build().unwrap();
    runtime
        .execute_main(
            r#"
            import nodeConsole, { Console } from 'node:console';

            if (console !== nodeConsole || console.Console !== Console ||
                console._stdout !== process.stdout || console._stderr !== process.stderr) {
                throw new Error('Console is not bound to Node stdio');
            }

            // Exercise the underlying stream writer without replacing .write().
            // Bypassing an idle process stream through the print op would miss this.
            const backendChunks = [];
            const originalBackend = process.stdout._write;
            process.stdout._write = function (chunk, encoding, callback) {
                backendChunks.push(Buffer.from(chunk).toString());
                callback();
            };
            try {
                console.log('stream backend');
            } finally {
                process.stdout._write = originalBackend;
            }
            if (backendChunks.join('') !== 'stream backend\n') {
                throw new Error('The default stream writer was bypassed');
            }

            const chunks = [];
            const original = process.stdout.write;
            process.stdout.write = function (chunk) {
                if (this !== process.stdout) throw new Error('Wrong write receiver');
                chunks.push(chunk);
                return true;
            };
            try {
                console.log('Node %d', 42);
            } finally {
                process.stdout.write = original;
            }
            if (chunks.join('') !== 'Node 42\n') throw new Error('Node stream was bypassed');

            const out = [];
            new Console(chunk => out.push(chunk)).log('custom');
            if (out.join('') !== 'custom\n') throw new Error('Function sink failed with Node');
            "#,
            None,
        )
        .await
        .unwrap();
}
