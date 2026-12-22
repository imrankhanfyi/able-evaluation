#!/usr/bin/env node
// Builds /roadmap.html (repo root) from docs/reports/v2-roadmap.md.
// Self-contained: no fetch, no external scripts. CSS copied from build-site-preview.mjs.
// CHT's header and footer come from the one canonical source in assets/cht-chrome/ (inlined).
// Usage: node docs/flight-packet/methodology-review/build-roadmap-page.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromeBlocks } from '../../../assets/cht-chrome/chrome.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const md = readFileSync(join(root, 'docs/reports/v2-roadmap.md'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

const lines = md.split('\n');
let title = '', out = [], para = [], list = null, open = false;
const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } };
const flushList = () => { if (list) { out.push('<ul>' + list.map((t) => `<li>${inline(t)}</li>`).join('') + '</ul>'); list = null; } };
const closeCard = () => { if (open) { out.push('</section>'); open = false; } };
for (const raw of lines) {
  const line = raw.replace(/\s+$/, '');
  let m;
  if ((m = /^# (.+)$/.exec(line))) { title = m[1]; continue; }
  if ((m = /^## (.+)$/.exec(line))) { flushPara(); flushList(); closeCard(); out.push(`<section class="card"><h2>${inline(m[1])}</h2>`); open = true; continue; }
  if ((m = /^- (.+)$/.exec(line))) { flushPara(); (list ||= []).push(m[1]); continue; }
  if (/^\s+\S/.test(line) && list) { list[list.length - 1] += ' ' + line.trim(); continue; }
  if (line.trim() === '') { flushPara(); flushList(); continue; }
  flushList(); para.push(line.trim());
}
flushPara(); flushList(); closeCard();

const css = `
  :root { --bg-body:#f5f3ee; --bg-card:#fff; --border:#d6d3d1; --text:#1c1917; --text-secondary:#57534e;
          --text-stone:#78716c; --navy:#1e2a5e; --mint-light:#e0f5ef; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:'Inter', -apple-system, system-ui, sans-serif; background:var(--bg-body); color:var(--text); line-height:1.6; }
  .note { background:#fff7e6; border-bottom:1px solid #f0d9a8; padding:8px 24px; font-size:13px; color:#7a5a12; }
  .main { max-width:860px; margin:0 auto; padding:24px; }
  .card { background:var(--bg-card); border:1px solid var(--border); border-radius:12px; padding:32px 40px; margin-bottom:20px; }
  h1 { font-size:28px; margin:0 0 20px; color:var(--navy); }
  h2 { font-size:20px; margin:0 0 12px; color:var(--navy); }
  p, li { font-size:15.5px; }
  .card p, .card ul { max-width:80ch; }
  .card > p > strong:first-child { color:var(--navy); }
  .card li > strong:first-child { font-weight:600; color:#3d3833; }
  a { color:var(--navy); text-underline-offset:2px; word-break:break-word; }
  @media (max-width: 860px) { .card { padding:20px; } .main { padding:12px; } }
`;

const chrome = chromeBlocks();
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="Open questions and possible improvements for a future version of ABLE, an evaluation of anthropomorphic behavior in AI models.">
<meta property="og:type" content="website">
<meta property="og:title" content="ABLE — where it could go next">
<meta property="og:site_name" content="Center for Humane Technology">
<meta property="og:description" content="Open questions and possible improvements for a future version of ABLE, an evaluation of anthropomorphic behavior in AI models.">
<meta property="og:url" content="https://able.humanetech.com/roadmap">
<meta property="og:image" content="https://able.humanetech.com/assets/share-preview.png?v=2">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="ABLE: Which AI models are least anthropomorphic? Center for Humane Technology">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="https://able.humanetech.com/assets/share-preview.png?v=2">
<style>${css}</style>
${chrome.head}
</head>
<body>
${chrome.header}
<div class="note"><a href="index.html">&larr; Back to the ABLE leaderboard</a> &middot; <a href="methodology.html">How ABLE works (methodology)</a></div>
<div class="main">
<h1>${esc(title)}</h1>
${out.join('\n')}
</div>
${chrome.footer}
</body></html>
`;
writeFileSync(join(root, 'roadmap.html'), html);
console.log('wrote roadmap.html', html.length, 'bytes');
