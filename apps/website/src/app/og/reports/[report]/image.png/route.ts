import { createOgImage } from '@/lib/og-image';
import { reports } from '@/lib/reports';

export const revalidate = false;

export function generateStaticParams() {
    return Object.keys(reports).map((report) => ({ report }));
}

export async function GET(
    _request: Request,
    { params }: RouteContext<'/og/reports/[report]/image.png'>,
) {
    const { report } = await params;
    const { title, description } = reports[report as keyof typeof reports];
    return createOgImage({ section: 'Reports', title, description });
}
