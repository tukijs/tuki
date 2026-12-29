import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const website = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(website, 'out');
const required = [
    '/',
    '/docs',
    '/compatibility',
    '/compatibility/web',
    '/compatibility/node',
    '/compatibility/npm',
    '/benchmarks',
];
const failures = new Set();
const socialImages = new Set(['/og/image.png']);
const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';

async function exists(filename) {
    try {
        return (await fs.stat(filename)).isFile();
    } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        return false;
    }
}

async function resolves(url) {
    const pathname = decodeURIComponent(new URL(url, 'https://static.invalid').pathname);
    const base = path.join(output, pathname);
    return (
        (await exists(base)) ||
        (await exists(`${base}.html`)) ||
        (await exists(path.join(base, 'index.html')))
    );
}

for (const url of required) {
    if (!(await resolves(url))) failures.add(`Missing required route: ${url}`);
}

let pages = 0;
async function visit(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.name === '_next') continue;
        const filename = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            await visit(filename);
        } else if (entry.name === 'image.png') {
            // Local builds without a site URL omit social metadata but still export the images.
            const route = path.relative(output, filename).split(path.sep).join('/');
            if (route.startsWith('og/')) socialImages.add(`/${route}`);
        } else if (entry.name.endsWith('.html')) {
            pages++;
            const source = await fs.readFile(filename, 'utf8');
            for (const match of source.matchAll(/<meta property="og:image" content="([^"]+)"/g)) {
                const url = new URL(match[1]);
                const pathname = decodeURIComponent(url.pathname);
                if (basePath && !pathname.startsWith(`${basePath}/`)) {
                    failures.add(
                        `${path.relative(output, filename)}: missing image base path: ${pathname}`,
                    );
                    continue;
                }
                socialImages.add(basePath ? pathname.slice(basePath.length) : pathname);
            }
            // A preconnect hint targets an origin, not an exported file or page.
            const linkedSource = source.replace(/<link\b[^>]*\brel="preconnect"[^>]*>/g, '');
            for (const match of linkedSource.matchAll(/href="(\/[^"#?]*)/g)) {
                if (match[1].startsWith('//')) continue;
                const href = match[1];
                if (basePath && href !== basePath && !href.startsWith(`${basePath}/`)) {
                    failures.add(`${path.relative(output, filename)}: missing base path: ${href}`);
                    continue;
                }
                if (!(await resolves(basePath ? href.slice(basePath.length) || '/' : href)))
                    failures.add(`${path.relative(output, filename)}: ${match[1]}`);
            }
        }
    }
}
await visit(output);
for (const image of socialImages) {
    const filename = path.join(output, image);
    if (!(await exists(filename))) {
        failures.add(`Missing social image: ${image}`);
        continue;
    }
    const bytes = await fs.readFile(filename);
    if (
        bytes.length < 24 ||
        bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
        bytes.readUInt32BE(16) !== 1200 ||
        bytes.readUInt32BE(20) !== 630
    ) {
        failures.add(`Invalid 1200×630 PNG social image: ${image}`);
        continue;
    }

    const background = await sharp(bytes)
        .extract({ left: 0, top: 0, width: 1, height: 1 })
        .ensureAlpha()
        .raw()
        .toBuffer();
    if (background.some((channel) => channel < 230)) {
        failures.add(`Expected a light background for ${image}`);
    }
}
for (const installer of ['install.sh', 'install.ps1']) {
    const exported = path.join(output, installer);
    const original = path.resolve(website, '../../scripts', installer);
    if (!(await exists(exported))) {
        failures.add(`Missing installer: /${installer}`);
    } else if (!(await fs.readFile(exported)).equals(await fs.readFile(original))) {
        failures.add(`Installer differs from source: /${installer}`);
    }
}
// Check the rendered homepage, excluding the serialized React payload.
const homepage = (await fs.readFile(path.join(output, 'index.html'), 'utf8'))
    .split('</main>')[0]
    .replaceAll('<!-- -->', '');
const catalog = JSON.parse(
    await fs.readFile(path.join(output, 'compatibility-data/catalog.json'), 'utf8'),
);
if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.reports)) {
    failures.add('Invalid static compatibility catalog');
} else {
    for (const suite of ['node', 'wpt']) {
        const latest = catalog.reports.findLast(
            (report) => report.suite === suite && catalog.latest[report.key] === report.snapshotId,
        );
        const progress = latest?.totals.metrics.overallProgress;
        if (!progress?.denominator) continue;

        const percent = ((progress.numerator / progress.denominator) * 100).toFixed(2);
        if (!homepage.includes(`${percent}%`)) {
            failures.add(`Missing homepage progress for ${suite}: ${percent}%`);
        }
    }
}
const benchmarks = JSON.parse(
    await fs.readFile(path.join(output, 'benchmark-data/catalog.json'), 'utf8'),
);
if (benchmarks.schemaVersion !== 1 || !Array.isArray(benchmarks.datasets)) {
    failures.add('Invalid static benchmark catalog');
} else {
    for (const dataset of benchmarks.datasets) {
        if (!dataset.operations?.length) failures.add(`Empty benchmark dataset: ${dataset.id}`);
        for (const operation of dataset.operations ?? []) {
            const homepageChart =
                dataset.id === 'http-release-native-default-wrk' &&
                operation.metric === 'successfulRps' &&
                operation.connections === 100 &&
                operation.values.some((value) => value.runtime === 'tuki');
            for (const value of operation.values) {
                if (!Number.isFinite(value.median) || value.count < 1) {
                    failures.add(`Invalid benchmark samples: ${dataset.id}/${operation.id}`);
                } else if (
                    homepageChart &&
                    !homepage.includes(Math.round(value.median).toLocaleString('en-US'))
                ) {
                    failures.add(`Missing homepage HTTP throughput for ${value.runtime}`);
                }
            }
        }
    }
}
if (failures.size) throw new Error([...failures].sort().join('\n'));
console.log(
    `Validated ${pages} static HTML pages, internal links, required routes, ${socialImages.size} social images, installers, compatibility data, and benchmark samples`,
);
