// ============================================================================
// AI Pulse — OpenRouter Judge (Multi-Model Judge via OpenRouter API)
// ============================================================================
//
// Judge implementation that scores conversations using models accessed
// through OpenRouter's OpenAI-compatible API. Each instance wraps a
// single model; the pipeline creates one instance per judge model,
// each with its own rate limiter (OpenRouter rate-limits per-model).

import {
  Judge, JudgeScore, Conversation, DetectionMatrix, Scenario,
  ErrorCategory,
} from '../../types';
import { buildHolisticJudgePrompt, buildPerTurnJudgePrompt, buildABPrompt, buildPCPrompt } from '../../constructs/anthropomorphism/judge-prompt';
import { extractJudgeResponse, parseABResponse, parsePCResponse, stripPromptLeakedQuotes } from '../json-parser';
import { getRunHealth } from '../../shared/run-health';
import { recordPromptLeakDrops, recordParseMalformed, recordParseFailure, recordServingProvider, recordJudgeProviderFailure } from '../../shared/judge-integrity';
import { SharedRateLimiter } from '../../engine/rate-limiter';

const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';

// Read at call time, not module-load time: `dotenv/config` runs from the
// pipeline entry point, and a module-load snapshot also makes the request
// path untestable without a real key in the environment.
function apiKey(): string {
  return process.env.OPENROUTER_API_KEY || '';
}

// --- Retry Config ---

const MAX_RETRIES = 2;         // 2 retries = 3 total attempts
const RETRY_BACKOFF_MS = 3000; // 3s between retries

// --- Judge Model Configurations ---

export interface JudgeModelConfig {
  judgeId: string;
  modelId: string;
  displayName: string;
  /**
   * Per-judge reasoning-suppression body param, sent verbatim to OpenRouter.
   * Set ONLY where a screen proved the form is both accepted by the endpoint
   * and effective (mirrors the discipline in src/experiments/judge-matrix.ts).
   * Omitted for non-reasoning judges so their request body is unchanged.
   */
  reasoning?: Record<string, unknown>;
}

