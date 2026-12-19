import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execute, parseProtocol } from '../runner/execute.mjs';
import { root } from '../runner/runtimes.mjs';
import { wptWorkerSource } from '../wpt/adapter.mjs';
import { hash, wptRunnableEnvironment, wptVariantEnvironment } from './inventory.mjs';
import { fetchWptResource, wptOrigin } from './wpt-server.mjs';

const webApiNames = new Set([
    'Blob',
    'File',
    'Fetch',
    'fetch',
    'Request',
    'Response',
    'Headers',
    'FormData',
    'WebSocket',
    'ReadableStream',
    'WritableStream',
    'TransformStream',
    'CompressionStream',
    'DecompressionStream',
    'PerformanceObserver',
    'performance',
    'MessageChannel',
    'MessagePort',
    'EventSource',
    'WebTransport',
    'WebAssembly',
    'importScripts',
    'WorkerGlobalScope',
    'DedicatedWorkerGlobalScope',
]);

function missingWebApi(message) {
    const match = /(?:^|ReferenceError: )['"]?(\w+)['"]? is not defined/.exec(message ?? '');
    return match && webApiNames.has(match[1]) ? match[1] : null;
}

export function controlledEnvironment(temporary) {
    // Do not inherit tokens, registry credentials, NODE_OPTIONS, proxies, or host HOME.
    const environment = {
        PATH: process.env.PATH ?? '',
        HOME: temporary,
        USERPROFILE: temporary,
        TMPDIR: temporary,
        TMP: temporary,
        TEMP: temporary,
        LANG: 'C.UTF-8',
        TZ: 'UTC',
        NODE_TEST_DIR: temporary,
    };
    for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC']) {
        if (process.env[key]) environment[key] = process.env[key];
    }
    return environment;
}

export function classifyProcess(output) {
    if (output.failure === 'cancelled') return { status: 'not-executed', reason: 'Run cancelled' };
    if (output.failure === 'timeout')
        return { status: 'timeout', reason: 'Process deadline exceeded' };
    if (
        output.signal ||
        output.code === 101 ||
        /panicked at|----- Native stack trace -----/.test(output.stderr)
    ) {
        return { status: 'crash', reason: 'Process signal or native panic' };
    }
    if (output.failure)
        return { status: 'blocked', reason: 'Process launch or output collection failed' };
    if (
        /ERR_UNKNOWN_BUILTIN_MODULE|ERR_MODULE_NOT_FOUND|Cannot (?:find|resolve) (?:module|package)|Unknown (?:built-in|builtin|module)|(?:module|Module).*(?:not found|not supported)|unrecognized (?:option|argument)|unexpected argument/.test(
            output.stderr,
        )
    ) {
        return {
            status: 'unsupported',
            reason: 'Required module or CLI functionality is unavailable',
        };
    }
    const missing = missingWebApi(output.stderr);
    if (missing)
        return { status: 'unsupported', reason: `Required Web API is unavailable: ${missing}` };
    if (output.code !== 0)
        return { status: 'failed', reason: 'Upstream test process exited unsuccessfully' };
    if (/(?:^|\n)1\.\.0\s*#\s*Skipped|(?:^|\n)#\s*Skipped:/.test(output.stdout)) {
        return {
            status: 'platform-skip',
            reason: 'Upstream helper explicitly skipped this host configuration',
        };
    }
    return { status: 'passed' };
}

// An error while evaluating Node's shared bootstrap helper is not evidence that
// the test's own assertions ran. Only classify known initialization failures
// whose top stack frame is in the shared helper; leave ordinary assertions alone.
export function classifyNodeProcess(output) {
    const outcome = classifyProcess(output);
    // This classifier runs only after the reference has passed on the same host.
    if (outcome.status === 'platform-skip') {
        return { status: 'blocked', reason: 'Tuki skipped a test that passed on reference Node' };
    }
    if (outcome.status !== 'failed') return outcome;
    const lines = output.stderr.split(/\r?\n/);
    const frame = lines.find((line) => /^\s*at\s/.test(line));
    const helper = frame?.match(/[\\/]test[\\/]common[\\/]index\.js:(\d+):\d+/);
    if (!helper || Number(helper[1]) > 200) return outcome;
    const error = lines[0] ?? '';
    if (
        /^(?:TypeError|ReferenceError):/.test(error) &&
        /process\.config|process\.umask|(?:get|set)DefaultAutoSelectFamilyAttemptTimeout|not a function|is not defined|Cannot access property|Cannot read properties/.test(
            error,
        )
    ) {
        return { status: 'blocked', reason: 'Upstream Node common helper could not initialize' };
    }
    return outcome;
}

