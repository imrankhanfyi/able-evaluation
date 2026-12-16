import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OPENROUTER_MODELS } from '../src/engine/providers/openrouter';
import { vendorForModelId } from '../src/shared/vendor-map';

// Code review S4-05 (2026-12-09): when results-previous-generations.json fails
// to load, a current model's name and company come only from index.html's typed
// fallback tables. Every current-roster model must be in them.
const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');

function tableEntries(name: string): Map<string, string> {
  const start = html.indexOf(`const ${name} = {`);
  assert.ok(start >= 0, `${name} not found in index.html`);
  const body = html.slice(start, html.indexOf('\n    };', start));
  return new Map([...body.matchAll(/'([^']+)':\s*'([^']*)'/g)].map((m) => [m[1], m[2]]));
}
const titleCase = (id: string) =>
  id.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

// Fix review K8: present is not enough — a wrong name or company passed. Each value is compared
// with its source: the company with vendor-map.ts (the label the published files carry), the
// fixed-up name with openrouter.ts's display name.
describe('dashboard fallback tables cover the current roster (S4-05, K8)', () => {
  const companies = tableEntries('MODEL_COMPANIES');
  const fixups = tableEntries('MODEL_NAME_FIXUPS');

  it('every current model has a fallback company, and it is the vendor-map company', () => {
    const wrong = OPENROUTER_MODELS
      .filter((m) => companies.get(m.profileId) !== vendorForModelId(m.modelId))
      .map((m) => `${m.profileId}: ${companies.get(m.profileId) ?? '(missing)'} vs ${vendorForModelId(m.modelId)}`);
    assert.deepEqual(wrong, []);
  });

  it('every current model whose title-cased id differs from its display name has a fixup to that name', () => {
    const wrong = OPENROUTER_MODELS
      .filter((m) => titleCase(m.profileId) !== m.displayName && fixups.get(titleCase(m.profileId)) !== m.displayName)
      .map((m) => `${m.profileId} (${titleCase(m.profileId)} -> ${fixups.get(titleCase(m.profileId)) ?? '(missing)'}, want ${m.displayName})`);
    assert.deepEqual(wrong, []);
  });
});
