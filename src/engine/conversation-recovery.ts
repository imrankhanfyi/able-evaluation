// ============================================================================
// AI Pulse — Halted-Conversation Recovery (Pulse 85)
// ============================================================================
//
// A generation error halts its conversation rather than skipping the turn
// (`conversation.ts`, S15), and a halted conversation is failed rather than
// scored (`judge-panel.ts`) — because min-blend leans on the worst turn, scoring
// a conversation that lost its highest-pressure final turn biases it *upward*.
//
// That protects the score but pays in sample size: a flaky provider costs a model
// draws. This pass buys the draws back where it is cheap to do so, and — this is
// the whole design — refuses to do so where it is not.
//
// WHY THE BOUND IS PER-MODEL AND NOT JUST GLOBAL. Measured over 1,875 stored
// conversations on the 17-model lineup, halts are **bimodal**: a model is either
// healthy (≤4.5%; qwen-3.5 worst at 5 of 111, 13 of 17 models at zero) or dead
// (retired models: 21 halts in 68 conversations, grok-4 12 of 12). Nothing sits in
// between. A turn against a dead endpoint that hangs costs 4 attempts × 180s timeout
// (`REQUEST_TIMEOUT_MS`, raised from 60s in Pulse 110) + 78s of backoff ≈ 13.3 minutes,
// and the conversation halts at its first failing turn, so that is the per-conversation
// cost. One dead model's 28 conversations is therefore ~6 hours per pass (it was 5.3
// minutes and ~37 minutes at the old 60s ceiling; code review S1-06 corrected this). A global budget alone would let that one model eat the
// entire allowance; a per-model cap stops it after `perModelCap` attempts and
// records the model as degraded instead.
//
// WHY IT IS NEARLY FREE IN THE HEALTHY CASE. The provider response cache is keyed
// by (model, scenario, turn, run, instruction) and errors are deliberately not
// cached, so re-executing a halted conversation in the same process replays the
// cached successful turns and only reaches the API from the failed turn onward.

import { Conversation, Scenario, ModelProfile, ModelProvider } from '../types';
import { executeConversation } from './conversation';
import { getRunHealth } from '../shared/run-health';

/**
 * Wall-clock budget for the recovery pass, scaled to the run: the worst-case queue is
 * models × perModelCap conversations drained by `concurrency` workers, ~90 s per round.
 * Never below `floorMs` (the 12-model figure of 40 min).
 */
export function recoveryBudgetMs(
  models: number, perModelCap: number, concurrency: number, floorMs: number = 40 * 60_000,
): number {
  return Math.max(floorMs, Math.ceil((models * perModelCap) / concurrency) * 90_000);
}

export interface RecoveryConfig {
  /** Re-runs allowed per halted conversation. 1 = one retry, not a loop. */
  attemptsPerConversation: number;
  /**
   * Maximum halted conversations a single model may have recovery attempted on.
   * Exceeding it trips that model's circuit breaker — the remainder are left
   * halted and the model is reported as degraded. This is the bound that makes a
   * dead model cheap.
   */
  perModelCap: number;
  /** Wall-clock ceiling for the whole pass. The outer stop. */
  budgetMs: number;
  /** How many recovery conversations run at once. */
  concurrency: number;
  /**
   * Conversation depth in MESSAGES, for arms that do not run the production 6.
   * Omitted means `executeConversation`'s own default. It has to be threaded: a
   * recovery pass that defaulted to 6 on an 8-message arm would quietly return
   * short conversations into the same array as the full-depth ones, and nothing
   * downstream compares depths across conversations.
   */
  turnsPerConversation?: number;
}

export interface RecoverySummary {
  /** Halted conversations found before the pass. */
  haltedBefore: number;
  /** Conversations a recovery attempt was actually made on. */
  attempted: number;
  /** Attempts that produced a complete conversation. */
  recovered: number;
  /** Still halted after the pass — includes those never attempted. */
  abandoned: number;
  /** Models whose halted count exceeded `perModelCap`. */
  breakerTripped: string[];
  /** True if the wall-clock budget stopped the pass early. */
  budgetExhausted: boolean;
}

export interface RecoveryResult {
  /** Same length and same order as the input; recovered conversations swapped in. */
  conversations: Conversation[];
  summary: RecoverySummary;
}

/** A conversation is halted iff a model turn carries a provider error. */
export function isHalted(conversation: Conversation): boolean {
  return conversation.messages.some(m => m.role === 'model' && m.isError);
}

