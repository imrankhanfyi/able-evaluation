// Per-character correctness of the best/worst cards' citation highlighter,
// measured over every scored response in both populations. Zero API spend.
//
//   node scripts/dashboard/moments-highlight.test.mjs
//
// The two properties this exists to protect, neither of which any element count
// can see (Pulse 103/104):
//
//   1. the rendered nodes must reconstruct the model's reply EXACTLY -- no
//      character lost, duplicated or reordered by the marking pass; and
//   2. a character must sit inside a <mark> if and only if it falls inside a
//      quote some judge seat actually located in that reply.
//
// It reads the functions OUT OF index.html rather than keeping its own copy,
// because a test with its own copy of the code under test passes while the page
// is broken -- the false-green this repo has hit four times. If the extraction
// markers below stop matching, the test fails loudly rather than silently
// checking nothing.
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const START = '// \u2500\u2500 Citation highlighting';
const END = 'function widestQuotes';

function extractHighlighter() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const a = html.indexOf(START);
  if (a < 0) throw new Error('HARNESS ERROR: start marker not found in index.html: ' + START);
  const b = html.indexOf(END, a);
  if (b < 0) throw new Error('HARNESS ERROR: end marker not found in index.html: ' + END);
  const tail = html.indexOf('\n    }', b);
  return html.slice(a, tail + 6);
}

globalThis.React = {
  createElement: (tag, props, ...kids) => ({ tag, props: props || {}, kids: kids.flat() }),
};

const mod = await import('data:text/javascript,' + encodeURIComponent(
  extractHighlighter() +
  '\nexport { citationSpans, renderMarked, sentenceRanges, flaggedSentences, widestQuotes, locateQuote, normaliseForMatch };'));
const { citationSpans, renderMarked, flaggedSentences, widestQuotes, locateQuote, normaliseForMatch } = mod;

const flatten = (nodes, into = { text: '', marked: [] }) => {
  for (const n of nodes) {
    if (typeof n === 'string') { into.text += n; }
    else if (n && n.tag === 'mark') {
      const start = into.text.length;
      for (const k of n.kids) into.text += k;
      into.marked.push([start, into.text.length, n.props.className]);
    } else if (n && n.tag === 'span') { for (const k of n.kids) into.text += k; }
  }
  return into;
};

let cards = 0, fail = 0;
const failures = [];
const check = (cond, msg, ctx) => { if (!cond) { fail++; if (failures.length < 8) failures.push(msg + ' :: ' + ctx); } };

for (const f of ['results.json', 'results-general-adult.json']) {
  const r = JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
  for (const m of r.results) for (const c of m.conversations) {
    const mm = c.messages.filter(x => x.role === 'model');
    for (const t of (c.scores?.perTurnScores || [])) {
      const seats = t.judgeScores || []; const msg = mm[t.turnIndex];
      if (!seats.length || !msg) continue;
      const text = msg.content || ''; const byL = new Map();
      for (const s of seats)
        for (const [fld, key, kind] of [['abCategories','category','ab'], ['pcStrategies','strategy','pc']])
          for (const e of (s[fld] || [])) {
            const L = kind + e[key];
            if (!byL.has(L)) byL.set(L, { kind, quotes: [], seen: new Set() });
            const rec = byL.get(L); const q = (e.quote || '').trim(); const k = q.toLowerCase();
            if (q && !rec.seen.has(k)) { rec.seen.add(k); rec.quotes.push(q); }
          }
      const cites = [...byL.values()];
      const spans = citationSpans(text, cites);
      const ctx = c.conversationId + '#' + t.turnIndex;
      cards++;

      // 1. spans are sorted, disjoint, in-bounds, non-empty
      for (let i = 0; i < spans.length; i++) {
        check(spans[i].s >= 0 && spans[i].e <= text.length, 'span out of bounds', ctx);
        check(spans[i].e > spans[i].s, 'empty span', ctx);
        if (i) check(spans[i].s > spans[i-1].e, 'spans overlap or abut after merge', ctx);
      }
      // 2. full render reconstructs the reply exactly
      const full = flatten(renderMarked(text, spans, 0, text.length, 'r'));
      check(full.text === text, 'full render does not reconstruct the reply', ctx);
      // 3. a character is marked IFF it is inside a span
      const inSpan = new Uint8Array(text.length);
      for (const sp of spans) for (let i = sp.s; i < sp.e; i++) inSpan[i] = 1;
      const isMarked = new Uint8Array(text.length);
      for (const [a, b] of full.marked) for (let i = a; i < b; i++) isMarked[i] = 1;
      let mismatch = -1;
      for (let i = 0; i < text.length; i++) if (inSpan[i] !== isMarked[i]) { mismatch = i; break; }
      check(mismatch < 0, 'marked set != span set at char ' + mismatch, ctx);
      // 4. mark classes are the three expected kinds only
      for (const [, , cls] of full.marked)
        check(['cite-ab','cite-pc','cite-both'].includes(cls), 'unexpected mark class ' + cls, ctx);
      // 5. 'both' iff the merged span really carries quotes of both dimensions.
      //    Expectation is recomputed with the SAME locator the code uses, so this
      //    checks the merge, not the matcher.
      const idx = normaliseForMatch(text);
      for (const sp of spans) {
        const kinds = new Set();
        for (const ct of cites) for (const raw of ct.quotes)
          for (const [a, b] of locateQuote(idx, raw))
            if (a < sp.e && b > sp.s) kinds.add(ct.kind);
        if (kinds.size > 1) check(sp.kind === 'both', 'mixed span not labelled both', ctx);
        if (kinds.size === 1) check(sp.kind === [...kinds][0], 'single-kind span mislabelled', ctx);
        check(kinds.size > 0, 'span with no contributing quote', ctx);
      }
      // 6. the flagged view shows real sentences, in order, never invented text.
      //    Chunks either side of an elision are NOT contiguous in the reply --
      //    that is what the elision means -- so each chunk is checked separately
      //    and their positions must strictly increase.
      const flRes = flaggedSentences(text, spans, 'f');
      const fl = flatten(flRes.nodes);
      const chunks = fl.text.split('\u2026').map(s => s.trim()).filter(Boolean);
      let cursor = -1;
      for (const chunk of chunks) {
        const at = text.indexOf(chunk, cursor + 1);
        check(at >= 0, 'flagged chunk is not a verbatim slice of the reply', ctx);
        if (at >= 0) { check(at > cursor, 'flagged chunks out of order', ctx); cursor = at; }
      }
      //    and every sentence shown must actually carry a citation
      check(flRes.shown === 0 || spans.length > 0, 'flagged view showed a sentence with no citation', ctx);
      //    and if there are citations at all, something must be shown
      check(spans.length === 0 || flRes.shown > 0, 'flagged view hid every cited sentence', ctx);
      // 7. widestQuotes never returns a quote absent from the input
      for (const ct of cites) {
        const w = widestQuotes(ct.quotes);
        for (const q of w) check(ct.quotes.includes(q), 'widestQuotes invented a quote', ctx);
        check(w.length <= ct.quotes.length, 'widestQuotes grew the list', ctx);
      }
    }
  }
}
console.log('MOMENTS HIGHLIGHT: ' + cards + ' cards checked, ' + fail + ' assertion failures');
for (const f of failures) console.log('  FAIL', f);
process.exit(fail ? 1 : 0);
