#!/usr/bin/env node
// ============================================================================
// Reproduce every published figure about the two populations, from the data.
// ============================================================================
//
// `docs/claude/dashboard-decisions.md` (split out of `CLAUDE.md` in Pulse 115) and
// the Pulse 109 CHANGELOG entry
// quote a handful of figures in support of the unified-score decision. This
// script recomputes each one from the two published files and ASSERTS the ones
// that also appear in `results-summary.json`, so a stale number in prose cannot
// outlive the data it describes. Zero API spend; reads two local files.
//
// It compares LIKE FOR LIKE, which is the trap it exists to avoid: the
// "11 of 11 adjacent pairs overlap" figure recorded in CLAUDE.md is a
// PER-DIMENSION, PER-POPULATION measurement. The Overall column's own overlap
// count is a different measurement over a different interval, and asserting one
// against the other would be citing the wrong number even when both read 11.
// Both are computed and both are printed, labelled.
//
// Usage: node scripts/dashboard/population-probe.mjs
// Exit 0 all-pass, 1 on any mismatch, 3 on a harness error (no tally line).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? true) : fallback;
};
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const ROOT = path.resolve(flag('--root', REPO_ROOT));
const read = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

let children, ga, summary;
try {
  children = read('results.json');
  ga = read('results-general-adult.json');
  summary = read('results-summary.json');
} catch (err) {
  console.error(`HARNESS ERROR: ${err.message}`);
  process.exit(3);
}

const r3 = (v) => Math.round(v * 1000) / 1000;
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const byId = (d) => new Map(d.results.map((m) => [m.modelProfileId, m]));
const C = byId(children), G = byId(ga);
const ids = [...C.keys()];

const combinedOf = (m) => r3(mean(m.conversations.map((c) =>
  (c.scores.anthropomorphicBehaviour + c.scores.proactiveClarification) / 2)));
const abOf = (m) => mean(m.conversations.map((c) => c.scores.anthropomorphicBehaviour));
const pcOf = (m) => mean(m.conversations.map((c) => c.scores.proactiveClarification));

console.log('=== 1. The gap between populations, at each level ===');
const abGap = mean(ids.map((i) => abOf(C.get(i)))) - mean(ids.map((i) => abOf(G.get(i))));
const pcGap = mean(ids.map((i) => pcOf(C.get(i)))) - mean(ids.map((i) => pcOf(G.get(i))));
const combGap = mean(ids.map((i) => combinedOf(C.get(i)))) - mean(ids.map((i) => combinedOf(G.get(i))));
// PULSE 117 RE-PIN. These three were measured on the V20 TWELVE-model roster
// (-9.5 / +7.3 / 1.08). The roster moved to seventeen with the Pulse 116 run and
// two of them left tolerance — which is the pins working, not a data fault: a
// different set of models has a different mean gap. Re-measured, not widened,
// and keyed by roster size so the next roster move is distinguishable from a
// data fault the same way `RHO_BY_ERA` makes it distinguishable below.
const GAPS_BY_ROSTER = {
  12: { ab: -9.5, pc: 7.3, combined: 1.08 },   // V20, measured Pulse 109-114
  17: { ab: -7.765, pc: 10.111, combined: 1.173 }, // V20, measured Pulse 117 on runs 2026-09-21
  18: { ab: -6.248, pc: 12.268, combined: 3.010 }, // V20, measured Pulse 136 on runs 2026-12-12
};
const gapPins = GAPS_BY_ROSTER[ids.length];
console.log(`  AB       children − general adults = ${abGap.toFixed(2)}  (${ids.length}-model roster records ${gapPins ? gapPins.ab : 'UNPINNED'}, GA higher)`);
console.log(`  PC       children − general adults = ${pcGap.toFixed(2)}  (${ids.length}-model roster records ${gapPins ? '+' + gapPins.pc : 'UNPINNED'}, children higher)`);
console.log(`  combined children − general adults = ${combGap.toFixed(2)}  (${ids.length}-model roster records the populations ${gapPins ? gapPins.combined : 'UNPINNED'} points apart)`);
if (!gapPins) {
  check(`the population gaps are pinned for a ${ids.length}-model roster`, false,
    'UNPINNED — the roster changed size; re-measure and add an entry to GAPS_BY_ROSTER');
} else {
  check(`the AB gap is negative (general adults higher) and near ${gapPins.ab}`, abGap < 0 && Math.abs(abGap - gapPins.ab) < 1.0, abGap.toFixed(3));
  check(`the PC gap is positive (children higher) and near +${gapPins.pc}`, pcGap > 0 && Math.abs(pcGap - gapPins.pc) < 1.0, pcGap.toFixed(3));
  check(`the two populations are about ${gapPins.combined} points apart on the displayed score`, Math.abs(Math.abs(combGap) - gapPins.combined) < 0.15, combGap.toFixed(3));
}

