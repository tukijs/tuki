import { createOgImage } from '@/lib/og-image';

export const revalidate = false;

export function GET() {
    return createOgImage({});
}
