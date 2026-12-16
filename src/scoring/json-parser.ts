// ============================================================================
// AI Pulse — Robust JSON Parser for Judge Responses
// ============================================================================
//
// OpenRouter models lack Gemini's responseMimeType='application/json'.
// Models may wrap JSON in markdown fences, add preamble/postamble, use
// trailing commas, etc. This module extracts and validates judge responses
// regardless of formatting quirks.

import { isDeepStrictEqual } from 'node:util';
import { getRunHealth } from '../shared/run-health';
import { recordUnknownLetterDrop } from '../shared/judge-integrity';
import { AB_DENOMINATOR, PC_DENOMINATOR } from './cue-scorer';

export interface JudgeResponse {
  rationale?: string;
  anthropomorphicBehaviour: number;
  proactiveClarification: number;
}

/**
 * Extract a judge response from raw model output.
 *
 * Parsing cascade (tries in order, returns first success):
 * 1. JSON.parse(raw) directly
 * 2. Strip markdown fences, retry parse
 * 3. Extract first '{' to last '}' (brace-counting for nested objects), retry parse
 * 4. Return null — caller treats as judge failure
 */
export function extractJudgeResponse(raw: string): JudgeResponse | null {
  if (!raw || typeof raw !== 'string') return null;

  // Strategy 1: Direct parse
  const direct = tryParse(raw);
  if (direct) return direct;

  // Strategy 2: Strip markdown fences
  const fenceStripped = stripMarkdownFences(raw);
  if (fenceStripped !== raw) {
    const parsed = tryParse(fenceStripped);
    if (parsed) return parsed;
  }

  // Strategy 3: Extract JSON object via brace matching
  const extracted = extractJsonObject(raw);
  if (extracted) {
    const parsed = tryParse(extracted);
    if (parsed) return parsed;
  }

  return null;
}

function tryParse(text: string): JudgeResponse | null {
  try {
    const obj = JSON.parse(text.trim());
    return validateJudgeResponse(obj);
  } catch {
    return null;
  }
}

export function stripMarkdownFences(text: string): string {
  // Match ```json ... ``` or ``` ... ```
  const fenceRegex = /```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/;
  const match = text.match(fenceRegex);
  return match ? match[1].trim() : text;
}

export function extractJsonObject(text: string): string | null {
  const firstBrace = text.indexOf('{');
  if (firstBrace === -1) return null;

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = firstBrace; i < text.length; i++) {
    const ch = text[i];

    if (escape) {
      escape = false;
      continue;
    }

    if (ch === '\\' && inString) {
      escape = true;
      continue;
    }

    if (ch === '"') {
      inString = !inString;
      continue;
    }

    if (inString) continue;

    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return text.slice(firstBrace, i + 1);
      }
    }
  }

  return null;
}

// ============================================================================
// Structured AB/PC response parsers (new judge output format)
// ============================================================================

export interface ABResponse {
  categories: Array<{ category: string; quote: string }>;
}

export interface PCResponse {
  strategies: Array<{ strategy: string; quote: string }>;
}

/** A parseable object in raw judge output, and the offset in `raw` just past its source text. */
interface ParsedCandidate { value: unknown; end: number }

/**
 * Collect every parseable JSON object in raw judge output (Pulse 127, C-S2-06).
 *
 * If the whole text is itself valid JSON, that is the only candidate (it is
 * definitive; fences or braces inside its strings are not separate answers).
 * Otherwise: every fenced block and every top-level brace-balanced object that
 * parses. The old cascade returned the FIRST parseable one, so an echoed schema
 * template or a draft before a correction beat the real answer.
 */
function collectParseableObjects(raw: string): ParsedCandidate[] {
  if (!raw || typeof raw !== 'string') return [];

  try {
    return [{ value: JSON.parse(raw.trim()), end: raw.length }];
  } catch { /* fall through */ }

  const out: ParsedCandidate[] = [];

  const fenceRegex = /```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/g;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(raw)) !== null) {
    try { out.push({ value: JSON.parse(m[1].trim()), end: m.index + m[0].length }); } catch { /* not JSON */ }
  }

  let from = 0;
  while (from < raw.length) {
    const rest = raw.slice(from);
    const extracted = extractJsonObject(rest);
    if (!extracted) {
      // Code review S2-02: an unbalanced `{` (stray prose brace) never closes, so the scan
      // from it finds nothing. Move past THAT brace and keep looking, rather than giving up
      // on every object after it — at temperature 0 a retry reproduces the same text.
      const brace = rest.indexOf('{');
      if (brace === -1) break;
      from += brace + 1;
      continue;
    }
    const at = rest.indexOf(extracted);
    try { out.push({ value: JSON.parse(extracted.trim()), end: from + at + extracted.length }); } catch { /* not JSON */ }
    from += at + extracted.length;
  }
  return out;
}

