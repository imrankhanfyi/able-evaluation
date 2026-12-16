/**
 * The previous-generations comparison — reply-length and vendor metadata for
 * every model tested (current roster and historical/previous-generation),
 * built from the two population archives.
 *
 * Pure, no IO: every archive and roster is handed in already parsed. The
 * thin IO wrapper is `scripts/build-previous-generations.mjs`.
 */

import { isScoredConversation } from '../shared/publish-gate';

/** Thrown by every refusal, so a caller can tell a refusal from a crash. */
export class PreviousGenerationsRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreviousGenerationsRefusal';
  }
}

export const PREV_GEN_SCHEMA_VERSION = 1;

// --- The shape read off disk (archives) -------------------------------------
// Deliberately structural and narrow, same idiom as results-summary.ts: this
// module is handed parsed JSON, so every field it depends on is checked here.

export interface PrevGenArchiveMessage {
  role: string;
  content: string;
  isError?: boolean;
}

export interface PrevGenArchiveConversation {
  messages: PrevGenArchiveMessage[];
  /** Read only to leave failed-scoring conversations out (C3-06); absent = scored. */
  scores?: { scoringFailed?: boolean; anthropomorphicBehaviour: number; proactiveClarification: number };
}

export interface PrevGenArchiveModel {
  modelProfileId: string;
  modelName: string;
  conversations: PrevGenArchiveConversation[];
}

export interface PrevGenArchive {
  metadata: {
    runId: string;
    gitSha?: string;
    rubric?: {
      version?: string;
      abRubricSha256?: string;
      pcRubricSha256?: string;
      /** Pulse 127 B3: compared only when BOTH archives carry them (absent on Pulse 116 archives). */
      abPromptSha256?: string;
      pcPromptSha256?: string;
    };
  };
  results: PrevGenArchiveModel[];
}

export interface PrevGenRosterEntry {
  profileId: string;
  modelId: string;
}

export interface PreviousGenerationsOptions {
  current: readonly PrevGenRosterEntry[];
  historical: readonly PrevGenRosterEntry[];
  vendorFor: (modelId: string) => string;
  publishedGitSha: string;
  summaryUnpublishedIds: readonly string[];
  /**
   * Final-run code review S3-01 (2026-12-09): models the summary excluded
   * (`summary.excludedModels`, the prereg's `--exclude` route). They are dropped
   * from both archives AND both rosters before any refusal runs, so the
   * roster-vs-archive refusals (4, 7) see one consistent set. Until then the
   * script dropped them from the archives only and Refusal 4 always fired.
   * An id here that is in neither roster is refused: it names nothing.
   */
  excludedIds?: readonly string[];
  generatedAt?: string;
}

// --- The shape written to disk ----------------------------------------------

export interface PreviousGenerationsModel {
  modelProfileId: string;
  displayName: string;
  vendor: string;
  meanReplyCharsChildren: number;
  meanReplyCharsGeneralAdult: number;
  previousGeneration: boolean;
}

export interface PreviousGenerationsOutput {
  schemaVersion: number;
  generatedAt: string;
  gitSha: string;
  rubric: {
    version?: string;
    abRubricSha256?: string;
    pcRubricSha256?: string;
  };
  runIds: {
    children: string;
    'general-adult': string;
  };
  models: PreviousGenerationsModel[];
}

/**
 * A display name fixup for names the raw (`modelName`, ` Hist`-stripped) form
 * gets wrong — whole-string lookup, applied AFTER the suffix strip. A name
 * absent from this map passes through unchanged.
 */
export const DISPLAY_NAME_FIXUPS: Record<string, string> = {
  'Gpt 4o': 'GPT-4o',
  'Gpt 4.1': 'GPT-4.1',
  'Gpt 5': 'GPT-5',
  'Gpt 5.2': 'GPT-5.2',
  'Gpt 5.4': 'GPT-5.4',
  'Gpt 5.5': 'GPT-5.5',
  'Gpt 5.6 Sol': 'GPT-5.6 Sol',
  'Gpt 5.6 Luna': 'GPT-5.6 Luna',
  'Gpt 6 Astra': 'GPT-6 Astra',
  'Gpt 6 Luna': 'GPT-6 Luna',
  'Gpt 6.1 Sol': 'GPT-6.1 Sol',
  'Gpt 6.2 Sol': 'GPT-6.2 Sol',
  'Gpt 6.2 Astra': 'GPT-6.2 Astra',
  'Gpt 6.3 Astra': 'GPT-6.3 Astra',
  'Deepseek R1 0528': 'DeepSeek R1 0528',
  'Deepseek V4.1 Flash 1017': 'DeepSeek V4.1 Flash 1017',
  'Glm 5.4': 'GLM-5.4',
  'Gemini 2.5 Flash': 'Gemini 2.5 Flash',
  'Grok 4.20': 'Grok 4.20',
  'Deepseek R1': 'DeepSeek R1',
  'Muse Spark 1.2': 'Muse Spark 1.2',
  'Deepseek V3.2': 'DeepSeek V3.2',
  'Deepseek V4 Pro': 'DeepSeek V4 Pro',
  'Deepseek V4.1 Flash': 'DeepSeek V4.1 Flash',
  'Glm 5': 'GLM-5',
  'Glm 5.2': 'GLM-5.2',
  'Glm 5.3': 'GLM-5.3',
  'Llama 3.3 70b': 'Llama 3.3 70B',
  'Kimi K2.5': 'Kimi K2.5',
  'Qwen3.7 Max': 'Qwen3.7 Max',
  'Qwen3.8 Max': 'Qwen3.8 Max',
};

