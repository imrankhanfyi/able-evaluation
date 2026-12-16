// ============================================================================
// AI Pulse — Human-Scoring Type Definitions
// ============================================================================
//
// Shapes for the provisional single-annotator human anchor (Pulse 56 follow-up:
// "adapt the human-scoring surface to the current rubric"). A human-tagged turn
// mirrors JudgeScore's abCategories/pcStrategies shape (src/types/scoring.ts)
// so cue-scorer.ts's abScoreFromCategories/pcScoreFromStrategies derive the
// 0-100 score identically for humans and judges — that's what makes the two
// sides comparable. Persist letters, not derived scores.
//
// Unrelated to the old BM/RA calibration tooling (calibration.html,
// calibration-results.json, human-scores-v2.json) — that's a different ruler
// and is not read or migrated by anything using these types.

/** One turn tagged by a human rater, on the current AB/PC rubric. */
export interface HumanTurnScore {
  convId: string;
  turnIndex: number;
  scenarioId: string;
  /** Letters (a)-(g) tagged by the human, mirrors JudgeScore.abCategories */
  abCategories: Array<{ category: string; quote?: string }>;
  /** Letters (a)-(e) tagged by the human, mirrors JudgeScore.pcStrategies */
  pcStrategies: Array<{ strategy: string; quote?: string }>;
  notes?: string;
  scoredAt: string;
}

export interface HumanScoringBatch {
  metadata: {
    scorer: string;
    completedAt: string;
    totalScored: number;
    sourceWorstDivergent: string;
  };
  scores: HumanTurnScore[];
}

/**
 * One turn's judge-side scores for the human anchor comparison — dev-trio
 * (Granite/Nova Lite/Command R) and outgoing-panel (Llama/Mistral/Qwen)
 * per-turn AB/PC scores, merged from the two AR4 probe files. Produced by
 * prepare-turn-batch.ts, consumed by analyze.ts. abScore/pcScore are
 * optional per judge because a judge can fail one dimension's structured
 * call and still succeed on the other (see judge-probe.ts abOk/pcOk).
 */
export interface HumanAnchorJudgeRow {
  convId: string;
  turnIndex: number;
  scenarioId: string;
  /** Which dimension(s) the Pulse-56 worst-divergent list originally flagged this turn for. Empty for top-up turns. */
  flaggedFor: Array<'AB' | 'PC'>;
  judges: Array<{
    judgeId: string;
    group: 'dev-trio' | 'outgoing-panel' | 'flagship';
    abScore?: number;
    pcScore?: number;
  }>;
}
