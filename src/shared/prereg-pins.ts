// ============================================================================
// AI Pulse — Pre-registered provider pins (code review S1-05, owner 2026-12-09)
// ============================================================================
//
// The live pin check proves each pin SERVES; it cannot see a pin that serves but is not
// the one the run was registered with (a reseller instead of the vendor, a different
// precision). So the pre-registration carries the pin table, and the check compares
// `PROVIDER_PINS` with it in both directions. A re-pin must update both — that is the
// point. The table is found by its heading, never by position.

/** Heading of the pre-registration section that holds the table. */
export const PIN_TABLE_HEADING_RE = /^#{2,4}\s.*provider pins/i;

/**
 * Parse `| \`model id\` | \`pin\` |` rows from the section under the pin-table heading,
 * up to the next heading. Returns null when no such heading exists.
 */
export function parsePreregPinTable(markdown: string): Map<string, string> | null {
  const lines = markdown.split('\n');
  const start = lines.findIndex(l => PIN_TABLE_HEADING_RE.test(l));
  if (start === -1) return null;
  const out = new Map<string, string>();
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^#{1,6}\s/.test(l)) break;
    const m = l.match(/^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/);
    if (!m) continue;
    if (out.has(m[1])) throw new Error(`pre-registered pin table lists ${m[1]} twice`);
    out.set(m[1], m[2]);
  }
  return out;
}

/** Every disagreement between the code's pins and the table; empty = they match exactly. */
export function comparePinsWithPrereg(code: Readonly<Record<string, string>>, table: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  for (const [id, pin] of Object.entries(code)) {
    const reg = table.get(id);
    if (reg === undefined) out.push(`${id}: pinned "${pin}" in code but absent from the pre-registered table`);
    else if (reg !== pin) out.push(`${id}: pinned "${pin}" in code but "${reg}" in the pre-registered table`);
  }
  for (const [id, reg] of table) {
    if (!(id in code)) out.push(`${id}: in the pre-registered table ("${reg}") but has no pin in code`);
  }
  return out;
}
