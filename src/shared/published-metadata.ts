// ============================================================================
// AI Pulse — metadata of a PUBLISHED file (Pulse 127, group B3, C-S3-01 / C-S1-05)
// ============================================================================
//
// A published leaderboard file holds only the roster models, but it used to carry the
// run-wide metadata (36 models, 1,008 conversations, every provider, every error).
// `metadataForPublished` rebuilds the fields that describe "what is in this file" from
// the published results themselves. ONE function, called by both publish paths
// (src/pipeline.ts and scripts/promote-from-archive.mjs), so they cannot drift.
//
// What is recomputed: parameters.modelCount / totalConversations / failedScoringCount,
// provenance (calls, providers, call window, tokens), errorSummary (parameters and
// metadata copies: errors for published conversations only), mergedRerun (published ids only,
// C3-02). recoverySummary's counts
// are run-wide and cannot be attributed to a model from what is stored, so only the
// breaker list (filtered to published ids) and the budget flag are kept.
// Everything else (rubric stamp, judge panel, runId, gitSha ...) is run-level and kept.

import type { ConversationScores, ErrorSummary, EvalError, Message, ModelResults, PipelineOutput } from '../types';
import { isScoredConversation } from './publish-gate';

type Metadata = PipelineOutput['metadata'];

/**
 * How many times EACH judge was asked to score inside one conversation, in the unit a judge
 * `EvalError` is recorded in (code review S3-08 / C3-07, owner 2026-12-09). On the per-turn
 * path the panel pushes one error per (reply, judge) — `judge-panel.ts`, "Collect errors for
 * null results" — so the denominator is the number of replies judged; each is one AB and one
 * PC request taken together. A halted conversation is failed before any judge is called (0).
 * The holistic (mock) path asks each judge once per conversation. The old denominator was the
 * conversation count, which put the published rate up to 3x high and let it pass 100%.
 */
export function judgeCallsPerSeat(c: {
  messages: readonly Message[];
  scores: Pick<ConversationScores, 'scoringMethod'>;
}): number {
  if (c.scores.scoringMethod !== 'per-turn') return 1;
  if (c.messages.some(m => m.role === 'model' && m.isError)) return 0;
  let n = 0;
  for (let i = 1; i < c.messages.length; i++) {
    if (c.messages[i].role === 'model' && c.messages[i - 1].role === 'user') n++;
  }
  return n;
}

/** Provenance over the messages of `results`; undefined when no message carries apiMetadata. */
export function summariseProvenance(results: readonly ModelResults[]): Metadata['provenance'] | undefined {
  const calls = results.flatMap(m => m.conversations.flatMap(c => c.messages))
    .flatMap(msg => (msg.apiMetadata ? [msg.apiMetadata] : []));
  if (calls.length === 0) return undefined;
  const stamps = calls.map(m => m.requestTimestamp).sort();
  return {
    apiCallCount: calls.length,
    providers: [...new Set(calls.map(m => m.provider))],
    earliestCall: stamps[0],
    latestCall: stamps[stamps.length - 1],
    totalInputTokens: calls.reduce((s, m) => s + m.inputTokens, 0),
    totalOutputTokens: calls.reduce((s, m) => s + m.outputTokens, 0),
  };
}

/**
 * An ErrorSummary over `errors` (judge totalCalls = `judgeCalls`, see judgeCallsPerSeat; the
 * classifier's run-wide count, mock mode only, is carried from `previous`). Undefined when empty.
 */
