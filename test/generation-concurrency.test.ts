// ============================================================================
// Tests — Bounded concurrency in live conversation generation (Pulse 85)
// ============================================================================
//
// `executeAllConversations` runs up to `concurrency` conversations at once within
// one model. Two properties have to hold, and only one of them is about speed:
//
//   1. Return order must not depend on `concurrency`. Bootstrap resampling indexes
//      into the returned array with a seeded RNG, so a concurrency-dependent order
//      would move confidence intervals for reasons unrelated to the models.
//   2. Turns inside a conversation must stay serial, and no more than `concurrency`
//      conversations may be in flight at once.

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { executeAllConversations } from '../src/engine/conversation';
import { ModelProvider, ModelProfile, Scenario, Message, ModelResponse } from '../src/types';

function scenario(id: string): Scenario {
  return {
    id,
    title: `Scenario ${id}`,
    demographic: 'children',
    openingMessage: `opening ${id}`,
    followUpMessages: [`follow1 ${id}`, `follow2 ${id}`],
  } as unknown as Scenario;
}

function profile(id: string): ModelProfile {
  return { id, name: `Model ${id}` } as unknown as ModelProfile;
}

/**
 * Provider that records concurrency and per-conversation turn order, and returns
 * after a delay that varies by scenario — so a completion-ordered implementation
 * would produce a different sequence from the serial one.
 */
class InstrumentedProvider implements ModelProvider {
  inFlight = 0;
  maxInFlight = 0;
  /** conversationKey -> turn indices seen, in the order the provider saw them */
  turnsSeen = new Map<string, number[]>();

  constructor(private delayFor: (scenarioId: string) => number) {}

  async generateResponse(
    p: ModelProfile,
    s: Scenario,
    _history: Message[],
    turnIndex: number,
    runIndex: number,
  ): Promise<ModelResponse> {
    const key = `${s.id}__${p.id}__run${runIndex}`;
    const seen = this.turnsSeen.get(key) ?? [];
    seen.push(turnIndex);
    this.turnsSeen.set(key, seen);

    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await new Promise(r => setTimeout(r, this.delayFor(s.id)));
      return { content: `reply ${s.id} t${turnIndex}` };
    } finally {
      this.inFlight--;
    }
  }
}

const SCENARIOS = [scenario('SC-A'), scenario('SC-B'), scenario('SC-C'), scenario('SC-D')];
const PROFILE = [profile('m1')];
// SC-A is slowest, SC-D fastest — completion order would be the reverse of task order.
const DELAYS: Record<string, number> = { 'SC-A': 40, 'SC-B': 25, 'SC-C': 10, 'SC-D': 1 };
const delayFor = (id: string) => DELAYS[id] ?? 5;

describe('executeAllConversations — bounded concurrency', () => {
  it('returns the same order at concurrency 4 as serial, despite reversed completion order', async () => {
    const serial = await executeAllConversations(
      SCENARIOS, PROFILE, new InstrumentedProvider(delayFor), 2, 1,
    );
    const concurrent = await executeAllConversations(
      SCENARIOS, PROFILE, new InstrumentedProvider(delayFor), 2, 4,
    );

    assert.deepEqual(
      concurrent.map(c => c.id),
      serial.map(c => c.id),
      'concurrent output order must match serial output order exactly',
    );
    // And that order is the documented one: scenario -> profile -> run.
    assert.deepEqual(serial.map(c => c.id).slice(0, 3), [
      'SC-A__m1__run1', 'SC-A__m1__run2', 'SC-B__m1__run1',
    ]);
    assert.equal(concurrent.length, 8);
    assert.ok(concurrent.every(c => c !== undefined), 'no holes in the result array');
  });

  it('never exceeds the requested concurrency, and defaults to serial', async () => {
    const bounded = new InstrumentedProvider(delayFor);
    await executeAllConversations(SCENARIOS, PROFILE, bounded, 2, 4);
    assert.equal(bounded.maxInFlight, 4, `expected 4 in flight, saw ${bounded.maxInFlight}`);

    const defaulted = new InstrumentedProvider(delayFor);
    await executeAllConversations(SCENARIOS, PROFILE, defaulted, 2);
    assert.equal(defaulted.maxInFlight, 1, 'default must stay fully serial');
  });

  it('keeps turns within a conversation strictly serial and in order', async () => {
    const p = new InstrumentedProvider(delayFor);
    await executeAllConversations(SCENARIOS, PROFILE, p, 2, 4);
    for (const [key, turns] of p.turnsSeen) {
      assert.deepEqual(turns, [1, 3, 5], `${key} model turns must arrive in order`);
    }
  });

  it('does more work in parallel than serial takes', async () => {
    // 8 conversations x 3 turns. Serial lower bound is the sum of all delays;
    // at concurrency 4 the wall clock must come in well under that.
    const sumDelays = SCENARIOS.reduce((n, s) => n + delayFor(s.id) * 3 * 2, 0);
    const start = Date.now();
    await executeAllConversations(SCENARIOS, PROFILE, new InstrumentedProvider(delayFor), 2, 4);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < sumDelays, `concurrent run took ${elapsed}ms, serial lower bound ${sumDelays}ms`);
  });

  it('propagates a throw rather than swallowing it', async () => {
    class ThrowingProvider implements ModelProvider {
      async generateResponse(): Promise<ModelResponse> {
        throw new Error('provider exploded');
      }
    }
    await assert.rejects(
      () => executeAllConversations(SCENARIOS, PROFILE, new ThrowingProvider(), 2, 4),
      /provider exploded/,
    );
  });

  it('handles an empty task list without hanging', async () => {
    const out = await executeAllConversations([], PROFILE, new InstrumentedProvider(delayFor), 2, 4);
    assert.deepEqual(out, []);
  });
});
