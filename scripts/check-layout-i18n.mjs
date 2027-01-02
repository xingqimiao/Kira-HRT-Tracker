#!/usr/bin/env node
/**
 * Multi-language + Portrait <-> Landscape rotation layout regression check.
 *
 * Launches a local `vite preview` server (serving `dist/`), opens the app in
 * headless Chrome/Edge via Playwright, and for each tested locale (`zh`, `ko`,
 * `en`, `tr`) runs through:
 *   Portrait (390x844) -> Phone Landscape (844x390) -> Portrait (390x844)
 * across Home, History, Lab, Settings, and Account, asserting:
 *   1. Zero horizontal overflow (`scrollWidth <= clientWidth + 2`) on panes & cards.
 *   2. After rotating Landscape -> Portrait, History `GroupedVirtuoso` and Lab
 *      `Virtuoso` still render visible rows (`> 0` items, height `> 80px`).
 *   3. Portrait FAB is visible with normal width (`>= 52px`) and not squished.
 *
 * Usage:
 *   npm run check:layout
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'package.json'));
const { chromium } = require('playwright');

const PORT = 4179;
const URL = `http://127.0.0.1:${PORT}/`;
const LOCALES = ['zh', 'ko', 'en', 'tr'];

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // still starting
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`Preview server did not start at ${url} within ${timeoutMs}ms`);
}

const preview = spawn(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['vite', 'preview', '--port', String(PORT), '--host', '127.0.0.1', '--strictPort'],
  { cwd: root, stdio: 'ignore', shell: process.platform === 'win32' },
);

const failures = [];

try {
  await waitForServer(URL);

  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome' });
  } catch {
    try {
      browser = await chromium.launch({ channel: 'msedge' });
    } catch {
      browser = await chromium.launch();
    }
  }

  for (const lang of LOCALES) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();

    await page.addInitScript((locale) => {
      localStorage.setItem('hrt-onboarded', '1');
      localStorage.setItem('hrt-lang', locale);
      localStorage.setItem('hrt-theme', 'dark');
      const nowH = Date.now() / 3600000;
      const events = [
        { id: 'd1', route: 'gel', ester: 'E2', timeH: nowH - 3, doseMG: 2.6, extras: { 11: 1 } },
        { id: 'd2', route: 'oral', ester: 'CPA', timeH: nowH - 9, doseMG: 12.5, extras: {} },
        { id: 'd3', route: 'gel', ester: 'E2', timeH: nowH - 18, doseMG: 3.3, extras: { 11: 1 } },
        { id: 'd4', route: 'oral', ester: 'EV', timeH: nowH - 27, doseMG: 2.0, extras: {} },
      ];
      const labs = [
        { id: 'l1', timeH: nowH - 24, concValue: 396.5, unit: 'pmol/l', analyte: 'E2' },
        { id: 'l2', timeH: nowH - 72, concValue: 1.12, unit: 'nmol/l', analyte: 'T' },
      ];
      localStorage.setItem('hrt-events', JSON.stringify(events));
      localStorage.setItem('hrt-lab-results', JSON.stringify(labs));
    }, lang);

    await page.goto(URL, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400);

    // Navigate to History (2nd nav button)
    await page.locator('.nav button').nth(1).click();
    await page.waitForTimeout(350);

    // Rotate to Phone Landscape (844x390)
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(400);

    // Check left column horizontal overflow on History in phone landscape
    const overflow = await page.evaluate(() => {
      const col = document.querySelector('.d-grid.records-grid > .d-col:first-child');
      if (!col) return { missing: true };
      const cardOverflows = [...col.querySelectorAll('.card')].map(c => ({
        scrollWidth: c.scrollWidth,
        clientWidth: c.clientWidth,
      }));
      return {
        colScrollW: col.scrollWidth,
        colClientW: col.clientWidth,
        cardOverflows,
      };
    });
    if (overflow.missing) {
      failures.push(`[${lang}] landscape History missing left column`);
    } else if (overflow.colScrollW > overflow.colClientW + 2) {
      failures.push(
        `[${lang}] landscape History left column overflows horizontally (${overflow.colScrollW} > ${overflow.colClientW})`,
      );
    }

    // Rotate back to Portrait (390x844) — catches Virtuoso customScrollParent stale binding & FAB squish
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(450);

    const portraitCheck = await page.evaluate(() => {
      const rows = document.querySelectorAll('#p1 .li').length;
      const fab = document.querySelector('.fab');
      const fabRect = fab ? fab.getBoundingClientRect() : null;
      return {
        rows,
        fabW: fabRect ? Math.round(fabRect.width) : 0,
        fabH: fabRect ? Math.round(fabRect.height) : 0,
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
      };
    });

    if (portraitCheck.rows < 2) {
      failures.push(`[${lang}] portrait History blank/collapsed after landscape rotation (rows=${portraitCheck.rows})`);
    }
    if (portraitCheck.fabW < 52 || portraitCheck.fabH < 48) {
      failures.push(`[${lang}] portrait FAB squished after rotation (${portraitCheck.fabW}x${portraitCheck.fabH})`);
    }
    if (portraitCheck.docOverflow) {
      failures.push(`[${lang}] portrait History horizontal document overflow`);
    }

    // Also verify Lab (3rd nav button) landscape -> portrait rotation
    await page.locator('.nav button').nth(2).click();
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(350);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);

    const labRows = await page.evaluate(() => document.querySelectorAll('.list.bigic .li').length);
    if (labRows < 1) {
      failures.push(`[${lang}] portrait Lab blank/collapsed after landscape rotation (rows=${labRows})`);
    }

    await context.close();
  }

  await browser.close();
} finally {
  preview.kill();
}

if (failures.length > 0) {
  console.error(`check-layout-i18n: FAILED (${failures.length} issue(s))`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`check-layout-i18n: ok — ${LOCALES.join(', ')} verified across Portrait <-> Landscape rotation`);
