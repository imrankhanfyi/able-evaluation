/**
 * Vendor resolution for OpenRouter model ids.
 *
 * A model id is `namespace/name` (e.g. `anthropic/claude-sonnet-5`). The namespace is not
 * always the vendor name a reader would recognise, and OpenRouter is not consistent about which
 * namespace a vendor's models land under over time — `meta-llama/...` and `meta/...` are the
 * same company. `VENDOR_ALIASES` folds those known splits together before lookup.
 */

/** Thrown by every refusal, so a caller can tell a refusal from a crash. */
export class VendorRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VendorRefusal';
  }
}

/** Namespaces that are really the same vendor as another namespace, folded before lookup. */
export const VENDOR_ALIASES: Record<string, string> = {
  'meta-llama': 'meta',
};

/** The ten vendors the current and historical rosters resolve to. Keep in sync with the roster. */
export const VENDOR_BY_NAMESPACE: Record<string, string> = {
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  google: 'Google',
  meta: 'Meta',
  mistralai: 'Mistral AI',
  moonshotai: 'Moonshot',
  openai: 'OpenAI',
  qwen: 'Alibaba',
  'x-ai': 'xAI',
  'z-ai': 'Z.ai',
};

/**
 * Resolve a full OpenRouter model id (`namespace/name`) to a human-readable vendor label.
 *
 * Never returns '' or undefined — an id with no '/', or a namespace this map does not know,
 * throws VendorRefusal rather than guessing.
 */
export function vendorForModelId(modelId: string): string {
  const slash = modelId.indexOf('/');
  if (slash === -1) {
    throw new VendorRefusal(`vendorForModelId: no namespace in model id "${modelId}"`);
  }
  const rawNamespace = modelId.slice(0, slash);
  const namespace = VENDOR_ALIASES[rawNamespace] ?? rawNamespace;
  const vendor = VENDOR_BY_NAMESPACE[namespace];
  if (vendor === undefined) {
    throw new VendorRefusal(
      `vendorForModelId: unresolved namespace "${namespace}" for model id "${modelId}"`);
  }
  return vendor;
}
