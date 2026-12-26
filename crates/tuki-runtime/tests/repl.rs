#![cfg(all(feature = "node", feature = "blob"))]

use tuki_core::Tuki;

#[tokio::test]
async fn repl_does_not_require_optional_console_or_url_extensions() {
    let mut runtime = Tuki::builder()
        .package_resolution(true)
        .extension(tuki_webidl::init())
        .extension(tuki_events::init())
        .extension(tuki_encoding::init())
        .extension(tuki_streams::init())
        .extension(tuki_streams::encoding::init())
        .extension(tuki_blob::init())
        .extension(tuki_workers::init())
        .extension(tuki_inspect::init())
        .extension(tuki_node::init())
        .extension(tuki_node::stream::init())
        .build()
        .unwrap();

    runtime
        .execute_main(
            r#"
            import { start } from 'node:repl';
            import { PassThrough } from 'node:stream';

            const server = start({
                input: new PassThrough(),
                output: new PassThrough(),
                terminal: false,
            });
            const value = await new Promise((resolve, reject) => {
                server.eval('await 42', server.context, 'fixture', (error, result) => {
                    if (error) reject(error);
                    else resolve(result);
                });
            });

            server.close();

            if (value !== 42) {
                throw new Error('Unexpected evaluation result');
            }
        "#,
            None,
        )
        .await
        .unwrap();
}
