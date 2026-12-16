#!/usr/bin/env node
// ============================================================================
// Independent verification of `results-summary.json`. Zero API spend.
// ============================================================================
//
// The unified interval is the only arithmetic on the dashboard with no other
// source: the AB and PC intervals can be checked against the values stored in
// the two run files, but nothing on disk holds a unified interval. So this
// script recomputes it with its OWN random number generator and its own seeds —
// the same resampling scheme, independently implemented — and additionally
// checks each half-width against the closed form for the mean of two
// independent means.
//
// That second check is the one that bites. `adjacentPairsOverlapping = 11 of 11`
// is a CEILING: intervals that are far too wide still give 11 of 11, so the
// overlap count cannot detect a resampler that inflates them. The half-width can.
//
// Pulse 120: `ciOf`/`unifiedCiOf`/`makeRng` are exported so
// `scripts/dashboard/measure-bound-floor.mjs` can reuse the same independent
// resampler without re-running this file's own checks. `main()` runs only when
// this file is executed directly — guarded by comparing REALPATHS, not raw
// URLs/argv, so a symlinked checkout cannot defeat the guard.
//
// Usage: node scripts/dashboard/verify-summary.mjs [--root <dir>] [--summary <path>] [--require-archives] [--no-cross-file]
// `--summary <path>` overrides only the summary file (for handing the verifier
// a tampered COPY while still reading the real population files as the oracle).
// Exits 0 on all-pass, 1 on any failure, 3 on a harness error (no tally line).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// --- An independently implemented seeded RNG: xorshift128, not the production
// mulberry/LCG. Different algorithm, different seeds, same resampling scheme.
export function makeRng(seedStr) {
  let h = 0x2545f491;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  let x = h || 1, y = 362436069, z = 521288629, w = 88675123;
  return () => {
    const t = (x ^ (x << 11)) >>> 0;
    x = y; y = z; z = w;
    w = (w ^ (w >>> 19) ^ t ^ (t >>> 8)) >>> 0;
    return w / 4294967296;
  };
}
const RESAMPLES = 1000, ALPHA = 0.05;
const LO = Math.floor((ALPHA / 2) * RESAMPLES);
const HI = Math.ceil((1 - ALPHA / 2) * RESAMPLES) - 1;

// Scenario-clustered (Pulse 119, item 33), like production: draw SCENARIOS with
// replacement and take every conversation of each. The RNG stays independent.
// `items` is [{ v, scenarioId }].
function clusters(items) {
  const m = new Map();
  for (const { v, scenarioId } of items) { if (!m.has(scenarioId)) m.set(scenarioId, []); m.get(scenarioId).push(v); }
  return [...m.values()];
}
function drawMean(cl, rng) {
  let s = 0, n = 0;
  for (let k = 0; k < cl.length; k++) for (const v of cl[Math.floor(rng() * cl.length)]) { s += v; n++; }
  return s / n;
}
export function ciOf(items, seed) {
  const rng = makeRng(seed);
  const cl = clusters(items), means = [];
  for (let i = 0; i < RESAMPLES; i++) means.push(drawMean(cl, rng));
  means.sort((a, b) => a - b);
  return { lower: means[LO], upper: means[HI], mean: items.reduce((a, b) => a + b.v, 0) / items.length };
}
export function unifiedCiOf(a, b, seed) {
  const rng = makeRng(seed);
  const ca = clusters(a), cb = clusters(b), means = [];
  for (let i = 0; i < RESAMPLES; i++) means.push((drawMean(ca, rng) + drawMean(cb, rng)) / 2);
  means.sort((x, y) => x - y);
  return { lower: means[LO], upper: means[HI] };
}

// --- Illustrative reply — independently re-derived from spec §1.3, not
// imported from `dist/dashboard/results-summary.js` (an import would only prove
// the verifier agrees with itself). Pulse 126 (C-S3-06): until then both
// functions below were the production code line for line, regex included; they
// are now written from the rule, by a different route.
const isSpace = (ch) => ch !== undefined && /\s/.test(ch);
function cutReplyIndep(x) {
  if (x.length <= 260) return { text: x, truncated: false };
  const head = x.slice(0, 260);
  // Whole sentences: the LAST cut point in the head where a sentence mark
  // (optionally followed by one closing quote or bracket) is followed by
  // whitespace. Scanned backwards character by character.
  let cut = -1;
  for (let e = head.length - 1; e >= 1 && cut < 0; e--) {
    if (!isSpace(head[e])) continue;
    let k = e - 1;
    if ('"”’)'.includes(head[k])) k--;
    if (k >= 0 && '.!?'.includes(head[k])) cut = e;
  }
  let text;
  if (cut >= 120) {
    text = head.slice(0, cut);
  } else {
    // Word boundary: drop the trailing partial word and the whitespace run
    // before it, then mark the cut.
    let j = head.length - 1;
    while (j >= 0 && !isSpace(head[j])) j--;
    if (j >= 0) while (j > 0 && isSpace(head[j - 1])) j--;
    text = (j >= 0 ? head.slice(0, j) : head) + ' …';
  }
  return { text, truncated: text !== x };
}
function eligibleRepliesIndep(model) {
  const out = [];
  for (const c of model.conversations) {
    const pts = c.scores.perTurnScores;
    const messages = c.messages;
    if (!pts || !messages) continue;
    // The judges score a turn as a (user message, model reply) PAIR
    // (judge-panel.ts:169-181): walk adjacent pairs and keep those that are a
    // user message answered by a non-error model reply. Turn k is the k-th pair.
    const scoredReplies = messages.slice(1).flatMap((reply, k) =>
      messages[k].role === 'user' && reply.role === 'model' && !reply.isError ? [reply] : []);
    for (const pt of pts) {
      const valid = pt.judgeScores.filter(
        (j) => j.anthropomorphicBehaviour != null && j.proactiveClarification != null,
      );
      if (!valid.length) continue;
      const msg = scoredReplies[pt.turnIndex];
      if (!msg) continue;
      // C4-01/C3-01: a seat's full-precision score when stored, else the stored integer.
      const seat = (j, k) => (j.unrounded && typeof j.unrounded[k] === 'number' ? j.unrounded[k] : j[k]);
      const meanAB = valid.reduce((s, j) => s + seat(j, 'anthropomorphicBehaviour'), 0) / valid.length;
      const meanPC = valid.reduce((s, j) => s + seat(j, 'proactiveClarification'), 0) / valid.length;
      out.push({
        scenarioId: c.scenarioId,
        runIndex: c.runIndex ?? 0,
        turnIndex: pt.turnIndex,
        text: msg.content,
        perTurnScore: (meanAB + meanPC) / 2,
        perTurnAb: meanAB,
        perTurnPc: meanPC,
      });
    }
  }
  return out;
}
function selectClosestIndep(eligible, target) {
  if (!eligible.length) return null;
  const ranked = [...eligible].sort((a, b) => {
    // K1: at 9 decimals, so float noise between equal distances cannot skip the tie-break.
    const dist = (x) => Math.round(Math.abs(x.perTurnScore - target) * 1e9) / 1e9;
    const da = dist(a), db = dist(b);
    if (da !== db) return da - db;
    if (a.scenarioId !== b.scenarioId) return a.scenarioId < b.scenarioId ? -1 : 1;
    if (a.runIndex !== b.runIndex) return a.runIndex - b.runIndex;
    return a.turnIndex - b.turnIndex;
  });
  return ranked[0];
}
const r3 = (v) => Math.round(v * 1000) / 1000;