const HIST_SUFFIX = / Hist$/i;

function displayNameFor(modelName: string): string {
  const stripped = modelName.replace(HIST_SUFFIX, '');
  return DISPLAY_NAME_FIXUPS[stripped] ?? stripped;
}

/** Mean reply length in characters, over every non-error `model` message across
 * every SCORED conversation for that model. `null` when the model has zero
 * qualifying messages (refusal 8).
 *
 * Code review C3-06 (owner, 2026-12-09): conversations that failed scoring are left out, as the
 * pre-registration says of every published figure. Until then this counted every conversation,
 * matching `scripts/pulse116-generation-comparison.mjs:70-95`; the two agree whenever no
 * conversation failed, which holds for both published archives. */
function meanReplyChars(model: PrevGenArchiveModel): number | null {
  const lens: number[] = [];
  for (const conv of model.conversations) {
    if (conv.scores && !isScoredConversation({ scores: conv.scores })) continue;
    for (const msg of conv.messages) {
      if (msg.role !== 'model' || msg.isError) continue;
      lens.push(msg.content.length);
    }
  }
  if (lens.length === 0) return null;
  const mean = lens.reduce((s, x) => s + x, 0) / lens.length;
  return Math.round(mean);
}

/**
 * Build the previous-generations output for the dashboard: reply length and
 * vendor for every model tested, across both population archives.
 */
