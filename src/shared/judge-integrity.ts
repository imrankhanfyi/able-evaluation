// ============================================================================
// AI Pulse — Judge Integrity Ledger (Pulse 127, group B2)
// ============================================================================
//
// Module-level run ledger (same pattern as generation-integrity.ts, reset next
// to resetRunHealth in pipeline.ts) for judging-path events that used to leave
// no trace: citations dropped before scoring, parses that failed on a malformed
// shape, conversations failed because a turn had no judge, and which company
// OpenRouter routed each judge seat to. Spread into meta.json and printed after
// the summary. Counts only — nothing here feeds a score.
//
// WHAT THE DROP COUNTS COVER (code review S2-05 / C2-02, owner 2026-12-09: document, don't
// change). `promptLeakDrops` and `unknownLetterDrops` are recorded inside the judge CALL, when its
// answer is accepted — before `JudgePanel` decides whether the seat-turn is kept. If the same
// seat's other call (AB or PC) then fails, the panel discards both, but the drops stay counted
// here; likewise for seat-turns in a conversation later failed for a turn with no judges. So
// these are drops from every accepted answer, including answers later discarded — literally true,
// and an upper bound on the drops that affected scored data. For PROMPT-LEAK drops only, the ones
// that DID affect scored data are the per-seat `promptLeakDropped` citations stored with each kept
// turn (S2-01), which is what the 0.5-point rule reads. Unknown-letter drops have no per-seat
// store: `unknownLetterDrops` is their only record, so for them the upper bound is all there is
// (fix review R5).

export type Construct = 'ab' | 'pc';

export interface JudgeIntegrity {
  /** Citations removed by the prompt-leak guard, per construct — including from answers the panel later discarded (see header, S2-05). */
  promptLeakDrops: { ab: number; pc: number };
  /** Well-formed entries whose letter is not in the rubric (dropped, warned), with the letters — likewise including discarded answers (S2-05). */
  unknownLetterDrops: {
    ab: { count: number; letters: Record<string, number> };
    pc: { count: number; letters: Record<string, number> };
  };
  /** Malformed-shape parse failures: `retries` were followed by a re-ask, `finalFailures` became judge errors. */
  parseMalformed: { retries: number; finalFailures: number };
  /** Plain parse failures (no usable JSON at all): same shape and meaning as `parseMalformed`. */
  parseFailures: { retries: number; finalFailures: number };
  /** Conversations marked scoringFailed because some turn had zero surviving seats. */
  conversationsFailedTurnWithoutJudges: number;
  /** Per judge seat: HTTP-200 structured calls by serving provider ("unknown" = none reported). */
  judgeServingProviders: Record<string, Record<string, number>>;
  /**
   * Judge answers whose finish_reason said the provider failed (code review S2-03): same
   * retries/finalFailures meaning as `parseFailures`, kept apart per reason so judge-side
   * safety filtering is counted on its own.
   */
  judgeProviderFailures: {
    error: { retries: number; finalFailures: number };
    content_filter: { retries: number; finalFailures: number };
  };
}

function fresh(): JudgeIntegrity {
  return {
    promptLeakDrops: { ab: 0, pc: 0 },
    unknownLetterDrops: {
      ab: { count: 0, letters: {} },
      pc: { count: 0, letters: {} },
    },
    parseMalformed: { retries: 0, finalFailures: 0 },
    parseFailures: { retries: 0, finalFailures: 0 },
    conversationsFailedTurnWithoutJudges: 0,
    judgeServingProviders: {},
    judgeProviderFailures: {
      error: { retries: 0, finalFailures: 0 },
      content_filter: { retries: 0, finalFailures: 0 },
    },
  };
}

let ledger: JudgeIntegrity = fresh();

export function resetJudgeIntegrity(): void {
  ledger = fresh();
}

export function recordPromptLeakDrops(construct: Construct, n: number): void {
  ledger.promptLeakDrops[construct] += n;
}

export function recordUnknownLetterDrop(construct: Construct, letter: string): void {
  const bucket = ledger.unknownLetterDrops[construct];
  bucket.count += 1;
  bucket.letters[letter] = (bucket.letters[letter] ?? 0) + 1;
}

export function recordParseMalformed(retried: boolean): void {
  if (retried) ledger.parseMalformed.retries += 1;
  else ledger.parseMalformed.finalFailures += 1;
}

export function recordParseFailure(retried: boolean): void {
  if (retried) ledger.parseFailures.retries += 1;
  else ledger.parseFailures.finalFailures += 1;
}

export function recordJudgeProviderFailure(reason: 'error' | 'content_filter', retried: boolean): void {
  const b = ledger.judgeProviderFailures[reason];
  if (retried) b.retries += 1;
  else b.finalFailures += 1;
}

export function recordTurnWithoutJudgesFailure(): void {
  ledger.conversationsFailedTurnWithoutJudges += 1;
}

export function recordServingProvider(seatId: string, provider: string | null | undefined): void {
  const key = provider && provider.trim() ? provider : 'unknown';
  const seat = (ledger.judgeServingProviders[seatId] ??= {});
  seat[key] = (seat[key] ?? 0) + 1;
}

export function getJudgeIntegrity(): JudgeIntegrity {
  return JSON.parse(JSON.stringify(ledger)) as JudgeIntegrity;
}