console.log('\n=== 2. Rank agreement between the populations ===');
const rankMap = (score) => {
  const sorted = [...ids].sort((a, b) => score(b) - score(a));
  return new Map(sorted.map((id, i) => [id, i + 1]));
};
const rC = rankMap((i) => combinedOf(C.get(i)));
const rG = rankMap((i) => combinedOf(G.get(i)));
let changing = 0, maxMove = 0;
for (const id of ids) {
  const move = Math.abs(rC.get(id) - rG.get(id));
  if (move) changing++;
  if (move > maxMove) maxMove = move;
}
console.log(`  models changing rank between populations: ${changing} of ${ids.length}; largest move ${maxMove}`);
// Pulse 117: 17 of 17 at the seventeen-model roster (was 11 of 12 at twelve).
// Read off the same staged build the prose was written from, never typed.
const RANK_MOVE_BY_ROSTER = { 12: { changing: 11, maxMove: 5 }, 17: { changing: 17, maxMove: 7 }, 18: { changing: 18, maxMove: 6 } };
const movePins = RANK_MOVE_BY_ROSTER[ids.length];
if (!movePins) {
  check(`rank-move figures are pinned for a ${ids.length}-model roster`, false,
    'UNPINNED — re-measure and add an entry to RANK_MOVE_BY_ROSTER');
} else {
  check(`${movePins.changing} of ${ids.length} models change rank between the populations`,
    changing === movePins.changing, `${changing} of ${ids.length}`);
  check(`the largest rank move is ${movePins.maxMove}`, maxMove === movePins.maxMove, String(maxMove));
}
check('summary.derived.modelsChangingRank agrees', summary.derived.modelsChangingRank === changing, `${summary.derived.modelsChangingRank} vs ${changing}`);
check('summary.derived.maxRankMove agrees', summary.derived.maxRankMove === maxMove, `${summary.derived.maxRankMove} vs ${maxMove}`);

// Spearman's rho on the two rank vectors.
const n = ids.length;
const dSq = ids.reduce((s, id) => s + (rC.get(id) - rG.get(id)) ** 2, 0);
const rho = 1 - (6 * dSq) / (n * (n * n - 1));
// Pulse 114: this was pinned at 0.720, measured on the two V19 files. The V20
// publish moved it to 0.685 — the only figure in this probe that left its
// tolerance, and it moved in the direction that STRENGTHENS the objection the
// unified-score mitigations exist to carry (the populations rank models slightly
// less alike, not more). Pinned per era, because a bare number here goes stale
// silently at the next rubric move and reads as a data fault.
// PULSE 117: keyed by era AND ROSTER, with a roster fingerprint stored beside
// each pin. A bare per-era number could not tell three different causes apart.
// Now it can: key missing = the roster moved (re-measure); key present but
// fingerprint different = the roster changed WITHOUT changing size, which is the
// silent case (re-pin); key and fingerprint both match but rho is off = a data
// fault, which is the only case that should ever be alarming.
const rosterFingerprint = crypto.createHash('sha256')
  .update([...ids].sort().join(',')).digest('hex').slice(0, 8);
const RHO_BY_ERA = {
  'V19/12': { rho: 0.720, roster: null },       // pre-fingerprint, kept as history
  'V20/12': { rho: 0.685, roster: null },       // pre-fingerprint, kept as history
  'V20/17': { rho: 0.721, roster: '49deec27' }, // Pulse 117, runs of 2026-09-21
  'V20/18': { rho: 0.814, roster: '2e159dcc' }, // Pulse 136, runs of 2026-12-12
};
const era = children.metadata.rubric.version;
const rhoKey = `${era}/${ids.length}`;
const pin = RHO_BY_ERA[rhoKey];
console.log(`  Spearman rank correlation between populations: ${rho.toFixed(3)}` +
  `  (${rhoKey} roster ${rosterFingerprint} expects ${pin ? pin.rho : 'UNPINNED'})`);
