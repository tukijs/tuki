import { ArrowRight } from 'lucide-react';
import Link from 'next/link';
import { InstallCommand, CodeDemo } from '@/components/home-interactive';
import { NextJsIcon, DiscordJsIcon, OxcIcon, TailwindIcon } from '@/components/home-brand-icons';
import { GithubIcon } from '@/components/navigation';
import { headline } from '@/lib/shared';

const packages = [
    { name: 'Next.js', Icon: NextJsIcon, detail: 'Dev, build and start' },
    { name: 'discord.js', Icon: DiscordJsIcon, detail: 'Guild /ping command' },
    { name: 'Oxc', Icon: OxcIcon, detail: 'WASI parser binding' },
    { name: 'Tailwind CSS', Icon: TailwindIcon, detail: 'Oxide candidate scanning via WASI' },
];

export default function HomePage() {
    return (
        <main className="tuki-home">
            <section className="tuki-hero">
                <div className="frame">
                    <h1>
                        {headline[0]} <br />
                        {headline[1]} <br />
                        {headline[2]} <span>{headline[3]}</span>
                    </h1>
                    <p>
                        Run TypeScript files directly, use Node.js APIs and npm packages, or embed
                        Tuki in a Rust application.
                    </p>
                    <div className="tuki-actions">
                        <Link className="tuki-button tuki-primary" href="/docs">
                            Get started <ArrowRight size={18} aria-hidden="true" />
                        </Link>
                        <a className="tuki-button" href="https://github.com/tukijs/tuki">
                            <GithubIcon /> GitHub
                        </a>
                    </div>
                    <div className="himalayas" aria-hidden="true" />
                    <InstallCommand />
                </div>
            </section>
            <div className="frame">
                <CodeDemo />
                <section className="split">
                    <div>
                        <h2>npm compatibility</h2>
                        <p>
                            Tuki loads packages from node_modules. These tests cover specific
                            versions and operations. Check the results for the packages you use.
                        </p>
                        <Link href="/compatibility/npm">Package tests →</Link>
                        <Link href="/docs/node-compat">Node.js APIs →</Link>
                    </div>
                    <ul className="tuki-package-list">
                        {packages.map(({ name, Icon, detail }) => (
                            <li key={name}>
                                <Icon />
                                <strong>{name}</strong>
                                <span>{detail}</span>
                            </li>
                        ))}
                    </ul>
                </section>
                <p className="project">
                    Tuki is experimental. Node.js and Web API support is incomplete. Tuki is not a
                    sandbox for untrusted code.
                </p>
            </div>
        </main>
    );
}
