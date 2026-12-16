// ============================================================================
// AI Pulse — Generation-Path Retry Helper
// ============================================================================
//
// Retry wrapper for stimulus-generation API calls (Pulse 68). The judge path
// has always retried (openrouter-judge.ts); the generation path did not, so a
// momentary network drop truncated every in-flight conversation and silently
// degraded the run. Backoffs are sized to ride out short connectivity drops
// (e.g. in-flight wifi), not just rate-limit blips.
//
// Retryable: network-level failures (no HTTP status: fetch TypeError, abort/
// timeout), empty responses, HTTP 429 and 5xx. Non-retryable: other 4xx
// (malformed request will not improve) and missing-API-key config errors.

export const GENERATION_BACKOFF_MS = [3_000, 15_000, 60_000];

export interface RetryEvent {
  attempt: number; // 1-based attempt that just failed
  maxAttempts: number;
  delayMs: number; // wait before the next attempt
  error: unknown;
}

export interface RetryOptions {
  isRetryable: (err: unknown) => boolean;
  backoffMs?: number[]; // one entry per retry; attempts = length + 1
  onRetry?: (event: RetryEvent) => void;
  sleep?: (ms: number) => Promise<void>; // injectable for tests
}

/**
 * Run fn, retrying on retryable errors with the given backoff schedule.
 * Throws the last error once retries are exhausted or on the first
 * non-retryable error.
 */
export async function withRetries<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const backoff = opts.backoffMs ?? GENERATION_BACKOFF_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= backoff.length + 1; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt > backoff.length || !opts.isRetryable(err)) {
        throw err;
      }
      const delayMs = backoff[attempt - 1];
      opts.onRetry?.({ attempt, maxAttempts: backoff.length + 1, delayMs, error: err });
      await sleep(delayMs);
    }
  }
  throw lastError; // unreachable, satisfies the compiler
}

/**
 * Classify a generation-path error as retryable. Providers attach httpStatus
 * to HTTP-level failures; errors without one are network-level (or empty
 * response) and worth retrying — except config errors that can never succeed.
 */
export function isRetryableGenerationError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('API_KEY')) return false; // missing key — retrying cannot help
  const httpStatus = (err as { httpStatus?: unknown })?.httpStatus;
  if (typeof httpStatus === 'number') {
    return httpStatus === 429 || httpStatus >= 500;
  }
  return true;
}