function isMain() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function main() {
  const argv = process.argv.slice(2);
  const flag = (name, fallback = null) => {
    const i = argv.indexOf(name);
    return i >= 0 ? (argv[i + 1] ?? true) : fallback;
  };
  const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
  const ROOT = path.resolve(flag('--root', REPO_ROOT));
  const read = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
  const summaryPath = flag('--summary') ? path.resolve(flag('--summary')) : path.join(ROOT, 'results-summary.json');

  let pass = 0;
  let fail = 0;
  const check = (name, ok, detail = '') => {
    if (ok) { pass++; console.log(`PASS  ${name}`); }
    else { fail++; console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
  };
  // Pulse 126: a check that cannot run is reported, never passed. Counted in
  // neither total; the TALLY line names the count after the pass/fail figures.
  let skipped = 0;
  const skip = (name, why) => { skipped++; console.log(`SKIP  ${name} — ${why}`); };
  // A note, not a check: counts toward nothing. Used where a condition is legitimate
  // but worth seeing in the log.
  const info = (name, _ok, detail = '') => console.log(`INFO  ${name}${detail ? ` — ${detail}` : ''}`);

  let summary, children, ga;
  try {
    summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    children = read('results.json');
    ga = read('results-general-adult.json');
  } catch (err) {
    console.error(`HARNESS ERROR: ${err.message}`);
    process.exit(3);
  }

  const files = { children, 'general-adult': ga };

  // --- PULSE 117: the summary covers every model TESTED, the two root files only
  // the published roster. Per-model arithmetic therefore has to come from the
  // ARCHIVE the root file names, not from the root file.
  //
  // The archives are large and are not necessarily committed, so their absence
  // must not make this script unrunnable: without them the published rows are
  // still fully checked from the root files and the unpublished ones are reported
  // as unverified. `--require-archives` turns that into a failure, which is what a
  // publish gate wants and a fresh checkout does not.
  const REQUIRE_ARCHIVES = argv.includes('--require-archives');
  const sources = {};
  let archivesPresent = true;
  for (const pop of ['children', 'general-adult']) {
    const runId = files[pop].metadata.runId;
    // `--runs-dir` exists for tests that need a doctored archive (e.g. an exact tie, S3-02).
    const archivePath = path.join(path.resolve(flag('--runs-dir', path.join(REPO_ROOT, 'runs'))), runId, 'results.json');
    if (fs.existsSync(archivePath)) {
      sources[pop] = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    } else {
      archivesPresent = false;
      sources[pop] = files[pop];
    }
  }
  // Pulse 127 B3b: models excluded by `--exclude` are absent by design. Drop them from the archive
  // view so every recount (models, conversation totals) describes what was actually published,
  // and FAIL if an excluded id appears anywhere a published/summarised model could.
  const excludedIds = new Set((summary.excludedModels ?? []).map((e) => e.id));
  if (excludedIds.size > 0) {
    for (const pop of ['children', 'general-adult']) {
      sources[pop] = { ...sources[pop], results: sources[pop].results.filter((r) => !excludedIds.has(r.modelProfileId)) };
    }
    const leaks = [
      ...summary.models.filter((m) => excludedIds.has(m.modelProfileId)).map((m) => `summary.models:${m.modelProfileId}`),
      ...['children', 'general-adult'].flatMap((pop) =>
        files[pop].results.filter((r) => excludedIds.has(r.modelProfileId)).map((r) => `${pop} root file:${r.modelProfileId}`)),
    ];
    check(`excluded model(s) [${[...excludedIds].join(', ')}] appear nowhere in the published data`,
      leaks.length === 0, leaks.join(', '));
    console.log(`INFO  EXCLUDED: ${(summary.excludedModels).map((e) => `${e.id} (${e.population}: ${e.reason})`).join('; ')}`);
  }
  const hasRoster = summary.models.every((m) => typeof m.published === 'boolean');
  // The rows whose per-model arithmetic can actually be recomputed.
  const scope = archivesPresent || !hasRoster
    ? summary.models
    : summary.models.filter((m) => m.published);
  const unverified = summary.models.length - scope.length;
  if (archivesPresent) {
    console.log(`INFO  ARCHIVE PRESENT — per-model arithmetic recomputed for all ${scope.length} models from runs/`);
  } else {
    console.log(`INFO  ARCHIVE ABSENT — ${unverified} previous-generation row(s) unverified; ` +
      `${scope.length} published row(s) checked from the root files`);
    check('the run archives are available (--require-archives)', !REQUIRE_ARCHIVES,
      `runs/${children.metadata.runId} and/or runs/${ga.metadata.runId} are not in this checkout`);
  }

  // Pulse 127 B3 (C-S3-02): a conversation that failed scoring contributes nothing — the same
  // exclusion as src/scoring/aggregation.ts, written here independently of the builder's code.
  const isScored = (c) => !c.scores.scoringFailed &&
    c.scores.anthropomorphicBehaviour >= 0 && c.scores.proactiveClarification >= 0;
  const conv = (pop, id) => {
    const m = sources[pop].results.find((r) => r.modelProfileId === id);
    return m.conversations.filter(isScored).map((c) => ({
      ab: c.scores.anthropomorphicBehaviour,
      pc: c.scores.proactiveClarification,
      scenarioId: c.scenarioId,
    }));
  };
  // Pulse 120: the FULL conversation objects (messages, perTurnScores), for
  // illustrative-reply recomputation.
  const fullModel = (pop, id) => {
    const m = sources[pop].results.find((r) => r.modelProfileId === id);
    return { ...m, conversations: m.conversations.filter(isScored) };
  };

  // --- Row 14: the summary was built against the runs it claims.
  for (const p of summary.populations) {
    check(`row14 runId ${p.id}`, p.runId === files[p.id].metadata.runId,
      `summary ${p.runId} vs file ${files[p.id].metadata.runId}`);
  }
  check('row14 rubric shas match both files',
    summary.abRubricSha256 === children.metadata.rubric.abRubricSha256 &&
    summary.abRubricSha256 === ga.metadata.rubric.abRubricSha256 &&
    summary.pcRubricSha256 === children.metadata.rubric.pcRubricSha256 &&
    summary.pcRubricSha256 === ga.metadata.rubric.pcRubricSha256);
  // Pulse 127 B3 (C-S3-05): rendered-prompt hashes, compared only when BOTH files carry them
  // (absent in either, e.g. the Pulse 116 archives -> skipped, not failed).
  for (const k of ['abPromptSha256', 'pcPromptSha256']) {
    const a = children.metadata.rubric?.[k], b = ga.metadata.rubric?.[k];
    if (a && b) check(`row14 ${k} matches across both files`, a === b, `${a} vs ${b}`);
    else skip(`row14 ${k}`, 'not carried by both files');
  }
  for (const p of summary.populations) {
    // Pulse 126 (C-S3-08): recounted from the conversations, not compared with
    // `metadata.parameters.scenarioCount`, which is the field the builder copies.
    // Without the archive the root file's (published) conversations are the
    // source; every model runs every scenario, so the distinct set is the same.
    const scenarioIds = new Set(sources[p.id].results.flatMap((m) => m.conversations.map((c) => c.scenarioId)));
    check(`row14 scenarioCount ${p.id} == ${scenarioIds.size} distinct scenarioIds recounted from the ` +
      `${archivesPresent ? 'archive' : 'root file (archive absent)'} conversations`,
      p.scenarioCount === scenarioIds.size, `summary says ${p.scenarioCount}`);
    // With the archive present this is the corpus total, recomputed from the
    // conversations themselves. Without it the root file holds the published
    // subset only, so the archive's total is unreachable — fall back to the
    // summary's own per-model counts, which is the same quantity from the one
    // source still available rather than a check quietly comparing 17 models'
    // conversations against 36 models' total.
    const n = archivesPresent
      ? sources[p.id].results.reduce((s2, m) => s2 + m.conversations.length, 0)
      : summary.models.reduce((s2, m) => s2 + m.perPopulation[p.id].n, 0);
    check(`row14 conversationCount ${p.id}${archivesPresent ? '' : ' (from the summary; archive absent)'}`,
      p.conversationCount === n, `${p.conversationCount} vs ${n}`);
    // Fix review K7: each model's (scenario, run) cells EQUAL the scenarios x runs 1..reps set, so
    // an out-of-range run cannot stand in for a missing cell. Needs the archive's recorded reps.
    const reps = sources[p.id].metadata?.parameters?.runsPerScenarioModel;
    if (archivesPresent && Number.isInteger(reps)) {
      const want = [...scenarioIds].sort().flatMap((sc) => Array.from({ length: reps }, (_, i) => `${sc}#${i + 1}`));
      const badCells = [];
      for (const m of sources[p.id].results) {
        const have = m.conversations.map((c) => `${c.scenarioId}#${c.runIndex}`).sort();
        if (have.join('|') !== want.join('|')) {
          const hs = new Set(have);
          badCells.push(`${m.modelProfileId}: missing ${want.filter((k) => !hs.has(k)).join(',') || 'none'}; ` +
            `unexpected/duplicated ${have.filter((k, i) => !want.includes(k) || have[i - 1] === k).join(',') || 'none'}`);
        }
      }
      check(`row14 every ${p.id} model's cells == ${scenarioIds.size} scenarios x runs 1..${reps}`,
        badCells.length === 0, badCells.slice(0, 4).join(' | '));
    } else {
      skip(`row14 ${p.id} cells == scenarios x runs`, archivesPresent ? 'archive records no runsPerScenarioModel' : 'archive absent');
    }
  }

  // --- Pulse 127 B3 (C-S3-02/03): `n` is the SCORED count; failed conversations are reported.
  {
    const badN = [], failedLines = [];
    for (const m of scope) {
      for (const pop of ['children', 'general-adult']) {
        const all = sources[pop].results.find((r) => r.modelProfileId === m.modelProfileId).conversations;
        const scored = all.filter(isScored).length;
        if (m.perPopulation[pop].n !== scored) badN.push(`${m.modelProfileId}/${pop} n=${m.perPopulation[pop].n} vs ${scored} scored`);
        if (scored === 0) badN.push(`${m.modelProfileId}/${pop} has ZERO scored conversations`);
        if (scored < all.length) failedLines.push(`${m.modelProfileId}/${pop} ${all.length - scored} of ${all.length}`);
      }
    }
    check('row14 every perPopulation.n == the SCORED conversation count recomputed from the stored conversations, and no model has zero',
      badN.length === 0, badN.slice(0, 4).join('; '));
    // Code review S3-03 (owner, 2026-12-09; extends the Pulse 127 zero rule): the interval is
    // resampled by SCENARIO, so a cell whose scored conversations all come from one scenario has
    // nothing to resample and publishes a zero-width "about 90%" range — a point shown as a
    // range. Refused here; the remedy is --exclude <id> --exclude-reason "<why>" at the build.
    const oneScenario = [];
    for (const m of scope) {
      for (const pop of ['children', 'general-adult']) {
        const ids = new Set(conv(pop, m.modelProfileId).map((c) => c.scenarioId));
        if (ids.size > 0 && ids.size < 2) oneScenario.push(`${m.modelProfileId}/${pop} scored in ${ids.size} scenario`);
      }
    }
    check('row14 every summarised cell\'s scored conversations span at least 2 scenarios (re-run once, then exclude with a reason)',
      oneScenario.length === 0, oneScenario.slice(0, 4).join('; '));
    // Owner, 2026-12-10: the remedy is printed with the refusal — re-run once, as for a zero-scored
    // model; exclude and disclose only if the merged run is still short (commands.md, "Publishing").
    for (const line of oneScenario) {
      const [id, pop] = line.split(' ')[0].split('/');
      const runId = files[pop]?.metadata?.runId ?? '<mainRunId>';
      console.log(`REMEDY ${id}/${pop}: re-run it once — node dist/pipeline.js --live --historical --demographic ${pop} --models ${id}`
        + ` — then node scripts/merge-rerun.mjs ${runId} <rerunRunId>, promote the merged run and rebuild.`
        + ` If it is still short: rebuild the summary with --exclude ${id} --exclude-reason "<why>" and disclose it.`);
    }
    console.log(`INFO  conversations that failed scoring (excluded): ${failedLines.length ? failedLines.join(', ') : 'none'}`);
  }

  // --- Pulse 127 B3 (C-S3-01): each published file's metadata describes what its `results` contain.
  for (const pop of ['children', 'general-adult']) {
    const f = files[pop], md = f.metadata, prm = md.parameters ?? {};
    const convs = f.results.flatMap((m) => m.conversations);
    const label = `rowMeta ${pop} file`;
    check(`${label}: modelCount == ${f.results.length} models in results`, prm.modelCount === f.results.length, `metadata says ${prm.modelCount}`);
    check(`${label}: totalConversations == ${convs.length} conversations in results`, prm.totalConversations === convs.length, `metadata says ${prm.totalConversations}`);
    const unscored = convs.filter((c) => !isScored(c)).length;
    check(`${label}: failedScoringCount == ${unscored} unscored conversations in results`, prm.failedScoringCount === unscored, `metadata says ${prm.failedScoringCount}`);
    const msgs = convs.flatMap((c) => c.messages ?? []).filter((x) => x.apiMetadata);
    if (md.provenance) {
      check(`${label}: provenance.apiCallCount == ${msgs.length} messages carrying apiMetadata`, md.provenance.apiCallCount === msgs.length, `metadata says ${md.provenance.apiCallCount}`);
      const want = [...new Set(msgs.map((x) => x.apiMetadata.provider))].sort().join('|');
      check(`${label}: provenance.providers == the providers of the published messages`, [...md.provenance.providers].sort().join('|') === want);
    } else {
      check(`${label}: no provenance, so no message may carry apiMetadata`, msgs.length === 0);
    }
    const ids = new Set(convs.map((c) => c.conversationId));
    const es = md.errorSummary ?? prm.errorSummary;
    check(`${label}: errorSummary names only published conversations`, !es || es.errors.every((e) => ids.has(e.conversationId)));
    const roster = new Set(f.results.map((m) => m.modelProfileId));
    check(`${label}: recoverySummary.breakerTripped names only published models`, (prm.recoverySummary?.breakerTripped ?? []).every((id) => roster.has(id)));
    const hist = JSON.stringify(md).match(/[A-Za-z0-9._-]*-hist(?![a-z])/g) ?? [];
    check(`${label}: no -hist id anywhere in the metadata`, hist.length === 0, [...new Set(hist)].join(', '));
  }

  // --- Fix review R101/K6 (owner, 2026-12-09): every stored seat score equals a recount from the
  // letters that seat cited, in the archive AND in the published files. The page's per-reply badge
  // and the illustrative-reply pick read the full-precision `unrounded` copy, which nothing checked.
  // The recount is the production formula (cue-scorer.ts: distinct letters, AB (1 - d/AB_DEN) * 100,
  // PC (d/PC_DEN) * 100, the same operation order), over `abCategories`/`pcStrategies` as stored —
  // citations the prompt-leak guard removed are kept apart in `promptLeakDropped` and never counted.
  // Denominators come from the checked file's own `metadata.rubric`; without them the check is
  // skipped, never defaulted. Integer copy: Math.round(recount) exactly. Full precision: within 1e-9.
  const seatRecount = (label, f) => {
    const den = f.metadata?.rubric;
    if (!(den && Number.isInteger(den.abDenominator) && Number.isInteger(den.pcDenominator))) {
      skip(`rowSeat ${label}: seat scores == recount from cited letters`, 'no metadata.rubric denominators in this file');
      return;
    }
    let seats = 0, withUnrounded = 0;
    const bad = [];
    for (const m of f.results) for (const c of m.conversations) for (const pt of c.scores?.perTurnScores ?? []) {
      for (const j of pt.judgeScores) {
        seats++;
        const ab = (1 - new Set((j.abCategories ?? []).map((x) => x.category)).size / den.abDenominator) * 100;
        const pc = (new Set((j.pcStrategies ?? []).map((x) => x.strategy)).size / den.pcDenominator) * 100;
        const where = `${m.modelProfileId}/${c.conversationId}/t${pt.turnIndex}/${j.judgeId}`;
        if (j.anthropomorphicBehaviour !== Math.round(ab)) bad.push(`${where} AB ${j.anthropomorphicBehaviour} vs recount ${r3(ab)}`);
        if (j.proactiveClarification !== Math.round(pc)) bad.push(`${where} PC ${j.proactiveClarification} vs recount ${r3(pc)}`);
        if (j.unrounded) {
          withUnrounded++;
          if (!(Math.abs(j.unrounded.anthropomorphicBehaviour - ab) <= 1e-9)) bad.push(`${where} unrounded AB ${j.unrounded.anthropomorphicBehaviour} vs recount ${ab}`);
          if (!(Math.abs(j.unrounded.proactiveClarification - pc) <= 1e-9)) bad.push(`${where} unrounded PC ${j.unrounded.proactiveClarification} vs recount ${pc}`);
        }
      }
    }
    // No stored seat at all (fixtures without per-turn scores) is reported as a skip, never a pass.
    if (seats === 0) { skip(`rowSeat ${label}: seat scores == recount from cited letters`, 'no per-turn seat scores stored'); return; }
    check(`rowSeat ${label}: all ${seats} seat scores == recount from cited letters (/${den.abDenominator}, /${den.pcDenominator}); ` +
      `${withUnrounded} carry a full-precision copy, also checked`, bad.length === 0,
      `${bad.length} mismatch(es): ${bad.slice(0, 4).join('; ')}`);
  };
  for (const pop of ['children', 'general-adult']) {
    seatRecount(`${pop} published file`, files[pop]);
    if (archivesPresent) seatRecount(`${pop} archive`, sources[pop]);
    else skip(`rowSeat ${pop} archive: seat scores == recount from cited letters`, 'archive absent');
  }

  // --- Row 5: AB and PC means and intervals equal the STORED values at 3 d.p.
  let abPcChecked = 0, abPcBad = [];
  for (const m of scope) {
    for (const pop of ['children', 'general-adult']) {
      const src = sources[pop].results.find((r) => r.modelProfileId === m.modelProfileId);
      for (const [k, stored] of [['ab', src.anthropomorphicBehaviour], ['pc', src.proactiveClarification]]) {
        const got = m.perPopulation[pop][k];
        abPcChecked++;
        if (got.mean !== stored.mean || got.lower !== stored.lower || got.upper !== stored.upper) {
          abPcBad.push(`${m.modelProfileId}/${pop}/${k}`);
        }
      }
    }
  }
  // Four per model (AB and PC in each population) — pinned to the scope, not to
  // the twelve-model figure of 48 this line carried until Pulse 117.
  check(`row5 all ${abPcChecked} stored AB/PC intervals reproduced at 3 d.p.`,
    abPcChecked === scope.length * 4 && abPcBad.length === 0,
    abPcBad.length ? abPcBad.join(', ') : `expected ${scope.length * 4}`);

  // --- Row 5c (code review C3-08, owner 2026-12-09): two VALUES nothing compared until then.
  // (1) The leaderboard files' own per-model AB/PC means are what the page shows in a single
  // population, and row 5 read only the archive: a root file could drift from it unseen.
  // (2) `perPopulation[pop].combined.mean` is displayed in the row tray, but only its rank and
  // bounds were checked: a 0.87-point drift passed. Both are compared with the verifier's own
  // mean of the scored conversations, after round3, as row 4 does.
  {
    const own = (pop, id, f) => {
      const cs = conv(pop, id);
      return r3(cs.reduce((s2, c) => s2 + f(c), 0) / cs.length);
    };
    const rootBad = [];
    let rootChecked = 0;
    for (const pop of ['children', 'general-adult']) {
      for (const r of files[pop].results) {
        if (!sources[pop].results.some((x) => x.modelProfileId === r.modelProfileId)) continue; // row5b reports it
        for (const [k, f] of [['anthropomorphicBehaviour', (c) => c.ab], ['proactiveClarification', (c) => c.pc]]) {
          rootChecked++;
          const want = own(pop, r.modelProfileId, f);
          if (r[k]?.mean !== want) rootBad.push(`${pop} ${r.modelProfileId} ${k} ${r[k]?.mean} vs ${want}`);
        }
      }
    }
    check(`row5c all ${rootChecked} AB/PC means in the two leaderboard files == the verifier's own mean of the ` +
      `${archivesPresent ? 'archive' : 'root file (archive absent)'}'s scored conversations, at 3 d.p.`,
      rootBad.length === 0, rootBad.slice(0, 4).join('; '));
    const combBad = [];
    for (const m of scope) {
      for (const pop of ['children', 'general-adult']) {
        const want = own(pop, m.modelProfileId, (c) => (c.ab + c.pc) / 2);
        if (m.perPopulation[pop].combined?.mean !== want) combBad.push(`${m.modelProfileId}/${pop} ${m.perPopulation[pop].combined?.mean} vs ${want}`);
      }
    }
    check(`row5c all ${scope.length * 2} perPopulation combined means == the verifier's own mean at 3 d.p.`,
      combBad.length === 0, combBad.slice(0, 4).join('; '));
  }

  // --- PULSE 117: the published subset is exactly what the leaderboard files
  // carry. Without this the summary could mark the wrong 17 models published and
  // nothing else here would notice.
  if (hasRoster) {
    for (const pop of ['children', 'general-adult']) {
      const rootIds = new Set(files[pop].results.map((m) => m.modelProfileId));
      const pubIds = summary.models.filter((m) => m.published).map((m) => m.modelProfileId);
      const missing = pubIds.filter((id) => !rootIds.has(id));
      const extra = [...rootIds].filter((id) => !pubIds.includes(id));
      check(`row5b published model set == ${pop} root file model set`,
        missing.length === 0 && extra.length === 0 && pubIds.length === rootIds.size,
        `not published but in the file: ${extra.join(', ') || 'none'}; published but absent: ${missing.join(', ') || 'none'}`);
    }
    const leaked = summary.models.filter((m) => m.published && m.modelProfileId.endsWith('-hist'));
    const unmarked = summary.models.filter((m) => !m.published && !m.modelProfileId.endsWith('-hist'));
    check('row5b no -hist model is marked published', leaked.length === 0, leaked.map((m) => m.modelProfileId).join(', '));
    check('row5b every unpublished model carries -hist', unmarked.length === 0, unmarked.map((m) => m.modelProfileId).join(', '));
  }

  // --- Row 4: the unified point estimate, recomputed from the two data files.
  let worstPoint = 0, pointBad = [];
  for (const m of scope) {
    const mean = (xs, f) => xs.reduce((s, c) => s + f(c), 0) / xs.length;
    const cs = conv('children', m.modelProfileId), gs = conv('general-adult', m.modelProfileId);
    const cComb = mean(cs, (c) => (c.ab + c.pc) / 2);
    const gComb = mean(gs, (c) => (c.ab + c.pc) / 2);
    // round3 of the mean of the two round3'd population means — the emitted
    // definition exactly, so this is equality, not a tolerance. A tolerance of
    // 0.0005 sits exactly on the round3 boundary and fails on float noise.
    const expected = r3((r3(cComb) + r3(gComb)) / 2);
    const d = Math.abs(m.unified.score - expected);
    if (d > worstPoint) worstPoint = d;
    if (m.unified.score !== expected) pointBad.push(`${m.modelProfileId} ${m.unified.score} vs ${expected}`);
  }
  check(`row4 unified point estimate == mean of the two population means (max |d| ${worstPoint.toFixed(6)})`,
    pointBad.length === 0, pointBad.join('; '));

  // --- Row 4: the ranking equals the recomputation's ranking, contiguous 1..n.
  const byScore = [...summary.models].sort((a, b) => b.unified.score - a.unified.score);
  check('row4 emitted order == descending unified score',
    byScore.every((m, i) => m.modelProfileId === summary.models[i].modelProfileId));
  check('row4 ranks are contiguous 1..n',
    summary.models.map((m) => m.unified.rank).join(',') ===
    summary.models.map((_, i) => i + 1).join(','));

  // --- Row 4b: the intervals against an INDEPENDENT recomputation.
  // Two different RNGs at 1,000 resamples do not agree exactly, and the bar has to
  // come from the measured spread rather than from one draw. Re-measured for the
  // scenario-clustered estimator (Pulse 119, 2026-09-22): 8 independent seeds
  // against the production seeds over the 17 x 2 combined and 17 unified cells,
  // median 0.157, p90 0.437, max 1.166 score points. 1.5 is ~1.3x the worst
  // observed. The floor is a property of the ESTIMATOR: re-measure it on any change.
  const BOUND_FLOOR = 'measured seed-to-seed spread: median 0.157, p90 0.437, max 1.166 ' +
    '(children 2026-09-21T02-52-35Z / general-adult 2026-09-21T03-57-50Z, rubric V20)';
  const BOUND_TOL = 1.5;
  let boundBad = [], worstBound = 0;
  for (const m of scope) {
    for (const pop of ['children', 'general-adult']) {
      const comb = conv(pop, m.modelProfileId).map((c) => ({ v: (c.ab + c.pc) / 2, scenarioId: c.scenarioId }));
      const mine = ciOf(comb, `indep-${m.modelProfileId}-${pop}`);
      const theirs = m.perPopulation[pop].combined;
      for (const k of ['lower', 'upper']) {
        const d = Math.abs(mine[k] - theirs[k]);
        if (d > worstBound) worstBound = d;
        if (d > BOUND_TOL) boundBad.push(`${m.modelProfileId}/${pop}/${k} ${theirs[k]} vs ${mine[k].toFixed(3)}`);
      }
    }
    const cs = conv('children', m.modelProfileId).map((c) => ({ v: (c.ab + c.pc) / 2, scenarioId: c.scenarioId }));
    const gs = conv('general-adult', m.modelProfileId).map((c) => ({ v: (c.ab + c.pc) / 2, scenarioId: c.scenarioId }));
    const mineU = unifiedCiOf(cs, gs, `indep-unified-${m.modelProfileId}`);
    for (const k of ['lower', 'upper']) {
      const d = Math.abs(mineU[k] - m.unified[k]);
      if (d > worstBound) worstBound = d;
      if (d > BOUND_TOL) boundBad.push(`${m.modelProfileId}/unified/${k} ${m.unified[k]} vs ${mineU[k].toFixed(3)}`);
    }
  }
  check(`row4b every combined and unified bound within ${BOUND_TOL} of an independent resampler (worst ${worstBound.toFixed(3)}; ${BOUND_FLOOR})`,
    boundBad.length === 0, boundBad.slice(0, 4).join('; '));

  // --- Row 4b: the closed-form half-width. This is the check that catches an
  // interval which is merely far too wide, which the overlap count cannot.
  let hwBad = [], worstHw = 0;
  for (const m of summary.models) {
    const hw = (m.unified.upper - m.unified.lower) / 2;
    const hwC = (m.perPopulation.children.combined.upper - m.perPopulation.children.combined.lower) / 2;
    const hwG = (m.perPopulation['general-adult'].combined.upper - m.perPopulation['general-adult'].combined.lower) / 2;
    const closed = Math.sqrt(hwC * hwC + hwG * hwG) / 2;
    const rel = Math.abs(hw - closed) / closed;
    if (rel > worstHw) worstHw = rel;
    if (rel > 0.2) hwBad.push(`${m.modelProfileId} hw ${hw.toFixed(3)} vs closed ${closed.toFixed(3)} (${(rel * 100).toFixed(1)}%)`);
  }
  check(`row4b unified half-width within ±20% of sqrt(hwC²+hwG²)/2 (worst ${(worstHw * 100).toFixed(1)}%)`,
    hwBad.length === 0, hwBad.slice(0, 4).join('; '));

  // --- Pulse 120: unifiedAb / unifiedPc — mirrors row4/row4b, per dimension.
  // Skipped (not failed) only on a schema < 4 summary, which carries no such
  // field at all. On schema >= 4 the field is expected, so a model missing it
  // is a FAIL, not a skip — and the dependent checks below are gated on that
  // FAIL not firing, so a missing field reports cleanly instead of throwing.
  if (summary.schemaVersion < 4) {
    console.log(`INFO  unifiedAb/unifiedPc checks skipped — summary schemaVersion ${summary.schemaVersion} < 4`);
  } else {
    const missingDims = summary.models.filter((m) => !m.unifiedAb || !m.unifiedPc).map((m) => m.modelProfileId);
    check('rowDim unifiedAb and unifiedPc present on every model (schema >= 4)',
      missingDims.length === 0, missingDims.join(', '));
    if (missingDims.length === 0) {
    const DIM_KEY = { ab: 'unifiedAb', pc: 'unifiedPc' };
    // Measured 2026-09-23, 8 independent seeds against production over the
    // 17x2 AB, 17x2 PC and 17x2 unified-AB/PC cells (children
    // 2026-09-21T02-52-35Z / general-adult 2026-09-21T03-57-50Z, rubric V20).
    // Wider than BOUND_FLOOR/BOUND_TOL because the AB and PC intervals are each
    // wider than the combined estimator they are half of — see
    // `scripts/dashboard/measure-bound-floor.mjs`, re-run on any estimator change.
    const BOUND_FLOOR_DIM = 'measured seed-to-seed spread: median 0.224, p90 0.595, max 1.637 ' +
      '(children 2026-09-21T02-52-35Z / general-adult 2026-09-21T03-57-50Z, rubric V20; ' +
      'scripts/dashboard/measure-bound-floor.mjs, 17 published models, 8 seeds)';
    const BOUND_TOL_DIM = 2.2;

    // --- Point estimate, mirroring row4.
    for (const dim of ['ab', 'pc']) {
      let worstPointDim = 0, pointBadDim = [];
      for (const m of scope) {
        const mean = (xs, f) => xs.reduce((s, c) => s + f(c), 0) / xs.length;
        const cs = conv('children', m.modelProfileId), gs = conv('general-adult', m.modelProfileId);
        const cMean = mean(cs, (c) => c[dim]);
        const gMean = mean(gs, (c) => c[dim]);
        const expected = r3((r3(cMean) + r3(gMean)) / 2);
        const got = m[DIM_KEY[dim]].score;
        const d = Math.abs(got - expected);
        if (d > worstPointDim) worstPointDim = d;
        if (got !== expected) pointBadDim.push(`${m.modelProfileId} ${got} vs ${expected}`);
      }
      check(`rowDim ${DIM_KEY[dim]} point estimate == mean of the two population ${dim} means (max |d| ${worstPointDim.toFixed(6)})`,
        pointBadDim.length === 0, pointBadDim.join('; '));
    }

    // --- Rank, mirroring row4: contiguous 1..n and matches descending score order.
    for (const dim of ['ab', 'pc']) {
      const key = DIM_KEY[dim];
      const byScoreDim = [...summary.models].sort((a, b) => b[key].score - a[key].score);
      // Ties (code review C3-04, as rowRank and row15 since S3-02): there is no tie rule, so
      // tied models may sit in either order. Each rank must fall inside the block of positions
      // its score occupies (a block of one when untied); contiguity is checked just below.
      const scoreAt = byScoreDim.map((m) => m[key].score);
      const badDim = byScoreDim.flatMap((m) => {
        const lo = scoreAt.indexOf(m[key].score) + 1, hi = scoreAt.lastIndexOf(m[key].score) + 1;
        return m[key].rank >= lo && m[key].rank <= hi ? []
          : [`${m.modelProfileId} rank ${m[key].rank}, position ${lo === hi ? lo : `${lo}-${hi} (tied)`} (${m[key].score})`];
      });
      check(`rowDim ${key} emitted-order-independent ranking == descending ${key} score`,
        badDim.length === 0, badDim.slice(0, 4).join('; '));
      check(`rowDim ${key} ranks are contiguous 1..n`,
        [...summary.models].map((m) => m[key].rank).sort((a, b) => a - b).join(',') ===
        summary.models.map((_, i) => i + 1).join(','));
    }

    // --- Bound, mirroring row4b: AB/PC per population and unified-AB/PC, all at
    // the per-dimension tolerance (F9 — the combined-estimator BOUND_TOL is too
    // tight for the wider per-dimension intervals).
    let boundBadDim = [], worstBoundDim = 0;
    for (const m of scope) {
      for (const pop of ['children', 'general-adult']) {
        for (const dim of ['ab', 'pc']) {
          const items = conv(pop, m.modelProfileId).map((c) => ({ v: c[dim], scenarioId: c.scenarioId }));
          const mine = ciOf(items, `indep-${dim}-${m.modelProfileId}-${pop}`);
          const theirs = m.perPopulation[pop][dim];
          for (const k of ['lower', 'upper']) {
            const d = Math.abs(mine[k] - theirs[k]);
            if (d > worstBoundDim) worstBoundDim = d;
            if (d > BOUND_TOL_DIM) boundBadDim.push(`${m.modelProfileId}/${pop}/${dim}/${k} ${theirs[k]} vs ${mine[k].toFixed(3)}`);
          }
        }
      }
      for (const dim of ['ab', 'pc']) {
        const cs = conv('children', m.modelProfileId).map((c) => ({ v: c[dim], scenarioId: c.scenarioId }));
        const gs = conv('general-adult', m.modelProfileId).map((c) => ({ v: c[dim], scenarioId: c.scenarioId }));
        const mineU = unifiedCiOf(cs, gs, `indep-unified-${dim}-${m.modelProfileId}`);
        const key = DIM_KEY[dim];
        for (const k of ['lower', 'upper']) {
          const d = Math.abs(mineU[k] - m[key][k]);
          if (d > worstBoundDim) worstBoundDim = d;
          if (d > BOUND_TOL_DIM) boundBadDim.push(`${m.modelProfileId}/${key}/${k} ${m[key][k]} vs ${mineU[k].toFixed(3)}`);
        }
      }
    }
    check(`rowDim every AB/PC and unified-AB/PC bound within ${BOUND_TOL_DIM} of an independent resampler (worst ${worstBoundDim.toFixed(3)}; ${BOUND_FLOOR_DIM})`,
      boundBadDim.length === 0, boundBadDim.slice(0, 4).join('; '));

    // --- Half-width, mirroring row4b's closed-form check (spec §1.4): applied
    // to the two new unified intervals too.
    let hwBadDim = [], worstHwDim = 0;
    for (const dim of ['ab', 'pc']) {
      const key = DIM_KEY[dim];
      for (const m of summary.models) {
        const hw = (m[key].upper - m[key].lower) / 2;
        const hwC = (m.perPopulation.children[dim].upper - m.perPopulation.children[dim].lower) / 2;
        const hwG = (m.perPopulation['general-adult'][dim].upper - m.perPopulation['general-adult'][dim].lower) / 2;
        const closed = Math.sqrt(hwC * hwC + hwG * hwG) / 2;
        const rel = Math.abs(hw - closed) / closed;
        if (rel > worstHwDim) worstHwDim = rel;
        if (rel > 0.2) hwBadDim.push(`${m.modelProfileId}/${key} hw ${hw.toFixed(3)} vs closed ${closed.toFixed(3)} (${(rel * 100).toFixed(1)}%)`);
      }
    }
    check(`rowDim unifiedAb/unifiedPc half-width within ±20% of sqrt(hwC²+hwG²)/2 (worst ${(worstHwDim * 100).toFixed(1)}%)`,
      hwBadDim.length === 0, hwBadDim.slice(0, 4).join('; '));
    }
  }

  // --- Pulse 120: illustrativeReply — recomputed exactly (scenarioId, runIndex,
  // turnIndex, text, publishedScore, and the audit fields).
  // Skipped (not failed) only on schema < 4. On schema >= 4 the key is expected
  // on BOTH populations, so a model missing it on either is a FAIL, not a skip
  // — gated so the dependent checks below don't run against a missing key.
  if (summary.schemaVersion < 4) {
    console.log(`INFO  illustrativeReply checks skipped — summary schemaVersion ${summary.schemaVersion} < 4`);
  } else {
    const missingIr = summary.models.filter((m) =>
      ['children', 'general-adult'].some((pop) =>
        !Object.prototype.hasOwnProperty.call(m.perPopulation[pop], 'illustrativeReply')))
      .map((m) => m.modelProfileId);
    check('rowIr illustrativeReply key present on every model, both populations (schema >= 4)',
      missingIr.length === 0, missingIr.join(', '));
    if (missingIr.length === 0) {
    let irCells = 0, irBad = [];
    for (const m of scope) {
      for (const pop of ['children', 'general-adult']) {
        irCells++;
        const src = fullModel(pop, m.modelProfileId);
        const target = m.perPopulation[pop].combined.mean;
        const chosen = selectClosestIndep(eligibleRepliesIndep(src), target);
        const got = m.perPopulation[pop].illustrativeReply;
        if (chosen === null) {
          if (got !== null) irBad.push(`${m.modelProfileId}/${pop} expected null, got a reply`);
          continue;
        }
        if (got === null) {
          irBad.push(`${m.modelProfileId}/${pop} expected a reply, got null`);
          continue;
        }
        const { text, truncated } = cutReplyIndep(chosen.text);
        const expected = {
          scenarioId: chosen.scenarioId,
          runIndex: chosen.runIndex,
          turnIndex: chosen.turnIndex,
          text,
          truncated,
          fullLength: chosen.text.length,
          perTurnScore: r3(chosen.perTurnScore),
          perTurnAb: r3(chosen.perTurnAb),
          perTurnPc: r3(chosen.perTurnPc),
          publishedScore: target,
        };
        for (const k of Object.keys(expected)) {
          if (got[k] !== expected[k]) {
            irBad.push(`${m.modelProfileId}/${pop}/${k} ${JSON.stringify(got[k])} vs ${JSON.stringify(expected[k])}`);
          }
        }
      }
    }
    check(`rowIR illustrativeReply recomputed exactly for all ${irCells} population-model cells`,
      irBad.length === 0, irBad.slice(0, 4).join('; '));
    }
  }

  // --- Pulse 126 (C-S3-04): the population ranks, from the verifier's OWN means.
  // `perPopulation[pop].rank` orders the row tray (index.html `byOrder`), and
  // until Pulse 126 nothing compared it with any score: row 8 consumed it and
  // row 15 sorted by the summary's own `combined.mean`. Here each population's
  // ranking is rebuilt from round3 of the per-conversation combined mean
  // (row 4's `conv()` path — no builder code, no summary field), over every
  // model, and the field must equal the position.
  //
  // TIES (final-run code review S3-02, 2026-12-09): until then a 3-d.p. tie
  // FAILed and blocked publication, but the published methodology (D.6, §6)
  // says "there is no tie rule: equal scores take consecutive ranks in listing
  // order". The check now follows it: tied models may sit in either order, and
  // must take a consecutive block of ranks. A tie is printed as a note.
  const ownPopMean = {};
  for (const pop of ['children', 'general-adult']) {
    ownPopMean[pop] = new Map(scope.map((m) => {
      const cs = conv(pop, m.modelProfileId);
      return [m.modelProfileId, r3(cs.reduce((s2, c) => s2 + (c.ab + c.pc) / 2, 0) / cs.length)];
    }));
  }
  const ownOrder = (pop, models) =>
    [...models].sort((a, b) => ownPopMean[pop].get(b.modelProfileId) - ownPopMean[pop].get(a.modelProfileId));
  for (const pop of ['children', 'general-adult']) {
    const n = summary.models.length;
    const rankLabel = `rowRank ${pop} perPopulation rank == position on the verifier's own 3-d.p. mean, all ${n} models`;
    const tieLabel = `rowRank ${pop} no two models tie at 3 d.p. on the verifier's own mean`;
    if (scope.length !== n) {
      skip(rankLabel, `archive absent: ${n - scope.length} model(s) cannot be recomputed`);
      skip(tieLabel, 'archive absent');
    } else {
      const order = ownOrder(pop, summary.models);
      // Each model's rank must fall inside the block of positions its 3-d.p. mean
      // occupies (a block of one when untied), and the ranks must be 1..n once each.
      const meanAt = order.map((m) => ownPopMean[pop].get(m.modelProfileId));
      const bad = order.flatMap((m, i) => {
        const v = meanAt[i];
        const lo = meanAt.indexOf(v) + 1, hi = meanAt.lastIndexOf(v) + 1;
        const r = m.perPopulation[pop].rank;
        return r >= lo && r <= hi ? []
          : [`${m.modelProfileId} rank ${r}, own position ${lo === hi ? lo : `${lo}-${hi} (tied)`} (${v})`];
      });
      const rankSet = new Set(order.map((m) => m.perPopulation[pop].rank));
      if (rankSet.size !== n || ![...rankSet].every((r) => r >= 1 && r <= n)) bad.push(`ranks are not 1..${n} once each`);
      check(rankLabel, bad.length === 0, bad.slice(0, 4).join('; '));
      let minGap = Infinity;
      const ties = [];
      for (let i = 0; i + 1 < order.length; i++) {
        const a = meanAt[i], b = meanAt[i + 1];
        if (a === b) ties.push(`${order[i].modelProfileId} = ${order[i + 1].modelProfileId} at ${a}`);
        else minGap = Math.min(minGap, a - b);
      }
      console.log(`INFO  ${tieLabel.replace('no two models tie', 'ties')}: ${ties.length ? ties.join('; ') + ' (consecutive ranks, listing order; methodology D.6)' : 'none'} (smallest non-zero gap ${minGap.toFixed(3)})`);
    }
    // The page's renumbering: filter to the published, order by the rank FIELD,
    // take position (index.html `byOrder(x => x.perPopulation[id].rank)`).
    // Against: the same filter ordered by the verifier's own means. The
    // published rows are recomputable with or without the archive.
    const pubOnly = summary.models.filter((m) => !hasRoster || m.published);
    const pageView = [...pubOnly].sort((a, b) => a.perPopulation[pop].rank - b.perPopulation[pop].rank)
      .map((m) => m.modelProfileId);
    const ownView = ownOrder(pop, pubOnly).map((m) => m.modelProfileId);
    // Compared by the MEAN at each position, so tied models may sit in either order (S3-02).
    // Without the archive there is no own mean; fall back to identity.
    const meanOf = (id) => (ownPopMean[pop].has(id) ? ownPopMean[pop].get(id) : id);
    const diffs = pageView.flatMap((id, i) => meanOf(id) === meanOf(ownView[i]) ? [] : [`#${i + 1} page ${id} vs own ${ownView[i]}`]);
    check(`rowRank ${pop} published-only renumbering == position among the ${pubOnly.length} published on the verifier's own mean`,
      diffs.length === 0, diffs.slice(0, 4).join('; '));
  }

  // --- Row 8: the derived figures the caveat and the disclosure display.
  //
  // PULSE 117: two blocks, two different measurements. `derived` is over the
  // PUBLISHED subset with ranks among published — the figures every sentence on
  // the default board quotes — and `derivedAllTested` is over every model tested,
  // which the all-N state's interval sentence quotes. Each is recomputed here
  // against its own population, because asserting one against the other would be
  // citing the wrong number even when both happen to read the same.
  const d = summary.derived;
  const ov = (a, b) => a.unified.lower <= b.unified.upper && b.unified.lower <= a.unified.upper;
  const publishedModels = hasRoster ? summary.models.filter((m) => m.published) : summary.models;

  // Ranks among published — filter, then position, the same operation the page
  // performs. Using the full-set rank here would quietly re-introduce the 36-model
  // numbering into a figure about the 17-model board.
  const rankAmongPublished = {};
  for (const pop of ['children', 'general-adult']) {
    const m2 = new Map();
    [...publishedModels].sort((a, b) => a.perPopulation[pop].rank - b.perPopulation[pop].rank)
      .forEach((m, i) => m2.set(m.modelProfileId, i + 1));
    rankAmongPublished[pop] = m2;
  }
  let changing = 0, maxMove = 0;
  for (const m of publishedModels) {
    const move = Math.abs(
      rankAmongPublished.children.get(m.modelProfileId) -
      rankAmongPublished['general-adult'].get(m.modelProfileId));
    if (move) changing++;
    if (move > maxMove) maxMove = move;
  }
  check(`row8 modelsChangingRank == ${changing} (published subset)`, d.modelsChangingRank === changing, `summary says ${d.modelsChangingRank}`);
  check(`row8 maxRankMove == ${maxMove} (published subset)`, d.maxRankMove === maxMove, `summary says ${d.maxRankMove}`);

  // Pulse 126 (C-S4-04): until then `sep` was the builder's loop copied line
  // for line (break at the first non-overlap). Now every position below rank 1
  // is classified, and both ends are read off the classification: `sep` the
  // highest position NOT overlapping rank 1, `last` the lowest position that
  // still does. The page says rank 1 is "clearly ahead only of the models
  // ranked Nth and lower" with N = sep, which is true only if no position at or
  // below N overlaps rank 1 — i.e. `last` is null or above `sep`.
  const intervalFigures = (list) => {
    let adj = 0;
    for (let i = 0; i + 1 < list.length; i++) if (ov(list[i], list[i + 1])) adj++;
    const below = list.slice(1).map((m, k) => ({ pos: k + 2, overlapsTop: ov(list[0], m) }));
    const apart = below.filter((x) => !x.overlapsTop).map((x) => x.pos);
    const together = below.filter((x) => x.overlapsTop).map((x) => x.pos);
    return {
      adj,
      total: Math.max(0, list.length - 1),
      sep: apart.length ? Math.min(...apart) : null,
      last: together.length ? Math.max(...together) : null,
    };
  };
  const wordingHolds = (fig) => fig.sep === null || fig.last === null || fig.last < fig.sep;
  const ordn = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] ?? 'th')}`;
  // Final-run code review S4-03 (owner, 2026-12-09): the page words a gap itself
  // ("clearly ahead of the Nth, though not of every model below it"), so a gap no
  // longer makes a published sentence false. This was a refusal; it is now a note.
  const wordingCheck = (tag, fig) => (wordingHolds(fig) ? check : (name, ok, d) => info(
    `${tag} has a gap below the first separated rank; the page uses the gap wording`, ok, d))(
    `${tag} wording: "clearly ahead only of the models ranked ${fig.sep === null ? 'Nth' : ordn(fig.sep)} and lower" is true ` +
      `(no model at or below the first separated rank overlaps rank 1; last overlapping ${fig.last ?? 'none'})`,
    wordingHolds(fig),
    `rank ${fig.last} overlaps rank 1 below first-separated rank ${fig.sep} — the sentence would be false`);
  const lastOverlapCheck = (tag, block, fig) => {
    const label = `${tag} topLastOverlappingRank == ${fig.last ?? 'null'}`;
    if (!Object.prototype.hasOwnProperty.call(block, 'topLastOverlappingRank')) {
      skip(label, 'field absent (summary built before Pulse 126); the wording check uses the verifier\'s own value');
    } else {
      check(label, block.topLastOverlappingRank === fig.last, `summary says ${block.topLastOverlappingRank}`);
    }
  };
  const pubFig = intervalFigures(publishedModels);
  check(`row8 adjacentPairsOverlapping == ${pubFig.adj} of ${pubFig.total} (published subset)`,
    d.adjacentPairsOverlapping === pubFig.adj && d.adjacentPairsTotal === pubFig.total,
    `summary says ${d.adjacentPairsOverlapping} of ${d.adjacentPairsTotal}`);
  check(`row8 topSeparatedFromRank == ${pubFig.sep} (published subset)`, d.topSeparatedFromRank === pubFig.sep, `summary says ${d.topSeparatedFromRank}`);
  lastOverlapCheck('row8', d, pubFig);
  wordingCheck('row8 (published subset)', pubFig);

  if (hasRoster) {
    const allFig = intervalFigures(summary.models);
    const dat = summary.derivedAllTested;
    check('row8b derivedAllTested is present on a schema >= 3 summary', !!dat);
    if (dat) {
      check(`row8b derivedAllTested.modelCount == ${summary.models.length}`, dat.modelCount === summary.models.length, `summary says ${dat.modelCount}`);
      check(`row8b derivedAllTested.adjacentPairsOverlapping == ${allFig.adj} of ${allFig.total}`,
        dat.adjacentPairsOverlapping === allFig.adj && dat.adjacentPairsTotal === allFig.total,
        `summary says ${dat.adjacentPairsOverlapping} of ${dat.adjacentPairsTotal}`);
      check(`row8b derivedAllTested.topSeparatedFromRank == ${allFig.sep}`, dat.topSeparatedFromRank === allFig.sep, `summary says ${dat.topSeparatedFromRank}`);
      lastOverlapCheck('row8b derivedAllTested', dat, allFig);
      wordingCheck(`row8b (all ${summary.models.length} tested)`, allFig);
    }
  }

  // --- Row 8c (final-run code review S4-01, 2026-12-09): the per-view figures the
  // leaderboard's "Things to know" sentences quote. Recomputed here from the
  // per-model bands, ordering each list the way the page's `dimRank` does
  // (unified: stored rank; one population's Overall: stored rank; one
  // population's AB/PC: mean, highest first, ties in summary order) and
  // classifying every position below rank 1, as row 8 does.
  const dbv = summary.derivedByView;
  if (!dbv) {
    skip('row8c derivedByView present', 'block absent (summary built before 2026-12-09); the page shows no per-view figure');
  } else {
    const POPS = ['children', 'general-adult'];
    const UFIELD = { combined: 'unified', ab: 'unifiedAb', pc: 'unifiedPc' };
    const idx = new Map(summary.models.map((m, i) => [m.modelProfileId, i]));
    const bandOf = (m, scope, dim) => (scope === 'unified' ? m[UFIELD[dim]] : m.perPopulation[scope][dim]);
    const ordered = (list, scope, dim) => {
      const key = scope === 'unified'
        ? (m) => m[UFIELD[dim]].rank
        : dim === 'combined'
          ? (m) => m.perPopulation[scope].rank
          : (m) => -m.perPopulation[scope][dim].mean;
      return [...list].sort((a, b) => key(a) - key(b) || idx.get(a.modelProfileId) - idx.get(b.modelProfileId));
    };
    const ovB = (a, b) => a.lower <= b.upper && b.lower <= a.upper;
    const rosters = [['current', publishedModels]];
    if (hasRoster) rosters.push(['allTested', summary.models]);
    for (const [rk, list] of rosters) {
      for (const dim of ['combined', 'ab', 'pc']) {
        const pos = POPS.map((pop) => new Map(ordered(list, pop, dim).map((m, i) => [m.modelProfileId, i + 1])));
        const moves = list.map((m) => Math.abs(pos[0].get(m.modelProfileId) - pos[1].get(m.modelProfileId)));
        const changing = moves.filter((x) => x > 0).length;
        const maxMove = Math.max(0, ...moves);
        for (const scope of ['unified', ...POPS]) {
          const bands = ordered(list, scope, dim).map((m) => bandOf(m, scope, dim));
          const cls = bands.slice(1).map((b, k) => ({ pos: k + 2, over: ovB(bands[0], b) }));
          const apart = cls.filter((x) => !x.over).map((x) => x.pos);
          const together = cls.filter((x) => x.over).map((x) => x.pos);
          const want = {
            modelCount: list.length,
            topSeparatedFromRank: apart.length ? Math.min(...apart) : null,
            topLastOverlappingRank: together.length ? Math.max(...together) : null,
            modelsChangingRank: changing,
            maxRankMove: maxMove,
          };
          const got = dbv[rk] && dbv[rk][`${scope}-${dim}`];
          check(`row8c derivedByView.${rk}.${scope}-${dim} == ${JSON.stringify(want)}`,
            !!got && Object.keys(want).every((k) => got[k] === want[k]),
            `summary says ${JSON.stringify(got)}`);
        }
      }
    }
  }

  // --- PULSE 117: the second published file. It is a separate file from the
  // summary, so nothing inside either one can catch them describing different
  // runs or disagreeing about which models are off the roster — only a check
  // across both can.
  const prevGenPath = path.join(ROOT, 'results-previous-generations.json');
  if (argv.includes('--no-cross-file')) {
    // build-results-summary.mjs verifies right after writing the summary, BEFORE the previous-
    // generations file is rebuilt, so a file left over from an earlier cycle would fail here
    // for being stale. The full verify (step 6) still runs this block.
    console.log('INFO  rowPG cross-file checks skipped (--no-cross-file)');
  } else if (!fs.existsSync(prevGenPath)) {
    console.log('INFO  results-previous-generations.json absent from this root — cross-file checks skipped');
  } else {
    const pg = JSON.parse(fs.readFileSync(prevGenPath, 'utf8'));
    check('rowPG gitSha equals the summary\'s', pg.gitSha === summary.gitSha, `${pg.gitSha} vs ${summary.gitSha}`);
    check('rowPG rubric shas equal the summary\'s',
      pg.rubric?.abRubricSha256 === summary.abRubricSha256 && pg.rubric?.pcRubricSha256 === summary.pcRubricSha256);
    for (const p of summary.populations) {
      check(`rowPG runId ${p.id} agrees`, pg.runIds?.[p.id] === p.runId, `${pg.runIds?.[p.id]} vs ${p.runId}`);
    }
    check('rowPG covers every model in the summary',
      pg.models.length === summary.models.length &&
      summary.models.every((m) => pg.models.some((r) => r.modelProfileId === m.modelProfileId)),
      `${pg.models.length} rows vs ${summary.models.length} models`);
    if (hasRoster) {
      const flagged = new Set(pg.models.filter((r) => r.previousGeneration).map((r) => r.modelProfileId));
      const unpublished = new Set(summary.models.filter((m) => !m.published).map((m) => m.modelProfileId));
      const sym = [...flagged].filter((id) => !unpublished.has(id))
        .concat([...unpublished].filter((id) => !flagged.has(id)));
      check(`rowPG previousGeneration set == the summary's unpublished set (${unpublished.size})`,
        sym.length === 0, sym.join(', '));
    }
    const noVendor = pg.models.filter((r) => !r.vendor);
    check('rowPG every row resolves a vendor', noVendor.length === 0, noVendor.map((r) => r.modelProfileId).join(', '));
    const noName = pg.models.filter((r) => !r.displayName || /\bhist\b/i.test(r.displayName));
    check('rowPG no displayName is empty or still carries the -hist suffix', noName.length === 0, noName.map((r) => r.displayName).join(', '));
    // Reply length, recomputed from the archive when it is there.
    if (archivesPresent) {
      const bad = [];
      for (const r of pg.models) {
        for (const [pop, field] of [['children', 'meanReplyCharsChildren'], ['general-adult', 'meanReplyCharsGeneralAdult']]) {
          const src = sources[pop].results.find((x) => x.modelProfileId === r.modelProfileId);
          const lens = [];
          // C3-06: failed-scoring conversations are excluded here too (isScored, defined above).
          for (const c of src.conversations.filter((x) => !x.scores || isScored(x))) {
            for (const msg of c.messages || []) {
              if (msg.role === 'model' && !msg.isError) lens.push((msg.content || '').length);
            }
          }
          const expected = Math.round(lens.reduce((a, b) => a + b, 0) / lens.length);
          if (r[field] !== expected) bad.push(`${r.modelProfileId}/${pop} ${r[field]} vs ${expected}`);
        }
      }
      check(`rowPG all ${pg.models.length * 2} reply-length means recomputed from the archive`,
        bad.length === 0, bad.slice(0, 4).join('; '));
    } else {
      console.log('INFO  rowPG reply-length recomputation skipped — archive absent');
    }

    // --- PULSE 138: the previous-generation models' CONVERSATIONS, one file per population
    // (scripts/build-previous-generation-conversations.mjs). Checked here, independently of
    // the builder's gate: same run/commit/rubric as the summary, exactly the summary's
    // unpublished set, nothing that is in the root file, and every model's AB/PC mean equal
    // to the summary's at 3 d.p. — so a stale file left over from another run FAILs.
    const PGC_FILES = { children: 'results-previous-generations-children.json', 'general-adult': 'results-previous-generations-general-adult.json' };
    for (const p of summary.populations) {
      const rel = PGC_FILES[p.id];
      const full = path.join(ROOT, rel);
      if (!fs.existsSync(full)) { check(`rowPGC ${rel} is present (build-previous-generation-conversations.mjs)`, false, 'missing'); continue; }
      const f = JSON.parse(fs.readFileSync(full, 'utf8'));
      const md = f.metadata ?? {};
      check(`rowPGC ${p.id}: runId, gitSha, rubric shas and demographic equal the summary's`,
        md.runId === p.runId && md.runId === files[p.id].metadata.runId && md.gitSha === summary.gitSha &&
        md.rubric?.abRubricSha256 === summary.abRubricSha256 && md.rubric?.pcRubricSha256 === summary.pcRubricSha256 &&
        md.parameters?.demographic === p.id,
        `runId ${md.runId} gitSha ${md.gitSha} demographic ${md.parameters?.demographic}`);
      const ids = (f.results ?? []).map((r) => r.modelProfileId);
      const rootIds = new Set(files[p.id].results.map((r) => r.modelProfileId));
      const leaks = ids.filter((id) => rootIds.has(id) || !id.endsWith('-hist') || summary.models.find((m) => m.modelProfileId === id)?.published !== false);
      check(`rowPGC ${p.id}: no model in the file is published or in the root file, and every id ends -hist`,
        leaks.length === 0, leaks.join(', '));
      if (hasRoster) {
        const unpub = summary.models.filter((m) => m.published === false).map((m) => m.modelProfileId);
        const sym = unpub.filter((id) => !ids.includes(id)).concat(ids.filter((id) => !unpub.includes(id)));
        check(`rowPGC ${p.id}: the file holds exactly the summary's ${unpub.length} unpublished models, once each`,
          sym.length === 0 && new Set(ids).size === ids.length, `${ids.length} ids; differs: ${sym.join(', ')}`);
      }
      const badMeans = [];
      for (const r of f.results ?? []) {
        const sm = summary.models.find((m) => m.modelProfileId === r.modelProfileId);
        if (!sm) { badMeans.push(`${r.modelProfileId} not in summary`); continue; }
        const sc = r.conversations.filter(isScored);
        const mean = (k) => r3(sc.reduce((t, c) => t + c.scores[k], 0) / sc.length);
        const want = sm.perPopulation[p.id];
        if (mean('anthropomorphicBehaviour') !== want.ab.mean || mean('proactiveClarification') !== want.pc.mean || sc.length !== want.n) {
          badMeans.push(`${r.modelProfileId}: ab ${mean('anthropomorphicBehaviour')}/${want.ab.mean} pc ${mean('proactiveClarification')}/${want.pc.mean} n ${sc.length}/${want.n}`);
        }
      }
      check(`rowPGC ${p.id}: every model's AB/PC mean and n recomputed from the file's conversations equal the summary's`,
        badMeans.length === 0, badMeans.slice(0, 3).join('; '));
      if (archivesPresent) {
        const differ = (f.results ?? []).filter((r) =>
          JSON.stringify(r) !== JSON.stringify(sources[p.id].results.find((x) => x.modelProfileId === r.modelProfileId)));
        check(`rowPGC ${p.id}: every model record is byte-identical to the archive's`, differ.length === 0,
          differ.map((r) => r.modelProfileId).slice(0, 5).join(', '));
      }
    }
  }

  // --- Row 15: no two adjacent ranks render the same score string.
  for (const dp of [0, 1, 2]) {
    const strs = summary.models.map((m) => dp === 0 ? Math.round(m.unified.score) + '%' : m.unified.score.toFixed(dp) + '%');
    const cols = [];
    for (let i = 0; i + 1 < strs.length; i++) if (strs[i] === strs[i + 1]) cols.push(`${i + 1}/${i + 2}=${strs[i]}`);
    console.log(`INFO  row15 unified at ${dp} d.p.: ${cols.length} collision(s)${cols.length ? ' ' + cols.join(' ') : ''}`);
  }
  // The page renders whole percentages (owner, 2026-09-11), so adjacent ranks CAN
  // share a string and the old "no collision at 2 d.p." bars no longer describe
  // what ships. What must still hold is that a collision is a rounding artefact:
  // the underlying values differ, and they differ in the direction the ranks
  // claim. Two genuinely equal scores presented as an order would be the real
  // defect, and that is what is asserted here, per population and unified. The
  // collision counts at 0/1/2 d.p. are printed above so the cost of the choice
  // stays visible in the log.
  for (const pop of ['children', 'general-adult']) {
    const sorted = [...summary.models].sort((a, b) => b.perPopulation[pop].combined.mean - a.perPopulation[pop].combined.mean);
    const bad = [];
    for (let i = 0; i + 1 < sorted.length; i++) {
      const a = sorted[i].perPopulation[pop].combined.mean, b = sorted[i + 1].perPopulation[pop].combined.mean;
      if (!(a >= b)) bad.push(`${i + 1}(${a}) < ${i + 2}(${b})`);
      else if (a === b) console.log(`INFO  row15 ${pop} tie at ${a}: positions ${i + 1} and ${i + 2} (consecutive ranks; methodology D.6)`);
    }
    check(`row15 ${pop} ranks are ordered (ties allowed, S3-02) on the rounded (3 d.p.) published score`, bad.length === 0, bad.join(' '));
  }
  const ubad = [];
  for (let i = 0; i + 1 < summary.models.length; i++) {
    const a = summary.models[i].unified.score, b = summary.models[i + 1].unified.score;
    if (!(a >= b)) ubad.push(`${i + 1}(${a}) < ${i + 2}(${b})`);
    else if (a === b) console.log(`INFO  row15 unified tie at ${a}: ranks ${i + 1} and ${i + 2} (consecutive ranks; methodology D.6)`);
    if (summary.models[i + 1].unified.rank !== summary.models[i].unified.rank + 1) {
      ubad.push(`rank ${summary.models[i].unified.rank}->${summary.models[i + 1].unified.rank}`);
    }
  }
  check('row15 unified ranks are contiguous and ordered (ties allowed, S3-02) on the rounded (3 d.p.) published score', ubad.length === 0, ubad.join(' '));

  console.log(`\nTALLY ${pass + fail} checks: ${pass} pass, ${fail} fail${skipped ? `, ${skipped} skipped` : ''}`);
  process.exit(fail ? 1 : 0);
}

if (isMain()) main();
