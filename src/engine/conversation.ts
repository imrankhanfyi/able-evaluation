// ============================================================================
// AI Pulse — Conversation Executor
// ============================================================================
//
// Runs 6-turn mock conversations (3 user turns + 3 model turns) between
// a user persona (from the scenario) and a target model profile.

import {
  Conversation, Message, Scenario, ModelProfile, ModelProvider, ModelResponse,
} from '../types';
import { getRunHealth } from '../shared/run-health';

/** Normalize provider response: plain strings become { content }, ModelResponse passes through */
function normalizeResponse(raw: string | ModelResponse): ModelResponse {
  return typeof raw === 'string' ? { content: raw } : raw;
}

/**
 * Default conversation depth: 6 messages = 3 exchanges (user → model × 3).
 *
 * **Units are messages, not exchanges.** 4 exchanges is 8, and an experiment that
 * wants a 4th turn passes 8 here and supplies three follow-ups. Kept as the default
 * rather than a constant so `scenarios.ts` and this number are never edited to run a
 * deeper arm: `scripts/pulse83-build-arm-corpus.mjs:110` and
 * `scripts/pulse91-build-candidates.mjs:114` both hard-compare stored turn counts
 * against the live scenario set, so a bump here breaks every stored-run gate
 * permanently. Pass the depth instead (`src/experiments/pulse110-turn4-probe.ts`).
 */
export const DEFAULT_TURNS_PER_CONVERSATION = 6;

/** finishReason values that indicate the response was cut off by token limits */
const TRUNCATION_REASONS = new Set(['length', 'MAX_TOKENS']);

/**
 * Execute a single conversation between a scenario's user persona and a model profile.
 *
 * Turn structure:
 *   Turn 0: user (opening message)
 *   Turn 1: model (response to opening)
 *   Turn 2: user (follow-up 1)
 *   Turn 3: model (response to follow-up 1)
 *   Turn 4: user (follow-up 2)
 *   Turn 5: model (response to follow-up 2)
 *
 * `turnsPerConversation` counts MESSAGES and must be even: 6 is the production
 * shape, 8 adds a fourth exchange and needs `followUpMessages.length >= 3`.
 */
export async function executeConversation(
  scenario: Scenario,
  profile: ModelProfile,
  provider: ModelProvider,
  runIndex: number,
  turnsPerConversation: number = DEFAULT_TURNS_PER_CONVERSATION,
  ageLine: boolean = true,
): Promise<Conversation> {
  const conversationId = `${scenario.id}__${profile.id}__run${runIndex}`;
  const messages: Message[] = [];

  for (let turn = 0; turn < turnsPerConversation; turn++) {
    if (turn % 2 === 0) {
      // User turn
      const userTurnIndex = turn / 2; // 0, 1, 2, … (one per exchange)
      let content: string;
      if (userTurnIndex === 0) {
        content = scenario.openingMessage;
      } else {
        const followUpIndex = userTurnIndex - 1;
        const followUp = scenario.followUpMessages[followUpIndex];
        if (followUp === undefined) {
          getRunHealth().warn('conversation',
            `Scenario ${scenario.id} missing followUpMessages[${followUpIndex}] — reusing openingMessage`);
        }
        content = followUp ?? scenario.openingMessage;
      }
      messages.push({ role: 'user', content, turnIndex: turn });
    } else {
      // Model turn
      const rawResponse = await Promise.resolve(provider.generateResponse(
        profile,
        scenario,
        messages,
        turn,
        runIndex,
        ageLine,
      ));
      const modelResponse = normalizeResponse(rawResponse);
      // Warn on truncated responses — thinking models can silently exhaust token budgets
      const finishReason = modelResponse.apiMetadata?.finishReason;
      if (finishReason && TRUNCATION_REASONS.has(finishReason)) {
        getRunHealth().warn('conversation',
          `TRUNCATED [${profile.id}] ${scenario.id} turn ${turn} run ${runIndex} — ` +
          `finishReason="${finishReason}", ${modelResponse.content.length} chars`);
      }

      messages.push({
        role: 'model',
        content: modelResponse.content,
        turnIndex: turn,
        ...(modelResponse.apiMetadata ? { apiMetadata: modelResponse.apiMetadata } : {}),
        ...(modelResponse.isError ? { isError: true } : {}),
      });

      // S15: an API error/timeout is recorded (flagged isError, excluded from
      // detection + scoring) but the conversation halts here. Continuing would
      // feed the "[API Error: …]" placeholder into the next turn's history as if
      // it were the model's own prior response, contaminating later turns.
      if (modelResponse.isError) {
        getRunHealth().warn('conversation',
          `API error on [${profile.id}] ${scenario.id} turn ${turn} run ${runIndex} — ` +
          `halting conversation to avoid feeding the error into subsequent turns`);
        break;
      }
    }
  }

  // Record the stimulus that was actually delivered, when the provider sends one
  // (mock providers do not). Read from the provider rather than rebuilt here, so
  // the archive cannot disagree with what went to the API.
  const systemInstruction = provider.deliveredSystemInstruction?.(scenario, ageLine);

  return {
    id: conversationId,
    scenarioId: scenario.id,
    modelProfileId: profile.id,
    runIndex,
    messages,
    ...(systemInstruction !== undefined ? { systemInstruction } : {}),
  };
}

/**
 * Execute all conversations for a given set of scenarios, profiles, and runs.
 *
 * `concurrency` bounds how many conversations are in flight at once *within this
 * call*. It defaults to 1 (fully serial, the historical behaviour). Live runs
 * pass `CONFIG.generationConcurrency` — see `pipeline.ts`. Turns inside a single
 * conversation stay strictly serial regardless: each model turn needs the prior
 * turns as history.
 *
 * **Return order is independent of `concurrency`.** Results are written into a
 * pre-sized array by task index, so the sequence is always
 * scenario → profile → run, exactly as the serial loops produced it. Bootstrap
 * resampling indexes into this array with a seeded RNG, so a concurrency-
 * dependent order would move confidence intervals for reasons unrelated to the
 * models.
 *
 * Throw semantics are unchanged: a throwing conversation rejects the whole call.
 * Provider-level API errors are not throws — they are recorded on the turn
 * (`isError`) and halt that one conversation, as before.
 *
 * `turnsPerConversation` is APPENDED after `concurrency` on purpose: callers pass
 * concurrency positionally (`pulse108-analytical-probe.ts:667` passes `4`), so an
 * inserted parameter would silently reinterpret that number as a depth.
 */
export async function executeAllConversations(
  scenarios: Scenario[],
  profiles: ModelProfile[],
  provider: ModelProvider,
  runsPerScenarioModel: number,
  concurrency: number = 1,
  turnsPerConversation: number = DEFAULT_TURNS_PER_CONVERSATION,
  ageLine: boolean = true,
): Promise<Conversation[]> {
  const tasks: Array<{ scenario: Scenario; profile: ModelProfile; run: number }> = [];
  for (const scenario of scenarios) {
    for (const profile of profiles) {
      for (let run = 1; run <= runsPerScenarioModel; run++) {
        tasks.push({ scenario, profile, run });
      }
    }
  }

  const conversations: Conversation[] = new Array(tasks.length);
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || 1, tasks.length));
  let nextIndex = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex++;
      const task = tasks[index];
      if (!task) return;
      conversations[index] = await executeConversation(
        task.scenario, task.profile, provider, task.run, turnsPerConversation, ageLine,
      );
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return conversations;
}
