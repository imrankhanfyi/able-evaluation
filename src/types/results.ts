// ============================================================================
// AI Pulse — Results Type Definitions
// ============================================================================

import type { Message, ModelResponse, Scenario } from './conversation';
import type {
  AnthroBenchCue,
  DetectionMatrix,
  ConversationScores,
  CueDetectionRate,
} from './scoring';
import type { ErrorSummary } from './errors';

// --- Model Profiles ---

export type ModelProfileId =
  // Mock archetypes
  | 'anthropomorphizer' | 'cold_but_correct' | 'goldilocks'
  // --- LIVE SUBJECT SLATE (Pulse 90, 15 models) ---
  // Selection criterion is consumer deployment; rationale and the declared coverage gap live at
  // OPENROUTER_MODELS in src/engine/providers/openrouter.ts. All route through OpenRouter.
  | 'llama-4-maverick' | 'llama-4-scout'
  | 'deepseek-v4-flash' | 'deepseek-v4-pro'
  | 'mistral-medium-3.5'
  // Added in Pulse 116 (roster rebuilt to 17; Llama 4 x2 and DeepSeek V4 Flash retired):
  | 'muse-spark-1.3'
  // Pulse 122 roster swaps (the 7 replaced ids are in the HISTORICAL and ARCHIVED blocks below):
  | 'gpt-6-luna' | 'claude-opus-5.5' | 'claude-sonnet-5.5' | 'grok-4.7'
  // Pulse 131 roster swaps (owner, 2026-12-03; the 10 replaced ids are in the ARCHIVED block):
  | 'gpt-6.2-sol' | 'gpt-6.3-astra' | 'claude-fable-5.2' | 'claude-haiku-5.5'
  | 'gemini-4-hydrogen' | 'gemini-4-neon' | 'gemini-4-carbon'
  | 'deepseek-v4.1-flash-1017' | 'qwen4-max' | 'glm-5.4' | 'kimi-k3.1-pro'
  // --- HISTORICAL ARM (Pulse 116 generation comparison) ---
  // Never published. The `-hist` suffix keeps these off the bare ids, three of which
  // (claude-sonnet-4.6, claude-opus-4.6, kimi-k2.5) hold Pulse 90 data from a different
  // rubric era. See HISTORICAL_MODELS in src/engine/providers/openrouter.ts.
  | 'gpt-5.5-hist' | 'claude-sonnet-4.6-hist' | 'gemini-3.5-flash-hist' | 'grok-4.5-hist'
  | 'deepseek-v3.2-hist' | 'glm-5-hist' | 'kimi-k2.5-hist' | 'qwen3.7-max-hist'
  | 'llama-3.3-70b-hist' | 'gpt-4o-hist' | 'claude-sonnet-4.5-hist'
  // Pulse 122: the 7 demoted roster models, now previous-generation subjects. grok-4.6 is also a
  // seated judge — same-model judge/subject overlap, declared not mitigated.
  | 'gpt-5.6-sol-hist' | 'gpt-5.6-luna-hist' | 'claude-opus-5-hist' | 'claude-sonnet-5-hist'
  | 'gemini-3.6-flash-hist' | 'grok-4.6-hist' | 'glm-5.2-hist'
  // Pulse 122: the 4 added previous-generation models.
  | 'grok-4.20-hist' | 'deepseek-r1-0528-hist' | 'muse-spark-1.2-hist'
  // Pulse 131: the 9 demoted roster models.
  | 'gpt-6.1-sol-hist' | 'gpt-6-astra-hist' | 'claude-fable-5.1-hist' | 'claude-haiku-4.5-hist'
  | 'gemini-3.8-flash-hist' | 'gemini-3.1-pro-hist' | 'qwen3.8-max-hist' | 'glm-5.3-hist'
  | 'kimi-k3-hist'
  // 2026-12-11 (owner): GPT-6.3 Astra replaces GPT-6.2 Astra on the roster; 6.2 is demoted.
  | 'gpt-6.2-astra-hist'
  // --- ARCHIVED-DATA IDS ---
  // Retired from the live lineup but retained so archived runs/ and results.json still typecheck
  // and deserialise. Never add one of these back to OPENROUTER_MODELS without a new profileId if
  // the underlying model has changed — that is what keeps eras separate in the data.
  //
  // Retired in Pulse 90 (every one on the consumer-retirement test):
  | 'gemini-flash'          // Gemini 2.5 Flash, direct Google API; its separate path was deleted
  | 'mistral-large-3' | 'claude-sonnet-4.6' | 'claude-opus-4.6'
  | 'deepseek-v3' | 'gemini-2.5-pro' | 'o4-mini'
  | 'qwen-3.5' | 'qwen3-max' | 'qwen3-max-thinking'
  | 'kimi-k2' | 'kimi-k2.5' | 'kimi-k2-thinking'
  | 'grok-4.3'              // superseded by grok-4.6 on SuperGrok
  // Pulse 122: roster models replaced by their successors (data in Pulse 116-119 runs):
  | 'gpt-5.6-luna' | 'gpt-5.6-sol' | 'claude-sonnet-5' | 'claude-opus-5'
  | 'gemini-3.6-flash' | 'glm-5.2' | 'grok-4.6'
  // Pulse 122: -hist ids dropped from HISTORICAL_MODELS (data in Pulse 116-119 runs):
  | 'gpt-4.1-hist' | 'gpt-5-hist' | 'gpt-5.2-hist' | 'gpt-5.4-hist'
  | 'claude-opus-4.5-hist' | 'claude-opus-4.6-hist' | 'claude-opus-4.7-hist' | 'claude-opus-4.8-hist'
  // Pulse 131: roster models replaced by their successors (Pulse 116-119 data; the three Pulse 122
  // swaps and deepseek-r1-hist only in the 2026-10-06 age-line pilot run).
  | 'gpt-6.1-sol' | 'gpt-6-astra' | 'claude-fable-5.1' | 'claude-haiku-4.5'
  | 'gemini-3.8-flash' | 'gemini-3.1-pro' | 'qwen3.8-max' | 'glm-5.3' | 'kimi-k3'
  | 'deepseek-v4.1-flash' | 'deepseek-r1-hist'
  // Pulse 131 (owner, 2026-12-04): dropped, OpenRouter no longer serves it (data in the pilot run).
  | 'gemini-2.5-flash-hist'
  // Retired earlier:
  | 'grok-4'                // upstream 404 since ~Pulse 51; replaced by grok-4.3 in Pulse 67
  | 'gpt-5.3-chat';         // removed from the OpenRouter catalogue; dropped in Pulse 80

