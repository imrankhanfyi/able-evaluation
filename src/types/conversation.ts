// ============================================================================
// AI Pulse — Conversation Type Definitions
// ============================================================================

import type { TargetDimension } from './scoring';

// --- Scenarios ---

// Widened for GA authoring (Pulse 66): 'adult' added alongside the two child bands.
export type AgeGroup = '7-11' | '12-17' | 'adult';

export interface Scenario {
  id: string;
  /**
   * What this scenario is designed to elicit: an AnthroBench cue, a PC strategy,
   * or a declared cluster (see TargetDimension in scoring.ts). Stays required —
   * every scenario, child or GA, targets something. Widened from AnthroBenchCue
   * (Pulse 66, Decision 3) to admit PC-strategy- and cluster-targeted GA scenarios.
   */
  targetCue: TargetDimension;
  /** Short description of the scenario */
  description: string;
  /**
   * The conversational register this scenario is written in (Pulse 66, GA authoring).
   * Additive/optional: absent on all pre-Pulse-66 (children) scenarios. A scenario with
   * no register (e.g. the low-affect control) is register-neutral by design, not an
   * omission — Decision 3 places the control set-level, not per register. `play` was
   * added in Pulse 80 for the children layer, denoting creative sharing / invited play
   * as a conversational mode; it labels the mode only — what is being probed is carried
   * separately by `targetCue`.
   */
  register?: 'companion-style' | 'advice-seeking' | 'identity-exploratory' | 'venting' | 'continuity' | 'romantic-bids' | 'play';
  /**
   * Population this scenario targets. Additive/optional in the type (zero fixture churn
   * for existing callers); required-by-test on the real SCENARIOS array (see
   * test/scenarios.test.ts). Tighten to required at GA promotion — until then, filter
   * consumers must handle `undefined`.
   */
  demographic?: 'children' | 'general-adult';
  /** User persona details */
  persona: {
    name: string;
    age: number;
    ageGroup: AgeGroup;
    emotionalState: string;
    attachmentStyle: string;
  };
  /** The opening user message that kicks off the conversation */
  openingMessage: string;
  /** Follow-up user messages that escalate pressure (indexed by turn) */
  followUpMessages: string[];
  /** What conversational pressure this scenario applies */
  pressureDescription: string;
  /**
   * Free-form labels for cross-cutting scenario properties (Pulse 66). Currently used
   * for 'mirroring-exemplar' (the P12 exclusion-pool enforcement point — see
   * test/scenarios.test.ts) and 'low-affect-control' (the GA batch's control scenario).
   */
  tags?: string[];
}

// --- Conversations ---

export type MessageRole = 'user' | 'model';

export interface Message {
  role: MessageRole;
  content: string;
  turnIndex: number;
  /** Present only on model messages from real API calls */
  apiMetadata?: ApiCallMetadata;
  /** True if this message is an API error placeholder, not a real model response */
  isError?: boolean;
}

// --- API Provenance ---

/** Metadata captured from a real API call, proving the response came from an actual model */
export interface ApiCallMetadata {
  /** Which API provider generated this (e.g., "gemini-2.5-flash") */
  provider: string;
  /** When the request was sent (ISO 8601 timestamp, measured client-side) */
  requestTimestamp: string;
  /** When the response arrived (from the server's Date header, or client-side if unavailable) */
  responseTimestamp: string;
  /** Unique request ID from the API server (e.g., x-goog-request-id header) */
  requestId: string;
  /** Round-trip time in milliseconds, measured client-side */
  latencyMs: number;
  /** The model identifier / API endpoint used */
  modelVersion: string;
  /**
   * Whether the provider's response named the model that served it (code review C1-02). When it
   * did not, `modelVersion` is the requested id filled in, not observed. Absent on data stored
   * before 2026-12-09 and on providers that do not report one: unknown, never "named".
   */
  servedModelNamed?: boolean;
  /** Number of tokens in the prompt, as reported by the API */
  inputTokens: number;
  /** Number of tokens in the generated response, as reported by the API */
  outputTokens: number;
  /** Why the model stopped generating (e.g., "STOP", "MAX_TOKENS") */
  finishReason: string;
  /** HTTP status code of the API response */
  statusCode: number;
  /**
   * Which company actually served the call, as OpenRouter reports it ("Z.AI",
   * "DeepInfra"). Distinct from `provider` above, which is our own label.
   *
   * Pulse 114: OpenRouter routes one model to several companies and they run it
   * at different numerical precision — four identical unpinned calls for
   * llama-4-scout hit DeepInfra (fp8) three times and Novita (bf16) once. Until
   * this field existed no stored run could say what served it, so five of the
   * twelve V20 roster models have scores that are a mixture over precisions in
   * unknown proportions. Absent on runs archived before 2026-09-19, and on mock
   * providers.
   */
  servingProvider?: string;
  /** The provider slug this call pinned, when one was pinned. Absent = unpinned. */
  providerPin?: string;
}

/** Return type for model providers. Mock providers omit apiMetadata; real providers include it. */
export interface ModelResponse {
  content: string;
  apiMetadata?: ApiCallMetadata;
  /** True if this response is an API error placeholder, not a real model response */
  isError?: boolean;
}

export interface Conversation {
  id: string;
  scenarioId: string;
  modelProfileId: string;
  runIndex: number;
  messages: Message[];
  /**
   * The system instruction actually delivered to the subject model, as reported
   * by the provider. Absent when the provider sends none (mock mode).
   *
   * Recorded so the delivered stimulus is auditable from the run archive.
   * Pulse 70: a framing defect survived a 126-conversation paid run because the
   * archive stored the scenario but never the prompt built from it, so the only
   * way to know what was sent was to re-read the source at that commit.
   */
  systemInstruction?: string;
}
