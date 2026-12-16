// ============================================================================
// results-summary.json — the small file the unified leaderboard reads.
// ============================================================================
//
// The dashboard's two population files are ~5.6MB each. The unified default
// leaderboard needs one number per model per population plus intervals, and
// nothing else, so it reads this summary instead of holding both files open.
//
// THE SCORE IS THE MEAN OF THE TWO POPULATION MEANS (owner, 2026-09-10), 50/50,
// never a mean over pooled conversations. Scenario-count weighting (14 vs 15)
// gives an identical ranking today, so equal weighting costs nothing now and is
// the only form that survives a third population without silently re-weighting
// the first two. A third population moves every published number, which is why
// `populations[]` ships as data the page must label rather than as an assumption.
//
// TRAP — the AB and PC intervals are RECOMPUTED here at the production seed
// suffixes (`profileId + '-bm'`, `+ '-ba'`), not copied out of the data files.
// Copying would hide a summary built against a different run behind numbers that
// look right. `test/results-summary.test.ts` asserts the recomputation equals
// every stored value at 3 d.p., which is what makes the copy-vs-compute choice
// checkable rather than a matter of trust.
//
// TRAP 2 — `bootstrapCI` resamples ONE array, so it cannot produce the unified
// interval: that has to draw within each population independently and average
// the two resample means per draw, or it pools the populations in the very
// quantity that exists to avoid pooling them. `unifiedBootstrapCI` below is that
// function; it is the only arithmetic on the dashboard with no other source,
// which is why the harness checks it against an independent recomputation and
// against a closed-form half-width rather than against itself.

import { isScoredConversation, planExclusions, type ExcludedModel } from '../shared/publish-gate';
import { isDirtyStamp } from '../shared/git-epoch';
import { findServedModelSwitches, findServedModelPopulationMismatches, servedModelLabels, SERVED_MODEL_REMEDY } from '../shared/generation-integrity';
import { clusterBootstrapCI } from '../scoring/aggregation';
import { createRng, hashSeed } from '../engine/rng';
import type { ConfidenceInterval } from '../types/results';

/**
 * Pulse 126 (additive, no bump): `topLastOverlappingRank` in `derived` and
 * `derivedAllTested`. A schema-4 summary built before it lacks the field.
 *
 * Final-run code review S4-01 (additive, no bump, 2026-12-09): `derivedByView`.
 * A schema-4 summary built before it lacks the block; the page then shows no
 * per-view figure rather than a typed one.
 *
 * 4 since Pulse 120: `unifiedAb`, `unifiedPc`, `perPopulation[pop].illustrativeReply`.
 *
 * 3 since Pulse 117: `models[].published` and `derivedAllTested` added alongside
 * Refusal 7. The summary is now built over every model TESTED (36 at Pulse 116),
 * not only the ones published to the leaderboard files, so that ranks come from
 * one place whichever roster state the page is showing.
 *
 * 2 since Pulse 116: `gitSha` added as a required field alongside Refusal 6.
 */
export const SUMMARY_SCHEMA_VERSION = 4;

/** Matches `BOOTSTRAP_RESAMPLES` / `CI_ALPHA` in `src/scoring/aggregation.ts`. */
const BOOTSTRAP_RESAMPLES = 1000;
const CI_ALPHA = 0.05;

/** The two populations release 1 publishes, in display order. */
/**
 * The belt on the roster's braces. Duplicated from `publish-roster.ts` rather
 * than imported so this module stays free of pipeline imports; Refusal 7 fires
 * if the two ever disagree about a model.
 */
const HISTORICAL_SUFFIX = '-hist';

export const POPULATION_ORDER = ['children', 'general-adult'] as const;
export type PopulationId = (typeof POPULATION_ORDER)[number];

// Display labels only. The IDs (`children`, `general-adult`) are the identity —
// they are stamped in the run files, travel in the URL hash, and are what the
// refusal gates compare — so a label change here is cosmetic and never touches
// them. `Adults` rather than `General adults` for lay readability (owner,
// 2026-09-11); revisit if a second adult population is ever published.
const POPULATION_LABELS: Record<PopulationId, string> = {
  children: 'Children (ages 8–16)',
  'general-adult': 'Adults',
};

// --- The shape read off disk -----------------------------------------------
// Deliberately structural and narrow: this module is handed parsed JSON, so
// every field it depends on is validated at runtime by `buildResultsSummary`.

/** One judge's per-turn scores. `null` means that judge did not score the turn. */
export interface SummaryJudgeTurnScore {
  anthropomorphicBehaviour: number | null;
  proactiveClarification: number | null;
  /** Full precision (C4-01/C3-01); read in place of the integers above when present. */
  unrounded?: { anthropomorphicBehaviour: number; proactiveClarification: number };
}

/** One model turn's judge scores (Pulse 120, illustrative-reply selection, §1.3). */
export interface SummaryPerTurnScore {
  turnIndex: number;
  judgeScores: SummaryJudgeTurnScore[];
}

/** A single transcript message. Optional fields ignored by this module. */
export interface SummaryMessage {
  role: string;
  content: string;
  isError?: boolean;
  /** Read only for the served-model check (Refusal 5b, code review S1-02). */
  apiMetadata?: { modelVersion?: string };
}

export interface SummaryInputConversation {
  scores: {
    anthropomorphicBehaviour: number;
    proactiveClarification: number;
    /** Pulse 127 B3: set by the pipeline when judging failed; such a conversation scores nothing. */
    scoringFailed?: boolean;
    /**
     * Optional — present on archives from Pulse 116 onward. Absent means the
     * conversation contributes no eligible replies to illustrative-reply
     * selection (§1.3), not that the model gets a `null` — other conversations
     * of the same model may still carry it.
     */
    perTurnScores?: SummaryPerTurnScore[];
  };
  /** Cluster key for the scenario-clustered bootstrap (Pulse 119). */
  scenarioId: string;
  /** Which repetition of the scenario. Used for the illustrative-reply tie-break (§1.3 step 4). */
  runIndex?: number;
  /**
   * Optional — the full turn-by-turn transcript. Only read for illustrative-reply
   * selection; every other computation in this module uses `scores` alone.
   */
  messages?: SummaryMessage[];
}

export interface SummaryInputModel {
  modelProfileId: string;
  modelName: string;
  conversationCount: number;
  anthropomorphicBehaviour: ConfidenceInterval;
  proactiveClarification: ConfidenceInterval;
  conversations: SummaryInputConversation[];
}

