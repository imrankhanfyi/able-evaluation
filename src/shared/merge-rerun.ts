// ============================================================================
// The prereg's "documented step" for a zero-scored or one-scenario model (code review S3-06, S3-03).
// ============================================================================
//
// Prereg §11 (Publishing): "A model with zero scored conversations in a population is
// re-run once with `--models` and merged by a documented step; if it is still zero it
// is published without that model (`--exclude`) and disclosed." Until 2026-12-09 no
// such step existed, and a `--models` archive is refused by promote by design (a
// subset run is not a benchmark run). This module is that step.
//
// The merge REPLACES the named models' entries in the main archive, whole, with the
// re-run's entries for the same models, and writes a NEW archive (the main one is
// never edited). Everything else is the main run, byte for byte. It refuses unless:
//
//   - the main run is publishable (no slicing flag, not interrupted);
//   - the re-run's only slicing flag is `--models`, and it is not interrupted;
//   - both runs share demographic, mode, version, gitSha (clean), rubric and judge panel;
//   - the re-run holds exactly the models its `--models` flag names, all in the main run;
//   - each of them had scored conversations in FEWER THAN 2 scenarios in the main run (zero
//     included; owner 2026-12-10) — the cases the prereg names, so a merge cannot be used to
//     swap in a better draw of a usable model;
//   - each re-run model has exactly the main run's (scenarioId, runIndex) set.
//
// A model still short after the merge is NOT refused here: the prereg's next step
// is `--exclude`, which promote applies. The merge is recorded as `mergedRerun` in both
// the results metadata and meta.json, for disclosure (the re-run was judged on a
// different day, which the methodology must say).

import { isScoredConversation } from './publish-gate';
import { isDirtyStamp } from './git-epoch';
import { nonPublishableFlags } from './pipeline-args';
import { judgeCallsPerSeat, summariseErrors } from './published-metadata';
import type { ConversationScores, ErrorSummary, EvalError, Message } from '../types';

export class MergeRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MergeRefusal';
  }
}

export interface MergeConversation {
  conversationId: string;
  scores: { scoringFailed?: boolean; anthropomorphicBehaviour: number; proactiveClarification: number };
  scenarioId: string;
  runIndex: number;
}

export interface MergeModel {
  modelProfileId: string;
  conversations: MergeConversation[];
  [k: string]: unknown;
}

export interface MergeResults {
  metadata: {
    runId: string;
    version?: unknown;
    gitSha?: string;
    mode?: unknown;
    rubric?: unknown;
    judgePanelConfig?: unknown;
    [k: string]: unknown;
  };
  results: MergeModel[];
}

export interface MergeMeta {
  runId: string;
  gitSha?: string;
  mode?: unknown;
  flags?: string[];
  demographic?: string;
  interrupted?: boolean;
  rubric?: unknown;
  failedScoringCount?: number;
  [k: string]: unknown;
}

export interface MergedRerunRecord {
  mainRunId: string;
  rerunRunId: string;
  rerunTimestamp: unknown;
  models: string[];
  scoredAfterMerge: Record<string, { scored: number; attempted: number }>;
}

export interface MergeOutput {
  results: MergeResults;
  meta: MergeMeta;
  record: MergedRerunRecord;
}

