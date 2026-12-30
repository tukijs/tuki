#![cfg(feature = "fetch")]

#[tokio::test]
async fn fetch_bootstrap_defers_unused_dependencies() {
    const EVENTS: &str = "tuki:events/algorithms";
    const CONVERSIONS: &str = "tuki:webidl/conversions";
    const URL_HELPERS: &str = "tuki:url/private";
    const MIME: &str = "tuki:fetch/mime";

    let mut runtime = tuki_runtime::builder().build().unwrap();
    for module in [EVENTS, CONVERSIONS, URL_HELPERS, MIME] {
        assert!(!runtime.builtin_declared(module), "{module}");
    }

    runtime
        .execute_main(
            r#"
            const stream = new EventSource('http://127.0.0.1:9/events');
            try {
                const onmessage = () => {};
                stream.onmessage = onmessage;
                if (stream.onmessage !== onmessage) throw new Error('Missing event handler');
            } finally {
                stream.close();
            }
            "#,
            None,
        )
        .await
        .unwrap();
    assert!(runtime.builtin_declared(EVENTS));
    assert!(runtime.builtin_declared(CONVERSIONS));
    assert!(!runtime.builtin_declared(URL_HELPERS));
    assert!(!runtime.builtin_declared(MIME));

    runtime
        .execute_main(
            r#"
            const request = new Request('https://example.com');
            if (request.url !== 'https://example.com/') throw new Error('Wrong request URL');
            "#,
            None,
        )
        .await
        .unwrap();
    assert!(runtime.builtin_declared(URL_HELPERS));
}