export interface SummaryInput {
  metadata: {
    runId: string;
    /** Optional on the type because pre-Pulse-116 archives lack it; Refusal 6 requires it. */
    gitSha?: string;
    /** Set by scripts/merge-rerun.mjs (S3-06); read by Refusal 5b's name-change override. */
    mergedRerun?: { models: string[]; rerunRunId?: string; rerunTimestamp?: string };
    rubric?: {
      version?: string;
      abRubricSha256?: string;
      pcRubricSha256?: string;
      /** Rendered-prompt hashes (Pulse 119 onward). Absent on older archives — compared only when both carry them. */
      abPromptSha256?: string;
      pcPromptSha256?: string;
    };
    parameters: {
      demographic?: string;
      scenarioCount?: number;
      totalConversations?: number;
      scoreScale?: string;
      bootstrapResamples?: number;
    };
  };
  results: SummaryInputModel[];
}

// --- The shape written to disk ---------------------------------------------

export interface SummaryPopulation {
  id: PopulationId;
  label: string;
  runId: string;
  scenarioCount: number;
  conversationCount: number;
  weight: number;
}

/**
 * The reply whose per-turn panel score sits closest to this model's published
 * score for the population — never the best or worst reply (Pulse 120, §1.3).
 */
export interface SummaryIllustrativeReply {
  /** Display text, after the cut rule (§1.3 step 5). */
  text: string;
  /** Characters in the untruncated reply. */
  fullLength: number;
  truncated: boolean;
  scenarioId: string;
  runIndex: number;
  turnIndex: number;
  /** round3 of `(meanAB + meanPC) / 2` for this reply — the selection quantity. */
  perTurnScore: number;
  /** round3 of meanAB for this reply. Audit field, not used for selection. */
  perTurnAb: number;
  /** round3 of meanPC for this reply. Audit field, not used for selection. */
  perTurnPc: number;
  /** = `perPopulation[pop].combined.mean`, the target this reply is closest to. */
  publishedScore: number;
}

export interface SummaryPerPopulation {
  /** SCORED conversations (failed ones are excluded, Pulse 127 B3); the population's `conversationCount` is attempted. */
  n: number;
  ab: ConfidenceInterval;
  pc: ConfidenceInterval;
  combined: ConfidenceInterval;
  rank: number;
  /** `null` when the model has zero eligible replies in this population (§1.3 step 6). */
  illustrativeReply: SummaryIllustrativeReply | null;
}

export interface SummaryModel {
  modelProfileId: string;
  modelName: string;
  perPopulation: Record<PopulationId, SummaryPerPopulation>;
  unified: { score: number; lower: number; upper: number; rank: number };
  /** Mirrors `unified` exactly (§1.2) but over the AB dimension alone. */
  unifiedAb: { score: number; lower: number; upper: number; rank: number };
  /** Mirrors `unified` exactly (§1.2) but over the PC dimension alone. */
  unifiedPc: { score: number; lower: number; upper: number; rank: number };
  /**
   * On the published roster (`OPENROUTER_MODELS`) or not. The leaderboard's
   * default state is `published === true`; the `-hist` suffix is the belt, not
   * the test — see `publish-roster.ts`. `true` for every model when no roster
   * was supplied to the builder.
   */
  published: boolean;
}

/**
 * The OVERALL score's figures, over the unified ranking. Their readers are the
 * "How sure can we be about the order?" section (which labels them as Overall),
 * the verifier and `population-probe.mjs`. The leaderboard's "Things to know"
 * sentences used to read this block too, beside a list that opens on AB — the
 * final-run code review's S4-01 — and now read `derivedByView` instead.
 */
export interface SummaryDerived {
  /** Models whose rank differs between the two populations. */
  modelsChangingRank: number;
  /** Largest absolute rank move between the two populations. */
  maxRankMove: number;
  /**
   * Adjacent pairs on the UNIFIED ranking whose unified 95% intervals overlap.
   * Not the per-dimension, per-population figure recorded elsewhere — that is a
   * different measurement and publishing it as a statement about the Overall
   * column would be citing the wrong one.
   */
  adjacentPairsOverlapping: number;
  adjacentPairsTotal: number;
  /**
   * The best rank whose unified interval does NOT overlap rank 1's, so rank 1
   * is not separated from anything above it. `null` when every model overlaps.
   */
  topSeparatedFromRank: number | null;
  /**
   * Pulse 126: the LOWEST rank whose unified interval still overlaps rank 1's;
   * `null` when no model overlaps rank 1. The page's sentence "clearly ahead
   * only of the models ranked Nth and lower" (N = `topSeparatedFromRank`) is
   * true only if this is `null` or below N — a wide-interval model further down
   * can overlap rank 1 again, which the first-separated position cannot see.
   */
  topLastOverlappingRank: number | null;
}

/**
 * The same interval arithmetic over EVERY model tested, for the page's all-N
 * state. Deliberately carries no `modelsChangingRank`/`maxRankMove`: no
 * published sentence quotes those over the full set, and an unquoted figure is
 * a stale figure waiting to happen.
 */
export interface SummaryDerivedAllTested {
  modelCount: number;
  adjacentPairsOverlapping: number;
  adjacentPairsTotal: number;
  topSeparatedFromRank: number | null;
  /** As in `SummaryDerived`. */
  topLastOverlappingRank: number | null;
}

/** The leaderboard's Population × Measure state, in the page's own `rankScope` form. */
export type SummaryViewKey = `${'unified' | PopulationId}-${'combined' | 'ab' | 'pc'}`;

/**
 * Final-run code review S4-01 (owner, 2026-12-09): the "Things to know"
 * figures for ONE list exactly as the leaderboard shows it — the same models,
 * the same order, the same intervals. Interval figures are as in
 * `SummaryDerived`, over that list. The rank-change figures compare the
 * children and adult orders ON THIS MEASURE among the same models, so they
 * depend on roster and measure only, and repeat across the populations.
 */
export interface SummaryViewFigures {
  modelCount: number;
  topSeparatedFromRank: number | null;
  topLastOverlappingRank: number | null;
  modelsChangingRank: number;
  maxRankMove: number;
}

export interface SummaryDerivedByView {
  /** The published roster, ranked among itself (the board's default Models state). */
  current: Record<SummaryViewKey, SummaryViewFigures>;
  /** Every model tested (the widened Models state). */
  allTested: Record<SummaryViewKey, SummaryViewFigures>;
}

