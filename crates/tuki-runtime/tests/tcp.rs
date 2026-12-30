#![cfg(feature = "standard")]

mod support;
use support::Fixture;

#[tokio::test]
async fn tcp_echo_and_context_isolation() {
    let mut runtime = tuki_runtime::builder().build().unwrap();
    Fixture::new()
        .run_entry(
            &mut runtime,
            "tcp.mjs",
            r#"
        import { Server, Client, Socket } from 'tuki:tcp';
        import { AsyncLocalStorage } from 'node:async_hooks';
        const als = new AsyncLocalStorage();
        const server = new Server({
            hostname: '127.0.0.1', port: 0,
            socket: {
                open(socket) {
                    equal(als.getStore(), 'listener');
                    socket.data = [];
                },
                data(socket, bytes) {
                    equal(als.getStore(), 'listener');
                    for (const byte of bytes) socket.data.push(byte);
                },
                end(socket) {
                    socket.end(new Uint8Array(socket.data));
                }
            }
        });
        equal(server.listening, false);
        equal(als.run('listener', () => server.listen()), server);
        equal(server.listening, true);
        assert(server.port > 0);
        const client = new Client({
            hostname: '127.0.0.1', port: server.port,
            socket: {
                open(socket) {
                    equal(als.getStore(), socket.data.id);
                    socket.end(new Uint8Array([socket.data.id]));
                },
                data(socket, bytes) {
                    equal(als.getStore(), socket.data.id);
                    for (const byte of bytes) socket.data.received.push(byte);
                },
                close(socket, error) {
                    if (error) socket.data.reject(error);
                    else socket.data.resolve();
                }
            }
        });
        try {
            await Promise.all(Array.from({length: 32}, (_, id) => als.run(id, async () => {
                const done = Promise.withResolvers();
                const data = { id, received: [], ...done };
                const socket = await client.connect({ data });
                assert(socket instanceof Socket);
                equal(als.getStore(), id);
                await done.promise;
                equal(data.received.length, 1);
                equal(data.received[0], id);
                equal(als.getStore(), id);
            })));
            equal(als.getStore(), undefined);
            equal(server.pendingConnections, 0);
        } finally {
            await server.stop(true);
        }
        equal(server.listening, false);
        let denied = false;
        try { await import('tuki:tcp/private'); } catch { denied = true; }
        assert(denied);
    "#,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn tcp_unreferenced_listener_does_not_keep_runtime_alive() {
    let mut runtime = tuki_runtime::builder().build().unwrap();
    Fixture::new()
        .run_entry(
            &mut runtime,
            "unref.mjs",
            r#"
        import { Server } from 'tuki:tcp';
        const server = new Server({ hostname: '127.0.0.1', port: 0 });
        equal(server.listen(), server);
        server.unref();
    "#,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn tcp_partial_writes_and_pause_resume() {
    let mut runtime = tuki_runtime::builder().build().unwrap();
    Fixture::new()
        .run_entry(
            &mut runtime,
            "pressure.mjs",
            r#"
        import { Server, Client } from 'tuki:tcp';
        const size = 512 * 1024;
        const done = Promise.withResolvers();
        const payload = new Uint8Array(size).fill(42);
        let received = 0;
        let partial = false;
        const server = new Server({
            hostname: '127.0.0.1', port: 0,
            socket: {
                open(socket) {
                    socket.pause();
                    setTimeout(() => socket.resume(), 5);
                },
                data(socket, bytes) {
                    for (const b of bytes) equal(b, 42);
                    received += bytes.length;
                },
                end(socket) {
                    equal(received, size);
                    socket.end('ok');
                },
                error(socket, error) { done.reject(error); }
            }
        });
        equal(server.listen(), server);
        let offset = 0;
        function send(socket) {
            const count = socket.write(payload.subarray(offset));
            offset += count;
            if (offset < size) partial = true;
            else socket.end();
        }
        const client = new Client({
            hostname: '127.0.0.1', port: server.port,
            socket: {
                open: send, drain: send,
                close(socket, error) {
                    if (error) done.reject(error);
                    else done.resolve();
                }
            }
        });
        try {
            await client.connect();
            await done.promise;
            assert(partial);
            equal(received, size);
        } finally { await server.stop(true); }
    "#,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn tcp_listen_is_synchronous_and_reports_bind_errors_immediately() {
    let mut runtime = tuki_runtime::builder().build().unwrap();
    Fixture::new()
        .run_entry(
            &mut runtime,
            "listen.mjs",
            r#"
        import { listen, Server } from 'tuki:tcp';
        const server = listen({ hostname: '127.0.0.1', port: 0 });
        try {
            assert(server instanceof Server);
            equal(server.listening, true);
            assert(server.port > 0);
            const other = new Server({ hostname: '127.0.0.1', port: server.port });
            let failed = false;
            try { other.listen(); } catch { failed = true; }
            assert(failed);
            equal(other.listening, false);
        } finally { await server.stop(true); }
    "#,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn tcp_end_copies_pending_bytes_from_a_sliced_fixed_view() {
    let mut runtime = tuki_runtime::builder().build().unwrap();
    Fixture::new()
        .run_entry(
            &mut runtime,
            "end-copy.mjs",
            r#"
        import { Server, Client } from 'tuki:tcp';
        const size = 256 * 1024;
        const done = Promise.withResolvers();
        const payload = new Uint8Array(size + 4).subarray(2, size + 2);
        payload.fill(37);
        Object.defineProperty(payload, Symbol.iterator, {
            get() { throw new Error('iterated the TCP payload'); },
        });
        let received = 0;
        const server = new Server({
            hostname: '127.0.0.1', port: 0,
            socket: {
                data(_socket, bytes) {
                    for (const byte of bytes) equal(byte, 37);
                    received += bytes.length;
                },
                end() {
                    equal(received, size);
                    done.resolve();
                },
                error(_socket, error) { done.reject(error); },
            },
        });
        server.listen();
        const client = new Client({
            hostname: '127.0.0.1', port: server.port,
            socket: {
                open(socket) {
                    socket.end(payload);
                    payload.fill(91);
                },
                error(_socket, error) { done.reject(error); },
            },
        });
        await client.connect();
        try {
            await done.promise;
        } finally {
            await server.stop(true);
        }
    "#,
        )
        .await
        .unwrap();
}
