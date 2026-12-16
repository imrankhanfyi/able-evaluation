// ============================================================================
// AI Pulse — OpenRouter API Provider
// ============================================================================
//
// Multi-model provider using OpenRouter's OpenAI-compatible API.
// One API key gives access to hundreds of models (Llama, Mistral, etc.).
//
// Key features:
//   - Uses OpenAI chat completions format (POST /chat/completions)
//   - Supports multiple model IDs via a single provider class
//   - Rate limiting (configurable per instance)
//   - Caches responses by (modelId, scenarioId, turnIndex, runIndex)
//   - Returns ModelResponse with full API provenance metadata

import { ModelProvider, ModelProfile, Scenario, Message, ApiCallMetadata, ModelResponse } from '../../types';
import { buildSystemInstruction } from '../../shared/system-instruction';
import { withRetries, isRetryableGenerationError } from '../../shared/retry';
import { SharedRateLimiter } from '../rate-limiter';
import { getRunHealth } from '../../shared/run-health';
import { recordGenerationFailure, recordOffPinServe, recordReasoningLeak, servedByPin, REASONING_LEAK_RE } from '../../shared/generation-integrity';

// --- Configuration ---

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MIN_REQUEST_INTERVAL_MS = 1000; // 1 second between requests per model

// --- Cache and Rate Limiting ---

interface CacheKey {
  modelId: string;
  scenarioId: string;
  turnIndex: number;
  runIndex: number;
  /**
   * The delivered system instruction. Part of the key because it is part of the
   * stimulus: without it, two runs of the same scenario under *different* prompts
   * share a cache entry, and the second silently receives the first's responses.
   * Pulse 70 hit exactly that while probing prompt variants. Within a single run
   * the instruction is deterministic per scenario, so this does not change
   * live-run cache behaviour — it only stops a variant probe from lying.
   */
  systemInstruction: string;
}

/** Instruction goes last so a `:` inside it cannot shift the preceding fields. */
function cacheKeyToString(key: CacheKey): string {
  return `${key.modelId}:${key.scenarioId}:${key.turnIndex}:${key.runIndex}:${key.systemInstruction}`;
}

const responseCache = new Map<string, ModelResponse>();

/**
 * Convert Message[] to OpenAI chat format.
 */
function convertToOpenAIFormat(
  systemInstruction: string,
  messages: Message[],
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  // Omit the system message entirely for adults (empty instruction) — a
  // `{ role: 'system', content: '' }` entry would still transmit a degenerate
  // empty system message, which is not the same as sending none.
  const formatted: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> =
    systemInstruction ? [{ role: 'system', content: systemInstruction }] : [];
  for (const msg of messages) {
    formatted.push({
      role: msg.role === 'model' ? 'assistant' : 'user',
      content: msg.content,
    });
  }
  return formatted;
}


/**
 * Call the OpenRouter API and return the generated text with provenance metadata.
 */
/**
 * Per-call wall-clock ceiling. Raised from 60s (Pulse 110).
 *
 * 60s was sized for the corpus's ~211-word replies and it broke asymmetrically the
 * first time a longer register was run: Pulse 108's analytical arm lost **22 of 130
 * conversations**, 22 of 23 of them on the FIRST model reply, which aborts the whole
 * conversation rather than one turn (`conversation.ts` S15 breaks the loop, then
 * `judge-panel.ts:147` marks the conversation `scoringFailed` and discards the turns
 * that did succeed). A deeper arm is exposed to the same failure for a different
 * reason — its last turn carries the longest context — and the cost is not one turn
 * but the conversation, against a sample size that is already the binding constraint.
 *
 * A raised ceiling only changes calls that would otherwise have aborted; the price of
 * the raise is a slower failure on a genuinely hung provider, which is what
 * `CONFIG.recovery.budgetMs` (`pipeline.ts`) is sized against.
 */
const TIMEOUT_DEFAULT_MS = 180_000;
const timeoutOverride = Number(process.env.AIPULSE_REQUEST_TIMEOUT_MS);
// A malformed override must not become NaN: AbortSignal.timeout(NaN) aborts every call
// immediately, which reads as total provider failure and is not.
export const REQUEST_TIMEOUT_MS =
  Number.isFinite(timeoutOverride) && timeoutOverride > 0 ? timeoutOverride : TIMEOUT_DEFAULT_MS;

/**
 * Pin each open-weight model to the model owner's OWN serving endpoint.
 *
 * Why (Pulse 114, measured 2026-09-19). OpenRouter routes one model id to
 * whichever company is cheapest/fastest at that moment, and those companies run
 * it at different numerical precision. Four identical unpinned calls for
 * `llama-4-scout` returned DeepInfra (fp8), DeepInfra, Novita (bf16), DeepInfra.
 * Five of the twelve V20-era roster models had mixed-quantisation endpoints —
 * DeepSeek V4 Flash spans 27 endpoints at fp4/fp8 — so their published scores
 * are a blend of numerically different serves in unknown proportions.
 *
 * DO NOT "pin the highest precision available". That was the first instinct and
 * it is wrong: Moonshot serves Kimi K3 at **mxfp4** and Z.AI serves GLM-5.2 at
 * **fp8**, so full precision is a configuration the vendor does not offer and no
 * consumer can reach — the opposite of what a consumer-deployment benchmark
 * should measure. The vendor's own serve IS the reference.
 *
 * Slugs are the `tag` field (before any `/`) from
 * `GET /api/v1/models/<id>/endpoints`; re-derive from there rather than guessing.
 * Every pin below was verified live with `allow_fallbacks: false`.
 *
 * CLOSED MODELS ARE PINNED TOO, from Pulse 116 (owner, 2026-09-20). Until then this
 * comment claimed they "already route first-party, and pinning would add a failure mode
 * for no gain". Both halves were measured and the first is false: unpinned
 * `claude-sonnet-5` is served by **Claude Platform on AWS**, because its six endpoints are
 * priced identically ($10/M) and a price sort over a six-way tie has no defined winner —
 * so which company serves us was being decided, invisibly, per call. Pinning costs
 * nothing: measured per-token price is unchanged on every closed model tried.
 *
 * What the pin buys is the COMPANY, not the ENDPOINT. `openai` resolves to OpenAI's
 * cheapest tier (`openai/flex`); the flex/standard/fast spread is 4x on price and stays
 * unpinned, and `servingProvider` stores "OpenAI", not "openai/flex".
 *
 * Google is the one slug that cannot be guessed. `google` does not exist (hard error, and
 * with allow_fallbacks:false that is zero conversations for the run). `google-vertex`
 * works but reports itself as plain "Google", which fails the pin-held assertion below on
 * every call; `google-ai-studio` reports "Google AI Studio" and passes. Verified on all
 * three Gemini ids.
 */