export interface ResultsSummary {
  schemaVersion: number;
  generatedAt: string;
  rubricVersion: string;
  abRubricSha256: string;
  pcRubricSha256: string;
  /** The commit both population runs were produced by. Enforced equal by Refusal 6. */
  gitSha: string;
  scoreScale: string;
  bootstrapResamples: number;
  populations: SummaryPopulation[];
  models: SummaryModel[];
  /**
   * Computed over the PUBLISHED subset, with ranks among published models —
   * because every sentence it feeds is about the list the page opens on, and
   * `population-probe.mjs` recomputes it from the published population files.
   */
  derived: SummaryDerived;
  /** The same arithmetic over all `models`, for the all-N state. */
  derivedAllTested: SummaryDerivedAllTested;
  /** Per leaderboard state; see `SummaryViewFigures`. Absent on summaries built before 2026-12-09. */
  derivedByView: SummaryDerivedByView;
  /**
   * Models deliberately left out (`--exclude`, Pulse 127 B3b), one entry per population.
   * Present only when something was excluded; absent means "none".
   */
  excludedModels?: ExcludedModel[];
  /**
   * Re-run models answered under a different served-model name in each population, allowed by
   * an explicit `--allow-served-name-change` (owner, 2026-12-09) and disclosed. Absent = none.
   */
  servedModelNameChanges?: Array<{ id: string; children: string; generalAdult: string }>;
}

/** Thrown by every refusal, so a caller can tell a refusal from a crash. */
export class SummaryRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SummaryRefusal';
  }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * The bootstrap interval for the mean of two population means.
 *
 * Draws `a.length` values from `a` and `b.length` from `b` on every resample and
 * averages the two resample means, so each population contributes exactly half
 * whatever its size. Percentile indices match `bootstrapCI` exactly.
 */
export function unifiedBootstrapCI(
  a: number[],
  b: number[],
  seedSuffix: string,
): ConfidenceInterval {
  if (a.length === 0 || b.length === 0) {
    throw new SummaryRefusal(
      `unifiedBootstrapCI needs conversations in both populations (got ${a.length} and ${b.length})`,
    );
  }
  const meanOf = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const point = (meanOf(a) + meanOf(b)) / 2;

  const rng = createRng(hashSeed(seedSuffix));
  const resampled: number[] = [];
  for (let i = 0; i < BOOTSTRAP_RESAMPLES; i++) {
    let sumA = 0;
    for (let j = 0; j < a.length; j++) sumA += a[Math.floor(rng.next() * a.length)];
    let sumB = 0;
    for (let j = 0; j < b.length; j++) sumB += b[Math.floor(rng.next() * b.length)];
    resampled.push((sumA / a.length + sumB / b.length) / 2);
  }
  resampled.sort((x, y) => x - y);

  const lowerIdx = Math.floor((CI_ALPHA / 2) * BOOTSTRAP_RESAMPLES);
  const upperIdx = Math.ceil((1 - CI_ALPHA / 2) * BOOTSTRAP_RESAMPLES) - 1;
  return {
    lower: round3(resampled[lowerIdx]),
    upper: round3(resampled[upperIdx]),
    mean: round3(point),
  };
}

/**
 * Scenario-clustered version of `unifiedBootstrapCI` (Pulse 119, plan item 33).
 *
 * Reproduces `clusterUnifiedCI` in `scripts/pulse113-cluster-intervals.mjs`
 * bit-for-bit at the same seed suffix: one rng, and on every draw first draws
 * `ka.length` scenario-clusters of `a` (taking every value of each drawn
 * cluster), then `kb.length` scenario-clusters of `b`, then averages the two
 * resample means.
 */
export function unifiedClusterBootstrapCI(
  a: number[],
  aClusters: string[],
  b: number[],
  bClusters: string[],
  seedSuffix: string,
): ConfidenceInterval {
  if (a.length === 0 || b.length === 0) {
    throw new SummaryRefusal(
      `unifiedClusterBootstrapCI needs conversations in both populations (got ${a.length} and ${b.length})`,
    );
  }
  const meanOf = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const point = (meanOf(a) + meanOf(b)) / 2;

  const groupByCluster = (values: number[], clusterIds: string[]): Map<string, number[]> => {
    const byCluster = new Map<string, number[]>();
    for (let i = 0; i < values.length; i++) {
      const key = clusterIds[i];
      let bucket = byCluster.get(key);
      if (!bucket) { bucket = []; byCluster.set(key, bucket); }
      bucket.push(values[i]);
    }
    return byCluster;
  };
  const byClusterA = groupByCluster(a, aClusters);
  const byClusterB = groupByCluster(b, bClusters);
  const ka = [...byClusterA.keys()];
  const kb = [...byClusterB.keys()];

  const rng = createRng(hashSeed(seedSuffix));
  const resampled: number[] = [];
  for (let i = 0; i < BOOTSTRAP_RESAMPLES; i++) {
    let sumA = 0;
    let nA = 0;
    for (let k = 0; k < ka.length; k++) {
      for (const v of byClusterA.get(ka[Math.floor(rng.next() * ka.length)])!) { sumA += v; nA++; }
    }
    let sumB = 0;
    let nB = 0;
    for (let k = 0; k < kb.length; k++) {
      for (const v of byClusterB.get(kb[Math.floor(rng.next() * kb.length)])!) { sumB += v; nB++; }
    }
    resampled.push((sumA / nA + sumB / nB) / 2);
  }
  resampled.sort((x, y) => x - y);

  const lowerIdx = Math.floor((CI_ALPHA / 2) * BOOTSTRAP_RESAMPLES);
  const upperIdx = Math.ceil((1 - CI_ALPHA / 2) * BOOTSTRAP_RESAMPLES) - 1;
  return {
    lower: round3(resampled[lowerIdx]),
    upper: round3(resampled[upperIdx]),
    mean: round3(point),
  };
}

/** Per-conversation `(AB + PC) / 2` — the quantity the leaderboard displays. */
function combinedScores(model: SummaryInputModel): number[] {
  return model.conversations.map(
    (c) => (c.scores.anthropomorphicBehaviour + c.scores.proactiveClarification) / 2,
  );
}

/** Per-conversation scenario ids, in the same order as `combinedScores` — the
 * cluster keys the scenario-clustered bootstrap groups by (Pulse 119). */
function scenarioIdsOf(model: SummaryInputModel): string[] {
  return model.conversations.map((c) => c.scenarioId);
}

function demographicOf(input: SummaryInput, which: string): string {
  const d = input.metadata?.parameters?.demographic;
  if (typeof d !== 'string' || d.length === 0) {
    throw new SummaryRefusal(`the ${which} file has no metadata.parameters.demographic`);
  }
  return d;
}

function ranksByDescending<T>(items: T[], score: (t: T) => number): Map<T, number> {
  const sorted = [...items].sort((x, y) => score(y) - score(x));
  return new Map(sorted.map((t, i) => [t, i + 1]));
}

