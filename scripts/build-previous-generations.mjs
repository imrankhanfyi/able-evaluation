#!/usr/bin/env node
// ============================================================================
// Emit `results-previous-generations.json` — reply length and vendor metadata
// for every model tested (current roster and previous-generation/historical),
// across both population archives.
// ============================================================================
//
// Usage:  node scripts/build-previous-generations.mjs [--root <dir>] [--out <path>]
//                [--children-run <runId>] [--general-adult-run <runId>] [--check]
//
// Reads `results.json` and `results-general-adult.json` at `--root` for their
// `metadata.runId` (which archive to load) and, from the children file, their
// `metadata.gitSha` as the published gitSha every archive must match. Reads
// `results-summary.json` at `--root` for which model ids are NOT published
// (`published === false`) — the cross-check that the previous-generation set
// this script derives from the roster agrees with the summary's.
//
// Archives live under the REPO ROOT, never the staging root: `--root` may be a
// staging directory holding only the published files, but `runs/<runId>/results.json`
// is only ever read from the repository checkout itself. Same convention as
// scripts/build-results-summary.mjs.
//
// Requires `dist/` — run `node node_modules/typescript/bin/tsc` first, NOT
// `npx tsc` (broken on this checkout's Google Drive symlinks). Nothing here
// imports `dist/pipeline.js`, which would run the pipeline as an import side
// effect and spend money.

import fs from 'node:fs';
import path from 'node:path';
import { buildPreviousGenerations, PreviousGenerationsRefusal } from '../dist/dashboard/previous-generations.js';
import { OPENROUTER_MODELS, HISTORICAL_MODELS } from '../dist/engine/providers/openrouter.js';
import { vendorForModelId, VendorRefusal } from '../dist/shared/vendor-map.js';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? true) : fallback;
};
const check = args.includes('--check');
const repoRoot = path.resolve(import.meta.dirname, '..');
const root = path.resolve(flag('--root', repoRoot));
const outPath = flag('--out')
  ? path.resolve(flag('--out'))
  : path.join(root, 'results-previous-generations.json');

const die = (msg, code = 1) => { console.error(msg); process.exit(code); };

const read = (p, from = root) => {
  const full = path.join(from, p);
  if (!fs.existsSync(full)) die(`missing ${full} — run this from a checkout that has both population files`);
  return JSON.parse(fs.readFileSync(full, 'utf8'));
};

const POPULATIONS = [
  { id: 'children', rootFile: 'results.json', runFlag: '--children-run' },
  { id: 'general-adult', rootFile: 'results-general-adult.json', runFlag: '--general-adult-run' },
];

const published = {};
for (const pop of POPULATIONS) {
  const doc = read(pop.rootFile);
  const runId = flag(pop.runFlag) ?? doc.metadata?.runId;
  if (!runId) die(`${pop.rootFile} has no metadata.runId and no ${pop.runFlag} was given`);
  published[pop.id] = { doc, runId };
}

const publishedGitSha = published.children.doc.metadata?.gitSha;
if (!publishedGitSha) die(`results.json has no metadata.gitSha — cannot establish the published gitSha`);

const summary = read('results-summary.json');
const summaryUnpublishedIds = (summary.models ?? [])
  .filter((m) => m.published === false)
  .map((m) => m.modelProfileId);

const archives = {};
for (const pop of POPULATIONS) {
  const { runId } = published[pop.id];
  const archivePath = path.join(repoRoot, 'runs', runId, 'results.json');
  if (!fs.existsSync(archivePath)) {
    die(
      `REFUSING TO BUILD: no archive at runs/${runId}/results.json.\n` +
      `  ${pop.rootFile} names run ${runId}; pass ${pop.runFlag} <runId> to override.`,
      2,
    );
  }
  archives[pop.id] = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
}
// Pulse 127 B3b: models the summary excluded (--exclude) are not published here either. The
// builder drops them from the archives AND the rosters (final-run code review S3-01: dropping
// them from the archives alone made Refusal 4 fire on every exclusion).
const excludedIds = [...new Set((summary.excludedModels ?? []).map((e) => e.id))];

let result;
try {
  result = buildPreviousGenerations(archives.children, archives['general-adult'], {
    current: OPENROUTER_MODELS,
    historical: HISTORICAL_MODELS,
    vendorFor: vendorForModelId,
    publishedGitSha,
    summaryUnpublishedIds,
    excludedIds,
  });
} catch (err) {
  if (err?.name === 'PreviousGenerationsRefusal' || err?.name === 'VendorRefusal') {
    die(`REFUSING TO BUILD: ${err.message}`, 2);
  }
  throw err;
}

const json = JSON.stringify(result, null, 2) + '\n';
const prevGen = result.models.filter((m) => m.previousGeneration);
const vendors = new Set(result.models.map((m) => m.vendor));

console.log(`schema ${result.schemaVersion}  gitSha ${result.gitSha}  rubric ${result.rubric.version}`);
console.log(`  children run ${result.runIds.children}  general-adult run ${result.runIds['general-adult']}`);
console.log(`  ${result.models.length} models, ${prevGen.length} previous-generation, ${vendors.size} distinct vendors`);
console.log('  profileId                     displayName                  vendor         children  general-adult');
for (const m of prevGen) {
  console.log(
    `  ${m.modelProfileId.padEnd(30)} ${m.displayName.padEnd(29)} ${m.vendor.padEnd(14)} ` +
    `${String(m.meanReplyCharsChildren).padStart(8)}  ${String(m.meanReplyCharsGeneralAdult).padStart(13)}`,
  );
}
console.log(`  ${(json.length / 1024).toFixed(1)} KB`);

if (check) {
  console.log('--check: nothing written');
} else {
  fs.writeFileSync(outPath, json);
  console.log(`wrote ${outPath}`);
}
