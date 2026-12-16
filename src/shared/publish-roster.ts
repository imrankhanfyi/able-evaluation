/**
 * Pulse 116 — which model results may appear in a PUBLISHED file.
 *
 * Extracted from src/pipeline.ts so it can be tested in BOTH directions. A guard that only ever
 * runs its inactive path in practice is the shape Pulse 112 warns about: asserting that a gate
 * refuses is the direction that passes for free, including when the gate is broken shut. The
 * caller keeps the constant (OPENROUTER_MODELS); this takes the roster as an argument.
 */

/** Anything carrying this suffix belongs to a generation-comparison arm, never to the benchmark. */
export const HISTORICAL_PROFILE_SUFFIX = '-hist';

export interface PublishablePartition<T> {
  published: T[];
  dropped: T[];
}

/**
 * Split model results into what may be published and what may not.
 *
 * Membership of the published roster is the test, NOT the suffix: the roster is what the
 * dashboard actually claims to show, whereas the suffix is a naming convention that could drift.
 * The suffix is then used only as a belt-and-braces assertion by `assertNoHistoricalLeak`.
 */
export function partitionForPublication<T extends { modelProfileId: string }>(
  results: readonly T[],
  publishedRoster: readonly { profileId: string }[],
): PublishablePartition<T> {
  const allowed = new Set(publishedRoster.map(m => m.profileId));
  const published: T[] = [];
  const dropped: T[] = [];
  for (const r of results) {
    (allowed.has(r.modelProfileId) ? published : dropped).push(r);
  }
  return { published, dropped };
}

/**
 * Throws if a historical-arm model survived the filter. A leak here is a wrong public result.
 *
 * Pulse 127 B3: also scans the file's METADATA (when given) for any `-hist` id and for the id of
 * any model that was dropped from this file — a roster file's metadata used to describe all 36
 * models (counts, providers, error and recovery lists). Only metadata is scanned as text, never
 * conversation content, where "-hist" can occur in ordinary prose.
 */
export function assertNoHistoricalLeak(
  published: readonly { modelProfileId: string }[],
  metadata?: unknown,
  droppedProfileIds: readonly string[] = [],
): void {
  if (metadata !== undefined) {
    const text = JSON.stringify(metadata);
    const hits = [...(text.match(/[A-Za-z0-9._-]*-hist(?![a-z])/g) ?? []), ...droppedProfileIds.filter(id => text.includes(`"${id}"`))];
    if (hits.length > 0) {
      throw new Error(
        `Publication guard: the published file's metadata names ${new Set(hits).size} previous-generation ` +
        `id(s): ${[...new Set(hits)].slice(0, 5).join(', ')}`);
    }
  }
  const leaked = published
    .filter(r => r.modelProfileId.endsWith(HISTORICAL_PROFILE_SUFFIX))
    .map(r => r.modelProfileId);
  if (leaked.length > 0) {
    throw new Error(
      `Publication guard: ${leaked.length} historical-arm model(s) survived the published-roster ` +
      `filter: ${leaked.join(', ')}`);
  }
}
