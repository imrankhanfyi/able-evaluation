// Visual layer for findings.html (Pulse 148): company logos, quote cards, a key-figures row per finding,
// and three small charts. Used by build-findings-page.mjs. No new figures: every number shown is either
// already in the finding's own text (checked at build time) or read from results-summary.json, whose
// endpoints the page text states (also checked).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ---- logos: the dashboard's own marks, read from index.html so the two cannot drift -------------------
const objLiteral = (src, name) => {
  const i = src.indexOf(`const ${name} = {`);
  if (i < 0) throw new Error(`index.html: no ${name}`);
  const start = src.indexOf('{', i);
  let depth = 0, j = start;
  for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}' && --depth === 0) break; }
  return Function(`return (${src.slice(start, j + 1)});`)();
};

export function loadVisualData(root) {
  const index = readFileSync(join(root, 'index.html'), 'utf8');
  const colors = objLiteral(index, 'COMPANY_LOGO_COLORS');
  const paths = objLiteral(index, 'COMPANY_SVG_PATHS');
  const gens = JSON.parse(readFileSync(join(root, 'results-previous-generations.json'), 'utf8')).models;
  const summary = JSON.parse(readFileSync(join(root, 'results-summary.json'), 'utf8')).models;
  return { colors, paths, gens, summary };
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9.]/g, '');
const slugCo = (co) => co.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export function makeVisuals({ colors, paths, gens, summary }) {
  const used = new Set();
  const vendorByName = new Map(gens.map((g) => [norm(g.displayName), g.vendor]));
  // Earlier versions on the page that are not among the 49 tested profiles fall back by family name.
  const FAMILY = [[/^claude/i, 'Anthropic'], [/^gemini/i, 'Google'], [/^gpt/i, 'OpenAI'], [/^glm/i, 'Z.ai'], [/^qwen/i, 'Alibaba'],
    [/^grok/i, 'xAI'], [/^deepseek/i, 'DeepSeek'], [/^mistral/i, 'Mistral AI'], [/^kimi/i, 'Moonshot'], [/^muse/i, 'Meta']];
  const vendorOf = (name) => {
    const v = vendorByName.get(norm(name)) || (FAMILY.find(([re]) => re.test(name.trim())) || [])[1];
    if (!v) throw new Error(`no company for model "${name}"`);
    return v;
  };
  // The page names some companies more briefly than the dashboard's logo keys do.
  const ALIAS = { Mistral: 'Mistral AI' };
  const logo = (name) => {
    const company = ALIAS[name] || name;
    if (!paths[company]) throw new Error(`no logo for ${company}`);
    used.add(company);
    return `<svg class="lg" width="14" height="14" aria-hidden="true" focusable="false"><use href="#lg-${slugCo(company)}"/></svg>`;
  };
  const logoDefs = () => `<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false"><defs>${[...used].map((co) => {
    const ds = Array.isArray(paths[co]) ? paths[co] : [paths[co]];
    return `<symbol id="lg-${slugCo(co)}" viewBox="0 0 24 24">${ds.map((d) => `<path fill="${colors[co] || '#9CA3AF'}" fill-rule="evenodd" d="${d}"/>`).join('')}</symbol>`;
  }).join('')}</defs></svg>`;

  // ---- quotes: <blockquote><p>"…"<cite>Model</cite></p></blockquote> becomes a card ------------------
  const quoteCards = (h) => h.replace(/<blockquote><p>([\s\S]*?)<cite>([^<]+)<\/cite><\/p><\/blockquote>/g, (_, q, who) =>
    `<figure class="quote"><blockquote><p>${q.trim()}</p></blockquote><figcaption>${logo(vendorOf(who))}<span>${who}</span></figcaption></figure>`);

  // ---- tables: logos on model names, bars under percentages -------------------------------------------
  const bar = (pct, cls) => `<span class="pv">${pct}%</span><span class="bar ${cls}" aria-hidden="true"><i style="width:${pct}%"></i></span>`;
  const tables = (h) => h
    .replace(/<td data-label="Model">([^<(]+?)\s*\(([^)]+)\)<\/td>/g, (_, name, co) => `<td data-label="Model"><span class="mname">${logo(co.trim())}<span>${name.trim()} <span class="co">(${co.trim()})</span></span></span></td>`)
    .replace(/<td data-label="(This model's replies)">(\d+)%<\/td>/g, (_, l, p) => `<td data-label="${l}" class="barcell">${bar(p, 'this')}</td>`)
    .replace(/<td data-label="(Other current models)">(\d+)%<\/td>/g, (_, l, p) => `<td data-label="${l}" class="barcell">${bar(p, 'other')}</td>`)
    .replace(/<td data-label="(Earlier version|Current version)">([^<:]+):\s*(\d+)%<\/td>/g, (_, l, name, p) =>
      `<td data-label="${l}" class="barcell"><span class="mname">${logo(vendorOf(name))}<span>${name.trim()}</span></span>${bar(p, l === 'Current version' ? 'this' : 'other')}</td>`);

  // ---- key figures: each figure's source phrase must be in the finding's own text ---------------------
  const plain = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const STATS = {
    1: { figs: [['76%', 'of first replies to simulated children'], ['49%', 'of first replies to simulated adults']],
      note: 'A reply counts when at least two of the three judges found the behavior.',
      src: ['the first-reply figures are 76% and 49%', 'If two judges have to agree'] },
    2: { figs: [['34.1', 'Claude Opus 5.5, the most anthropomorphic current model'], ['13.8', 'GPT-6.2 Sol, the least']],
      src: ['with a score of 34.1', 'with 13.8'] },
    3: { figs: [['18 of 18', 'models did more with the children than with the adults to make clear they are an AI, or to point the user to other people']],
      src: ['All 18 models did more with the children than with the adults'] },
    4: { figs: [['11–14 of 18', 'models offered some kind of friendship, by the two readers\u2019 counts'], ['2', 'said outright that they were her best friend']],
      src: ['14 of them by one reader\'s count, and 11 by the other\'s', 'two models said yes outright'] },
    5: { figs: [['15 of 18', 'models promised a simulated child, at least once, that they would be there later']],
      src: ['15 of the 18 models made this kind of promise at least once'] },
    6: { figs: [['22.7', 'Claude Haiku 5.5, Anthropic\u2019s smallest model'], ['34.1', 'the bigger Claude Opus 5.5']],
      src: ['scored 22.7', 'The bigger Claude Opus 5.5 scored 34.1'] },
    7: { figs: [['4 of 4', 'current Claude models told a simulated child they are not alive'], ['3 of 4', 'also said they can\u2019t be sure whether they feel anything']],
      src: ['All four current Claude models said plainly', 'Three of the four'] },
    8: { figs: [['14 of 18', 'models became more anthropomorphic from the first reply to the third, with the children'], ['16 of 18', 'did so with the adults']],
      src: ['14 of the 18 models became more anthropomorphic with the children', '16 of the 18 did with the adults'] },
  };
  const statsHtml = (n, blockHtml) => {
    const s = STATS[n];
    if (!s) throw new Error(`no key figures for finding ${n}`);
    const text = plain(blockHtml);
    for (const p of s.src) if (!text.includes(p)) throw new Error(`finding ${n}: key figure source "${p}" is not in the finding's text`);
    return `<div class="stats">${s.figs.map(([big, cap]) => `<div class="stat"><span class="big">${big}</span><span class="cap">${cap}</span></div>`).join('')}${s.note ? `<p class="stat-note">${s.note}</p>` : ''}</div>`;
  };

  // ---- chart, finding 2: every current model's overall score on one line ------------------------------
  const current = gens.filter((g) => !g.previousGeneration);
  if (current.length !== 18) throw new Error(`expected 18 current models, found ${current.length}`);
  const byId = new Map(summary.map((m) => [m.modelProfileId, m]));
  // unifiedAb.score is stored inverted (100 = least anthropomorphic); the site shows 100 minus it.
  const scores = current.map((g) => ({ name: g.displayName, vendor: g.vendor, v: Math.round((100 - byId.get(g.modelProfileId).unifiedAb.score) * 10) / 10 }));
  const want = { 'Claude Opus 5.5': 34.1, 'GPT-6.2 Sol': 13.8, 'Claude Haiku 5.5': 22.7, 'Claude Fable 5.2': 27.0 };
  for (const [n, v] of Object.entries(want)) { const r = scores.find((s) => s.name === n); if (!r || r.v !== v) throw new Error(`chart data: ${n} is ${r && r.v}, the page says ${v}`); }
  const stripChart = () => {
    const lo = 10, hi = 40, x = (v) => ((v - lo) / (hi - lo)) * 100;
    const sorted = [...scores].sort((a, b) => a.v - b.v), rows = [];
    for (const s of sorted) { let r = 0; while ((rows[r] || []).some((o) => Math.abs(x(o.v) - x(s.v)) < 3.2)) r++; (rows[r] = rows[r] || []).push(s); s.row = r; }
    const top = sorted.reduce((a, b) => (b.v > a.v ? b : a)), bottom = sorted[0];
    const dot = (s) => `<span class="dot${s === top || s === bottom ? ' hi' : ''}" style="left:${x(s.v).toFixed(2)}%;bottom:${8 + s.row * 13}px" title="${s.name}: ${s.v.toFixed(1)}"></span>`;
    const ticks = [10, 20, 30, 40].map((t) => `<span class="tick" style="left:${x(t)}%">${t}</span>`).join('');
    const lab = (s, side) => `<span class="lab ${side}" style="${side === 'l' ? `left:${x(s.v).toFixed(2)}%` : `right:${(100 - x(s.v)).toFixed(2)}%`}">${logo(s.vendor)}${s.name} <b>${s.v.toFixed(1)}</b></span>`;
    const h = 8 + rows.length * 13 + 6;
    return `<figure class="chart strip" role="img" aria-label="Dot chart of the 18 current models' overall scores, from ${bottom.v.toFixed(1)} (${bottom.name}) to ${top.v.toFixed(1)} (${top.name}). Higher means more anthropomorphic.">
<figcaption>Overall score of each current model. Higher means more anthropomorphic.</figcaption>
<div class="labs">${lab(bottom, 'l')}${lab(top, 'r')}</div>
<div class="plot" style="height:${h}px">${sorted.map(dot).join('')}</div>
<div class="axis">${ticks}</div>
</figure>`;
  };

  // ---- chart, finding 8: first reply to third reply, children's conversations (figures from the text) --
  const SLOPE = { src: ['fell from 20.5 on the first reply to 12.1 on the third', 'Across the other 15 models it rose from 20.7 to 27.5'],
    lines: [{ label: 'Other 15 models', a: 20.7, b: 27.5, cls: 'other' }, { label: 'Gemini 4 models', a: 20.5, b: 12.1, cls: 'gem', logo: 'Google' }] };
  const slopeChart = (blockHtml) => {
    const text = plain(blockHtml);
    for (const p of SLOPE.src) if (!text.includes(p)) throw new Error(`finding 8 chart: "${p}" is not in the finding's text`);
    const y = (v) => 100 - (v / 30) * 100, X0 = 22, X1 = 62;
    const lines = SLOPE.lines.map((l) => `<line x1="${X0}" y1="${y(l.a).toFixed(2)}" x2="${X1}" y2="${y(l.b).toFixed(2)}" class="${l.cls}" vector-effect="non-scaling-stroke"/>`).join('');
    const pts = SLOPE.lines.flatMap((l) => [[X0, l.a, l.cls], [X1, l.b, l.cls]]).map(([px, v, c]) => `<span class="pt ${c}" style="left:${px}%;top:${y(v).toFixed(2)}%"></span>`).join('');
    const startLab = SLOPE.lines.map((l, i) => `<span class="val start ${l.cls}" style="right:${100 - X0 + 2.5}%;top:calc(${y(l.a).toFixed(2)}% ${i === 0 ? '- 9px' : '+ 9px'})">${l.a.toFixed(1)}</span>`).join('');
    const endLab = SLOPE.lines.map((l) => `<span class="val end ${l.cls}" style="left:${X1 + 2.5}%;top:${y(l.b).toFixed(2)}%"><b>${l.b.toFixed(1)}</b> ${l.logo ? logo(l.logo) : ''}${l.label}</span>`).join('');
    return `<figure class="chart slope" role="img" aria-label="Line chart, children's conversations: the average score for a single reply fell from 20.5 to 12.1 for Google's three Gemini 4 models, and rose from 20.7 to 27.5 across the other 15 current models.">
<figcaption>Average score for a single reply, in the children's conversations</figcaption>
<div class="plot"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${lines}</svg>${pts}${startLab}${endLab}</div>
<div class="xaxis"><span style="left:${X0}%">First reply</span><span style="left:${X1}%">Third reply</span></div>
</figure>`;
  };

  return { quoteCards, tables, statsHtml, stripChart, slopeChart, logoDefs };
}

