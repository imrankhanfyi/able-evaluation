/**
 * Pulse 138 — the conversations of the previous-generation models (ids ending `-hist`), one
 * file per population, for the dashboard's "All tested" view (owner, 2026-12-14).
 *
 * The root population files (`results.json`, `results-general-adult.json`) hold the CURRENT
 * roster only, and `partitionForPublication` / `assertNoHistoricalLeak` keep it that way. This
 * module does NOT relax that guard. Following the Pulse 116 precedent
 * (`docs/planning/pulse116/generation-comparison-prereg.md` L150-158), the previous-generation
 * data travels in its OWN files by its own explicit path, behind a gate of its own: every model
 * written here must be on the historical roster and none may be on the current one.
 *
 * Pure, no IO. The IO wrapper is `scripts/build-previous-generation-conversations.mjs`.
 * Each model record is copied VERBATIM from the run archive — the same per-model shape the
 * root files carry (the root files' records are byte-equal to the archive's).
 */

import { HISTORICAL_PROFILE_SUFFIX } from '../shared/publish-roster';

export class PreviousGenerationConversationsRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreviousGenerationConversationsRefusal';
  }
}

export const PREV_GEN_CONVERSATIONS_SCHEMA_VERSION = 1;

/** The two files, by population. The dashboard and `_redirects` name the same paths. */
export const PREV_GEN_CONVERSATIONS_FILES: Record<string, string> = {
  children: 'results-previous-generations-children.json',
  'general-adult': 'results-previous-generations-general-adult.json',
};

export interface PgcRubric {
  version?: string;
  abRubricSha256?: string;
  pcRubricSha256?: string;
  abPromptSha256?: string;
  pcPromptSha256?: string;
  [k: string]: unknown;
}

export interface PgcModel {
  modelProfileId: string;
  [k: string]: unknown;
}

export interface PgcRunFile {
  metadata: {
    runId: string;
    gitSha?: string;
    rubric?: PgcRubric;
    parameters?: { demographic?: string; scoreScale?: string; [k: string]: unknown };
    [k: string]: unknown;
  };
  results: PgcModel[];
}

export interface PgcOptions {
  /** 'children' | 'general-adult' — must equal both files' `metadata.parameters.demographic`. */
  populationId: string;
  current: readonly { profileId: string }[];
  historical: readonly { profileId: string }[];
  /** `summary.models[].published === false` ids — must equal the set written. */
  summaryUnpublishedIds: readonly string[];
  /** `summary.excludedModels[].id` — dropped from both rosters before any check. */
  excludedIds?: readonly string[];
}

export interface PgcOutput {
  metadata: {
    schemaVersion: number;
    kind: 'previous-generation-conversations';
    runId: string;
    gitSha: string;
    rubric: PgcRubric;
    parameters: { demographic: string; scoreScale?: string };
    modelCount: number;
  };
  results: PgcModel[];
}

/**
 * The gate, on its own so it can be run against a file already on disk (the build script runs
 * it on the object it is about to write; the verifier runs the same idea independently).
 * Throws unless every model is on the historical roster, carries the `-hist` suffix, is not on
 * the current roster, and is not also in the root (published) file.
 */
export function assertOnlyPreviousGeneration(
  output: { results: readonly { modelProfileId: string }[] },
  current: readonly { profileId: string }[],
  historical: readonly { profileId: string }[],
  rootIds: readonly string[] = [],
): void {
  const cur = new Set(current.map(m => m.profileId));
  const hist = new Set(historical.map(m => m.profileId));
  const root = new Set(rootIds);
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const r of output.results) {
    const id = r.modelProfileId;
    if (cur.has(id)) bad.push(`${id} (current roster)`);
    else if (!hist.has(id)) bad.push(`${id} (not on the historical roster)`);
    else if (!id.endsWith(HISTORICAL_PROFILE_SUFFIX)) bad.push(`${id} (no ${HISTORICAL_PROFILE_SUFFIX} suffix)`);
    if (root.has(id)) bad.push(`${id} (also in the published root file)`);
    if (seen.has(id)) bad.push(`${id} (duplicated)`);
    seen.add(id);
  }
  if (bad.length > 0) {
    throw new PreviousGenerationConversationsRefusal(
      `previous-generation file would carry ${bad.length} model(s) it must not: ${bad.slice(0, 5).join(', ')}`);
  }
}

const RUBRIC_KEYS = ['abRubricSha256', 'pcRubricSha256', 'abPromptSha256', 'pcPromptSha256', 'version'] as const;

