#!/usr/bin/env node
/**
 * promote-from-archive.mjs
 *
 * Publishing to the dashboard is opt-in (Pulse 86): a pipeline run writes only
 * its archive under runs/<runId>/ unless invoked with --publish. This script
 * is the post-hoc publish path — it promotes an already-scored, already-verified
 * archive onto the dashboard (results.json + index.html) WITHOUT re-running the
 * pipeline. The run is never re-executed just to get it published.
 *
 * It never touches git — no add, no commit, no push. It only reads the archive
 * under the real repo's runs/ directory and writes results.json / index.html
 * under --root (which defaults to the repo root, but can point at a scratch
 * copy for testing).
 *
 * TWO PULSE 116 FIXES, both of which were live bugs rather than new features:
 *
 *  1. IT WROTE `results.json` UNCONDITIONALLY. The demographic was printed and never
 *     branched on, so promoting a general-adult archive silently overwrote the CHILDREN
 *     file with adult data — and the dashboard would have shown it under the children
 *     view. Now the destination is chosen by `meta.demographic`, and an unrecognised
 *     value refuses rather than defaulting.
 *  2. IT COPIED `results.json` BYTE-IDENTICAL, bypassing `partitionForPublication`.
 *     Since Pulse 116 an archive holds both arms — 17 published models and 19
 *     previous-generation ones — so a byte copy publishes the historical arm onto the
 *     leaderboard, which is exactly what the guard in src/pipeline.ts exists to stop.
 *     The same guard now runs here, on the same roster constant, with the same
 *     post-filter assertion.
 *
 * Only the leaderboard files are written. The previous-generation models are published
 * separately and unranked (prereg Amendment 4); this script never writes that file.
 *
 * Usage: node scripts/promote-from-archive.mjs <runId> [--root <dir>] [--embed]
 *          [--exclude <modelId>[,…]] [--exclude-reason "<text>"]
 *
 * --exclude (Pulse 127 B3b): publish without the listed models and record them in
 * metadata.excludedModels. A zero-scored model needs no reason; excluding a model that has
 * scored conversations needs --exclude-reason. An id not in the archive is refused.
 *
 * --embed (Pulse 119): write the children data into index.html's #embedded-data
 * block. Without it the block is set to the placeholder — the SERVED build carries
 * no blob and fetches; the double-click copy is scripts/build-offline-dashboard.mjs.
 * Either way a missing tag is a hard failure.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const { setEmbeddedData, EmbedTagMissingError } = createRequire(import.meta.url)(path.join(REPO_ROOT, 'dist/shared/dashboard-embed.js'));

function parseArgs(argv) {
  const args = argv.slice(2);
  const positional = [];
  let root = REPO_ROOT;
  let embed = false;
  let exclude = [];
  let excludeReason;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--embed') {
      embed = true;
    } else if (args[i] === '--exclude') {
      exclude = (args[i + 1] || '').split(',').map((x) => x.trim()).filter(Boolean);
      i++;
    } else if (args[i] === '--exclude-reason') {
      excludeReason = args[i + 1];
      i++;
    } else if (args[i] === '--root') {
      root = args[i + 1];
      i++;
    } else {
      positional.push(args[i]);
    }
  }
  return { runId: positional[0], root, embed, exclude, excludeReason };
}

function fail(message) {
  console.error(`REFUSING TO PROMOTE: ${message}`);
  process.exit(1);
}

async function main() {
  const { runId, root, embed, exclude, excludeReason } = parseArgs(process.argv);

  if (!runId) {
    fail('no runId given. Usage: node scripts/promote-from-archive.mjs <runId> [--root <dir>]');
  }
  if (!root) {
    fail('--root given with no value.');
  }

  // Always read the archive from the REAL repo's runs/ dir, independent of --root.
  const archiveDir = path.join(REPO_ROOT, 'runs', runId);
  const metaPath = path.join(archiveDir, 'meta.json');
  const resultsPath = path.join(archiveDir, 'results.json');

  if (!fs.existsSync(metaPath)) {
    fail(`meta.json not found at ${metaPath}`);
  }

  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
  } catch (err) {
    fail(`meta.json at ${metaPath} could not be parsed: ${err.message}`);
  }

  // Pulses 122 + 127 B3 (C-S1-07): archives from non-standard or subset runs are experiments,
  // never publishable. The same rule the pipeline parser applies to --publish, read from the
  // archive's recorded flags.
  let nonPublishableFlags, DEFAULT_RUNS_PER_SCENARIO_MODEL;
  try {
    ({ nonPublishableFlags, DEFAULT_RUNS_PER_SCENARIO_MODEL } = await import('../dist/shared/pipeline-args.js'));
  } catch (err) {
    fail(`could not load dist/shared/pipeline-args.js (${err.message}). Run the build first: node node_modules/typescript/bin/tsc`);
  }
  const bannedFlags = nonPublishableFlags(Array.isArray(meta.flags) ? meta.flags : []);
  if (bannedFlags.length > 0) {
    fail(`runs/${runId}/meta.json flags include ${bannedFlags.join(', ')} — such archives are not publishable.`);
  }

  // Pulse 127 B3 (C-S1-04): a run stopped by SIGINT holds a partial set. (Archives from before
  // this field are not flagged here; the structural check below still catches a short run.)
  if (meta.interrupted === true) {
    fail(`runs/${runId}/meta.json says interrupted: true — a partial run must not be promoted.`);
  }

  if (!meta.rubric) {
    fail(`runs/${runId}/meta.json has no "rubric" field — cannot confirm what this run was scored against.`);
  }

  if (!fs.existsSync(resultsPath)) {
    fail(`results.json not found at ${resultsPath}`);
  }

  console.log('Promoting archived run:');
  console.log(`  runId:              ${runId}`);
  console.log(`  gitSha:             ${meta.gitSha}`);
  console.log(`  demographic:        ${meta.demographic}`);
  console.log(`  totalConversations: ${meta.totalConversations}`);
  console.log(`  rubric.version:     ${meta.rubric.version}`);
  console.log(`  abRubricSha256:     ${meta.rubric.abRubricSha256}`);

  // Step 0: the destination is decided by the demographic, never defaulted.
  // Mirrors src/pipeline.ts: children -> results.json (also the file:// embed
  // fallback), general-adult -> results-general-adult.json, embed untouched.
  const DEST_BY_DEMOGRAPHIC = {
    children: { file: 'results.json', embed: true },
    'general-adult': { file: 'results-general-adult.json', embed: false },
  };
  const dest = DEST_BY_DEMOGRAPHIC[meta.demographic];
  if (!dest) {
    fail(
      `runs/${runId}/meta.json declares demographic "${meta.demographic}", which has no published ` +
        `destination. Expected one of: ${Object.keys(DEST_BY_DEMOGRAPHIC).join(', ')}. ` +
        'Refusing rather than defaulting to results.json, which would file adult data under children.',
    );
  }

  const rootDir = path.resolve(root);
  const destResultsPath = path.join(rootDir, dest.file);
  const destDashPath = path.join(rootDir, 'index.html');

  if (dest.embed && !fs.existsSync(destDashPath)) {
    fail(`index.html not found at ${destDashPath}`);
  }

  // Step 1: apply the publication roster guard, then write.
  //
  // NOT a byte copy any more. Since Pulse 116 an archive carries both arms, and the
  // leaderboard publishes only models in OPENROUTER_MODELS — the same test src/pipeline.ts
  // applies, using the same constant, so the two paths cannot drift apart.
  let partitionForPublication, assertNoHistoricalLeak, OPENROUTER_MODELS;
  let checkPublishedModels, checkArchiveStructure, countPublished, metadataForPublished, planExclusions, checkZeroScored;
  try {
    ({ partitionForPublication, assertNoHistoricalLeak } =
      await import('../dist/shared/publish-roster.js'));
    ({ checkPublishedModels, checkArchiveStructure, countPublished, planExclusions, checkZeroScored } =
      await import('../dist/shared/publish-gate.js'));
    ({ metadataForPublished } = await import('../dist/shared/published-metadata.js'));
    ({ OPENROUTER_MODELS } = await import('../dist/engine/providers/openrouter.js'));
  } catch (err) {
    fail(`could not load the published roster from dist/ (${err.message}). Run the build first: ` +
      'node node_modules/typescript/bin/tsc');
  }

  const archivedFull = JSON.parse(fs.readFileSync(resultsPath, 'utf-8'));
  // Pulse 127 B3b: `--exclude` drops listed models from the published set and records them in
  // metadata.excludedModels. Refuses an id not in the archive, and a SCORED model without a reason.
  const plan = planExclusions(archivedFull.results, exclude, meta.demographic, excludeReason);
  if (plan.refusals.length > 0) fail(`runs/${runId}: ${plan.refusals.join(' ')}`);
  for (const e of plan.excluded) {
    console.log(`  EXCLUDED ${e.id}: ${e.reason} (${e.scoredConversations} of ${e.attemptedConversations} scored)`);
  }
  const archived = {
    ...archivedFull,
    results: plan.kept,
    metadata: {
      ...archivedFull.metadata,
      parameters: {
        ...archivedFull.metadata?.parameters,
        ...(archivedFull.metadata?.parameters?.modelCount !== undefined
          ? { modelCount: archivedFull.metadata.parameters.modelCount - plan.excluded.length } : {}),
      },
    },
  };
  const { published, dropped } = partitionForPublication(archived.results, OPENROUTER_MODELS);
  if (published.length === 0) {
    fail(`no model in runs/${runId} is on the published roster — refusing to publish an empty board.`);
  }

  // Pulse 127 B3: gate on the PUBLISHED results themselves. Failed conversations no longer block
  // a promote (they are excluded from the means and disclosed below); a model with ZERO scored
  // conversations, a stored off-pin reply, or an incomplete archive does.
  const refusals = [
    ...checkPublishedModels(published),
    // The summary builder checks EVERY model it publishes, previous-generation ones too; so does the promote.
    ...checkZeroScored(dropped),
    ...checkArchiveStructure(archived.results, published, {
      scenarioCount: archived.metadata?.parameters?.scenarioCount,
      runsPerScenarioModel: archived.metadata?.parameters?.runsPerScenarioModel,
      modelCount: archived.metadata?.parameters?.modelCount,
    }, DEFAULT_RUNS_PER_SCENARIO_MODEL),
  ];
  if (refusals.length > 0) {
    fail(`runs/${runId} fails the publication checks:\n${refusals.map(r => `  - ${r}`).join('\n')}`);
  }
  for (const c of countPublished(published).filter(x => x.failed > 0)) {
    console.log(`  ${c.modelProfileId}: ${c.failed} of ${c.attempted} conversation(s) failed scoring — excluded from the means.`);
  }

  // The file's metadata describes only the models it holds (C-S3-01), through the function the
  // pipeline's own publish path uses.
  // A leaderboard file never names a -hist id (assertNoHistoricalLeak), so an excluded previous-generation
  // model is recorded in results-summary.json only; roster exclusions are recorded here too.
  const fileExcluded = plan.excluded.filter((e) => !e.id.endsWith('-hist'));
  const publishedFile = { ...archived, metadata: { ...metadataForPublished(archived.metadata, published), ...(fileExcluded.length > 0 ? { excludedModels: fileExcluded } : {}) }, results: published };
  try {
    assertNoHistoricalLeak(published, publishedFile.metadata, dropped.map(m => m.modelProfileId));
  } catch (err) {
    fail(err.message);
  }
  console.log(`  published roster:   ${published.length} model(s)` +
    (dropped.length ? `, ${dropped.length} previous-generation model(s) withheld` : ''));
  console.log(`  published metadata: modelCount ${publishedFile.metadata.parameters.modelCount}, ` +
    `totalConversations ${publishedFile.metadata.parameters.totalConversations}, ` +
    `failedScoringCount ${publishedFile.metadata.parameters.failedScoringCount}`);
  fs.writeFileSync(destResultsPath, JSON.stringify(publishedFile, null, 2));

  if (!dest.embed) {
    console.log(
      `Promoted runs/${runId} to ${destResultsPath} (roster-filtered; index.html embed untouched, ` +
      'which is correct for a general-adult run; no git operation performed).');
    return;
  }

  // Step 2: the #embedded-data block, through the same writer as src/pipeline.ts
  // (src/shared/dashboard-embed.ts). One deliberate difference: a missing tag is a
  // hard failure here (a promote must never silently skip the block).
  const before = fs.readFileSync(destDashPath, 'utf-8');
  let html;
  try {
    html = setEmbeddedData(before, embed ? fs.readFileSync(destResultsPath, 'utf-8') : null);
  } catch (e) {
    if (e instanceof EmbedTagMissingError) fail(`could not find the embedded-data script tag in ${destDashPath} — refusing to publish silently.`);
    throw e;
  }
  if (html !== before) fs.writeFileSync(destDashPath, html, 'utf-8');

  const sizeKB = (Buffer.byteLength(html) / 1024).toFixed(0);
  console.log(embed
    ? `  Embedded data into index.html (${sizeKB} KB)`
    : `  embedded-data left as placeholder (served build) — index.html ${sizeKB} KB; pass --embed to embed`);
  console.log(
    `Promoted runs/${runId} to ${destResultsPath} and ${destDashPath} (roster-filtered, no longer a byte copy; index.html ${embed ? 'embed replaced' : 'placeholder'}; no git operations performed).`,
  );
}

await main();
