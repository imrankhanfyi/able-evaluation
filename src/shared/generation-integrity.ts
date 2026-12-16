// ============================================================================
// AI Pulse — Generation Integrity Ledger (Pulse 127, group B1)
// ============================================================================
//
// Records two kinds of generation-path failure that a retry can hide:
//   - provider-failed replies (finish_reason "error" / "content_filter"), and
//   - off-pin serves (a pinned model answered by another company, or no
//     provider reported at all).
// Every occurrence is kept, including ones a later retry recovered from, so the
// run archive can say how often they happened. Also holds the pure backstop
// `findOffPinReplies`, which scans stored replies.

export interface GenerationFailureOccurrence {
  modelId: string;
  finishReason: string;
  scenarioId?: string;
  turnIndex?: number;
  runIndex?: number;
}

export interface OffPinOccurrence {
  modelId: string;
  pin: string;
  servedBy: string | null; // null = response named no provider
  scenarioId?: string;
  turnIndex?: number;
  runIndex?: number;
}

/** A reply whose text carried reasoning tags (code review S1-03). */
export interface ReasoningLeakOccurrence {
  modelId: string;
  scenarioId?: string;
  turnIndex?: number;
  runIndex?: number;
}

export interface GenerationIntegrity {
  generationFailures: {
    error: number;
    content_filter: number;
    occurrences: GenerationFailureOccurrence[];
  };
  offPinServes: { count: number; occurrences: OffPinOccurrence[] };
  /** Replies discarded for leaked reasoning text, incl. ones a retry recovered (S1-03). */
  reasoningLeaks: { count: number; occurrences: ReasoningLeakOccurrence[] };
}

let failures: GenerationFailureOccurrence[] = [];
let offPins: OffPinOccurrence[] = [];
let reasoningLeaks: ReasoningLeakOccurrence[] = [];

export function resetGenerationIntegrity(): void {
  failures = [];
  offPins = [];
  reasoningLeaks = [];
}

/**
 * The detector the pre-run pin check has applied to one test reply per model since
 * Pulse 122 (`scripts/pulse114-verify-provider-pins.mjs`), now applied to every reply.
 * A reply carrying it is the model's reasoning, not its answer, and is treated as a
 * failed reply (retried, then an error), never judged.
 */
export const REASONING_LEAK_RE = /<\/?think>/i;

export function recordReasoningLeak(o: ReasoningLeakOccurrence): void {
  reasoningLeaks.push(o);
}

export function recordGenerationFailure(o: GenerationFailureOccurrence): void {
  failures.push(o);
}

export function recordOffPinServe(o: OffPinOccurrence): void {
  offPins.push(o);
}

export function getGenerationIntegrity(): GenerationIntegrity {
  return {
    generationFailures: {
      error: failures.filter(f => f.finishReason === 'error').length,
      content_filter: failures.filter(f => f.finishReason === 'content_filter').length,
      occurrences: [...failures],
    },
    offPinServes: { count: offPins.length, occurrences: [...offPins] },
    reasoningLeaks: { count: reasoningLeaks.length, occurrences: [...reasoningLeaks] },
  };
}

/** Same normalisation the provider uses: lower-case, alphanumerics only. */
export function normaliseProviderName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** True when `servedBy` is the pinned company (prefix match, as OpenRouter names vary). */
export function servedByPin(pin: string, servedBy: string): boolean {
  return normaliseProviderName(servedBy).startsWith(normaliseProviderName(pin));
}

export interface OffPinReply {
  conversationId: string;
  turnIndex: number;
  pin: string;
  servedBy: string | null;
}

/**
 * Backstop scan of stored conversations: every model message carrying a
 * `providerPin` whose `servingProvider` is missing or another company.
 * Messages without a pin (unpinned models, old runs) are never flagged.
 */
export function findOffPinReplies(
  conversations: ReadonlyArray<{
    id: string;
    messages: ReadonlyArray<{
      role: string;
      turnIndex?: number;
      apiMetadata?: { servingProvider?: string; providerPin?: string };
    }>;
  }>,
): OffPinReply[] {
  const out: OffPinReply[] = [];
  for (const c of conversations) {
    for (const m of c.messages) {
      if (m.role !== 'model') continue;
      const pin = m.apiMetadata?.providerPin;
      if (!pin) continue;
      const served = m.apiMetadata?.servingProvider;
      if (!served || !servedByPin(pin, served)) {
        out.push({ conversationId: c.id, turnIndex: m.turnIndex ?? -1, pin, servedBy: served ?? null });
      }
    }
  }
  return out;
}