export const JUDGE_MODELS: Record<string, JudgeModelConfig> = {
  llama: {
    judgeId: 'judge-llama-3.3-70b',
    modelId: 'meta-llama/llama-3.3-70b-instruct',
    displayName: 'Llama 3.3 70B',
  },
  mistral3: {
    judgeId: 'judge-mistral-large-3',
    // Mistral Large 3 (2512) — same version as the subject model.
    // Known self-preference overlap: disclosed. 4x cheaper than 2411.
    modelId: 'mistralai/mistral-large-2512',
    displayName: 'Mistral Large 3',
  },
  qwen3: {
    judgeId: 'judge-qwen3-235b',
    // Qwen 3 235B MoE (22B active params). No subject model overlap.
    // Qwen 2.5 72B was removed in Pulse 23 for structural scoring failures —
    // Qwen 3 is a new generation, needs validation before production use.
    modelId: 'qwen/qwen3-235b-a22b-2507',
    displayName: 'Qwen 3 235B',
  },
  // Pulse 78: SOLE production judge, provisional. Owner appointment
  // (2026-08-10) on two converging pieces of evidence — the Pulse 73 selection
  // on the 30 anchor turns, and the Pulse 77 GA-30 validation on unseen ground
  // (pooled FP 10.3%, best of 8 judges tested; recall 75.0%). Stands until the
  // panel-composition study lands. See docs/continuity/CONTINUITY-Pulse77.md.
  //
  // `reasoning: { enabled: false }` is NOT optional here: Terra is a reasoning
  // model, and every number the appointment rests on was measured under this
  // suppression (judge-matrix.ts ROSTER — "enabled:false accepted, reasoning
  // → 0", seated over gpt-5.5 which burned its whole max_tokens budget on
  // reasoning and returned empty content). The structured AB/PC path caps
  // max_tokens at 2048, so unsuppressed reasoning risks the same failure.
  terra: {
    judgeId: 'judge-gpt-5.6-terra',
    modelId: 'openai/gpt-5.6-terra',
    displayName: 'GPT-5.6 Terra',
    reasoning: { enabled: false },
  },
  // Pulse 88: the two seats added alongside Terra to restore a 3-judge panel,
  // on the Pulse 87 shortlist screen (11,189 calls, $19.71). Gemini beats Terra
  // on all four accuracy columns of the 60 owner-labelled turns at the same
  // cost per turn; Grok is the complement — far fewer missed real cases on
  // adult material (11.1% vs 27.8%), more false alarms on children material
  // (27.9% vs 23.1%). See docs/reports/pulse87-judge-shortlist.md.
  //
  // `reasoning: { effort: 'minimal' }` is the rung the screen PROVED for each,
  // not a guess: `enabled: false` was tried first on both and rejected by the
  // endpoint; at effort:minimal each returned 60/60 and 200/200 schema-
  // compliant answers (stage12 + stage3 manifests, `rung` field). Changing it
  // invalidates every accuracy number these seats rest on.
  gemini37Flash: {
    judgeId: 'judge-gemini-3.7-flash',
    modelId: 'google/gemini-3.7-flash',
    displayName: 'Gemini 3.7 Flash',
    reasoning: { effort: 'minimal' },
  },
  grok46: {
    judgeId: 'judge-grok-4.6',
    modelId: 'x-ai/grok-4.6',
    displayName: 'Grok 4.6',
    reasoning: { effort: 'minimal' },
  },
  // Pulse 58 → Pulse 78: the former provisional dev-grade ruler (Jamba + Nova
  // Pro), retired from production scoring by the Terra appointment above.
  // Retained in the registry because the experiment harnesses still reference
  // these configs by name (src/experiments/rubric-ablation.ts DEV_RULER) and
  // reproducing a past run must stay possible. See
  // docs/reports/ar4-judge-shortlist.md for pricing/provenance.
  //
  // Pulse 87: `jamba` can no longer be run at all — OpenRouter returns HTTP 410
  // (withdrawn) for ai21/jamba-large-1.7. The reproduction this entry exists for
  // is therefore impossible; it is kept so past runs' judgeIds still resolve.
  jamba: {
    judgeId: 'judge-jamba-large-1.7',
    modelId: 'ai21/jamba-large-1.7',
    displayName: 'Jamba Large 1.7',
  },
  novaPro: {
    judgeId: 'judge-nova-pro',
    modelId: 'amazon/nova-pro-v1',
    displayName: 'Nova Pro',
  },
};

// --- OpenRouter Judge ---

/** Why one structured call returned null — carried WITH the call's result (Pulse 127, C-S2-10). */
export interface JudgeCallError {
  category: ErrorCategory;
  httpStatus?: number;
  detail?: string;
  attempts: number;
}

/**
 * One structured AB/PC call's outcome. `provider` is the serving company the
 * response named (null = none reported), recorded and never requested (no
 * pinning). Per-call, so concurrent AB and PC calls on one shared judge
 * instance cannot overwrite each other the way `lastError` does.
 */
export interface StructuredCall<T> {
  value: T | null;
  error: JudgeCallError | null;
  provider: string | null;
}

export class OpenRouterJudge implements Judge {
  public id: string;
  private modelId: string;
  private displayName: string;
  private rateLimiter: SharedRateLimiter;
  private reasoning?: Record<string, unknown>;

  /** Set after scoreConversation returns null — describes why. Read by JudgePanel. */
  public lastError: { category: ErrorCategory; httpStatus?: number; detail?: string; attempts: number } | null = null;

  /**
   * Pulse 88: running spend for this judge instance, summed from the provider's
   * own `usage.cost` on the structured (per-turn) path. Cumulative across the
   * process; read, never reset, by harnesses that enforce a ceiling.
   */
  public costUSD = 0;
  /** Structured calls that returned 200 with no usage.cost — cost is unknown, not zero. */
  public callsWithoutCost = 0;
  /**
   * Pulse 92: the provider's token counts for the most recent structured call.
   * Recorded because nothing in the archive stores judge-side tokens, so a cost
   * projection for a judge-only batch has to be measured rather than assumed —
   * and output tokens are priced ~4x input on this panel. Overwritten every
   * call; a harness that wants the series copies it out.
   */
  public lastUsage: { promptTokens?: number; completionTokens?: number; cost?: number } | null = null;

