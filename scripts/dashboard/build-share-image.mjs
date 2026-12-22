#!/usr/bin/env node
// Builds assets/share-preview.png (1200x630), the picture shown when an ABLE link is shared.
//   node scripts/dashboard/build-share-image.mjs
// Carries no names or scores: the chart is illustrative (owner, 2026-12-18), so it does not go
// stale when results change, and its dot colors follow no real ranking. Needs Chrome, and
// network access for the Inter font. After changing the picture, bump the `?v=N` on the image URL in
// the four pages and their builders, or LinkedIn and others keep showing their cached copy.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const logo = readFileSync(join(root, 'assets/cht-chrome/footer.html'), 'utf8')
  .match(/<img alt="Center for Humane Technology"[^>]*src="(data:image\/svg\+xml;base64,[^"]+)"/)[1];
// Illustrative only: no names, no numbers, and the dot colors follow no real ranking.
const widths = [62, 84, 92, 108, 131, 140, 163, 181, 196, 214, 228, 241, 256];
const names = [62, 74, 48, 66, 80, 70, 58, 86, 72, 64, 76, 54, 68];
const dots = ['#8a93b8', '#b9a6e0', '#8fc9b8', '#c8b48a', '#8a93b8', '#a9bfe6', '#c9a3a3', '#8fc9b8', '#b9a6e0', '#c8b48a', '#a9bfe6', '#c9a3a3', '#8a93b8'];
const rows = widths.map((s, i) => `<div class="row"><span class="rk">${i + 1}</span><span class="dot" style="background:${dots[i]}"></span><span class="nm" style="width:${names[i]}px"></span><span class="co" style="width:${names[i] * 0.45 + 14}px"></span><div class="plot"><div class="bar" style="width:${s}px"></div></div></div>`).join('');
const html = `<!doctype html><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;600;700;800&display=block" rel="stylesheet">
<style>
  * { margin:0; box-sizing:border-box; }
  body { width:1200px; height:630px; background:#1e2a5e; color:#fff; font-family:Inter,sans-serif; overflow:hidden; position:relative; }
  .left { position:absolute; left:72px; top:64px; bottom:56px; width:520px; display:flex; flex-direction:column; justify-content:space-between; }
  .name { font-size:44px; font-weight:800; letter-spacing:.01em; }
  .full { font-size:22px; font-weight:500; color:#7ee8d0; margin-top:6px; }
  h1 { font-size:62px; line-height:1.08; font-weight:800; letter-spacing:-.02em; }
  .foot { display:flex; justify-content:space-between; align-items:flex-end; gap:24px; }
  .sub { font-size:22px; line-height:1.4; font-weight:500; color:#dfe4f5; max-width:330px; }
  .foot img { width:150px; height:auto; }
  .card { position:absolute; left:650px; top:70px; width:620px; height:640px; background:#fff; border-radius:14px;
          box-shadow:0 18px 50px rgba(0,0,0,.35); padding:10px 0 0 26px; color:#1e2a5e; }
  .ctl { display:flex; gap:10px; margin-bottom:18px; }
  .ctl span { height:30px; border:1.5px solid #d6d9e3; border-radius:6px; }
  .hd { display:flex; font-size:13px; font-weight:600; color:#555; padding:0 0 8px 6px; border-bottom:1px solid #e3e5ea; }
  .hd .a { width:204px; }
  .row { display:flex; align-items:center; height:42px; border-bottom:1px solid #eceef2; padding-left:6px; }
  .rk { width:26px; font-size:16px; font-weight:700; color:#4b5170; text-align:right; margin-right:12px; }
  .dot { width:13px; height:13px; border-radius:50%; margin-right:8px; flex:none; }
  .nm { height:11px; border-radius:6px; background:#2a3566; margin-right:6px; flex:none; }
  .co { height:8px; border-radius:4px; background:#c9ccd6; flex:none; }
  .plot { position:absolute; left:258px; right:0; height:22px;
          background: repeating-linear-gradient(90deg, transparent 0 119px, #e6e8ee 119px 120px); }
  .bar { height:100%; background:#1e2a5e; }
</style>
<div class="left">
  <div><div class="name">ABLE</div><div class="full">Anthropomorphic Behavior in LLM Evaluation</div></div>
  <h1>Which AI models are least anthropomorphic?</h1>
  <div class="foot"><p class="sub">Tested with simulated children and adults.</p><img src="${logo}"></div>
</div>
<div class="card">
  ${rows}
</div>`;
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
await page.setContent(html, { waitUntil: 'networkidle' });
await page.evaluate(() => document.fonts.ready);
if (!(await page.evaluate(() => document.fonts.check('800 62px Inter')))) throw new Error('Inter did not load');
await page.screenshot({ path: join(root, 'assets/share-preview.png') });
await browser.close();
console.log('wrote assets/share-preview.png');
