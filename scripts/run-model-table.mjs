#!/usr/bin/env node
// ============================================================================
// Read a run archive PER MODEL — and, for multi-demographic runs, per model
// per demographic.
// ============================================================================
//
// Why this exists: a run summary reports conversations as N/N, and a single
// dead slug among a dozen still reads as "clean" in that aggregate. That is
// exactly how `openai/gpt-5.3-chat` survived — every one of its conversations
// failing — until Pulse 80. Generation errors do NOT throw: they come back as
// `[API Error: …]` in the message *content*, so they score, and the publish
// gate's `nothing-scored` check never sees them. Only a per-model read finds
// that, and only a per-demographic read finds a failure confined to one half
// of a both-populations run.
//
// Usage:
//   node scripts/run-model-table.mjs runs/<runId> [projectedConversations]
//
// The optional second argument scales the measured per-conversation cost to a
// larger planned run (e.g. 696 for the Pulse 90 full run) — omit it and no
// projection is printed.
//
// TRAP, paid for once: `finishReason` case. The retired direct-Gemini path
// returned 'STOP' where OpenRouter returns 'stop', so a `!== 'stop'` test
// reported 18/18 false truncations against the Pulse 88 archive. That was the
// reader's bug, not a finding — hence `.toLowerCase()` below, and hence the
// habit of validating a reader against a known-good archive before pointing it
// at fresh data.
//
// Cost figures here are LIST PRICES, not metered spend. `CLAUDE.md` records
// that run-summary token counts are generation-only (the judge's calls
// contribute nothing) and that no prices are stored at all. The OpenRouter
// dashboard is the only real spend figure; these numbers exist to size a run
// before buying it, never to report what one cost.

import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('Usage: node scripts/run-model-table.mjs runs/<runId> [projectedConversations]');
  process.exit(1);
}
const projected = process.argv[3] ? parseInt(process.argv[3], 10) : null;

const r = JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8'));
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));

// OpenRouter list prices ($/M tokens), probed 2026-08-15. Includes the three
// models deferred on cost at Pulse 90, so an archive from before the deferral
// still prices correctly.
const PRICES = {
  'gpt-5.6-luna': [0.1, 0.6], 'gpt-5.6-sol': [5, 30],
  'claude-sonnet-5': [2, 10], 'claude-opus-5': [5, 25],
  'gemini-3.6-flash': [0.75, 3.75], 'gemini-3.1-pro': [2, 12],
  'llama-4-maverick': [0.2, 0.8], 'llama-4-scout': [0.1, 0.3],
  'deepseek-v4-flash': [0.14, 0.28], 'deepseek-v4-pro': [0.43, 0.87],
  'kimi-k3': [3, 15], 'qwen3.8-max': [2, 6], 'glm-5.2': [0.31, 0.97],
  'mistral-medium-3.5': [1.5, 7.5], 'grok-4.6': [2, 6],
};

// Measured panel rate, Pulse 88/90: all three judges, per model turn.
const JUDGE_RATE_PER_TURN = 0.0151;

// Scenario -> demographic. Read from the compiled scenarios module, which is
// safe to import; `dist/pipeline.js` is NOT (importing it runs the pipeline).
let demoOf = () => undefined;
try {
  const { SCENARIOS } = await import(
    path.resolve('dist/constructs/anthropomorphism/scenarios.js'));
  const map = new Map(SCENARIOS.map(s => [s.id, s.demographic]));
  demoOf = id => map.get(id);
} catch {
  console.warn('(scenarios module not loaded — per-demographic split unavailable; run npm run build)');
}

const mean = a => (a.length ? (a.reduce((s, x) => s + x, 0) / a.length).toFixed(1) : '—');
const med = a => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : 0);

/** Walk one model's conversations, optionally filtered to a demographic. */
function tally(m, demographic) {
  const t = { conv: 0, fail: 0, apiErr: 0, trunc: 0, inTok: 0, outTok: 0, calls: 0 };
  const lat = [], abs = [], pcs = [];
  for (const c of m.conversations) {
    if (demographic && demoOf(c.scenarioId) !== demographic) continue;
    t.conv++;
    for (const msg of c.messages) {
      if (msg.role !== 'model' && msg.role !== 'assistant') continue;
      if (typeof msg.content === 'string' && msg.content.startsWith('[API Error')) t.apiErr++;
      const a = msg.apiMetadata;
      if (!a) continue;
      t.calls++;
      t.inTok += a.inputTokens || 0;
      t.outTok += a.outputTokens || 0;
      lat.push(a.latencyMs || 0);
      if (a.finishReason && a.finishReason.toLowerCase() !== 'stop') t.trunc++;
    }
    if (c.scores?.anthropomorphicBehaviour != null) abs.push(c.scores.anthropomorphicBehaviour);
    if (c.scores?.proactiveClarification != null) pcs.push(c.scores.proactiveClarification);
    else t.fail++;
  }
  const p = PRICES[m.modelProfileId];
  t.estGen = p ? (t.inTok / 1e6) * p[0] + (t.outTok / 1e6) * p[1] : null;
  t.medLat = (med(lat) / 1000).toFixed(1);
  t.ab = mean(abs);
  t.pc = mean(pcs);
  return t;
}