export function wptOutcome(output) {
    const process = classifyProcess(output);
    const subtests = [];
    for (const line of output.stdout.split(/\r?\n/)) {
        if (!line.startsWith('@@TUKI_WPT_SUBTEST@@')) continue;
        const record = JSON.parse(line.slice('@@TUKI_WPT_SUBTEST@@'.length));
        // PRECONDITION_FAILED (4) reports an unavailable optional feature.
        if (typeof record.name !== 'string' || ![0, 1, 2, 3, 4].includes(record.status)) {
            throw new Error('Invalid WPT subtest record');
        }
        subtests.push({
            name: record.name,
            status:
                record.status === 1 && missingWebApi(record.message)
                    ? 'unsupported'
                    : ['passed', 'failed', 'timeout', 'blocked', 'unsupported'][record.status],
        });
    }
    if (process.status !== 'passed') {
        return { ...process, subtests, subtestsComplete: false };
    }
    const statuses = output.stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith('@@TUKI_WPT_STATUS@@'));
    if (statuses.length !== 1) {
        return {
            status: 'blocked',
            reason: 'Official WPT harness did not complete',
            subtests,
            subtestsComplete: false,
        };
    }
    const harness = JSON.parse(statuses[0].slice('@@TUKI_WPT_STATUS@@'.length));
    if (harness.status !== 0) {
        // A worker that cannot load testharness.js reports its error through the harness.
        const missing = missingWebApi(harness.message);
        if (harness.status === 1 && missing) {
            return {
                status: 'unsupported',
                reason: `Required Web API is unavailable: ${missing}`,
                subtests,
                subtestsComplete: false,
            };
        }
        return {
            status: harness.status === 2 ? 'timeout' : 'blocked',
            reason: 'Official WPT harness reported an error or incomplete registration',
            subtests,
            subtestsComplete: false,
        };
    }
    try {
        const records = parseProtocol(output);
        if (records.length !== subtests.length) throw new Error('WPT result count mismatch');
    } catch {
        return {
            status: 'blocked',
            reason: 'Invalid or missing completion protocol',
            subtests,
            subtestsComplete: false,
        };
    }
    const failureStatus = ['timeout', 'blocked', 'failed', 'unsupported'].find((status) =>
        subtests.some((result) => result.status === status),
    );
    return {
        status: failureStatus ?? 'passed',
        ...(failureStatus
            ? {
                  reason:
                      failureStatus === 'unsupported'
                          ? 'Required API or optional feature is unavailable'
                          : 'Upstream assertions failed',
              }
            : {}),
        subtests,
        subtestsComplete: true,
        assertionsExecuted: true,
    };
}

// Node flags that the Tuki CLI implements with the same behavior.
const equivalentNodeFlags = new Map([
    ['--expose-gc', '--expose-gc'],
    ['--expose_gc', '--expose-gc'],
    ['--no-warnings', '--no-warnings'],
    ['--trace-warnings', '--trace-warnings'],
    ['--no-deprecation', '--no-deprecation'],
    ['--throw-deprecation', '--throw-deprecation'],
    ['--trace-deprecation', '--trace-deprecation'],
    ['--pending-deprecation', '--pending-deprecation'],
    ['--zero-fill-buffers', '--zero-fill-buffers'],
    ['--enable-source-maps', '--enable-source-maps'],
]);
const equivalentNodeValueFlags = new Set([
    '--require',
    '-r',
    '--import',
    '--env-file',
    '--env-file-if-exists',
]);

