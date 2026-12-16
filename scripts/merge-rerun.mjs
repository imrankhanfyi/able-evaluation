#!/usr/bin/env node
// ============================================================================
// Merge a `--models` re-run of a zero-scored or one-scenario model into its main run (prereg §11,
// "merged by a documented step"; final-run code review S3-06, 2026-12-09).
// ============================================================================
//
// Usage:  node scripts/merge-rerun.mjs <mainRunId> <rerunRunId> [--out <newRunId>]
//
// Reads runs/<mainRunId>/ and runs/<rerunRunId>/ (results.json + meta.json) and writes
// runs/<newRunId>/ (default `<mainRunId>-merged`) with the main run's results, the
// re-run's entries in place of the named models, and a `mergedRerun` record. The two
// source archives are never edited. Every refusal is in src/shared/merge-rerun.ts.
//
// Then publish the MERGED run id exactly as a normal run: promote it, build the
// summary, and so on (docs/claude/commands.md). If a model is still zero-scored after
// the merge, the prereg's next step is `--exclude` on those publish steps.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const positional = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--out');
const die = (msg, code = 2) => {
  console.error(msg);
  process.exit(code);
};

const [mainRunId, rerunRunId] = positional;
if (!mainRunId || !rerunRunId) die('Usage: node scripts/merge-rerun.mjs <mainRunId> <rerunRunId> [--out <newRunId>]', 1);
const outRunId = flag('--out') ?? `${mainRunId}-merged`;
const runsDir = path.join(REPO_ROOT, 'runs');
const outDir = path.join(runsDir, outRunId);
if (fs.existsSync(outDir)) die(`REFUSING TO MERGE: runs/${outRunId} already exists.`);

const load = (runId) => {
  const dir = path.join(runsDir, runId);
  const read = (f) => {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) die(`REFUSING TO MERGE: runs/${runId}/${f} not found.`);
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  };
  return { results: read('results.json'), meta: read('meta.json') };
};

let mergeRerun, MergeRefusal;
try {
  ({ mergeRerun, MergeRefusal } = await import('../dist/shared/merge-rerun.js'));
} catch (err) {
  die(`could not load dist/shared/merge-rerun.js (${err.message}). Run the build first: node node_modules/typescript/bin/tsc`);
}

let out;
try {
  out = mergeRerun(load(mainRunId), load(rerunRunId), outRunId);
} catch (err) {
  if (err instanceof MergeRefusal) die(`REFUSING TO MERGE: ${err.message}`);
  throw err;
}

fs.mkdirSync(outDir);
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(out.results, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(out.meta, null, 2) + '\n');
console.log(`Merged re-run ${rerunRunId} into ${mainRunId} -> runs/${outRunId}`);
for (const [id, c] of Object.entries(out.record.scoredAfterMerge)) {
  console.log(`  ${id}: ${c.scored} of ${c.attempted} scored after the merge${c.scored === 0 ? ' — STILL ZERO: publish with --exclude ' + id : ''}`);
}
console.log(`Next: publish runs/${outRunId} as the run for this population (promote, then build the summary).`);
