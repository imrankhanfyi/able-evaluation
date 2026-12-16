#!/usr/bin/env node
// ============================================================================
// AI Pulse — Pulse 119: does the OFFLINE dashboard load and paint over file://?
// ============================================================================
//
// The served build carries no embedded data (Pulse 119), so the double-click
// copy is built separately by scripts/build-offline-dashboard.mjs into the
// gitignored tools/bundles/. This opens that file over file:// — no server, so
// there is no port whose identity could be wrong — and asserts the children
// leaderboard renders (`.summary-row`, the harness's own leaderboard selector)
// with zero error-level console messages and zero page errors.
//
// ONE EXEMPTION, printed with its count: Chrome logs "Access to fetch at
// 'file://…' … blocked by CORS policy", plus its paired "Failed to load resource:
// net::ERR_FAILED" for the same local .json URL, for the page's fetch-first data load.
// That is the browser reporting the designed fallback (fetch fails over file://,
// the page then reads the embed), not the page erroring, and it cannot be
// removed without changing how the SERVED page loads its data. Anything else at
// error level — including any pageerror — fails.
//
// It proves the file loads and paints, NOT that it looks right: the owner's
// spot-check of the offline file is still owed.
//
// Usage: node scripts/dashboard/render-check.mjs [--file tools/bundles/index-offline.html] [--shots <dir>]
// Exit: 0 all checks pass, 1 a check failed, 3 harness error.
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const argv = process.argv.slice(2);
const flag = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 ? (argv[i + 1] ?? d) : d; };
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const FILE = path.resolve(flag('--file', path.join(REPO_ROOT, 'tools/bundles/index-offline.html')));
const SHOTS = flag('--shots') ? path.resolve(flag('--shots')) : null;

let pass = 0, fail = 0;
function record(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? ' — ' + String(detail).slice(0, 400) : ''}`); }
}

let browser;
try {
  if (!fs.existsSync(FILE)) throw new Error(`no such file: ${FILE} — run scripts/build-offline-dashboard.mjs first`);
  browser = await chromium.launch({ channel: 'chrome' });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  for (const width of [1440, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push({ text: m.text(), url: m.location()?.url || '' }); });
    page.on('pageerror', (e) => errors.push({ text: `pageerror: ${e.message}`, url: '' }));
    await page.goto(pathToFileURL(FILE).href, { waitUntil: 'load', timeout: 30000 });
    const rendered = await page.waitForSelector('.summary-row', { timeout: 25000 }).then(() => true, () => false);
    const rows = await page.locator('.summary-row').count();
    await page.waitForTimeout(600);
    record(`offline ${width}: children leaderboard rendered over file:// (${rows} rows)`, rendered && rows > 0);
    const localJson = (u) => /^file:\/\/.*\.json$/.test(u);
    const corsFallback = errors.filter((e) =>
      /^Access to fetch at 'file:\/\/[^']*\.json' from origin 'null' has been blocked by CORS policy/.test(e.text) ||
      (e.text === 'Failed to load resource: net::ERR_FAILED' && localJson(e.url)));
    const real = errors.filter((e) => !corsFallback.includes(e)).map((e) => e.text + (e.url ? ' @ ' + e.url : ''));
    console.log(`INFO  offline ${width}: ${corsFallback.length} file:// CORS fetch-fallback message(s) exempted`);
    record(`offline ${width}: zero console errors (beyond the file:// fetch fallback)`, real.length === 0, real.join(' | '));
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `offline-${width}.png`) });
    await ctx.close();
  }
} catch (e) {
  console.log(`HARNESS ERROR ${e.message}`);
  if (browser) await browser.close();
  process.exit(3);
}
await browser.close();
console.log(`\nTALLY ${pass + fail} checks: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