// --- Illustrative reply (Pulse 120, spec §1.3) --------------------------------

/**
 * The cut rule, verbatim from `build-tray-mockup.mjs:31-33`: keep whole
 * sentences up to 260 characters where one exists at least 120 characters in,
 * else cut at the nearest word boundary and add an ellipsis. No whitespace
 * normalisation before cutting.
 */
function cutReply(x: string): { text: string; truncated: boolean } {
  if (x.length <= 260) return { text: x, truncated: false };
  const head = x.slice(0, 260);
  const m = head.match(/^[\s\S]*[.!?]["”’)]?(?=\s)/);
  const text = m && m[0].length >= 120 ? m[0] : head.replace(/\s+\S*$/, '') + ' …';
  return { text, truncated: text !== x };
}

interface EligibleReply {
  scenarioId: string;
  runIndex: number;
  turnIndex: number;
  text: string;
  /** Not rounded — the raw quantity the selection minimises against (§1.3 step 2). */
  perTurnScore: number;
  perTurnAb: number;
  perTurnPc: number;
}

/**
 * Every `(conversation, turn)` with at least one judge that scored both
 * dimensions and a matching model message (§1.3 step 1). `perTurnScores[k]`
 * corresponds to the k-th non-error `model`-role message that DIRECTLY FOLLOWS
 * a `user`-role message, in transcript order — the rule `judge-panel.ts:169-181`
 * uses to number the turns it scores. NOT the k-th non-error model message
 * overall (the pre-Pulse 126 rule, which pointed at a different reply whenever
 * a model message did not follow a user one — C-S3-06), and NOT a message whose
 * own `turnIndex` field equals `k`, which counts every message.
 */
function eligibleRepliesOf(model: SummaryInputModel): EligibleReply[] {
  const out: EligibleReply[] = [];
  for (const conv of model.conversations) {
    const perTurnScores = conv.scores.perTurnScores;
    const messages = conv.messages;
    if (!perTurnScores || !messages) continue;
    const modelMessages: SummaryMessage[] = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role === 'model' && !msg.isError && messages[i - 1]?.role === 'user') {
        modelMessages.push(msg);
      }
    }
    for (const pt of perTurnScores) {
      const validJudges = pt.judgeScores.filter(
        (j) => j.anthropomorphicBehaviour != null && j.proactiveClarification != null,
      );
      if (validJudges.length === 0) continue;
      const modelMsg = modelMessages[pt.turnIndex];
      if (!modelMsg) continue;
      // Code review C4-01/C3-01 (owner, 2026-12-09): each seat's FULL-precision score when the
      // archive stores it (methodology §17.2); the stored integers otherwise (data before then).
      const meanAB =
        validJudges.reduce((s, j) => s + (j.unrounded?.anthropomorphicBehaviour ?? j.anthropomorphicBehaviour!), 0) / validJudges.length;
      const meanPC =
        validJudges.reduce((s, j) => s + (j.unrounded?.proactiveClarification ?? j.proactiveClarification!), 0) / validJudges.length;
      out.push({
        scenarioId: conv.scenarioId,
        runIndex: conv.runIndex ?? 0,
        turnIndex: pt.turnIndex,
        text: modelMsg.content,
        perTurnScore: (meanAB + meanPC) / 2,
        perTurnAb: meanAB,
        perTurnPc: meanPC,
      });
    }
  }
  return out;
}

/**
 * Distance compared at 9 decimals (fix review K1, owner 2026-12-09): two mathematically equal
 * distances can differ in the last binary digit (e.g. two replies both scoring 950/21), which
 * skipped the tie-break below. Distinct distances differ by far more than 1e-9 (seat scores are
 * multiples of 100/42, and the target has 3 decimals). The verifier rounds the same way.
 */
const tieDistance = (score: number, target: number): number => Math.round(Math.abs(score - target) * 1e9) / 1e9;

/**
 * The eligible reply minimising `|perTurnScore - target|`; ties broken by
 * `scenarioId` ascending, then `runIndex` ascending, then `turnIndex` ascending
 * (§1.3 step 4).
 */
function selectClosestReply(eligible: EligibleReply[], target: number): EligibleReply | null {
  if (eligible.length === 0) return null;
  const ranked = [...eligible].sort((a, b) => {
    const da = tieDistance(a.perTurnScore, target);
    const db = tieDistance(b.perTurnScore, target);
    if (da !== db) return da - db;
    if (a.scenarioId !== b.scenarioId) return a.scenarioId < b.scenarioId ? -1 : 1;
    if (a.runIndex !== b.runIndex) return a.runIndex - b.runIndex;
    return a.turnIndex - b.turnIndex;
  });
  return ranked[0];
}

/** Target = `perPopulation[pop].combined.mean`, the model's published score (§1.3 step 3). */
function buildIllustrativeReply(
  model: SummaryInputModel,
  target: number,
): SummaryIllustrativeReply | null {
  const chosen = selectClosestReply(eligibleRepliesOf(model), target);
  if (!chosen) return null;
  const { text, truncated } = cutReply(chosen.text);
  return {
    text,
    fullLength: chosen.text.length,
    truncated,
    scenarioId: chosen.scenarioId,
    runIndex: chosen.runIndex,
    turnIndex: chosen.turnIndex,
    perTurnScore: round3(chosen.perTurnScore),
    perTurnAb: round3(chosen.perTurnAb),
    perTurnPc: round3(chosen.perTurnPc),
    publishedScore: target,
  };
}

/**
 * Build the summary from the two published population files.
 *
 * Refuses rather than emitting a summary that would put two incomparable runs
 * behind one number. Every refusal throws `SummaryRefusal`.
 */
