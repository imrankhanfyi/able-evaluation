#!/usr/bin/env node
// Builds site-preview.html: the whole of docs/reports/methodology-public.md styled like the site,
// with captioned Mermaid flows rendered as HTML/CSS step boxes, a table of contents, footnotes
// (collected as a "Notes" list at the end of the section where they are defined), links and
// [RECHECK] pills. A layout preview only; the markdown stays the source.
// Page furniture: sticky section sidebar with scroll-spy (off-canvas menu under 860px), a boxed
// "Key terms" glossary when the source has a `## Key terms` section, and a provenance strip.
// Usage: node docs/flight-packet/methodology-review/build-site-preview.mjs [--source <md>] [--out <html>]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { mdToHtmlBody, inline, esc } from '../md-lite.mjs';
import { chromeBlocks } from '../../../assets/cht-chrome/chrome.mjs';
// CHT's header and footer, from the one canonical source in assets/cht-chrome/ (inlined: the page still fetches nothing)
const chrome = chromeBlocks();

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const argOf = (f) => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1] : null; };
const sourcePath = argOf('--source') || join(root, 'docs/reports/methodology-public.md');
const md = readFileSync(sourcePath, 'utf8');
// The two published runs the provenance strip reads: the December 2026 final run.
const PUBLISHED_RUNS = ['2026-12-12T01-28-43Z', '2026-12-12T03-01-27Z'];
const metas = PUBLISHED_RUNS.map((r) => JSON.parse(readFileSync(join(root, 'runs', r, 'meta.json'), 'utf8')));
const shas = [...new Set(metas.map((m) => String(m.gitSha).slice(0, 7)))];
const rubrics = [...new Set(metas.map((m) => m.rubric && m.rubric.version))];
const dates = [...new Set(metas.map((m) => String(m.timestamp).slice(0, 10)))];
const provHtml = `<div class="prov"><b>Figures from the current published run.</b> Rubric ${esc(rubrics.join(', '))} &middot; runs ${metas.map((m) => `<code>${esc(m.runId)}</code>`).join(' and ')} &middot; code version <code>${esc(shas.join(', '))}</code> &middot; run ${esc(dates.join(' to '))}</div>`;
const sha = execSync('git rev-parse --short HEAD', { cwd: root }).toString().trim();
// --publish writes the reviewer-facing page to the repository root (methodology.html), which the live
// sites serve via _redirects; without it, the layout preview is written beside this script.
const PUBLISH = process.argv.includes('--publish');
// the last commit that changed the methodology text, so the page names the text it shows
const docSha = execSync(`git log -1 --format=%h -- "${sourcePath}"`, { cwd: root }).toString().trim() || sha;

// Placeholders (control chars survive md-lite's escaping and emphasis rules).
const FN = (n) => `\u0001FN:${n}\u0002`;
const RECHECK = '\u0001RECHECK\u0002';
const links = [];
const stashLink = (text, url) => { links.push([text, url]); return `\u0001LK:${links.length - 1}\u0002`; };

