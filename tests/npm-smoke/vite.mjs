import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, createServer, version } from 'vite';

const root = await mkdtemp(join(tmpdir(), 'tuki-vite-'));
const options = { root, configFile: false, logLevel: 'silent' };
const marker = 'tuki-vite-route';

async function get(origin, path) {
    const response = await fetch(origin + path);
    if (response.status !== 200) throw new Error(`${path} returned ${response.status}`);
    return response.text();
}

try {
    await writeFile(join(root, 'index.html'), '<script type="module" src="/main.js"></script>');
    await writeFile(join(root, 'main.js'), `document.body.textContent = "${marker}";`);

    const server = await createServer({
        ...options,
        server: { host: '127.0.0.1', port: 0 },
    });
    try {
        await server.listen();
        const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
        const html = await get(origin, '/');
        const script = await get(origin, '/main.js');
        if (
            !html.includes('/@vite/client') ||
            !html.includes('/main.js') ||
            !script.includes(marker)
        )
            throw new Error('Missing Vite client or entry module');
        console.log(JSON.stringify({ name: 'vite dev', version, routes: ['/', '/main.js'] }));
    } finally {
        await server.close();
    }

    await build(options);
    const html = await readFile(join(root, 'dist', 'index.html'), 'utf8');
    const asset = html.match(/src="\/(assets\/[^"]+\.js)"/)?.[1];
    if (!asset || !(await readFile(join(root, 'dist', asset), 'utf8')).includes(marker))
        throw new Error('Missing bundled entry module');
    console.log(JSON.stringify({ name: 'vite build', version, marker }));
} finally {
    await rm(root, { recursive: true, force: true });
}
