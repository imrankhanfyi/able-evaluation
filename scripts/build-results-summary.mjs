#!/usr/bin/env node
// ============================================================================
// Emit `results-summary.json` — the small file the unified leaderboard reads.
// ============================================================================
//
// Usage:  node scripts/build-results-summary.mjs [--root <dir>] [--out <path>]
//                [--children-run <runId>] [--general-adult-run <runId>] [--check]
//                [--exclude <modelId>[,<modelId>…]] [--exclude-reason "<text>"]
//                [--allow-served-name-change <modelId>[,…]]   (re-run models only; disclosed)
//
// Since Pulse 117 the summary is built over EVERY MODEL TESTED, not only the
// published roster — the leaderboard opens on the roster and renumbers, and
// ranks must come from one place whichever state it is in. The two published
// population files at the root carry the roster subset only, so they cannot be
// the source: this script reads them for their `runId` and `gitSha`, then loads
// `runs/<runId>/results.json` for the full set.
//
// It refuses if a root file's model-id set is not exactly the roster subset of
// its archive — which makes "the summary was built over the same runs as the
// leaderboard files" a checked fact rather than a convention, and is why the
// promote must run before this script.
//
// Requires `dist/` — run `node node_modules/typescript/bin/tsc` first, NOT
// `npx tsc` (broken on this checkout's Google Drive symlinks). Nothing here
// imports `dist/pipeline.js`, which would run the pipeline as an import side
// effect and spend money.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildResultsSummary } from '../dist/dashboard/results-summary.js';
import { OPENROUTER_MODELS } from '../dist/engine/providers/openrouter.js';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? true) : fallback;
};
const check = args.includes('--check');
const repoRoot = path.resolve(import.meta.dirname, '..');
const root = path.resolve(flag('--root', repoRoot));
const outPath = flag('--out') ? path.resolve(flag('--out')) : path.join(root, 'results-summary.json');

// Pulse 127 B3b: `--exclude id[,id…]` leaves models out of EVERY population and records them in
// `summary.excludedModels`; the owner's rule is "re-run once; if still zero-scored, publish
// without it and disclose". Excluding a model that HAS scored conversations needs --exclude-reason.
const excludeModels = (flag('--exclude', '') || '').split(',').map((x) => x.trim()).filter(Boolean);
const excludeReason = flag('--exclude-reason') || undefined;
// Owner 2026-12-09: a model merged from a re-run may be served under a newer dated name in one
// population; this lets that through, disclosed as `servedModelNameChanges` in the summary.
const allowServedNameChange = (flag('--allow-served-name-change', '') || '').split(',').map((x) => x.trim()).filter(Boolean);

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

const rosterIds = new Set(OPENROUTER_MODELS.map((m) => m.profileId));
const archives = {};

for (const pop of POPULATIONS) {
  const published = read(pop.rootFile);
  const runId = flag(pop.runFlag) ?? published.metadata?.runId;
  if (!runId) die(`${pop.rootFile} has no metadata.runId and no ${pop.runFlag} was given`);

  // Archives live under the REPO root: a staging directory holds published
  // files only, never the 17MB run artefacts.
  const archivePath = path.join(repoRoot, 'runs', runId, 'results.json');
  if (!fs.existsSync(archivePath)) {
    die(
      `REFUSING TO BUILD SUMMARY: no archive at runs/${runId}/results.json.\n` +
      `  The summary is built over every model tested, which only the archive carries.\n` +
      `  ${pop.rootFile} names run ${runId}; pass ${pop.runFlag} <runId> to override.`,
      2,
    );
  }
  const archive = JSON.parse(fs.readFileSync(archivePath, 'utf8'));

  const publishedIds = new Set(published.results.map((m) => m.modelProfileId));
  const archiveIds = archive.results.map((m) => m.modelProfileId);
  const expected = new Set(archiveIds.filter((id) => rosterIds.has(id) && !excludeModels.includes(id)));
  const missing = [...expected].filter((id) => !publishedIds.has(id));
  const extra = [...publishedIds].filter((id) => !expected.has(id));
  if (missing.length || extra.length) {
    die(
      `REFUSING TO BUILD SUMMARY: ${pop.rootFile} is not the roster subset of runs/${runId}.\n` +
      (missing.length ? `  on the roster and in the archive but NOT published: ${missing.join(', ')}\n` : '') +
      (extra.length ? `  published but not a roster model of that archive: ${extra.join(', ')}\n` : '') +
      '  The leaderboard files and the summary would describe different runs.',
      2,
    );
  }

  archives[pop.id] = { archive, runId, count: archiveIds.length, publishedCount: publishedIds.size };
}

