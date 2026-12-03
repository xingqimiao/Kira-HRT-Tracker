/**
 * The screenshots the README shows: the store captures, framed the way the
 * about page frames them (an M3E stage, a Pixel-style bezel), composed here so
 * the README never ships a hand-assembled image that the next capture set
 * silently disagrees with.
 *
 *   node scripts/generate-readme-shots.mjs
 *
 * Sources are the Play Store / F-Droid captures in
 * `fastlane/metadata/android/<locale>/images/phoneScreenshots/`, which is also
 * what the about page links to — one set of pictures, one place to recapture.
 * Output goes to `docs/screenshots/`.
 *
 * The stage colours are the about page's dark palette (`public/about/index.html`,
 * `:root[data-theme="dark"]`), so the README and the landing page read as the
 * same product. They are copied rather than imported: the about page is a
 * standalone HTML file with no build step, and this script has no business
 * parsing CSS out of it.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';

const SOURCE_ROOT = 'fastlane/metadata/android';
const OUT_DIR = 'docs/screenshots';

/** `src/m3e.css` dark tonal palette + brand accents. */
const C = {
    bg: '#16121a',
    bgDeep: '#110e14',
    surface: '#211c25',
    surfaceHigh: '#2c2630',
    primary: '#ffb1c8',
    blue: '#9fd4ee',
    primaryContainer: '#7a2c4a',
    onPrimaryContainer: '#ffd9e3',
    onSurface: '#f0e6ec',
    outline: 'rgba(255, 255, 255, 0.09)',
};

const REALM = "'Microsoft YaHei', 'Noto Sans CJK SC', 'Noto Sans SC', 'Source Han Sans SC', sans-serif";

/**
 * The capture set, in the order the gallery shows it. `key` is the file stem in
 * `phoneScreenshots/`; a locale that is missing one simply skips it, so a set
 * that has not been recaptured yet does not break the build.
 *
 * `only` marks a capture that reads wrong in the other language. The English
 * 7-calibration capture still carries Chinese annotations on the diagram, so the
 * English gallery uses the settings and add-a-lab screens instead; the Chinese
 * one is complete and keeps calibration, which is the more interesting screen.
 */
const SHOTS = [
    { key: '1-overview', zh: '概览', en: 'Overview' },
    { key: '2-add-dose', zh: '新增用药', en: 'Add a dose' },
    { key: '4-history', zh: '用药记录', en: 'History' },
    { key: '5-checkup', zh: '体检与化验', en: 'Checkup' },
    { key: '7-calibration', zh: '校准', en: 'Calibration', only: 'zh' },
    { key: '6-add-lab', zh: '添加化验', en: 'Add a lab result', only: 'en' },
    { key: '8-account', zh: '账户与同步', en: 'Account', only: 'zh' },
    { key: '9-settings', zh: '设置', en: 'Settings', only: 'en' },
];

const LOCALES = [
    { dir: 'zh-CN', out: 'zh' },
    { dir: 'en-US', out: 'en' },
];

/** The three the hero is built from: the reading, the loop, then the model. */
const HERO_KEYS = {
    zh: ['1-overview', '2-add-dose', '7-calibration'],
    en: ['1-overview', '2-add-dose', '4-history'],
};

// --- geometry, in units of the screenshot's own width ------------------------
const SCREEN_ASPECT = 3200 / 1440;
const BEZEL = 0.035; // padding around the screen
const OUTER_R = 0.152; // the phone's corner, matching the about page's 344/52
const SCREEN_R = 0.119;

/**
 * One phone: bezel, screen, side buttons. Drawn as SVG with the capture embedded
 * as a data URI rather than composited in several sharp passes — one render
 * keeps the bezel and the rounded screen edge crisp, and a rounded-corner mask
 * applied separately tends to leave a light seam on a dark bezel.
 */
