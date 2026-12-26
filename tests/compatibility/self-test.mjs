import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execute, parseProtocol } from '../runner/execute.mjs';
import { runPool } from '../runner/pool.mjs';
import {
    adaptNodeCommon,
    adaptNodeCryptoHelper,
    classifyProcess,
    classifyNodeProcess,
    controlledEnvironment,
    copyFixtureTree,
    executeUpstream,
    matchesExpectedOutput,
    nodeEnvironment,
    nodeFlagPlan,
    usesNodeBenchmarks,
    wptOutcome,
} from './execute.mjs';
import {
    hash,
    manifestFiles,
    nodeGroup,
    wptRelevance,
    wptVariantEnvironment,
} from './inventory.mjs';
import { selectedForShard, tukiReleaseVersion } from './main.mjs';
import { summarize, finishReport, mergeReports, exportSnapshot } from './report.mjs';
import { prepareWebsite } from './prepare-website.mjs';
import { publicResult } from './public-data.mjs';
import { executableSha256, root } from '../runner/runtimes.mjs';
import { progress } from '../runner/progress.mjs';
import { checkoutSource, command } from './sources.mjs';
import { fetchWptResource, wptOrigin } from './wpt-server.mjs';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'tuki-compatibility-self-'));
const result = (id, status, extra = {}) => ({
    id,
    status,
    suite: 'node',
    file: id,
    group: 'streams',
    applicability: 'applicable',
    ...extra,
});
const report = (results, extra = {}) =>
    finishReport({
        schemaVersion: 1,
        metadata: {
            tuki: { commit: 'a'.repeat(40), version: '0.1.0' },
            build: { configuration: 'release' },
            platform: 'linux',
            architecture: 'x64',
        },
        inventory: { source: { suite: 'node', revision: 'b'.repeat(40) }, digest: 'inventory' },
        generatedAt: '2026-01-01T00:00:00.000Z',
        selection: { shard: '1/1' },
        wallTimeMs: 1,
        resources: { coordinatorPeakRssBytes: 1 },
        results,
        ...extra,
    });