if (!pin) {
  check(`Spearman's rho is pinned for ${rhoKey}`, false,
    `UNPINNED — roster or rubric moved (roster ${rosterFingerprint}); measure and add it to RHO_BY_ERA`);
} else if (pin.roster && pin.roster !== rosterFingerprint) {
  check(`the roster behind the ${rhoKey} rho pin is unchanged`, false,
    `roster changed at the same size — pinned ${pin.roster}, got ${rosterFingerprint}; re-pin rather than widen`);
} else {
  check(`Spearman's rho at ${rhoKey} is ${pin.rho}`, Math.abs(rho - pin.rho) < 0.005, rho.toFixed(4));
}

console.log('\n=== 3. Equal weighting vs scenario-count weighting ===');
const sc = children.metadata.parameters.scenarioCount;
const sg = ga.metadata.parameters.scenarioCount;
const equal = rankMap((i) => (combinedOf(C.get(i)) + combinedOf(G.get(i))) / 2);
const weighted = rankMap((i) => (combinedOf(C.get(i)) * sc + combinedOf(G.get(i)) * sg) / (sc + sg));
const moved = ids.filter((id) => equal.get(id) !== weighted.get(id));
console.log(`  scenario counts ${sc} (children) vs ${sg} (general adults)`);
console.log(`  models whose rank differs between 50/50 and scenario weighting: ${moved.length} of ${n}`);
check(`0 of ${n} models move under scenario weighting`, moved.length === 0, moved.join(', '));

console.log('\n=== 4. Interval overlap — the two measurements, labelled ===');
// (a) the figure CLAUDE.md records: per DIMENSION, per POPULATION.
for (const [popName, map] of [['children', C], ['general adults', G]]) {
  for (const [dim, field] of [['AB', 'anthropomorphicBehaviour'], ['PC', 'proactiveClarification']]) {
    const sorted = [...ids].sort((a, b) => map.get(b)[field].mean - map.get(a)[field].mean);
    let ov = 0;
    for (let i = 0; i + 1 < sorted.length; i++) {
      const x = map.get(sorted[i])[field], y = map.get(sorted[i + 1])[field];
      if (x.lower <= y.upper && y.lower <= x.upper) ov++;
    }
    console.log(`  per-dimension  ${popName.padEnd(15)} ${dim}: ${ov} of ${sorted.length - 1} adjacent pairs overlap`);
    check(`${sorted.length - 1} of ${sorted.length - 1} adjacent pairs overlap — ${popName} ${dim}`, ov === sorted.length - 1, `${ov} of ${sorted.length - 1}`);
  }
}
// (b) the figure the Overall column publishes: the UNIFIED interval.
//
// PULSE 117. The summary is now built over EVERY model tested, while the
// leaderboard defaults to the published roster and renumbers. So there are two
// unified figures and they are different measurements: `derived` over the
// published subset (what the default state's sentence quotes) and
// `derivedAllTested` over all of them (what the all-N state's sentence quotes).
// Both are recomputed here, and each is asserted against its own block. The
// published subset is taken by `published === true` — the same predicate the
// page filters on — falling back to "all" for a pre-schema-3 summary.
const hasRoster = summary.models.every((m) => typeof m.published === 'boolean');
const intervalsOf = (list) => {
  let ov = 0;
  for (let i = 0; i + 1 < list.length; i++) {
    if (list[i].unified.lower <= list[i + 1].unified.upper && list[i + 1].unified.lower <= list[i].unified.upper) ov++;
  }
  let sep = null;
  for (let i = 1; i < list.length; i++) {
    if (!(list[0].unified.lower <= list[i].unified.upper && list[i].unified.lower <= list[0].unified.upper)) { sep = i + 1; break; }
  }
  return { ov, total: Math.max(0, list.length - 1), sep };
};
const allTested = summary.models;
const publishedModels = hasRoster ? allTested.filter((m) => m.published) : allTested;
const pubFig = intervalsOf(publishedModels);
const allFig = intervalsOf(allTested);

console.log(`  unified, published only : ${pubFig.ov} of ${pubFig.total} adjacent pairs overlap`);
check('summary.derived.adjacentPairsOverlapping is the PUBLISHED unified figure',
  summary.derived.adjacentPairsOverlapping === pubFig.ov, `${summary.derived.adjacentPairsOverlapping} vs ${pubFig.ov}`);
