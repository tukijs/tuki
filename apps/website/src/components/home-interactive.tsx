'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { ArrowRight, ChevronDown } from 'lucide-react';
import { Highlight } from './home-code';

export function CopyButton({ value }: { value: string }) {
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
        <div className="tuki-command">
            <label className="tuki-prompt">
                {platform === 'unix' ? '$' : '>'}
                <ChevronDown size={13} aria-hidden="true" />
                <select
                    aria-label="Installation platform"
                    value={platform}
                    onChange={(event) =>
                        setPlatform(event.target.value === 'unix' ? 'unix' : 'windows')
                    }
                >
                    <option value="unix">macOS / Linux</option>
                    <option value="windows">Windows PowerShell</option>
                </select>
            </label>
            <code key={platform} tabIndex={0} aria-label="Installation command">
                {commands[platform]}
            </code>
            <CopyButton key={commands[platform]} value={commands[platform]} />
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
        title: 'Roll your own runtime',
        file: 'src/main.rs',
        code: `use tuki_core::Tuki;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let entry = std::env::args_os().nth(1).ok_or("Usage: minits <file>")?;
    let path = entry.to_str().ok_or("Expected a UTF-8 path")?;

    let mut runtime = Tuki::builder()
        .extension(tuki_inspect::init())
        .extension(tuki_console::init())
        .extension(tuki_timers::init())
        .build()?;

    runtime.execute_main_module(path).await?;
    Ok(())
}`,
        script: {
            file: 'reminder.mts',
            code: `const remind = (task: string, delay: number) => {
  setTimeout(() => console.log(task), delay);
};

remind('Check the build', 50);
console.log('Reminder set');`,
        },
        command: 'cargo run --quiet -- reminder.mts',
        output: 'Reminder set\nCheck the build',
        note: 'Build a TypeScript runner in Rust. Start with Tuki core, add console output and timers, then run the file passed on the command line.',
        setup: (
            <>
                Save <code>reminder.mts</code> beside <code>Cargo.toml</code>. The timer keeps the
                runtime alive until the reminder prints.
            </>
        ),
        href: '/docs/roll-your-own-runtime',
    },
    {
        name: 'Embedded worker',
        title: 'Call a TypeScript worker from Rust',
        file: 'src/main.rs',
        code: `use tuki_runtime::http::Request;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut runtime = tuki_runtime::builder().build()?;
    runtime.load_main_module("slug.mts").await?;

    let request = Request::builder()
        .method("POST")
        .uri("https://blog.test/slug")
        .body(b"Embedding Tuki in Rust".to_vec())?;
    let response = runtime.dispatch_fetch(request).await?;
    let status = response.status();

    if !status.is_success() {
        return Err(format!("Slug request failed ({status})").into());
    }

    let mut body = response.into_body();
    let mut slug = Vec::new();

    while let Some(chunk) = body.next_chunk().await? {
        slug.extend(chunk);
    }

    println!("/posts/{}", String::from_utf8(slug)?);
    Ok(())
}`,
        script: {
            file: 'slug.mts',
            code: `export default {
  async fetch(request: Request) {
    const title = await request.text();
    const words = title
      .toLowerCase()
      .match(/[a-z0-9]+/g);

    if (!words) {
      return new Response(null, { status: 400 });
    }

    return new Response(words.join('-'));
  },
};`,
        },
        command: 'cargo run --quiet',
        output: '/posts/embedding-tuki-in-rust',
        note: 'A Rust blog generator sends a post title to a TypeScript handler and uses the response as the URL slug. The request stays inside the process.',
        setup: (
            <>
                Save <code>slug.mts</code> beside <code>Cargo.toml</code>. The worker uses{' '}
                <code>tuki-runtime</code> with its standard extensions and Tokio's <code>rt</code>{' '}
                and <code>macros</code> features.
            </>
        ),
        href: '/docs/embedded-fetch',
    },
] as const;

function ExampleEditor({ file, code }: { file: string; code: string }) {
    return (
        <div className="tuki-editor">
            <div className="tuki-pane-heading">
                <span>{file}</span>
                <CopyButton value={code} />
            </div>
            <pre tabIndex={0} aria-label={file}>
                <Highlight>{code}</Highlight>
            </pre>
        </div>
    );
}

export function CodeDemo() {
    const [active, setActive] = useState(0);
    const example = examples[active];

    return (
        <section className="split tuki-examples">
            <div aria-live="polite">
                <h2>{example.title}</h2>
                <p>{example.note}</p>
                {'script' in example && (
                    <>
                        <div className="tuki-demo" key={example.script.file}>
                            <ExampleEditor {...example.script} />
                        </div>
                        <p className="tuki-setup">{example.setup}</p>
                    </>
                )}
                <Link className="tuki-more" href={example.href}>
                    Read the guide <ArrowRight />
                </Link>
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
                    <ExampleEditor file={example.file} code={example.code} />
                    <div className="tuki-terminal">
                        <div className="tuki-pane-heading">
                            <span>Terminal</span>
                            <span>Example output</span>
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