try {
    const totals = summarize([
        result('pass', 'passed'),
        result('xfail', 'expected-failure'),
        result('xpass', 'unexpected-pass'),
        result('missing', 'unsupported', { attempted: true }),
        result('blocked', 'blocked'),
        result('pending', 'not-executed'),
        result('browser', 'not-applicable', { applicability: 'not-applicable' }),
    ]);
    assert.equal(totals.inventory, 7);
    assert.equal(totals.applicable, 6);
    assert.equal(totals.metrics.overallProgress.numerator, 2);
    assert.equal(totals.metrics.overallProgress.denominator, 6);
    assert(Math.abs(totals.metrics.overallProgress.percent - 100 / 3) < 1e-10);
    assert.equal(totals.executed, 4);
    assert.equal(totals.metrics.executedPassRate.percent, 50);
    assert.equal(summarize([]).metrics.overallProgress.percent, null);
    assert.equal(totals.subtests.completeInventory, false);
    assert.throws(() => summarize([result('invalid', 'ignored')]), /Invalid status/);

    const a = report([result('a', 'passed'), result('b', 'not-executed')]);
    const b = report([result('a', 'not-executed'), result('b', 'failed')]);
    assert.deepEqual(mergeReports([a, b]), mergeReports([b, a]));
    assert.equal(mergeReports([a, b]).completeness.execution, 'complete');
    assert.throws(() => mergeReports([{ ...a, schemaVersion: 2 }]), /Unsupported report schema/);
    await assert.rejects(
        exportSnapshot({ ...a, schemaVersion: 2 }, temporary),
        /Unsupported report schema/,
    );
    assert.throws(
        () => mergeReports([a, report([result('a', 'failed'), result('b', 'failed')])]),
        /Overlapping/,
    );
    assert.throws(
        () => mergeReports([a, { ...b, metadata: { otherBuild: true } }]),
        /different builds/,
    );
    assert.throws(() => mergeReports([a, report([result('a', 'passed')])]), /Truncated/);

    const complete = await exportSnapshot(mergeReports([a, b]), temporary);
    const partial = await exportSnapshot(
        report(a.results, { generatedAt: '2026-01-02T00:00:00.000Z' }),
        temporary,
    );
    const catalog = JSON.parse(await fs.readFile(path.join(temporary, 'catalog.json'), 'utf8'));
    assert.equal(catalog.latest[complete.key], complete.snapshotId);
    assert.notEqual(complete.snapshotId, partial.snapshotId);
    assert.equal(catalog.reports.length, 2);
    const changedBinary = await exportSnapshot(
        report(a.results, {
            generatedAt: '2026-01-03T00:00:00.000Z',
            metadata: { ...a.metadata, build: { ...a.metadata.build, binarySha256: 'new binary' } },
        }),
        temporary,
    );
    assert.equal(changedBinary.key, complete.key, 'Binary updates must stay in one history series');
    assert.equal(
        'results' in JSON.parse(await fs.readFile(path.join(temporary, complete.summary), 'utf8')),
        false,
    );

    const publicDirectory = path.join(temporary, 'public');
    await fs.mkdir(publicDirectory);
    await assert.rejects(prepareWebsite(temporary, publicDirectory), /must not overlap/);
    const externalPublic = await fs.mkdtemp(path.join(os.tmpdir(), 'tuki-compatibility-public-'));
    try {
        await fs.writeFile(path.join(temporary, 'private-log.json'), '{"token":"private"}');
        await prepareWebsite(temporary, path.join(externalPublic, 'data'));
        await assert.rejects(fs.access(path.join(externalPublic, 'data/private-log.json')));
        const exportedCatalog = JSON.parse(
            await fs.readFile(path.join(externalPublic, 'data/catalog.json'), 'utf8'),
        );
        assert.equal(exportedCatalog.reports.length, 3);
    } finally {
        await fs.rm(externalPublic, { recursive: true, force: true });
    }
    const safe = publicResult(
        result('safe', 'failed', {
            output: { stderr: 'credential' },
            command: ['private'],
            subtests: [{ name: `${os.homedir()}/secret/file`, status: 'failed', error: 'private' }],
        }),
    );
    assert.equal(safe.output, undefined);
    assert.equal(safe.command, undefined);
    assert.equal(safe.subtests[0].error, undefined);
    assert(!safe.subtests[0].name.includes(os.homedir()));

    const manifest = {
        items: {
            testharness: {
                streams: {
                    'missing.any.js': [
                        'sha',
                        [null, {}],
                        ['/streams/missing.any.worker.html?x', {}],
                    ],
                },
            },
            reftest: { css: { 'render.html': ['sha', [null, {}, []]] } },
            support: { resources: { 'helper.js': ['sha', []] } },
        },
    };
    assert.equal(manifestFiles(manifest).length, 2);
    assert.equal(manifestFiles(manifest)[1].variants.length, 2);
    assert.equal(wptRelevance('streams/missing.any.js', 'testharness').applicability, 'applicable');
    assert.equal(wptRelevance('css/render.html', 'reftest').applicability, 'not-applicable');
    assert.equal(
        wptRelevance('future-standard/test.any.js', 'testharness', [
            ['future-standard/test.any.worker.html', {}],
        ]).applicability,
        'review',
    );
    for (const [file, variants] of [
        ['streams/document.html', []],
        ['streams/shared.any.js', [['streams/shared.any.sharedworker.html', {}]]],
        ['streams/service.any.js', [['streams/service.any.serviceworker.html', {}]]],
    ]) {
        assert.deepEqual(wptRelevance(file, 'testharness', variants), {
            group: 'Streams',
            applicability: 'not-applicable',
            reason: 'Upstream metadata requires an HTML document or a browser-only worker',
        });
    }
    assert.equal(
        wptRelevance('infrastructure/server/test.any.js', 'testharness').applicability,
        'not-applicable',
    );
    assert.equal(wptVariantEnvironment('streams/a.any.html?x=1'), 'window');
    assert.equal(wptVariantEnvironment('streams/a.any.worker.html'), 'dedicatedworker');
    assert.equal(
        wptVariantEnvironment('streams/a.any.worker-module.html'),
        'dedicatedworker-module',
    );
    assert.equal(wptVariantEnvironment('streams/a.worker.html'), 'dedicatedworker-file');
    assert.equal(wptVariantEnvironment('streams/a.any.shadowrealm.html'), 'browser');
    const languageFiles = [
        ['third_party/test262/test/language/expressions/await.js', 'test262'],
        ['third_party/test262/harness/assert.js', 'test262'],
        ['other/test.js', 'test262'],
        ['js/builtins/Array.prototype.join-order.html', 'testharness'],
        ['bigint/example.any.js', 'testharness'],
    ];
    const languageResults = languageFiles.map(([file, type]) => {
        const relevance = wptRelevance(file, type);
        assert.equal(relevance.group, 'ECMAScript');
        assert.equal(relevance.applicability, 'not-applicable');
        assert.match(relevance.reason, /LibJS/);
        return result(file, 'not-applicable', { suite: 'wpt', ...relevance });
    });
    for (const file of ['wasm/jsapi/example.any.js', 'WebAssembly/example.any.js']) {
        assert.deepEqual(wptRelevance(file, 'testharness'), {
            group: 'WebAssembly',
            applicability: 'applicable',
        });
    }
    assert.equal(wptRelevance('streams/render.html', 'reftest').applicability, 'not-applicable');
    const webTotals = summarize([
        ...languageResults,
        result('streams/pass.any.js', 'passed', { suite: 'wpt' }),
        result('fetch/blocked.any.js', 'blocked', { suite: 'wpt' }),
        result('webtransport/missing.any.js', 'unsupported', { suite: 'wpt', attempted: true }),
    ]);
    assert.equal(webTotals.inventory, languageResults.length + 3);
    assert.equal(webTotals.counts['not-applicable'], languageResults.length);
    assert.equal(webTotals.metrics.overallProgress.denominator, 3);
    assert.equal(webTotals.metrics.overallProgress.numerator, 1);
    for (let index = 0; index < 100; index++) {
        assert.equal(
            [0, 1, 2].filter((shard) => selectedForShard(String(index), shard, 3)).length,
            1,
        );
    }

    // Exercise the actual sparse acquisition against a local Git remote.
    const remote = path.join(temporary, 'git-source');
    const sparse = path.join(temporary, 'git-sparse');
    await command('git', ['init', remote]);
    await command('git', ['config', 'uploadpack.allowFilter', 'true'], { cwd: remote });
    for (const relative of [
        'test/parallel/test.js',
        'tools/test.py',
        'src/node_version.h',
        'LICENSE',
        'deps/unused',
    ]) {
        const filename = path.join(remote, relative);
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, relative);
    }
    await command('git', ['add', '.'], { cwd: remote });
    await command(
        'git',
        [
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            'commit',
            '-m',
            'fixture',
        ],
        { cwd: remote },
    );
    const revision = await command('git', ['rev-parse', 'HEAD'], { cwd: remote });
    await checkoutSource(
        { suite: 'node', repository: pathToFileURL(remote).href, revision },
        sparse,
    );
    assert.equal(
        await fs.readFile(path.join(sparse, 'test/parallel/test.js'), 'utf8'),
        'test/parallel/test.js',
    );
    await assert.rejects(fs.access(path.join(sparse, 'deps/unused')), { code: 'ENOENT' });
    assert((await command('git', ['ls-files'], { cwd: sparse })).includes('deps/unused'));
    assert.equal(
        await command('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: sparse }),
        '',
    );

    let progressOutput = '';
    const meter = progress('fixtures', 2, {
        isTTY: true,
        write(value) {
            progressOutput += value;
        },
    });
    meter.advance();
    meter.advance();
    meter.finish();
    assert(progressOutput.includes('0/2'));
    assert(progressOutput.includes('2/2'));
    assert(progressOutput.endsWith('\n'));
    let nonTTY = '';
    const logMeter = progress('fixtures', 2, {
        write(value) {
            nonTTY += value;
        },
    });
    logMeter.advance();
    logMeter.advance();
    logMeter.finish();
    assert(nonTTY.startsWith('fixtures: 0/2\n'));
    assert(nonTTY.endsWith('fixtures: 2/2\n'));
    assert(!nonTTY.includes('\x1b'));

    // Copy-on-write or regular copies must both preserve fixture independence.
    const copySource = path.join(temporary, 'copy-source');
    const copyDestination = path.join(temporary, 'copy-destination');
    await fs.mkdir(copySource);
    await fs.writeFile(path.join(copySource, 'data'), 'original');
    if (process.platform !== 'win32') {
        await fs.symlink('data', path.join(copySource, 'relative-link'));
    }
    await copyFixtureTree(copySource, copyDestination);
    if (process.platform !== 'win32') {
        assert.equal(await fs.readlink(path.join(copyDestination, 'relative-link')), 'data');
        await fs.writeFile(path.join(copyDestination, 'relative-link'), 'changed');
    } else {
        await fs.writeFile(path.join(copyDestination, 'data'), 'changed');
    }
    assert.equal(await fs.readFile(path.join(copySource, 'data'), 'utf8'), 'original');

    const environment = controlledEnvironment(temporary);
    const sourceDirectory = path.join(temporary, 'source');
    await fs.mkdir(path.join(sourceDirectory, 'test/parallel'), { recursive: true });
    const commonSource =
        'const hasCrypto = Boolean(process.versions.openssl) &&\n                  !process.env.NODE_SKIP_CRYPTO;\nmodule.exports = hasCrypto;\n';
    const commonPath = path.join(sourceDirectory, 'test/common/index.js');
    await fs.mkdir(path.dirname(commonPath), { recursive: true });
    await fs.writeFile(commonPath, commonSource);
    const cryptoSource =
        'function hasOpenSSL() { if (!common.hasCrypto) return false; return Boolean(process.versions.openssl.match(/\\d+/)); }\nmodule.exports = hasOpenSSL;\n';
    const cryptoPath = path.join(sourceDirectory, 'test/common/crypto.js');
    await fs.writeFile(cryptoPath, cryptoSource);
    const opensslCapability = new Function(
        'common',
        'process',
        'module',
        adaptNodeCryptoHelper(cryptoSource),
    );
    for (const [versions, expected] of [
        [{}, false],
        [{ openssl: '3.0.0' }, true],
    ]) {
        const module = {};
        opensslCapability({ hasCrypto: true }, { versions }, module);
        assert.equal(module.exports(), expected);
    }
    const adapted = adaptNodeCommon(commonSource);
    assert.equal(adapted.split('\n').length, commonSource.split('\n').length);
    const capability = new Function('require', 'process', 'module', adapted);
    for (const [env, requireCrypto, expected] of [
        [{}, () => ({ createHash() {} }), true],
        [{ NODE_SKIP_CRYPTO: '1' }, () => ({ createHash() {} }), false],
        [
            {},
            () => {
                throw new Error('missing');
            },
            false,
        ],
    ]) {
        const module = {};
        capability(requireCrypto, { versions: {}, env }, module);
        assert.equal(module.exports, expected);
    }
    assert.throws(() => adaptNodeCommon('unknown helper'), /Unrecognized upstream/);
    const fixtureSource = [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const marker = path.join(__dirname, 'mutation');",
        "if (fs.existsSync(marker)) throw new Error('Contaminated fixture');",
        "fs.writeFileSync(marker, 'changed');",
    ].join('\n');
    const fixtureFile = 'test/parallel/test-isolation.js';
    await fs.writeFile(path.join(sourceDirectory, fixtureFile), fixtureSource);
    const isolated = await executeUpstream(
        {
            suite: 'node',
            id: 'isolation',
            file: fixtureFile,
            flags: [],
            sha256: hash(fixtureSource),
        },
        {
            directory: sourceDirectory,
            node: process.execPath,
            runtime: { executable: process.execPath },
            timeout: 5000,
            signal: new AbortController().signal,
        },
    );
    assert.equal(
        isolated.status,
        'passed',
        'Reference mutations must not reach the runtime fixture',
    );
    await assert.rejects(fs.access(path.join(sourceDirectory, 'test/parallel/mutation')), {
        code: 'ENOENT',
    });
    assert.equal(
        await executableSha256(path.join(sourceDirectory, fixtureFile)),
        hash(fixtureSource),
    );
    assert.equal(await fs.readFile(commonPath, 'utf8'), commonSource);
    assert.equal(await fs.readFile(cryptoPath, 'utf8'), cryptoSource);

    // Fetch scripts from a real TLS HTTP/2-only server, including query strings.
    const tlsFixtures = path.join(root, 'crates/tuki-runtime/tests/tls-fixtures');
    const [key, cert, ca] = await Promise.all(
        ['server-key.pem', 'server.pem', 'ca.pem'].map((file) =>
            fs.readFile(path.join(tlsFixtures, file)),
        ),
    );
    const h2 = http2.createSecureServer({ key, cert });
    h2.on('stream', (stream, headers) => {
        stream.on('error', () => {});
        if (headers[':path'] === '/slow') return;
        const missing = headers[':path'] === '/missing';
        stream.respond({ ':status': missing ? 404 : 200 });
        stream.end(headers[':path']);
    });
    await new Promise((resolve, reject) => {
        h2.once('error', reject);
        h2.listen(0, '127.0.0.1', resolve);
    });
    const sessions = new Set();
    h2.on('session', (session) => {
        sessions.add(session);
        session.on('close', () => sessions.delete(session));
    });
    try {
        const server = { host: '127.0.0.1', ports: { h2: [h2.address().port] }, ca };
        const origin = wptOrigin(server, 'script.h2.any.js');
        assert.equal(await fetchWptResource(server, origin + '/script?x=1'), '/script?x=1');
        await assert.rejects(fetchWptResource(server, origin + '/missing'), /returned 404/);
        const abort = new AbortController();
        const pending = fetchWptResource(server, origin + '/slow', abort.signal);
        abort.abort();
        await assert.rejects(pending, { name: 'AbortError' });
        await assert.rejects(fetchWptResource(server, origin + '/slow', abort.signal), {
            name: 'AbortError',
        });
    } finally {
        for (const session of sessions) session.destroy();
        await new Promise((resolve) => h2.close(resolve));
    }
    const pathExecutable = path.join(
        temporary,
        process.platform === 'win32' ? 'report-hash-probe.exe' : 'report-hash-probe',
    );
    await fs.writeFile(pathExecutable, 'executable fixture', { mode: 0o755 });
    const originalPath = process.env.PATH;
    try {
        process.env.PATH = temporary;
        assert.equal(await executableSha256('report-hash-probe'), hash('executable fixture'));
    } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
    }

    const wptDriver = path.join(temporary, 'wpt-driver.mjs');
    const adapter = pathToFileURL(path.join(root, 'tests/wpt/adapter.mjs')).href;
    const harnessSource = await fs.readFile(
        path.join(root, 'tests/wpt/vendor/resources/testharness.js'),
        'utf8',
    );
    // A corked stream models queued pipe writes that cannot complete until after
    // the adapter's scheduled page close. Both report paths must wait for stdio.
    const corkOutput = [
        'process.stdout.cork();',
        'process.stderr.cork();',
        "console.error('queued diagnostic');",
    ];
    const releaseOutput = `add_completion_callback(() => setTimeout(() => {
        process.stdout.uncork();
        process.stderr.uncork();
    }, 20));`;
    const curatedDriver = path.join(temporary, 'wpt-curated-driver.mjs');
    await fs.writeFile(
        curatedDriver,
        [
            `import { runWpt } from ${JSON.stringify(adapter)};`,
            ...corkOutput,
            `await runWpt(${JSON.stringify({
                classicScript: `test(() => assert_true(true), 'queued result');\n${releaseOutput}`,
                placeholders: [],
            })}, {});`,
        ].join('\n'),
    );
    const curatedOutput = await execute(process.execPath, [curatedDriver], { timeout: 5000 });
    assert.equal(curatedOutput.code, 0);
    assert.deepEqual(parseProtocol(curatedOutput), [
        { type: 'result', id: 0, name: 'queued result', status: 'pass' },
    ]);
    assert.match(curatedOutput.stderr, /queued diagnostic/);

    await fs.writeFile(
        wptDriver,
        [
            `import { runWptComprehensive } from ${JSON.stringify(adapter)};`,
            ...corkOutput,
            'delete globalThis.fetch;',
            'delete globalThis.Blob;',
            'delete globalThis.File;',
            `await runWptComprehensive(${JSON.stringify({
                harnessSource,
                location: 'http://web-platform.test:8000/self-test/driver.any.html',
                scripts: [
                    "test(() => assert_true('fetch' in globalThis), 'Missing Fetch must not pass');",
                    "test(() => assert_false('Blob' in globalThis), 'No Blob placeholder');",
                    "test(() => assert_false('File' in globalThis), 'No File placeholder');",
                    "test(() => assert_implements_optional(false, 'Optional feature absent'), 'Optional precondition');",
                    "test(() => { throw new ReferenceError('WebAssembly is not defined'); }, 'Missing WebAssembly');",
                    "test(() => { throw new ReferenceError('userVariable is not defined'); }, 'Ordinary missing variable');",
                    releaseOutput,
                ],
            })});`,
        ].join('\n'),
    );
    const wptOutput = await execute(process.execPath, [wptDriver], { timeout: 5000 });
    assert.match(wptOutput.stderr, /queued diagnostic/);
    const wptResult = wptOutcome(wptOutput);
    assert.equal(wptResult.status, 'failed');
    assert.equal(wptResult.subtests.filter((test) => test.status === 'passed').length, 2);
    assert.equal(wptResult.subtests.filter((test) => test.status === 'unsupported').length, 2);
    assert.equal(wptResult.subtests.filter((test) => test.status === 'failed').length, 2);
    assert.equal(wptResult.subtestsComplete, true);
    assert.equal(nodeGroup('test/parallel/test-async-local-storage-bind.js'), 'async hooks');
    assert.equal(usesNodeBenchmarks("const runBenchmark = require('../common/benchmark');"), true);
    assert.equal(usesNodeBenchmarks("const CLI = require('../../benchmark/_cli.js');"), true);
    assert.equal(usesNodeBenchmarks("require('../common'); // benchmark of os.cpus()"), false);
    assert.deepEqual(nodeFlagPlan(['--experimental-vm-modules', '--require', 'setup.js']), {
        runtimeArguments: ['--require', 'setup.js'],
    });
    assert.match(nodeFlagPlan(['--expose-internals']).barrier, /internals/);
    assert.ok(nodeFlagPlan(['--experimental-permission']).barrier);
    assert.deepEqual(nodeEnvironment(' NODE_DEBUG=net  FORCE_COLOR=0 '), {
        NODE_DEBUG: 'net',
        FORCE_COLOR: '0',
    });
    assert.throws(() => nodeEnvironment('INVALID'), /Invalid upstream Env metadata/);
    const expectedOutput = 'before\n\n%(basename)s:*\n    at *\n';
    assert.equal(nodeGroup('test/parallel/test-buffer-alloc.js'), 'buffer');
    assert.equal(nodeGroup('test/parallel/test-http-buffer-sanity.js'), 'http, https and http2');
    assert.equal(nodeGroup('test/parallel/test-fs-cp-async-buffer.js'), 'filesystem');
    assert.equal(nodeGroup('test/parallel/test-console-table.js'), 'console');
    assert.equal(nodeGroup('test/parallel/test-path-resolve.js'), 'path');
    assert.equal(
        nodeGroup('test/parallel/test-module-hooks-resolve-require-resolve-paths.js'),
        'module loading',
    );
    assert.equal(nodeGroup('test/benchmark/test-benchmark-os.js'), 'os');
    assert.equal(nodeGroup('test/parallel/test-make-buffer.js'), 'other runtime behavior');
    assert.equal(
        matchesExpectedOutput(expectedOutput, 'message.js', {
            stdout: 'before\n',
            stderr: 'message.js:3\n    at main (message.js:3:1)\n',
        }),
        true,
    );
    assert.equal(
        matchesExpectedOutput(expectedOutput, 'message.js', {
            stdout: 'before\nextra\n',
            stderr: 'message.js:3\n    at main (message.js:3:1)\n',
        }),
        false,
    );
    assert.throws(
        () =>
            wptOutcome({
                code: 0,
                stderr: '',
                stdout: '@@TUKI_WPT_SUBTEST@@{"name":"invalid","status":5}\n',
            }),
        /Invalid WPT subtest record/,
    );

    const npmRaw = path.join(temporary, 'npm-raw.json');
    const companionFile = path.join(temporary, 'companion.json');
    const npmFile = path.join(temporary, 'npm.json');
    const binaryHash = 'c'.repeat(64);
    await fs.writeFile(
        npmRaw,
        JSON.stringify({
            options: { mode: 'npm' },
            runtime: { name: 'tuki', binarySha256: binaryHash },
            results: [
                {
                    id: 'npm/smoke.mjs',
                    status: 'xfail',
                    records: [{ name: 'package check', status: 'fail' }],
                },
            ],
        }),
    );
    await fs.writeFile(
        companionFile,
        JSON.stringify({
            ...a,
            metadata: {
                ...a.metadata,
                harnessCommit: 'd'.repeat(40),
                build: { binarySha256: binaryHash },
            },
        }),
    );
    const imported = await execute(process.execPath, [
        path.join(root, 'tests/compatibility/import-npm.mjs'),
        npmRaw,
        companionFile,
        npmFile,
    ]);
    assert.equal(imported.code, 0, imported.stderr);
    const npm = JSON.parse(await fs.readFile(npmFile, 'utf8'));
    assert.equal(npm.totals.counts['expected-failure'], 1);
    assert.equal(npm.totals.metrics.overallProgress.numerator, 0);
    assert.equal(environment.GITHUB_TOKEN, undefined);
    assert.equal(environment.NODE_OPTIONS, undefined);
    assert.equal(environment.HOME, temporary);
    assert.equal(
        classifyProcess({ code: 1, stderr: 'Error: ERR_UNKNOWN_BUILTIN_MODULE: assert' }).status,
        'unsupported',
    );
    assert.equal(
        classifyProcess({ code: 1, stderr: 'AssertionError: API differs' }).status,
        'failed',
    );
    assert.equal(tukiReleaseVersion({ tuki: '0.1.0', node: '24.24.0' }), '0.1.0');
    assert.throws(() => tukiReleaseVersion({ node: '24.24.0' }), /Tuki release version/);
    const bootstrapError = {
        code: 1,
        stderr: 'TypeError: Cannot access property "variables" on undefined object "process.config"\n    at file:///tmp/runtime/test/common/index.js:37:33\n    at file:///tmp/runtime/test/parallel/test-example.js:3:23',
    };
    assert.equal(classifyNodeProcess(bootstrapError).status, 'blocked');
    const skipped = { code: 0, stderr: '', stdout: '1..0 # Skipped: missing crypto\n' };
    assert.equal(classifyProcess(skipped).status, 'platform-skip');
    assert.equal(classifyNodeProcess(skipped).status, 'blocked');
    assert.equal(
        classifyNodeProcess({
            ...bootstrapError,
            stderr: 'AssertionError: API differs\n    at file:///tmp/runtime/test/common/index.js:410:9',
        }).status,
        'failed',
    );
    assert.equal(
        classifyNodeProcess({
            ...bootstrapError,
            stderr: 'TypeError: process.config is undefined\n    at file:///tmp/runtime/test/parallel/test-example.js:10:1',
        }).status,
        'failed',
    );
    assert.equal(wptOutcome({ code: 0, stdout: '', stderr: '' }).status, 'blocked');

    const failure = await execute(process.execPath, [
        '-e',
        'throw new Error("expected assertion");',
    ]);
    assert.equal(classifyProcess(failure).status, 'failed');
    const timeout = await execute(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
        timeout: 100,
    });
    assert.equal(classifyProcess(timeout).status, 'timeout');
    const crash = await execute(process.execPath, ['-e', 'process.abort();'], {
        cwd: temporary,
        env: environment,
    });
    assert.equal(classifyProcess(crash).status, 'crash');
    const controller = new AbortController();
    const pending = execute(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
        signal: controller.signal,
    });
    controller.abort();
    assert.equal((await pending).failure, 'cancelled');

    let active = 0;
    let maximum = 0;
    await runPool([1, 2, 3, 4], 2, async () => {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
    });
    assert.equal(maximum, 2);
    console.log(
        'PASS compatibility inventory, scoring, merging, snapshots, isolation, failures, cancellation, and bounded execution',
    );
} finally {
    await fs.rm(temporary, { recursive: true, force: true });
}
