//! Native URL parsing, search parameters, IDNA, and URL patterns.

mod ops;
mod pattern;

use ops::{
    domain_to_ascii, domain_to_unicode, file_url_from_path, idna_to_ascii, params_create,
    params_entries, params_get, params_get_all, params_has, params_mutate, params_size,
    params_string, percent_decode, url_can_parse, url_get, url_mark, url_parse, url_set,
    url_snapshot,
};
use pattern::{pattern_components, pattern_create, pattern_match};
use tuki_core::extension;

extension! {
    name = "url",
    dependencies = ["webidl"],
    grants = ["node", "node-url", "blob-url", "fetch", "http"],
    ops = [
        url_parse, url_can_parse, url_get, url_set, url_snapshot, url_mark,
        params_create, params_entries, params_size, params_string,
        params_get, params_get_all, params_has, params_mutate,
        file_url_from_path, percent_decode, idna_to_ascii, domain_to_ascii, domain_to_unicode,
        pattern_create, pattern_components, pattern_match,
    ],
    modules = {
        tuki {
            Private "url/config" => ts("config.ts"),
            Private "url/interfaces" => ts("interfaces.ts"),
            Private "url/pattern" => ts("pattern.ts"),
            Private "url/pattern-algorithms" => ts("pattern_algorithms.ts"),
            Private "url/private" => ts("private.ts"),
            Private "url/bootstrap" => ts("bootstrap.ts"),
        }
    },
    bootstrap = ["tuki:url/bootstrap"],
}

#[cfg(test)]
mod tests {
    use tuki_core::Tuki;

    fn runtime() -> Tuki {
        Tuki::builder()
            .extension(tuki_webidl::init())
            .extension(super::init())
            .build()
            .unwrap()
    }

    #[tokio::test]
    async fn native_resources_are_collected_and_released_at_teardown() {
        let mut runtime = runtime();

        runtime
            .execute_main(
                r#"
                for (let index = 0; index < 200; index++) {
                    const url = new URL('https://example.test/?x=1');
                    const params = new URLSearchParams('a=1&a=2');
                    const pattern = new URLPattern({ pathname: '/:id(\\d+)' });

                    url.searchParams.append('y', String(index));
                    params.sort();
                    pattern.exec('https://example.test/123');
                }
            "#,
                None,
            )
            .await
            .unwrap();
        runtime.run_gc();
        // LibGC marks immediately and sweeps incrementally. Starting the next
        // collection finishes that pending sweep, including Rust destructors.
        runtime.run_gc();

        assert_eq!(super::ops::LIVE_URLS.get(), 0);
        assert_eq!(super::pattern::LIVE_PATTERNS.get(), 0);

        runtime
            .execute_main(
                r#"
                globalThis.retainedParams = new URL('https://example.test/?a=1').searchParams;
                globalThis.retainedPattern = new URLPattern({ pathname: '/:name' });
            "#,
                None,
            )
            .await
            .unwrap();
        runtime.run_gc();

        assert_eq!(super::ops::LIVE_URLS.get(), 1);
        assert_eq!(super::pattern::LIVE_PATTERNS.get(), 1);

        drop(runtime);

        assert_eq!(super::ops::LIVE_URLS.get(), 0);
        assert_eq!(super::pattern::LIVE_PATTERNS.get(), 0);
    }

    #[tokio::test]
    async fn web_urls_are_independent_and_private_without_node() {
        let mut first = runtime();
        let mut second = runtime();

        first
            .execute_main(
                r#"
                if ('process' in globalThis || 'Buffer' in globalThis) {
                    throw new Error('Unexpected Node globals');
                }

                if (Object.getOwnPropertyDescriptor(URLPattern, 'prototype').writable) {
                    throw new Error('The Web constructor must have a read-only prototype');
                }

                globalThis.url = new URL('https://first.test/?x=1');
                const params = url.searchParams;

                url.search = '?y=2';

                if (params !== url.searchParams || params.get('y') !== '2') {
                    throw new Error('Lost live search parameters');
                }

                for (const name of [
                    'tuki:url/ops',
                    'tuki:url/private',
                    'tuki:url/config',
                    'tuki:url/interfaces',
                    'tuki:url/pattern-algorithms',
                    'node:url',
                ]) {
                    let denied = false;

                    try {
                        await import(name);
                    } catch {
                        denied = true;
                    }

                    if (!denied) {
                        throw new Error(`Unexpected module access: ${name}`);
                    }
                }
            "#,
                None,
            )
            .await
            .unwrap();
        second.execute_main(
            r#"
                if ('url' in globalThis || new URL('https://second.test').hostname !== 'second.test') {
                    throw new Error('Runtime state leaked');
                }

                try {
                    new URL('invalid');
                } catch (error) {
                    if (error.code !== undefined) {
                        throw new Error('Node compatibility leaked into a Web-only runtime');
                    }
                }
            "#,
            None,
        ).await.unwrap();
        first.run_gc();
        second.run_gc();

        let mut minimal = Tuki::new().unwrap();

        minimal.execute_main(
            r#"
                if ('URL' in globalThis || 'URLSearchParams' in globalThis || 'URLPattern' in globalThis) {
                    throw new Error('URL globals leaked into the minimal runtime');
                }
            "#,
            None,
        ).await.unwrap();
    }
}
