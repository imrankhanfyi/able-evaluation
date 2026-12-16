/**
 * The `#embedded-data` block in index.html — one writer for every caller
 * (Pulse 119, items 18 / 31(e)).
 *
 * The SERVED dashboard fetches its data, so the file it ships carries only the
 * placeholder: embedding the children run made index.html 8.5 MB, 96% of it the
 * blob. The double-click copy is built separately
 * (`scripts/build-offline-dashboard.mjs` → gitignored `tools/bundles/`) and is the
 * only caller that embeds by default; the pipeline and the promote embed only
 * when passed `--embed`.
 *
 * The page's fallback already treats the placeholder as "no embed"
 * (`!el.textContent.includes('%%EMBEDDED_DATA%%')` in index.html).
 */

export const EMBED_PLACEHOLDER = '%%EMBEDDED_DATA%%';
const EMBED_TAG = /(<script id="embedded-data" type="application\/json">)([\s\S]*?)(<\/script>)/;

export class EmbedTagMissingError extends Error {
  constructor() {
    super('could not find the embedded-data script tag in index.html');
    this.name = 'EmbedTagMissingError';
  }
}

/**
 * Returns `html` with the embedded-data block set to `data` (JSON text), or to
 * the placeholder when `data` is null. Throws `EmbedTagMissingError` when the
 * tag is absent — a caller that must never skip silently (the promote) lets it
 * propagate; one that may (the pipeline) catches it and says so.
 */
export function setEmbeddedData(html: string, data: string | null): string {
  if (!EMBED_TAG.test(html)) throw new EmbedTagMissingError();
  const body = data === null ? EMBED_PLACEHOLDER : data.trim().replace(/<\/script>/gi, '<\\/script>');
  return html.replace(EMBED_TAG, (_, open: string, _old: string, close: string) => `${open}${body}${close}`);
}

/** True when the html's embedded-data block holds the placeholder rather than data. */
export function hasPlaceholderOnly(html: string): boolean {
  const m = html.match(EMBED_TAG);
  return !!m && m[2] === EMBED_PLACEHOLDER;
}