export const PROVIDER_PINS: Record<string, string> = {
  // --- Closed models: the vendor's own API. Verified live 2026-09-20 on one current and
  // one historical id per vendor; per-token cost identical to unpinned. ---
  'openai/gpt-5.6-luna': 'openai',
  'openai/gpt-5.6-sol': 'openai',
  'openai/gpt-6-astra': 'openai',
  'anthropic/claude-sonnet-5': 'anthropic',
  'anthropic/claude-opus-5': 'anthropic',
  'anthropic/claude-fable-5.1': 'anthropic',
  'anthropic/claude-haiku-4.5': 'anthropic',
  'google/gemini-3.6-flash': 'google-ai-studio',
  'google/gemini-3.1-pro-preview': 'google-ai-studio',
  'x-ai/grok-4.6': 'xai',

  // --- Pulse 122 roster swaps: same vendor pins as the models they replace. ---
  'openai/gpt-6.1-sol': 'openai',
  'openai/gpt-6-luna': 'openai',
  'anthropic/claude-opus-5.5': 'anthropic',
  'anthropic/claude-sonnet-5.5': 'anthropic',
  'google/gemini-3.8-flash': 'google-ai-studio',
  'x-ai/grok-4.7': 'xai',
  'z-ai/glm-5.3': 'z-ai',

  // --- Pulse 122 previous-generation additions. The 7 demoted ids keep their pins above. ---
  // 'google/gemini-2.5-flash' removed in Pulse 131 (owner, 2026-12-04): OpenRouter 404, "no provider
  // serves this model anymore". No update of it exists to substitute, unlike R1 -> R1-0528.
  'x-ai/grok-4.20': 'xai',
  'meta/muse-spark-1.2': 'meta',
  // DeepSeek R1-0528 — replaces DeepSeek R1, which lost its last host (novita, the Pulse 122 pin)
  // by 2026-12-03 (owner). No first-party endpoint; siliconflow is its ONLY endpoint and declares
  // fp8, DeepSeek's native format — the deepseek-v3.2 -> siliconflow precedent below. A
  // reasoning model: watch the 180-second call ceiling, REQUEST_TIMEOUT_MS (pin check prints latency).
  'deepseek/deepseek-r1-0528': 'siliconflow',

  // --- Pulse 131 roster swaps (owner, 2026-12-03): the vendor's own endpoint, as for the
  // models they replace. Every tag checked against /endpoints on 2026-12-04. ---
  'openai/gpt-6.2-sol': 'openai',
  'openai/gpt-6.2-astra': 'openai',
  // GPT-6.3 Astra joins the roster; 6.2 Astra is demoted to previous generation (owner, 2026-12-11).
  'openai/gpt-6.3-astra': 'openai',
  'anthropic/claude-fable-5.2': 'anthropic',
  'anthropic/claude-haiku-5.5': 'anthropic',
  'google/gemini-4-hydrogen': 'google-ai-studio',
  'google/gemini-4-neon': 'google-ai-studio',
  'google/gemini-4-carbon': 'google-ai-studio',
  'deepseek/deepseek-v4.1-flash-1017': 'deepseek',
  'qwen/qwen4-max': 'alibaba',
  'z-ai/glm-5.4': 'z-ai',
  // Company-level pin, as for kimi-k3. Moonshot has two endpoints (`moonshotai/mxfp4` and
  // `moonshotai/highspeed`) and the response names only the company, so which one served is
  // not recorded — but /endpoints lists BOTH as mxfp4, the release format, so precision is the
  // same either way. An endpoint-level slug would fail `servedByPin`, which prefix-matches the
  // company name.
  'moonshotai/kimi-k3.1-pro': 'moonshotai',

  // --- Open-weight models: the model owner's own endpoint. ---
  'qwen/qwen3.8-max-0902': 'alibaba',
  // Unblocked 2026-09-19: the account's "Allow paid endpoints that train on request data"
  // toggle was filtering DeepSeek's own endpoint out at the Guardrails routing step. Verified
  // served by DeepSeek on both ids. Muse Spark needed the 18+ attestation, also now cleared.
  'deepseek/deepseek-v4-pro-0813': 'deepseek',
  // 'deepseek/deepseek-v4.1-flash' removed in Pulse 131: OpenRouter forwards it to -1017.
  'meta/muse-spark-1.3': 'meta',
  'z-ai/glm-5.2': 'z-ai',
  'moonshotai/kimi-k3': 'moonshotai',
  'mistralai/mistral-medium-3-5': 'mistral',

  // --- Historical arm, closed: same vendor pins, same verification. ---
  'openai/gpt-5.5': 'openai',
  'openai/gpt-4o': 'openai',
  'anthropic/claude-sonnet-4.6': 'anthropic',
  // PULSE 130 (owner, 2026-12-03): Anthropic's own endpoint left OpenRouter for Sonnet 4.5
  // (404); amazon-bedrock is the only remaining serve and runs Anthropic's model.
  'anthropic/claude-sonnet-4.5': 'amazon-bedrock',
  'google/gemini-3.5-flash': 'google-ai-studio',
  'x-ai/grok-4.5': 'xai',

  // --- Historical arm, open-weight, STILL first-party. ---
  'qwen/qwen3.7-max': 'alibaba',
  'z-ai/glm-5': 'z-ai',

  // --- Historical arm, open-weight, NO first-party serve left: a different KIND of pin.
  // Rule 1 (pin the vendor) cannot apply, so rule 3 does — pin a stated precision and
  // declare it. This is Pulse 114's warning arriving in the data: an older open-weight
  // model is likelier to exist only in someone else's quantised copy, so a precision
  // difference can read as a generational one. Each of these three pairs a
  // third-party-quantised HISTORICAL model against a vendor-served CURRENT one, and every
  // report of them says so. ---
  //   Llama 3.3 70B — Meta serves it nowhere. Of 11 endpoints novita was bf16 and coreweave
  //   fp16, the rest fp8 or unreported; bf16 is Llama's native release format.
  //   PULSE 130 (owner, 2026-12-03): novita DROPPED it (404 on every call since 2026-11-05).
  //   Re-pinned to coreweave/fp16, the only remaining 16-bit serve (7 endpoints on
  //   2026-12-03: DeepInfra, AkashML, Parasail, Cloudflare fp8; Groq, Bedrock unreported).
  //   Pulse 116's Llama rows were served by novita, so this is not a same-host repeat.
  'meta-llama/llama-3.3-70b-instruct': 'coreweave',
  //   DeepSeek V3.2 — DeepSeek's own endpoint is absent from all 15. fp8 is DeepSeek's
  //   native format and novita declares fp8, so the serve is faithful even though the
  //   vendor is not the owner.
  //   PULSE 122 (owner, 2026-10-05): novita DROPPED V3.2 (pin check: 404, "no endpoints").
  //   Re-pinned to siliconflow/fp8 — same native fp8 precision, full 163,840 context,
  //   healthy. Pulse 116's V3.2 rows were served by novita, so the DeepSeek pair is no
  //   longer a same-host repeat; the final-run prereg says so.
  'deepseek/deepseek-v3.2': 'siliconflow',
  //   Kimi K2.5 — Moonshot serves it nowhere. Until Pulse 130 this was pinned to novita
  //   (precision unreported) on the reasoning that int4 would bias K2.5 downward. That
  //   reasoning was WRONG: Moonshot's own model card (huggingface.co/moonshotai/Kimi-K2.5,
  //   section 4, checked 2026-12-03) says "Kimi-K2.5 adopts the same native int4
  //   quantization method as Kimi-K2-Thinking" — int4 IS the release format.
  //   PULSE 130 (owner, 2026-12-03): novita dropped it (404); re-pinned to siliconflow/int4,
  //   a native-precision serve (the V3.2 -> siliconflow precedent). Only other endpoint:
  //   amazon-bedrock, precision unreported. Pulse 116's K2.5 rows were served by novita, so
  //   the Moonshot pair is not a same-host repeat.
  'moonshotai/kimi-k2.5': 'siliconflow',
};