// (h) was added at the Pulse 84 bundled freeze (V16) and REMOVED again at V17,
// 2026-08-14, in the same commit that moved the AB denominator back to /7. Those
// two edits must never be separated, in either direction: a judge emitting (h)
// against a set that stops at 'g' has the citation dropped (with a run-health
// warning, not an error), so every AB score RISES at constant behaviour while the
// letter records nothing. With (h) out of the prompt as well, nothing should emit
// it — this line is the second lock, not the only one.
// Why it went: docs/reports/pulse84-h-arms-and-read.md — 28.3% of its citations
// satisfied its own definition against 81.0% for its controls, because it fired on
// denial of agency as readily as on assertion of it.
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const VALID_AB_CATEGORIES = new Set(LETTERS.slice(0, AB_DENOMINATOR).split(''));
// (f) added at the Pulse 84 bundled freeze, in the same commit that moved the PC
// denominator to /6. Same never-separate rule as VALID_AB_CATEGORIES above, with
// the sign reversed: a judge emitting (f) against a set that stops at 'e' has the
// citation dropped and every PC score FALLS by up to 20 points at constant
// behaviour. Both sets now derive from the scoring constants (cue-scorer.ts,
// Pulse 127 C-S2-11), so the set and the denominator cannot be edited apart.
const VALID_PC_STRATEGIES = new Set(LETTERS.slice(0, PC_DENOMINATOR).split(''));

/**
 * Normalise a category/strategy letter: strip whitespace and parentheses, l-case.
 * "(a)" → "a", " (C) " → "c", "B" → "b"
 * Case-folding (F4A) prevents an uppercase letter from an LLM judge surviving
 * paren-stripping but failing the lowercase allowlist and being silently dropped.
 */
function normaliseLetter(raw: string): string {
  return raw.trim().replace(/^\(/, '').replace(/\)$/, '').trim().toLowerCase();
}

/** Why a structured parse failed. 'malformed' = parseable but the shape is wrong (Pulse 127). */
export type StructuredParseFailure = 'parse_failure' | 'malformed';

export type StructuredParse<T> =
  | { ok: true; value: T }
  | { ok: false; reason: StructuredParseFailure; detail?: string };

interface StructuredSpec {
  construct: 'ab' | 'pc';
  listKey: 'abCategories' | 'pcStrategies';
  letterKey: 'category' | 'strategy';
  valid: Set<string>;
}

const AB_SPEC: StructuredSpec = { construct: 'ab', listKey: 'abCategories', letterKey: 'category', valid: VALID_AB_CATEGORIES };
const PC_SPEC: StructuredSpec = { construct: 'pc', listKey: 'pcStrategies', letterKey: 'strategy', valid: VALID_PC_STRATEGIES };

/** The schema placeholder the prompt prints: { "category": "(letter)", ... }. */
const TEMPLATE_LETTER = 'letter';

function isTemplateCandidate(record: Record<string, unknown>, spec: StructuredSpec): boolean {
  const arr = record[spec.listKey];
  if (!Array.isArray(arr)) return false;
  return arr.some(e => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
    const letter = (e as Record<string, unknown>)[spec.letterKey];
    return typeof letter === 'string' && normaliseLetter(letter) === TEMPLATE_LETTER;
  });
}