async function phone(buf, screenW) {
    const pad = Math.round(screenW * BEZEL);
    const w = screenW + pad * 2;
    const h = Math.round(screenW * SCREEN_ASPECT) + pad * 2;
    const outerR = Math.round(screenW * OUTER_R);
    const innerR = Math.round(screenW * SCREEN_R);
    const inner = w - pad * 2;
    const innerH = h - pad * 2;
    const data = `data:image/jpeg;base64,${buf.toString('base64')}`;

    // The buttons sit on the right edge, as on the about page's frame: power,
    // then the volume rocker. Their widths are the 3.5px of a 344px phone.
    const btnW = Math.max(2, Math.round(screenW * 0.0102));
    const sideBtn = (top, height) =>
        `<rect x="${w - btnW / 2}" y="${Math.round(h * top)}" width="${btnW}" height="${Math.round(h * height)}" rx="${btnW / 2}" fill="#3d3540"/>`;

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
  <defs>
    <clipPath id="s"><rect x="${pad}" y="${pad}" width="${inner}" height="${innerH}" rx="${innerR}"/></clipPath>
    <linearGradient id="b" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2a242d"/>
      <stop offset="1" stop-color="#141116"/>
    </linearGradient>
  </defs>
  ${sideBtn(0.23, 0.024)}
  ${sideBtn(0.32, 0.043)}
  <rect x="0" y="0" width="${w}" height="${h}" rx="${outerR}" fill="url(#b)"/>
  <rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="${outerR - 1}" fill="none" stroke="#4c434f" stroke-width="2"/>
  <rect x="4" y="4" width="${w - 8}" height="${h - 8}" rx="${outerR - 4}" fill="none" stroke="#120f14" stroke-width="2"/>
  <image href="${data}" x="${pad}" y="${pad}" width="${inner}" height="${innerH}" clip-path="url(#s)"/>
</svg>`;

    return { svg, width: w, height: h };
}

/**
 * The M3E "cookie": a square whose corners each carry a different radius. It is
 * the shape the about page uses behind the mark, and at low opacity it is what
 * keeps a flat dark panel from reading as a plain rectangle.
 */
function cookie(cx, cy, size, radius, fill, opacity) {
    const half = size / 2;
    return `<path d="M ${cx - half + radius} ${cy - half}
      H ${cx + half - radius * 0.22} Q ${cx + half} ${cy - half} ${cx + half} ${cy - half + radius * 0.22}
      V ${cy + half - radius} Q ${cx + half} ${cy + half} ${cx + half - radius} ${cy + half}
      H ${cx - half + radius * 0.22} Q ${cx - half} ${cy + half} ${cx - half} ${cy + half - radius * 0.22}
      V ${cy - half + radius} Q ${cx - half} ${cy - half} ${cx - half + radius} ${cy - half} Z"
      fill="${fill}" opacity="${opacity}"/>`;
}

/** A solid black stage — the panel a single screenshot sits in. */
function stage(width, height) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <rect width="${width}" height="${height}" fill="${C.bg}"/>
</svg>`;
}

/** The gallery card: an M3E rounded tonal stage, ambient glow, soft shadow, and label. */
async function card(buf, label, width, height) {
    const screenW = Math.round(width * 0.65);
    const frame = await phone(buf, screenW);
    const fw = frame.width;
    const fh = frame.height;
    const r = Math.round(width * 0.085);
    const labelY = height - Math.round(height * 0.055);

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs>
    <linearGradient id="cardBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1d1722"/>
      <stop offset="100%" stop-color="#130f17"/>
    </linearGradient>
    <radialGradient id="glowPink" cx="25%" cy="22%" r="65%">
      <stop offset="0%" stop-color="${C.primary}" stop-opacity="0.18"/>
      <stop offset="100%" stop-color="${C.primary}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glowBlue" cx="80%" cy="78%" r="60%">
      <stop offset="0%" stop-color="${C.blue}" stop-opacity="0.14"/>
      <stop offset="100%" stop-color="${C.blue}" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="cardClip"><rect x="0" y="0" width="${width}" height="${height}" rx="${r}"/></clipPath>
  </defs>
  <g clip-path="url(#cardClip)">
    <rect width="${width}" height="${height}" fill="url(#cardBg)"/>
    <rect width="${width}" height="${height}" fill="url(#glowPink)"/>
    <rect width="${width}" height="${height}" fill="url(#glowBlue)"/>
    ${cookie(Math.round(width * 0.12), Math.round(height * 0.11), Math.round(width * 0.42), Math.round(width * 0.12), C.primary, 0.05)}
    ${cookie(Math.round(width * 0.88), Math.round(height * 0.86), Math.round(width * 0.48), Math.round(width * 0.14), C.blue, 0.05)}
  </g>
  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="${r - 1}" fill="none" stroke="${C.outline}" stroke-width="2"/>
  <text x="${width / 2}" y="${labelY}" text-anchor="middle" font-family="${REALM}" font-size="${Math.round(width * 0.052)}" font-weight="800" letter-spacing="-0.3" fill="${C.onSurface}">${label}</text>
</svg>`;

    const phoneLeft = Math.round((width - fw) / 2);
    const phoneTop = Math.round((height - Math.round(height * 0.10) - fh) / 2);
    const shadowSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs>
    <filter id="sh" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="18" stdDeviation="18" flood-color="#000000" flood-opacity="0.55"/>
    </filter>
  </defs>
  <rect x="${phoneLeft + 6}" y="${phoneTop + 6}" width="${fw - 12}" height="${fh - 12}" rx="${Math.round(screenW * OUTER_R)}" fill="#000000" filter="url(#sh)"/>
</svg>`;

    const frameBuf = await sharp(Buffer.from(frame.svg)).png().toBuffer();
    const shadowBuf = await sharp(Buffer.from(shadowSvg)).png().toBuffer();

    return sharp(Buffer.from(svg))
        .composite([
            { input: shadowBuf, left: 0, top: 0 },
            { input: frameBuf, left: phoneLeft, top: phoneTop },
        ])
        .png()
        .toBuffer();
}

