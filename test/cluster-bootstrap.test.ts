// ============================================================================
// Tests — Scenario-clustered bootstrap confidence intervals (Pulse 119)
// ============================================================================
//
// `bootstrapCI` resamples conversations as if independent; two repetitions of
// the same scenario are not, so `clusterBootstrapCI` resamples SCENARIOS with
// replacement instead, taking every value of a drawn scenario each time.
// `unifiedClusterBootstrapCI` is the same idea applied to the two-population
// unified interval. Both must degenerate to their flat counterparts when every
// value is its own cluster, and both must widen an interval when correlated
// reps hide real between-scenario spread.

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bootstrapCI, clusterBootstrapCI } from '../src/scoring/aggregation';
import { unifiedBootstrapCI, unifiedClusterBootstrapCI } from '../src/dashboard/results-summary';

// `dist-test/test/` is two levels below the repository root (matches the
// convention in results-summary.test.ts).
const ROOT = path.resolve(__dirname, '..', '..');

describe('clusterBootstrapCI', () => {
  it('(a) one value per cluster deep-equals bootstrapCI at the same seed', () => {
    const values = [10, 20, 30, 40, 50];
    const clusterIds = ['s0', 's1', 's2', 's3', 's4'];
    const flat = bootstrapCI(values, 'seed-a');
    const clustered = clusterBootstrapCI(values, clusterIds, 'seed-a');
    assert.deepStrictEqual(clustered, flat);
  });

  it('(b) two identical reps per cluster with between-scenario spread widens the half-width', () => {
    // Four scenarios, two identical reps each, means split 10/90 — the
    // within-cluster spread is zero, so any widening is purely the effect of
    // resampling scenarios rather than the eight correlated values.
    const values = [10, 10, 10, 10, 90, 90, 90, 90];
    const clusterIds = ['A', 'A', 'B', 'B', 'C', 'C', 'D', 'D'];
    const flat = bootstrapCI(values, 'seed-b');
    const clustered = clusterBootstrapCI(values, clusterIds, 'seed-b');
    const flatHalfWidth = (flat.upper - flat.lower) / 2;
    const clusteredHalfWidth = (clustered.upper - clustered.lower) / 2;
    assert.ok(
      clusteredHalfWidth > flatHalfWidth,
      `expected clustered half-width (${clusteredHalfWidth}) > flat half-width (${flatHalfWidth})`,
    );
  });

  it('(c) source guard: the flat bootstrapCI/unifiedBootstrapCI are never CALLED outside their own definitions', () => {
    // Non-identifier-char lookbehind so `clusterBootstrapCI(` and
    // `unifiedBootstrapCI(` (both contain the substring `bootstrapCI(`) do not
    // register as false hits.
    const bareBootstrapCI = /(?<![A-Za-z0-9_])bootstrapCI\(/;
    const bareUnifiedBootstrapCI = /(?<![A-Za-z0-9_])unifiedBootstrapCI\(/;

    const filesToCheckForBareBootstrapCI = [
      'src/dashboard/results-summary.ts',
      'src/scoring/aggregation.ts',
      'scripts/build-dashboard-view.mjs',
    ];
    for (const rel of filesToCheckForBareBootstrapCI) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const violations = text
        .split('\n')
        .map((line, i) => ({ line, i: i + 1 }))
        .filter(({ line }) => !/function bootstrapCI\(/.test(line))
        .filter(({ line }) => bareBootstrapCI.test(line));
      assert.deepStrictEqual(
        violations.map((v) => v.i),
        [],
        `${rel} calls the flat bootstrapCI( outside its own definition: ` +
          violations.map((v) => `L${v.i}: ${v.line.trim()}`).join(' | '),
      );
    }

    // unifiedBootstrapCI must not be CALLED in results-summary.ts — only defined there.
    const summaryText = fs.readFileSync(path.join(ROOT, 'src/dashboard/results-summary.ts'), 'utf8');
    const unifiedViolations = summaryText
      .split('\n')
      .map((line, i) => ({ line, i: i + 1 }))
      .filter(({ line }) => !/function unifiedBootstrapCI\(/.test(line))
      .filter(({ line }) => bareUnifiedBootstrapCI.test(line));
    assert.deepStrictEqual(
      unifiedViolations.map((v) => v.i),
      [],
      'results-summary.ts calls unifiedBootstrapCI( outside its own definition: ' +
        unifiedViolations.map((v) => `L${v.i}: ${v.line.trim()}`).join(' | '),
    );
  });
});

describe('unifiedClusterBootstrapCI', () => {
  it('(d) one rep per cluster equals unifiedBootstrapCI at the same seed', () => {
    const a = [1, 2, 3];
    const aClusters = ['a0', 'a1', 'a2'];
    const b = [10, 20];
    const bClusters = ['b0', 'b1'];
    const flat = unifiedBootstrapCI(a, b, 'seed-d');
    const clustered = unifiedClusterBootstrapCI(a, aClusters, b, bClusters, 'seed-d');
    assert.deepStrictEqual(clustered, flat);
  });
});

// Code review S3-07 (owner, 2026-12-09): the verifier's only independent check on the interval
// arithmetic is a tolerance with a thin margin, so a future edit to the percentile indices, the
// resample count or the resampling itself is pinned here directly. These are the outputs at the
// time of pinning; if an edit moves them, it changes every published interval — re-measure the
// verifier's tolerances (verify-summary.mjs row4b / rowDim) before re-pinning.
describe('interval functions — pinned outputs (S3-07)', () => {
  const vals: number[] = [], ids: string[] = [], g: number[] = [], gi: string[] = [];
  for (let s = 0; s < 14; s++) for (let r = 0; r < 2; r++) { vals.push(((s * 37 + r * 11) % 100) + (s % 3) / 7); ids.push(`SC-${s}`); }
  for (let s = 0; s < 15; s++) for (let r = 0; r < 2; r++) { g.push(((s * 53 + r * 29) % 100) + (s % 4) / 9); gi.push(`GA-${s}`); }
  it('clusterBootstrapCI, 14 scenarios x 2 runs, seed "pin-ab"', () => {
    assert.deepStrictEqual(clusterBootstrapCI(vals, ids, 'pin-ab'), { lower: 35.449, upper: 64.48, mean: 49.704 });
  });
  it('unifiedClusterBootstrapCI, 14 + 15 scenarios x 2 runs, seed "pin-unified"', () => {
    assert.deepStrictEqual(unifiedClusterBootstrapCI(vals, ids, g, gi, 'pin-unified'), { lower: 39.455, upper: 55.899, mean: 47.68 });
  });
});

// Code review C3-05: a population with ONE scored conversation is rounded to 3 d.p. like every
// other; unrounded, the verifier's exact row-4 equality refused the build.
describe('one scored conversation is rounded (C3-05)', () => {
  it('clusterBootstrapCI and bootstrapCI round n = 1', () => {
    const want = { lower: 66.667, upper: 66.667, mean: 66.667 };
    assert.deepStrictEqual(clusterBootstrapCI([200 / 3], ['s0'], 'x'), want);
    assert.deepStrictEqual(bootstrapCI([200 / 3], 'x'), want);
  });
  it('(opening direction) a value already at 3 d.p. is unchanged', () => {
    assert.deepStrictEqual(clusterBootstrapCI([85.25], ['s0'], 'x'), { lower: 85.25, upper: 85.25, mean: 85.25 });
  });
});