/**
 * Build one population's previous-generation conversations file from the run archive, checked
 * against the published root file of the same population.
 */
export function buildPreviousGenerationConversations(
  archive: PgcRunFile,
  root: PgcRunFile,
  options: PgcOptions,
): PgcOutput {
  const pop = options.populationId;
  const refuse = (msg: string): never => { throw new PreviousGenerationConversationsRefusal(`${pop}: ${msg}`); };

  // --- 1: same run as the published root file.
  if (archive.metadata.runId !== root.metadata.runId) {
    refuse(`archive runId ${archive.metadata.runId} != root file runId ${root.metadata.runId}`);
  }
  // --- 2: same commit, and a commit at all.
  if (!root.metadata.gitSha || archive.metadata.gitSha !== root.metadata.gitSha) {
    refuse(`archive gitSha ${archive.metadata.gitSha ?? '(none)'} != root file gitSha ${root.metadata.gitSha ?? '(none)'}`);
  }
  // --- 3: same rubric. Every key either file carries must agree.
  const ar = archive.metadata.rubric ?? {};
  const rr = root.metadata.rubric ?? {};
  if (!rr.abRubricSha256 || !rr.pcRubricSha256) refuse('root file carries no rubric shas');
  for (const k of RUBRIC_KEYS) {
    if ((ar[k] !== undefined || rr[k] !== undefined) && ar[k] !== rr[k]) {
      refuse(`rubric ${k} differs: archive ${String(ar[k])} vs root ${String(rr[k])}`);
    }
  }
  // --- 4: same population, on both files.
  const ad = archive.metadata.parameters?.demographic;
  const rd = root.metadata.parameters?.demographic;
  if (ad !== pop || rd !== pop) refuse(`demographic stamps archive=${ad} root=${rd}, expected ${pop}`);

  const excluded = new Set(options.excludedIds ?? []);
  const current = options.current.filter(m => !excluded.has(m.profileId));
  const historical = options.historical.filter(m => !excluded.has(m.profileId));
  const histIds = new Set(historical.map(m => m.profileId));
  const curIds = new Set(current.map(m => m.profileId));

  // --- 5: the roster files must not overlap.
  const both = [...histIds].filter(id => curIds.has(id));
  if (both.length > 0) refuse(`id(s) on both rosters: ${both.join(', ')}`);

  // --- 6: the root file must itself be current-only (else the split below is meaningless).
  const rootIds = root.results.map(r => r.modelProfileId);
  const rootHist = rootIds.filter(id => histIds.has(id) || id.endsWith(HISTORICAL_PROFILE_SUFFIX));
  if (rootHist.length > 0) refuse(`root file carries previous-generation id(s): ${rootHist.join(', ')}`);

  // --- 7: every archive id is on a roster, and every -hist id is on the historical one.
  const archiveModels = archive.results.filter(r => !excluded.has(r.modelProfileId));
  const stray = archiveModels
    .map(r => r.modelProfileId)
    .filter(id => !histIds.has(id) && !curIds.has(id))
    .sort();
  if (stray.length > 0) refuse(`archive id(s) on neither roster: ${stray.join(', ')}`);

  const out = archiveModels.filter(r => histIds.has(r.modelProfileId));

  // --- 8: every expected previous-generation model is present (exactly once).
  const got = new Set(out.map(r => r.modelProfileId));
  const missing = [...histIds].filter(id => !got.has(id)).sort();
  if (missing.length > 0) refuse(`expected previous-generation model(s) missing from the archive: ${missing.join(', ')}`);

  // --- 9: the set written equals the summary's unpublished set.
  const unpub = new Set(options.summaryUnpublishedIds.filter(id => !excluded.has(id)));
  const sym = [...got].filter(id => !unpub.has(id)).concat([...unpub].filter(id => !got.has(id))).sort();
  if (sym.length > 0) refuse(`written set differs from the summary's unpublished set: ${sym.join(', ')}`);

  const output: PgcOutput = {
    metadata: {
      schemaVersion: PREV_GEN_CONVERSATIONS_SCHEMA_VERSION,
      kind: 'previous-generation-conversations',
      runId: root.metadata.runId,
      gitSha: root.metadata.gitSha as string,
      rubric: { ...rr },
      parameters: {
        demographic: pop,
        ...(root.metadata.parameters?.scoreScale ? { scoreScale: root.metadata.parameters.scoreScale } : {}),
      },
      modelCount: out.length,
    },
    results: out,
  };

  // --- 10: the gate, run on the object about to be written (duplicates included).
  assertOnlyPreviousGeneration(output, options.current, options.historical, rootIds);
  return output;
}