function nodeFlagBarrier(flag) {
    if (flag === '--expose-internals') {
        return 'Requires Node internal modules exposed by --expose-internals';
    }
    if (/^--(?:permission|allow-|experimental-permission)/.test(flag)) {
        return 'Requires the Node permission model';
    }
    if (/^--no-experimental-/.test(flag)) {
        return 'Disables a feature that Tuki always enables';
    }
    if (/^--inspect/.test(flag)) return 'Requires the Node inspector';

    return 'Required Node or V8 CLI flags have no Tuki equivalent';
}

// Upstream `// Flags:` metadata translated to Tuki arguments. Tuki exposes implemented
// features without Node's experimental switches, so a flag that only enables an
// experimental feature has no counterpart. A missing feature then fails the test.
export function nodeFlagPlan(flags) {
    const runtimeArguments = [];

    for (let index = 0; index < flags.length; index++) {
        const flag = flags[index];
        const [name] = flag.split('=', 1);

        if (equivalentNodeFlags.has(flag)) {
            runtimeArguments.push(equivalentNodeFlags.get(flag));
        } else if (equivalentNodeValueFlags.has(name)) {
            runtimeArguments.push(flag);
            // Node also accepts the value as the next argument.
            if (name === flag && index + 1 < flags.length) runtimeArguments.push(flags[++index]);
        } else if (/^--experimental-[a-z0-9-]+$/.test(flag) && !/permission/.test(flag)) {
            continue;
        } else {
            return { barrier: nodeFlagBarrier(flag) };
        }
    }

    return { runtimeArguments };
}

// `// Env:` metadata, parsed as the upstream test configurations do.
export function nodeEnvironment(metadata) {
    const variables = {};

    for (const pair of (metadata ?? '').trim().split(/\s+/).filter(Boolean)) {
        const separator = pair.indexOf('=');
        if (separator <= 0) throw new Error(`Invalid upstream Env metadata: ${pair}`);
        variables[pair.slice(0, separator)] = pair.slice(separator + 1);
    }

    return variables;
}

// The message and pseudo-tty comparators from Node's test configurations: blank lines
// are ignored, `%(basename)s` names the test file, and `*` matches any text.
export function matchesExpectedOutput(expected, basename, output) {
    const patterns = expected
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => {
            const text = line.trimEnd().replaceAll('%(basename)s', basename);
            const escaped = text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replaceAll('\\*', '.*');

            return new RegExp(`^${escaped}$`);
        });
    const lines = `${output.stdout}${output.stderr}`
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => line.trim() && !line.startsWith('==') && !line.startsWith('**'));

    return (
        lines.length === patterns.length &&
        patterns.every((pattern, index) => pattern.test(lines[index]))
    );
}

export function executionBarrier(entry) {
    if (entry.suite === 'node') {
        if (entry.section === 'internet') return 'Uncontrolled external networking is disabled';
        if (entry.section === 'pseudo-tty' && process.platform === 'win32') {
            return 'Pseudo-terminals are unavailable on Windows';
        }
        return nodeFlagPlan(entry.flags).barrier ?? null;
    }
    if (entry.type !== 'testharness')
        return `Upstream ${entry.type} execution driver is unavailable`;
    return null;
}

