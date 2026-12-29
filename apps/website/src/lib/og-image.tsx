import sharp from 'sharp';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ImageResponse } from 'next/og';
import { appName, headline } from './shared';

const fontDirectory = path.join(process.cwd(), 'node_modules/geist/dist/fonts');
const semiboldFont = readFile(path.join(fontDirectory, 'geist-sans/Geist-SemiBold.ttf'));
const regularFont = readFile(path.join(fontDirectory, 'geist-sans/Geist-Regular.ttf'));
const monoFont = readFile(path.join(fontDirectory, 'geist-mono/GeistMono-Regular.ttf'));

// Rasterize the pixel art at its display size once per export worker.
async function rasterize(file: string, scale: number) {
    const png = await sharp(path.join(process.cwd(), file), { density: 72 * scale })
        .png()
        .toBuffer();

    return `data:image/png;base64,${png.toString('base64')}`;
}

const lamp = rasterize('public/lamp.svg', 2);
const hills = rasterize('src/art/foothills.svg', 5);

const windowStyle = {
    position: 'absolute',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    borderRadius: 16,
    boxShadow: '0 18px 42px rgba(38, 26, 64, 0.16)',
    fontFamily: 'Geist Mono',
    fontWeight: 400,
} as const;

function Example() {
    return (
        <>
            <div
                style={{
                    ...windowStyle,
                    top: 162,
                    left: 676,
                    width: 376,
                    height: 228,
                    background: '#fffefd',
                    border: '1px solid #d8d4df',
                    fontSize: 16,
                    lineHeight: 1.55,
                }}
            >
                <div
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 9,
                        background: '#f4f1f7',
                        padding: '10px 18px',
                        fontFamily: 'Geist',
                    }}
                >
                    <span
                        style={{
                            background: '#8161f8',
                            color: 'white',
                            borderRadius: 3,
                            fontSize: 12,
                            padding: '1px 3px',
                        }}
                    >
                        TS
                    </span>
                    example.ts
                </div>
                <div style={{ display: 'flex', margin: '14px 22px 0' }}>
                    <span style={{ color: '#6445c8', marginRight: 10 }}>const</span>
                    greet = (name: string) =&gt;
                </div>
                <div style={{ marginLeft: 42, color: '#8e395c' }}>{'`Hello, ${name}!`;'}</div>
                <div style={{ margin: '16px 22px' }}>console.log(greet('Tuki'));</div>
            </div>
            <div
                style={{
                    ...windowStyle,
                    top: 322,
                    left: 608,
                    width: 392,
                    background: '#242426',
                    color: '#f9f8fc',
                    fontSize: 20,
                }}
            >
                <div
                    style={{ display: 'flex', gap: 8, padding: '13px 16px', background: '#313132' }}
                >
                    {['#fc625d', '#ffca48', '#68bd57'].map((color) => (
                        <div
                            key={color}
                            style={{ width: 12, height: 12, borderRadius: 6, background: color }}
                        />
                    ))}
                </div>
                <div
                    style={{
                        display: 'flex',
                        flexDirection: 'column',
                        padding: '14px 22px 19px',
                        lineHeight: 1.6,
                    }}
                >
                    <div>$ tuki example.ts</div>
                    <div>Hello, Tuki!</div>
                    <div style={{ display: 'flex', alignItems: 'center' }}>
                        ${' '}
                        <span
                            style={{ height: 21, width: 2, marginLeft: 12, background: '#e2d6ff' }}
                        />
                    </div>
                </div>
            </div>
        </>
    );
}

type Preview = {
    section?: 'Docs' | 'Reports';
    title?: string;
    description?: string;
};

export async function createOgImage({ section, title, description }: Preview) {
    return new ImageResponse(
        <div
            style={{
                width: '100%',
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                padding: '54px 64px',
                fontFamily: 'Geist',
                fontWeight: 600,
                color: '#151418',
                background: '#faf9f7',
            }}
        >
            {/* oxlint-disable-next-line next/no-img-element */}
            <img
                src={await hills}
                width={600}
                height={360}
                alt=""
                style={{ position: 'absolute', top: 78, right: 0 }}
            />
            <Example />
            <div
                style={{
                    display: 'flex',
                    alignItems: 'center',
                    fontSize: 48,
                    letterSpacing: '-0.05em',
                    gap: 12,
                }}
            >
                {/* oxlint-disable-next-line next/no-img-element */}
                <img src={await lamp} width={64} height={64} alt="" />
                {appName}
                {section && (
                    <span
                        style={{
                            color: '#6445c8',
                            fontSize: 32,
                            fontWeight: 400,
                            letterSpacing: '-0.025em',
                            marginLeft: 6,
                        }}
                    >
                        / {section}
                    </span>
                )}
            </div>
            <div
                style={{
                    display: 'flex',
                    flexDirection: 'column',
                    flex: 1,
                    justifyContent: 'center',
                    width: 575,
                    fontSize: 52,
                    letterSpacing: '-0.05em',
                    lineHeight: 1.1,
                }}
            >
                {title ? (
                    <div
                        style={{
                            display: 'block',
                            lineClamp: 3,
                            fontSize: title.length > 30 ? 52 : 60,
                        }}
                    >
                        {title}
                    </div>
                ) : (
                    headline.map((line) => <div key={line}>{line}</div>)
                )}
                {description && (
                    <div
                        style={{
                            display: 'block',
                            lineClamp: 4,
                            fontSize: 26,
                            width: 530,
                            marginTop: 24,
                            color: '#484654',
                            fontWeight: 400,
                            letterSpacing: '-0.015em',
                            lineHeight: 1.35,
                        }}
                    >
                        {description}
                    </div>
                )}
            </div>
            <div style={{ color: '#6445c8', fontSize: 24, letterSpacing: '-0.02em' }}>
                tuki.js.org
            </div>
        </div>,
        {
            width: 1200,
            height: 630,
            fonts: [
                { name: 'Geist', data: await semiboldFont, weight: 600, style: 'normal' },
                { name: 'Geist', data: await regularFont, weight: 400, style: 'normal' },
                { name: 'Geist Mono', data: await monoFont, weight: 400, style: 'normal' },
            ],
        },
    );
}
