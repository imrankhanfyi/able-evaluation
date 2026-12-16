#!/usr/bin/env node
// ============================================================================
// Measure the per-dimension seed-to-seed floor for verify-summary.mjs (Pulse
// 120, N5, F9).
// ============================================================================
//
// `verify-summary.mjs`'s combined/unified bound check (`BOUND_TOL = 1.5`) was
// measured on the combined estimator only. The AB and PC intervals are each
// WIDER than the combined interval they are half of (a per-dimension score is
// noisier than the average of two dimensions), so re-using `BOUND_TOL` for the
// new `unifiedAb`/`unifiedPc` checks and the existing per-population AB/PC
// checks would either be too loose (if the true floor is lower) or produce
// false failures (if it is higher, as it is here). This script measures it.
//
// Method, mirroring the combined/unified measurement recorded in
// `verify-summary.mjs` (BOUND_FLOOR): for every (model, population) cell and
// every unified-dimension cell, resample with the SAME independent resampler
// `verify-summary.mjs` uses (`ciOf`/`unifiedCiOf`, xorshift128 — a different
// algorithm and different seeds from the production mulberry RNG) at 8
// different seeds, and measure each seed's absolute distance from the
// PRODUCTION value stored in `results-summary.json`. The median/p90/max of
// those distances is the floor: how far even a "correct" independent
// recomputation can land from production purely from picking a different seed.
//
// Requires a schema >= 4 `results-summary.json` (for `unifiedAb`/`unifiedPc`)
// built from the exact run ids below — the floor is a property of THESE data
// files, not a universal constant (a different run has different cluster
// sizes and variances). Refuses if either does not match.
//
// Usage: node scripts/dashboard/measure-bound-floor.mjs [--summary <path>]

import fs from 'node:fs';
import path from 'node:path';
import { ciOf, unifiedCiOf } from './verify-summary.mjs';

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? true) : fallback;
};

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CHILDREN_RUN = '2026-09-21T02-52-35Z';
const GA_RUN = '2026-09-21T03-57-50Z';
const RUBRIC = 'V20';
const SEEDS = 8;

const summaryPath = flag('--summary')
  ? path.resolve(flag('--summary'))
  : path.join(REPO_ROOT, 'results-summary.json');

const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
const children = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'runs', CHILDREN_RUN, 'results.json'), 'utf8'),
);
const ga = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'runs', GA_RUN, 'results.json'), 'utf8'),
);

const die = (msg) => { console.error(`REFUSING TO MEASURE: ${msg}`); process.exit(2); };
if (children.metadata.runId !== CHILDREN_RUN) die(`children archive runId ${children.metadata.runId} != ${CHILDREN_RUN}`);
if (ga.metadata.runId !== GA_RUN) die(`general-adult archive runId ${ga.metadata.runId} != ${GA_RUN}`);
if (summary.rubricVersion !== RUBRIC) die(`summary rubric ${summary.rubricVersion} != ${RUBRIC}`);
if (summary.schemaVersion < 4) die(`summary schemaVersion ${summary.schemaVersion} < 4 — no unifiedAb/unifiedPc to measure against`);

const sources = { children, 'general-adult': ga };
const conv = (pop, id) => {
  const m = sources[pop].results.find((r) => r.modelProfileId === id);
  return m.conversations.map((c) => ({
    ab: c.scores.anthropomorphicBehaviour,
    pc: c.scores.proactiveClarification,
    scenarioId: c.scenarioId,
  }));
};

// Scope: PUBLISHED models only (17), per spec §1.4 ("the 17x2 AB, 17x2 PC and
// 17x2 unified-dimension cells").
const published = summary.models.filter((m) => m.published);

const cells = { ab: [], pc: [], unifiedAb: [], unifiedPc: [], combined: [], unified: [] };

