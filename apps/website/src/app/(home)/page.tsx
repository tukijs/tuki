import {
    ArrowRight,
    Box,
    Bug,
    Check,
    CodeXml,
    Globe,
    Layers,
    Network,
    Package,
    ShieldCheck,
    X,
    Zap,
} from 'lucide-react';
import Link from 'next/link';
import { InstallCommand, CodeDemo, CopyButton } from '@/components/home-interactive';
import { NextJsIcon, DiscordJsIcon, OxcIcon, TailwindIcon } from '@/components/home-brand-icons';
import { ScriptWindow } from '@/components/home-code';
import { HomeReports } from '@/components/home-reports';
import { headline } from '@/lib/shared';

const highlights = [
    {
        name: 'Embeddable',
        Icon: Zap,
        detail: 'Run Tuki inside a Rust app',
        href: '/docs/roll-your-own-runtime',
    },
    {
        name: 'Node.js APIs',
        Icon: Layers,
        detail: 'Node.js modules and npm',
        href: '/docs/node-compat',
    },
    {
        name: 'Opt-in permissions',
        Icon: ShieldCheck,
        detail: 'Limit file and network access',
        href: '/docs/permissions',
    },
    { name: 'TypeScript', Icon: CodeXml, detail: 'Run .ts files directly', href: '/docs/modules' },
];

const features = [
    { name: 'Web APIs', Icon: Globe, detail: 'Fetch, Streams and WebSocket', href: '/docs/fetch' },
    {
        name: 'Workers',
        Icon: Network,
        detail: 'Web Workers and Node.js threads',
        href: '/docs/workers',
    },
    {
        name: 'WebAssembly',
        Icon: Box,
        detail: 'Wasm modules and WASI Preview 1',
        href: '/docs/wasm',
    },
    { name: 'Node-API', Icon: Package, detail: 'Load native addons', href: '/docs/native-addons' },
    {
        name: 'Debugger',
        Icon: Bug,
        detail: 'Debug with Firefox DevTools',
        href: '/docs/debugging',
    },
    {
        name: 'Standalone builds',
        Icon: Box,
        detail: 'Ship a single executable',
        href: '/docs/compile',
    },
];

const packages = [
    { name: 'Next.js', Icon: NextJsIcon, detail: 'Dev, build and start' },
    { name: 'discord.js', Icon: DiscordJsIcon, detail: 'Guild /ping command' },
    { name: 'Oxc', Icon: OxcIcon, detail: 'WASI parser binding' },
    { name: 'Tailwind CSS', Icon: TailwindIcon, detail: 'Oxide via WASI' },
];

function FeatureList({ items }: { items: typeof features }) {
    return (
        <ul className="tuki-features">
            {items.map(({ name, Icon, detail, href }) => (
                <li key={name}>
                    <Link href={href}>
                        <Icon aria-hidden="true" />
                        <strong>{name}</strong>
                        <span>{detail}</span>
                    </Link>
                </li>
            ))}
        </ul>
    );
}

const permissionCommand = 'tuki --allow-read=./data report.ts';

const accessChecks = [
    { operation: 'Read', resource: './data/sales.csv', allowed: true },
    { operation: 'Write', resource: './data/report.json', allowed: false },
    { operation: 'Connect to', resource: 'api.example.com:443', allowed: false },
];

function Permissions() {
    return (
        <section className="split tuki-permissions">
            <div>
                <h2>Control what scripts can access.</h2>
                <p>
                    Tuki runs unrestricted by default. Opt in to limit file access, network
                    connections and environment variables for a script and its dependencies.
                </p>
                <Link className="tuki-more" href="/docs/permissions">
                    Explore permissions <ArrowRight />
                </Link>
            </div>
            <div className="tuki-policy">
                <div className="tuki-command">
                    <span className="tuki-prompt" aria-hidden="true">
                        $
                    </span>
                    <code tabIndex={0} aria-label="Run with scoped read access">
                        {permissionCommand}
                    </code>
                    <CopyButton value={permissionCommand} />
                </div>
                <ul>
                    {accessChecks.map(({ operation, resource, allowed }) => (
                        <li key={operation}>
                            <span>
                                {operation} <code>{resource}</code>
                            </span>
                            <strong>
                                {allowed ? <Check aria-hidden="true" /> : <X aria-hidden="true" />}
                                {allowed ? 'Allowed' : 'Not granted'}
                            </strong>
                        </li>
                    ))}
                </ul>
                <p>Tuki's permissions are experimental. They do not sandbox untrusted code.</p>
            </div>
        </section>
    );
}

function ScriptPreview() {
    return (
        <div className="tuki-preview">
            <ScriptWindow file="example.ts">
                {`const greet = (name: string) =>
  \`Hello, \${name}!\`;

console.log(greet('Tuki'));`}
            </ScriptWindow>
            <div className="tuki-window tuki-shell">
                <div className="tuki-titlebar">
                    <i />
                    <i />
                    <i />
                </div>
                <pre>
                    $ tuki example.ts{'\n'}
                    Hello, Tuki!{'\n'}$ tuki -p <span>"6 * 7"</span>
                    {'\n'}
                    42{'\n'}$ <span className="tuki-cursor" />
                </pre>
            </div>
        </div>
    );
}

export default function HomePage() {
    return (
        <main className="frame tuki-home">
            <section className="tuki-hero">
                <div>
                    <h1>
                        {headline[0]} <br />
                        {headline[1]} <br />
                        {headline[2]}
                    </h1>
                    <p>
                        Run TypeScript files directly, start an HTTP server, or embed Tuki in a Rust
                        application. Use familiar Web APIs and load packages from npm.
                    </p>
                    <div className="tuki-actions">
                        <Link className="tuki-button" href="/docs/installation">
                            Get started
                        </Link>
                        <Link className="tuki-button tuki-secondary" href="/docs">
                            Read the docs
                        </Link>
                        <InstallCommand />
                    </div>
                </div>
                <ScriptPreview />
            </section>
            <FeatureList items={highlights} />
            <section className="split">
                <div>
                    <h2>
                        From scripts to
                        <br />
                        embedded runtimes.
                    </h2>
                    <p>
                        Choose which APIs to include in your runtime and expose your own Rust
                        functions to JavaScript.
                    </p>
                    <Link className="tuki-more" href="/docs/extensions">
                        Explore the runtime <ArrowRight />
                    </Link>
                </div>
                <FeatureList items={features} />
            </section>
            <HomeReports />
            <section className="split">
                <div>
                    <h2>npm compatibility</h2>
                    <p>
                        Tuki loads packages from <code>node_modules</code>. Smoke tests check
                        specific operations against pinned package versions.
                    </p>
                    <Link className="tuki-more" href="/compatibility/npm">
                        Package tests <ArrowRight />
                    </Link>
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
            <CodeDemo />
            <Permissions />
        </main>
    );
}