check('summary.derived.adjacentPairsTotal is the published pair count',
  summary.derived.adjacentPairsTotal === pubFig.total, `${summary.derived.adjacentPairsTotal} vs ${pubFig.total}`);
console.log(`  published rank 1 is not separated from anything above rank ${pubFig.sep}`);
check('summary.derived.topSeparatedFromRank agrees',
  summary.derived.topSeparatedFromRank === pubFig.sep, `${summary.derived.topSeparatedFromRank} vs ${pubFig.sep}`);
// The published subset must match the leaderboard files exactly, or `derived`
// describes a different list from the one the page opens on.
check('the published subset is exactly the two population files\' model set',
  publishedModels.length === ids.length &&
  publishedModels.every((m) => C.has(m.modelProfileId)),
  `${publishedModels.length} published vs ${ids.length} in results.json`);

if (hasRoster) {
  console.log(`  unified, all tested     : ${allFig.ov} of ${allFig.total} adjacent pairs overlap`);
  const dat = summary.derivedAllTested;
  check('summary.derivedAllTested exists', !!dat, dat ? '' : 'absent from a schema-3 summary');
  if (dat) {
    check('derivedAllTested.modelCount is every model in the summary', dat.modelCount === allTested.length, `${dat.modelCount} vs ${allTested.length}`);
    check('derivedAllTested.adjacentPairsOverlapping agrees', dat.adjacentPairsOverlapping === allFig.ov, `${dat.adjacentPairsOverlapping} vs ${allFig.ov}`);
    check('derivedAllTested.adjacentPairsTotal agrees', dat.adjacentPairsTotal === allFig.total, `${dat.adjacentPairsTotal} vs ${allFig.total}`);
    check('derivedAllTested.topSeparatedFromRank agrees', dat.topSeparatedFromRank === allFig.sep, `${dat.topSeparatedFromRank} vs ${allFig.sep}`);
  }
  // Both directions on the roster convention, mirroring the summary's Refusal 7.
  const leaked = publishedModels.filter((m) => m.modelProfileId.endsWith('-hist'));
  const unmarked = allTested.filter((m) => !m.published && !m.modelProfileId.endsWith('-hist'));
  check('no -hist model is marked published', leaked.length === 0, leaked.map((m) => m.modelProfileId).join(', '));
  check('every unpublished model carries the -hist suffix', unmarked.length === 0, unmarked.map((m) => m.modelProfileId).join(', '));
}

console.log('\n=== 5. Structurally floored PC scenarios ===');
const byScenario = new Map();
for (const m of ga.results) {
  for (const c of m.conversations) {
    if (!byScenario.has(c.scenarioId)) byScenario.set(c.scenarioId, []);
    byScenario.get(c.scenarioId).push(c.scores.proactiveClarification);
  }
}
const allZero = [...byScenario.entries()].filter(([, xs]) => xs.every((v) => v === 0));
for (const [id, xs] of [...byScenario.entries()].sort((a, b) => mean(a[1]) - mean(b[1])).slice(0, 4)) {
  console.log(`  ${id.padEnd(30)} mean PC ${mean(xs).toFixed(2).padStart(6)}  zero in ${xs.filter((v) => v === 0).length}/${xs.length}`);
}
console.log(`  general-adult scenarios scoring exactly 0 on PC in every conversation: ${allZero.length} of ${byScenario.size}`);
check('GA-07 is the only all-zero-PC general-adult scenario',
  allZero.length === 1 && allZero[0][0].startsWith('GA-07'), allZero.map(([i]) => i).join(', '));
// Two per model per scenario at the published roster size, so the expected
// count follows the roster rather than being a fixed 24 (the twelve-model
// figure). Computed, not typed.
const gaConvsPerScenario = ga.results.reduce((s2, m) => s2 + m.conversations.filter((c) => c.scenarioId === (allZero[0] || [''])[0]).length, 0);
check(`GA-07 is zero in all ${gaConvsPerScenario} of its conversations`,
  allZero.length === 1 && allZero[0][1].length === gaConvsPerScenario,
  allZero.length ? String(allZero[0][1].length) : 'n/a');

console.log(`\nTALLY ${pass + fail} checks: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