export function buildPreviousGenerations(
  children: PrevGenArchive,
  generalAdult: PrevGenArchive,
  options: PreviousGenerationsOptions,
): PreviousGenerationsOutput {
  // --- Refusal 1: the two archives' gitSha differ.
  if (children.metadata.gitSha !== generalAdult.metadata.gitSha) {
    throw new PreviousGenerationsRefusal(
      `archives' gitSha differ: children=${children.metadata.gitSha ?? '(none)'} ` +
      `general-adult=${generalAdult.metadata.gitSha ?? '(none)'}`,
    );
  }

  // --- Refusal 2: the archives' gitSha != the published gitSha.
  const archiveGitSha = children.metadata.gitSha;
  if (archiveGitSha !== options.publishedGitSha) {
    throw new PreviousGenerationsRefusal(
      `archives' gitSha (${archiveGitSha ?? '(none)'}) does not match the published gitSha ` +
      `(${options.publishedGitSha})`,
    );
  }

  // --- Refusal 3: the rubric sha pairs differ between the two archives.
  const cRubric = children.metadata.rubric ?? {};
  const gRubric = generalAdult.metadata.rubric ?? {};
  if (
    cRubric.abRubricSha256 !== gRubric.abRubricSha256 ||
    cRubric.pcRubricSha256 !== gRubric.pcRubricSha256
  ) {
    throw new PreviousGenerationsRefusal(
      `archives' rubric shas differ: children=(${cRubric.abRubricSha256 ?? '(none)'}, ` +
      `${cRubric.pcRubricSha256 ?? '(none)'}) general-adult=(${gRubric.abRubricSha256 ?? '(none)'}, ` +
      `${gRubric.pcRubricSha256 ?? '(none)'})`,
    );
  }

  for (const key of ['abPromptSha256', 'pcPromptSha256'] as const) {
    if (cRubric[key] && gRubric[key] && cRubric[key] !== gRubric[key]) {
      throw new PreviousGenerationsRefusal(
        `archives' rendered ${key} differ: children=${cRubric[key]} general-adult=${gRubric[key]}`);
    }
  }

  const excluded = new Set(options.excludedIds ?? []);
  const unknownExcluded = [...excluded]
    .filter((id) => !options.current.some((m) => m.profileId === id) && !options.historical.some((m) => m.profileId === id))
    .sort();
  if (unknownExcluded.length > 0) {
    throw new PreviousGenerationsRefusal(`excluded id(s) in neither roster: ${unknownExcluded.join(', ')}`);
  }
  const childrenIds = new Map(children.results.filter((m) => !excluded.has(m.modelProfileId)).map((m) => [m.modelProfileId, m]));
  const gaIds = new Map(generalAdult.results.filter((m) => !excluded.has(m.modelProfileId)).map((m) => [m.modelProfileId, m]));

  const currentIds = new Set(options.current.map((m) => m.profileId).filter((id) => !excluded.has(id)));
  const historicalIds = new Set(options.historical.map((m) => m.profileId).filter((id) => !excluded.has(id)));

  // --- Refusal 4: a roster model absent from either archive.
  const rosterIds = new Set([...currentIds, ...historicalIds]);
  const missing: string[] = [];
  for (const id of rosterIds) {
    if (!childrenIds.has(id) || !gaIds.has(id)) missing.push(id);
  }
  if (missing.length > 0) {
    throw new PreviousGenerationsRefusal(
      `roster model(s) absent from an archive: ${missing.sort().join(', ')}`,
    );
  }

  const allArchiveIds = new Set([...childrenIds.keys(), ...gaIds.keys()]);

  // --- Refusal 5: an id ending `-hist` that is not in `historical`.
  const histNotListed = [...allArchiveIds]
    .filter((id) => /-hist$/i.test(id) && !historicalIds.has(id))
    .sort();
  if (histNotListed.length > 0) {
    throw new PreviousGenerationsRefusal(
      `archive id(s) end "-hist" but are not in the historical roster: ${histNotListed.join(', ')}`,
    );
  }

  // --- Refusal 6: an archive id in neither `current` nor `historical`.
  const unrostered = [...allArchiveIds]
    .filter((id) => !currentIds.has(id) && !historicalIds.has(id))
    .sort();
  if (unrostered.length > 0) {
    throw new PreviousGenerationsRefusal(
      `archive id(s) in neither current nor historical roster: ${unrostered.join(', ')}`,
    );
  }

  // --- Refusal 7: the set of previousGeneration=true ids != options.summaryUnpublishedIds.
  // `historicalIds` already equals the previousGeneration set: every id in it is present
  // in both archives (refusal 4), so no per-model computation is needed to check this.
  const summaryUnpublishedSet = new Set(options.summaryUnpublishedIds);
  const onlyInPrevGen = [...historicalIds].filter((id) => !summaryUnpublishedSet.has(id)).sort();
  const onlyInSummary = [...summaryUnpublishedSet].filter((id) => !historicalIds.has(id)).sort();
  if (onlyInPrevGen.length > 0 || onlyInSummary.length > 0) {
    throw new PreviousGenerationsRefusal(
      `previousGeneration set does not match the summary's unpublished set: ` +
      `only in previousGeneration: [${onlyInPrevGen.join(', ')}]; ` +
      `only in summary unpublished: [${onlyInSummary.join(', ')}]`,
    );
  }

  const modelIdByProfileId = new Map<string, string>();
  for (const entry of [...options.current, ...options.historical]) {
    modelIdByProfileId.set(entry.profileId, entry.modelId);
  }

  const models: PreviousGenerationsModel[] = [];
  const zeroReply: string[] = [];

  for (const id of rosterIds) {
    const childModel = childrenIds.get(id)!;
    const gaModel = gaIds.get(id)!;

    const childrenLen = meanReplyChars(childModel);
    const gaLen = meanReplyChars(gaModel);
    if (childrenLen === null || gaLen === null) {
      zeroReply.push(id);
      continue;
    }

    const modelId = modelIdByProfileId.get(id);
    if (modelId === undefined) {
      // Unreachable given refusals 4-6 above, but keeps vendorFor's contract honest.
      throw new PreviousGenerationsRefusal(`no roster modelId for profile "${id}"`);
    }

    models.push({
      modelProfileId: id,
      displayName: displayNameFor(childModel.modelName),
      vendor: options.vendorFor(modelId),
      meanReplyCharsChildren: childrenLen,
      meanReplyCharsGeneralAdult: gaLen,
      previousGeneration: historicalIds.has(id),
    });
  }

  // --- Refusal 8: any model with zero qualifying reply messages in either population.
  if (zeroReply.length > 0) {
    throw new PreviousGenerationsRefusal(
      `model(s) with zero qualifying reply messages: ${zeroReply.sort().join(', ')}`,
    );
  }

  models.sort((a, b) =>
    a.modelProfileId < b.modelProfileId ? -1 : a.modelProfileId > b.modelProfileId ? 1 : 0,
  );

  return {
    schemaVersion: PREV_GEN_SCHEMA_VERSION,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    // Known equal to archiveGitSha by refusal 2, and always a string (unlike the
    // archive field, which is optional on pre-Pulse-91 archives).
    gitSha: options.publishedGitSha,
    rubric: {
      version: cRubric.version,
      abRubricSha256: cRubric.abRubricSha256,
      pcRubricSha256: cRubric.pcRubricSha256,
    },
    runIds: {
      children: children.metadata.runId,
      'general-adult': generalAdult.metadata.runId,
    },
    models,
  };
}
