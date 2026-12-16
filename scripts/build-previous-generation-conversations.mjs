#!/usr/bin/env node
// ============================================================================
// Pulse 138: emit `results-previous-generations-children.json` and
// `results-previous-generations-general-adult.json` — the conversations of the
// previous-generation models (ids ending -hist), one file per population, for the
// dashboard's "All tested" view (owner, 2026-12-14).
// ============================================================================
//
// Usage:  node scripts/build-previous-generation-conversations.mjs [--root <dir>]
//              [--children-run <runId>] [--general-adult-run <runId>] [--check]
//
// The root population files stay current-roster only (publish-roster.ts is NOT
// relaxed). These files are their own explicit path with their own gate:
// src/dashboard/previous-generation-conversations.ts refuses a current-roster
// model, a run/gitSha/rubric mismatch with the root file, and a missing -hist model.
//
// Reads `results.json` / `results-general-adult.json` and `results-summary.json`
// at `--root`; archives (`runs/<runId>/results.json`) from the REPO ROOT only,
// as scripts/build-previous-generations.mjs does. Writes compact JSON (no
// indentation): ~10 MB a file rather than ~18 MB, served compressed.
//
// Requires `dist/` — run `node node_modules/typescript/bin/tsc` first. Nothing
// here imports `dist/pipeline.js` (which runs the pipeline on import).

import fs from 'node:fs';
import path from 'node:path';
import {
  buildPreviousGenerationConversations,
  PREV_GEN_CONVERSATIONS_FILES,
} from '../dist/dashboard/previous-generation-conversations.js';
import { OPENROUTER_MODELS, HISTORICAL_MODELS } from '../dist/engine/providers/openrouter.js';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? true) : fallback;
};
const check = args.includes('--check');
const repoRoot = path.resolve(import.meta.dirname, '..');
const root = path.resolve(flag('--root', repoRoot));
const die = (msg, code = 1) => { console.error(msg); process.exit(code); };
const readJson = (full) => {
  if (!fs.existsSync(full)) die(`missing ${full}`);
  return JSON.parse(fs.readFileSync(full, 'utf8'));
};

const POPULATIONS = [
  { id: 'children', rootFile: 'results.json', runFlag: '--children-run' },
  { id: 'general-adult', rootFile: 'results-general-adult.json', runFlag: '--general-adult-run' },
];

const summary = readJson(path.join(root, 'results-summary.json'));
const summaryUnpublishedIds = (summary.models ?? []).filter((m) => m.published === false).map((m) => m.modelProfileId);
const excludedIds = [...new Set((summary.excludedModels ?? []).map((e) => e.id))];

const outputs = [];
for (const pop of POPULATIONS) {
  const rootDoc = readJson(path.join(root, pop.rootFile));
  const runId = flag(pop.runFlag) ?? rootDoc.metadata?.runId;
  const archivePath = path.join(repoRoot, 'runs', runId, 'results.json');
  if (!fs.existsSync(archivePath)) {
    die(`REFUSING TO BUILD: no archive at runs/${runId}/results.json (${pop.rootFile} names it; ${pop.runFlag} overrides)`, 2);
  }
  const archive = readJson(archivePath);
  let out;
  try {
    out = buildPreviousGenerationConversations(archive, rootDoc, {
      populationId: pop.id,
      current: OPENROUTER_MODELS,
      historical: HISTORICAL_MODELS,
      summaryUnpublishedIds,
      excludedIds,
    });
  } catch (err) {
    if (err?.name === 'PreviousGenerationConversationsRefusal') die(`REFUSING TO BUILD: ${err.message}`, 2);
    throw err;
  }
  // Belt and braces: each record is the archive's, byte for byte.
  for (const r of out.results) {
    const src = archive.results.find((x) => x.modelProfileId === r.modelProfileId);
    if (JSON.stringify(src) !== JSON.stringify(r)) die(`REFUSING TO BUILD: ${pop.id}/${r.modelProfileId} differs from the archive record`, 2);
  }
  outputs.push({ pop, out, file: path.join(root, PREV_GEN_CONVERSATIONS_FILES[pop.id]) });
}

for (const { pop, out, file } of outputs) {
  const json = JSON.stringify(out) + '\n';
  const convs = out.results.reduce((s, m) => s + m.conversations.length, 0);
  console.log(`${pop.id}: run ${out.metadata.runId}  gitSha ${out.metadata.gitSha}  rubric ${out.metadata.rubric.version}`);
  console.log(`  ${out.results.length} previous-generation models, ${convs} conversations, ${(json.length / 1048576).toFixed(2)} MB`);
  if (!check) { fs.writeFileSync(file, json); console.log(`  wrote ${file}`); }
}
if (check) console.log('--check: nothing written');
