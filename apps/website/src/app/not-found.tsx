import Link from 'next/link';

export default function NotFound() {
    return (
        <main className="site-content lost-page">
            <h1>404. Page not found</h1>
            <Link href="/">Return home</Link> or <Link href="/docs">browse the documentation</Link>.
        </main>
    );
}
