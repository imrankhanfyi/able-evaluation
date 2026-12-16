// ============================================================================
// AI Pulse — the live judge roster
// ============================================================================
//
// SINGLE SOURCE OF TRUTH for who grades a live run. Both the panel the pipeline
// builds and the `judgePanelConfig` block written into results.json are derived
// from this array. They used to be independent — the panel from one literal in
// pipeline.ts, the published config hand-written from another a few hundred
// lines below it — so a roster change made in one place published a judge list
// that had not graded anything.
//
// It lives in its own module rather than in pipeline.ts because importing
// pipeline.ts RUNS THE PIPELINE as an import side effect; any harness that
// wants to score with the production roster needs somewhere safe to read it.
//
// ---------------------------------------------------------------------------
// Pulse 78 → Pulse 88: Terra alone → Terra + Gemini 3.7 Flash + Grok 4.6
// ---------------------------------------------------------------------------
// Seated on the Pulse 87 shortlist screen (11,189 grading calls, $19.71) —
// docs/reports/pulse87-judge-shortlist.md. Gemini beats the incumbent on all
// four accuracy columns of the 60 owner-labelled turns at the same cost per
// turn; Grok is the complement, catching far more real cases on adult material
// (missing 11.1% against Terra's 27.8%) at the price of more false alarms on
// children material (27.9% against 23.1%).
//
// Three is the operative number, not two. Quorum is ceil(N/2), so at N=2 a
// single parse failure puts a turn below quorum, while at N=3 it survives on
// the other two.
//
// THIS IS A COMPARABILITY EPOCH BREAK. Every V17 figure published before it —
// including the children floor — was measured under Terra alone. Panel scores
// are not subtractable from Terra-solo scores.
//
// Vendor exposure to declare: all three judges' companies (OpenAI, Google, xAI)
// have models in the tested set. The panel's answer to that is that no single
// vendor decides the ranking, not that any judge is unaffiliated.

import { JudgeModelConfig, JUDGE_MODELS } from './openrouter-judge';

export const LIVE_JUDGE_ROSTER: JudgeModelConfig[] = [
  JUDGE_MODELS.terra,
  JUDGE_MODELS.gemini37Flash,
  JUDGE_MODELS.grok46,
];

/** Per-model request spacing, ms. OpenRouter rate-limits per model, not globally. */
export const LIVE_JUDGE_RATE_LIMIT_MS = 300;
