// ============================================================================
// AI Pulse — Publication Gate (Pulse 86)
// ============================================================================
//
// Whether a finished run may overwrite the published dashboard (root
// results.json, and index.html on a live run).
//
// Pure and separate from pipeline.ts so the decision is unit-testable: main()
// self-executes on import, so anything left inline there can only be exercised
// by running the whole pipeline — and the case that matters most here is a run
// where *everything failed*, which is precisely the run you cannot conjure on
// demand. That case shipped unguarded once: a live run with
// failedScoringCount 510 of 510 published an empty dataset over the dashboard
// and exited 0. See docs/continuity/CONTINUITY-Pulse86.md §6.

import { findOffPinReplies, findServedModelSwitches, SERVED_MODEL_REMEDY, type OffPinReply } from './generation-integrity';

export type PublishRefusal = 'not-requested' | 'interrupted' | 'nothing-scored';

/**
 * A SIGINT only makes the run "interrupted" if it left conversations unfinished. Ctrl-C
 * after every scheduled conversation was dispatched and completed loses nothing, and
 * flagging it blocked a complete run's publication (Pulse 127 B3b).
 */
export function wasInterrupted(shutdownRequested: boolean, completedCount: number, scheduledCount: number): boolean {
  return shutdownRequested && completedCount < scheduledCount;
}

export interface PublishDecision {
  /** True only if the dashboard should actually be overwritten. */
  publish: boolean;
  /** Why not, when `publish` is false. */
  reason?: PublishRefusal;
  /** Conversations that produced a usable score. */
  scoredCount: number;
}

export interface PublishGateInput {
  /** Did the operator pass --publish? Publication is opt-in. */
  requested: boolean;
  /**
   * Pulse 127 B3: counts of the PUBLISHED set (after the roster filter), not of the run.
   * A run whose whole roster arm failed but whose historical arm scored used to pass.
   */
  totalConversations: number;
  failedScoringCount: number;
  /** Pulse 127 B3 (C-S1-04): the run was stopped by SIGINT; its set is partial. */
  interrupted?: boolean;
}

/**
 * Decide whether to publish.
 *
 * Two independent reasons to refuse, checked in this order:
 *   1. `--publish` was not passed. The default is to archive only.
 *   2. Nothing scored. Publishing would replace real data with an empty set.
 *
 * Order matters for the message the operator sees, not for the outcome: a run
 * that scored nothing and did not ask to publish is simply "not requested".
 *
 * Deliberately NOT gated on a *fraction* of the run scoring. Zero is the only
 * threshold the project has evidence for — observed runs sit at 476/476,
 * 510/510 and 0/510, which is no distribution to set a percentage bar against.
 * Picking one anyway would repeat the Pulse 83 error of setting a bar beneath
 * its own noise floor. Measure `failedScoringCount` across stored runs first.
 */
export function decidePublication(input: PublishGateInput): PublishDecision {
  const scoredCount = input.totalConversations - input.failedScoringCount;

  if (!input.requested) {
    return { publish: false, reason: 'not-requested', scoredCount };
  }
  if (input.interrupted) {
    return { publish: false, reason: 'interrupted', scoredCount };
  }
  if (scoredCount <= 0) {
    return { publish: false, reason: 'nothing-scored', scoredCount };
  }
  return { publish: true, scoredCount };
}

// --- Pulse 127 B3: checks over the published models themselves -----------------------

/** Structural subset of a model's result that the checks below read. */
export interface PublishableModel {
  modelProfileId: string;
  conversations: ReadonlyArray<{
    conversationId: string;
    /** The cell a conversation fills (C3-09); absent in some test fixtures. */
    scenarioId?: string;
    runIndex?: number;
    scores: { scoringFailed?: boolean; anthropomorphicBehaviour: number; proactiveClarification: number };
    messages?: ReadonlyArray<{
      role: string;
      turnIndex?: number;
      isError?: boolean;
      apiMetadata?: { servingProvider?: string; providerPin?: string; modelVersion?: string };
    }>;
  }>;
}

/**
 * A conversation that contributes to a score. Mirrors src/scoring/aggregation.ts: not
 * `scoringFailed`, and no -1 sentinel. (aggregation filters AB and PC separately; the
 * combined score the dashboard ranks on needs both, so both must be present.)
 */
export function isScoredConversation(c: Pick<PublishableModel['conversations'][number], 'scores'>): boolean {
  return !c.scores.scoringFailed &&
    c.scores.anthropomorphicBehaviour >= 0 &&
    c.scores.proactiveClarification >= 0;
}