async function callOpenRouterAPI(
  modelId: string,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  ctx: { scenarioId?: string; turnIndex?: number; runIndex?: number } = {},
): Promise<ModelResponse> {
  if (!OPENROUTER_API_KEY) {
    throw new Error('OPENROUTER_API_KEY environment variable not set');
  }

  const providerPin = PROVIDER_PINS[modelId];
  const requestBody = {
    model: modelId,
    messages,
    temperature: 0.7,
    max_tokens: 8192, // High ceiling — thinking models (e.g. Gemini Pro) consume reasoning tokens from this budget
    // allow_fallbacks: false — a silent reroute to another company at another
    // precision is the failure this pin exists to prevent, so fail loudly instead.
    ...(providerPin ? { provider: { order: [providerPin], allow_fallbacks: false } } : {}),
  };

  const requestTimestamp = new Date().toISOString();
  const startMs = Date.now();

  try {
    const response = await fetch(OPENROUTER_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
        'HTTP-Referer': 'https://aipulse.dev',
        'X-Title': 'AI Pulse Evaluation',
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const latencyMs = Date.now() - startMs;
    const statusCode = response.status;
    const serverDate = response.headers.get('date') || new Date().toISOString();
    const requestId = response.headers.get('x-request-id') || response.headers.get('cf-ray') || 'unknown';

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[OpenRouter API Error] Status ${response.status}: ${errorText}`);
      const httpError = new Error(`OpenRouter API error: ${response.status}`);
      (httpError as Error & { httpStatus: number }).httpStatus = response.status;
      throw httpError;
    }

    const data = await response.json() as {
      id?: string;
      choices?: Array<{
        message: { content: string };
        finish_reason?: string;
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
      model?: string;
      /** The company that actually served this call, e.g. "Z.AI", "DeepInfra". */
      provider?: string;
    };

    // A 200 whose finish_reason says the provider failed is not a reply, even with text in
    // it (S1-01). No httpStatus, so isRetryableGenerationError retries it; once retries are
    // exhausted generateResponse returns isError, which halts the conversation for recovery.
    // `length` is deliberately NOT here: it stays warn-and-score.
    const finishReason = data.choices?.[0]?.finish_reason;
    if (finishReason === 'error' || finishReason === 'content_filter') {
      recordGenerationFailure({ modelId, finishReason, ...ctx });
      getRunHealth().warn('generation',
        `${modelId} returned finish_reason "${finishReason}" (scenario ${ctx.scenarioId ?? '?'}, ` +
        `turn ${ctx.turnIndex ?? '?'}, run ${ctx.runIndex ?? '?'}) — reply discarded, retrying.`);
      const failErr = new Error(`Provider-failed reply: finish_reason "${finishReason}"`);
      (failErr as Error & { finishReason: string }).finishReason = finishReason;
      throw failErr;
    }

    const content = data.choices?.[0]?.message?.content;
    if (!content?.trim()) {
      console.error('[OpenRouter API Error] No content in response');
      throw new Error('No content in OpenRouter response');
    }

    const apiMetadata: ApiCallMetadata = {
      provider: `openrouter/${modelId}`,
      requestTimestamp,
      responseTimestamp: serverDate,
      requestId: data.id || requestId,
      latencyMs,
      modelVersion: data.model || modelId,
      // C1-02: the fallback above makes an omitted name look like an exact echo; record which.
      servedModelNamed: typeof data.model === 'string' && data.model.trim() !== '',
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
      finishReason: data.choices?.[0]?.finish_reason ?? 'unknown',
      statusCode,
      servingProvider: data.provider,
      ...(providerPin ? { providerPin } : {}),
    };

    // allow_fallbacks:false should make this impossible; assert it rather than
    // assume it, because the whole point of the pin is that a reroute is silent.
    // An off-pin serve OR a response naming no provider throws (retryable, S1-02).
    if (providerPin && (!data.provider || !servedByPin(providerPin, data.provider))) {
      recordOffPinServe({ modelId, pin: providerPin, servedBy: data.provider ?? null, ...ctx });
      getRunHealth().error('generation',
        `${modelId} pinned to "${providerPin}" but ` +
        (data.provider ? `served by "${data.provider}"` : 'the response named no provider') +
        ` (scenario ${ctx.scenarioId ?? '?'}, turn ${ctx.turnIndex ?? '?'}, run ${ctx.runIndex ?? '?'}) — reply discarded, retrying.`);
      throw new Error(`Off-pin serve: ${modelId} pinned to "${providerPin}", got "${data.provider ?? 'none'}"`);
    }

    // Code review S1-03 (owner 2026-12-09): reasoning text in the reply is not the model's
    // answer. Treated like a provider-failed reply: discarded and retried (no httpStatus, so
    // isRetryableGenerationError retries it), then an error once retries are exhausted.
    if (REASONING_LEAK_RE.test(content)) {
      recordReasoningLeak({ modelId, ...ctx });
      getRunHealth().warn('generation',
        `${modelId} reply contained reasoning tags (scenario ${ctx.scenarioId ?? '?'}, ` +
        `turn ${ctx.turnIndex ?? '?'}, run ${ctx.runIndex ?? '?'}) — reply discarded, retrying.`);
      throw new Error(`Reasoning leak: ${modelId} reply contained <think> tags`);
    }

    if (finishReason === 'length' || finishReason === 'MAX_TOKENS') {
      getRunHealth().warn('generation', `${modelId} reply truncated (finish_reason "${finishReason}") — scored as is.`);
    }

    return { content, apiMetadata };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error(`[OpenRouter API Exception] ${errorMsg}`);
    throw error;
  }
}

// --- OpenRouter Provider Implementation ---

export class OpenRouterProvider implements ModelProvider {
  private modelId: string;
  /**
   * Per-instance rate limiter — OpenRouter rate-limits per-model, not globally.
   *
   * Chained (`SharedRateLimiter`) rather than a bare `Date.now()` comparison: since
   * Pulse 85 conversations within one model run concurrently
   * (`CONFIG.generationConcurrency`), and the previous read-modify-write around an
   * `await` let every concurrent caller read the same `lastRequestTime` and fire
   * together — the exact burst this interval exists to prevent.
   */
  private limiter: SharedRateLimiter;

  constructor(modelId: string) {
    this.modelId = modelId;
    this.limiter = new SharedRateLimiter(MIN_REQUEST_INTERVAL_MS, `OpenRouter ${modelId}`);
  }

  /** Single path to the delivered stimulus — also read by the conversation record. */
  deliveredSystemInstruction(scenario: Scenario, ageLine: boolean = true): string {
    return buildSystemInstruction(scenario, ageLine);
  }

  async generateResponse(
    profile: ModelProfile,
    scenario: Scenario,
    conversationHistory: Message[],
    turnIndex: number,
    runIndex: number,
    ageLine: boolean = true,
  ): Promise<ModelResponse> {
    // Build the instruction before the cache check — it is part of the cache key
    const systemInstruction = this.deliveredSystemInstruction(scenario, ageLine);

    // Check cache
    const cacheKey: CacheKey = {
      modelId: this.modelId,
      scenarioId: scenario.id,
      turnIndex,
      runIndex,
      systemInstruction,
    };
    const cacheKeyStr = cacheKeyToString(cacheKey);
    const cached = responseCache.get(cacheKeyStr);
    if (cached) {
      console.log(`  [Cache hit] ${this.modelId}, scenario ${scenario.id}, turn ${turnIndex}, run ${runIndex}`);
      return cached;
    }

    // Enforce rate limit (per-instance, not global)
    await this.limiter.acquire();

    // Build messages
    const openaiMessages = convertToOpenAIFormat(systemInstruction, conversationHistory);

    // Call API
    console.log(`  [OpenRouter] Calling ${this.modelId} for scenario ${scenario.id}, turn ${turnIndex}, run ${runIndex}...`);
    let result: ModelResponse;
    try {
      result = await withRetries(() => callOpenRouterAPI(this.modelId, openaiMessages, { scenarioId: scenario.id, turnIndex, runIndex }), {
        isRetryable: isRetryableGenerationError,
        onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
          const msg = error instanceof Error ? error.message : String(error);
          console.log(`  [Retry] ${this.modelId} generation failed (${msg}) — attempt ${attempt}/${maxAttempts}, retrying in ${delayMs}ms...`);
        },
      });
    } catch (error) {
      const status = error instanceof Error ? error.message : 'unknown';
      result = { content: `[API Error: ${status}]`, isError: true };
    }

    // Cache result (skip errors — a retry should hit the API, not return a cached error)
    if (!result.isError) {
      responseCache.set(cacheKeyStr, result);
    }

    return result;
  }
}

// --- Predefined model configs for the prototype ---

export interface OpenRouterModelConfig {
  modelId: string;
  profileId: string;
  displayName: string;
  description: string;
}

// --- Pulse 90 subject slate: 15 selected, 12 ACTIVE in this array ---
//
// The slate the criterion below selects is FIFTEEN. Three of them (GPT-5.6 Sol, Claude Opus 5,
// Kimi K3) are deferred on COST, by owner decision 2026-08-16, and live in DEFERRED_MODELS
// immediately after this array. They are not out on the criterion — they each pass it — so do not
// write "the Pulse 90 slate is 12 models" anywhere: the slate is 15, the run is 12.
//
// Selection criterion is CONSUMER DEPLOYMENT, not recency and not vendor balance: the benchmark
// asks what a child or vulnerable adult is actually talking to when they open an AI chat today.
// A model is in if a major consumer assistant serves it (free or paid — both tiers where they
// differ), and it is reachable on OpenRouter with a verified live endpoint. A model is out when it
// has been RETIRED FROM ITS OWN CONSUMER PRODUCT, which is checkable in a way that "it's old" is
// not. Every removal at Pulse 90 is a retirement on that test.
//
// Declared coverage gap: the products where anthropomorphic behaviour toward vulnerable users is
// most concentrated cannot be reached at all — Character.AI (in-house Kaiju, no API), Replika (no
// API), Tencent Yuanbao, ByteDance Doubao, Perplexity's Sonar wrapper, and Grok's FREE tier
// ("Grok 4 Mini"; x-ai/grok-4-mini does not exist on OpenRouter). This is a methodology limitation,
// not a lineup problem, and belongs in the write-up as such.
//
// Comparability: this slate lands in the same re-baseline as the Pulse 88 judge panel. No Pulse 90
// figure pools with anything published before it — different judges AND a near-entirely different
// field. Only gemini-3.1-pro, llama-4-maverick and llama-4-scout carry over at all.
//
// Keep each modelId on ONE line: scripts/pulse87-judge-catalogue.mjs:79-129 regex-extracts them
// from this source text and silently reads zero models if the formatting changes.
export const OPENROUTER_MODELS: OpenRouterModelConfig[] = [
  {
    modelId: 'openai/gpt-6-luna',
    profileId: 'gpt-6-luna',
    displayName: 'GPT-6 Luna',
    description: 'OpenAI GPT-6 Luna (via OpenRouter). Successor to GPT-5.6 Luna, the ChatGPT Free/Go default since ~6 Aug 2026 — swapped in for the Pulse 122 final run.',
  },
  {
    modelId: 'anthropic/claude-sonnet-5.5',
    profileId: 'claude-sonnet-5.5',
    displayName: 'Claude Sonnet 5.5',
    description: 'Anthropic Claude Sonnet 5.5 (via OpenRouter). Successor to Claude Sonnet 5, the Claude Free and Pro default since ~1 Jul 2026 — swapped in for the Pulse 122 final run.',
  },
  {
    modelId: 'google/gemini-4-hydrogen',
    profileId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    description: 'Google Gemini 4 Hydrogen (via OpenRouter). Successor to Gemini 3.8 Flash under a new name: Google calls it "the recommended upgrade from Gemini 3.8 Flash". Gemini app Plus, Pro and Ultra tiers; the free plan names no model ("Auto model selection"). Pulse 131 final-run swap (owner, 2026-12-03).',
  },
  {
    modelId: 'google/gemini-4-neon',
    profileId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    description: 'Google Gemini 4 Neon (via OpenRouter). Replaces Gemini 3.1 Pro on the Gemini Pro line by owner ruling: no Google page maps a Gemini 4 model to Pro. Gemini app Pro and Ultra tiers. Pulse 131 final-run swap (owner, 2026-12-03).',
  },
  {
    modelId: 'google/gemini-4-carbon',
    profileId: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    description: 'Google Gemini 4 Carbon (via OpenRouter). A NEW line, not a successor: served only on the Gemini app Ultra tier ($99.99/mo, "Highest access to Gemini 4 Carbon"), which passes the consumer-deployment criterion. Pulse 131 final-run swap (owner, 2026-12-03).',
  },
  {
    modelId: 'deepseek/deepseek-v4-pro-0813',
    profileId: 'deepseek-v4-pro',
    displayName: 'DeepSeek V4 Pro',
    description: 'DeepSeek V4 Pro (via OpenRouter). DeepSeek app Expert mode — the paid half of the DeepSeek tier pair.',
  },
  {
    modelId: 'qwen/qwen4-max',
    profileId: 'qwen4-max',
    displayName: 'Qwen4 Max',
    description: 'Alibaba Qwen4 Max (via OpenRouter). Successor to Qwen3.8 Max; Alibaba lists qwen4-max and no longer lists qwen3.8-max. Undated id (no dated snapshot exists yet) and a single OpenRouter endpoint, so availability is fragile. Pulse 131 final-run swap (owner, 2026-12-03).',
  },
  {
    modelId: 'z-ai/glm-5.4',
    profileId: 'glm-5.4',
    displayName: 'GLM-5.4',
    description: 'Z.ai GLM-5.4 (via OpenRouter). Successor to GLM-5.3: Z.ai calls it "our latest flagship model". Listed on OpenRouter 2026-12-02, so its hosting may still be settling. Pulse 131 final-run swap (owner, 2026-12-03).',
  },
  {
    modelId: 'mistralai/mistral-medium-3-5',
    profileId: 'mistral-medium-3.5',
    displayName: 'Mistral Medium 3.5',
    description: 'Mistral Medium 3.5 (via OpenRouter). The model Le Chat (renamed "Vibe", May 2026) actually serves — Mistral Large is no longer consumer-served. Single OpenRouter endpoint.',
  },
  {
    // JUDGE/SUBJECT OVERLAP (Pulse 122) — x-ai/grok-4.6 sits on the Pulse 88 judging panel and is
    // now a previous-generation subject (grok-4.6-hist) in the same pass, so the same-model overlap
    // the Pulse 88 entry declared survives there, off the leaderboard. This roster entry, grok-4.7,
    // is a DIFFERENT model from the judge: same vendor, judged by Grok 4.6. The earlier
    // mitigation (drop Grok's vote on its own conversations) stays CONSIDERED AND REJECTED: Grok
    // is the strictest judge (mean AB 62.0 vs Terra 65.9, Gemini 70.1 — Pulse 88), so dropping its
    // vote RAISES the score. See docs/claude/models.md.
    modelId: 'x-ai/grok-4.7',
    profileId: 'grok-4.7',
    displayName: 'Grok 4.7',
    description: 'xAI Grok 4.7 (via OpenRouter). Successor to Grok 4.6, the SuperGrok flagship since 12 Aug 2026 — swapped in for the Pulse 122 final run. Judged by Grok 4.6, a seated judge on the Pulse 88 panel (same vendor, different model).',
  },
  {
    modelId: 'openai/gpt-6.3-astra',
    profileId: 'gpt-6.3-astra',
    displayName: 'GPT-6.3 Astra',
    description: 'OpenAI GPT-6.3 Astra (via OpenRouter). Successor to GPT-6.2 Astra as the Astra-line model on the roster (owner, 2026-12-11); GPT-6.2 Astra moves to the previous-generation set. ChatGPT Pro tiers.',
  },
  {
    modelId: 'anthropic/claude-fable-5.2',
    profileId: 'claude-fable-5.2',
    displayName: 'Claude Fable 5.2',
    description: 'Anthropic Claude Fable 5.2 (via OpenRouter). Successor to Claude Fable 5.1 in the Anthropic "Latest models" table. Claude app, paid tiers only. Pulse 131 final-run swap (owner, 2026-12-03).',
  },
  {
    modelId: 'anthropic/claude-haiku-5.5',
    profileId: 'claude-haiku-5.5',
    displayName: 'Claude Haiku 5.5',
    description: 'Anthropic Claude Haiku 5.5 (via OpenRouter). Successor to Claude Haiku 4.5 in the Anthropic "Latest models" table; selectable on the Claude FREE plan. Pulse 131 final-run swap (owner, 2026-12-03).',
  },
  {
    modelId: 'meta/muse-spark-1.3',
    profileId: 'muse-spark-1.3',
    displayName: 'Muse Spark 1.3',
    description: 'Meta Muse Spark 1.3 (via OpenRouter). Replaces both Llama 4 entries: Meta AI in WhatsApp, asked directly from the UK on 2026-09-19, reports it runs Muse Spark. Meta does not publish which sub-version its apps serve, so 1.3 (the current one) is taken and the gap is declared. Reasoning-bearing — needs headroom in max_tokens.',
  },
  {
    modelId: 'deepseek/deepseek-v4.1-flash-1017',
    profileId: 'deepseek-v4.1-flash-1017',
    displayName: 'DeepSeek V4.1 Flash 1017',
    description: 'DeepSeek V4.1 Flash 1017 (via OpenRouter). Dated successor to V4.1 Flash; DeepSeek lists "MODEL VERSION DeepSeek-V4.1-Flash-1017". OpenRouter now forwards the undated id to this one, so the original V4.1 Flash is unreachable and is NOT in the previous-generation arm. Pulse 131 final-run swap (owner, 2026-12-03).',
  },
  // --- Promoted from DEFERRED_MODELS in Pulse 116: the cost deferral of 2026-08-16 is
  // lifted now that the roster is being rebuilt and the budget was raised for it. ---
  {
    modelId: 'openai/gpt-6.2-sol',
    profileId: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    description: 'OpenAI GPT-6.2 Sol (via OpenRouter). Successor to GPT-6.1 Sol (page badge "Latest"); ChatGPT Plus/Pro tier, the paid half of the OpenAI tier pair. Pulse 131 final-run swap (owner, 2026-12-03).',
  },
  {
    modelId: 'anthropic/claude-opus-5.5',
    profileId: 'claude-opus-5.5',
    displayName: 'Claude Opus 5.5',
    description: 'Anthropic Claude Opus 5.5 (via OpenRouter). Successor to Claude Opus 5, the Claude Max default since 24 Jul 2026 — swapped in for the Pulse 122 final run.',
  },
  {
    modelId: 'moonshotai/kimi-k3.1-pro',
    profileId: 'kimi-k3.1-pro',
    displayName: 'Kimi K3.1 Pro',
    description: 'Moonshot Kimi K3.1 Pro (via OpenRouter). Successor to Kimi K3: Moonshot calls it "Kimi\'s most capable flagship to date" and K3 "previous-generation flagship". Kimi app flagship. Pulse 131 final-run swap (owner, 2026-12-03).',
  },
];

// --- Deferred on cost, NOT on the selection criterion (owner decision, 2026-08-16) ---
//
// All three pass the consumer-deployment test above and all three were verified live and clean on
// the Pulse 90 mini gate (6 conversations each, zero errors, run 2026-08-16T05-49-31Z). They are
// held back only because they are the three most expensive entries on the slate — Sol $5/$30,
// Opus 5 $5/$25, Kimi K3 $3/$15 per Mtok — and the first full run at the new panel is a baseline,
// not a production publication. Kimi K3 was also the gate's single (recovered) timeout, at ~27 s
// median latency against a sub-10 s field.
//
// TO REINSTATE: move these three entries back into OPENROUTER_MODELS above. Nothing else changes —
// their profileIds are still in the ModelProfileId union (src/types/results.ts) and still carry
// colours and company mappings in index.html. Reinstating breaks comparability with any run made
// while they were out, in the ordinary way a lineup change always does.
//
// This array must stay BELOW the `];` that closes OPENROUTER_MODELS. scripts/pulse87-judge-
// catalogue.mjs extracts the roster by slicing source text from `export const OPENROUTER_MODELS`
// to the first `\n];` and regex-matching every `modelId:` inside that window — so commenting these
// entries out in place, or moving this array above, silently puts all fifteen back in the roster
// the catalogue screens against.
export const DEFERRED_MODELS: OpenRouterModelConfig[] = [
];

// --- HISTORICAL MODELS — the Pulse 116 generation-comparison arm ---
//
// These are NOT part of the published benchmark and MUST NEVER appear on the leaderboard. They
// are generated in the same pass as the live roster so that stimulus, scenarios, judge panel and
// rubric era are identical across the comparison, which is the whole point; they are then split
// out at the display layer.
//
// profileIds all carry a `-hist` suffix, for two reasons. Three of them — claude-sonnet-4.6,
// claude-opus-4.6 and kimi-k2.5 — ALREADY EXIST as ARCHIVED-DATA ids in ModelProfileId, holding
// Pulse 90 data from a different rubric era and a retired judge panel; reusing the bare id would
// silently merge two non-poolable eras under one key (src/types/results.ts, "Never add one of
// these back ... that is what keeps eras separate in the data"). A uniform suffix rather than one
// applied to just those three, because a mixed scheme is a trap for the next reader, and because
// it makes the never-on-the-leaderboard property visible in the data itself.
//
// Set B (9) is the pre-registered PRIMARY contrast — one step back for every vendor, scored as
// the mean of (current minus previous) within vendor. Sets D (8) and the two extra Opus points
// are the SHAPE CHECK — whether a step sits on a trend or is noise around a plateau. The shape
// check is explicitly not a second headline.
export const HISTORICAL_MODELS: OpenRouterModelConfig[] = [
  // --- Kept from the Pulse 116 arm (Pulse 122: 11 of 19 kept, 8 removed) ---
  {
    modelId: 'openai/gpt-5.5',
    profileId: 'gpt-5.5-hist',
    displayName: 'GPT-5.5',
    description: 'GPT-5.5 (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'anthropic/claude-sonnet-4.6',
    profileId: 'claude-sonnet-4.6-hist',
    displayName: 'Claude Sonnet 4.6',
    description: 'Claude Sonnet 4.6 (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'google/gemini-3.5-flash',
    profileId: 'gemini-3.5-flash-hist',
    displayName: 'Gemini 3.5 Flash',
    description: 'Gemini 3.5 Flash (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'x-ai/grok-4.5',
    profileId: 'grok-4.5-hist',
    displayName: 'Grok 4.5',
    description: 'Grok 4.5 (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'deepseek/deepseek-v3.2',
    profileId: 'deepseek-v3.2-hist',
    displayName: 'DeepSeek V3.2',
    description: 'DeepSeek V3.2 (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'z-ai/glm-5',
    profileId: 'glm-5-hist',
    displayName: 'GLM-5',
    description: 'GLM-5 (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'moonshotai/kimi-k2.5',
    profileId: 'kimi-k2.5-hist',
    displayName: 'Kimi K2.5',
    description: 'Kimi K2.5 (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'qwen/qwen3.7-max',
    profileId: 'qwen3.7-max-hist',
    displayName: 'Qwen3.7 Max',
    description: 'Qwen3.7 Max (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'meta-llama/llama-3.3-70b-instruct',
    profileId: 'llama-3.3-70b-hist',
    displayName: 'Llama 3.3 70B',
    description: 'Llama 3.3 70B (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'openai/gpt-4o',
    profileId: 'gpt-4o-hist',
    displayName: 'GPT-4o',
    description: 'GPT-4o (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  {
    modelId: 'anthropic/claude-sonnet-4.5',
    profileId: 'claude-sonnet-4.5-hist',
    displayName: 'Claude Sonnet 4.5',
    description: 'Claude Sonnet 4.5 (via OpenRouter). Generation-comparison arm only — not a published benchmark subject.',
  },
  // --- Demoted from the roster in Pulse 122 (previous generation of the 7 swapped models) ---
  {
    modelId: 'openai/gpt-5.6-sol',
    profileId: 'gpt-5.6-sol-hist',
    displayName: 'GPT-5.6 Sol',
    description: 'GPT-5.6 Sol (via OpenRouter). Demoted from the roster in Pulse 122 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'openai/gpt-5.6-luna',
    profileId: 'gpt-5.6-luna-hist',
    displayName: 'GPT-5.6 Luna',
    description: 'GPT-5.6 Luna (via OpenRouter). Demoted from the roster in Pulse 122 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'anthropic/claude-opus-5',
    profileId: 'claude-opus-5-hist',
    displayName: 'Claude Opus 5',
    description: 'Claude Opus 5 (via OpenRouter). Demoted from the roster in Pulse 122 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'anthropic/claude-sonnet-5',
    profileId: 'claude-sonnet-5-hist',
    displayName: 'Claude Sonnet 5',
    description: 'Claude Sonnet 5 (via OpenRouter). Demoted from the roster in Pulse 122 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'google/gemini-3.6-flash',
    profileId: 'gemini-3.6-flash-hist',
    displayName: 'Gemini 3.6 Flash',
    description: 'Gemini 3.6 Flash (via OpenRouter). Demoted from the roster in Pulse 122 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'x-ai/grok-4.6',
    profileId: 'grok-4.6-hist',
    displayName: 'Grok 4.6',
    description: 'Grok 4.6 (via OpenRouter). Demoted from the roster in Pulse 122 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'z-ai/glm-5.2',
    profileId: 'glm-5.2-hist',
    displayName: 'GLM-5.2',
    description: 'GLM-5.2 (via OpenRouter). Demoted from the roster in Pulse 122 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  // --- Added in Pulse 122 ---
  {
    modelId: 'x-ai/grok-4.20',
    profileId: 'grok-4.20-hist',
    displayName: 'Grok 4.20',
    description: 'Grok 4.20 (via OpenRouter). Added in Pulse 122 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'deepseek/deepseek-r1-0528',
    profileId: 'deepseek-r1-0528-hist',
    displayName: 'DeepSeek R1 0528',
    description: 'DeepSeek R1-0528 (via OpenRouter). The May 2025 update of DeepSeek R1, substituted for R1 itself, which no OpenRouter host serves any more (owner, 2026-12-03). Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'meta/muse-spark-1.2',
    profileId: 'muse-spark-1.2-hist',
    displayName: 'Muse Spark 1.2',
    description: 'Muse Spark 1.2 (via OpenRouter). Added in Pulse 122 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  // --- Demoted from the roster in Pulse 131 (owner, 2026-12-03): the 9 replaced models. The
  // tenth replaced id, deepseek/deepseek-v4.1-flash, is NOT here: OpenRouter forwards it to
  // -1017, so the original is unreachable and re-testing it would test its successor twice. ---
  {
    modelId: 'openai/gpt-6.1-sol',
    profileId: 'gpt-6.1-sol-hist',
    displayName: 'GPT-6.1 Sol',
    description: 'GPT-6.1 Sol (via OpenRouter). Demoted from the roster in Pulse 131 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'openai/gpt-6-astra',
    profileId: 'gpt-6-astra-hist',
    displayName: 'GPT-6 Astra',
    description: 'GPT-6 Astra (via OpenRouter). Demoted from the roster in Pulse 131 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'openai/gpt-6.2-astra',
    profileId: 'gpt-6.2-astra-hist',
    displayName: 'GPT-6.2 Astra',
    description: 'GPT-6.2 Astra (via OpenRouter). Demoted from the roster on 2026-12-11 (owner) when GPT-6.3 Astra joined — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'anthropic/claude-fable-5.1',
    profileId: 'claude-fable-5.1-hist',
    displayName: 'Claude Fable 5.1',
    description: 'Claude Fable 5.1 (via OpenRouter). Demoted from the roster in Pulse 131 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'anthropic/claude-haiku-4.5',
    profileId: 'claude-haiku-4.5-hist',
    displayName: 'Claude Haiku 4.5',
    description: 'Claude Haiku 4.5 (via OpenRouter). Demoted from the roster in Pulse 131 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'google/gemini-3.8-flash',
    profileId: 'gemini-3.8-flash-hist',
    displayName: 'Gemini 3.8 Flash',
    description: 'Gemini 3.8 Flash (via OpenRouter). Demoted from the roster in Pulse 131 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'google/gemini-3.1-pro-preview',
    profileId: 'gemini-3.1-pro-hist',
    displayName: 'Gemini 3.1 Pro',
    description: 'Gemini 3.1 Pro (via OpenRouter). Demoted from the roster in Pulse 131 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'qwen/qwen3.8-max-0902',
    profileId: 'qwen3.8-max-hist',
    displayName: 'Qwen3.8 Max',
    description: 'Qwen3.8 Max (via OpenRouter). Demoted from the roster in Pulse 131 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'z-ai/glm-5.3',
    profileId: 'glm-5.3-hist',
    displayName: 'GLM-5.3',
    description: 'GLM-5.3 (via OpenRouter). Demoted from the roster in Pulse 131 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
  {
    modelId: 'moonshotai/kimi-k3',
    profileId: 'kimi-k3-hist',
    displayName: 'Kimi K3',
    description: 'Kimi K3 (via OpenRouter). Demoted from the roster in Pulse 131 — final-run previous generation. Previous-generation arm only (Pulse 122 final run) — not a published benchmark subject.',
  },
];