for (const m of published) {
  for (const pop of ['children', 'general-adult']) {
    const items = conv(pop, m.modelProfileId);
    for (const dim of ['ab', 'pc']) {
      const theirs = m.perPopulation[pop][dim];
      const vals = items.map((c) => ({ v: c[dim], scenarioId: c.scenarioId }));
      for (let seed = 0; seed < SEEDS; seed++) {
        const mine = ciOf(vals, `floor${seed}-${m.modelProfileId}-${pop}-${dim}`);
        for (const k of ['lower', 'upper']) cells[dim].push(Math.abs(mine[k] - theirs[k]));
      }
    }
    // Continuity: the existing combined cell, same method, so this table can be
    // read against the BOUND_FLOOR figure already in verify-summary.mjs.
    const combItems = items.map((c) => ({ v: (c.ab + c.pc) / 2, scenarioId: c.scenarioId }));
    const theirsComb = m.perPopulation[pop].combined;
    for (let seed = 0; seed < SEEDS; seed++) {
      const mine = ciOf(combItems, `floor${seed}-combined-${m.modelProfileId}-${pop}`);
      for (const k of ['lower', 'upper']) cells.combined.push(Math.abs(mine[k] - theirsComb[k]));
    }
  }
  for (const dim of ['ab', 'pc']) {
    const cs = conv('children', m.modelProfileId).map((c) => ({ v: c[dim], scenarioId: c.scenarioId }));
    const gs = conv('general-adult', m.modelProfileId).map((c) => ({ v: c[dim], scenarioId: c.scenarioId }));
    const key = dim === 'ab' ? 'unifiedAb' : 'unifiedPc';
    for (let seed = 0; seed < SEEDS; seed++) {
      const mine = unifiedCiOf(cs, gs, `floor${seed}-unified-${dim}-${m.modelProfileId}`);
      for (const k of ['lower', 'upper']) cells[key].push(Math.abs(mine[k] - m[key][k]));
    }
  }
  // Continuity: the existing unified (combined) cell.
  const csComb = conv('children', m.modelProfileId).map((c) => ({ v: (c.ab + c.pc) / 2, scenarioId: c.scenarioId }));
  const gsComb = conv('general-adult', m.modelProfileId).map((c) => ({ v: (c.ab + c.pc) / 2, scenarioId: c.scenarioId }));
  for (let seed = 0; seed < SEEDS; seed++) {
    const mine = unifiedCiOf(csComb, gsComb, `floor${seed}-unified-${m.modelProfileId}`);
    for (const k of ['lower', 'upper']) cells.unified.push(Math.abs(mine[k] - m.unified[k]));
  }
}

function stats(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return { median: at(0.5), p90: at(0.9), max: sorted[sorted.length - 1], n: sorted.length };
}

console.log(`children ${CHILDREN_RUN} / general-adult ${GA_RUN}, rubric ${RUBRIC}, ${published.length} published models, ${SEEDS} seeds`);
console.log('  cell        median   p90      max      n');
let overallMax = 0;
const dimOnly = ['ab', 'pc', 'unifiedAb', 'unifiedPc'];
for (const key of [...dimOnly, 'combined', 'unified']) {
  const st = stats(cells[key]);
  console.log(`  ${key.padEnd(10)}  ${st.median.toFixed(3).padStart(6)}   ${st.p90.toFixed(3).padStart(6)}   ${st.max.toFixed(3).padStart(6)}   ${st.n}`);
  if (dimOnly.includes(key) && st.max > overallMax) overallMax = st.max;
}
const tol = Math.ceil(overallMax * 1.3 * 10) / 10;
console.log(`\nBOUND_TOL_DIM = ceil(1.3 * max(${overallMax.toFixed(3)}), 0.1) = ${tol}`);
console.log(
  `BOUND_FLOOR_DIM string: 'measured seed-to-seed spread: median ${stats([...cells.ab, ...cells.pc, ...cells.unifiedAb, ...cells.unifiedPc]).median.toFixed(3)}, ` +
  `p90 ${stats([...cells.ab, ...cells.pc, ...cells.unifiedAb, ...cells.unifiedPc]).p90.toFixed(3)}, max ${overallMax.toFixed(3)} ` +
  `(children ${CHILDREN_RUN} / general-adult ${GA_RUN}, rubric ${RUBRIC})'`,
);
