import sharp from 'sharp';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ImageResponse } from 'next/og';
import { appName, headline, appDescription } from './shared';

const icon = sharp(path.join(process.cwd(), 'public/lamp.svg'))
    .resize(52, 62)
    .png()
    .toBuffer()
    .then((buffer) => buffer.toString('base64'));
const fontDirectory = path.join(process.cwd(), 'node_modules/geist/dist/fonts/geist-sans');
const semiboldFont = readFile(path.join(fontDirectory, 'Geist-SemiBold.ttf'));

// ImageResponse cannot decode WebP. Prepare the same backdrop once per build worker.
const artwork = sharp(path.join(process.cwd(), 'src/art/tuki.webp'))
    .resize(945, 630)
    .jpeg({ quality: 94 })
    .toBuffer();

export async function createOgImage({ title }: { title?: string }) {
    return new ImageResponse(
        <div
            style={{
                width: '100%',
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                padding: '60px 64px',
                fontFamily: 'Geist',
                fontWeight: 600,
                color: '#faf9f6',
                background: '#09090e',
            }}
        >
            {/* oxlint-disable-next-line next/no-img-element */}
            <img
                src={`data:image/jpeg;base64,${(await artwork).toString('base64')}`}
                width={945}
                height={630}
                alt=""
                style={{ position: 'absolute', top: 0, right: 0 }}
            />
            <div
                style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: 1200,
                    height: 630,
                    backgroundImage:
                        'linear-gradient(to right, #09090e 22%, rgba(9,9,14,0.88) 44%, rgba(9,9,14,0) 70%)',
                }}
            />
            <div
                style={{
                    display: 'flex',
                    alignItems: 'center',
                    fontSize: 46,
                    letterSpacing: '-0.05em',
                    gap: 10,
                }}
            >
                {/* oxlint-disable-next-line next/no-img-element */}
                <img src={`data:image/png;base64,${await icon}`} width={52} height={62} alt="" />
                {appName}
            </div>
            <div
                style={{
                    display: 'flex',
                    flexDirection: 'column',
                    flex: 1,
                    justifyContent: 'center',
                    width: 690,
                    fontSize: title && title.length > 32 ? 52 : 66,
                    letterSpacing: '-0.055em',
                    lineHeight: 1.08,
                }}
            >
                {title ? (
                    <div style={{ display: 'block', lineClamp: 3 }}>{title}</div>
                ) : (
                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                        <div>{headline[0]}</div>
                        <div>{headline[1]}</div>
                        <div style={{ display: 'flex', gap: 15 }}>
                            {headline[2]}
                            <span style={{ color: '#ffa352' }}>{headline[3]}</span>
                        </div>
                    </div>
                )}
                {title && (
                    <div
                        style={{
                            fontSize: 28,
                            width: 490,
                            marginTop: 28,
                            color: '#ffa352',
                            letterSpacing: '-0.025em',
                            lineHeight: 1.25,
                        }}
                    >
                        {appDescription}
                    </div>
                )}
            </div>
            <div style={{ display: 'flex', color: '#b4b3bf', fontSize: 24 }}>tuki.js.org</div>
        </div>,
        {
            width: 1200,
            height: 630,
            fonts: [{ name: 'Geist', data: await semiboldFont, weight: 600, style: 'normal' }],
        },
    );
}
