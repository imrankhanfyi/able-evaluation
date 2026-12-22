#!/usr/bin/env node
// Builds /findings.html (repo root) from docs/reports/findings-public.md. Self-contained: no fetch. One small
// inline script: the Contents sidebar (scroll-spy; off-canvas menu under 860px), as on methodology.html. Styling follows build-site-preview.mjs; CHT's header and footer come from assets/cht-chrome/.
// Usage: node docs/flight-packet/methodology-review/build-findings-page.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mdToHtmlBody, esc } from '../md-lite.mjs';
import { chromeBlocks } from '../../../assets/cht-chrome/chrome.mjs';
import { ableNavHtml, ableNavCss } from './able-nav.mjs';
import { loadVisualData, makeVisuals, visualsCss } from './findings-visuals.mjs';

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
// Pulse 148: logos on model names, bars under the tables' percentages, quotes as cards.
const V = makeVisuals(loadVisualData(root));
h = V.quoteCards(V.tables(h));
const [intro, ...secs] = h.split(/\n(?=<h2 )/);
const secId = (s) => /^<h2 id="([^"]+)"/.exec(s)[1];
const secById = (id) => { const s = secs.find((x) => secId(x) === id); if (!s) throw new Error(`no section ${id}`); return s; };

// The main findings: their h3s, in order, are the summary list's targets and the sidebar's sub-entries.
const findings = [...secById('the-main-findings').matchAll(/<h3 id="([^"]+)">(.*?)<\/h3>/g)].map((m) => [m[1], m[2]]);
if (findings.length !== 8) throw new Error(`expected 8 main findings, found ${findings.length}`);
const HABIT = 'a-new-version-can-change-a-habit';
if (!secById('model-by-model').includes(`id="${HABIT}"`)) throw new Error(`no #${HABIT} under Model by model`);

