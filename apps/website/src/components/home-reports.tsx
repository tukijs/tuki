import { readFile } from 'node:fs/promises';
import { ArrowRight } from 'lucide-react';
import Link from 'next/link';
import type { BenchmarkCatalog } from '@/lib/benchmarks';
import type { Catalog } from '@/lib/compatibility';
import { ScriptWindow } from './home-code';

const runtimeNames: Record<string, string> = {
    bun: 'Bun',
    deno: 'Deno',
    node: 'Node.js',
    tuki: 'Tuki',
};

function Benchmark({ datasets }: BenchmarkCatalog) {
    const dataset = datasets.find((entry) => entry.id === 'http-release-native-default-wrk');
    const throughput = dataset?.operations.find(
        (entry) => entry.metric === 'successfulRps' && entry.connections === 100,
    );

    const values = throughput?.values ?? [];
    const measured = dataset && values.some((value) => value.runtime === 'tuki');
    const maximum = Math.max(1, ...values.map((value) => value.median));

    return (
        <section className="split tuki-performance">
            <div className="tuki-benchmark">
                <ScriptWindow file="server.ts">
                    {`import { serve } from 'tuki:http';

serve({
  fetch: () => new Response('Hello World'),
});`}
                </ScriptWindow>
                {measured ? (
                    <figure className="tuki-window tuki-bars">
                        <figcaption>Median requests per second</figcaption>
                        {values.map(({ runtime, median }) => (
                            <div
                                key={runtime}
                                className={runtime === 'tuki' ? 'tuki-result' : undefined}
                            >
                                {runtimeNames[runtime]}
                                <span style={{ width: `${(median / maximum) * 100}%` }} />
                                {Math.round(median).toLocaleString('en-US')}
                            </div>
                        ))}
                    </figure>
                ) : (
                    <div className="tuki-window tuki-response">
                        <pre>{'$ curl http://127.0.0.1:3000/\nHello World'}</pre>
                    </div>
                )}
            </div>
            <div>
                <h2>HTTP throughput</h2>
                {measured ? (
                    <>
                        <p>
                            Each server returns the same 11-byte body. The chart shows the median of{' '}
                            {dataset.rounds} runs with 100 persistent connections from{' '}
                            <code>wrk</code> on the same host.
                            {values.some((value) => value.clientLimited) &&
                                ' The load generator limited some results.'}
                        </p>
                        <small tabIndex={0}>
                            {dataset.binaries.tuki.version ?? dataset.tukiCommit?.slice(0, 12)} ·{' '}
                            {dataset.platform} · {dataset.recordedAt?.slice(0, 10)}
                        </small>
                    </>
                ) : (
                    <p>
                        The HTTP benchmark measures how many requests each runtime can serve per
                        second at different connection counts. No measurements are available in this
                        build.
                    </p>
                )}
                <Link className="tuki-more" href="/benchmarks">
                    See benchmarks <ArrowRight />
                </Link>
            </div>
        </section>
    );
}

function Compatibility({ reports, latest }: Catalog) {
    const suites = [
        { name: 'Node.js', suite: 'node', href: '/compatibility/node' },
        { name: 'Web Platform Tests', suite: 'wpt', href: '/compatibility/web' },
    ];

    return (
        <section className="split">
            <div>
                <h2>Compatibility</h2>
                <p>
                    Tuki is experimental. Node.js and Web API support is incomplete. These
                    percentages count passing files out of all applicable tests, including blocked
                    and unrun files.
                </p>
                <Link className="tuki-more" href="/compatibility">
                    Explore test results <ArrowRight />
                </Link>
            </div>
            <div className="tuki-scores">
                {suites.map(({ name, suite, href }) => {
                    const snapshot = reports.findLast(
                        (entry) => entry.suite === suite && latest[entry.key] === entry.snapshotId,
                    );
                    const progress = snapshot?.totals.metrics.overallProgress;

                    return (
                        <Link key={suite} href={href}>
                            <strong>{name}</strong>
                            {snapshot && progress && progress.percent !== null ? (
                                <>
                                    <b>{progress.percent.toFixed(2)}%</b>
                                    <span>
                                        {progress.numerator.toLocaleString('en-US')} of{' '}
                                        {progress.denominator.toLocaleString('en-US')} files passed
                                    </span>
                                    <small>
                                        {snapshot.platform} {snapshot.architecture} ·{' '}
                                        {snapshot.generatedAt.slice(0, 10)}
                                    </small>
                                </>
                            ) : (
                                <span>No results available</span>
                            )}
                        </Link>
                    );
                })}
            </div>
        </section>
    );
}

export async function HomeReports() {
    // Render only the summary at build time to avoid sending the full catalogs to visitors.
    const [compatibility, benchmarks] = await Promise.all([
        readFile('public/compatibility-data/catalog.json', 'utf8'),
        readFile('public/benchmark-data/catalog.json', 'utf8'),
    ]);
    const catalog: Catalog = JSON.parse(compatibility);
    const measurements: BenchmarkCatalog = JSON.parse(benchmarks);

    return (
        <>
            <Benchmark {...measurements} />
            <Compatibility {...catalog} />
        </>
    );
}
