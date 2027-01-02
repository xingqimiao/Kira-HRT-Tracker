#!/usr/bin/env node
/**
 * Static i18n integrity check across all 7 shipped locales.
 *
 * Verifies:
 *   1. No missing or empty translation keys relative to `en.ts`.
 *   2. Every `{placeholder}` token in `en.ts` is preserved in every locale.
 *   3. No orphan keys that exist in a locale but not in `en.ts`.
 *   4. Reports suspicious untranslated English strings in non-English locales
 *      (use `--warn-untranslated` to print full list).
 */
import { pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const langsDir = join(root, 'src', 'i18n', 'langs');
const LOCALES = ['en', 'zh', 'zh-TW', 'yue', 'ja', 'ko', 'tr'];
const warnUntranslated = process.argv.includes('--warn-untranslated');

function extractPlaceholders(text) {
  const matches = text.match(/\{[a-zA-Z0-9_]+\}/g);
  return matches ? [...new Set(matches)].sort() : [];
}

const dicts = {};
for (const code of LOCALES) {
  const mod = await import(pathToFileURL(join(langsDir, `${code}.ts`)).href);
  const dict = mod.default ?? Object.values(mod).find(v => v && typeof v === 'object');
  if (!dict || typeof dict !== 'object') {
    console.error(`check-i18n: failed to load dictionary for "${code}"`);
    process.exit(1);
  }
  dicts[code] = dict;
}

const base = dicts.en;
const baseKeys = Object.keys(base);
const errors = [];
const untranslated = [];

// Short technical acronyms, units, chemical abbreviations, and brand names
// legitimately shared verbatim across locales.
const ALLOW_IDENTICAL_RE = /^(?:[A-Z0-9./+\-·\s%µμ()]+|E2|EV|EC|EB|EN|EU|E2V|CPA|T|TE|TC|TU|LH|FSH|PRL|ALT|AST|K|HRT|MCP|OCR|JSON|CSV|PDF|PWA|URL|API|Android|iOS|Web|GitHub|Cloudflare|KiraEqual|Kira HRT|Estrogel|Oestrogel|Divigel|Lenzetto|Sandrena|Natesto|Testopel|AndroGel|Hybrid-MIPD|MIPD|EKF|OU-Kalman|Transmtf|Oyama|Featherline|pg\/mL|pmol\/L|ng\/dL|nmol\/L|mg|mL|IU\/L|ng\/mL|U\/L|mmol\/L)$/i;

for (const code of LOCALES) {
  if (code === 'en') continue;
  const dict = dicts[code];

  for (const key of baseKeys) {
    const val = dict[key];
    if (typeof val !== 'string' || (base[key].trim().length > 0 && val.trim().length === 0)) {
      errors.push(`[${code}] missing or empty key: ${key}`);
      continue;
    }

    const basePh = extractPlaceholders(base[key]);
    const locPh = extractPlaceholders(val);
    if (basePh.join(',') !== locPh.join(',')) {
      errors.push(
        `[${code}] placeholder mismatch on "${key}": expected [${basePh.join(', ')}], got [${locPh.join(', ')}]`,
      );
    }

    // Flag long ASCII-only sentences that are identical to English in CJK/Korean locales
    if (
      (code === 'zh' || code === 'zh-TW' || code === 'yue' || code === 'ja' || code === 'ko') &&
      val === base[key] &&
      val.length >= 4 &&
      /[a-z]{3,}/i.test(val) &&
      !ALLOW_IDENTICAL_RE.test(val)
    ) {
      untranslated.push(`[${code}] ${key} = "${val}"`);
    }
  }

  for (const key of Object.keys(dict)) {
    if (!(key in base)) {
      errors.push(`[${code}] orphan key not in en.ts: ${key}`);
    }
  }
}

if (warnUntranslated && untranslated.length > 0) {
  console.warn(`check-i18n: ${untranslated.length} possibly untranslated string(s):`);
  for (const line of untranslated) console.warn(`  - ${line}`);
}

if (errors.length > 0) {
  console.error(`check-i18n: FAILED (${errors.length} error(s))`);
  for (const err of errors.slice(0, 50)) console.error(`  - ${err}`);
  if (errors.length > 50) console.error(`  ... and ${errors.length - 50} more`);
  process.exit(1);
}

console.log(
  `check-i18n: ok — ${LOCALES.length} locales × ${baseKeys.length} keys verified` +
    (untranslated.length > 0 ? ` (${untranslated.length} English-identical strings; run with --warn-untranslated to inspect)` : ''),
);
