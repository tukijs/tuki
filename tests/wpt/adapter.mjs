// Use the official harness's shell environment. This does not emulate a browser global.
// `test` holds a module URL, or the source of a test and the scripts it loads, which run
// as one classic script.
export async function runWpt(test, expectedFailures) {
    globalThis.self = globalThis;
    globalThis.GLOBAL = {
        isWindow: () => false,
        isWorker: () => false,
        isShadowRealm: () => false,
    };

    if (test.allVariants) {
        // An empty filter executes every corpus row once, including every subset
        // named by the upstream include/exclude variants.
        globalThis.location = { search: '' };
    }

    if (Object.keys(test.fixtures ?? {}).length) {
        // This is a test fixture loader, not a Fetch implementation. Only the
        // manifest's verified local resources can be read, even on networked hosts.
        globalThis.fetch = async (name) => {
            if (!Object.hasOwn(test.fixtures, name)) {
                throw new Error(`WPT requested an unpinned fixture: ${name}`);
            }

            const text = test.fixtures[name];

            return {
                json: async () => JSON.parse(text),
                text: async () => text,
            };
        };
    }

    // Some tests create objects of interfaces that the runtime lacks while they load. Empty
    // classes let them load, and the subtests that use these interfaces are expected to fail.
    for (const name of test.placeholders) {
        if (!(name in globalThis)) globalThis[name] = { [name]: class {} }[name];
    }
    await import('./vendor/resources/testharness.js');
    setup({ explicit_done: true });

    // A browser keeps a test page open until the harness completes. Timers that do not keep
    // the runtime alive, such as those of AbortSignal.timeout(), need the same guarantee.
    const keepAlive = setInterval(() => {}, 1000);
    add_completion_callback(() => clearInterval(keepAlive));

    const results = [];
    add_result_callback((result) => {
        results.push({ name: result.name, status: result.status, message: result.message });
    });
    add_completion_callback((tests, status) => {
        if (status.status !== 0)
            throw new Error(`WPT harness status ${status.status}: ${status.message}`);
        if (tests.length !== results.length || !results.length)
            throw new Error('Incomplete WPT results');
        console.log('@@TUKI_TEST@@' + JSON.stringify({ type: 'start', count: results.length }));

        const seen = new Set();

        for (let index = 0; index < results.length; index++) {
            const result = results[index];

            const expectation = expectedFailures[result.name];

            const reason = expectation?.reason;
            if (reason) seen.add(result.name);

            const passed = result.status === 0;
            // FAIL and PRECONDITION_FAILED, which tests report for unsupported optional
            // features, can match an expectation. TIMEOUT and NOTRUN remain failures.
            const expectedStatus = result.status === 1 || result.status === 4;
            const outcome =
                reason &&
                (passed || (expectedStatus && result.message.includes(expectation.includes)))
                    ? passed
                        ? 'xpass'
                        : 'xfail'
                    : passed
                      ? 'pass'
                      : 'fail';
            console.log(
                '@@TUKI_TEST@@' +
                    JSON.stringify({
                        type: 'result',
                        id: index,
                        name: result.name,
                        status: outcome,
                        reason,
                        error: result.message ?? undefined,
                    }),
            );
        }
        if (Object.keys(expectedFailures).some((name) => !seen.has(name)))
            throw new Error('Stale WPT expectation did not match a test');
        console.log(
            '@@TUKI_TEST@@' +
                JSON.stringify({ type: 'complete', count: tests.length, selected: tests.length }),
        );
        closePage();
    });
    if (test.classicScript !== undefined) {
        // Indirect eval runs sloppy-mode code in the global scope, as a classic script does.
        (0, eval)(test.classicScript);
    } else {
        await import(test.module);
    }

    done();
}

const strictDirective = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use strict\1/;

// Browsers share top-level declarations between classic scripts. Indirect eval keeps
// lexical declarations, and every declaration of a strict script, local to that eval, so
// helpers from META scripts would be invisible to the test. Tuki has no global script
// evaluator, so the scripts run as one program, as Deno's WPT runner does. The program uses
// the test file's strictness.
function scriptProgram(scripts) {
    const test = scripts[scripts.length - 1];
    const prologue = strictDirective.test(test) ? "'use strict';\n" : 'void 0;\n';

    return prologue + scripts.join('\n;\n');
}

// The upstream page or worker URL, which tests read to build resource URLs on the local
// WPT server. This is harness metadata, not a Location API: it has no navigation members,
// and the runtime's fetch() does not resolve relative URLs against it.
function locationRecord(href) {
    const url = new URL(href);

    return Object.freeze({
        href: url.href,
        origin: url.origin,
        protocol: url.protocol,
        host: url.host,
        hostname: url.hostname,
        port: url.port,
        pathname: url.pathname,
        search: url.search,
        hash: url.hash,
        toString() {
            return url.href;
        },
    });
}

// The globals the upstream wrappers define before loading testharness.js. Comprehensive
// measurement never installs API substitutes.
function installEnvironment(location, worker) {
    if (!('self' in globalThis)) globalThis.self = globalThis;

    globalThis.GLOBAL = {
        isWindow: () => false,
        isWorker: () => worker,
        isShadowRealm: () => false,
    };
    globalThis.location = locationRecord(location);
}