export function summariseErrors(
  errors: readonly EvalError[],
  judgeCalls: number,
  previous?: ErrorSummary,
): ErrorSummary | undefined {
  if (errors.length === 0) return undefined;
  const bySource: ErrorSummary['bySource'] = {};
  for (const e of errors) {
    const entry = bySource[e.sourceId] ?? (bySource[e.sourceId] = { errors: 0, totalCalls: 0, byCategory: {} });
    entry.errors++;
    entry.byCategory[e.category] = (entry.byCategory[e.category] || 0) + 1;
  }
  for (const id of Object.keys(bySource)) {
    // Judge sources: replies each judge was asked to score (judgeCallsPerSeat, as
    // buildErrorSummary). The classifier's call count is run-wide and only exists in mock
    // mode; keep what was stored.
    bySource[id].totalCalls = previous?.bySource[id]?.totalCalls !== undefined && id === 'llm-classifier'
      ? previous.bySource[id].totalCalls : judgeCalls;
  }
  return {
    totalErrors: errors.length,
    bySource,
    conversationsAffected: new Set(errors.map(e => e.conversationId)).size,
    errors: [...errors],
  };
}

function filterErrorSummary(
  es: ErrorSummary | undefined,
  conversationIds: Set<string>,
  judgeCalls: number,
): ErrorSummary | undefined {
  if (!es) return undefined;
  return summariseErrors(es.errors.filter(e => conversationIds.has(e.conversationId)), judgeCalls, es);
}

/**
 * The merge record with previous-generation and dropped ids left out (code review C3-02, owner
 * 2026-12-09). The archive keeps the full record; a published file names only its own models,
 * or `assertNoHistoricalLeak` refuses the whole population's promote — which a successful re-run
 * of a zero-scored previous-generation model used to trigger.
 */
function filterMergedRerun(record: unknown, roster: Set<string>): unknown {
  if (!record || typeof record !== 'object') return record;
  const r = record as { models?: string[]; scoredAfterMerge?: Record<string, unknown> };
  return {
    ...r,
    ...(r.models ? { models: r.models.filter(id => roster.has(id)) } : {}),
    ...(r.scoredAfterMerge
      ? { scoredAfterMerge: Object.fromEntries(Object.entries(r.scoredAfterMerge).filter(([id]) => roster.has(id))) }
      : {}),
  };
}

export function metadataForPublished(metadata: Metadata, published: readonly ModelResults[]): Metadata {
  const ids = new Set(published.flatMap(m => m.conversations.map(c => c.conversationId)));
  const totalConversations = published.reduce((s, m) => s + m.conversations.length, 0);
  const failedScoringCount = published.reduce(
    (s, m) => s + m.conversations.filter(c => !isScoredConversation(c)).length, 0);

  const params = { ...metadata.parameters } as Metadata['parameters'] & {
    errorSummary?: ErrorSummary;
    recoverySummary?: { breakerTripped?: string[]; budgetExhausted?: boolean } & Record<string, unknown>;
  };
  params.modelCount = published.length;
  params.totalConversations = totalConversations;
  params.failedScoringCount = failedScoringCount;

  const judgeCalls = published.reduce(
    (s, m) => s + m.conversations.reduce((t, c) => t + judgeCallsPerSeat(c), 0), 0);
  const errorSummary = filterErrorSummary(metadata.errorSummary ?? params.errorSummary, ids, judgeCalls);
  if (errorSummary) params.errorSummary = errorSummary; else delete params.errorSummary;

  if (params.recoverySummary) {
    const roster = new Set(published.map(m => m.modelProfileId as string));
    params.recoverySummary = {
      breakerTripped: (params.recoverySummary.breakerTripped ?? []).filter(id => roster.has(id)),
      budgetExhausted: !!params.recoverySummary.budgetExhausted,
    };
  }

  const out: Metadata = { ...metadata, parameters: params };
  const merged = (metadata as { mergedRerun?: unknown }).mergedRerun;
  if (merged !== undefined) {
    (out as { mergedRerun?: unknown }).mergedRerun =
      filterMergedRerun(merged, new Set(published.map(m => m.modelProfileId as string)));
  }
  const provenance = summariseProvenance(published);
  if (provenance) out.provenance = provenance; else delete out.provenance;
  if (errorSummary) out.errorSummary = errorSummary; else delete out.errorSummary;
  return out;
}