/** The hero: three phones on an M3E rounded tonal stage with ambient glow and depth. */
async function hero(frames, width, height) {
    const phoneH = frames[0].height;
    const phoneW = frames[0].width;
    const gap = Math.round(phoneW * 0.14);
    const total = phoneW * frames.length + gap * (frames.length - 1);
    const startX = Math.round((width - total) / 2);
    const baseY = Math.round((height - phoneH) / 2) + Math.round(phoneH * 0.015);
    const stageR = 36;

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs>
    <linearGradient id="heroBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1e1824"/>
      <stop offset="50%" stop-color="#16121a"/>
      <stop offset="100%" stop-color="#141821"/>
    </linearGradient>
    <radialGradient id="heroPink" cx="22%" cy="35%" r="55%">
      <stop offset="0%" stop-color="${C.primary}" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="${C.primary}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="heroBlue" cx="78%" cy="62%" r="55%">
      <stop offset="0%" stop-color="${C.blue}" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="${C.blue}" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="heroClip"><rect x="0" y="0" width="${width}" height="${height}" rx="${stageR}"/></clipPath>
  </defs>
  <g clip-path="url(#heroClip)">
    <rect width="${width}" height="${height}" fill="url(#heroBg)"/>
    <rect width="${width}" height="${height}" fill="url(#heroPink)"/>
    <rect width="${width}" height="${height}" fill="url(#heroBlue)"/>
    ${cookie(Math.round(width * 0.08), Math.round(height * 0.18), 260, 74, C.primary, 0.055)}
    ${cookie(Math.round(width * 0.92), Math.round(height * 0.80), 300, 84, C.blue, 0.055)}
  </g>
  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="${stageR - 1}" fill="none" stroke="${C.outline}" stroke-width="2"/>
</svg>`;

    const placements = frames.map((frame, i) => ({
        frame,
        left: startX + i * (phoneW + gap),
        top: baseY - (i === 1 ? Math.round(phoneH * 0.045) : 0),
        isCenter: i === 1,
    }));

    const shadowSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs>
    <filter id="shSide" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="18" stdDeviation="18" flood-color="#000000" flood-opacity="0.52"/>
    </filter>
    <filter id="shCenter" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="26" stdDeviation="24" flood-color="#000000" flood-opacity="0.65"/>
    </filter>
  </defs>
  ${placements.map((p) => `<rect x="${p.left + 8}" y="${p.top + 8}" width="${phoneW - 16}" height="${phoneH - 16}" rx="${Math.round(300 * OUTER_R)}" fill="#000000" filter="url(#${p.isCenter ? 'shCenter' : 'shSide'})"/>`).join('\n  ')}
</svg>`;

    const shadowBuf = await sharp(Buffer.from(shadowSvg)).png().toBuffer();

    const layers = [
        { input: shadowBuf, left: 0, top: 0 },
        ...placements.map((p) => ({
            input: p.frame.buffer,
            left: p.left,
            top: p.top,
        })),
    ];

    return sharp(Buffer.from(svg))
        .composite(layers)
        .png({ compressionLevel: 9 })
        .toBuffer();
}

async function main() {
    mkdirSync(OUT_DIR, { recursive: true });

    for (const locale of LOCALES) {
        for (const shot of SHOTS) {
            if (shot.only && shot.only !== locale.out) continue;
            const src = `${SOURCE_ROOT}/${locale.dir}/images/phoneScreenshots/${shot.key}.jpg`;
            let buf;
            try {
                buf = await sharp(src).jpeg({ quality: 96 }).toBuffer();
            } catch {
                console.log(`skip (not captured yet): ${src}`);
                continue;
            }
            const label = locale.out === 'zh' ? shot.zh : shot.en;
            const png = await card(buf, label, 600, 1120);
            const out = `${OUT_DIR}/${locale.out}-${shot.key}.png`;
            writeFileSync(out, png);
            console.log(`${out}  ${(png.length / 1024).toFixed(0)} kB`);
        }

        // The hero frames are rebuilt at a larger screen width so the capture is
        // still legible at the README's 1:1 scale, where a card is scaled down.
        const heroFrames = [];
        for (const key of HERO_KEYS[locale.out]) {
            const src = `${SOURCE_ROOT}/${locale.dir}/images/phoneScreenshots/${key}.jpg`;
            try {
                const frame = await phone(await sharp(src).toBuffer(), 300);
                heroFrames.push({
                    buffer: await sharp(Buffer.from(frame.svg)).png().toBuffer(),
                    width: frame.width,
                    height: frame.height,
                });
            } catch {
                /* a locale without this capture just gets a shorter hero */
            }
        }
        if (heroFrames.length) {
            const w = heroFrames.length * heroFrames[0].width + Math.round(heroFrames[0].width * 0.14) * (heroFrames.length - 1) + 200;
            const h = Math.round(heroFrames[0].height * 1.14);
            const png = await hero(heroFrames, w, h);
            const out = `${OUT_DIR}/${locale.out}-hero.png`;
            writeFileSync(out, png);
            console.log(`${out}  ${(png.length / 1024).toFixed(0)} kB  ${w}x${h}`);
        }
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
