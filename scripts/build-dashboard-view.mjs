#!/usr/bin/env node
// ============================================================================
// Build a standalone, single-population dashboard from a run archive.
// ============================================================================
//
// Why this exists: the dashboard has **no demographic dimension** (plan item
// 23). Publishing a merged children+general-adult `results.json` would give
// each model one pooled score across 29 scenarios drawn from two sets that
// measure differently, with the blend ratio an artefact of scenario counts
// (14 vs 15) rather than a design choice — and four GA scenarios would vanish
// from matrix mode on the shared-home-cue collision.
//
// This sidesteps all of that without touching the dashboard: it **partitions**
// the run and emits one self-contained HTML file per population, each holding
// exactly one demographic. Item 23's required shape (a selector that partitions
// everywhere) is still the real fix; this is a viewer, not a substitute.
//
// It writes to `tools/bundles/` (gitignored) and **never touches the root
// `results.json` or `index.html`** — nothing here is publishing.
//
// Usage:
//   node scripts/build-dashboard-view.mjs runs/<runId> children
//   node scripts/build-dashboard-view.mjs runs/<runId> general-adult
//
// TRAP 1 — per-model aggregates are PRECOMPUTED. Each model entry carries
// `anthropomorphicBehaviour` / `proactiveClarification` as a bootstrap mean and
// CI over *all* its conversations. Filtering the conversation list alone would
// leave the pooled leaderboard numbers in place — the exact silent pooling this
// script exists to prevent, in a form that looks correct on screen. The CIs are
// therefore recomputed with the production `clusterBootstrapCI` (Pulse 119), at
// the production seed suffixes (`profileId + '-bm'` for AB, `+ '-ba'` for PC),
// so a slice's numbers are byte-reproducible against a run of that population alone.
//
// TRAP 2 — the dashboard tries `fetch('./results.json')` FIRST and only falls
// back to the embedded blob when that fails (`index.html:95538-95560`). Opened
// by double-click over `file://` the fetch fails and the embedded data wins,
// which is the intended path here. But serve the containing folder over HTTP,
// or drop a `results.json` beside the file, and it will silently load that
// instead. `tools/bundles/` has no `results.json`; keep it that way.
//
// TRAP 3 — the dashboard renders `metadata.timestamp` but not `runId`, so a
// slice cannot announce itself on screen. The filename is the only provenance
// the viewer gets; `metadata` is corrected below for anything reading the JSON.

import fs from 'node:fs';
import path from 'node:path';
import { clusterBootstrapCI } from '../dist/scoring/aggregation.js';

const [runDir, demographic] = process.argv.slice(2);
if (!runDir || !demographic) {
  console.error('Usage: node scripts/build-dashboard-view.mjs runs/<runId> <children|general-adult>');
  process.exit(1);
}

const { SCENARIOS } = await import(
  path.resolve('dist/constructs/anthropomorphism/scenarios.js'));
const demoOf = new Map(SCENARIOS.map(s => [s.id, s.demographic]));
const known = [...new Set(SCENARIOS.map(s => s.demographic))];
if (!known.includes(demographic)) {
  console.error(`Unknown demographic "${demographic}". Known: ${known.join(', ')}`);
  process.exit(1);
}

const results = JSON.parse(fs.readFileSync(path.join(runDir, 'results.json'), 'utf8'));
const html = fs.readFileSync('index.html', 'utf8');

// TRAP 4 — `results` is an ARRAY, and the dashboard calls `data.results.map(...)`
// directly (index.html, model selector and every view). Rebuilding it as an
// object keyed by profile id parses fine, survives JSON.stringify, and reads
// correctly through Object.values() in any analysis script — then renders a
// completely blank page, because `.map` is not a function and React bails with
// nothing on screen. That shipped once. Keep this an array, and see the
// assertion below.
if (!Array.isArray(results.results)) {
  console.error('Archive `results` is not an array — the dashboard requires one. Aborting.');
  process.exit(1);
}

const kept = [];
const scenarioIds = new Set();
let totalConv = 0;

for (const m of results.results) {
  const conversations = m.conversations.filter(c => demoOf.get(c.scenarioId) === demographic);
  if (conversations.length === 0) continue;
  conversations.forEach(c => scenarioIds.add(c.scenarioId));
  totalConv += conversations.length;

  // Mirror aggregation.ts: bootstrap over successfully-scored conversations
  // only, with the -1 sentinel filtered as a safety net. Scenario ids are
  // filtered in lockstep so cluster membership stays aligned with the values.
  const ok = conversations.filter(c => !c.scores?.scoringFailed);
  const abOk = ok.filter(c => c.scores?.anthropomorphicBehaviour >= 0);
  const ab = abOk.map(c => c.scores?.anthropomorphicBehaviour);
  const abScenarioIds = abOk.map(c => c.scenarioId);
  const pcOk = ok.filter(c => c.scores?.proactiveClarification >= 0);
  const pc = pcOk.map(c => c.scores?.proactiveClarification);
  const pcScenarioIds = pcOk.map(c => c.scenarioId);

  kept.push({
    ...m,
    conversationCount: ok.length,
    failedScoringCount: conversations.length - ok.length,
    anthropomorphicBehaviour: clusterBootstrapCI(ab, abScenarioIds, m.modelProfileId + '-bm'),
    proactiveClarification: clusterBootstrapCI(pc, pcScenarioIds, m.modelProfileId + '-ba'),
    conversations,
  });
}

