import { source } from '@/lib/source';
import {
    DocsBody,
    DocsDescription,
    DocsPage,
    DocsTitle,
    MarkdownCopyButton,
    ViewOptionsPopover,
} from 'fumadocs-ui/layouts/docs/page';
import { notFound } from 'next/navigation';
import { getMDXComponents } from '@/components/mdx';
import type { Metadata } from 'next';
import { createRelativeLink } from 'fumadocs-ui/mdx';
import { appName, getPageImageUrl, gitConfig } from '@/lib/shared';

export default async function Page(props: PageProps<'/docs/[[...slug]]'>) {
    const params = await props.params;
    const page = source.getPage(params.slug);
    if (!page) notFound();

    const { body: MDX, toc } = await page.data.load();
    const markdownUrl = `/llms.mdx${page.url}.md`;

    return (
        <DocsPage toc={toc} full={page.data.full}>
            <DocsTitle className="tuki-doc-title">{page.data.title}</DocsTitle>
            <DocsDescription className="tuki-doc-description mb-0">
                {page.data.description}
            </DocsDescription>
            <div className="tuki-doc-actions">
                <MarkdownCopyButton markdownUrl={markdownUrl} />
                <ViewOptionsPopover
                    markdownUrl={markdownUrl}
                    githubUrl={`https://github.com/${gitConfig.user}/${gitConfig.repo}/blob/${gitConfig.branch}/apps/website/content/docs/${encodeURI(page.path)}`}
                />
            </div>
            <DocsBody className="tuki-doc-body">
                <MDX
                    components={getMDXComponents({
                        // this allows you to link to other pages with relative file paths
                        a: createRelativeLink(source, page),
                    })}
                />
            </DocsBody>
        </DocsPage>
    );
}

export async function generateStaticParams() {
    return source.generateParams();
}

export async function generateMetadata(props: PageProps<'/docs/[[...slug]]'>): Promise<Metadata> {
    const params = await props.params;
    const page = source.getPage(params.slug);
    if (!page) notFound();

    return {
        title: page.data.title,
        description: page.data.description,
        ...(process.env.NEXT_PUBLIC_SITE_URL
            ? {
                  openGraph: {
                      siteName: appName,
                      title: page.data.title,
                      description: page.data.description,
                      images: [
                          {
                              url: getPageImageUrl(page).url,
                              width: 1200,
                              height: 630,
                              alt: page.data.title,
                          },
                      ],
                  },
                  twitter: {
                      card: 'summary_large_image',
                      title: page.data.title,
                      description: page.data.description,
                      images: [getPageImageUrl(page).url],
                  },
              }
            : {}),
    };
}
