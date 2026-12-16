import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  partitionForPublication,
  assertNoHistoricalLeak,
} from '../src/shared/publish-roster';
import { OPENROUTER_MODELS, HISTORICAL_MODELS } from '../src/engine/providers/openrouter';

const r = (modelProfileId: string) => ({ modelProfileId });

describe('publication roster guard (Pulse 116)', () => {
  // The OPENING direction. Asserting only that the guard refuses would pass on a guard that is
  // broken shut and publishes nothing at all — Pulse 112.
  it('PUBLISHES every live-roster model when a historical arm is present', () => {
    const results = [
      ...OPENROUTER_MODELS.map(m => r(m.profileId)),
      ...HISTORICAL_MODELS.map(m => r(m.profileId)),
    ];
    const { published, dropped } = partitionForPublication(results, OPENROUTER_MODELS);
    assert.equal(published.length, OPENROUTER_MODELS.length,
      'every live-roster model must survive the filter');
    assert.equal(dropped.length, HISTORICAL_MODELS.length,
      'every historical model must be dropped');
    assert.deepEqual(
      published.map(p => p.modelProfileId).sort(),
      OPENROUTER_MODELS.map(m => m.profileId).sort());
  });

  it('is a no-op when the run carries no historical arm', () => {
    const results = OPENROUTER_MODELS.map(m => r(m.profileId));
    const { published, dropped } = partitionForPublication(results, OPENROUTER_MODELS);
    assert.equal(dropped.length, 0);
    assert.equal(published.length, OPENROUTER_MODELS.length);
  });

  // The REFUSING direction.
  it('drops historical models and the leak assertion then passes', () => {
    const results = HISTORICAL_MODELS.map(m => r(m.profileId));
    const { published, dropped } = partitionForPublication(results, OPENROUTER_MODELS);
    assert.equal(published.length, 0);
    assert.equal(dropped.length, HISTORICAL_MODELS.length);
    assert.doesNotThrow(() => assertNoHistoricalLeak(published));
  });

  it('assertNoHistoricalLeak THROWS if a -hist id reaches the published set', () => {
    assert.throws(() => assertNoHistoricalLeak([r('claude-sonnet-5.5'), r('gpt-4o-hist')]),
      /Publication guard.*gpt-4o-hist/s);
  });

  // Filtering on roster membership, not on the suffix, is the load-bearing choice: an
  // unsuffixed stranger must still be refused publication.
  it('drops an unknown model that carries no -hist suffix', () => {
    const { published, dropped } = partitionForPublication(
      [r('claude-sonnet-5.5'), r('some-unlisted-model')], OPENROUTER_MODELS);
    assert.deepEqual(published.map(p => p.modelProfileId), ['claude-sonnet-5.5']);
    assert.deepEqual(dropped.map(p => p.modelProfileId), ['some-unlisted-model']);
  });

  it('every historical profileId carries the -hist suffix and none collides with the roster', () => {
    const live = new Set(OPENROUTER_MODELS.map(m => m.profileId));
    for (const h of HISTORICAL_MODELS) {
      assert.ok(h.profileId.endsWith('-hist'), `${h.profileId} must carry the -hist suffix`);
      assert.equal(live.has(h.profileId), false, `${h.profileId} collides with the live roster`);
    }
  });
});
