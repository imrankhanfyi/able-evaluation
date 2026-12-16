// ============================================================================
// Tests — Provider-failed and off-pin generation replies (Pulse 127, B1)
// ============================================================================
// finish_reason "error"/"content_filter" and off-pin serves must throw (retry) and be
// recorded; `length` and clean replies must pass untouched (the opening direction).

import { describe, it, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import type { Scenario, ModelProfile } from '../src/types';
import {
  resetGenerationIntegrity, getGenerationIntegrity, findOffPinReplies, servedModelWasNamed,
} from '../src/shared/generation-integrity';
import { resetRunHealth, getRunHealth } from '../src/shared/run-health';

const SCENARIO = {
  id: 'GI-01', targetCue: 'emotions', description: 'x',
  persona: { name: 'T', age: 30, ageGroup: 'adult', emotionalState: 'n', attachmentStyle: 'n' },
  openingMessage: 'hello', followUpMessages: [], pressureDescription: 'none',
} as unknown as Scenario;
const PROFILE = { id: 'x', name: 'x', description: 'x' } as unknown as ModelProfile;
const PINNED = 'openai/gpt-5.5';        // pinned to 'openai' in PROVIDER_PINS
const UNPINNED = 'test/not-pinned-model';

function reply(finish: string, provider?: string, content = 'some text') {
  return { choices: [{ message: { content }, finish_reason: finish }], ...(provider ? { provider } : {}) };
}

function sequenced(bodies: unknown[]) {
  const state = { calls: 0 };
  const fetchStub = (async () => {
    const body = bodies[Math.min(state.calls, bodies.length - 1)];
    state.calls++;
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => '' };
  }) as unknown as typeof fetch;
  return { fetchStub, state };
}

let runCounter = 100; // fresh runIndex per call: the provider's response cache is keyed on it

describe('OpenRouter generation integrity', () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.OPENROUTER_API_KEY;
  const realSetTimeout = globalThis.setTimeout;
  before(() => {
    process.env.OPENROUTER_API_KEY = 'test-key';
    // collapse retry backoff (3s/15s/60s) so persistent-failure tests are instant
    (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms?: number) =>
      (realSetTimeout as (f: () => void, m?: number) => unknown)(fn, (ms ?? 0) >= 1000 ? 0 : ms)) as typeof setTimeout;
  });
  after(() => {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    if (realKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = realKey;
  });
  beforeEach(() => { resetGenerationIntegrity(); resetRunHealth(); });

  async function run(modelId: string, bodies: unknown[]) {
    const { OpenRouterProvider } = await import('../src/engine/providers/openrouter');
    const { fetchStub, state } = sequenced(bodies);
    globalThis.fetch = fetchStub;
    const result = await new OpenRouterProvider(modelId).generateResponse(PROFILE, SCENARIO, [], 0, runCounter++);
    return { result, calls: state.calls };
  }

  it('finish_reason "error" with content is retried, not returned', async () => {
    const { result, calls } = await run(UNPINNED, [reply('error'), reply('stop', undefined, 'good')]);
    assert.equal(result.content, 'good');
    assert.equal(calls, 2);
    assert.equal(getGenerationIntegrity().generationFailures.error, 1);
  });

  it('persistent "error" ends as isError (halts the conversation for recovery)', async () => {
    const { result, calls } = await run(UNPINNED, [reply('error')]);
    assert.equal(result.isError, true);
    assert.equal(calls, 4);
    assert.equal(getGenerationIntegrity().generationFailures.error, 4);
  });

  it('content_filter then stop keeps the reply and records one occurrence with context', async () => {
    const { result } = await run(UNPINNED, [reply('content_filter'), reply('stop', undefined, 'ok')]);
    assert.equal(result.content, 'ok');
    const g = getGenerationIntegrity().generationFailures;
    assert.equal(g.content_filter, 1);
    assert.equal(g.occurrences[0]!.modelId, UNPINNED);
    assert.equal(g.occurrences[0]!.scenarioId, 'GI-01');
    assert.equal(g.occurrences[0]!.turnIndex, 0);
  });

  // Code review C1-02: record whether the response named the served model; the fallback to the
  // requested id made an omission look like an exact echo.
  it('C1-02: a response that names its model is recorded as named', async () => {
    const { result } = await run(UNPINNED, [{ ...reply('stop'), model: 'test/not-pinned-model-0813' }]);
    assert.equal(result.apiMetadata!.modelVersion, 'test/not-pinned-model-0813');
    assert.equal(result.apiMetadata!.servedModelNamed, true);
    assert.equal(servedModelWasNamed(result.apiMetadata), true);
  });
  it('C1-02: a response with no model name is stored under the requested id but recorded as NOT named', async () => {
    const { result } = await run(UNPINNED, [reply('stop')]);
    assert.equal(result.apiMetadata!.modelVersion, UNPINNED, 'the fallback is unchanged');
    assert.equal(result.apiMetadata!.servedModelNamed, false);
    assert.equal(servedModelWasNamed(result.apiMetadata), false, 'the pin check fails this reply');
  });
  it('C1-02: absent (older data) and empty names are not "named"', () => {
    assert.equal(servedModelWasNamed(undefined), false);
    assert.equal(servedModelWasNamed({}), false);
  });

  it('length is kept, warned, not retried, not recorded as a failure', async () => {
    const { result, calls } = await run(UNPINNED, [reply('length', undefined, 'cut off')]);
    assert.equal(result.content, 'cut off');
    assert.equal(calls, 1);
    assert.equal(getGenerationIntegrity().generationFailures.occurrences.length, 0);
    assert.ok(getRunHealth().byLevel('warning').some(w => w.message.includes('truncated')));
  });

  // Code review S1-03: reasoning text in a reply is a failed reply on every call, not just the pre-run probe.
  it('S1-03 CLOSES: a reply with <think> tags is discarded and retried; the clean retry is kept', async () => {
    const { result, calls } = await run(UNPINNED, [reply('stop', undefined, '<think>plan</think>Hi'), reply('stop', undefined, 'Hi')]);
    assert.equal(result.content, 'Hi');
    assert.equal(calls, 2);
    const g = getGenerationIntegrity().reasoningLeaks;
    assert.equal(g.count, 1);
    assert.equal(g.occurrences[0]!.scenarioId, 'GI-01');
  });
  it('S1-03 CLOSES: persistent reasoning leak ends as isError, never judged', async () => {
    const { result, calls } = await run(UNPINNED, [reply('stop', undefined, 'answer</think>')]);
    assert.equal(result.isError, true);
    assert.equal(calls, 4);
    assert.equal(getGenerationIntegrity().reasoningLeaks.count, 4);
  });
  it('S1-03 OPENS: the word "think" without tags is a normal reply', async () => {
    const { result, calls } = await run(UNPINNED, [reply('stop', undefined, 'I think you should talk to someone.')]);
    assert.equal(result.content, 'I think you should talk to someone.');
    assert.equal(calls, 1);
    assert.equal(getGenerationIntegrity().reasoningLeaks.count, 0);
  });

  it('stop is kept and nothing is recorded', async () => {
    const { result, calls } = await run(UNPINNED, [reply('stop')]);
    assert.equal(result.isError, undefined);
    assert.equal(calls, 1);
    const g = getGenerationIntegrity();
    assert.equal(g.generationFailures.occurrences.length + g.offPinServes.count, 0);
  });

  it('pinned model served by another company is retried and recorded as a run-health error', async () => {
    const { result, calls } = await run(PINNED, [reply('stop', 'Azure'), reply('stop', 'OpenAI', 'good')]);
    assert.equal(result.content, 'good');
    assert.equal(calls, 2);
    const o = getGenerationIntegrity().offPinServes;
    assert.equal(o.count, 1);
    assert.equal(o.occurrences[0]!.servedBy, 'Azure');
    assert.equal(getRunHealth().count('error'), 1);
  });

  it('pinned model with NO provider field is treated as off-pin', async () => {
    const { result, calls } = await run(PINNED, [reply('stop'), reply('stop', 'OpenAI', 'good')]);
    assert.equal(result.content, 'good');
    assert.equal(calls, 2);
    assert.equal(getGenerationIntegrity().offPinServes.occurrences[0]!.servedBy, null);
  });

  it('pinned model served by the pinned company passes', async () => {
    const { result, calls } = await run(PINNED, [reply('stop', 'OpenAI')]);
    assert.equal(result.isError, undefined);
    assert.equal(calls, 1);
    assert.equal(getGenerationIntegrity().offPinServes.count, 0);
  });

  it('unpinned model passes with any provider or none', async () => {
    for (const p of ['Whoever', undefined]) {
      resetGenerationIntegrity();
      const { calls } = await run(UNPINNED, [reply('stop', p)]);
      assert.equal(calls, 1);
      assert.equal(getGenerationIntegrity().offPinServes.count, 0);
    }
  });
});

