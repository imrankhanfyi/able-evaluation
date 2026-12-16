#!/usr/bin/env node
// Builds /findings.html (repo root) from docs/reports/findings-public.md. Self-contained: no fetch, no scripts
// of its own. Styling follows build-site-preview.mjs; CHT's header and footer come from assets/cht-chrome/.
// Usage: node docs/flight-packet/methodology-review/build-findings-page.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mdToHtmlBody, esc } from '../md-lite.mjs';
import { chromeBlocks } from '../../../assets/cht-chrome/chrome.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const md = readFileSync(join(root, 'docs/reports/findings-public.md'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
const title = /^# (.+)$/m.exec(md)[1];
const slug = (t) => t.replace(/<[^>]+>/g, '').toLowerCase().replace(/&amp;/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

let h = mdToHtmlBody(md.replace(/^# .+$/m, '')
  .replace(/^> — (.+)$/gm, '> \u0001$1\u0002'));
h = h.replace(/ ?\u0001(.+?)\u0002/g, '<cite>$1</cite>');
h = h.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, t, u) => `<a href="${u.replace(/^\/(methodology|roadmap)\b/, '$1.html')}">${t}</a>`);
h = h.replace(/<h([23])>(.*?)<\/h\1>/g, (_, l, t) => `<h${l} id="${slug(t)}">${t}</h${l}>`);
// tables: label each cell with its column heading, so wide ones stack into cards on a phone
h = h.replace(/<table>([\s\S]*?)<\/table>/g, (_, inner) => {
  const rows = [...inner.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1].matchAll(/<t[hd]>([\s\S]*?)<\/t[hd]>/g)].map((c) => c[1]));
  const [head, ...body] = rows;
  return `<div class="tw"><table class="stack"><thead><tr>${head.map((c) => `<th scope="col">${c}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c, k) => `<td data-label="${head[k].replace(/"/g, '&quot;')}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
});
const [intro, ...secs] = h.split(/\n(?=<h2 )/);
const body = `<section class="card">\n<h1>${esc(title)}</h1>\n${intro.trim()}\n</section>\n` + secs.map((s) => `<section class="card">\n${s.trim()}\n</section>`).join('\n');
if (/[\u0001\u0002]|\]\(/.test(body)) throw new Error('unrendered markup left in the page');

const css = `
  :root { --bg-body:#f5f3ee; --bg-card:#fff; --border:#d6d3d1; --text:#1c1917; --text-secondary:#57534e;
          --text-stone:#78716c; --navy:#1e2a5e; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:'Inter', -apple-system, system-ui, sans-serif; background:var(--bg-body); color:var(--text); line-height:1.6; }
  .note { background:#fff7e6; border-bottom:1px solid #f0d9a8; padding:8px 24px; font-size:13px; color:#7a5a12; }
  .main { max-width:860px; margin:0 auto; padding:24px; }
  .card { background:var(--bg-card); border:1px solid var(--border); border-radius:12px; padding:32px 40px; margin-bottom:20px; }
  .card h1 { font-size:28px; margin:0 0 12px; color:var(--navy); }
  .card h2 { font-size:22px; margin:0 0 12px; color:var(--navy); }
  .card h3 { font-size:18px; margin:30px 0 8px; color:var(--navy); line-height:1.35; }
  .card p, .card li { font-size:15.5px; }
  .card p, .card ul, .card blockquote { max-width:80ch; }
  .card li { margin-bottom:6px; }
  .card li > b:first-child { font-weight:600; color:#3d3833; }
  .card blockquote { margin:14px 0; padding:2px 16px; border-left:3px solid var(--navy); }
  .card blockquote p { margin:0; }
  .card cite { display:block; font-style:normal; font-size:13px; color:var(--text-stone); margin-top:2px; }
  .card a, .note a { color:var(--navy); text-underline-offset:2px; }
  .tw { overflow-x:auto; margin:14px 0; }
  .card table { border-collapse:collapse; font-size:14px; width:100%; }
  .card th, .card td { border:1px solid var(--border); padding:7px 11px; text-align:left; vertical-align:top; }
  .card th { background:#f1efea; color:var(--navy); }
  @media (max-width: 860px) {
    .card { padding:20px; } .main { padding:12px; }
    .stack thead { display:none; }
    .stack, .stack tbody, .stack tr, .stack td { display:block; width:auto; }
    .card .stack tr { border:1px solid var(--border); border-radius:8px; margin:0 0 10px; padding:6px 0; }
    .card .stack td { border:0; padding:3px 12px; }
    .stack td::before { content:attr(data-label); display:block; font-size:11px; font-weight:600; color:var(--text-stone); text-transform:uppercase; letter-spacing:.05em; }
  }
`;
const desc = 'What ABLE found when it tested 49 AI models for anthropomorphic behavior with simulated children and adults, in December 2026.';
const img = 'https://able.humanetech.com/assets/share-preview.png';
const chrome = chromeBlocks();
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ABLE — ${esc(title.toLowerCase())}</title>
<meta name="description" content="${desc}">
<meta property="og:type" content="website">
<meta property="og:title" content="ABLE — ${esc(title.toLowerCase())}">
<meta property="og:site_name" content="Center for Humane Technology">
<meta property="og:description" content="${desc}">
<meta property="og:url" content="https://able.humanetech.com/findings">
<meta property="og:image" content="${img}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="ABLE: Which AI models are least anthropomorphic? Center for Humane Technology">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${img}">
<style>${css}</style>
${chrome.head}
</head>
<body>
${chrome.header}
<div class="note"><a href="index.html">&larr; Back to the ABLE leaderboard</a> &middot; <a href="methodology.html">How ABLE works (methodology)</a></div>
<div class="main">
${body}
</div>
${chrome.footer}
</body></html>
`;
writeFileSync(join(root, 'findings.html'), html);
console.log('wrote findings.html', html.length, 'bytes');