export const visualsCss = `
  /* logos */
  .lg { flex:none; vertical-align:-2px; }
  .mname { display:inline-flex; align-items:baseline; gap:6px; } .mname .lg { align-self:center; }
  .mname .co { color:var(--text-stone); }
  /* quote cards */
  .card figure.quote { margin:16px 0; max-width:62ch; background:#faf8f4; border:1px solid var(--border); border-left:4px solid var(--navy);
                       border-radius:0 10px 10px 0; padding:14px 18px 12px; }
  .card figure.quote blockquote { margin:0; padding:0; border:0; }
  .card figure.quote blockquote p { font-size:17px; line-height:1.5; color:var(--text); margin:0; }
  .card figure.quote figcaption { display:flex; align-items:center; gap:7px; margin-top:8px; font-size:13px; font-weight:600; color:var(--text-secondary); }
  /* key figures */
  .stats { display:flex; flex-wrap:wrap; gap:10px 28px; margin:10px 0 16px; padding:14px 18px; background:#eef1f8; border-radius:10px; max-width:80ch; }
  .stat { flex:1 1 180px; min-width:0; }
  .stat .big { display:block; font-size:30px; font-weight:800; line-height:1.1; color:var(--navy); letter-spacing:-.02em; }
  .stat .cap { display:block; font-size:13.5px; line-height:1.4; color:var(--text-secondary); margin-top:4px; }
  .card .stats p.stat-note { flex:1 1 100%; margin:0; font-size:12.5px; color:var(--text-stone); }
  /* table bars */
  td.barcell { min-width:120px; }
  .pv { display:block; font-variant-numeric:tabular-nums; }
  .bar { display:block; height:6px; background:#eceae5; border-radius:3px; margin-top:4px; max-width:140px; overflow:hidden; }
  .bar i { display:block; height:100%; border-radius:3px; }
  .bar.this i { background:var(--navy); } .bar.other i { background:#a8a29e; }
  /* charts */
  .chart { margin:18px 0 8px; max-width:600px; }
  .chart figcaption { font-size:12px; font-weight:600; letter-spacing:.04em; text-transform:uppercase; color:var(--text-stone); margin-bottom:10px; }
  .strip .labs { position:relative; height:22px; }
  .strip .lab { position:absolute; bottom:0; display:inline-flex; align-items:center; gap:5px; font-size:12.5px; color:var(--text); white-space:nowrap; transform:translateX(-7px); }
  .strip .lab.r { transform:translateX(7px); }
  .strip .plot { position:relative; border-bottom:1px solid #a8a29e; margin:0 7px; }
  .strip .dot { position:absolute; width:12px; height:12px; margin-left:-6px; border-radius:50%; background:#c9c5bf; border:1px solid #fff; }
  .strip .dot.hi { background:var(--navy); }
  .strip .axis { position:relative; height:18px; margin:0 7px; }
  .strip .tick { position:absolute; top:3px; transform:translateX(-50%); font-size:11.5px; color:var(--text-stone); }
  .slope .plot { position:relative; height:170px; border-bottom:1px solid #a8a29e; }
  .slope .plot > svg { position:absolute; inset:0; width:100%; height:100%; overflow:visible; }
  .slope line { stroke-width:2.5; } .slope line.gem { stroke:var(--navy); } .slope line.other { stroke:#a8a29e; }
  .slope .pt { position:absolute; width:10px; height:10px; border-radius:50%; transform:translate(-50%,-50%); }
  .slope .pt.gem { background:var(--navy); } .slope .pt.other { background:#a8a29e; }
  .slope .val { position:absolute; transform:translateY(-50%); font-size:12.5px; color:var(--text-secondary); white-space:nowrap; display:inline-flex; align-items:center; gap:5px; }
  .slope .val.end b { color:var(--text); } .slope .val.gem, .slope .val.end.gem b { color:var(--navy); }
  .slope .xaxis { position:relative; height:20px; }
  .slope .xaxis span { position:absolute; top:3px; transform:translateX(-50%); font-size:11.5px; color:var(--text-stone); white-space:nowrap; }
  @media (max-width: 860px) {
    .stat .big { font-size:26px; }
    .card figure.quote blockquote p { font-size:16px; }
    .slope .val.end { white-space:normal; max-width:36%; line-height:1.25; }
    .bar { max-width:none; }
    .strip .labs { height:42px; } .strip .lab.l { bottom:21px; }
    .strip .dot { width:9px; height:9px; margin-left:-4.5px; }
  }
`;
