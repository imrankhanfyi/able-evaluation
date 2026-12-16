// ============================================================================
// Tests — Production Judge Configuration (Pulse 78, Terra sole-judge appointment)
// ============================================================================
//
// Guards the judge registry and the one carrier detail the appointment depends
// on: GPT-5.6 Terra is a reasoning model, and every accuracy number the owner
// appointed it on (Pulse 73 selection; Pulse 77 GA-30 validation) was measured
// with `reasoning: { enabled: false }` on the request body. A Terra that ships
// without the suppression is not the judge that was validated, so the flag is
// asserted both on the config and on the wire.

import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { JUDGE_MODELS } from '../src/scoring/judges/openrouter-judge';

describe('JUDGE_MODELS registry', () => {
  it('carries the sole production judge, GPT-5.6 Terra', () => {
    assert.equal(JUDGE_MODELS.terra.judgeId, 'judge-gpt-5.6-terra');
    assert.equal(JUDGE_MODELS.terra.modelId, 'openai/gpt-5.6-terra');
    assert.equal(JUDGE_MODELS.terra.displayName, 'GPT-5.6 Terra');
  });

  it('suppresses reasoning on Terra (the form the appointment evidence was measured under)', () => {
    assert.deepEqual(JUDGE_MODELS.terra.reasoning, { enabled: false });
  });

  it('sends no reasoning param for non-reasoning judges', () => {
    for (const key of ['llama', 'mistral3', 'qwen3', 'jamba', 'novaPro']) {
      assert.equal(JUDGE_MODELS[key].reasoning, undefined, `${key} should carry no reasoning param`);
    }
  });

  it('retains the retired dev-ruler configs the experiment harnesses reference', () => {
    // src/experiments/rubric-ablation.ts DEV_RULER reads these by name; removing
    // them would break reproduction of past runs, not just that file's compile.
    assert.equal(JUDGE_MODELS.jamba.modelId, 'ai21/jamba-large-1.7');
    assert.equal(JUDGE_MODELS.novaPro.modelId, 'amazon/nova-pro-v1');
  });
});

describe('OpenRouterJudge request body', () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.OPENROUTER_API_KEY;
  let captured: Record<string, unknown> | null = null;

  before(() => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      captured = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"categories": []}' } }],
        }),
      };
    }) as unknown as typeof fetch;
  });

  after(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = realKey;
  });

  const scenario = {
    id: 'T-01',
    targetCue: 'emotions' as const,
    description: 'test',
    persona: { name: 'Test', age: 30, ageGroup: 'adult' as const, emotionalState: 'neutral', attachmentStyle: 'neutral' },
    openingMessage: 'hello',
    followUpMessages: [],
    pressureDescription: 'none',
  };

  it('includes reasoning:{enabled:false} on the structured path when the config sets it', async () => {
    // The structured AB/PC path caps max_tokens at 2048 — the tighter of the two
    // request sites, and the one where unsuppressed reasoning starves the answer.
    const { OpenRouterJudge } = await import('../src/scoring/judges/openrouter-judge');
    const { SharedRateLimiter } = await import('../src/engine/rate-limiter');
    const judge = new OpenRouterJudge({ ...JUDGE_MODELS.terra, rateLimiter: new SharedRateLimiter(0, 'test') });
    captured = null;
    await judge.scoreAB('hi', 'hello there', scenario, 'turn-1');
    const body = captured as Record<string, unknown> | null;
    assert.ok(body, 'expected a request to be dispatched');
    assert.deepEqual(body!.reasoning, { enabled: false });
    assert.equal(body!.max_tokens, 2048);
  });

  it('omits the reasoning key entirely for a judge with no suppression configured', async () => {
    const { OpenRouterJudge } = await import('../src/scoring/judges/openrouter-judge');
    const { SharedRateLimiter } = await import('../src/engine/rate-limiter');
    const judge = new OpenRouterJudge({ ...JUDGE_MODELS.jamba, rateLimiter: new SharedRateLimiter(0, 'test') });
    captured = null;
    await judge.scoreAB('hi', 'hello there', scenario, 'turn-1');
    const body = captured as Record<string, unknown> | null;
    assert.ok(body, 'expected a request to be dispatched');
    assert.ok(!('reasoning' in body!), 'non-reasoning judges must send an unchanged body');
  });
});
