import { Navigation } from '@/components/navigation';
import type { Metadata } from 'next';
import { Provider } from '@/components/provider';
import { appDescription, appName } from '@/lib/shared';
import './global.css';

// Next.js does not add the base path to icon URLs in metadata.
const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';

export const metadata: Metadata = {
    title: {
        default: `${appName} | ${appDescription}`,
        template: `%s | ${appName}`,
    },
    description: appDescription,
    icons: {
        icon: [
            {
                url: `${basePath}/favicon.ico`,
                type: 'image/x-icon',
                sizes: '16x16 32x32 48x48 64x64',
            },
            { url: `${basePath}/icon.png`, type: 'image/png', sizes: '256x256' },
            { url: `${basePath}/lamp.svg`, type: 'image/svg+xml', sizes: 'any' },
        ],
        apple: { url: `${basePath}/apple-icon.png`, sizes: '180x180' },
    },
    // Link previews need absolute image URLs, which require the site origin.
    ...(process.env.NEXT_PUBLIC_SITE_URL
        ? {
              metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL),
              openGraph: {
                  siteName: appName,
                  images: [{ url: '/og/image.png', width: 1200, height: 630, alt: appDescription }],
              },
              twitter: {
                  card: 'summary_large_image',
                  images: ['/og/image.png'],
              },
          }
        : {}),
};

export default function Layout({ children }: LayoutProps<'/'>) {
    return (
        <html lang="en" suppressHydrationWarning>
            <body className="flex flex-col min-h-screen">
                <Provider>
                    <Navigation />
                    {children}
                </Provider>
            </body>
        </html>
    );
}
