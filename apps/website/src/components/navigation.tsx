'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Fragment, useRef, useState } from 'react';
import { ThemeSwitch } from 'fumadocs-ui/layouts/shared/slots/theme-switch';
import { useSearchContext } from 'fumadocs-ui/contexts/search';

const repository = 'https://github.com/tukijs/tuki';

const links = [
    ['Docs', '/docs'],
    ['Compatibility', '/compatibility'],
    ['Benchmarks', '/benchmarks'],
    ['Releases ↗', repository + '/releases'],
];

export function Wordmark({ onClick }: { onClick?: () => void }) {
    return (
        <Link className="tuki-wordmark" href="/" onClick={onClick}>
            <Image
                src={(process.env.NEXT_PUBLIC_BASE_PATH || '') + '/lamp.svg'}
                width={32}
                height={32}
                alt=""
                unoptimized
            />
            Tuki
        </Link>
    );
}

export function GithubIcon() {
    return (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.3c-3.3.7-4-1.4-4-1.4-.6-1.4-1.4-1.8-1.4-1.8-1.1-.8.1-.8.1-.8 1.2.1 1.9 1.3 1.9 1.3 1.1 1.9 2.8 1.4 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.3.5-2.4 1.3-3.2-.1-.3-.6-1.5.1-3.2 0 0 1-.3 3.3 1.2a11 11 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.7 1.7.2 2.9.1 3.2.8.8 1.3 1.9 1.3 3.2 0 4.7-2.8 5.7-5.5 6 .4.4.8 1.1.8 2.2v3.4c0 .3.2.7.8.6A12 12 0 0 0 12 .3Z" />
        </svg>
    );
}

export function Navigation() {
    const pathname = usePathname();
    const { setOpenSearch, hotKey } = useSearchContext();
    const [open, setOpen] = useState(false);
    const menuToggle = useRef<HTMLButtonElement>(null);

    return (
        <header
            className="masthead"
            data-home={pathname === '/'}
            onKeyDown={(event) => {
                if (event.key === 'Escape' && open) {
                    setOpen(false);
                    menuToggle.current?.focus();
                }
            }}
        >
            <div className="frame">
                <Wordmark onClick={() => setOpen(false)} />
                <button
                    ref={menuToggle}
                    type="button"
                    className="menu-toggle"
                    aria-label={open ? 'Close menu' : 'Open menu'}
                    aria-expanded={open}
                    aria-controls="primary"
                    onClick={() => setOpen(!open)}
                >
                    <svg
                        width="24"
                        height="24"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        aria-hidden="true"
                    >
                        {open ? (
                            <path d="m6 6 12 12M18 6 6 18" />
                        ) : (
                            <path d="M4 6h16M4 12h16M4 18h16" />
                        )}
                    </svg>
                </button>
                <div className="masthead-menu" id="primary" data-open={open}>
                    <nav aria-label="Main">
                        {links.map(([name, href]) => (
                            <Link
                                key={href}
                                href={href}
                                onClick={() => setOpen(false)}
                                data-active={pathname.startsWith(href)}
                            >
                                {name}
                            </Link>
                        ))}
                    </nav>
                    <button
                        type="button"
                        className="find"
                        aria-label="Search documentation"
                        onClick={() => {
                            if (open) menuToggle.current?.focus();
                            setOpen(false);
                            setOpenSearch(true);
                        }}
                    >
                        <svg
                            width="18"
                            height="18"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            aria-hidden="true"
                        >
                            <circle cx="10" cy="10" r="7" />
                            <path d="m16 16 6 6" />
                        </svg>
                        <span>Search docs</span>
                        <kbd>
                            {hotKey.map(({ display }, index) => (
                                <Fragment key={index}>{display}</Fragment>
                            ))}
                        </kbd>
                    </button>
                    <a href={repository} className="masthead-github" aria-label="GitHub">
                        <GithubIcon />
                        <span>GitHub</span>
                    </a>
                    <div className="masthead-theme">
                        <span className="masthead-theme-label">Appearance</span>
                        <ThemeSwitch mode="light-dark-system" />
                    </div>
                    {pathname === '/' && (
                        <Link
                            className="tuki-button"
                            href="/docs/installation"
                            onClick={() => setOpen(false)}
                        >
                            Get started
                        </Link>
                    )}
                </div>
            </div>
        </header>
    );
}
