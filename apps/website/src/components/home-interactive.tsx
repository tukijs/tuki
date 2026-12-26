'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';

function CopyButton({ value }: { value: string }) {
    const [status, setStatus] = useState('Copy');
    useEffect(() => {
        if (status === 'Copy') return;
        const timer = window.setTimeout(() => setStatus('Copy'), 1800);
        return () => window.clearTimeout(timer);
    }, [status]);

    async function copy() {
        try {
            await navigator.clipboard.writeText(value);
            setStatus('Copied');
        } catch {
            setStatus('Copy failed');
        }
    }

    return (
        <button
            type="button"
            className="tuki-copy"
            onClick={copy}
            aria-label="Copy code"
            data-status={status}
        >
            <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                {status === 'Copied' ? (
                    <path d="M3 8l3 3 7-7" />
                ) : (
                    <>
                        <rect x="5" y="5" width="8" height="8" rx="1.5" />
                        <path d="M10 3H4a1 1 0 0 0-1 1v6" />
                    </>
                )}
            </svg>
            <span aria-live="polite">{status}</span>
        </button>
    );
}

const commands = {
    unix: 'curl -fsSL https://tuki.js.org/install.sh | sh',
    windows: 'irm https://tuki.js.org/install.ps1 | iex',
};

// The platform is stable for the lifetime of the page.
const subscribe = () => () => {};

export function InstallCommand() {
    const windows = useSyncExternalStore(
        subscribe,
        () => /Windows/i.test(navigator.userAgent),
        () => false,
    );
    const [selection, setPlatform] = useState<keyof typeof commands>();
    const platform = selection ?? (windows ? 'windows' : 'unix');

    return (
        <div className="tuki-install">
            <div className="tuki-install-top">
                <div className="tuki-choice" role="group" aria-label="Installation platform">
                    <button
                        type="button"
                        aria-pressed={platform === 'unix'}
                        onClick={() => setPlatform('unix')}
                    >
                        macOS / Linux
                    </button>
                    <button
                        type="button"
                        aria-pressed={platform === 'windows'}
                        onClick={() => setPlatform('windows')}
                    >
                        Windows
                    </button>
                </div>
                <Link className="tuki-install-details" href="/docs/installation">
                    More options →
                </Link>
            </div>
            <div className="tuki-command">
                <span className="tuki-prompt" aria-hidden="true">
                    {platform === 'unix' ? '$' : '>'}
                </span>
                <code>{commands[platform]}</code>
                <CopyButton key={platform} value={commands[platform]} />
            </div>
        </div>
    );
}

const examples = [
    {
        name: 'HTTP server',
        title: 'Start an HTTP server',
        file: 'server.ts',
        code: "import { serve } from 'tuki:http';\n\nconst server = serve({\n  port: 3000,\n  hostname: '127.0.0.1',\n  fetch: () => new Response('Hello from Tuki'),\n});\n\nconsole.log(server.url.href);",
        command: 'tuki server.ts',
        output: 'http://127.0.0.1:3000/\n\n$ curl http://127.0.0.1:3000\nHello from Tuki',
        note: 'Save this as server.ts and run tuki server.ts. Open a second terminal to test it with curl.',
        href: '/docs/http',
    },
    {
        name: 'TypeScript',
        title: 'Run a typed script',
        file: 'main.ts',
        code: "interface User {\n  name: string;\n}\n\nconst user: User = { name: 'Tuki' };\nconsole.log('Hello, ' + user.name + '!');",
        command: 'tuki main.ts',
        output: 'Hello, Tuki!',
        note: 'Save the script as main.ts and run it directly. Tuki strips the types without checking them.',
        href: '/docs/modules',
    },
    {
        name: 'Node.js APIs',
        title: 'Hash a string',
        file: 'hash.mjs',
        code: "import { createHash } from 'node:crypto';\n\nconst hash = createHash('sha256')\n  .update('hello')\n  .digest('hex');\n\nconsole.log(hash);",
        command: 'tuki hash.mjs',
        output: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
        note: 'Save this module as hash.mjs and run it to compute a SHA-256 digest with node:crypto.',
        href: '/docs/node-compat',
    },
    {
        name: 'Rust embedding',
        title: 'Build a runtime in Rust',
        file: 'src/main.rs',
        code: `fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _runtime = tuki_runtime::builder().build()?;
    Ok(())
}`,
        command: 'cargo run',
        output: 'The program exits silently on success.',
        note: 'In a Rust binary project, add tuki-runtime as a path dependency from a Tuki checkout. Save this code as src/main.rs.',
        href: '/docs/extensions',
    },
] as const;

// These are fixed examples, not arbitrary user input. Keep highlighting local
// so the static site needs neither a syntax-highlighting service nor a dependency.
function Highlight({ line }: { line: string }) {
    const tokens = line.split(
        /(\/\/.*$|'[^']*'|"[^"]*"|\b(?:import|from|const|interface|let|new|return|fn|async|await|mut)\b|\b\d+\b)/g,
    );
    return (
        <>
            {tokens.map((token, index) => {
                const kind = token.startsWith('//')
                    ? 'comment'
                    : /^['"]/.test(token)
                      ? 'string'
                      : /^(import|from|const|interface|let|new|return|fn|async|await|mut)$/.test(
                              token,
                          )
                        ? 'keyword'
                        : /^\d+$/.test(token)
                          ? 'number'
                          : '';
                return kind ? (
                    <span key={index} className={'tuki-token-' + kind}>
                        {token}
                    </span>
                ) : (
                    token
                );
            })}
        </>
    );
}

export function CodeDemo() {
    const [active, setActive] = useState(0);
    const example = examples[active];
    return (
        <section className="split examples">
            <div aria-live="polite">
                <h2>{example.title}</h2>
                <p>{example.note}</p>
                <Link href={example.href}>Read the guide →</Link>
            </div>
            <div className="tuki-demo">
                <div className="tuki-demo-top">
                    <div className="tuki-demo-tabs" role="group" aria-label="Code example">
                        {examples.map((item, index) => (
                            <button
                                key={item.name}
                                type="button"
                                aria-pressed={active === index}
                                onClick={() => setActive(index)}
                            >
                                {item.name}
                            </button>
                        ))}
                    </div>
                </div>
                <div className="tuki-demo-body" key={active}>
                    <div className="tuki-editor">
                        <div className="tuki-pane-heading">
                            <span>{example.file}</span>
                            <CopyButton value={example.code} />
                        </div>
                        <pre tabIndex={0} aria-label={example.file}>
                            <code>
                                {example.code.split('\n').map((line, index) => (
                                    <span className="tuki-code-line" key={index}>
                                        <Highlight line={line} />
                                        {'\n'}
                                    </span>
                                ))}
                            </code>
                        </pre>
                    </div>
                    <div className="tuki-terminal">
                        <div className="tuki-pane-heading">
                            <span>Terminal</span>
                            <span className="tuki-example-label">
                                {active === 3 ? 'Usage' : 'Example output'}
                            </span>
                        </div>
                        <pre key={active} className="tuki-terminal-output" tabIndex={0}>
                            <code>
                                <span className="tuki-terminal-command">$ {example.command}</span>
                                {'\n\n'}
                                {example.output}
                            </code>
                        </pre>
                    </div>
                </div>
            </div>
        </section>
    );
}