export interface PublishedCounts {
  modelProfileId: string;
  attempted: number;
  scored: number;
  failed: number;
}

export function countPublished(models: readonly PublishableModel[]): PublishedCounts[] {
  return models.map(m => {
    const scored = m.conversations.filter(isScoredConversation).length;
    return {
      modelProfileId: m.modelProfileId,
      attempted: m.conversations.length,
      scored,
      failed: m.conversations.length - scored,
    };
  });
}

/** A model deliberately left out of a publication (Pulse 127 B3b), disclosed in metadata/summary. */
export interface ExcludedModel {
  id: string;
  population: string;
  /** 'zero-scored' when it had no scored conversation; otherwise the operator's `--exclude-reason`. */
  reason: string;
  scoredConversations: number;
  attemptedConversations: number;
}

/**
 * Split `models` by an `--exclude` list. Refuses an id that is not in `models`, and refuses
 * excluding a model that HAS scored conversations unless `reason` is given — so the flag cannot
 * quietly drop a scored model. A zero-scored model is recorded with reason 'zero-scored'.
 */
export function planExclusions<T extends PublishableModel>(
  models: readonly T[],
  excludeIds: readonly string[],
  population: string,
  reason?: string,
): { kept: T[]; excluded: ExcludedModel[]; refusals: string[] } {
  const refusals: string[] = [];
  const excluded: ExcludedModel[] = [];
  const drop = new Set<string>();
  for (const id of excludeIds) {
    const m = models.find(x => x.modelProfileId === id);
    if (!m) { refusals.push(`--exclude ${id}: not in the ${population} archive.`); continue; }
    const [c] = countPublished([m]);
    if (c.scored > 0 && !reason) {
      refusals.push(`--exclude ${id}: it has ${c.scored} of ${c.attempted} scored conversations in ${population}; ` +
        'excluding a scored model needs an explicit --exclude-reason "<text>".');
      continue;
    }
    drop.add(id);
    excluded.push({
      id, population, reason: c.scored === 0 ? 'zero-scored' : (reason as string),
      scoredConversations: c.scored, attemptedConversations: c.attempted,
    });
  }
  return { kept: models.filter(m => !drop.has(m.modelProfileId)), excluded, refusals };
}

/** Zero-scored-model refusal over any model set (roster or previous-generation). */
export function checkZeroScored(models: readonly PublishableModel[]): string[] {
  const zero = countPublished(models).filter(c => c.scored === 0);
  return zero.length === 0 ? [] : [
    `${zero.length} model(s) have zero scored conversations: ` +
    zero.map(c => `${c.modelProfileId} (0 of ${c.attempted})`).join(', ') + '.'];
}

/**
 * Refusals that depend on the published models: an empty set, a model with ZERO scored
 * conversations (a model with 27 of 28 failed still publishes — the gate is zero, not a
 * fraction), any stored off-pin reply (B1's backstop; replies without a `providerPin`,
 * i.e. older archives, are never flagged), and any model answered under more than one
 * served-model name (S1-02). Returns human-readable reasons; empty = clear.
 */
export function checkPublishedModels(models: readonly PublishableModel[]): string[] {
  const refusals: string[] = [];
  if (models.length === 0) {
    refusals.push('the published set is empty (no model on the published roster).');
    return refusals;
  }
  refusals.push(...checkZeroScored(models));
  const offPin: OffPinReply[] = findOffPinReplies(
    models.flatMap(m => m.conversations.map(c => ({ id: c.conversationId, messages: c.messages ?? [] }))));
  if (offPin.length > 0) {
    refusals.push(
      `${offPin.length} stored repl(ies) were not served by their pinned provider, e.g. ` +
      offPin.slice(0, 3).map(o => `${o.conversationId} turn ${o.turnIndex} pin "${o.pin}" served by ${o.servedBy ?? 'nobody'}`).join('; ') + '.');
  }
  // Code review S1-02: one served-model name per model per population.
  const switches = findServedModelSwitches(models);
  if (switches.length > 0) refusals.push(`${switches.join(' ')} ${SERVED_MODEL_REMEDY}`);
  return refusals;
}

/**
 * Structural completeness of an archived population (C-S1-07): the archive must hold
 * models x scenarios x reps conversations, each model's (scenario, run) cells distinct (C3-09) and
 * equal to the configured scenarios x runs 1..reps (K7),
 * every published model must hold scenarios x reps,
 * and reps must be the benchmark default. `reps` and `scenarioCount` are the archive's own
 * recorded parameters; `defaultReps` is DEFAULT_RUNS_PER_SCENARIO_MODEL.
 */
