import { reportMetadata, suites } from '@/lib/reports';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CompatibilityDashboard } from '@/components/compatibility-dashboard';

export function generateStaticParams() {
    return Object.keys(suites).map((suite) => ({ suite }));
}

export async function generateMetadata({
    params,
}: PageProps<'/compatibility/[suite]'>): Promise<Metadata> {
    const { suite } = await params;
    if (!(suite in suites)) notFound();
    return reportMetadata(suite as keyof typeof suites);
}

export default async function CompatibilitySuitePage({
    params,
}: PageProps<'/compatibility/[suite]'>) {
    const { suite } = await params;
    if (!(suite in suites)) notFound();
    const selected = suites[suite as keyof typeof suites];
    return (
        <main className="site-content compatibility-content">
            <header className="report-header">
                <div>
                    <h1>{selected.title}</h1>
                    <p>{selected.description}</p>
                </div>
            </header>
            <CompatibilityDashboard suite={selected.suite} />
        </main>
    );
}
