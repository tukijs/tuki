import { reportMetadata } from '@/lib/reports';
import Link from 'next/link';
import { BenchmarkDashboard } from '@/components/benchmark-dashboard';

export const metadata = reportMetadata('benchmarks');

export default function BenchmarksPage() {
    return (
        <main className="site-content">
            <header className="report-header">
                <div>
                    <h1>Benchmarks</h1>
                    <p>
                        Compare Tuki, Node.js, Bun and Deno on the same CI runner. Each report lists
                        the runtime versions, tested commit and workload.
                    </p>
                </div>
            </header>
            <BenchmarkDashboard />
            <Link href="/docs/benchmarks">Benchmark methods, results, and reproduction</Link>
        </main>
    );
}
