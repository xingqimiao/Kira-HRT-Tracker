#!/usr/bin/env node
/**
 * Architecture boundary guardrail (dependency visibility & platform purity).
 *
 * Enforces three invariants:
 *   1. `server/src/**` must never import frontend UI/hooks/services/pages/utils
 *      directly (use `shared/` instead).
 *   2. `shared/**` must stay platform-neutral — no browser DOM/storage globals
 *      and no Node/server imports.
 *   3. `src/**` must never import from `server/`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (name === 'node_modules' || name === 'dist') continue;
      walk(full, out);
    } else if (name.endsWith('.ts') || name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

const violations = [];
const importRe = /(?:from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\))/g;

// 1. Server must not reach into frontend src/{utils,components,pages,hooks,services,contexts,ui}
for (const file of walk(join(root, 'server', 'src'))) {
  const rel = relative(root, file).replace(/\\/g, '/');
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(importRe)) {
    const spec = match[1] ?? match[2];
    if (/(?:^|\/)src\/(utils|components|pages|hooks|services|contexts|ui)\//.test(spec)) {
      violations.push(`${rel}: server imports frontend module "${spec}" (move shared logic to shared/)`);
    }
  }
}

// 2. shared/ must stay free of DOM/browser storage and server/Node-only imports
const forbiddenSharedGlobals = /\b(window|document|localStorage|sessionStorage|navigator|HTMLElement)\b/;
for (const file of walk(join(root, 'shared'))) {
  const rel = relative(root, file).replace(/\\/g, '/');
  const text = readFileSync(file, 'utf8');
  // Strip comments so explanatory comments don't trigger false positives.
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const globalMatch = forbiddenSharedGlobals.exec(stripped);
  if (globalMatch) {
    violations.push(`${rel}: shared module references browser global "${globalMatch[1]}"`);
  }
  for (const match of stripped.matchAll(importRe)) {
    const spec = match[1] ?? match[2];
    if (spec.startsWith('node:') || spec === 'pg' || /(?:^|\/)(src|server)\//.test(spec)) {
      violations.push(`${rel}: shared module imports platform-specific "${spec}"`);
    }
  }
}

// 3. Frontend src/ must not import from server/
for (const file of walk(join(root, 'src'))) {
  const rel = relative(root, file).replace(/\\/g, '/');
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(importRe)) {
    const spec = match[1] ?? match[2];
    if (/(?:^|\/)server\//.test(spec)) {
      violations.push(`${rel}: frontend imports server module "${spec}"`);
    }
  }
}

if (violations.length > 0) {
  console.error('check-architecture: FAILED');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log('check-architecture: ok — dependency boundaries verified');