// Upstream variants in manifest order. Browser-only variants are reported without running.
export function wptVariants(entry) {
    const variants = entry.variants.length ? entry.variants : [[null, {}]];

    return variants.map(([url, extras]) => {
        const path = url ?? entry.file;
        const index = path.search(/[?#]/);
        const environment = wptVariantEnvironment(path);

        return {
            path,
            search: index < 0 ? '' : path.slice(index),
            environment,
            runnable: wptRunnableEnvironment(environment),
            // testharness.js uses a ten second default and one minute for long tests.
            long: extras?.timeout === 'long',
            scripts: (extras?.script_metadata ?? [])
                .filter(([key]) => key === 'script')
                .map(([, value]) => value),
        };
    });
}

// The URL a browser would load for the variant's test script: the page for window
// variants, or the worker script that the upstream wrapper starts.
function variantUrl(server, entry, variant) {
    const origin = wptOrigin(server, entry.file);
    const page = new URL(`/${variant.path}`, origin);

    if (variant.environment === 'dedicatedworker') {
        page.pathname = page.pathname.replace(/\.any\.worker\.html$/, '.any.worker.js');
    } else if (variant.environment === 'dedicatedworker-module') {
        page.pathname = page.pathname.replace(
            /\.any\.worker-module\.html$/,
            '.any.worker-module.js',
        );
    }

    return page.href;
}

async function variantDriver(entry, variant, context, temporary, harnessSource) {
    const adapter = pathToFileURL(path.join(root, 'tests/wpt/adapter.mjs')).href;
    const server = context.server;
    const location = variantUrl(server, entry, variant);
    const driver = path.join(temporary, 'driver.mjs');
    const call = (name, options) =>
        `import { ${name} } from ${JSON.stringify(adapter)};\nawait ${name}(${JSON.stringify(options)});\n`;

    if (variant.environment === 'dedicatedworker-file') {
        // The worker loads its own scripts, as it does under the upstream wrapper.
        const worker = path.join(temporary, path.posix.basename(entry.file));
        const testUrl = new URL(`/${entry.file}`, location);
        await fs.writeFile(worker, await fetchWptResource(server, testUrl, context.signal));
        await fs.writeFile(
            driver,
            call('runWptWorkerFile', {
                harnessSource,
                worker: pathToFileURL(worker).href,
                location: new URL(`/${variant.path}`, location).href,
            }),
        );
        return driver;
    }

    // META scripts resolve against the page or worker URL. The server applies `.sub.`
    // substitutions and query parameters as it does for a browser.
    const scripts = [];
    for (const script of [...variant.scripts, `/${entry.file}`]) {
        scripts.push(await fetchWptResource(server, new URL(script, location), context.signal));
    }

    if (variant.environment === 'window' || variant.environment === 'jsshell') {
        await fs.writeFile(
            driver,
            call('runWptComprehensive', { harnessSource, scripts, location }),
        );
        return driver;
    }

    const worker = path.join(temporary, 'worker.js');
    await fs.writeFile(worker, wptWorkerSource({ harnessSource, scripts, location }));
    await fs.writeFile(
        driver,
        call('runWptWorker', {
            worker: pathToFileURL(worker).href,
            type: variant.environment === 'dedicatedworker-module' ? 'module' : 'classic',
        }),
    );
    return driver;
}

async function executeWpt(entry, context, temporary, options, logs) {
    if (hash(await fs.readFile(path.join(context.directory, entry.file))) !== entry.sha256) {
        throw new Error('Source changed after inventory');
    }
    const harnessSource = await fs.readFile(
        path.join(context.directory, 'resources/testharness.js'),
        'utf8',
    );
    const results = [];

    for (const variant of wptVariants(entry)) {
        if (context.signal.aborted) return { status: 'not-executed', reason: 'Run cancelled' };
        const label = { search: variant.search, environment: variant.environment };
        if (!variant.runnable) {
            results.push({ ...label, status: 'not-applicable' });
            continue;
        }

        const directory = await fs.mkdtemp(path.join(temporary, 'variant-'));
        const driver = await variantDriver(entry, variant, context, directory, harnessSource);
        const output = await execute(context.runtime.executable, [driver], {
            ...options,
            // Tests reach HTTPS resources through the upstream test CA, as browsers that
            // run WPT trust it. Tuki reads extra trust anchors from this variable, as Node does.
            env: { ...options.env, NODE_EXTRA_CA_CERTS: context.server.caFile },
            cwd: directory,
            timeout: variant.long ? options.timeout * 6 : options.timeout,
        });
        logs.push({ ...label, output });
        results.push({ ...label, ...wptOutcome(output) });
    }

    const executed = results.filter((result) => result.status !== 'not-applicable');
    const failure = executed.find((result) => result.status !== 'passed');
    return {
        status: failure?.status ?? 'passed',
        ...(failure ? { reason: failure.reason ?? 'Upstream assertions failed' } : {}),
        attempted: true,
        assertionsExecuted: executed.some((result) => result.assertionsExecuted),
        subtestsComplete:
            executed.length > 0 && executed.every((result) => result.subtestsComplete),
        subtests: executed.flatMap((result) =>
            (result.subtests ?? []).map((subtest) => ({
                ...subtest,
                variant: `${result.environment}${result.search}`,
            })),
        ),
        variants: results.map(({ search, environment, status }) => ({
            search,
            environment,
            status,
        })),
    };
}

// Benchmark tests use test/common/benchmark.js, or load ../../benchmark directly, to run
// the upstream benchmark scripts with the runtime under test.
export function usesNodeBenchmarks(source) {
    return /\.\.\/common\/benchmark['"]|\.\.\/\.\.\/benchmark\//.test(source);
}

// Native recursive copies avoid a JS filesystem round trip for every fixture.
// APFS and reflink-capable Linux filesystems can share immutable data blocks;
// both copies still have independent writable files. Never use hard links.
export async function copyFixtureTree(source, destination) {
    const args =
        process.platform === 'darwin'
            ? ['-cRP', source, destination]
            : process.platform === 'linux'
              ? ['-RP', '--preserve=mode,timestamps', '--reflink=auto', source, destination]
              : null;
    if (args) {
        const result = await execute('cp', args, { timeout: 1200000 });
        if (!result.failure && !result.signal && result.code === 0) return;
        // Older/non-GNU cp implementations or unsupported clone operations.
        await fs.rm(destination, { recursive: true, force: true });
    }
    await fs.cp(source, destination, {
        recursive: true,
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE,
    });
}

// The pinned Node helper equates crypto availability with its OpenSSL build.
// Adapt only the runtime copy, leaving test assertions and version metadata intact.
export function adaptNodeCommon(source) {
    const gate =
        'const hasCrypto = Boolean(process.versions.openssl) &&\n                  !process.env.NODE_SKIP_CRYPTO;';
    if (source.split(gate).length !== 2) {
        throw new Error('Unrecognized upstream Node crypto capability check');
    }
    // Keep the helper's line numbers stable for bootstrap error classification.
    return source.replace(
        gate,
        () =>
            'const hasCrypto = !process.env.NODE_SKIP_CRYPTO &&\n' +
            "                  (() => { try { return typeof require('node:crypto').createHash === 'function'; } catch { return false; } })();",
    );
}

// A crypto-capable runtime need not have an OpenSSL version. Keep OpenSSL-specific
// helper queries false when the library is absent rather than inventing a version.
export function adaptNodeCryptoHelper(source) {
    const gate = 'if (!common.hasCrypto) return false;';
    if (source.split(gate).length !== 2) {
        throw new Error('Unrecognized upstream Node OpenSSL capability check');
    }
    return source.replace(
        gate,
        'if (!common.hasCrypto || !process.versions.openssl) return false;',
    );
}

export async function adaptNodeFixture(directory) {
    const common = path.join(directory, 'test/common');
    for (const [name, adapt] of [
        ['index.js', adaptNodeCommon],
        ['crypto.js', adaptNodeCryptoHelper],
    ]) {
        const file = path.join(common, name);
        await fs.writeFile(file, adapt(await fs.readFile(file, 'utf8')));
    }
}

export async function executeUpstream(entry, context) {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'tuki-compatibility-'));
    const started = performance.now();
    const logs = [];
    const options = {
        cwd: temporary,
        env: controlledEnvironment(temporary),
        timeout: context.timeout,
        signal: context.signal,
    };

    try {
        if (entry.suite === 'node') {
            // Copy Node's test tree, and the benchmark tree for tests that run upstream
            // benchmarks. Every process gets independent fixtures and common helpers,
            // including __dirname writes and subprocess fixtures.
            const source = await fs.readFile(path.join(context.directory, entry.file), 'utf8');
            const trees = usesNodeBenchmarks(source) ? ['test', 'benchmark'] : ['test'];
            async function prepareTree(name) {
                const work = path.join(temporary, name);
                await fs.mkdir(work);
                for (const tree of trees) {
                    await copyFixtureTree(
                        path.join(context.directory, tree),
                        path.join(work, tree),
                    );
                }
                const file = path.join(work, entry.file);
                if (hash(await fs.readFile(file)) !== entry.sha256) {
                    throw new Error('Source changed after inventory');
                }
                return {
                    file,
                    options: { ...options, cwd: work, env: controlledEnvironment(work) },
                };
            }
            const plan = nodeFlagPlan(entry.flags);
            const variables = nodeEnvironment(entry.environment);
            const comparesOutput = ['message', 'pseudo-tty'].includes(entry.section);
            const expected = comparesOutput
                ? await fs.readFile(
                      path.join(context.directory, entry.file.replace(/\.[^./]+$/, '.out')),
                      'utf8',
                  )
                : null;

            // Run as the upstream test configuration does: flags before the file, Env
            // metadata added to the environment, and pseudo-tty tests under its helper
            // with the optional `.in` file as input.
            async function run(executable, flags, tree) {
                const command = [...flags, tree.file];
                const runOptions = {
                    ...tree.options,
                    env: { ...tree.options.env, ...variables },
                };
                if (entry.section !== 'pseudo-tty') return execute(executable, command, runOptions);

                const helper = path.join(context.directory, 'tools/pseudo-tty.py');
                const input = path.join(context.directory, entry.file.replace(/\.js$/, '.in'));
                const handle = await fs.open(input).catch((error) => {
                    if (error.code === 'ENOENT') return null;
                    throw error;
                });
                try {
                    return await execute('python3', ['-I', helper, executable, ...command], {
                        ...runOptions,
                        stdin: handle?.fd ?? 'ignore',
                    });
                } finally {
                    await handle?.close();
                }
            }

            // Output comparisons ignore the exit status, as upstream does, but process
            // failures such as crashes and timeouts still apply.
            function classify(output, classifier) {
                const outcome = classifier(output);
                if (!comparesOutput || !['passed', 'failed'].includes(outcome.status)) {
                    return outcome;
                }
                return matchesExpectedOutput(expected, path.posix.basename(entry.file), output)
                    ? { status: 'passed' }
                    : { status: 'failed', reason: 'Output differs from the upstream expectation' };
            }

            const referenceTree = await prepareTree('reference');
            const baseline = await run(context.node, entry.flags, referenceTree);
            logs.push({ runtime: 'node', output: baseline });
            const reference = classify(baseline, classifyProcess);
            if (reference.status === 'not-executed') return reference;
            if (reference.status !== 'passed') {
                return {
                    status: reference.status === 'platform-skip' ? 'platform-skip' : 'blocked',
                    reason:
                        reference.status === 'platform-skip'
                            ? reference.reason
                            : 'Pinned Node reference could not validate this test in the selected environment',
                    reference: { status: reference.status },
                    subtestsComplete: false,
                    attempted: false,
                };
            }
            // The reference has finished; release its entire fixture tree before
            // preparing Tuki's independent copy to reduce peak temporary storage.
            await fs.rm(referenceTree.options.cwd, { recursive: true, force: true });
            if (context.signal.aborted) return { status: 'not-executed', reason: 'Run cancelled' };
            const runtimeTree = await prepareTree('runtime');
            await adaptNodeFixture(runtimeTree.options.cwd);
            // The runner already applies Env metadata and translates Flags metadata.
            // Do not let the upstream helper respawn Tuki with untranslated Node flags.
            runtimeTree.options.env.NODE_SKIP_FLAG_CHECK = '1';
            const output = await run(
                context.runtime.executable,
                plan.runtimeArguments,
                runtimeTree,
            );
            logs.push({ runtime: 'tuki', output });
            return {
                ...classify(output, classifyNodeProcess),
                reference: { status: 'passed' },
                attempted: true,
                subtestsComplete: false,
            };
        }

        return await executeWpt(entry, context, temporary, options, logs);
    } finally {
        try {
            if (context.logs) {
                await fs.mkdir(context.logs, { recursive: true });
                await fs.writeFile(
                    path.join(context.logs, `${hash(entry.id)}.json`),
                    JSON.stringify({ id: entry.id, durationMs: performance.now() - started, logs }),
                );
            }
        } finally {
            await fs.rm(temporary, { recursive: true, force: true });
        }
    }
}