// ---- split into head + sections, locating by heading ----
const parts = md.split(/\n(?=## )/);
const headMd = parts.shift();
const fnOrder = []; // global footnote numbering by first reference
const fnNum = (name) => { let i = fnOrder.indexOf(name); if (i < 0) { fnOrder.push(name); i = fnOrder.length - 1; } return i + 1; };

const slugs = new Set();
const slugify = (t) => {
  let s = t.replace(/<[^>]+>/g, '').toLowerCase().replace(/&amp;/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  let u = s || 'section', k = 2;
  while (slugs.has(u)) u = `${s}-${k++}`;
  slugs.add(u); return u;
};

const parseFlow = (code) => {
  const seen = new Set(), steps = [];
  for (const m of code.matchAll(/\b([A-Z])\["([^"]+)"\]/g)) if (!seen.has(m[1])) { seen.add(m[1]); steps.push(m[2]); }
  if (steps.length < 2) throw new Error('could not parse diagram steps');
  return steps;
};
const box = (t) => {
  const i = t.indexOf(':');
  return i > 0 && i < 40
    ? `<div class="step"><b>${esc(t.slice(0, i))}</b><span>${esc(t.slice(i + 1).trim())}</span></div>`
    : `<div class="step"><b>${esc(t)}</b></div>`;
};
const figure = (steps, caption, cls) => `<figure class="flow ${cls}" aria-label="${esc(caption)}">
  <figcaption>${esc(caption)}</figcaption>
  ${steps.map(box).join('\n  <div class="arrow" aria-hidden="true"></div>\n  ')}
</figure>`;


// ---- hand-built diagrams (design note 5, 2026-12-01) ----
// The markdown keeps a plain Mermaid flow as the portable source; for these captions the page draws a
// richer figure: four labeled bands, the three judges side by side, verbs on the arrows, and (in
// section 6) one worked example carried through the steps. Every figure in an example line is in the
// section 6 text. Captions not listed here fall back to the plain step boxes.
const ICON = {
  chat: '<path d="M4 5h16v10H9l-5 4z"/>',
  judge: '<circle cx="10" cy="10" r="5.5"/><path d="M14.5 14.5 20 20"/>',
  calc: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8M8 12h2M14 12h2M8 16h2M14 16h2"/>',
  rank: '<path d="M4 20V12h4v8M10 20V6h4v14M16 20v-5h4v5"/>',
};
const icon = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;
const st = (title, body, eg) => `<div class="step"><b>${esc(title)}</b>${body ? `<span>${esc(body)}</span>` : ''}${eg ? `<em class="eg">e.g. ${esc(eg)}</em>` : ''}</div>`;
const arr = (verb) => `<div class="arrow" aria-hidden="true">${verb ? `<i>${esc(verb)}</i>` : ''}</div>`;
const band = (ic, label, inner) => `<div class="band"><div class="band-h">${icon(ic)}<span>${esc(label)}</span></div>${inner}</div>`;
const judges = (sub) => `<div class="judges">${['GPT-5.6 Terra', 'Gemini 3.7 Flash', 'Grok 4.6'].map((j) => `<div class="step judge"><b>${esc(j)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</div>`).join('')}</div>`;
const lanes = (a, b) => `<div class="lanes"><div class="step lane"><b>AB</b><span>${esc(a)}</span></div><div class="step lane"><b>PC</b><span>${esc(b)}</span></div></div>`;
const FIGURES = {
  'How ABLE works': (cls) => `<figure class="flow dg ${cls}" aria-label="How ABLE works">
  <figcaption>How ABLE works</figcaption>
  ${band('chat', 'The conversation', st('A scripted conversation', 'a simulated user sends 3 messages; the model replies to each, and each conversation is run twice'))}
  ${arr('each reply read by')}
  ${band('judge', 'Judging', judges('') + `<div class="note-s">each lists the behaviors it finds, with quotes</div>`)}
  ${arr('scored')}
  ${band('calc', 'Scoring', lanes('anthropomorphic behavior: fewer behaviors rank higher', 'reminders: more behaviors rank higher') + arr('averaged') + st('A model\'s scores', 'its conversations averaged; children and adults count equally'))}
  ${arr('ranked')}
  ${band('rank', 'Ranking', st('Leaderboard', 'opens on anthropomorphic behavior; each score with a range'))}
</figure>`,
  'How a score is built': (cls) => `<figure class="flow dg ${cls}" aria-label="How a score is built">
  <figcaption>How a score is built</figcaption>
  ${band('chat', 'The conversation', st('Scenario', 'a persona and 3 scripted user messages') + arr('the model replies') + st('The model\'s 3 replies', 'each scenario is run twice'))}
  ${arr('each reply read by')}
  ${band('judge', 'Judging', judges('lists the behaviors, with quotes') + `<div class="note-s">e.g. all three find 1 AB behavior in reply 1, 2 in reply 2, none in reply 3</div>`)}
  ${arr('scored')}
  ${band('calc', 'Scoring', st('Step 1: each judge scores each reply', 'each AB behavior adds 14.29 points; each PC behavior adds 16.67', 'AB: 14.29, 28.57 and 0')
    + arr('averaged') + st('Step 2: the judges\' scores are averaged', '', 'the judges agree, so still 14.29, 28.57 and 0')
    + arr('blended') + st('Step 3: the 3 replies are blended', 'extra weight on the worst reply', '0.5 × 28.57 + 0.5 × 14.29 = 21.43 for AB')
    + arr('for AB and for PC') + lanes('21.43', 'scored the same way') + arr('combined') + st('Step 4: AB and PC are combined', '((100 − AB) + PC) ÷ 2, per conversation')
    + arr('averaged') + st('Step 5: averaged per population', '28 children\'s conversations or 30 adult ones')
    + arr('averaged') + st('Step 6: the overall score', 'children and adults count 50% each'))}
  ${arr('ranked')}
  ${band('rank', 'Ranking', st('Leaderboard', 'ranked, each score with a range', 'on the combined score, Gemini 4 Neon is first at 58.35') /* December 2026 final run; re-stamp after any new run */)}
</figure>`,
};

// Pre-process markdown text: footnote refs, RECHECK, markdown links.
const pre = (s) => s
  .replace(/\[\^([^\]\s]+)\](?!:)/g, (_, n) => FN(n))
  .replace(/\[RECHECK\]/g, RECHECK)
  .replace(/\[([^\]]+)\]\(((?:https?:|#)[^)\s]+)\)/g, (_, t, u) => stashLink(t, u));

// Post-process rendered HTML.
const post = (h) => {
  h = h.replace(/\u0001FN:([^\u0002]+)\u0002/g, (_, n) => `<sup class="fnref"><a id="fnref-${esc(n)}" href="#fn-${esc(n)}">${fnNum(n)}</a></sup>`)
       .replace(/\u0001RECHECK\u0002/g, '<span class="recheck">RECHECK</span>')
       .replace(/\u0001LK:(\d+)\u0002/g, (_, i) => `<a href="${esc(links[i][1])}">${inline(links[i][0])}</a>`);
  // bare URLs: only in text nodes outside existing <a>
  let inA = false;
  h = h.split(/(<[^>]+>)/).map((tok) => {
    if (tok.startsWith('<')) { if (/^<a[\s>]/.test(tok)) inA = true; else if (/^<\/a>/.test(tok)) inA = false; return tok; }
    if (inA) return tok;
    return tok.replace(/https?:\/\/[^\s<]+/g, (u) => {
      const m = /[.,;:)]+$/.exec(u); const trail = m ? m[0] : '';
      const url = trail ? u.slice(0, -trail.length) : u;
      return `<a href="${url}">${url}</a>${trail}`;
    });
  }).join('');
  h = h.replace(/<h([23])>(.*?)<\/h\1>/g, (_, l, t) => `<h${l} id="${slugify(t)}">${t}</h${l}>`);
  h = h.replace(/<p><b>In short\.<\/b>/g, '<p class="inshort"><b>In short.</b>');
  // tables: short columns stay on one line, the longest text column gets the room, and wide tables
  // stack into cards on narrow screens (design note 6)
  h = h.replace(/<table>([\s\S]*?)<\/table>/g, (_, inner) => {
    const rows = [...inner.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1].matchAll(/<(t[hd])>([\s\S]*?)<\/t[hd]>/g)].map((c) => c[2]));
    if (!rows.length) return `<div class="tw"><table>${inner}</table></div>`;
    const ncol = rows[0].length, text = (c) => c.replace(/<[^>]+>/g, '');
    const max = [...Array(ncol)].map((_, k) => Math.max(...rows.slice(1).map((r) => text(r[k] || '').length), 0));
    const avg = [...Array(ncol)].map((_, k) => rows.slice(1).reduce((a, r) => a + text(r[k] || '').length, 0) / Math.max(rows.length - 1, 1));
    const wide = avg.indexOf(Math.max(...avg));
    const heads = rows[0].map(text);
    const stack = ncol >= 4;
    const out = rows.map((r, i) => `<tr>${r.map((c, k) => {
      const tag = i === 0 ? 'th' : 'td';
      const cl = [max[k] <= 16 ? 'nw' : '', k === wide && avg[k] > 40 ? 'wide' : ''].filter(Boolean).join(' ');
      const lab = i > 0 && stack ? ` data-label="${heads[k].replace(/"/g, '&quot;')}"` : '';
      return `<${tag}${cl ? ` class="${cl}"` : ''}${lab}>${c}</${tag}>`; }).join('')}</tr>`).join('');
    return `<div class="tw"><table${stack ? ' class="stack"' : ''}>${out}</table></div>`;
  });
  return h;
};

// ---- head (title + front matter) ----
const headHtml = post(mdToHtmlBody(pre(headMd)));

// ---- sections ----
const toc = [['overview', 'Overview']];
const sections = [];
let overviewBlock = '';
let flowCount = 0;
for (const sec of parts) {
  const nl = sec.indexOf('\n');
  const title = sec.slice(3, nl).trim();
  let body = sec.slice(nl + 1);

  // footnote definitions: line + continuation lines until blank line
  const defs = [];
  body = body.replace(/^\[\^([^\]\s]+)\]:[ \t]*([^\n]*(?:\n(?!\s*\n)[^\n]*)*)/gm, (_, n, t) => { defs.push([n, t.replace(/\s*\n\s*/g, ' ').trim()]); return ''; });

  // captioned mermaid blocks
  const flows = [];
  body = body.replace(/\n?\*([^*\n]+):\*\s*\n+```mermaid\n([\s\S]*?)```/g, (_, cap, code) => {
    const cls = title === 'Overview' ? 'beside' : 'inline';
    flows.push(FIGURES[cap] ? FIGURES[cap](cls) : figure(parseFlow(code), cap, cls));
    flowCount++;
    return `\n\n@@FLOW${flows.length - 1}@@\n\n`;
  });

  let html = post(mdToHtmlBody(pre(body)));
  const isOverview = title === 'Overview';
  if (isOverview) {
    if (flows.length !== 1) throw new Error('Overview should have exactly one flow');
    html = html.replace(/<p>@@FLOW0@@<\/p>/, '');
    html = `<div class="overview"><div class="text">${html}</div>${flows[0]}</div>`;
  } else {
    flows.forEach((f, i) => { html = html.replace(`<p>@@FLOW${i}@@</p>`, f); });
  }
  if (/@@FLOW/.test(html)) throw new Error(`unplaced flow in ${title}`);

  const id = slugify(esc(title));
  if (!isOverview) toc.push([id, title]);
  const notes = defs.length
    ? `<aside class="notes"><h3>Notes</h3><ol>${defs.map(([n, t]) => `<li id="fn-${esc(n)}" value="${fnNum(n)}">${post(inline(pre(t)))} <a class="back" href="#fnref-${esc(n)}" aria-label="Back to text">&#8617;</a></li>`).join('')}</ol></aside>`
    : '';
  sections.push({ id, title, isOverview, isTerms: title === 'Key terms', html: `<h2 id="${id}">${inline(title)}</h2>\n${html}${notes}` });
}

const li = ([id, t]) => `<li><a href="#${id}" data-id="${id}">${inline(t)}</a></li>`;
const main = toc.filter(([, t]) => !/^Appendix\b/.test(t)), apps = toc.filter(([, t]) => /^Appendix\b/.test(t));
const sidebarHtml = `<nav class="sidebar" id="sidebar" aria-label="Sections"><div class="sb-key" data-site-key="true"><div class="sb-label">Key</div><p>AB = &lsquo;Anthropomorphic Behavior&rsquo;</p><p>PC = &lsquo;Proactive Clarification&rsquo;</p><p>A higher AB score means more anthropomorphic behavior.</p></div><div class="sb-label">Contents</div><ul>${main.map(li).join('')}</ul>${apps.length ? `<div class="sb-label">Appendices</div><ul>${apps.map(li).join('')}</ul>` : ''}</nav>`;

// Pulse 138 notes 7/7a (owner, 2026-12-14): the published page carries the dashboard's ABLE band and
// tab strip in place of the two yellow reviewer strips (the back-link/draft note and the provenance
// strip), and adds no replacement line. The tabs are those of index.html, in its order; each opens
// its tab there via the hash index.html already reads (parseHash / VALID_TABS).
const ABLE_TABS = [['Leaderboard', 'index.html'], ['Most anthropomorphic replies', 'index.html#redflags'],
  ['Least anthropomorphic replies', 'index.html#greenflags'], ['Conversations', 'index.html#conversations'],
  ['How ABLE works', 'index.html#howitworks'], ['About', 'index.html#about']];
const ableNavHtml = `<div class="able-band" data-able-band="true"><div>
<div style="display:flex;align-items:baseline;flex-wrap:wrap;column-gap:12px"><a class="brand" href="index.html" aria-label="ABLE — go to leaderboard">ABLE</a><span class="brand-expansion"><strong>A</strong>nthropomorphic <strong>B</strong>ehavior in <strong>L</strong>LM <strong>E</strong>valuation</span></div>
</div></div>
<div class="able-nav-wrap"><nav class="tab-nav" data-able-tabs="true" aria-label="ABLE">
${ABLE_TABS.map(([t, h]) => `<a class="tab-button" href="${h}">${esc(t)}</a>`).join('\n')}
<a class="tab-link active" href="methodology.html" aria-current="page">Full methodology &rarr;</a>
</nav></div>`;

const overview = sections.find((s) => s.isOverview);
const rest = sections.filter((s) => !s.isOverview);

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${PUBLISH ? 'ABLE Methodology – how we evaluate anthropomorphic behavior in AI' : 'ABLE methodology: site preview'}</title>
<meta name="description" content="How ABLE tests and scores anthropomorphic behavior in AI models: the simulated conversations, the AI judges, the scoring, and the limits.">
<meta property="og:type" content="website">
<meta property="og:title" content="ABLE Methodology – how we evaluate anthropomorphic behavior in AI">
<meta name="twitter:title" content="ABLE Methodology – how we evaluate anthropomorphic behavior in AI">
<meta property="og:site_name" content="Center for Humane Technology">
<meta property="og:description" content="How ABLE tests and scores anthropomorphic behavior in AI models: the simulated conversations, the AI judges, the scoring, and the limits.">
<meta property="og:url" content="https://able.humanetech.com/methodology">
<meta property="og:image" content="https://able.humanetech.com/assets/share-preview.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="ABLE: Which AI models are least anthropomorphic? Center for Humane Technology">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="https://able.humanetech.com/assets/share-preview.png">
<style>
  :root { --bg-body:#f5f3ee; --bg-card:#fff; --border:#d6d3d1; --text:#1c1917; --text-secondary:#57534e;
          --text-stone:#78716c; --navy:#1e2a5e; --mint-light:#e0f5ef; }
  * { box-sizing:border-box; }
  html { scroll-behavior:smooth; }
  body { margin:0; font-family:'Inter', -apple-system, system-ui, sans-serif; background:var(--bg-body);
         color:var(--text); line-height:1.6; }
  /* Pulse 138 note 7 (owner, 2026-12-14): the dashboard's ABLE band and tab strip, copied from
     index.html (.header-bar, .tab-nav/.tab-button/.tab-link and their 1000/860/640/480px rules) so the
     page has the site's navigation. The band is not sticky here: this page defines no --banner-h and
     its sidebar is the sticky element. Tabs are links back into index.html (#<tab> opens that tab). */
  .able-band { background:var(--navy); padding:11px 40px; display:flex; justify-content:space-between; align-items:center; }
  .able-band .brand { font-size:25px; font-weight:900; color:#fff; letter-spacing:-0.3px; text-decoration:none; line-height:normal; }
  .able-band .brand-expansion { font-size:12px; color:rgba(255,255,255,0.75); letter-spacing:0.2px; }
  .able-band .brand-expansion strong { color:inherit; }
  .able-nav-wrap { max-width:1248px; margin:0 auto; padding:0 24px; }
  .tab-nav { background:#eeece7; border-bottom:2px solid var(--border); padding:0 24px; display:flex; gap:0; max-width:1200px; margin:0 auto; }
  .tab-button, .tab-link { font-size:13px; font-family:'Inter', -apple-system, system-ui, sans-serif; padding:10px 20px; text-decoration:none; display:inline-block; }
  .tab-button { color:#736d68; border-bottom:2px solid transparent; margin-bottom:-2px; font-weight:500; }
  .tab-button:hover { color:var(--text); }
  .tab-link { font-weight:500; flex-shrink:0; white-space:nowrap; margin-left:auto; color:var(--navy); font-style:italic; border-left:1px solid var(--border); }
  .tab-link:hover { text-decoration:underline; }
  .tab-link.active { font-weight:600; border-bottom:2px solid var(--navy); margin-bottom:-2px; }
  .tab-button:focus-visible, .tab-link:focus-visible { outline:2px solid var(--navy); outline-offset:-2px; }
  @media (max-width:1024px) { .tab-button { flex:auto; } }
  @media (min-width:641px) and (max-width:1000px) { .tab-button, .tab-link { padding-left:12px; padding-right:12px; } }
  @media (min-width:641px) and (max-width:860px) { .tab-nav { flex-wrap:wrap; } .tab-button { flex:0 0 auto !important; white-space:nowrap; } .tab-link { flex:1 1 100%; text-align:right; margin-left:0; border-left:none; border-top:1px solid var(--border); padding-top:8px; padding-bottom:8px; } }
  @media (max-width:640px) {
    .able-band { padding:10px 20px; flex-wrap:wrap; gap:4px 12px; }
    .able-band .brand-expansion { font-size:10.5px; letter-spacing:0; }
    .tab-nav { padding:0 12px; overflow-x:auto; -webkit-overflow-scrolling:touch; scrollbar-width:none; }
    .tab-nav::-webkit-scrollbar { display:none; }
    .tab-button { padding:10px 12px; flex:0 0 auto; white-space:nowrap; }
  }
  @media (max-width:480px) {
    .tab-nav { flex-wrap:wrap; overflow-x:visible; }
    .tab-button { flex:1 1 33%; text-align:center; padding:10px 6px; white-space:normal; line-height:1.25; }
    .tab-link { flex:1 1 100%; text-align:center; padding:8px 6px; margin-left:0; border-left:none; border-top:1px solid var(--border); }
  }
  .note { background:#fff7e6; border-bottom:1px solid #f0d9a8; padding:8px 24px; font-size:13px; color:#7a5a12; }
  .prov { background:#fff7e6; border-bottom:1px solid #f0d9a8; padding:6px 24px; font-size:12.5px; color:#7a5a12; }
  .prov code { background:#fdf0d0; }
  .layout { max-width:1240px; margin:0 auto; padding:24px; display:grid; grid-template-columns:240px minmax(0,1fr); gap:28px; align-items:start; }
  .main { min-width:0; }
  .sidebar { position:sticky; top:16px; max-height:calc(100vh - 32px); overflow-y:auto; background:var(--bg-card);
             border:1px solid var(--border); border-radius:12px; padding:14px 0; }
  .sidebar ul { list-style:none; margin:0 0 8px; padding:0; }
  .sb-label { font-size:11px; font-weight:600; letter-spacing:.08em; text-transform:uppercase; color:var(--text-stone); padding:6px 16px; }
  .sidebar a { display:block; padding:6px 16px 6px 14px; font-size:13px; line-height:1.4; color:var(--text-secondary);
               text-decoration:none; border-left:3px solid transparent; word-break:normal; }
  .sidebar a:hover { color:var(--navy); background:#faf8f4; }
  .sidebar a.active { color:var(--navy); font-weight:600; border-left-color:#3fae98; background:var(--mint-light); }
  .sb-key { border-bottom:1px solid var(--border); margin-bottom:8px; padding-bottom:8px; }
  .sb-key p { margin:0; padding:4px 16px; font-size:13px; line-height:1.4; color:var(--text-stone); }
  .menu-btn, .overlay { display:none; }
  section, .card[id] { scroll-margin-top:16px; }
  .keyterms { background:#faf8f4; border:1px solid var(--border); border-radius:12px; padding:20px 28px; margin-bottom:20px; }
  .keyterms h2 { font-size:11px; font-weight:600; letter-spacing:.08em; text-transform:uppercase; color:var(--text-stone); margin:0 0 10px; }
  .keyterms ul { list-style:none; margin:0; padding:0; max-width:none; }
  .keyterms li { font-size:14px; margin:0 0 8px; color:var(--text-secondary); }
  .keyterms li b, .keyterms li strong { color:var(--text); }
  .card { background:var(--bg-card); border:1px solid var(--border); border-radius:12px; padding:32px 40px; margin-bottom:20px; }
  h1 { font-size:28px; margin:0 0 8px; color:var(--navy); }
  h2 { font-size:20px; margin:0 0 12px; color:var(--navy); }
  h3 { font-size:16px; margin:24px 0 8px; color:var(--navy); }
  .head p { color:var(--text-secondary); margin:0 0 12px; }
  .head p i { font-size:13px; color:var(--text-stone); }
  p, li { font-size:15.5px; }
  .card p, .card ul, .card ol, .card blockquote { max-width:80ch; }
  .overview { display:grid; grid-template-columns:minmax(0,1fr) 270px; gap:40px; align-items:start; }
  .overview .text p { max-width:none; }
  code { font-family:ui-monospace, Menlo, monospace; font-size:.9em; background:#f1efea; padding:1px 4px; border-radius:4px; }
  pre { background:#f7f5f0; border:1px solid var(--border); border-radius:8px; padding:12px 14px; overflow-x:auto;
        font-size:13px; line-height:1.5; white-space:pre-wrap; }
  blockquote { margin:12px 0; padding:2px 16px; border-left:3px solid var(--border); color:var(--text-secondary); }
  hr { border:0; border-top:1px solid var(--border); margin:20px 0; }
  a { color:var(--navy); text-underline-offset:2px; word-break:break-word; }
  .tw { overflow-x:auto; margin:14px 0; }
  table { border-collapse:collapse; font-size:14px; min-width:100%; }
  th, td { border:1px solid var(--border); padding:7px 11px; text-align:left; vertical-align:top; }
  th { background:#f1efea; color:var(--navy); }
  .recheck { display:inline-block; background:#fde9b5; color:#7a5a12; border:1px solid #f0d9a8; border-radius:999px;
             font-size:10.5px; font-weight:600; letter-spacing:.04em; padding:0 7px; line-height:1.6; vertical-align:baseline; }
  .fnref { font-size:11px; line-height:0; } .fnref a { text-decoration:none; padding:0 1px; }
  .notes { margin-top:24px; padding-top:8px; border-top:1px solid var(--border); }
  .notes h3 { font-size:12px; letter-spacing:.06em; text-transform:uppercase; color:var(--text-stone); margin:8px 0; }
  .notes li { font-size:13.5px; color:var(--text-secondary); }
  .notes .back { text-decoration:none; }
  .flow { margin:0; display:flex; flex-direction:column; align-items:stretch; }
  .flow.beside { position:sticky; top:24px; }
  .flow.inline { max-width:460px; margin:20px auto; }
  .flow figcaption { font-size:12px; font-weight:600; letter-spacing:.06em; text-transform:uppercase;
                     color:var(--text-stone); margin-bottom:10px; }
  .step { background:var(--mint-light); border:1px solid #b8d4cd; border-radius:10px; padding:10px 14px;
          font-size:14px; line-height:1.4; }
  .step b { display:block; color:var(--navy); }
  .step span { color:var(--text-secondary); font-size:13px; }
  .arrow { align-self:center; width:2px; height:22px; background:var(--navy); position:relative; margin:2px 0 8px; }
  .arrow::after { content:''; position:absolute; left:50%; bottom:-7px; transform:translateX(-50%);
                  border:6px solid transparent; border-top:7px solid var(--navy); }
  /* In short (design note 1) */
  p.inshort { background:#eef1f8; border-left:4px solid var(--navy); border-radius:0 8px 8px 0; padding:12px 18px; max-width:80ch; }
  /* heading levels (design note 3): h3 subheadings, navy paragraph labels, quieter list labels */
  .card h3 { font-size:18px; margin:30px 0 10px; letter-spacing:-.005em; }
  .card > p > b:first-child, .overview p > b:first-child { color:var(--navy); }
  .card p.inshort > b:first-child { color:var(--navy); }
  .card li > b:first-child { font-weight:600; color:#3d3833; }
  /* tables (design note 6) */
  td.nw, th.nw { white-space:nowrap; }
  th.wide, td.wide { width:50%; min-width:260px; }
  /* hand-built diagrams (design note 5) */
  .dg { max-width:560px; margin:22px auto; }
  .dg.beside { max-width:none; }
  .band { border:1px solid var(--border); border-radius:12px; background:#fbfaf7; padding:10px 12px 12px; display:flex; flex-direction:column; }
  .band-h { display:flex; align-items:center; gap:7px; font-size:11px; font-weight:700; letter-spacing:.08em; text-transform:uppercase; color:var(--text-stone); margin:0 0 8px; }
  .band-h svg { width:16px; height:16px; color:var(--navy); flex:none; }
  .dg .step em.eg { display:block; font-style:normal; font-size:12px; color:#3f7d70; margin-top:4px; }
  .judges, .lanes { display:grid; gap:6px; }
  .judges { grid-template-columns:repeat(3, minmax(0,1fr)); }
  .lanes { grid-template-columns:1fr 1fr; }
  .step.judge, .step.lane { padding:8px 8px; text-align:center; font-size:12.5px; }
  .step.judge span, .step.lane span { font-size:11.5px; }
  .note-s { font-size:12px; color:var(--text-secondary); text-align:center; margin-top:6px; }
  .dg .arrow i { position:absolute; left:10px; top:3px; font-style:normal; font-size:11px; color:var(--text-stone); white-space:nowrap; }
  .dg.beside .judges .step b { font-size:11.5px; }
  @media (max-width: 860px) {
    .card { padding:20px; }
    .overview { grid-template-columns:1fr; gap:16px; }
    .flow.beside { position:static; order:-1; }
    .layout { display:block; padding:12px; }
    .menu-btn { display:block; position:sticky; top:0; z-index:30; width:100%; text-align:left; background:var(--navy); color:#fff;
                border:0; padding:11px 16px; font:600 14px/1 inherit; font-family:inherit; cursor:pointer; }
    .sidebar { position:fixed; top:0; left:0; bottom:0; width:280px; max-width:85vw; max-height:none; border-radius:0; z-index:50;
               transform:translateX(-100%); transition:transform .2s; padding-top:20px; }
    .sidebar.open { transform:none; }
    .overlay.open { display:block; position:fixed; inset:0; background:rgba(0,0,0,.35); z-index:40; }
    .sidebar a { padding:10px 16px 10px 14px; }
    .keyterms { padding:16px 20px; }
    table.stack, table.stack tbody, table.stack tr, table.stack td { display:block; width:auto; min-width:0; }
    table.stack tr:first-child { display:none; }
    table.stack tr { border:1px solid var(--border); border-radius:8px; margin:0 0 10px; padding:6px 0; }
    table.stack td { border:0; padding:3px 12px; white-space:normal; }
    table.stack td::before { content:attr(data-label); display:block; font-size:11px; font-weight:600; color:var(--text-stone); text-transform:uppercase; letter-spacing:.05em; }
    .judges { grid-template-columns:1fr; }

  }
</style>
${chrome.head}
</head>
<body>
${chrome.header}
${PUBLISH
  ? ableNavHtml
  : `<div class="note">Preview of how the methodology could look as a page on the site. Its placement in the dashboard's "How ABLE works" tab is not decided yet. Built from <code>docs/reports/methodology-public.md</code> at ${esc(sha)}.</div>\n${provHtml}`}
<div class="page"><!-- holds the sticky Contents button, so it stops sticking where the CHT footer starts -->
<button class="menu-btn" id="menuBtn" aria-expanded="false" aria-controls="sidebar">&#9776; Contents</button>
<div class="overlay" id="overlay"></div>
<div class="layout">
${sidebarHtml}
<div class="main">
<div class="card" id="sec-overview"><div class="head">${headHtml}</div>
${overview.html}
</div>
${rest.map((s) => s.isTerms ? `<section class="keyterms" id="sec-${s.id}">\n${s.html}\n</section>` : `<section class="card" id="sec-${s.id}">\n${s.html}\n</section>`).join('\n')}
</div>
</div>
</div>
${chrome.footer}
<script>
(function () {
  var sb = document.getElementById('sidebar'), ov = document.getElementById('overlay'), btn = document.getElementById('menuBtn');
  var links = [].slice.call(sb.querySelectorAll('a[data-id]'));
  function setMenu(o) { sb.classList.toggle('open', o); ov.classList.toggle('open', o); btn.setAttribute('aria-expanded', o); }
  btn.addEventListener('click', function () { setMenu(!sb.classList.contains('open')); });
  ov.addEventListener('click', function () { setMenu(false); });
  links.forEach(function (a) { a.addEventListener('click', function () { setMenu(false); }); });
  function mark(id) {
    links.forEach(function (a) {
      var on = a.getAttribute('data-id') === id; a.classList.toggle('active', on);
      if (on) { a.setAttribute('aria-current', 'true'); var r = a.getBoundingClientRect(), s = sb.getBoundingClientRect();
        if (r.top < s.top || r.bottom > s.bottom) sb.scrollTop += r.top - s.top - 60; } else a.removeAttribute('aria-current');
    });
  }
  var secs = [].slice.call(document.querySelectorAll('[id^="sec-"]'));
  function spy() {
    var cur = secs[0], line = window.innerHeight * 0.3;
    secs.forEach(function (s) { if (s.getBoundingClientRect().top <= line) cur = s; });
    mark(cur.id.slice(4));
  }
  var t = false;
  window.addEventListener('scroll', function () { if (!t) { t = true; requestAnimationFrame(function () { t = false; spy(); }); } }, { passive: true });
  spy();
})();
</script>
</body></html>
`;
// every internal link must land on an id in the page
const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const broken = [...new Set([...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]))].filter((t) => !ids.has(t));
if (broken.length) throw new Error(`broken internal links: ${broken.join(', ')}`);
const out = argOf('--out') || (PUBLISH ? join(root, 'methodology.html') : join(here, 'site-preview.html'));
writeFileSync(out, html);
console.log(`wrote ${out}: ${sections.length} sections, ${flowCount} flows, ${fnOrder.length} footnotes, ${links.length} md links`);
