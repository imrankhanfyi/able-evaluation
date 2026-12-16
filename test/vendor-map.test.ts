import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  VENDOR_BY_NAMESPACE,
  VendorRefusal,
  vendorForModelId,
} from '../src/shared/vendor-map';
import {
  OPENROUTER_MODELS,
  HISTORICAL_MODELS,
  DEFERRED_MODELS,
} from '../src/engine/providers/openrouter';

const ALL_MODEL_IDS = [
  ...new Set([
    ...OPENROUTER_MODELS.map(m => m.modelId),
    ...HISTORICAL_MODELS.map(m => m.modelId),
    ...DEFERRED_MODELS.map(m => m.modelId),
  ]),
];

describe('vendor-map', () => {
  it('resolves every roster model id without throwing, across the current union', () => {
    // Measured 2026-12-04 (Pulse 131): 18 current + 31 historical (49, GPT-6.3 Astra swap 2026-12-11) + 0 deferred. If this fails, the roster
    // moved — fix this number to match, do not fudge the arrays above.
    assert.equal(ALL_MODEL_IDS.length, 49);
    for (const modelId of ALL_MODEL_IDS) {
      assert.doesNotThrow(() => vendorForModelId(modelId), `should resolve "${modelId}"`);
    }
  });

  it('resolves to exactly the ten known vendor labels, no more and no fewer', () => {
    const resolved = new Set(ALL_MODEL_IDS.map(vendorForModelId));
    const expected = new Set(Object.values(VENDOR_BY_NAMESPACE));
    assert.deepEqual([...resolved].sort(), [...expected].sort());
  });

  it('has at least one CURRENT-roster model for every resolved vendor — none is entirely previous-generation', () => {
    const currentVendors = new Set(OPENROUTER_MODELS.map(m => vendorForModelId(m.modelId)));
    const allVendors = new Set(ALL_MODEL_IDS.map(vendorForModelId));
    assert.deepEqual([...currentVendors].sort(), [...allVendors].sort());
  });

  it('folds meta-llama and meta to the same vendor label', () => {
    assert.equal(
      vendorForModelId('meta-llama/llama-3.3-70b-instruct'),
      vendorForModelId('meta/muse-spark-1.3'));
  });

  it('throws VendorRefusal on an unknown namespace', () => {
    assert.throws(() => vendorForModelId('acme/foo'), VendorRefusal);
  });

  it('throws VendorRefusal on an id with no namespace separator', () => {
    assert.throws(() => vendorForModelId('foo'), VendorRefusal);
  });
});