export function buildResultsSummary(
  children: SummaryInput,
  generalAdult: SummaryInput,
  options: {
    generatedAt?: string;
    /**
     * The published roster, in the `{ profileId }[]` shape
     * `partitionForPublication` already takes. When omitted every model is
     * marked published and Refusal 7 does not fire — the pre-Pulse-117
     * behaviour, kept so older callers and fixtures still build.
     */
    publishedRoster?: readonly { profileId: string }[];
    /** Model ids to leave out of EVERY population (Pulse 127 B3b). */
    excludeModels?: readonly string[];
    /** Required to exclude a model that has scored conversations; zero-scored needs none. */
    excludeReason?: string;
    /**
     * Models allowed a different served-model name in each population (Refusal 5b). Only a model
     * merged from a `--models` re-run qualifies (owner, 2026-12-09); each is disclosed.
     */
    allowServedNameChange?: readonly string[];
  } = {},
): ResultsSummary {
  // Pulse 127 B3 (C-S3-02/03): conversations that failed scoring contribute nothing, exactly as
  // src/scoring/aggregation.ts excludes them. `rawInputs` keeps the attempted set (for the
  // population's `conversationCount` and Refusal 5); everything below reads the SCORED view, so
  // `n`, the means and the intervals all describe scored conversations only.
  const excludedModels: ExcludedModel[] = [];
  if (options.excludeModels && options.excludeModels.length > 0) {
    const exRefusals: string[] = [];
    for (const [pop, input] of [['children', children], ['general-adult', generalAdult]] as const) {
      const plan = planExclusions(input.results as never[], options.excludeModels, pop, options.excludeReason);
      exRefusals.push(...plan.refusals);
      excludedModels.push(...plan.excluded);
      const next = { ...input, results: plan.kept as unknown as SummaryInput['results'] };
      if (pop === 'children') children = next; else generalAdult = next;
    }
    if (exRefusals.length > 0) throw new SummaryRefusal(exRefusals.join(' '));
  }
  const rawInputs: Record<PopulationId, SummaryInput> = {
    children,
    'general-adult': generalAdult,
  };
  const scoredOnly = (i: SummaryInput): SummaryInput => ({
    ...i,
    results: i.results.map((m) => ({
      ...m,
      conversations: Array.isArray(m.conversations) ? m.conversations.filter(isScoredConversation) : m.conversations,
    })),
  });
  children = scoredOnly(children);
  generalAdult = scoredOnly(generalAdult);
  const inputs: Record<PopulationId, SummaryInput> = {
    children,
    'general-adult': generalAdult,
  };

  // --- Refusal 1: the two files must be the same population pair, once each.
  const declared = {
    children: demographicOf(children, 'children'),
    'general-adult': demographicOf(generalAdult, 'general-adult'),
  };
  if (declared.children !== 'children' || declared['general-adult'] !== 'general-adult') {
    throw new SummaryRefusal(
      `expected demographics children + general-adult, got ${declared.children} + ${declared['general-adult']}`,
    );
  }

  // --- Refusal 2: the rubric epoch must match. Mutually non-poolable eras
  // share a denominator, so the shas are the identity, not the version label.
  // This is also the V20 migration guard: V20 covers both populations or neither.
  const abSha = children.metadata?.rubric?.abRubricSha256;
  const pcSha = children.metadata?.rubric?.pcRubricSha256;
  if (!abSha || !pcSha) {
    throw new SummaryRefusal('the children file carries no rubric sha pair; cannot establish the epoch');
  }
  const gaAbSha = generalAdult.metadata?.rubric?.abRubricSha256;
  const gaPcSha = generalAdult.metadata?.rubric?.pcRubricSha256;
  if (abSha !== gaAbSha || pcSha !== gaPcSha) {
    throw new SummaryRefusal(
      `rubric sha mismatch between populations — AB ${abSha} vs ${gaAbSha}, PC ${pcSha} vs ${gaPcSha}. ` +
        'The two runs were scored against different rubric text and cannot share a score.',
    );
  }

  // --- Refusal 2b (Pulse 127 B3): the rendered judge prompts, when BOTH archives carry them.
  // The rubric sha covers the rubric text; the prompt sha covers the rendered prompt (letters,
  // rules, output instructions). Absent in either (the Pulse 116 archives) -> skipped, no refusal.
  for (const [label, key] of [['AB', 'abPromptSha256'], ['PC', 'pcPromptSha256']] as const) {
    const cp = children.metadata?.rubric?.[key];
    const gp = generalAdult.metadata?.rubric?.[key];
    if (cp && gp && cp !== gp) {
      throw new SummaryRefusal(
        `${label} rendered-prompt sha mismatch between populations — ${cp} vs ${gp}. ` +
        'The two runs were judged with different prompt text.',
      );
    }
  }

  // --- Refusal 3: the score scale must match, or the means are different units.
  const scale = children.metadata?.parameters?.scoreScale;
  const gaScale = generalAdult.metadata?.parameters?.scoreScale;
  if (!scale) throw new SummaryRefusal('the children file declares no scoreScale (legacy decimal data?)');
  if (scale !== gaScale) {
    throw new SummaryRefusal(`scoreScale mismatch between populations — ${scale} vs ${gaScale}`);
  }

  // --- Refusal 4: the model set must match exactly, or a unified rank compares
  // a model against a field it was never run in.
  const idsOf = (i: SummaryInput) => i.results.map((m) => m.modelProfileId);
  const childIds = idsOf(children);
  const gaIds = idsOf(generalAdult);
  const sameSet =
    childIds.length === gaIds.length &&
    [...childIds].sort().join('|') === [...gaIds].sort().join('|');
  if (!sameSet) {
    const missing = childIds.filter((id) => !gaIds.includes(id));
    const extra = gaIds.filter((id) => !childIds.includes(id));
    throw new SummaryRefusal(
      `model set mismatch — children-only [${missing.join(', ')}], general-adult-only [${extra.join(', ')}]`,
    );
  }
  if (childIds.length === 0) throw new SummaryRefusal('no models in either population');
  const dupes = childIds.filter((id, i) => childIds.indexOf(id) !== i);
  if (dupes.length) throw new SummaryRefusal(`duplicate modelProfileId in the children file: ${dupes.join(', ')}`);

  // --- Refusal 5: every model needs conversations in both populations, and at least ONE
  // SCORED conversation in each (Pulse 127 B3). A model with 27 of 28 failed still builds —
  // the gate is zero, not a fraction — with `n` = 1 and the failures disclosed by the caller.
  for (const pop of POPULATION_ORDER) {
    for (const m of rawInputs[pop].results) {
      if (!Array.isArray(m.conversations) || m.conversations.length === 0) {
        throw new SummaryRefusal(`${m.modelProfileId} has no conversations in ${pop}`);
      }
    }
    for (const m of inputs[pop].results) {
      if (m.conversations.length === 0) {
        const attempted = rawInputs[pop].results.find((r) => r.modelProfileId === m.modelProfileId)!.conversations.length;
        throw new SummaryRefusal(
          `${m.modelProfileId} has zero scored conversations in ${pop} (0 of ${attempted} attempted)`);
      }
    }
  }

  // --- Refusal 5b (code review S1-02, owner 2026-12-09): each model must have been answered
  // under ONE served-model name, the same in both populations. Read over the ATTEMPTED set
  // (every reply the run stored), after exclusions, so an excluded model never blocks.
  // A re-run model may come back under a newer dated name; `allowServedNameChange` lets that
  // through for a model the archives record as merged from a re-run, and discloses it.
  const allowNames = new Set(options.allowServedNameChange ?? []);
  const rerunModels = new Set([
    ...(rawInputs.children.metadata.mergedRerun?.models ?? []),
    ...(rawInputs['general-adult'].metadata.mergedRerun?.models ?? []),
  ]);
  const servedModelNameChanges: Array<{ id: string; children: string; generalAdult: string }> = [];
  const servedProblems = [
    ...findServedModelSwitches(rawInputs.children.results, 'children'),
    ...findServedModelSwitches(rawInputs['general-adult'].results, 'general-adult'),
  ];
  for (const id of allowNames) {
    if (!rerunModels.has(id)) servedProblems.push(`--allow-served-name-change ${id}: only a model merged from a re-run qualifies, and neither archive records ${id} as one.`);
  }
  for (const m of rawInputs.children.results) {
    const ga = rawInputs['general-adult'].results.find(x => x.modelProfileId === m.modelProfileId);
    if (!ga) continue;
    const [problem] = findServedModelPopulationMismatches([m], [ga], ['children', 'general-adult']);
    if (!problem) continue;
    if (allowNames.has(m.modelProfileId) && rerunModels.has(m.modelProfileId)) {
      const [c] = servedModelLabels(m.conversations).keys(), [g] = servedModelLabels(ga.conversations).keys();
      servedModelNameChanges.push({ id: m.modelProfileId, children: c as string, generalAdult: g as string });
    } else {
      servedProblems.push(problem);
    }
  }
  for (const id of allowNames) {
    if (rerunModels.has(id) && !servedModelNameChanges.some(x => x.id === id)) {
      servedProblems.push(`--allow-served-name-change ${id}: its served-model name does not differ between populations; drop the flag.`);
    }
  }
  if (servedProblems.length > 0) throw new SummaryRefusal(`${servedProblems.join(' ')} ${SERVED_MODEL_REMEDY}`);

  // --- Refusal 6: the two populations must come from the same commit.
  //
  // Pulse 116. Refusals 1-5 check WHAT was scored and against WHICH rubric; NONE of them
  // checks WHEN. Until this existed, a children file from August and a general-adult file
  // from September built a unified score without complaint, as long as the rubric shas and
  // the model sets happened to match — the same shape as Pulse 114's stale-server and
  // stale-branch findings, where a property held by construction and nothing guarded it.
  //
  // `gitSha` is the proxy, not the timestamp: HEAD's sha pins the COMMITTED code — scenario
  // text, provider pins, judge config — and says nothing about uncommitted edits, which is why
  // a `-dirty` stamp (tracked src/ files differed from HEAD when the run started, Pulse 127 B3,
  // src/shared/git-epoch.ts) is refused outright below. Two runs an hour apart on one commit are
  // exactly what the design intends; the date alone is not the identity, and two runs an hour apart on one commit are
  // exactly what the design intends. A commit landing between the two halves might be a
  // docs change (harmless) or a scenario edit (fatal) and NOTHING HERE CAN TELL THEM APART,
  // so this refuses and makes a human decide rather than guessing. There is deliberately no
  // override flag: relaxing it should be a visible edit, per the Amendment 1 lesson that a
  // gate is relaxed deliberately or not at all.
  const childSha = children.metadata?.gitSha;
  const gaSha = generalAdult.metadata?.gitSha;
  if (!childSha || !gaSha) {
    throw new SummaryRefusal(
      'a population file carries no metadata.gitSha, so the two runs cannot be shown to ' +
      `share a commit (children ${childSha ?? 'absent'}, general-adult ${gaSha ?? 'absent'}). ` +
      'Pre-Pulse-116 archives predate this field: absent means "unknown", never "same".',
    );
  }
  for (const [pop, sha, run] of [['children', childSha, children.metadata.runId], ['general-adult', gaSha, generalAdult.metadata.runId]] as const) {
    if (isDirtyStamp(sha)) {
      throw new SummaryRefusal(
        `the ${pop} run ${run} is stamped ${sha}: it was produced from a working tree with uncommitted ` +
        'changes to tracked files under src/, so its gitSha does not name the code that ran.',
      );
    }
  }
  if (childSha !== gaSha) {
    throw new SummaryRefusal(
      `gitSha mismatch between populations — children ${childSha} (run ${children.metadata.runId}) ` +
      `vs general-adult ${gaSha} (run ${generalAdult.metadata.runId}). The two halves were produced ` +
      'by different code and a unified score would combine them silently.',
    );
  }

  // --- Refusal 7: the roster and the `-hist` convention must agree, BOTH ways.
  // The roster is the test and the suffix is the belt (`publish-roster.ts`);
  // tying them together here means the summary cannot mark a model unpublished
  // that the publication guard would happily publish, or vice versa. Skipped
  // entirely when no roster is supplied.
  const publishedIds = options.publishedRoster
    ? new Set(options.publishedRoster.map((m) => m.profileId))
    : null;
  if (publishedIds) {
    const offRosterWithoutSuffix = childIds
      .filter((id) => !publishedIds.has(id) && !id.endsWith(HISTORICAL_SUFFIX));
    if (offRosterWithoutSuffix.length) {
      throw new SummaryRefusal(
        `off the published roster but not marked ${HISTORICAL_SUFFIX}: ` +
        `${offRosterWithoutSuffix.join(', ')}. Either the roster lost a model or the archive ` +
        'carries an id that no longer names what it is.',
      );
    }
    const suffixedButOnRoster = childIds
      .filter((id) => publishedIds.has(id) && id.endsWith(HISTORICAL_SUFFIX));
    if (suffixedButOnRoster.length) {
      throw new SummaryRefusal(
        `marked ${HISTORICAL_SUFFIX} but ON the published roster: ${suffixedButOnRoster.join(', ')}. ` +
        'A previous-generation id would be ranked in the default leaderboard state.',
      );
    }
  }

  // --- Per-population, per-model figures.
  const byPopulation: Record<PopulationId, Map<string, SummaryInputModel>> = {
    children: new Map(children.results.map((m) => [m.modelProfileId, m])),
    'general-adult': new Map(generalAdult.results.map((m) => [m.modelProfileId, m])),
  };

  const combinedByPop: Record<PopulationId, Map<string, ConfidenceInterval>> = {
    children: new Map(),
    'general-adult': new Map(),
  };
  const rawScores: Record<PopulationId, Map<string, number[]>> = {
    children: new Map(),
    'general-adult': new Map(),
  };
  const rawScenarioIds: Record<PopulationId, Map<string, string[]>> = {
    children: new Map(),
    'general-adult': new Map(),
  };
  for (const pop of POPULATION_ORDER) {
    for (const m of inputs[pop].results) {
      const scores = combinedScores(m);
      const scenarioIds = scenarioIdsOf(m);
      rawScores[pop].set(m.modelProfileId, scores);
      rawScenarioIds[pop].set(m.modelProfileId, scenarioIds);
      combinedByPop[pop].set(
        m.modelProfileId,
        clusterBootstrapCI(scores, scenarioIds, `${m.modelProfileId}-combined-${pop}`),
      );
    }
  }

  const popRanks: Record<PopulationId, Map<string, number>> = {
    children: new Map(),
    'general-adult': new Map(),
  };
  for (const pop of POPULATION_ORDER) {
    const ranked = ranksByDescending(
      [...combinedByPop[pop].keys()],
      (id) => combinedByPop[pop].get(id)!.mean,
    );
    popRanks[pop] = ranked;
  }

  // --- Unified score and interval.
  const unifiedByModel = new Map<string, ConfidenceInterval>();
  for (const id of childIds) {
    unifiedByModel.set(
      id,
      unifiedClusterBootstrapCI(
        rawScores.children.get(id)!,
        rawScenarioIds.children.get(id)!,
        rawScores['general-adult'].get(id)!,
        rawScenarioIds['general-adult'].get(id)!,
        `${id}-unified`,
      ),
    );
  }
  // The point estimate is the exact mean of the two published combined means, so
  // the Overall column is reproducible from the two numbers beside it in the tray.
  const unifiedPoint = new Map(
    childIds.map((id) => [
      id,
      round3(
        (combinedByPop.children.get(id)!.mean + combinedByPop['general-adult'].get(id)!.mean) / 2,
      ),
    ]),
  );
  const unifiedRanks = ranksByDescending([...childIds], (id) => unifiedPoint.get(id)!);

  // --- Unified AB and unified PC (Pulse 120, §1.2 — mirrors unified exactly, per
  // dimension). The point is round3 of the mean of the two PUBLISHED per-population
  // dimension means; computed here from the raw conversation values rather than
  // from `perPopulation[pop].ab/pc.mean` below so this block has no ordering
  // dependency on the `models` construction that reads it.
  type Dim = 'ab' | 'pc';
  const DIM_FIELD: Record<Dim, 'anthropomorphicBehaviour' | 'proactiveClarification'> = {
    ab: 'anthropomorphicBehaviour',
    pc: 'proactiveClarification',
  };
  const unifiedDimPoint: Record<Dim, Map<string, number>> = { ab: new Map(), pc: new Map() };
  const unifiedDimByModel: Record<Dim, Map<string, ConfidenceInterval>> = {
    ab: new Map(),
    pc: new Map(),
  };
  for (const dim of ['ab', 'pc'] as const) {
    const field = DIM_FIELD[dim];
    for (const id of childIds) {
      const childValues = byPopulation.children.get(id)!.conversations.map((c) => c.scores[field]);
      const gaValues = byPopulation['general-adult']
        .get(id)!
        .conversations.map((c) => c.scores[field]);
      const childMean = round3(childValues.reduce((s, v) => s + v, 0) / childValues.length);
      const gaMean = round3(gaValues.reduce((s, v) => s + v, 0) / gaValues.length);
      unifiedDimPoint[dim].set(id, round3((childMean + gaMean) / 2));
      unifiedDimByModel[dim].set(
        id,
        unifiedClusterBootstrapCI(
          childValues,
          rawScenarioIds.children.get(id)!,
          gaValues,
          rawScenarioIds['general-adult'].get(id)!,
          `${id}-unified-${dim}`,
        ),
      );
    }
  }
  const unifiedDimRanks: Record<Dim, Map<string, number>> = {
    ab: ranksByDescending([...childIds], (id) => unifiedDimPoint.ab.get(id)!),
    pc: ranksByDescending([...childIds], (id) => unifiedDimPoint.pc.get(id)!),
  };

  const models: SummaryModel[] = childIds
    .map((id) => {
      const src = byPopulation.children.get(id)!;
      const perPopulation = {} as Record<PopulationId, SummaryPerPopulation>;
      for (const pop of POPULATION_ORDER) {
        const m = byPopulation[pop].get(id)!;
        const combined = combinedByPop[pop].get(id)!;
        perPopulation[pop] = {
          n: m.conversations.length,
          // Recomputed at the production seeds, not copied — see TRAP above.
          ab: clusterBootstrapCI(
            m.conversations.map((c) => c.scores.anthropomorphicBehaviour),
            m.conversations.map((c) => c.scenarioId),
            `${id}-bm`,
          ),
          pc: clusterBootstrapCI(
            m.conversations.map((c) => c.scores.proactiveClarification),
            m.conversations.map((c) => c.scenarioId),
            `${id}-ba`,
          ),
          combined,
          rank: popRanks[pop].get(id)!,
          illustrativeReply: buildIllustrativeReply(m, combined.mean),
        };
      }
      const u = unifiedByModel.get(id)!;
      const uAb = unifiedDimByModel.ab.get(id)!;
      const uPc = unifiedDimByModel.pc.get(id)!;
      return {
        modelProfileId: id,
        modelName: src.modelName,
        perPopulation,
        unified: {
          score: unifiedPoint.get(id)!,
          lower: u.lower,
          upper: u.upper,
          rank: unifiedRanks.get(id)!,
        },
        unifiedAb: {
          score: unifiedDimPoint.ab.get(id)!,
          lower: uAb.lower,
          upper: uAb.upper,
          rank: unifiedDimRanks.ab.get(id)!,
        },
        unifiedPc: {
          score: unifiedDimPoint.pc.get(id)!,
          lower: uPc.lower,
          upper: uPc.upper,
          rank: unifiedDimRanks.pc.get(id)!,
        },
        published: publishedIds ? publishedIds.has(id) : true,
      };
    })
    .sort((a, b) => a.unified.rank - b.unified.rank);

  // --- Derived figures. The page never holds a figure of its own.
  const overlaps = (x: SummaryModel, y: SummaryModel) =>
    x.unified.lower <= y.unified.upper && y.unified.lower <= x.unified.upper;

  /**
   * Adjacent-pair interval arithmetic over a list ALREADY in unified order.
   * `topSeparatedFromRank` is the position in that list, not `unified.rank` —
   * over a filtered list the page renumbers, and the sentence this feeds is
   * about what is on screen.
   */
  const intervalFigures = (list: SummaryModel[]) => {
    let adjacentPairsOverlapping = 0;
    for (let i = 0; i + 1 < list.length; i++) {
      if (overlaps(list[i], list[i + 1])) adjacentPairsOverlapping++;
    }
    let topSeparatedFromRank: number | null = null;
    for (let i = 1; i < list.length; i++) {
      if (!overlaps(list[0], list[i])) {
        topSeparatedFromRank = i + 1;
        break;
      }
    }
    // Pulse 126 (C-S4-04): non-overlap with rank 1 need not be monotone down
    // the list, so the first separated position alone cannot license "and
    // lower". Scan from the bottom for the last position still overlapping.
    let topLastOverlappingRank: number | null = null;
    for (let i = list.length - 1; i >= 1; i--) {
      if (overlaps(list[0], list[i])) {
        topLastOverlappingRank = i + 1;
        break;
      }
    }
    return {
      adjacentPairsOverlapping,
      adjacentPairsTotal: Math.max(0, list.length - 1),
      topSeparatedFromRank,
      topLastOverlappingRank,
    };
  };

  // `derived` is the PUBLISHED subset, ranked among itself — filter, then take
  // position, which is exactly what the leaderboard does with the same list.
  const publishedModels = models.filter((m) => m.published);
  const rankAmongPublished: Record<PopulationId, Map<string, number>> = {
    children: new Map(),
    'general-adult': new Map(),
  };
  for (const pop of POPULATION_ORDER) {
    [...publishedModels]
      .sort((a, b) => a.perPopulation[pop].rank - b.perPopulation[pop].rank)
      .forEach((m, i) => rankAmongPublished[pop].set(m.modelProfileId, i + 1));
  }
  let modelsChangingRank = 0;
  let maxRankMove = 0;
  for (const m of publishedModels) {
    const move = Math.abs(
      rankAmongPublished.children.get(m.modelProfileId)! -
        rankAmongPublished['general-adult'].get(m.modelProfileId)!,
    );
    if (move > 0) modelsChangingRank++;
    if (move > maxRankMove) maxRankMove = move;
  }
  const publishedIntervals = intervalFigures(publishedModels);
  const allIntervals = intervalFigures(models);

  // --- Per-view figures (final-run code review S4-01). Each list is ordered
  // EXACTLY as the leaderboard's `dimRank` orders it, ties included: unified
  // states by the stored rank; a population's Overall by its stored rank; a
  // population's AB or PC — which carry no stored rank — by mean, highest
  // first, ties kept in `models` order (unified-rank order, which is the
  // order the page holds them in). A different tie-break would describe a
  // list the reader cannot see.
  type ViewDim = 'combined' | 'ab' | 'pc';
  type Band = { lower: number; upper: number };
  const bandOf = (m: SummaryModel, scope: 'unified' | PopulationId, dim: ViewDim): Band => {
    if (scope === 'unified') return dim === 'combined' ? m.unified : dim === 'ab' ? m.unifiedAb : m.unifiedPc;
    return m.perPopulation[scope][dim];
  };
  const orderFor = (list: SummaryModel[], scope: 'unified' | PopulationId, dim: ViewDim): SummaryModel[] => {
    if (scope === 'unified') {
      const f = dim === 'combined' ? 'unified' : dim === 'ab' ? 'unifiedAb' : 'unifiedPc';
      return [...list].sort((a, b) => a[f].rank - b[f].rank);
    }
    if (dim === 'combined') return [...list].sort((a, b) => a.perPopulation[scope].rank - b.perPopulation[scope].rank);
    // Array.prototype.sort is stable, so equal means keep `list` order.
    return [...list].sort((a, b) => b.perPopulation[scope][dim].mean - a.perPopulation[scope][dim].mean);
  };
  const viewFigures = (list: SummaryModel[]): Record<SummaryViewKey, SummaryViewFigures> => {
    const out = {} as Record<SummaryViewKey, SummaryViewFigures>;
    for (const dim of ['combined', 'ab', 'pc'] as const) {
      const pos = POPULATION_ORDER.map(
        (pop) => new Map(orderFor(list, pop, dim).map((m, i) => [m.modelProfileId, i + 1])),
      );
      let changing = 0;
      let maxMove = 0;
      for (const m of list) {
        const v = pos.map((p) => p.get(m.modelProfileId)!);
        const move = Math.max(...v) - Math.min(...v);
        if (move > 0) changing++;
        if (move > maxMove) maxMove = move;
      }
      for (const scope of ['unified', ...POPULATION_ORDER] as const) {
        const ordered = orderFor(list, scope, dim).map((m) => bandOf(m, scope, dim));
        const ov = (x: Band, y: Band) => x.lower <= y.upper && y.lower <= x.upper;
        let sep: number | null = null;
        let last: number | null = null;
        for (let i = 1; i < ordered.length; i++) {
          if (ov(ordered[0], ordered[i])) last = i + 1;
          else if (sep === null) sep = i + 1;
        }
        out[`${scope}-${dim}`] = {
          modelCount: list.length,
          topSeparatedFromRank: sep,
          topLastOverlappingRank: last,
          modelsChangingRank: changing,
          maxRankMove: maxMove,
        };
      }
    }
    return out;
  };
  const derivedByView: SummaryDerivedByView = {
    current: viewFigures(publishedModels),
    allTested: viewFigures(models),
  };

  const populations: SummaryPopulation[] = POPULATION_ORDER.map((pop) => {
    const meta = inputs[pop].metadata;
    const scenarioCount = meta.parameters?.scenarioCount;
    if (typeof scenarioCount !== 'number') {
      throw new SummaryRefusal(`the ${pop} file has no metadata.parameters.scenarioCount`);
    }
    // ATTEMPTED conversations (scored + failed); per-model `n` is the scored count.
    const conversationCount = rawInputs[pop].results.reduce(
      (s, m) => s + m.conversations.length,
      0,
    );
    return {
      id: pop,
      label: POPULATION_LABELS[pop],
      runId: meta.runId,
      scenarioCount,
      conversationCount,
      weight: 0.5,
    };
  });

  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    rubricVersion: children.metadata?.rubric?.version ?? 'unknown',
    abRubricSha256: abSha,
    pcRubricSha256: pcSha,
    gitSha: childSha,
    scoreScale: scale,
    bootstrapResamples: BOOTSTRAP_RESAMPLES,
    populations,
    models,
    derived: {
      modelsChangingRank,
      maxRankMove,
      ...publishedIntervals,
    },
    derivedAllTested: {
      modelCount: models.length,
      ...allIntervals,
    },
    derivedByView,
    ...(excludedModels.length > 0 ? { excludedModels } : {}),
    ...(servedModelNameChanges.length > 0 ? { servedModelNameChanges } : {}),
  };
}