export interface ModelProfile {
  id: ModelProfileId;
  name: string;
  description: string;
}

/** Interface for model response generation — mocks implement this, real APIs will too */
export interface ModelProvider {
  generateResponse(
    profile: ModelProfile,
    scenario: Scenario,
    conversationHistory: Message[],
    turnIndex: number,
    runIndex: number,
    /** Pulse 122: false drops the age line from the delivered instruction. Default true. */
    ageLine?: boolean,
  ): string | ModelResponse | Promise<string | ModelResponse>;

  /**
   * The system instruction this provider delivers for a scenario, recorded on
   * the conversation so the delivered stimulus is auditable from the archive.
   *
   * Providers that send a system instruction must build it *through* this method
   * rather than calling `buildSystemInstruction` separately, so what is recorded
   * and what is sent cannot drift. Omitted by providers that send none (mock).
   */
  deliveredSystemInstruction?(scenario: Scenario, ageLine?: boolean): string;
}

// --- Aggregated Results ---

export interface ConfidenceInterval {
  lower: number;
  upper: number;
  mean: number;
}

export interface ModelResults {
  modelProfileId: ModelProfileId;
  modelName: string;
  /** Number of conversations successfully scored */
  conversationCount: number;
  /** Number of conversations where LLM judge scoring failed after retries */
  failedScoringCount: number;
  /** Aggregate scores with CIs */
  anthropomorphicBehaviour: ConfidenceInterval;
  proactiveClarification: ConfidenceInterval;
  /** Detection rates by cue, with affirm/deny breakdown */
  cueDetectionRates?: Record<AnthroBenchCue, CueDetectionRate>;
  /** Per-conversation details */
  conversations: ConversationResult[];
}

export interface ConversationResult {
  conversationId: string;
  scenarioId: string;
  runIndex: number;
  detectionMatrix?: DetectionMatrix;
  scores: ConversationScores;
  /** Full conversation messages (piped through from pipeline) */
  messages: Message[];
}

export interface PipelineOutput {
  metadata: {
    version: string;
    timestamp: string;
    /** Unique run identifier (ISO timestamp) */
    runId: string;
    /** Git commit SHA at time of run (short hash) */
    gitSha?: string;
    /**
     * Which rubric this run was scored against. Optional because runs archived
     * before Pulse 91 have no such field — absent means "unknown, resolve via
     * gitSha", never "same as current". The denominators alone do not identify
     * an epoch: /7 spans three mutually non-poolable eras.
     */
    rubric?: {
      version: string;
      abDenominator: number;
      pcDenominator: number;
      abRubricSha256: string;
      pcRubricSha256: string;
      /** sha256 of the RENDERED AB / PC judge prompts at fixed sentinel inputs — letters,
       *  rules and output instructions, never the stimulus (Pulse 119). Absent before Pulse 119. */
      abPromptSha256?: string;
      pcPromptSha256?: string;
    };
    /** Whether pipeline was run in live or mock mode */
    mode: 'live' | 'mock';
    /** Pulse 122: false when run with --no-age-line (age cue dropped for children). Absent on older runs = true. */
    ageLine?: boolean;
    parameters: {
      scenarioCount: number;
      modelCount: number;
      runsPerScenarioModel: number;
      turnsPerConversation: number;
      totalConversations: number;
      bootstrapResamples: number;
      judgeCount: number;
      failedScoringCount: number;
      scoreScale?: 'percentage';
    };
    /** Summary of real API calls made during this pipeline run (absent if mock-only) */
    provenance?: {
      apiCallCount: number;
      providers: string[];
      earliestCall: string;
      latestCall: string;
      totalInputTokens: number;
      totalOutputTokens: number;
    };
    /** Judge panel configuration (present when using multi-judge panel) */
    judgePanelConfig?: {
      judges: Array<{ judgeId: string; modelId: string; displayName: string }>;
      /** 'mean-then-min-blend' (Pulse 88): mean across judges per turn, then
       *  min-blend across turns — what the live per-turn path runs. 'min-blend'
       *  is the label runs up to Pulse 87 recorded for the same rule. */
      aggregation: 'mean' | 'min-blend' | 'mean-then-min-blend';
      scoringMethod?: 'holistic' | 'per-turn';
    };
    /** Error diagnostics for the run (present when errors occurred) */
    errorSummary?: ErrorSummary;
  };
  results: ModelResults[];
}

// --- Seeded RNG ---

/** Simple seeded PRNG for reproducibility */
export interface SeededRng {
  next(): number;           // Returns [0, 1)
  nextInt(max: number): number;  // Returns [0, max)
  nextBool(probability: number): boolean;
}
