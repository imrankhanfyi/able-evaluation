// ============================================================================
// Tests — Generation-Path Retry Helper (Pulse 68)
// ============================================================================

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { withRetries, isRetryableGenerationError, GENERATION_BACKOFF_MS } from '../src/shared/retry';

const noSleep = async (_ms: number) => {};

function failNTimes<T>(n: number, value: T, error: () => Error) {
  let calls = 0;
  const fn = async (): Promise<T> => {
    calls++;
    if (calls <= n) throw error();
    return value;
  };
  return { fn, callCount: () => calls };
}

describe('withRetries', () => {
  it('returns immediately on first success without retrying', async () => {
    const { fn, callCount } = failNTimes(0, 'ok', () => new Error('unused'));
    const result = await withRetries(fn, { isRetryable: () => true, sleep: noSleep });
    assert.equal(result, 'ok');
    assert.equal(callCount(), 1);
  });

  it('retries retryable errors and succeeds within the schedule', async () => {
    const { fn, callCount } = failNTimes(2, 'ok', () => new Error('network down'));
    const slept: number[] = [];
    const events: number[] = [];
    const result = await withRetries(fn, {
      isRetryable: () => true,
      backoffMs: [5, 10, 20],
      sleep: async ms => { slept.push(ms); },
      onRetry: e => events.push(e.attempt),
    });
    assert.equal(result, 'ok');
    assert.equal(callCount(), 3);
    assert.deepEqual(slept, [5, 10]); // waited the first two backoffs only
    assert.deepEqual(events, [1, 2]);
  });

  it('throws the last error once the schedule is exhausted', async () => {
    const { fn, callCount } = failNTimes(99, 'never', () => new Error('still down'));
    await assert.rejects(
      withRetries(fn, { isRetryable: () => true, backoffMs: [1, 1], sleep: noSleep }),
      /still down/,
    );
    assert.equal(callCount(), 3); // backoff length + 1 attempts
  });

  it('throws immediately on a non-retryable error', async () => {
    const { fn, callCount } = failNTimes(99, 'never', () => new Error('bad request'));
    await assert.rejects(
      withRetries(fn, { isRetryable: () => false, backoffMs: [1, 1], sleep: noSleep }),
      /bad request/,
    );
    assert.equal(callCount(), 1);
  });

  it('defaults to the generation backoff schedule (3 retries)', () => {
    assert.equal(GENERATION_BACKOFF_MS.length, 3);
  });
});

describe('isRetryableGenerationError', () => {
  const withStatus = (status: number): Error => {
    const err = new Error(`API error: ${status}`);
    (err as Error & { httpStatus: number }).httpStatus = status;
    return err;
  };

  it('retries 429 and 5xx', () => {
    assert.equal(isRetryableGenerationError(withStatus(429)), true);
    assert.equal(isRetryableGenerationError(withStatus(500)), true);
    assert.equal(isRetryableGenerationError(withStatus(503)), true);
  });

  it('does not retry other 4xx', () => {
    assert.equal(isRetryableGenerationError(withStatus(400)), false);
    assert.equal(isRetryableGenerationError(withStatus(401)), false);
    assert.equal(isRetryableGenerationError(withStatus(404)), false);
  });

  it('retries network-level errors with no HTTP status', () => {
    assert.equal(isRetryableGenerationError(new Error('fetch failed')), true);
    assert.equal(isRetryableGenerationError(new Error('The operation was aborted due to timeout')), true);
    assert.equal(isRetryableGenerationError(new Error('No content in OpenRouter response')), true);
  });

  it('does not retry missing-API-key config errors', () => {
    assert.equal(isRetryableGenerationError(new Error('OPENROUTER_API_KEY environment variable not set')), false);
    assert.equal(isRetryableGenerationError(new Error('GEMINI_API_KEY environment variable not set')), false);
  });
});
