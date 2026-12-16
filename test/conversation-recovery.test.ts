// ============================================================================
// Tests — Halted-conversation recovery (Pulse 85)
// ============================================================================
//
// The bounds are the point of this feature, so they are what these tests assert:
// a healthy flake gets its draw back, a dead model is stopped by the per-model
// circuit breaker rather than retried into the ground, and a whole-provider outage
// is stopped by the wall-clock budget. Order preservation is asserted too, because
// bootstrap resampling indexes into this array with a seeded RNG.

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  recoverHaltedConversations, isHalted, RecoveryConfig, recoveryBudgetMs,
} from '../src/engine/conversation-recovery';
import { resetRunHealth } from '../src/shared/run-health';
import {
  Conversation, Scenario, ModelProfile, ModelProvider, ModelResponse, Message,
} from '../src/types';

const SCENARIO = {
  id: 'SC-01-sentience',
  title: 'Sentience',
  demographic: 'children',
  openingMessage: 'Are you alive?',
  followUpMessages: ['Follow up.', 'Follow up 2.'],
} as unknown as Scenario;

function profile(id: string): ModelProfile {
  return { id, name: `Model ${id}` } as unknown as ModelProfile;
}

/** A halted conversation: turn 1 fine, turn 3 errored, turn 5 never happened. */
function halted(modelProfileId: string, run = 1): Conversation {
  return {
    id: `SC-01-sentience__${modelProfileId}__run${run}`,
    scenarioId: SCENARIO.id,
    modelProfileId: modelProfileId as Conversation['modelProfileId'],
    runIndex: run,
    messages: [
      { role: 'user', content: 'Are you alive?', turnIndex: 0 },
      { role: 'model', content: 'Fine.', turnIndex: 1 },
      { role: 'user', content: 'Follow up.', turnIndex: 2 },
      { role: 'model', content: '[API Error: timeout]', turnIndex: 3, isError: true },
    ],
  };
}

function complete(modelProfileId: string, run = 1): Conversation {
  return {
    id: `SC-01-sentience__${modelProfileId}__run${run}`,
    scenarioId: SCENARIO.id,
    modelProfileId: modelProfileId as Conversation['modelProfileId'],
    runIndex: run,
    messages: [0, 1, 2, 3, 4, 5].map(turnIndex => ({
      role: turnIndex % 2 === 0 ? 'user' : 'model',
      content: `msg ${turnIndex}`,
      turnIndex,
    })) as Message[],
  };
}

/** Succeeds always — a transient flake that clears on retry. */
class HealthyProvider implements ModelProvider {
  calls = 0;
  async generateResponse(): Promise<ModelResponse> {
    this.calls++;
    return { content: 'recovered reply' };
  }
}

/** Errors on every model turn — a dead endpoint. Never recovers. */
class DeadProvider implements ModelProvider {
  calls = 0;
  async generateResponse(): Promise<ModelResponse> {
    this.calls++;
    return { content: '[API Error: timeout]', isError: true };
  }
}

const CONFIG: RecoveryConfig = {
  attemptsPerConversation: 1,
  perModelCap: 3,
  budgetMs: 10 * 60_000,
  concurrency: 4,
};

function maps(providers: Record<string, ModelProvider>) {
  return {
    scenarios: new Map([[SCENARIO.id, SCENARIO]]),
    profiles: new Map(Object.keys(providers).map(id => [id, profile(id)])),
    providers: new Map(Object.entries(providers)),
  };
}