export function checkArchiveStructure(
  archivedModels: readonly PublishableModel[],
  published: readonly PublishableModel[],
  params: { scenarioCount: number; runsPerScenarioModel: number; modelCount?: number },
  defaultReps: number,
): string[] {
  const out: string[] = [];
  if (params.runsPerScenarioModel !== defaultReps) {
    out.push(`archive recorded ${params.runsPerScenarioModel} run(s) per scenario-model; the benchmark default is ${defaultReps}.`);
  }
  const expectedPer = params.scenarioCount * params.runsPerScenarioModel;
  const total = archivedModels.reduce((s, m) => s + m.conversations.length, 0);
  const expectedTotal = archivedModels.length * expectedPer;
  if (total !== expectedTotal) {
    out.push(`archive holds ${total} conversations; ${archivedModels.length} models x ${params.scenarioCount} scenarios x ${params.runsPerScenarioModel} runs = ${expectedTotal}.`);
  }
  if (params.modelCount !== undefined && params.modelCount !== archivedModels.length) {
    out.push(`archive metadata says ${params.modelCount} models but its results hold ${archivedModels.length}.`);
  }
  const short = published.filter(m => m.conversations.length !== expectedPer);
  if (short.length > 0) {
    out.push(`published model(s) not holding ${expectedPer} conversations: ` +
      short.map(m => `${m.modelProfileId} (${m.conversations.length})`).join(', ') + '.');
  }
  // Code review C3-09: the counts above accept a duplicated cell standing in for a missing one,
  // so each model's (scenario, run) cells must also be distinct. No code path is known to create
  // a duplicate (recovery replaces at index; merge-rerun requires equal cell sets) — cheap insurance.
  const dup: string[] = [];
  for (const m of archivedModels) {
    const seen = new Set<string>();
    for (const c of m.conversations) {
      const cell = c.scenarioId !== undefined && c.runIndex !== undefined ? `${c.scenarioId}#${c.runIndex}` : c.conversationId;
      if (seen.has(cell)) dup.push(`${m.modelProfileId} ${cell}`);
      seen.add(cell);
    }
  }
  if (dup.length > 0) {
    out.push(`archive holds duplicated cell(s), so some (scenario, run) is missing: ${dup.slice(0, 5).join(', ')}${dup.length > 5 ? ` (+${dup.length - 5} more)` : ''}.`);
  }
  // Fix review K7 (owner, 2026-12-09): distinct cells at the right count still let an out-of-range
  // run (a#3) stand in for a missing cell (b#2). So each model's cells must EQUAL the configured set:
  // every scenario the archive holds x runs 1..reps (runIndex is 1-based, conversation.ts). The
  // archive does not record its scenario ids, only their count, so the set is the scenarios seen
  // across all its models, and that must number `scenarioCount`. Applies when every conversation
  // names its cell (all pipeline archives do; some count-only test fixtures do not).
  const all = archivedModels.flatMap(m => m.conversations);
  if (all.length > 0 && all.every(c => c.scenarioId !== undefined && c.runIndex !== undefined)) {
    const scenarios = [...new Set(all.map(c => c.scenarioId as string))].sort();
    if (scenarios.length !== params.scenarioCount) {
      out.push(`archive holds ${scenarios.length} distinct scenarios; scenarioCount is ${params.scenarioCount}.`);
    }
    const expected = scenarios.flatMap(sc =>
      Array.from({ length: params.runsPerScenarioModel }, (_, i) => `${sc}#${i + 1}`));
    const wrong: string[] = [];
    for (const m of archivedModels) {
      const have = new Set(m.conversations.map(c => `${c.scenarioId}#${c.runIndex}`));
      const missing = expected.filter(k => !have.has(k));
      const extra = [...have].filter(k => !expected.includes(k)).sort();
      if (missing.length + extra.length > 0) {
        wrong.push(`${m.modelProfileId}: ${[
          missing.length ? `missing ${missing.slice(0, 4).join(', ')}${missing.length > 4 ? ` (+${missing.length - 4})` : ''}` : '',
          extra.length ? `unexpected ${extra.slice(0, 4).join(', ')}${extra.length > 4 ? ` (+${extra.length - 4})` : ''}` : '',
        ].filter(Boolean).join('; ')}`);
      }
    }
    if (wrong.length > 0) {
      out.push(`archive cells differ from ${scenarios.length} scenarios x runs 1..${params.runsPerScenarioModel}: ` +
        `${wrong.slice(0, 5).join(' | ')}${wrong.length > 5 ? ` (+${wrong.length - 5} more models)` : ''}.`);
    }
  }
  return out;
}