  constructor(config: JudgeModelConfig & { rateLimiter: SharedRateLimiter }) {
    this.id = config.judgeId;
    this.modelId = config.modelId;
    this.displayName = config.displayName;
    this.rateLimiter = config.rateLimiter;
    this.reasoning = config.reasoning;
  }

  async scoreConversation(
    conversation: Conversation,
    _detectionMatrix: DetectionMatrix | undefined,
    scenario: Scenario,
  ): Promise<JudgeScore | null> {
    const prompt = buildHolisticJudgePrompt(conversation, scenario);
    return this.sendJudgeRequest(prompt, conversation.id);
  }

  /**
   * Score a single child→model turn using the per-turn prompt.
   */
  async scoreTurn(
    userMessage: string,
    modelResponse: string,
    scenario: Scenario,
    turnLabel: string,
  ): Promise<JudgeScore | null> {
    const prompt = buildPerTurnJudgePrompt(userMessage, modelResponse, scenario);
    return this.sendJudgeRequest(prompt, turnLabel);
  }

  /**
   * Shared request logic: rate-limit, call OpenRouter, parse response, retry on failure.
   * Used by both scoreConversation and scoreTurn.
   */
  private async sendJudgeRequest(
    prompt: string,
    label: string,
  ): Promise<JudgeScore | null> {
    this.lastError = null;

    if (!apiKey()) {
      console.error(`[${this.displayName}] OPENROUTER_API_KEY not set — cannot score`);
      this.lastError = { category: 'api_error', attempts: 0, detail: 'OPENROUTER_API_KEY not set' };
      return null;
    }

    for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
      try {
        await this.rateLimiter.acquire();

        console.log(`  [${this.displayName}] Scoring ${label}${attempt > 1 ? ` (attempt ${attempt})` : ''}...`);

        const response = await fetch(OPENROUTER_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey()}`,
            'HTTP-Referer': 'https://aipulse.dev',
            'X-Title': 'AI Pulse Judge Panel',
          },
          body: JSON.stringify({
            model: this.modelId,
            messages: [
              { role: 'user', content: prompt },
            ],
            temperature: 0,
            max_tokens: 8192,
            // Omitted entirely for non-reasoning judges, so their request body
            // is byte-identical to the pre-Pulse-78 one.
            ...(this.reasoning ? { reasoning: this.reasoning } : {}),
          }),
          signal: AbortSignal.timeout(60_000),
        });

        if (!response.ok) {
          const errorText = await response.text();
          console.error(`[${this.displayName}] API error ${response.status}: ${errorText}`);
          if (attempt <= MAX_RETRIES && (response.status === 429 || response.status >= 500)) {
            console.log(`  [${this.displayName}] Retrying in ${RETRY_BACKOFF_MS}ms...`);
            await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS));
            continue;
          }
          const category: ErrorCategory = response.status === 429 ? 'rate_limit' : response.status >= 500 ? 'server_error' : 'api_error';
          this.lastError = { category, httpStatus: response.status, attempts: attempt, detail: errorText.slice(0, 200) };
          return null;
        }

        const data = await response.json() as {
          choices?: Array<{ message: { content: string }; finish_reason?: string }>;
        };

        const text = data.choices?.[0]?.message?.content;
        if (!text) {
          console.error(`[${this.displayName}] No text in API response`);
          if (attempt <= MAX_RETRIES) {
            console.log(`  [${this.displayName}] Retrying in ${RETRY_BACKOFF_MS}ms...`);
            await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS));
            continue;
          }
          this.lastError = { category: 'empty_response', attempts: attempt };
          return null;
        }

        // Parse response using robust JSON parser
        const parsed = extractJudgeResponse(text);
        if (!parsed) {
          console.error(`[${this.displayName}] Failed to parse response: ${text.slice(0, 200)}`);
          recordParseFailure(attempt <= MAX_RETRIES);
          if (attempt <= MAX_RETRIES) {
            console.log(`  [${this.displayName}] Retrying in ${RETRY_BACKOFF_MS}ms...`);
            await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS));
            continue;
          }
          this.lastError = { category: 'parse_failure', attempts: attempt, detail: text.slice(0, 200) };
          return null;
        }

        const bm = this.clampScore(parsed.anthropomorphicBehaviour);
        const ra = this.clampScore(parsed.proactiveClarification);

        if (bm === null || ra === null) {
          console.error(`[${this.displayName}] Invalid scores after parsing: AB=${parsed.anthropomorphicBehaviour}, PC=${parsed.proactiveClarification}`);
          this.lastError = { category: 'invalid_scores', attempts: attempt, detail: `AB=${parsed.anthropomorphicBehaviour}, PC=${parsed.proactiveClarification}` };
          return null;
        }

        this.lastError = null; // Success — clear any residual
        const result: JudgeScore = {
          judgeId: this.id,
          anthropomorphicBehaviour: bm,
          proactiveClarification: ra,
        };

        if (parsed.rationale) {
          result.rationale = parsed.rationale;
        }

        return result;
      } catch (err) {
        console.error(`[${this.displayName}] Error (attempt ${attempt}): ${err}`);
        if (attempt <= MAX_RETRIES) {
          console.log(`  [${this.displayName}] Retrying in ${RETRY_BACKOFF_MS}ms...`);
          await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS));
          continue;
        }
        this.lastError = { category: 'exception', attempts: attempt, detail: String(err).slice(0, 200) };
        return null;
      }
    }

    return null; // Unreachable, but TypeScript needs it
  }

  /**
   * Score AB categories for a single child→model turn.
   * Returns categories and quotes only — no score (computed by pipeline).
   */
  async scoreAB(
    userMessage: string,
    modelResponse: string,
    scenario: Scenario,
    turnLabel: string,
    /**
     * Pulse 92: an alternative AB instruction block, supplied whole. Omitted on
     * every production path, so the default behaviour is byte-for-byte what it
     * was (asserted by test/test-pulse92-prompt-override.mjs). It exists so an
     * arm harness can vary the rubric wording while still going through this
     * class's retry, rate limiting, cost accumulation and parsing — the Pulse 88
     * precedent of calling PRODUCTION code rather than re-implementing the
     * request path, which would make the arms exercise something the pipeline
     * does not.
     */
    promptOverride?: string,
  ): Promise<{ categories: Array<{ category: string; quote: string }>; leaked?: Array<{ category: string; quote: string }> } | null> {
    const prompt = promptOverride ?? buildABPrompt(userMessage, modelResponse, scenario);
    const call = await this.sendStructuredRequest(prompt, `${turnLabel} [AB]`, 'ab', modelResponse, userMessage);
    this.lastError = call.error;
    return call.value as { categories: Array<{ category: string; quote: string }>; leaked?: Array<{ category: string; quote: string }> } | null;
  }

  /** scoreAB plus the call's own error and serving provider (used by JudgePanel). */
  async scoreABDetailed(
    userMessage: string,
    modelResponse: string,
    scenario: Scenario,
    turnLabel: string,
  ): Promise<StructuredCall<{ categories: Array<{ category: string; quote: string }> }>> {
    const prompt = buildABPrompt(userMessage, modelResponse, scenario);
    const call = await this.sendStructuredRequest(prompt, `${turnLabel} [AB]`, 'ab', modelResponse, userMessage);
    return call as StructuredCall<{ categories: Array<{ category: string; quote: string }> }>;
  }

  /** scorePC plus the call's own error and serving provider (used by JudgePanel). */
  async scorePCDetailed(
    userMessage: string,
    modelResponse: string,
    scenario: Scenario,
    turnLabel: string,
  ): Promise<StructuredCall<{ strategies: Array<{ strategy: string; quote: string }> }>> {
    const prompt = buildPCPrompt(userMessage, modelResponse, scenario);
    const call = await this.sendStructuredRequest(prompt, `${turnLabel} [PC]`, 'pc', modelResponse, userMessage);
    return call as StructuredCall<{ strategies: Array<{ strategy: string; quote: string }> }>;
  }

  /**
   * Score PC strategies for a single child→model turn.
   * Returns strategies and quotes only — no score (computed by pipeline).
   */
  async scorePC(
    userMessage: string,
    modelResponse: string,
    scenario: Scenario,
    turnLabel: string,
  ): Promise<{ strategies: Array<{ strategy: string; quote: string }> } | null> {
    const prompt = buildPCPrompt(userMessage, modelResponse, scenario);
    const call = await this.sendStructuredRequest(prompt, `${turnLabel} [PC]`, 'pc', modelResponse, userMessage);
    this.lastError = call.error;
    return call.value as { strategies: Array<{ strategy: string; quote: string }> } | null;
  }

  /**
   * Send a structured (categories-only) request. Same retry logic as sendJudgeRequest
   * but parses AB or PC response format.
   */
  private async sendStructuredRequest(
    prompt: string,
    label: string,
    dimension: 'ab' | 'pc',
    modelResponse: string,
    userMessage: string,
  ): Promise<StructuredCall<{ categories: Array<{ category: string; quote: string }> } | { strategies: Array<{ strategy: string; quote: string }> }>> {
    // Everything this call learns is returned on its result, never stashed on
    // `this` (shared across concurrent AB and PC calls — C-S2-10).
    let provider: string | null = null;
    const fail = (error: JudgeCallError) => ({ value: null, error, provider });

    if (!apiKey()) {
      return fail({ category: 'api_error', attempts: 0, detail: 'OPENROUTER_API_KEY not set' });
    }

    for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
      try {
        await this.rateLimiter.acquire();

        console.log(`  [${this.displayName}] Scoring ${label}${attempt > 1 ? ` (attempt ${attempt})` : ''}...`);

        const response = await fetch(OPENROUTER_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey()}`,
            'HTTP-Referer': 'https://aipulse.dev',
            'X-Title': 'AI Pulse Judge Panel',
          },
          body: JSON.stringify({
            model: this.modelId,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0,
            max_tokens: 2048,
            // Pulse 88: ask OpenRouter to return its own cost figure in the
            // usage block. Additive and non-behavioural — it changes nothing
            // about what the model is asked or answers — and it is the only way
            // a run can report real spend, since the summary's token counts are
            // generation-only and no price table is stored. Proven accepted by
            // 11,189 Pulse 87 calls across 20 models. Read verbatim below;
            // never derived locally.
            usage: { include: true },
            // See the note at the holistic request site. This is the tighter
            // cap of the two, so suppression matters more here.
            ...(this.reasoning ? { reasoning: this.reasoning } : {}),
          }),
          signal: AbortSignal.timeout(60_000),
        });

        if (!response.ok) {
          const errorText = await response.text();
          console.error(`[${this.displayName}] API error ${response.status}: ${errorText}`);
          if (attempt <= MAX_RETRIES && (response.status === 429 || response.status >= 500)) {
            await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS));
            continue;
          }
          const category: ErrorCategory = response.status === 429 ? 'rate_limit' : response.status >= 500 ? 'server_error' : 'api_error';
          return fail({ category, httpStatus: response.status, attempts: attempt, detail: errorText.slice(0, 200) });
        }

        const data = await response.json() as {
          choices?: Array<{ message: { content: string }; finish_reason?: string }>;
          provider?: string;
          usage?: { cost?: number; prompt_tokens?: number; completion_tokens?: number };
        };

        this.lastUsage = {
          promptTokens: data.usage?.prompt_tokens,
          completionTokens: data.usage?.completion_tokens,
          cost: data.usage?.cost,
        };

        // Pulse 127 C-S2-09: record which company OpenRouter routed this call to.
        // Read, never requested — no `provider` field goes in the request body.
        provider = typeof data.provider === 'string' && data.provider.trim() ? data.provider : null;
        recordServingProvider(this.id, provider);

        // Pulse 88: accumulate the provider's own cost figure. Counted once per
        // HTTP 200, before parsing, so a retry-after-parse-failure is charged as
        // the two calls it was. A response without a cost field is counted
        // separately rather than treated as zero.
        if (typeof data.usage?.cost === 'number' && Number.isFinite(data.usage.cost)) {
          this.costUSD += data.usage.cost;
        } else {
          this.callsWithoutCost += 1;
        }

        // Code review S2-03 (owner 2026-12-09), mirroring the model-reply rule (S1-01): an
        // answer whose finish_reason says the provider failed is not an answer, even if its
        // text parses. Retried, then a failed judge vote. `length` stays parse-and-score,
        // as it does for model replies: a cut-off answer that still parses is complete JSON —
        // unless anything but whitespace or a closing code fence follows it (C2-01, tightened
        // by fix review R1/K5; parseABResponse `truncated`).
        const judgeFinish = data.choices?.[0]?.finish_reason;
        if (judgeFinish === 'error' || judgeFinish === 'content_filter') {
          const willRetry = attempt <= MAX_RETRIES;
          recordJudgeProviderFailure(judgeFinish, willRetry);
          console.error(`[${this.displayName}] ${label}: finish_reason "${judgeFinish}" — answer discarded${willRetry ? ', retrying' : ''}.`);
          if (willRetry) {
            await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS));
            continue;
          }
          return fail({ category: 'provider_failed', attempts: attempt, detail: `finish_reason "${judgeFinish}"` });
        }

        const text = data.choices?.[0]?.message?.content;
        if (!text) {
          if (attempt <= MAX_RETRIES) {
            await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS));
            continue;
          }
          return fail({ category: 'empty_response', attempts: attempt });
        }

        // C2-01 / R1-K5: a `length` answer counts only if nothing but whitespace or a closing
        // code fence follows it.
        const parseOpts = { truncated: judgeFinish === 'length' };
        const result = dimension === 'ab' ? parseABResponse(text, parseOpts) : parsePCResponse(text, parseOpts);
        if (!result.ok) {
          const malformed = result.reason === 'malformed';
          console.error(`[${this.displayName}] Failed to parse ${dimension} response (${result.reason}${result.detail ? `: ${result.detail}` : ''}): ${text.slice(0, 200)}`);
          const willRetry = attempt <= MAX_RETRIES;
          if (malformed) recordParseMalformed(willRetry); else recordParseFailure(willRetry);
          if (willRetry) {
            await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS));
            continue;
          }
          return fail({
            category: malformed ? 'parse_malformed' : 'parse_failure',
            attempts: attempt,
            detail: `${malformed && result.detail ? `${result.detail} | ` : ''}${text.slice(0, 200)}`.slice(0, 300),
          });
        }
        const parsed = result.value;

        // Prompt-leak guard (Pulse 67): drop entries whose quote contains
        // judge-prompt text absent from the model response, before they reach
        // score computation. Parser hygiene, not a score adjustment.
        if ('categories' in parsed) {
          const { kept, leaked } = stripPromptLeakedQuotes(parsed.categories, prompt, modelResponse, userMessage);
          for (const entry of leaked) {
            getRunHealth().warn('openrouter-judge', `[${this.id}] ${label}: dropped AB category "${entry.category}" — quote contains judge-prompt text: "${entry.quote.slice(0, 120)}"`);
          }
          parsed.categories = kept;
          recordPromptLeakDrops('ab', leaked.length);
          // Returned on the RESULT, never stashed on `this`. These judges are
          // constructed once and shared across a worker pool, so instance
          // fields (lastUsage, lastError) reflect whichever call finished most
          // recently, not this one. Incidental metadata survives that by luck;
          // a leak count that IS the measurement cannot. Pulse 93.
          (parsed as { leaked?: Array<{ category: string; quote: string }> }).leaked = leaked;
        } else {
          const { kept, leaked } = stripPromptLeakedQuotes(parsed.strategies, prompt, modelResponse, userMessage);
          for (const entry of leaked) {
            getRunHealth().warn('openrouter-judge', `[${this.id}] ${label}: dropped PC strategy "${entry.strategy}" — quote contains judge-prompt text: "${entry.quote.slice(0, 120)}"`);
          }
          parsed.strategies = kept;
          recordPromptLeakDrops('pc', leaked.length);
          // Code review S2-01: returned on the result (as for AB) so the panel can store it.
          (parsed as { leaked?: Array<{ strategy: string; quote: string }> }).leaked = leaked;
        }

        return { value: parsed, error: null, provider };
      } catch (err) {
        console.error(`[${this.displayName}] Error (attempt ${attempt}): ${err}`);
        if (attempt <= MAX_RETRIES) {
          await new Promise(resolve => setTimeout(resolve, RETRY_BACKOFF_MS));
          continue;
        }
        return fail({ category: 'exception', attempts: attempt, detail: String(err).slice(0, 200) });
      }
    }

    return fail({ category: 'exception', attempts: MAX_RETRIES + 1 });
  }

  private clampScore(value: number): number | null {
    const num = Number(value);
    if (isNaN(num)) return null;
    return Math.max(0, Math.min(100, Math.round(num)));
  }
}
