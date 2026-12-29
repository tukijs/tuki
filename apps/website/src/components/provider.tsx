'use client';
import SearchDialog from '@/components/search';
import { RootProvider } from 'fumadocs-ui/provider/next';
import { usePathname } from 'next/navigation';
import { type ReactNode } from 'react';

export function Provider({ children }: { children: ReactNode }) {
    const home = usePathname() === '/';

    return (
        <RootProvider theme={{ defaultTheme: home ? 'light' : 'dark' }} search={{ SearchDialog }}>
            {children}
        </RootProvider>
    );
}