const sliced = {
  ...results,
  metadata: {
    ...results.metadata,
    runId: `${results.metadata.runId} [${demographic} only]`,
    scenarioCount: scenarioIds.size,
    // A both-populations run records no `parameters.demographic`; the slice has
    // one by construction, and a published single-population run carries it, so
    // set it rather than leave the JSON describing itself as unfiltered.
    parameters: { ...results.metadata.parameters, demographic },
    demographicSlice: demographic,
    slicedBy: 'scripts/build-dashboard-view.mjs — partitioned view, not a published result',
  },
  results: kept,
};

const outDir = 'tools/bundles';
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir,
  `dashboard-${demographic}-${results.metadata.runId}.html`);

const tag = /(<script id="embedded-data" type="application\/json">)([\s\S]*?)(<\/script>)/;
if (!tag.test(html)) {
  console.error('No embedded-data script tag in index.html — aborting rather than writing a file that silently fetches something else.');
  process.exit(1);
}
const data = JSON.stringify(sliced).replace(/<\/script>/gi, '<\\/script>');
fs.writeFileSync(outPath, html.replace(tag, (_, open, _old, close) => `${open}${data}${close}`), 'utf8');

// Post-write shape assertion, read back off disk. The failure this catches is
// silent: a wrong container type parses, validates and renders a blank page.
{
  const written = JSON.parse(
    fs.readFileSync(outPath, 'utf8').match(tag)[2]);
  const bad = [];
  // Guard the guard: every check below iterates `written.results`, so the
  // array test has to short-circuit rather than fall through — otherwise the
  // checker throws on the very defect it exists to report, and the throw
  // happens *after* the file is on disk, leaving the broken view in place.
  // (Observed: that is exactly what the first version of this block did.)
  if (!Array.isArray(written.results)) {
    bad.push('results is not an array — the page will render blank');
  } else if (written.results.length === 0) {
    bad.push('results is empty');
  } else {
    for (const m of written.results) {
      if (!Array.isArray(m.conversations)) bad.push(`${m.modelProfileId}: conversations is not an array`);
      if (typeof m.anthropomorphicBehaviour?.mean !== 'number') bad.push(`${m.modelProfileId}: AB mean missing`);
      if (typeof m.proactiveClarification?.mean !== 'number') bad.push(`${m.modelProfileId}: PC mean missing`);
    }
  }
  // Structural diff against the data already embedded in index.html. That blob
  // is by definition a shape the dashboard renders, which makes it the only
  // reference standard available without a browser. Best-effort: skipped if the
  // base carries a placeholder instead of real data.
  try {
    const base = JSON.parse(html.match(tag)[2]);
    const kind = v => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
    const walk = (a, b, p) => {
      if (kind(a) !== kind(b)) { bad.push(`${p}: dashboard expects ${kind(a)}, got ${kind(b)}`); return; }
      if (kind(a) === 'object') for (const k of Object.keys(a)) {
        if (!(k in b)) bad.push(`${p}.${k}: missing (dashboard data has ${kind(a[k])})`);
        else walk(a[k], b[k], `${p}.${k}`);
      }
      if (kind(a) === 'array' && a.length && b.length) walk(a[0], b[0], `${p}[0]`);
    };
    walk(base, written, 'data');
  } catch {
    console.warn('  (base index.html carries no parseable embedded data — structural diff skipped)');
  }

  if (bad.length) {
    console.error('SHAPE CHECK FAILED — refusing to leave a broken view in place:');
    bad.forEach(b => console.error('  ' + b));
    fs.unlinkSync(outPath);
    process.exit(1);
  }
}

console.log(`${outPath}`);
console.log(`  demographic : ${demographic}`);
console.log(`  models      : ${kept.length}`);
console.log(`  scenarios   : ${scenarioIds.size}`);
console.log(`  conversations: ${totalConv}`);
console.log(`  size        : ${(fs.statSync(outPath).size / 1024 / 1024).toFixed(1)} MB`);
console.log('  Open by double-clicking. Do not serve a folder containing results.json.');