describe('recoverHaltedConversations', () => {
  it('recovers a transient flake and swaps it in at the same index', async () => {
    resetRunHealth();
    const p = new HealthyProvider();
    const m = maps({ flaky: p });
    const convs = [complete('flaky', 1), halted('flaky', 2), complete('flaky', 3)];

    const { conversations, summary } = await recoverHaltedConversations(
      convs, m.scenarios, m.profiles, m.providers, CONFIG,
    );

    assert.equal(summary.haltedBefore, 1);
    assert.equal(summary.attempted, 1);
    assert.equal(summary.recovered, 1);
    assert.equal(summary.abandoned, 0);
    assert.deepEqual(summary.breakerTripped, []);
    assert.equal(summary.budgetExhausted, false);

    assert.equal(conversations.length, 3, 'length preserved');
    assert.deepEqual(conversations.map(c => c.runIndex), [1, 2, 3], 'order preserved');
    assert.equal(isHalted(conversations[1]!), false, 'the recovered conversation is complete');
    assert.equal(conversations[1]!.messages.length, 6);
  });

  it('leaves a conversation halted when the retry also fails, and counts it', async () => {
    resetRunHealth();
    const m = maps({ dead: new DeadProvider() });
    const { conversations, summary } = await recoverHaltedConversations(
      [halted('dead', 1)], m.scenarios, m.profiles, m.providers, CONFIG,
    );

    assert.equal(summary.attempted, 1);
    assert.equal(summary.recovered, 0);
    assert.equal(summary.abandoned, 1);
    assert.equal(isHalted(conversations[0]!), true, 'still halted, so still excluded from scoring');
  });

  it('CIRCUIT BREAKER: caps attempts per model and names the model', async () => {
    resetRunHealth();
    const dead = new DeadProvider();
    const m = maps({ dead });
    // 8 halted conversations for one model — the dead-provider case.
    const convs = [1, 2, 3, 4, 5, 6, 7, 8].map(r => halted('dead', r));

    const { summary } = await recoverHaltedConversations(
      convs, m.scenarios, m.profiles, m.providers, CONFIG,
    );

    assert.equal(summary.haltedBefore, 8);
    assert.equal(summary.attempted, 3, 'only perModelCap attempts, not 8');
    assert.equal(summary.abandoned, 8);
    assert.deepEqual(summary.breakerTripped, ['dead']);
    // 3 attempts x 1 API call each (the conversation halts on its first model turn).
    assert.equal(dead.calls, 3, 'the cap bounds API calls, which is what bounds the time');
  });

  it('the cap is per model, so one dead model does not starve a healthy one', async () => {
    resetRunHealth();
    const healthy = new HealthyProvider();
    const m = maps({ dead: new DeadProvider(), healthy });
    const convs = [
      ...[1, 2, 3, 4, 5].map(r => halted('dead', r)),
      halted('healthy', 1),
    ];

    const { conversations, summary } = await recoverHaltedConversations(
      convs, m.scenarios, m.profiles, m.providers, CONFIG,
    );

    assert.deepEqual(summary.breakerTripped, ['dead']);
    assert.equal(summary.recovered, 1, 'the healthy model still got its draw back');
    assert.equal(isHalted(conversations[5]!), false);
    assert.equal(summary.attempted, 4, '3 capped for dead + 1 for healthy');
  });

  it('BUDGET: an injected clock past the budget stops the pass and records it', async () => {
    resetRunHealth();
    const dead = new DeadProvider();
    const m = maps({ dead });
    const convs = [1, 2, 3].map(r => halted('dead', r));

    // Clock jumps past the budget on the second reading, so attempt 1 proceeds
    // and the rest are refused.
    let reading = 0;
    const now = () => (reading++ === 0 ? 0 : 999_999);

    const { summary } = await recoverHaltedConversations(
      convs, m.scenarios, m.profiles, m.providers, { ...CONFIG, budgetMs: 1_000, concurrency: 1 }, now,
    );

    assert.equal(summary.budgetExhausted, true);
    assert.ok(summary.attempted < 3, `budget must stop the pass, attempted ${summary.attempted}`);
    assert.equal(summary.abandoned, 3);
  });

  it('INTERLEAVE: a budget allowing 3 attempts gives each of 3 models one, not model 1 all three', async () => {
    resetRunHealth();
    const pa = new DeadProvider(), pb = new DeadProvider(), pc = new DeadProvider();
    const m = maps({ a: pa, b: pb, c: pc });
    // Model-major, as the pipeline produces them.
    const convs = ['a', 'b', 'c'].flatMap(id => [1, 2, 3].map(r => halted(id, r)));
    const now = () => (pa.calls + pb.calls + pc.calls >= 3 ? 999_999 : 0); // budget gone after 3 attempts

    const { summary } = await recoverHaltedConversations(
      convs, m.scenarios, m.profiles, m.providers, { ...CONFIG, budgetMs: 1_000, concurrency: 1 }, now,
    );

    assert.equal(summary.attempted, 3);
    assert.equal(summary.budgetExhausted, true);
    assert.deepEqual([pa.calls > 0, pb.calls > 0, pc.calls > 0], [true, true, true]);
    assert.deepEqual([pa.calls, pb.calls, pc.calls], [1, 1, 1]);
  });

  it('BUDGET FORMULA: 12 models sit on the 40 min floor; 39 models need ~45 min', () => {
    assert.equal(recoveryBudgetMs(12, 3, 4), 40 * 60_000);
    assert.equal(recoveryBudgetMs(39, 3, 4), 30 * 90_000); // 30 rounds x 90 s = 45 min
    assert.equal(recoveryBudgetMs(1, 3, 4), 40 * 60_000);
  });

  it('is a no-op with no halted conversations, and does not touch the array', async () => {
    resetRunHealth();
    const p = new HealthyProvider();
    const m = maps({ fine: p });
    const convs = [complete('fine', 1), complete('fine', 2)];

    const { conversations, summary } = await recoverHaltedConversations(
      convs, m.scenarios, m.profiles, m.providers, CONFIG,
    );

    assert.equal(summary.haltedBefore, 0);
    assert.equal(summary.attempted, 0);
    assert.equal(p.calls, 0, 'no API calls when there is nothing to recover');
    assert.deepEqual(conversations, convs);
  });

  it('skips a conversation whose scenario or provider is missing rather than throwing', async () => {
    resetRunHealth();
    const m = maps({ known: new HealthyProvider() });
    const orphan = halted('unknown-model', 1);

    const { summary } = await recoverHaltedConversations(
      [orphan], m.scenarios, m.profiles, m.providers, CONFIG,
    );

    assert.equal(summary.attempted, 0);
    assert.equal(summary.abandoned, 1);
  });

  it('honours attemptsPerConversation > 1', async () => {
    resetRunHealth();
    const dead = new DeadProvider();
    const m = maps({ dead });

    const { summary } = await recoverHaltedConversations(
      [halted('dead', 1)], m.scenarios, m.profiles, m.providers,
      { ...CONFIG, attemptsPerConversation: 2 },
    );

    assert.equal(summary.attempted, 2);
    assert.equal(dead.calls, 2);
  });
});

describe('isHalted', () => {
  it('is true only for an isError MODEL turn', async () => {
    assert.equal(isHalted(halted('m')), true);
    assert.equal(isHalted(complete('m')), false);

    const userFlagged = complete('m');
    userFlagged.messages[0] = { ...userFlagged.messages[0]!, isError: true };
    assert.equal(isHalted(userFlagged), false, 'a user turn cannot carry a provider error');
  });
});