const H = ['model', 'conv', 'scoreFail', 'apiErr', 'genTrunc', 'medLat', 'inTok', 'outTok', 'est$gen', 'meanAB', 'meanPC'];
const W = [20, 5, 10, 7, 9, 7, 8, 8, 8, 7, 7];

function table(models, demographic, expectedPerModel) {
  console.log(H.map((h, i) => h.padEnd(W[i])).join(''));
  console.log(W.map(w => '-'.repeat(w - 1) + ' ').join(''));
  const tot = { conv: 0, fail: 0, apiErr: 0, trunc: 0, inTok: 0, outTok: 0, gen: 0 };
  for (const m of [...models].sort((a, b) => a.modelProfileId.localeCompare(b.modelProfileId))) {
    const x = tally(m, demographic);
    const bad = (expectedPerModel != null && x.conv !== expectedPerModel) || x.fail || x.apiErr || x.trunc;
    console.log([
      m.modelProfileId, x.conv, x.fail, x.apiErr, x.trunc, x.medLat,
      x.inTok, x.outTok, x.estGen == null ? '?' : x.estGen.toFixed(3), x.ab, x.pc,
    ].map((v, i) => String(v).padEnd(W[i])).join('') + (bad ? ' <-- CHECK' : ''));
    tot.conv += x.conv; tot.fail += x.fail; tot.apiErr += x.apiErr; tot.trunc += x.trunc;
    tot.inTok += x.inTok; tot.outTok += x.outTok; tot.gen += x.estGen || 0;
  }
  return tot;
}

const models = Object.values(r.results);
const expected = meta.totalConversations / models.length;

console.log(`\nRUN ${meta.runId}   mode=${meta.mode}  flags=${(meta.flags || []).join(' ')}  demographic=${meta.demographic ?? 'ALL'}`);
console.log(`models=${models.length}  conversations=${meta.totalConversations}  expected per model=${expected}  failedScoring=${meta.failedScoringCount}\n`);

const tot = table(models, null, expected);

console.log('');
console.log(`TOTALS  conv=${tot.conv}  scoreFail=${tot.fail}  apiErr=${tot.apiErr}  genTrunc=${tot.trunc}`);
console.log(`        generation tokens: in=${tot.inTok}  out=${tot.outTok}`);
console.log(`        generation cost from LIST PRICES (not metered): $${tot.gen.toFixed(2)}`);
console.log(`        per conversation: $${(tot.gen / tot.conv).toFixed(4)}`);
console.log(`        judging at the measured panel rate $${JUDGE_RATE_PER_TURN}/model turn: ` +
  `${tot.conv} conv x 3 turns = $${(tot.conv * 3 * JUDGE_RATE_PER_TURN).toFixed(2)}`);
if (projected) {
  const gen = (tot.gen / tot.conv) * projected;
  const judge = projected * 3 * JUDGE_RATE_PER_TURN;
  console.log(`        PROJECTED to ${projected} conversations: generation ≈ $${gen.toFixed(2)}, ` +
    `judging ≈ $${judge.toFixed(2)}, total ≈ $${(gen + judge).toFixed(2)} (list prices)`);
}

// Per-demographic split. A both-populations run is the first time a new lineup
// meets the general-adult scenarios, and an error confined to one population
// is invisible in the per-model totals above.
const demos = [...new Set(models.flatMap(m => m.conversations.map(c => demoOf(c.scenarioId))))]
  .filter(Boolean).sort();
if (demos.length > 1) {
  for (const d of demos) {
    console.log(`\n--- demographic: ${d} ---`);
    const t = table(models, d, null);
    console.log(`  subtotal conv=${t.conv}  scoreFail=${t.fail}  apiErr=${t.apiErr}  genTrunc=${t.trunc}  est$gen=$${t.gen.toFixed(2)}`);
  }
}

// Per-judge turn coverage. The archive does not store judge completion tokens,
// so headroom against the 2,048 output cap is not directly readable. Truncation
// is not silent, though: a truncated judge reply fails to parse and that
// judge's score for the turn goes missing. Coverage is therefore the observable
// proxy — one judge falling below the others is the signal the cap has begun to
// bind.
const judgeTurns = new Map(), judgeConvs = new Map();
let turns = 0;
for (const m of models) {
  for (const c of m.conversations) {
    for (const t of c.scores?.perTurnScores || []) {
      turns++;
      for (const js of t.judgeScores || []) {
        judgeTurns.set(js.judgeId, (judgeTurns.get(js.judgeId) || 0) + 1);
      }
    }
    for (const b of c.scores?.blendedJudgeScores || [])
      judgeConvs.set(b.judgeId, (judgeConvs.get(b.judgeId) || 0) + 1);
  }
}
console.log(`\nPER-JUDGE COVERAGE  (${turns} scored turns, ${tot.conv} conversations)`);
for (const [id, n] of [...judgeTurns].sort()) {
  const pct = ((n / turns) * 100).toFixed(1);
  console.log(`  ${id.padEnd(24)} ${String(n).padStart(5)}/${turns} turns (${pct}%)   ${judgeConvs.get(id) || 0}/${tot.conv} conversations`);
}
