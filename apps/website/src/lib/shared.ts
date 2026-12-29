import { createGetUrl } from 'fumadocs-core/source';

export const appName = 'Tuki';
export const headline = [
    'A lightweight JavaScript',
    'and TypeScript runtime',
    'built on LibJS',
] as const;
export const appDescription = headline.join(' ');
export const docsRoute = '/docs';
export const docsImageRoute = '/og/docs';

export const gitConfig = {
    user: 'tukijs',
    repo: 'tuki',
    branch: 'main',
};

const getImageUrl = createGetUrl(docsImageRoute);

export function getPageImageUrl(page: { slugs: string[]; locale?: string }) {
    const segments = [...page.slugs, 'image.png'];

    return { segments, url: getImageUrl(segments, page.locale) };
}