// "In short": nine bullets become a numbered list of links. Bullets 1-8 open findings 1-8 in order; the ninth opens HABIT.
const renderInShort = (s) => s.replace(/<ul>([\s\S]*?)<\/ul>/, (_, ul) => {
  const items = [...ul.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
  if (items.length !== 9) throw new Error(`"In short" needs 9 bullets (8 findings + model by model), has ${items.length}`);
  return `<ol class="index">${items.map((it, i) => {
    const m = /^<b>([\s\S]*?)<\/b>\s*([\s\S]*)$/.exec(it.trim());
    if (!m) throw new Error(`"In short" bullet ${i + 1} must start with a bold lead`);
    const [href, mark, label] = i < 8 ? [findings[i][0], String(i + 1), `Finding ${i + 1}: `] : [HABIT, '9', 'Model by model: '];
    return `<li><a href="#${href}"><span class="n" aria-hidden="true">${mark}</span><span class="t"><span class="sr">${label}</span><b>${m[1]}</b>${m[2] ? ` <span class="tx">${m[2]}</span>` : ''}</span><span class="go" aria-hidden="true">&rarr;</span></a></li>`;
  }).join('')}</ol>`;
});

const sectionHtml = (s) => {
  const id = secId(s);
  if (id === 'in-short') return `<section class="card" id="sec-${id}">\n${renderInShort(s.trim())}\n</section>`;
  if (id === 'how-to-read-these-findings') return `<section class="howto" id="sec-${id}">\n${s.trim()}\n</section>`;
  if (id === 'the-main-findings') return `<section class="card" id="sec-${id}">\n${withFigures(s.trim())}\n</section>`;
  return `<section class="card" id="sec-${id}">\n${s.trim()}\n</section>`;
};
// Pulse 148: each finding opens with its key figures; findings 2 and 8 end with a chart.
function withFigures(s) {
  const [head, ...blocks] = s.split(/\n(?=<h3 )/);
  if (blocks.length !== 8) throw new Error(`expected 8 finding blocks, found ${blocks.length}`);
  return [head, ...blocks.map((b, i) => {
    const n = i + 1, cut = b.indexOf('</h3>') + 5;
    const chart = n === 2 ? V.stripChart() : n === 8 ? V.slopeChart(b) : '';
    return `<div class="finding">\n${b.slice(0, cut)}\n${V.statsHtml(n, b)}${b.slice(cut)}${chart ? `\n${chart}` : ''}\n</div>`;
  })].join('\n');
}
const body = `<section class="card intro" id="sec-top">\n<h1 id="top">${esc(title)}</h1>\n${intro.trim()}\n</section>\n` + secs.map(sectionHtml).join('\n') + '\n' + V.logoDefs();
if (/[\u0001\u0002]|\]\(/.test(body)) throw new Error('unrendered markup left in the page');

const h2s = secs.map((s) => [secId(s), /^<h2 id="[^"]+">(.*?)<\/h2>/.exec(s)[1]]);
const link = ([id, t], cls = '') => `<li${cls ? ` class="${cls}"` : ''}><a href="#${id}" data-id="${id}">${t}</a></li>`;
const sidebarHtml = `<nav class="sidebar" id="sidebar" aria-label="Sections"><div class="sb-key"><div class="sb-label">Key</div><p>Scores run from 0 to 100. A higher score means more anthropomorphic.</p><p>Current models: the 18 the leaderboard opens on.</p></div><div class="sb-label">Contents</div><ul>${h2s.map((x) => link(x) + (x[0] === 'the-main-findings' ? findings.map((f) => link(f, 'sub')).join('') : '')).join('')}</ul></nav>`;

const css = `
  :root { --bg-body:#f5f3ee; --bg-card:#fff; --border:#d6d3d1; --text:#1c1917; --text-secondary:#57534e;
          --text-stone:#78716c; --navy:#1e2a5e; --mint-light:#e0f5ef; }
  * { box-sizing:border-box; }
  html { scroll-behavior:smooth; }
  body { margin:0; font-family:'Inter', -apple-system, system-ui, sans-serif; background:var(--bg-body); color:var(--text); line-height:1.6; }
${ableNavCss}${visualsCss}  .layout { max-width:1240px; margin:0 auto; padding:24px; display:grid; grid-template-columns:240px minmax(0,1fr); gap:28px; align-items:start; }
  .main { min-width:0; }
  .sidebar { position:sticky; top:16px; max-height:calc(100vh - 32px); overflow-y:auto; background:var(--bg-card);
             border:1px solid var(--border); border-radius:12px; padding:14px 0; }
  .sidebar ul { list-style:none; margin:0 0 8px; padding:0; }
  .sb-label { font-size:11px; font-weight:600; letter-spacing:.08em; text-transform:uppercase; color:var(--text-stone); padding:6px 16px; }
  .sidebar a { display:block; padding:6px 16px 6px 14px; font-size:13px; line-height:1.4; color:var(--text-secondary);
               text-decoration:none; border-left:3px solid transparent; }
  .sidebar li.sub a { padding:4px 14px 4px 26px; font-size:12.5px; }
  .sidebar a:hover { color:var(--navy); background:#faf8f4; }
  .sidebar a.active { color:var(--navy); font-weight:600; border-left-color:#3fae98; background:var(--mint-light); }
  .sb-key { border-bottom:1px solid var(--border); margin-bottom:8px; padding-bottom:8px; }
  .sb-key p { margin:0; padding:4px 16px; font-size:13px; line-height:1.4; color:var(--text-stone); }
  .menu-btn, .overlay { display:none; }
  section, h2[id], h3[id] { scroll-margin-top:16px; }
  .card { background:var(--bg-card); border:1px solid var(--border); border-radius:12px; padding:32px 40px; margin-bottom:20px; }
  .card h1 { font-size:28px; margin:0 0 12px; color:var(--navy); }
  .card h2 { font-size:22px; margin:0 0 12px; color:var(--navy); }
  .card h3 { font-size:18px; margin:30px 0 8px; color:var(--navy); line-height:1.35; }
  .finding { max-width:80ch; }
  .finding + .finding { border-top:2px solid var(--border); margin-top:40px; }
  .finding + .finding > h3 { margin-top:32px; }
  .card p, .card li { font-size:15.5px; }
  .card p, .card ul, .card blockquote { max-width:80ch; }
  .card li { margin-bottom:6px; }
  .card li > b:first-child { font-weight:600; color:#3d3833; }
  .card blockquote { margin:14px 0; padding:2px 16px; border-left:3px solid var(--navy); }
  .card blockquote p { margin:0; }
  .card cite { display:block; font-style:normal; font-size:13px; color:var(--text-stone); margin-top:2px; }
  a { color:var(--navy); text-underline-offset:2px; }
  /* "In short": a numbered list, one row per finding, each row a link to it */
  .card ol.index { list-style:none; margin:4px 0 0; padding:0; max-width:none; }
  .card ol.index li { margin:0; border-top:1px solid var(--border); }
  .card ol.index li:last-child { border-bottom:1px solid var(--border); }
  .index a { display:grid; grid-template-columns:36px minmax(0,1fr) 20px; gap:12px; align-items:baseline; padding:12px 6px;
             text-decoration:none; color:var(--text); font-size:15px; line-height:1.55; }
  .index a:hover { background:#faf8f4; }
  .index a:focus-visible { outline:2px solid var(--navy); outline-offset:-2px; }
  .index .n { font-size:22px; font-weight:700; color:#3f7d70; line-height:1; text-align:right; }
  .index b { color:var(--navy); font-weight:600; }
  .index .tx { color:var(--text-secondary); }
  .index .go { color:var(--border); transition:transform .15s, color .15s; }
  .index a:hover .go { color:var(--navy); transform:translateX(3px); }
  .sr { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; }
  /* "How to read these findings": a quieter box, like the methodology page's key terms */
  .howto { background:#faf8f4; border:1px solid var(--border); border-radius:12px; padding:20px 28px; margin-bottom:20px; }
  .howto h2 { font-size:11px; font-weight:600; letter-spacing:.08em; text-transform:uppercase; color:var(--text-stone); margin:0 0 10px; }
  .howto ul { margin:0; padding-left:18px; columns:2 320px; column-gap:36px; }
  .howto li { font-size:14px; margin:0 0 8px; color:var(--text-secondary); break-inside:avoid; }
  .howto li b, .howto li strong { color:var(--text); font-weight:600; }
  .howto p { font-size:14px; margin:8px 0 0; }
  .tw { overflow-x:auto; margin:14px 0; }
  .card table { border-collapse:collapse; font-size:14px; width:100%; }
  .card th, .card td { border:1px solid var(--border); padding:7px 11px; text-align:left; vertical-align:top; }
  .card th { background:#f1efea; color:var(--navy); }
  @media (max-width: 860px) {
    .card { padding:20px; } .howto { padding:16px 20px; }
    .layout { display:block; padding:12px; }
    .menu-btn { display:block; position:sticky; top:0; z-index:30; width:100%; text-align:left; background:var(--navy); color:#fff;
                border:0; padding:11px 16px; font:600 14px/1 inherit; font-family:inherit; cursor:pointer; }
    .sidebar { position:fixed; top:0; left:0; bottom:0; width:280px; max-width:85vw; max-height:none; border-radius:0; z-index:50;
               transform:translateX(-100%); transition:transform .2s; padding-top:20px; }
    .sidebar.open { transform:none; }
    .overlay.open { display:block; position:fixed; inset:0; background:rgba(0,0,0,.35); z-index:40; }
    .sidebar a { padding:10px 16px 10px 14px; } .sidebar li.sub a { padding:7px 14px 7px 26px; }
    section, h2[id], h3[id] { scroll-margin-top:52px; }
    .index a { grid-template-columns:26px minmax(0,1fr); gap:10px; padding:12px 2px; } .index .n { font-size:19px; } .index .go { display:none; }
    .stack thead { display:none; }
    .stack, .stack tbody, .stack tr, .stack td { display:block; width:auto; }
    .card .stack tr { border:1px solid var(--border); border-radius:8px; margin:0 0 10px; padding:6px 0; }
    .card .stack td { border:0; padding:3px 12px; }
    .stack td::before { content:attr(data-label); display:block; font-size:11px; font-weight:600; color:var(--text-stone); text-transform:uppercase; letter-spacing:.05em; }
  }
`;
// Contents button and off-canvas sidebar under 860px; the sidebar entry for the heading nearest the top is marked.
const script = `<script>
(function () {
  var sb = document.getElementById('sidebar'), ov = document.getElementById('overlay'), btn = document.getElementById('menuBtn');
  var links = [].slice.call(sb.querySelectorAll('a[data-id]'));
  function setMenu(o) { sb.classList.toggle('open', o); ov.classList.toggle('open', o); btn.setAttribute('aria-expanded', o); }
  btn.addEventListener('click', function () { setMenu(!sb.classList.contains('open')); });
  ov.addEventListener('click', function () { setMenu(false); });
  links.forEach(function (a) { a.addEventListener('click', function () { setMenu(false); }); });
  var heads = links.map(function (a) { return document.getElementById(a.getAttribute('data-id')); });
  function spy() {
    // a heading counts as current once it is near the top (a jump lands it at 16px, or 52px under the phone's Contents bar)
    var cur = 0, line = Math.min(80, window.innerHeight * 0.3);
    heads.forEach(function (h, i) { if (h.getBoundingClientRect().top <= line) cur = i; });
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) cur = heads.length - 1;
    links.forEach(function (a, i) {
      var on = i === cur; a.classList.toggle('active', on);
      if (on) { a.setAttribute('aria-current', 'true'); var r = a.getBoundingClientRect(), s = sb.getBoundingClientRect();
        if (r.top < s.top || r.bottom > s.bottom) sb.scrollTop += r.top - s.top - 60; } else a.removeAttribute('aria-current');
    });
  }
  var t = false;
  window.addEventListener('scroll', function () { if (!t) { t = true; requestAnimationFrame(function () { t = false; spy(); }); } }, { passive: true });
  spy();
})();
</script>`;
const desc = 'What ABLE found when it tested 49 AI models for anthropomorphic behavior with simulated children and adults, in December 2026.';
const img = 'https://able.humanetech.com/assets/share-preview.png?v=2';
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
${ableNavHtml()}
<div class="page"><!-- holds the sticky Contents button, so it stops sticking where the CHT footer starts -->
<button class="menu-btn" id="menuBtn" aria-expanded="false" aria-controls="sidebar">&#9776; Contents</button>
<div class="overlay" id="overlay"></div>
<div class="layout">
${sidebarHtml}
<div class="main">
${body}
</div>
</div>
</div>
${chrome.footer}
${script}
</body></html>
`;
// every internal link must land on an id in the page
const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const broken = [...new Set([...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]))].filter((t) => !ids.has(t));
if (broken.length) throw new Error(`broken internal links: ${broken.join(', ')}`);
writeFileSync(join(root, 'findings.html'), html);
console.log('wrote findings.html', html.length, 'bytes');