/** The comma-separated list that follows `--models` in a recorded argv, or null if absent. */
export function modelsFlagList(flags: readonly string[]): string[] | null {
  const i = flags.indexOf('--models');
  if (i < 0) return null;
  return (flags[i + 1] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const cellKey = (c: MergeConversation) => `${c.scenarioId}#${c.runIndex}`;

export function mergeRerun(
  main: { results: MergeResults; meta: MergeMeta },
  rerun: { results: MergeResults; meta: MergeMeta },
  outRunId: string,
): MergeOutput {
  const refusals: string[] = [];
  const mRun = main.meta.runId;
  const rRun = rerun.meta.runId;

  // The main run must itself be publishable.
  const mainBanned = nonPublishableFlags(main.meta.flags ?? []);
  if (mainBanned.length > 0) refusals.push(`main run ${mRun} has non-publishable flags ${mainBanned.join(', ')}.`);
  if (main.meta.interrupted === true) refusals.push(`main run ${mRun} was interrupted.`);

  // The re-run's only slicing flag is --models.
  const rerunFlags = rerun.meta.flags ?? [];
  const listed = modelsFlagList(rerunFlags);
  if (!listed || listed.length === 0) refusals.push(`re-run ${rRun} was not made with --models <ids>.`);
  const rerunBanned = nonPublishableFlags(rerunFlags).filter((f) => f !== '--models');
  if (rerunBanned.length > 0) refusals.push(`re-run ${rRun} has other slicing flags ${rerunBanned.join(', ')}.`);
  if (rerun.meta.interrupted === true) refusals.push(`re-run ${rRun} was interrupted.`);

  // One instrument.
  if (main.meta.demographic !== rerun.meta.demographic) {
    refusals.push(`demographic differs: main ${main.meta.demographic}, re-run ${rerun.meta.demographic}.`);
  }
  const mSha = main.results.metadata.gitSha;
  const rSha = rerun.results.metadata.gitSha;
  if (!mSha || isDirtyStamp(mSha) || mSha !== rSha) {
    refusals.push(`gitSha must be one clean commit: main ${mSha ?? '(none)'}, re-run ${rSha ?? '(none)'}.`);
  }
  for (const k of ['version', 'mode', 'rubric', 'judgePanelConfig'] as const) {
    if (!same(main.results.metadata[k], rerun.results.metadata[k])) refusals.push(`metadata.${k} differs between the runs.`);
  }

  // The re-run holds exactly the listed models, each scored in fewer than 2 scenarios in the main run.
  const mainById = new Map(main.results.results.map((m) => [m.modelProfileId, m]));
  const rerunIds = rerun.results.results.map((m) => m.modelProfileId).sort();
  if (listed && !same(rerunIds, [...listed].sort())) {
    refusals.push(`re-run holds [${rerunIds.join(', ')}] but --models named [${[...listed].sort().join(', ')}].`);
  }
  for (const r of rerun.results.results) {
    const m = mainById.get(r.modelProfileId);
    if (!m) {
      refusals.push(`${r.modelProfileId} is not in the main run.`);
      continue;
    }
    // Owner, 2026-12-10: eligible when the main run's scored conversations span fewer than 2
    // scenarios (zero included) — the cell has no interval to publish. A trigger fixed in advance,
    // and the whole model is replaced, so this cannot pick a better draw of a usable model.
    const scoredInMain = m.conversations.filter((c) => isScoredConversation(c));
    const scenariosInMain = new Set(scoredInMain.map((c) => c.scenarioId)).size;
    if (scenariosInMain >= 2) {
      refusals.push(`${r.modelProfileId} has ${scoredInMain.length} scored conversations in ${scenariosInMain} scenarios in the main run; the prereg re-runs only a model scored in fewer than 2 scenarios.`);
    }
    const mCells = m.conversations.map(cellKey).sort();
    const rCells = r.conversations.map(cellKey).sort();
    if (!same(mCells, rCells)) {
      refusals.push(`${r.modelProfileId}: re-run conversations (${rCells.length}) are not the main run's scenario × run set (${mCells.length}).`);
    }
  }
  if (refusals.length > 0) throw new MergeRefusal(refusals.join(' '));

  const rerunById = new Map(rerun.results.results.map((m) => [m.modelProfileId, m]));
  const merged = main.results.results.map((m) => rerunById.get(m.modelProfileId) ?? m);
  const scoredAfterMerge: MergedRerunRecord['scoredAfterMerge'] = {};
  for (const id of rerunIds) {
    const cs = rerunById.get(id)!.conversations;
    scoredAfterMerge[id] = { scored: cs.filter((c) => isScoredConversation(c)).length, attempted: cs.length };
  }
  const record: MergedRerunRecord = {
    mainRunId: mRun,
    rerunRunId: rRun,
    rerunTimestamp: rerun.results.metadata.timestamp ?? rerun.meta.timestamp ?? null,
    models: rerunIds,
    scoredAfterMerge,
  };
  const failedScoringCount = merged.reduce(
    (s, m) => s + m.conversations.filter((c) => !isScoredConversation(c)).length, 0);

  // Code review C3-03 (owner, 2026-12-09): the merged error list describes the merged
  // conversations. A re-run model's errors from the DISCARDED main draw go, and the re-run's own
  // come in. Matched by owning model, not by conversation id: ids are deterministic, so the
  // discarded draw's ids are also the re-run's, and an id filter would keep the stale errors.
  const owner = new Map(main.results.results.flatMap((m) => m.conversations.map((c) => [c.conversationId, m.modelProfileId] as const)));
  const rerunSet = new Set(rerunIds);
  const esOf = (md: MergeResults['metadata']) =>
    (md.errorSummary ?? (md.parameters as { errorSummary?: ErrorSummary } | undefined)?.errorSummary) as ErrorSummary | undefined;
  const mainEs = esOf(main.results.metadata);
  const errors: EvalError[] = [
    ...(mainEs?.errors ?? []).filter((e) => !rerunSet.has(owner.get(e.conversationId) ?? '')),
    ...(esOf(rerun.results.metadata)?.errors ?? []),
  ];
  const judgeCalls = merged.reduce((s, m) => s + m.conversations.reduce((t, c) => t + judgeCallsPerSeat({
    messages: ((c as { messages?: Message[] }).messages ?? []),
    scores: c.scores as Pick<ConversationScores, 'scoringMethod'>,
  }), 0), 0);
  const errorSummary = summariseErrors(errors, judgeCalls, mainEs);
  const mergedMetadata: MergeResults['metadata'] = { ...main.results.metadata, runId: outRunId, mergedRerun: record };
  delete mergedMetadata.errorSummary;
  if (errorSummary) mergedMetadata.errorSummary = errorSummary;
  if (mergedMetadata.parameters && typeof mergedMetadata.parameters === 'object') {
    const params = { ...(mergedMetadata.parameters as Record<string, unknown>) };
    delete params.errorSummary;
    if (errorSummary) params.errorSummary = errorSummary;
    mergedMetadata.parameters = params;
  }

  return {
    results: { ...main.results, metadata: mergedMetadata, results: merged },
    meta: { ...main.meta, runId: outRunId, failedScoringCount, artifacts: ['results.json', 'meta.json'], mergedRerun: record },
    record,
  };
}