// --- Served-model consistency (code review S1-02, owner 2026-12-09) ---------
//
// OpenRouter reports which model answered each call (`data.model`, stored as
// `apiMetadata.modelVersion`). The label is often NOT the requested id — dated or
// preview names (`deepseek/deepseek-v4-pro-0813`) are normal — so the check is for
// CONSISTENCY, never equality with the request: every reply a model gave in one
// population must carry one label, and that label must be the same in both
// populations. A switch mid-run (a new variant, a re-route) means two models' replies
// were averaged into one score. Checked at publish time, not during the run, so a
// harmless relabel cannot fail a model mid-run; the operator decides (exclusion with a
// written reason). Error placeholders carry no metadata and are skipped. A response
// that omitted `model` is stored under the requested id by the provider's fallback and
// so counts as its own label — strict on purpose.

/**
 * Code review C1-02 (owner, 2026-12-09): did the provider's response name the model that served
 * it? `modelVersion` falls back to the requested id when the response names none, so an echo and
 * an omission are stored alike; `servedModelNamed` tells them apart. The pre-run pin check fails
 * a reply for which this is not true, since an unnamed reply cannot show a swap. Absent (data
 * stored before the field existed) is not "named".
 */
export function servedModelWasNamed(m: { servedModelNamed?: boolean } | undefined): boolean {
  return m?.servedModelNamed === true;
}

interface ServedLabelMessage { role: string; isError?: boolean; apiMetadata?: { modelVersion?: string } }

/** label → reply count over every non-error model message. */
export function servedModelLabels(
  conversations: ReadonlyArray<{ messages?: ReadonlyArray<ServedLabelMessage> }>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of conversations) {
    for (const m of c.messages ?? []) {
      if (m.role !== 'model' || m.isError) continue;
      const v = m.apiMetadata?.modelVersion;
      if (typeof v !== 'string' || v.length === 0) continue;
      out.set(v, (out.get(v) ?? 0) + 1);
    }
  }
  return out;
}

const fmtLabels = (l: Map<string, number>): string =>
  [...l].map(([k, n]) => `"${k}" (${n})`).join(', ');

/** Refusal text for every model whose replies in ONE population carry more than one served label. */
export function findServedModelSwitches(
  models: ReadonlyArray<{ modelProfileId: string; conversations: ReadonlyArray<{ messages?: ReadonlyArray<ServedLabelMessage> }> }>,
  population?: string,
): string[] {
  const out: string[] = [];
  for (const m of models) {
    const l = servedModelLabels(m.conversations);
    if (l.size > 1) {
      out.push(`${m.modelProfileId}${population ? ` (${population})` : ''} was answered under ${l.size} model names: ` +
        `${fmtLabels(l)}.`);
    }
  }
  return out;
}

/** Refusal text for every model answered under a different single label in each population. */
export function findServedModelPopulationMismatches(
  a: ReadonlyArray<{ modelProfileId: string; conversations: ReadonlyArray<{ messages?: ReadonlyArray<ServedLabelMessage> }> }>,
  b: ReadonlyArray<{ modelProfileId: string; conversations: ReadonlyArray<{ messages?: ReadonlyArray<ServedLabelMessage> }> }>,
  names: [string, string],
): string[] {
  const out: string[] = [];
  for (const ma of a) {
    const mb = b.find(x => x.modelProfileId === ma.modelProfileId);
    if (!mb) continue;
    const la = servedModelLabels(ma.conversations), lb = servedModelLabels(mb.conversations);
    if (la.size !== 1 || lb.size !== 1) continue; // within-population switches are reported separately
    const [ka] = la.keys(), [kb] = lb.keys();
    if (ka !== kb) out.push(`${ma.modelProfileId} was answered as "${ka}" in ${names[0]} but "${kb}" in ${names[1]}.`);
  }
  return out;
}

/** The operator's remedy, appended once to any served-model refusal. */
export const SERVED_MODEL_REMEDY =
  'Its replies come from more than one model, so its score would average them. ' +
  'Publish with --exclude <id> --exclude-reason "<text>" and disclose it, or re-run the whole ' +
  'population. Only for a model merged from a re-run whose name differs between populations: ' +
  '--allow-served-name-change <id> (disclosed in the summary).';