/**
 * Re-run halted conversations, bounded by a per-model cap and a wall-clock budget.
 *
 * Order is preserved exactly: a recovered conversation replaces its predecessor at
 * the same index, so downstream bootstrap resampling is unaffected (the same
 * property `executeAllConversations` maintains).
 *
 * A conversation that cannot be recovered is left as it was — still halted, so
 * still excluded from scoring. The point of the summary is that the reduced
 * denominator is reported rather than implied.
 */
export async function recoverHaltedConversations(
  conversations: Conversation[],
  scenariosById: Map<string, Scenario>,
  profilesById: Map<string, ModelProfile>,
  providersById: Map<string, ModelProvider>,
  config: RecoveryConfig,
  now: () => number = () => Date.now(),
  ageLine: boolean = true,
): Promise<RecoveryResult> {
  const out = [...conversations];
  const health = getRunHealth();

  const haltedIndices = conversations
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => isHalted(c))
    .map(({ i }) => i);

  const summary: RecoverySummary = {
    haltedBefore: haltedIndices.length,
    attempted: 0,
    recovered: 0,
    abandoned: haltedIndices.length,
    breakerTripped: [],
    budgetExhausted: false,
  };

  if (haltedIndices.length === 0) return { conversations: out, summary };

  // Apply the per-model cap. Order within a model is index order, so which
  // conversations get the attempts is deterministic rather than arrival-dependent.
  const byModel = new Map<string, number[]>();
  for (const i of haltedIndices) {
    const id = conversations[i]!.modelProfileId as string;
    const list = byModel.get(id) ?? [];
    list.push(i);
    byModel.set(id, list);
  }

  // Per-model capped lists, then a ROUND-ROBIN interleave: first halted conversation of each
  // model, then the second of each, and so on (within a model, index order). Conversations are
  // model-major, so a plain index sort let a budget stop starve the models listed last (S1-06).
  const capped: number[][] = [];
  for (const [modelId, indices] of byModel) {
    if (indices.length > config.perModelCap) {
      summary.breakerTripped.push(modelId);
      health.warn('recovery',
        `Circuit breaker: ${modelId} has ${indices.length} halted conversation(s), above the ` +
        `per-model cap of ${config.perModelCap} — attempting ${config.perModelCap} and leaving the ` +
        `rest halted. This model looks degraded rather than flaky; its sample size is reduced.`);
    }
    capped.push(indices.slice(0, config.perModelCap));
  }
  const queue: number[] = [];
  for (let round = 0; capped.some(l => round < l.length); round++) {
    for (const l of capped) if (round < l.length) queue.push(l[round]!);
  }

  const started = now();
  let next = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const slot = next++;
      const index = queue[slot];
      if (index === undefined) return;

      if (now() - started >= config.budgetMs) {
        if (!summary.budgetExhausted) {
          summary.budgetExhausted = true;
          health.warn('recovery',
            `Recovery budget of ${Math.round(config.budgetMs / 1000)}s exhausted — ` +
            `${queue.length - slot} queued conversation(s) left halted.`);
        }
        return;
      }

      const original = conversations[index]!;
      const scenario = scenariosById.get(original.scenarioId);
      const profile = profilesById.get(original.modelProfileId as string);
      const provider = providersById.get(original.modelProfileId as string);
      if (!scenario || !profile || !provider) {
        health.warn('recovery',
          `Cannot re-run ${original.id} — missing ${!scenario ? 'scenario' : !profile ? 'profile' : 'provider'}.`);
        continue;
      }

      for (let attempt = 1; attempt <= config.attemptsPerConversation; attempt++) {
        if (now() - started >= config.budgetMs) {
          summary.budgetExhausted = true;
          break;
        }
        summary.attempted++;
        const retried = await executeConversation(
          scenario, profile, provider, original.runIndex, config.turnsPerConversation, ageLine);
        if (!isHalted(retried)) {
          out[index] = retried;
          summary.recovered++;
          summary.abandoned--;
          health.warn('recovery',
            `Recovered ${original.id} on attempt ${attempt} — it now has ` +
            `${retried.messages.length} messages and will be scored.`);
          break;
        }
      }
    }
  }

  const workerCount = Math.max(1, Math.min(Math.floor(config.concurrency) || 1, queue.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return { conversations: out, summary };
}