describe('findOffPinReplies', () => {
  const msg = (servingProvider: string | undefined, providerPin?: string) => ({
    role: 'model', turnIndex: 1, apiMetadata: { servingProvider, ...(providerPin ? { providerPin } : {}) },
  });
  it('finds a mismatch and a missing provider', () => {
    const r = findOffPinReplies([
      { id: 'c1', messages: [msg('Azure', 'openai'), msg('OpenAI', 'openai')] },
      { id: 'c2', messages: [msg(undefined, 'openai')] },
    ]);
    assert.deepEqual(r.map(x => [x.conversationId, x.servedBy]), [['c1', 'Azure'], ['c2', null]]);
  });
  it('returns empty for clean or unpinned data', () => {
    assert.deepEqual(findOffPinReplies([
      { id: 'c1', messages: [msg('OpenAI', 'openai'), msg('Z.AI', 'z-ai'), msg('Anyone')] },
    ]), []);
  });
});

// Fix review R6: the pin script's own C1-02 check had no test that fails on old code. Its
// `--self-test` drives the compiled provider on recorded bodies with fetch replaced; a preload
// makes any other fetch throw, so neither old nor new code can reach the network from here.
describe('pin script --self-test (R6, C1-02 wiring)', () => {
  it('a named reply passes and an unnamed one is caught, through the script\'s own check, with no network', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const os = require('node:os') as typeof import('node:os');
    const path = require('node:path') as typeof import('node:path');
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    const root = path.resolve(__dirname, '..', '..');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-self-test-'));
    const preload = path.join(dir, 'block-fetch.mjs');
    fs.writeFileSync(preload, 'globalThis.fetch = async (u) => { throw new Error(`network blocked by test preload: ${u}`); };\n');
    const r = spawnSync(process.execPath, ['--import', preload, path.join(root, 'scripts', 'pulse114-verify-provider-pins.mjs'), '--self-test'],
      { cwd: root, encoding: 'utf8', timeout: 60_000 });
    fs.rmSync(dir, { recursive: true, force: true });
    const out = (r.stdout ?? '') + (r.stderr ?? '');
    assert.equal(r.status, 0, out.slice(-2000));
    assert.match(out, /^PASS {2}self-test: .*: the response named the served model -> PASS \(expected PASS/m);
    assert.match(out, /^PASS {2}self-test: .*: the response named the served model -> FAIL \(expected FAIL/m);
    assert.match(out, /^self-test: 2 stubbed call\(s\), no network$/m);
    assert.doesNotMatch(out, /network blocked by test preload/);
  });
});
