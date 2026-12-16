#!/usr/bin/env node
// Builds assets/share-preview.png (1200x630), the picture shown when an ABLE link is shared.
//   node scripts/dashboard/build-share-image.mjs
// Carries no scores or ranks, so it does not go stale when results change. Needs Chrome, and
// network access for the Inter font.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const logo = readFileSync(join(root, 'assets/cht-chrome/footer.html'), 'utf8')
  .match(/<img alt="Center for Humane Technology"[^>]*src="(data:image\/svg\+xml;base64,[^"]+)"/)[1];
const html = `<!doctype html><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;700;800&display=block" rel="stylesheet">
<style>
  * { margin:0; box-sizing:border-box; }
  body { width:1200px; height:630px; background:#1e2a5e; color:#fff; font-family:Inter,sans-serif;
         padding:64px 72px; display:flex; flex-direction:column; justify-content:space-between; }
  .name { font-size:44px; font-weight:800; letter-spacing:.01em; }
  .full { font-size:25px; font-weight:500; color:#7ee8d0; margin-top:6px; }
  h1 { font-size:76px; line-height:1.1; font-weight:800; letter-spacing:-.02em; max-width:1000px; }
  .foot { display:flex; justify-content:space-between; align-items:flex-end; }
  .foot p { font-size:27px; line-height:1.4; font-weight:500; max-width:720px; color:#dfe4f5; }
  .foot img { width:176px; height:auto; }
</style>
<div><div class="name">ABLE</div><div class="full">Anthropomorphic Behavior in LLM Evaluation</div></div>
<h1>Which AI models are least anthropomorphic?</h1>
<div class="foot"><p>How often AI models talk as if they were people, tested in conversations with simulated children and adults.</p><img src="${logo}"></div>`;
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.setContent(html, { waitUntil: 'networkidle' });
await page.evaluate(() => document.fonts.ready);
if (!(await page.evaluate(() => document.fonts.check('800 76px Inter')))) throw new Error('Inter did not load');
await page.screenshot({ path: join(root, 'assets/share-preview.png') });
await browser.close();
console.log('wrote assets/share-preview.png');