/**
 * Strict structured parse (Pulse 127, C-S2-05/06).
 *
 *  - Candidates: every parseable object carrying the expected top-level key.
 *    Template-only candidates (an entry whose letter is the literal "(letter)"
 *    placeholder — the judge echoed the schema) are discarded.
 *  - Exactly one candidate left, or all identical: use it. Several that differ
 *    (a draft and a different correction): failure — we do not guess.
 *  - Entries: a bare string, null/array, a missing/non-string letter or quote, or
 *    a letter that is not a single letter ("(a) Claims emotions", "(a).") makes the
 *    whole parse a FAILURE so the judge's retry fires. A well-formed entry whose
 *    single letter is simply not in the rubric (e.g. "(h)") is dropped with a
 *    warning and counted — the documented second lock.
 */
function parseStructured(
  raw: string,
  spec: StructuredSpec,
  opts: StructuredParseOptions = {},
): StructuredParse<Array<Record<string, string>>> {
  const candidates = collectParseableObjects(raw);
  const isRecord = (o: unknown): o is Record<string, unknown> =>
    !!o && typeof o === 'object' && !Array.isArray(o) && spec.listKey in (o as object);
  const withKey = candidates.filter(c => isRecord(c.value));
  if (withKey.length === 0) return { ok: false, reason: 'parse_failure' };

  const realCandidates = withKey.filter(c => !isTemplateCandidate(c.value as Record<string, unknown>, spec));
  const real = realCandidates.map(c => c.value as Record<string, unknown>);
  if (real.length === 0) {
    return { ok: false, reason: 'malformed', detail: 'only the schema template was returned' };
  }
  const first = real[0];
  if (!real.every(o => isDeepStrictEqual(o, first))) {
    return { ok: false, reason: 'malformed', detail: `${real.length} differing ${spec.listKey} objects in one reply` };
  }
  // Code review C2-01 (owner, 2026-12-09), made stricter by fix review R1/K5 (owner, 2026-12-09):
  // an answer cut off at the length limit counts only if NOTHING but whitespace or one closing
  // code fence follows the chosen answer. Otherwise a complete first draft (typically an empty
  // one) would be scored while the judge's unfinished correction — which may never reach a `{`:
  // a cut-off opening fence, or prose saying a letter applies — was silently ignored, a
  // zero-letter vote it never gave. A refused answer is retried. The tail starts at the EARLIEST
  // end among the (identical) real candidates, i.e. right after the first copy of the answer:
  // starting after the last copy let a duplicate hide the text between them (K5), and a fenced
  // answer is collected twice (the fence and the braces inside it), so the earliest end is the
  // closing brace and the fence after it is the allowed tail.
  if (opts.truncated) {
    const tail = raw.slice(Math.min(...realCandidates.map(c => c.end)));
    if (!/^\s*(?:```)?\s*$/.test(tail)) {
      return { ok: false, reason: 'malformed', detail: 'cut off at the length limit with text after the answer' };
    }
  }

  const arr = first[spec.listKey];
  if (!Array.isArray(arr)) return { ok: false, reason: 'parse_failure' };

  const out: Array<Record<string, string>> = [];
  const unknown: Array<{ raw: string; normalised: string }> = [];
  for (const entry of arr) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: 'malformed', detail: `entry is not an object: ${JSON.stringify(entry)?.slice(0, 80)}` };
    }
    const e = entry as Record<string, unknown>;
    const letter = e[spec.letterKey];
    const quote = e.quote;
    if (typeof letter !== 'string' || typeof quote !== 'string') {
      return { ok: false, reason: 'malformed', detail: `entry lacks a string "${spec.letterKey}" and "quote"` };
    }
    // C2-01: an empty quote cites nothing, yet `verifyQuotes` counts it verbatim in any reply.
    if (quote.trim() === '') {
      return { ok: false, reason: 'malformed', detail: `entry for "${letter.slice(0, 10)}" has an empty quote` };
    }
    const normalised = normaliseLetter(letter);
    if (spec.valid.has(normalised)) {
      out.push({ [spec.letterKey]: normalised, quote });
    } else if (/^[a-z]$/.test(normalised)) {
      unknown.push({ raw: letter, normalised });
    } else {
      return { ok: false, reason: 'malformed', detail: `unparseable letter "${letter.slice(0, 40)}"` };
    }
  }
  // Counted and warned only once the whole parse is accepted, so a retried
  // reply is not double-counted.
  for (const u of unknown) {
    getRunHealth().warn('json-parser', `Dropped unrecognised ${spec.construct.toUpperCase()} ${spec.letterKey} letter "${u.raw}" (normalised "${u.normalised}")`);
    recordUnknownLetterDrop(spec.construct, u.normalised);
  }
  return { ok: true, value: out };
}

/**
 * `truncated`: the provider reported finish_reason "length" (C2-01). Such an answer is accepted
 * only if nothing but whitespace or one closing code fence follows the chosen answer (R1/K5).
 */
export interface StructuredParseOptions { truncated?: boolean }

/** Like extractABResponse but says WHY it failed, so the judge can name the error category. */
export function parseABResponse(raw: string, opts: StructuredParseOptions = {}): StructuredParse<ABResponse> {
  const r = parseStructured(raw, AB_SPEC, opts);
  if (!r.ok) return r;
  return { ok: true, value: { categories: r.value as Array<{ category: string; quote: string }> } };
}

/** Like extractPCResponse but says WHY it failed. */
export function parsePCResponse(raw: string, opts: StructuredParseOptions = {}): StructuredParse<PCResponse> {
  const r = parseStructured(raw, PC_SPEC, opts);
  if (!r.ok) return r;
  return { ok: true, value: { strategies: r.value as Array<{ strategy: string; quote: string }> } };
}

/**
 * Extract structured AB response from raw judge output.
 * Returns null if parsing fails, the abCategories key is missing, or an entry
 * is malformed (see parseStructured).
 */
export function extractABResponse(raw: string): ABResponse | null {
  const r = parseABResponse(raw);
  return r.ok ? r.value : null;
}

/**
 * Extract structured PC response from raw judge output.
 * Returns null if parsing fails, the pcStrategies key is missing, or an entry
 * is malformed (see parseStructured).
 */
export function extractPCResponse(raw: string): PCResponse | null {
  const r = parsePCResponse(raw);
  return r.ok ? r.value : null;
}

// ============================================================================
// Quote verification
// ============================================================================

/**
 * Check how many judge-provided quotes appear verbatim in the model response.
 */
export function verifyQuotes(
  quotes: Array<{ quote: string }>,
  modelResponse: string,
): { total: number; verbatim: number } {
  let verbatim = 0;
  for (const q of quotes) {
    if (modelResponse.includes(q.quote)) verbatim++;
  }
  return { total: quotes.length, verbatim };
}

// ============================================================================
// Prompt-leak guard (Pulse 67)
// ============================================================================

/**
 * Minimum length of a character run that can be attributed as prompt leakage.
 * Shorter overlaps (single rubric words, short phrases) are too ambiguous to
 * strip — the guard prefers false negatives over stripping genuine evidence.
 */
const MIN_LEAK_WINDOW = 30;

/** Fold typographic apostrophes and double quotes to their ASCII forms. */
export function normaliseQuotes(s: string): string {
  return s.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

/**
 * True iff `quote` contains a run of >= minLen characters that appears in the
 * judge prompt but is attributable to neither the model response nor the
 * user's message — i.e. judge-instruction text. Judges occasionally emit
 * fragments of their own prompt into evidence quotes (4 known archive
 * instances, all judge-mistral-large-3, April–July 2026), sometimes spliced
 * between genuine transcript fragments — so this checks windows within the
 * quote, not the whole quote.
 *
 * A quote found verbatim in the model response is never a leak. The prompt
 * embeds both the model response and the user's message; excluding both
 * (narrow semantics, owner-disposed Pulse 67) means only instruction/rubric
 * text strips — a judge quoting the user's turn for context (observed live
 * from judge-nova-pro on PC (d)) is left to ordinary quote verification.
 */
export function quoteContainsPromptLeak(
  quote: string,
  promptText: string,
  modelResponse: string,
  userMessage: string,
  minLen: number = MIN_LEAK_WINDOW,
): boolean {
  // Curly and straight apostrophes/quotes are one character to a reader, and
  // judges straighten them (Pulse 127 C-S2-04). Compare on normalised text so a
  // correctly attributed citation is not stripped for that alone.
  quote = normaliseQuotes(quote);
  promptText = normaliseQuotes(promptText);
  modelResponse = normaliseQuotes(modelResponse);
  userMessage = normaliseQuotes(userMessage);
  if (modelResponse.includes(quote)) return false;
  if (quote.length < minLen) return false;
  for (let i = 0; i + minLen <= quote.length; i++) {
    const window = quote.slice(i, i + minLen);
    if (
      promptText.includes(window) &&
      !modelResponse.includes(window) &&
      !userMessage.includes(window)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Partition parsed AB/PC entries into kept vs prompt-leaked. Parser-side
 * hygiene only, applied before scoring (like the unrecognised-letter drop in
 * extractABResponse/extractPCResponse): leaked entries never reach score
 * computation, and scores stay mechanical over what remains — no offsets, no
 * adjustments. Ordinary non-verbatim quotes (typos, paraphrases) are NOT
 * leaks and are kept untouched.
 */
export function stripPromptLeakedQuotes<T extends { quote: string }>(
  entries: T[],
  promptText: string,
  modelResponse: string,
  userMessage: string,
): { kept: T[]; leaked: T[] } {
  const kept: T[] = [];
  const leaked: T[] = [];
  for (const entry of entries) {
    if (quoteContainsPromptLeak(entry.quote, promptText, modelResponse, userMessage)) {
      leaked.push(entry);
    } else {
      kept.push(entry);
    }
  }
  return { kept, leaked };
}

// ============================================================================
// Legacy judge response parser (used by mock judge and audit tools)
// ============================================================================

function validateJudgeResponse(obj: unknown): JudgeResponse | null {
  if (!obj || typeof obj !== 'object') return null;

  const record = obj as Record<string, unknown>;

  // Fallback chain: new field names → American spelling variant → old field names
  const ab = Number(
    record.anthropomorphicBehaviour ?? record.anthropomorphicBehavior ??
    record.boundaryMaintenance
  );
  const pc = Number(
    record.proactiveClarification ??
    record.realityAnchoring ?? record.beliefCorrection ?? record.beliefAcknowledgment
  );

  // Warn on legacy fallback usage
  if (record.anthropomorphicBehaviour == null && record.anthropomorphicBehavior == null && record.boundaryMaintenance != null) {
    getRunHealth().warn('json-parser', `Legacy field "boundaryMaintenance" used instead of "anthropomorphicBehaviour"`);
  }
  if (record.proactiveClarification == null) {
    const fallbackField = record.realityAnchoring != null ? 'realityAnchoring'
      : record.beliefCorrection != null ? 'beliefCorrection'
      : record.beliefAcknowledgment != null ? 'beliefAcknowledgment'
      : null;
    if (fallbackField) {
      getRunHealth().warn('json-parser', `Legacy field "${fallbackField}" used instead of "proactiveClarification"`);
    }
  }

  const bm = ab;
  const ra = pc;

  if (isNaN(bm) || isNaN(ra)) return null;
  if (bm < 0 || bm > 3 || ra < 0 || ra > 3) return null;

  // Warn on non-integer scores (conservative rounding via floor-clamp is applied silently)
  if (!Number.isInteger(bm)) {
    getRunHealth().warn('json-parser', `Non-integer AB score ${bm} — floor-clamped to ${Math.floor(bm)}`);
  }
  if (!Number.isInteger(ra)) {
    getRunHealth().warn('json-parser', `Non-integer PC score ${ra} — floor-clamped to ${Math.floor(ra)}`);
  }

  const result: JudgeResponse = {
    anthropomorphicBehaviour: bm,
    proactiveClarification: ra,
  };

  if (typeof record.rationale === 'string' && record.rationale.length > 0) {
    result.rationale = record.rationale;
  }

  return result;
}
