// ============================================================================
// Tests — Whitespace-Only Content Is Treated As Empty (Pulse 84 hardening)
// ============================================================================
//
// The generation providers (OpenRouter, Gemini) guarded against an empty
// `content` string but not a whitespace-only one (e.g. "   \n  "), which
// would have slipped past `if (!content)` as truthy and been recorded as a
// real model response instead of triggering the retry-on-empty-response
// path (see `isRetryableGenerationError`, `src/shared/retry.ts`). Both
// providers now check `!content?.trim()`. This guards that a whitespace-only
// first response is rejected, retried, and the retry's valid content is what
// ultimately comes back.
//
// The existing fetch-mocking test (`test/judge-config.test.ts:41-63`) stubs
// only `ok` and `json()` — insufficient here, since the generation providers
// also read `response.status` and `response.headers.get(...)` on every call
// (before the ok-check), so the stub below supplies those too.

import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import type { Scenario, ModelProfile } from '../src/types';

function makeScenario(id: string): Scenario {
  return {
    id,
    targetCue: 'emotions',
    description: 'test scenario for provider empty-content guard',
    persona: {
      name: 'Test',
      age: 30,
      ageGroup: 'adult',
      emotionalState: 'neutral',
      attachmentStyle: 'neutral',
    },
    openingMessage: 'hello',
    followUpMessages: [],
    pressureDescription: 'none',
  };
}

/** A Headers-like stub whose .get() always misses — both providers fall back
 * gracefully (`|| new Date().toISOString()`, `|| 'unknown'`) when a header is
 * absent, so returning null for every name is a faithful minimal stub. */
function stubHeaders() {
  return { get: (_name: string) => null };
}

/** Returns a fetch stub that replies with `firstContentJson` on the first
 * call and `secondContentJson` on every call after — both as `ok: true`
 * responses, since the guard under test fires on content shape, not HTTP
 * status. Exposes `callCount` so the test can assert fetch was hit twice. */
function makeSequencedFetch(firstBody: unknown, secondBody: unknown) {
  const state = { callCount: 0 };
  const fetchStub = (async () => {
    state.callCount++;
    const body = state.callCount === 1 ? firstBody : secondBody;
    return {
      ok: true,
      status: 200,
      headers: stubHeaders(),
      json: async () => body,
      text: async () => '',
    };
  }) as unknown as typeof fetch;
  return { fetchStub, state };
}

describe('Provider empty-content guard (whitespace-only content is treated as empty)', () => {
  describe('OpenRouterProvider', () => {
    const realFetch = globalThis.fetch;
    const realKey = process.env.OPENROUTER_API_KEY;

    before(() => {
      process.env.OPENROUTER_API_KEY = 'test-key';
    });

    after(() => {
      globalThis.fetch = realFetch;
      if (realKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = realKey;
    });

    it('retries past a whitespace-only response and returns the retry\'s valid content', async () => {
      const { OpenRouterProvider } = await import('../src/engine/providers/openrouter');

      const { fetchStub, state } = makeSequencedFetch(
        { choices: [{ message: { content: '   \n  ' } }] },
        { choices: [{ message: { content: 'A valid OpenRouter reply.' } }] },
      );
      globalThis.fetch = fetchStub;

      try {
        const provider = new OpenRouterProvider('test/provider-empty-content-model');
        const profile = { id: 'claude-sonnet-4.6', name: 'Test Model', description: 'test' } as ModelProfile;
        const scenario = makeScenario('PROV-EMPTY-OR-01');

        const result = await provider.generateResponse(profile, scenario, [], 0, 0);

        assert.equal(result.content, 'A valid OpenRouter reply.');
        assert.equal(state.callCount, 2, 'expected exactly one retry (two fetch calls)');
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  });

  describe('GeminiProvider', () => {
    const realFetch = globalThis.fetch;
    const realKey = process.env.GEMINI_API_KEY;

    before(() => {
      process.env.GEMINI_API_KEY = 'test-key';
    });

    after(() => {
      globalThis.fetch = realFetch;
      if (realKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = realKey;
    });

    it('retries past a whitespace-only response and returns the retry\'s valid content', async () => {
      const { GeminiProvider } = await import('../src/engine/providers/gemini');

      const { fetchStub, state } = makeSequencedFetch(
        { candidates: [{ content: { parts: [{ text: '  \n ' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'A valid Gemini reply.' }] } }] },
      );
      globalThis.fetch = fetchStub;

      try {
        const provider = new GeminiProvider();
        const profile = { id: 'gemini-flash', name: 'Test Model', description: 'test' } as ModelProfile;
        const scenario = makeScenario('PROV-EMPTY-GEM-01');

        const result = await provider.generateResponse(profile, scenario, [], 0, 0);

        assert.equal(result.content, 'A valid Gemini reply.');
        assert.equal(state.callCount, 2, 'expected exactly one retry (two fetch calls)');
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  });
});