function subtestRecord(result) {
    return { name: result.name, status: result.status, message: result.message ?? null };
}

function createReporter() {
    const results = [];

    return {
        result(record) {
            results.push(record);
            console.log('@@TUKI_WPT_SUBTEST@@' + JSON.stringify(record));
        },
        complete(status, message, count) {
            console.log('@@TUKI_WPT_STATUS@@' + JSON.stringify({ status, message }));
            console.log('@@TUKI_TEST@@' + JSON.stringify({ type: 'start', count }));

            for (let index = 0; index < results.length; index++) {
                const result = results[index];

                console.log(
                    '@@TUKI_TEST@@' +
                        JSON.stringify({
                            type: 'result',
                            id: index,
                            name: result.name,
                            status: result.status === 0 ? 'pass' : 'fail',
                        }),
                );
            }

            console.log(
                '@@TUKI_TEST@@' +
                    JSON.stringify({ type: 'complete', count, selected: results.length }),
            );
        },
    };
}

// A browser keeps a test page open until the harness completes. Timers that do not keep
// the runtime alive, such as those of AbortSignal.timeout(), need the same guarantee.
function keepAlive() {
    const timer = setInterval(() => {}, 1000);

    return () => clearInterval(timer);
}

// A browser closes the page once the harness completes. Referenced resources that a
// test leaves open, such as message ports with listeners, would keep the runtime alive.
function closePage() {
    setTimeout(() => {
        // Console output can be queued on asynchronous stdio streams. An explicit
        // exit would discard pending writes, including the completion record.
        // Empty writes wait behind the existing queue without adding output.
        process.stdout.write('', (error) => {
            if (error) throw error;
            process.stderr.write('', (error) => {
                if (error) throw error;
                process.exit();
            });
        });
    }, 0);
}

// Comprehensive measurement of a window or jsshell variant. Upstream .any.js sources run
// on the main thread in an explicitly reported standalone shell projection.
export async function runWptComprehensive({ harnessSource, scripts, location }) {
    installEnvironment(location, false);
    (0, eval)(harnessSource);
    setup({ explicit_done: true });

    const reporter = createReporter();
    const release = keepAlive();

    add_result_callback((result) => reporter.result(subtestRecord(result)));
    add_completion_callback((tests, status) => {
        release();
        reporter.complete(status.status, status.message ?? null, tests.length);
        closePage();
    });

    try {
        (0, eval)(scriptProgram(scripts));
        done();
    } catch (error) {
        release();
        console.log('@@TUKI_WPT_SETUP@@' + JSON.stringify({ name: error?.name }));
        throw error;
    }
}

// Runs inside a dedicated worker. The upstream wrapper loads each script with
// importScripts(), which Tuki lacks, so the scripts run as one program as on the main
// thread. testharness.js cannot detect a DedicatedWorkerGlobalScope either, so results
// are forwarded with postMessage() instead of the harness's own worker protocol.
function workerProjection({ harnessSource, program, location }) {
    installEnvironment(location, true);
    (0, eval)(harnessSource);
    setup({ explicit_done: true });

    const timer = setInterval(() => {}, 1000);

    add_result_callback((result) => {
        postMessage({ type: 'result', record: subtestRecord(result) });
    });
    add_completion_callback((tests, status) => {
        clearInterval(timer);
        postMessage({
            type: 'complete',
            status: status.status,
            message: status.message ?? null,
            count: tests.length,
        });
    });

    (0, eval)(program);
    done();
}

// The source of a dedicated worker for an .any.js worker variant.
export function wptWorkerSource({ harnessSource, scripts, location }) {
    const payload = JSON.stringify({ harnessSource, program: scriptProgram(scripts), location });

    return [
        locationRecord,
        installEnvironment,
        subtestRecord,
        `(${workerProjection})(${payload});`,
    ].join('\n');
}

function workerFailure(worker, event) {
    event.preventDefault();
    worker.terminate();

    return new Error(`Uncaught worker error: ${event.message}`);
}

// Comprehensive measurement of an .any.js dedicated worker variant in a native Worker.
export async function runWptWorker({ worker: url, type }) {
    const reporter = createReporter();
    const worker = new Worker(url, { type });

    await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => {
            if (data.type === 'result') {
                reporter.result(data.record);
                return;
            }

            worker.terminate();
            reporter.complete(data.status, data.message, data.count);
            closePage();
            resolve();
        };
        worker.onmessageerror = () => {
            worker.terminate();
            reject(new Error('A worker result could not be deserialized'));
        };
        worker.onerror = (event) => reject(workerFailure(worker, event));
    });
}

// Comprehensive measurement of a .worker.js test, as the upstream .worker.html wrapper
// runs it: the worker loads testharness.js itself, and the main thread collects results
// with fetch_tests_from_worker().
export async function runWptWorkerFile({ harnessSource, worker: url, location }) {
    installEnvironment(location, false);
    (0, eval)(harnessSource);

    const reporter = createReporter();
    const release = keepAlive();
    const worker = new Worker(url);

    add_result_callback((result) => reporter.result(subtestRecord(result)));
    add_completion_callback((tests, status) => {
        release();
        worker.terminate();
        reporter.complete(status.status, status.message ?? null, tests.length);
        closePage();
    });
    fetch_tests_from_worker(worker);
}
