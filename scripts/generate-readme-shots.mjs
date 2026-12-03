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

const STYLE = process.argv.includes('--style=spotify') ? 'spotify' : 'apple';

/** Apple (`#f5f5f7` gallery) vs Spotify (`#121212` dark theater) palette. */
const C = STYLE === 'spotify'
    ? {
        canvas: '#121212',
        surface: '#181818',
        ink: '#ffffff',
        muted: '#b3b3b3',
        hairline: '#282828',
        primary: '#1ed760',
        onPrimary: '#121212',
        shadowOpacity1: 0.55,
        shadowOpacity2: 0.30,
    }
    : {
        canvas: '#f5f5f7',
        surface: '#fafafc',
        ink: '#1d1d1f',
        muted: '#7a7a7a',
        hairline: '#e0e0e0',
        primary: '#0066cc',
        onPrimary: '#ffffff',
        shadowOpacity1: 0.14,
        shadowOpacity2: 0.06,
    };

const REALM = "'SF Pro Display', 'SF Pro Text', -apple-system, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', sans-serif";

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

/** The three the hero is built from — now focused on the single overview screen. */
const HERO_KEYS = {
    zh: ['1-overview'],
    en: ['1-overview'],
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

/** The gallery card: clean `#f5f5f7` parchment canvas, signature drop-shadow, and `#1d1d1f` label. */
async function card(buf, label, width, height) {
    const screenW = Math.round(width * 0.73);
    const frame = await phone(buf, screenW);
    const fw = frame.width;
    const fh = frame.height;
    const r = 24;
    const labelY = height - Math.round(height * 0.042);

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <rect width="${width}" height="${height}" rx="${r}" fill="${C.canvas}"/>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="${r - 0.5}" fill="none" stroke="${C.hairline}" stroke-width="1"/>
  <text x="${width / 2}" y="${labelY}" text-anchor="middle" font-family="${REALM}" font-size="${Math.round(width * 0.054)}" font-weight="600" letter-spacing="-0.3" fill="${C.ink}">${label}</text>
</svg>`;

    const phoneLeft = Math.round((width - fw) / 2);
    const phoneTop = Math.round((height - Math.round(height * 0.085) - fh) / 2);
    const shadowSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs>
    <filter id="sh" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="18" stdDeviation="16" flood-color="#000000" flood-opacity="${C.shadowOpacity1}"/>
      <feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#000000" flood-opacity="${C.shadowOpacity2}"/>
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

/** The hero: Apple gallery layout — single overview phone on `#f5f5f7` with crisp typography. */
async function hero(frames, width, height, localeOut) {
    const frame = frames[0];
    const phoneW = frame.width;
    const phoneH = frame.height;
    const stageR = 18;

    const phoneLeft = Math.round(width * 0.08);
    const phoneTop = Math.round((height - phoneH) / 2);
    const copyX = phoneLeft + phoneW + Math.round(width * 0.065);
    const isZh = localeOut === 'zh';
    const copyY = Math.round(height * (isZh ? 0.39 : 0.35));

    const eyebrow = 'Kira HRT Tracker';
    const title1 = isZh ? '记录，一目了然。' : 'Track. Model.';
    const title2 = isZh ? '' : 'Calibrate.';
    const sub1 = isZh ? '群体药代动力学激素曲线估算' : 'Population PK hormone curve estimation';
    const sub2 = isZh ? '个体化血检校准 · 多端加密同步 · MCP 接入' : 'Personalized lab calibration · Encrypted sync · MCP';

    const eyebrowEl = STYLE === 'spotify'
        ? `<rect x="${copyX}" y="${copyY - 28}" width="184" height="34" rx="17" fill="${C.primary}"/>
  <text x="${copyX + 92}" y="${copyY - 6}" text-anchor="middle" font-family="${REALM}" font-size="13.5" font-weight="700" letter-spacing="1.2" fill="${C.onPrimary}">KIRA HRT TRACKER</text>`
        : `<text x="${copyX}" y="${copyY}" font-family="${REALM}" font-size="18" font-weight="600" letter-spacing="0.2" fill="${C.primary}">${eyebrow}</text>`;

    const subOffset = title2 ? 174 : 116;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <rect width="${width}" height="${height}" rx="${stageR}" fill="${C.canvas}"/>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="${stageR - 0.5}" fill="none" stroke="${C.hairline}" stroke-width="1"/>
  ${eyebrowEl}
  <text x="${copyX}" y="${copyY + 62}" font-family="${REALM}" font-size="54" font-weight="${STYLE === 'spotify' ? 700 : 600}" letter-spacing="-0.4" fill="${C.ink}">${title1}</text>
  ${title2 ? `<text x="${copyX}" y="${copyY + 124}" font-family="${REALM}" font-size="54" font-weight="${STYLE === 'spotify' ? 700 : 600}" letter-spacing="-0.4" fill="${C.ink}">${title2}</text>` : ''}
  <text x="${copyX}" y="${copyY + subOffset}" font-family="${REALM}" font-size="22" font-weight="400" letter-spacing="-0.2" fill="${C.muted}">${sub1}</text>
  <text x="${copyX}" y="${copyY + subOffset + 34}" font-family="${REALM}" font-size="22" font-weight="400" letter-spacing="-0.2" fill="${C.muted}">${sub2}</text>
</svg>`;

    const shadowSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs>
    <filter id="shHero" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="24" stdDeviation="22" flood-color="#000000" flood-opacity="${C.shadowOpacity1}"/>
      <feDropShadow dx="0" dy="6" stdDeviation="8" flood-color="#000000" flood-opacity="${C.shadowOpacity2}"/>
    </filter>
  </defs>
  <rect x="${phoneLeft + 8}" y="${phoneTop + 8}" width="${phoneW - 16}" height="${phoneH - 16}" rx="${Math.round(frame.screenW * OUTER_R)}" fill="#000000" filter="url(#shHero)"/>
</svg>`;

    const shadowBuf = await sharp(Buffer.from(shadowSvg)).png().toBuffer();

    return sharp(Buffer.from(svg))
        .composite([
            { input: shadowBuf, left: 0, top: 0 },
            { input: frame.buffer, left: phoneLeft, top: phoneTop },
        ])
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
                const screenW = 360;
                const frame = await phone(await sharp(src).toBuffer(), screenW);
                heroFrames.push({
                    buffer: await sharp(Buffer.from(frame.svg)).png().toBuffer(),
                    width: frame.width,
                    height: frame.height,
                    screenW,
                });
            } catch {
                /* a locale without this capture just gets a shorter hero */
            }
        }
        if (heroFrames.length) {
            const w = 1200;
            const h = Math.round(heroFrames[0].height * 1.07);
            const png = await hero(heroFrames, w, h, locale.out);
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