let summary;
try {
  summary = buildResultsSummary(archives.children.archive, archives['general-adult'].archive, {
    publishedRoster: OPENROUTER_MODELS,
    excludeModels,
    excludeReason,
    allowServedNameChange,
  });
} catch (err) {
  if (err?.name === 'SummaryRefusal') die(`REFUSING TO BUILD SUMMARY: ${err.message}`, 2);
  throw err;
}

const json = JSON.stringify(summary, null, 2) + '\n';
const publishedModels = summary.models.filter((m) => m.published);

console.log(`rubric ${summary.rubricVersion}  scale ${summary.scoreScale}  resamples ${summary.bootstrapResamples}  schema ${summary.schemaVersion}`);
for (const p of summary.populations) {
  const a = archives[p.id];
  console.log(`  ${p.id.padEnd(14)} run ${p.runId}  ${p.scenarioCount} scenarios  ${p.conversationCount} conversations  weight ${p.weight}  (archive ${a.count} models, ${a.publishedCount} published)`);
}
// Pulse 127 B3 (C-S3-02): conversations that failed scoring are EXCLUDED from every mean and `n`;
// say so per model per population, so the exclusion is never silent.
{
  const lines = [];
  for (const pop of POPULATIONS) {
    for (const m of archives[pop.id].archive.results) {
      const failed = m.conversations.filter((c) => c.scores.scoringFailed || c.scores.anthropomorphicBehaviour < 0 || c.scores.proactiveClarification < 0).length;
      if (failed > 0) lines.push(`    ${pop.id} ${m.modelProfileId}: ${failed} of ${m.conversations.length} failed scoring (excluded; n = ${m.conversations.length - failed})`);
    }
  }
  console.log(lines.length ? `  failed conversations excluded:\n${lines.join('\n')}` : '  failed conversations excluded: none');
}
if (summary.excludedModels) {
  for (const e of summary.excludedModels) {
    console.log(`  EXCLUDED ${e.id} (${e.population}): ${e.reason} — ${e.scoredConversations} of ${e.attemptedConversations} scored`);
  }
}
console.log(`  ${summary.models.length} models tested, ${publishedModels.length} published, ${summary.models.length - publishedModels.length} previous-generation`);
console.log('  derived (published subset):', JSON.stringify(summary.derived));
console.log('  derivedAllTested:          ', JSON.stringify(summary.derivedAllTested));
console.log('  rank  model                        pub  overall  [lo, hi]           children  general-adult');
for (const m of summary.models) {
  const c = m.perPopulation.children, g = m.perPopulation['general-adult'];
  console.log(
    `  ${String(m.unified.rank).padStart(4)}  ${m.modelName.padEnd(26)} ${m.published ? ' * ' : '   '}` +
    `${m.unified.score.toFixed(3).padStart(7)}  [${m.unified.lower.toFixed(3)}, ${m.unified.upper.toFixed(3)}]  ` +
    `${c.combined.mean.toFixed(3)} (#${c.rank})  ${g.combined.mean.toFixed(3)} (#${g.rank})`
  );
}
console.log(`  ${(json.length / 1024).toFixed(1)} KB`);

if (check) {
  console.log('--check: nothing written');
} else {
  // Code review S3-04 (owner, 2026-12-09): write to a temporary file BESIDE the published path,
  // verify that, and only then move it into place. The summary used to be written to the
  // published path first, so a failed verify left an unverified file where a commit would pick
  // it up. Same directory, so the final rename is atomic and never crosses a filesystem.
  const tmpPath = path.join(path.dirname(outPath), `.${path.basename(outPath)}.unverified-${process.pid}`);
  fs.writeFileSync(tmpPath, json);

  // Pulse 127 B3: verify ONCE, after the last writer of the two population files and the summary,
  // against the same --root and the summary just written. The promotes do not verify: a children
  // promote would be checked against the previous cycle's summary and fail.
  console.log('\nverifying (scripts/dashboard/verify-summary.mjs --require-archives --no-cross-file) ...');
  const v = spawnSync(process.execPath, [
    path.join(import.meta.dirname, 'dashboard', 'verify-summary.mjs'),
    '--root', root, '--summary', tmpPath, '--require-archives', '--no-cross-file',
  ], { stdio: 'inherit' });
  if (v.status !== 0) {
    fs.rmSync(tmpPath, { force: true });
    die(`VERIFY FAILED (exit ${v.status}) — nothing written; ${outPath} is unchanged. This summary must not be published.`, v.status ?? 1);
  }
  fs.renameSync(tmpPath, outPath);
  console.log(`wrote ${outPath} (verified)`);
}
