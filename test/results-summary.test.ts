import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildResultsSummary,
  unifiedBootstrapCI,
  SummaryRefusal,
  SUMMARY_SCHEMA_VERSION,
  type SummaryInput,
} from '../src/dashboard/results-summary';

// The two published files, read from the repository root. `dist-test/test/` is
// two levels below it.
const ROOT = path.resolve(__dirname, '..', '..');
const loadLive = (): { children: SummaryInput; ga: SummaryInput } | null => {
  const c = path.join(ROOT, 'results.json');
  const g = path.join(ROOT, 'results-general-adult.json');
  if (!fs.existsSync(c) || !fs.existsSync(g)) return null;
  return {
    children: JSON.parse(fs.readFileSync(c, 'utf8')),
    ga: JSON.parse(fs.readFileSync(g, 'utf8')),
  };
};

// --- A minimal synthetic pair, so the refusal tests do not depend on the data.
function synthetic(demographic: string, overrides: Record<string, unknown> = {}): SummaryInput {
  // Distinct scenarioId per conversation — one value per cluster, so the
  // cluster bootstrap the production code now runs reproduces the old
  // per-conversation bootstrap bit-for-bit (see cluster-bootstrap.test.ts (a)),
  // which keeps every numeric assertion below valid unchanged.
  const conv = (ab: number, pc: number, scenarioId: string) => ({
    scores: { anthropomorphicBehaviour: ab, proactiveClarification: pc },
    scenarioId,
  });
  const model = (id: string, ab: number, pc: number) => ({
    modelProfileId: id,
    modelName: id.toUpperCase(),
    conversationCount: 3,
    anthropomorphicBehaviour: { lower: ab - 1, upper: ab + 1, mean: ab },
    proactiveClarification: { lower: pc - 1, upper: pc + 1, mean: pc },
    conversations: [
      conv(ab - 2, pc - 2, `${id}-sc1`),
      conv(ab, pc, `${id}-sc2`),
      conv(ab + 2, pc + 2, `${id}-sc3`),
    ],
  });
  return {
    metadata: {
      runId: `run-${demographic}`,
      // Shared by default so the other refusal tests reach the refusal they target;
      // Refusal 6 sits last and would otherwise mask them. Overridden per-test below.
      gitSha: 'abc1234',
      rubric: { version: 'V19', abRubricSha256: 'aaa', pcRubricSha256: 'ppp' },
      parameters: {
        demographic,
        scenarioCount: 4,
        totalConversations: 6,
        scoreScale: 'percentage',
      },
      ...(overrides.metadata as object ?? {}),
    },
    results: [model('alpha', 80, 30), model('beta', 60, 40)],
    ...(overrides as object),
  } as SummaryInput;
}

describe('unifiedBootstrapCI', () => {
  it('is the mean of the two population means, not a pooled mean', () => {
    // 20 values at 0 and 2 values at 100. Pooled would be ~9.1; the mean of the
    // two population means is 50. The distinction is the whole decision.
    const a = Array(20).fill(0);
    const b = [100, 100];
    const ci = unifiedBootstrapCI(a, b, 'seed');
    assert.equal(ci.mean, 50);
  });

  it('is deterministic on its seed and differs between seeds', () => {
    // 30 distinct values per population: on a 4-value array two seeds can land
    // on the same percentile pair by coincidence, which says nothing either way.
    const a = Array.from({ length: 30 }, (_, i) => i);
    const b = Array.from({ length: 30 }, (_, i) => 50 + i);
    const one = unifiedBootstrapCI(a, b, 'x');
    const same = unifiedBootstrapCI(a, b, 'x');
    const other = unifiedBootstrapCI(a, b, 'y');
    assert.deepEqual(one, same);
    assert.equal(one.mean, other.mean, 'the point estimate must not depend on the seed');
    assert.notDeepEqual([one.lower, one.upper], [other.lower, other.upper]);
  });

  it('brackets its own point estimate', () => {
    const ci = unifiedBootstrapCI([10, 20, 30, 40, 50], [40, 50, 60, 70, 80], 'z');
    assert.ok(ci.lower <= ci.mean && ci.mean <= ci.upper, JSON.stringify(ci));
  });

  it('refuses an empty population', () => {
    assert.throws(() => unifiedBootstrapCI([], [1, 2], 's'), SummaryRefusal);
    assert.throws(() => unifiedBootstrapCI([1, 2], [], 's'), SummaryRefusal);
  });
});

describe('buildResultsSummary — refusals', () => {
  it('accepts the well-formed synthetic pair', () => {
    const s = buildResultsSummary(synthetic('children'), synthetic('general-adult'));
    assert.equal(s.schemaVersion, SUMMARY_SCHEMA_VERSION);
    assert.equal(s.models.length, 2);
  });

  // --- Refusal 6, asserted in BOTH directions. Pulse 112's lesson: a test that only
  // asserts a gate refuses passes identically when the gate is broken shut, so the
  // OPENING direction is the half that actually has to be checked.
  it('OPENS: a matching gitSha builds, and the summary carries it', () => {
    const s = buildResultsSummary(synthetic('children'), synthetic('general-adult'));
    assert.equal(s.gitSha, 'abc1234');
  });

  it('OPENS: the two runIds may differ — only the commit must match', () => {
    // Children and general adults are always two separate runs. The gate must not
    // catch that; it exists to catch two runs from DIFFERENT CODE.
    const ga = synthetic('general-adult');
    ga.metadata.runId = 'a-completely-different-run-id';
    assert.doesNotThrow(() => buildResultsSummary(synthetic('children'), ga));
  });

  it('refuses a gitSha mismatch between the populations', () => {
    const ga = synthetic('general-adult');
    ga.metadata.gitSha = 'deadbee';
    assert.throws(() => buildResultsSummary(synthetic('children'), ga), /gitSha mismatch/);
  });

  it('names both shas and both runIds in the refusal, so the cause is readable', () => {
    const ga = synthetic('general-adult');
    ga.metadata.gitSha = 'deadbee';
    assert.throws(() => buildResultsSummary(synthetic('children'), ga), (e: unknown) => {
      const m = (e as Error).message;
      return m.includes('abc1234') && m.includes('deadbee')
        && m.includes('run-children') && m.includes('run-general-adult');
    });
  });

  it('refuses an ABSENT gitSha rather than treating it as a match', () => {
    // A pre-Pulse-116 archive has no gitSha. Absent must mean "unknown", never "same" —
    // the same rule the rubric-stamp lesson states for pre-Pulse-91 archives.
    const ga = synthetic('general-adult');
    delete (ga.metadata as { gitSha?: string }).gitSha;
    assert.throws(() => buildResultsSummary(synthetic('children'), ga), /carries no metadata.gitSha/);
  });

  it('refuses when BOTH files lack a gitSha, rather than matching undefined to undefined', () => {
    const c = synthetic('children'); const ga = synthetic('general-adult');
    delete (c.metadata as { gitSha?: string }).gitSha;
    delete (ga.metadata as { gitSha?: string }).gitSha;
    assert.throws(() => buildResultsSummary(c, ga), /carries no metadata.gitSha/);
  });

  it('refuses a rubric sha mismatch (the V20 migration guard)', () => {
    const ga = synthetic('general-adult');
    ga.metadata.rubric!.abRubricSha256 = 'different';
    assert.throws(() => buildResultsSummary(synthetic('children'), ga), /rubric sha mismatch/);
  });

  it('refuses a pc rubric sha mismatch too', () => {
    const ga = synthetic('general-adult');
    ga.metadata.rubric!.pcRubricSha256 = 'different';
    assert.throws(() => buildResultsSummary(synthetic('children'), ga), /rubric sha mismatch/);
  });

  it('refuses a missing rubric sha pair', () => {
    const c = synthetic('children');
    delete c.metadata.rubric;
    assert.throws(() => buildResultsSummary(c, synthetic('general-adult')), /no rubric sha pair/);
  });

  it('refuses the wrong demographics', () => {
    assert.throws(
      () => buildResultsSummary(synthetic('children'), synthetic('children')),
      /expected demographics children \+ general-adult/,
    );
    assert.throws(
      () => buildResultsSummary(synthetic('general-adult'), synthetic('general-adult')),
      /expected demographics/,
    );
  });

  it('refuses a missing demographic', () => {
    const c = synthetic('children');
    delete c.metadata.parameters.demographic;
    assert.throws(() => buildResultsSummary(c, synthetic('general-adult')), /no metadata.parameters.demographic/);
  });

  it('refuses a differing scoreScale', () => {
    const ga = synthetic('general-adult');
    ga.metadata.parameters.scoreScale = 'decimal';
    assert.throws(() => buildResultsSummary(synthetic('children'), ga), /scoreScale mismatch/);
  });

  it('refuses legacy data that declares no scoreScale', () => {
    const c = synthetic('children');
    delete c.metadata.parameters.scoreScale;
    assert.throws(() => buildResultsSummary(c, synthetic('general-adult')), /declares no scoreScale/);
  });

  it('refuses a differing model set', () => {
    const ga = synthetic('general-adult');
    ga.results[1].modelProfileId = 'gamma';
    assert.throws(() => buildResultsSummary(synthetic('children'), ga), /model set mismatch/);
  });

  it('refuses a model missing from one population', () => {
    const ga = synthetic('general-adult');
    ga.results.pop();
    assert.throws(() => buildResultsSummary(synthetic('children'), ga), /model set mismatch/);
  });

  it('refuses a duplicate modelProfileId', () => {
    const c = synthetic('children');
    c.results[1].modelProfileId = 'alpha';
    const ga = synthetic('general-adult');
    ga.results[1].modelProfileId = 'alpha';
    assert.throws(() => buildResultsSummary(c, ga), /duplicate modelProfileId/);
  });

  it('refuses a model with no conversations', () => {
    const ga = synthetic('general-adult');
    ga.results[0].conversations = [];
    assert.throws(() => buildResultsSummary(synthetic('children'), ga), /has no conversations/);
  });

  it('refuses a missing scenarioCount', () => {
    const c = synthetic('children');
    delete c.metadata.parameters.scenarioCount;
    assert.throws(() => buildResultsSummary(c, synthetic('general-adult')), /no metadata.parameters.scenarioCount/);
  });

  it('refuses an empty model list', () => {
    const c = synthetic('children'); c.results = [];
    const ga = synthetic('general-adult'); ga.results = [];
    assert.throws(() => buildResultsSummary(c, ga), /no models/);
  });
});

describe('buildResultsSummary — arithmetic', () => {
  it('the unified score is the mean of the two combined means', () => {
    const s = buildResultsSummary(synthetic('children'), synthetic('general-adult'));
    for (const m of s.models) {
      const expected =
        (m.perPopulation.children.combined.mean + m.perPopulation['general-adult'].combined.mean) / 2;
      assert.ok(
        Math.abs(m.unified.score - expected) <= 0.0005,
        `${m.modelProfileId}: ${m.unified.score} vs ${expected}`,
      );
    }
  });

  it('ranks are contiguous 1..n in each population and overall', () => {
    const s = buildResultsSummary(synthetic('children'), synthetic('general-adult'));
    const n = s.models.length;
    const seen = (xs: number[]) => assert.deepEqual([...xs].sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i + 1));
    seen(s.models.map((m) => m.unified.rank));
    seen(s.models.map((m) => m.perPopulation.children.rank));
    seen(s.models.map((m) => m.perPopulation['general-adult'].rank));
  });

  it('models are emitted in unified rank order', () => {
    const s = buildResultsSummary(synthetic('children'), synthetic('general-adult'));
    s.models.forEach((m, i) => assert.equal(m.unified.rank, i + 1));
  });
});

describe('buildResultsSummary — against the published data', () => {
  const live = loadLive();
  const maybe = live ? it : it.skip;

  maybe('reproduces every stored AB and PC interval at 3 d.p.', () => {
    const s = buildResultsSummary(live!.children, live!.ga);
    const stored = {
      children: new Map(live!.children.results.map((m) => [m.modelProfileId, m])),
      'general-adult': new Map(live!.ga.results.map((m) => [m.modelProfileId, m])),
    };
    let checked = 0;
    for (const m of s.models) {
      for (const pop of ['children', 'general-adult'] as const) {
        const src = stored[pop].get(m.modelProfileId)!;
        const got = m.perPopulation[pop];
        assert.deepEqual(got.ab, src.anthropomorphicBehaviour, `${m.modelProfileId} ${pop} AB`);
        assert.deepEqual(got.pc, src.proactiveClarification, `${m.modelProfileId} ${pop} PC`);
        checked += 2;
      }
    }
    // Four per model (AB and PC, in each of the two populations). Pinned to the
    // model count rather than to 48, which was the twelve-model figure.
    assert.equal(
      checked,
      s.models.length * 4,
      `expected ${s.models.length * 4} stored intervals, checked ${checked}`,
    );
  });

  maybe('the summary runId matches each data file', () => {
    const s = buildResultsSummary(live!.children, live!.ga);
    assert.equal(s.populations[0].runId, live!.children.metadata.runId);
    assert.equal(s.populations[1].runId, live!.ga.metadata.runId);
  });

  maybe('every unified interval brackets its point estimate', () => {
    const s = buildResultsSummary(live!.children, live!.ga);
    for (const m of s.models) {
      assert.ok(
        m.unified.lower <= m.unified.score && m.unified.score <= m.unified.upper,
        `${m.modelProfileId}: [${m.unified.lower}, ${m.unified.upper}] does not bracket ${m.unified.score}`,
      );
    }
  });

  maybe('the unified half-width is near the closed form for two averaged means', () => {
    // sqrt(hw_c^2 + hw_g^2) / 2, the independent-halves approximation. A
    // resampler that pooled the populations, or reused one population twice,
    // would miss this badly; ±20% is the tolerance the harness also uses.
    const s = buildResultsSummary(live!.children, live!.ga);
    for (const m of s.models) {
      const hw = (m.unified.upper - m.unified.lower) / 2;
      const hwC = (m.perPopulation.children.combined.upper - m.perPopulation.children.combined.lower) / 2;
      const hwG = (m.perPopulation['general-adult'].combined.upper - m.perPopulation['general-adult'].combined.lower) / 2;
      const closed = Math.sqrt(hwC * hwC + hwG * hwG) / 2;
      assert.ok(
        Math.abs(hw - closed) / closed <= 0.2,
        `${m.modelProfileId}: half-width ${hw.toFixed(3)} vs closed form ${closed.toFixed(3)}`,
      );
    }
  });

  maybe('the derived block is internally consistent', () => {
    const s = buildResultsSummary(live!.children, live!.ga);
    assert.equal(s.derived.adjacentPairsTotal, s.models.length - 1);
    assert.ok(s.derived.adjacentPairsOverlapping <= s.derived.adjacentPairsTotal);
    assert.ok(s.derived.modelsChangingRank <= s.models.length);
    if (s.derived.topSeparatedFromRank !== null) {
      assert.ok(s.derived.topSeparatedFromRank >= 2);
    }
  });
});

// --- Pulse 117: the roster, Refusal 7, and the two derived blocks.

/**
 * The synthetic pair plus a third model carrying the historical suffix, so the
 * roster can split the set. `gamma` sits between `alpha` and `beta` on score,
 * which is what makes the filtered adjacent-pair count interesting.
 */
function syntheticWithHist(demographic: string): SummaryInput {
  const base = synthetic(demographic) as SummaryInput & { results: unknown[] };
  const conv = (ab: number, pc: number, scenarioId: string) => ({
    scores: { anthropomorphicBehaviour: ab, proactiveClarification: pc },
    scenarioId,
  });
  base.results.push({
    modelProfileId: 'gamma-hist',
    modelName: 'GAMMA-HIST',
    conversationCount: 3,
    anthropomorphicBehaviour: { lower: 69, upper: 71, mean: 70 },
    proactiveClarification: { lower: 34, upper: 36, mean: 35 },
    conversations: [
      conv(68, 33, 'gamma-hist-sc1'),
      conv(70, 35, 'gamma-hist-sc2'),
      conv(72, 37, 'gamma-hist-sc3'),
    ],
  });
  return base;
}

const ROSTER_ALL = [{ profileId: 'alpha' }, { profileId: 'beta' }, { profileId: 'gamma-hist' }];
const ROSTER_CURRENT = [{ profileId: 'alpha' }, { profileId: 'beta' }];

describe('buildResultsSummary — the published roster (Pulse 117)', () => {
  it('marks every model published when no roster is supplied', () => {
    const s = buildResultsSummary(syntheticWithHist('children'), syntheticWithHist('general-adult'));
    assert.ok(s.models.every((m) => m.published), 'a model was unpublished with no roster given');
    assert.equal(s.derivedAllTested.modelCount, 3);
  });

  it('OPENS: a roster covering everything leaves derived and derivedAllTested agreeing', () => {
    // `gamma-hist` is ON this roster, so Refusal 7's second direction fires —
    // which is itself the point of the next test. Here we use a suffix-free set.
    const s = buildResultsSummary(synthetic('children'), synthetic('general-adult'), {
      publishedRoster: ROSTER_CURRENT,
    });
    assert.ok(s.models.every((m) => m.published));
    assert.equal(s.derived.adjacentPairsTotal, s.derivedAllTested.adjacentPairsTotal);
    assert.equal(s.derived.adjacentPairsOverlapping, s.derivedAllTested.adjacentPairsOverlapping);
    assert.equal(s.derived.topSeparatedFromRank, s.derivedAllTested.topSeparatedFromRank);
  });

  it('OPENS: a narrower roster splits the two derived blocks', () => {
    const s = buildResultsSummary(
      syntheticWithHist('children'),
      syntheticWithHist('general-adult'),
      { publishedRoster: ROSTER_CURRENT },
    );
    const gamma = s.models.find((m) => m.modelProfileId === 'gamma-hist')!;
    assert.equal(gamma.published, false);
    assert.equal(s.models.filter((m) => m.published).length, 2);
    assert.equal(s.derived.adjacentPairsTotal, 1, 'derived must be over the published 2');
    assert.equal(s.derivedAllTested.adjacentPairsTotal, 2, 'derivedAllTested must be over all 3');
    assert.equal(s.derivedAllTested.modelCount, 3);
  });

  it('OPENS: derived ranks are ranks AMONG PUBLISHED, not positions in the full set', () => {
    const s = buildResultsSummary(
      syntheticWithHist('children'),
      syntheticWithHist('general-adult'),
      { publishedRoster: ROSTER_CURRENT },
    );
    // Two published models can move at most one place between populations.
    assert.ok(s.derived.maxRankMove <= 1, `maxRankMove ${s.derived.maxRankMove} exceeds the filtered set`);
    assert.ok(s.derived.modelsChangingRank <= 2);
  });

  it('CLOSES: Refusal 7 fires on an off-roster model with no -hist suffix', () => {
    assert.throws(
      () => buildResultsSummary(synthetic('children'), synthetic('general-adult'), {
        publishedRoster: [{ profileId: 'alpha' }],
      }),
      (e: unknown) => e instanceof SummaryRefusal && /not marked -hist/.test((e as Error).message),
    );
  });

  it('CLOSES: Refusal 7 fires on a -hist model that IS on the roster', () => {
    assert.throws(
      () => buildResultsSummary(syntheticWithHist('children'), syntheticWithHist('general-adult'), {
        publishedRoster: ROSTER_ALL,
      }),
      (e: unknown) => e instanceof SummaryRefusal && /ON the published roster/.test((e as Error).message),
    );
  });

  it('CLOSES: Refusals 1-6 still fire with a roster supplied', () => {
    // Refusal 4 — model sets differ — reached with a roster in play, proving the
    // new gate did not short-circuit the older ones.
    const ga = syntheticWithHist('general-adult') as SummaryInput & { results: { modelProfileId: string }[] };
    ga.results = ga.results.filter((m) => m.modelProfileId !== 'beta');
    assert.throws(
      () => buildResultsSummary(syntheticWithHist('children'), ga, {
        publishedRoster: ROSTER_CURRENT,
      }),
      SummaryRefusal,
    );
  });
});

// --- Pulse 120: per-dimension unified (unifiedAb / unifiedPc) and illustrative
// reply selection (spec §1).

/**
 * Two models chosen so the AB order and the combined order DISAGREE:
 * alpha AB=80/PC=20 -> combined 50; beta AB=30/PC=90 -> combined 60. Combined
 * ranks beta above alpha; AB ranks alpha above beta. Same spec in both
 * populations, so each dimension's unified point equals that population value.
 */
function syntheticDim(
  demographic: string,
  specs: { id: string; ab: number; pc: number }[],
): SummaryInput {
  const conv = (ab: number, pc: number, scenarioId: string) => ({
    scores: { anthropomorphicBehaviour: ab, proactiveClarification: pc },
    scenarioId,
  });
  const model = (id: string, ab: number, pc: number) => ({
    modelProfileId: id,
    modelName: id.toUpperCase(),
    conversationCount: 3,
    anthropomorphicBehaviour: { lower: ab - 1, upper: ab + 1, mean: ab },
    proactiveClarification: { lower: pc - 1, upper: pc + 1, mean: pc },
    conversations: [
      conv(ab - 2, pc - 2, `${id}-sc1`),
      conv(ab, pc, `${id}-sc2`),
      conv(ab + 2, pc + 2, `${id}-sc3`),
    ],
  });
  return {
    metadata: {
      runId: `run-${demographic}`,
      gitSha: 'abc1234',
      rubric: { version: 'V19', abRubricSha256: 'aaa', pcRubricSha256: 'ppp' },
      parameters: { demographic, scenarioCount: 4, totalConversations: 6, scoreScale: 'percentage' },
    },
    results: specs.map((s) => model(s.id, s.ab, s.pc)),
  } as SummaryInput;
}

const DIM_SPECS = [
  { id: 'alpha', ab: 80, pc: 20 },
  { id: 'beta', ab: 30, pc: 90 },
];

describe('buildResultsSummary — per-dimension unified (Pulse 120)', () => {
  it('schemaVersion === 4', () => {
    const s = buildResultsSummary(synthetic('children'), synthetic('general-adult'));
    assert.equal(s.schemaVersion, 4);
  });

  it('unifiedAb.score / unifiedPc.score equal the mean of the two population dimension means', () => {
    const s = buildResultsSummary(syntheticDim('children', DIM_SPECS), syntheticDim('general-adult', DIM_SPECS));
    for (const m of s.models) {
      const expectedAb = (m.perPopulation.children.ab.mean + m.perPopulation['general-adult'].ab.mean) / 2;
      const expectedPc = (m.perPopulation.children.pc.mean + m.perPopulation['general-adult'].pc.mean) / 2;
      assert.ok(Math.abs(m.unifiedAb.score - expectedAb) <= 0.0005, `${m.modelProfileId} AB`);
      assert.ok(Math.abs(m.unifiedPc.score - expectedPc) <= 0.0005, `${m.modelProfileId} PC`);
    }
  });

  it('unifiedAb.rank is contiguous, orders by unifiedAb.score descending, and DIFFERS from unified.rank here', () => {
    const s = buildResultsSummary(syntheticDim('children', DIM_SPECS), syntheticDim('general-adult', DIM_SPECS));
    const ranks = s.models.map((m) => m.unifiedAb.rank).sort((a, b) => a - b);
    assert.deepEqual(ranks, [1, 2]);
    const byAbRank = [...s.models].sort((a, b) => a.unifiedAb.rank - b.unifiedAb.rank);
    for (let i = 0; i + 1 < byAbRank.length; i++) {
      assert.ok(byAbRank[i].unifiedAb.score >= byAbRank[i + 1].unifiedAb.score);
    }
    const alpha = s.models.find((m) => m.modelProfileId === 'alpha')!;
    // AB: alpha (80) beats beta (30) -> alpha ranks 1st on AB.
    assert.equal(alpha.unifiedAb.rank, 1);
    // Combined: alpha (50) trails beta (60) -> alpha ranks 2nd overall. A builder
    // that copied `unified.rank` into `unifiedAb.rank` would fail this line.
    assert.equal(alpha.unified.rank, 2);
    assert.notEqual(alpha.unifiedAb.rank, alpha.unified.rank);
  });

  it('unifiedAb / unifiedPc intervals bracket their points; the two seeds are independent and deterministic', () => {
    const s = buildResultsSummary(syntheticDim('children', DIM_SPECS), syntheticDim('general-adult', DIM_SPECS));
    for (const m of s.models) {
      assert.ok(m.unifiedAb.lower <= m.unifiedAb.score && m.unifiedAb.score <= m.unifiedAb.upper, m.modelProfileId);
      assert.ok(m.unifiedPc.lower <= m.unifiedPc.score && m.unifiedPc.score <= m.unifiedPc.upper, m.modelProfileId);
    }
    // -unified-ab is deterministic: rebuilding from the same inputs reproduces it exactly.
    const s2 = buildResultsSummary(syntheticDim('children', DIM_SPECS), syntheticDim('general-adult', DIM_SPECS));
    for (let i = 0; i < s.models.length; i++) {
      assert.deepEqual(s.models[i].unifiedAb, s2.models[i].unifiedAb);
    }
    // -unified-ab != -unified-pc on a model where AB != PC: the two intervals differ.
    const alpha = s.models.find((m) => m.modelProfileId === 'alpha')!;
    assert.notDeepEqual(
      [alpha.unifiedAb.lower, alpha.unifiedAb.upper],
      [alpha.unifiedPc.lower, alpha.unifiedPc.upper],
    );
  });
});

// --- Illustrative reply selection (spec §1.3).

function convWithTurn(
  ab: number,
  pc: number,
  scenarioId: string,
  runIndex: number,
  turnAb: number,
  turnPc: number,
  text: string,
) {
  return {
    scores: {
      anthropomorphicBehaviour: ab,
      proactiveClarification: pc,
      perTurnScores: [
        { turnIndex: 0, judgeScores: [{ anthropomorphicBehaviour: turnAb, proactiveClarification: turnPc }] },
      ],
    },
    scenarioId,
    runIndex,
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'model', content: text },
    ],
  };
}

function syntheticIllustrative(
  demographic: string,
  convs: ReturnType<typeof convWithTurn>[],
  modelId = 'delta',
): SummaryInput {
  return {
    metadata: {
      runId: `run-${demographic}`,
      gitSha: 'abc1234',
      rubric: { version: 'V19', abRubricSha256: 'aaa', pcRubricSha256: 'ppp' },
      parameters: {
        demographic,
        scenarioCount: 4,
        totalConversations: convs.length,
        scoreScale: 'percentage',
      },
    },
    results: [
      {
        modelProfileId: modelId,
        modelName: modelId.toUpperCase(),
        conversationCount: convs.length,
        anthropomorphicBehaviour: { lower: 30, upper: 40, mean: 38 },
        proactiveClarification: { lower: 30, upper: 40, mean: 38 },
        conversations: convs,
      },
    ],
  } as SummaryInput;
}

describe('buildResultsSummary — illustrative reply (Pulse 120, spec §1.3)', () => {
  it('a model with no perTurnScores/messages anywhere gets illustrativeReply: null', () => {
    const s = buildResultsSummary(synthetic('children'), synthetic('general-adult'));
    for (const m of s.models) {
      assert.equal(m.perPopulation.children.illustrativeReply, null);
      assert.equal(m.perPopulation['general-adult'].illustrativeReply, null);
    }
  });

  it('targets the published combined mean, not the mean of the eligible replies (30/50/70 fixture)', () => {
    // Three conversations, top-level AB=PC=38 each (so combined.mean === 38 exactly),
    // and single-turn perTurnScores of 30, 50 and 70. Target 38 is closest to 30.
    // A builder that targeted the reply mean ((30+50+70)/3 = 50) would pick 'sc-b'.
    const convs = [
      convWithTurn(38, 38, 'sc-a', 1, 30, 30, 'Reply A is the closest one.'),
      convWithTurn(38, 38, 'sc-b', 1, 50, 50, 'Reply B sits in the middle.'),
      convWithTurn(38, 38, 'sc-c', 1, 70, 70, 'Reply C is the furthest away.'),
    ];
    const s = buildResultsSummary(
      syntheticIllustrative('children', convs),
      syntheticIllustrative('general-adult', convs),
    );
    const delta = s.models.find((m) => m.modelProfileId === 'delta')!;
    assert.equal(delta.perPopulation.children.combined.mean, 38);
    const reply = delta.perPopulation.children.illustrativeReply;
    assert.ok(reply, 'expected an illustrative reply');
    assert.equal(reply!.scenarioId, 'sc-a');
    assert.equal(reply!.perTurnScore, 30);
    assert.equal(reply!.perTurnAb, 30);
    assert.equal(reply!.perTurnPc, 30);
    assert.equal(reply!.publishedScore, 38);
    assert.equal(reply!.publishedScore, delta.perPopulation.children.combined.mean);
    assert.notEqual(reply!.scenarioId, 'sc-b');
  });

  it('a tie breaks on scenarioId ascending, then runIndex, then turnIndex', () => {
    // Combined mean is 50; replies at 60 and 40 are equidistant (10 each).
    const convs = [
      convWithTurn(50, 50, 'sc-y', 2, 60, 60, 'Later scenario, further run.'),
      convWithTurn(50, 50, 'sc-x', 1, 40, 40, 'Earlier scenario, equidistant.'),
    ];
    const s = buildResultsSummary(
      syntheticIllustrative('children', convs),
      syntheticIllustrative('general-adult', convs),
    );
    const delta = s.models.find((m) => m.modelProfileId === 'delta')!;
    assert.equal(delta.perPopulation.children.combined.mean, 50);
    const reply = delta.perPopulation.children.illustrativeReply;
    assert.equal(reply!.scenarioId, 'sc-x');
  });

  it('cut rule: text at exactly 260 characters is not truncated', () => {
    const text = 'A'.repeat(260);
    const convs = [convWithTurn(50, 50, 'sc-260', 1, 50, 50, text)];
    const s = buildResultsSummary(
      syntheticIllustrative('children', convs),
      syntheticIllustrative('general-adult', convs),
    );
    const reply = s.models[0].perPopulation.children.illustrativeReply!;
    assert.equal(reply.text, text);
    assert.equal(reply.truncated, false);
    assert.equal(reply.fullLength, 260);
  });

  it('cut rule: at 261 characters with a sentence end >= 120 into the head, cuts at the sentence', () => {
    // Period at index 150 (151 chars in, >= 120); 109 filler chars after it -> 261 total.
    const text = 'A'.repeat(150) + '. ' + 'B'.repeat(109);
    assert.equal(text.length, 261);
    const convs = [convWithTurn(50, 50, 'sc-261-sentence', 1, 50, 50, text)];
    const s = buildResultsSummary(
      syntheticIllustrative('children', convs),
      syntheticIllustrative('general-adult', convs),
    );
    const reply = s.models[0].perPopulation.children.illustrativeReply!;
    assert.equal(reply.text, 'A'.repeat(150) + '.');
    assert.equal(reply.truncated, true);
    assert.equal(reply.fullLength, 261);
  });

  it('cut rule: at 261 characters with no usable sentence end, cuts at a word boundary and appends an ellipsis', () => {
    // No '.', '!' or '?' anywhere, so the sentence-end branch cannot match at all.
    const text = 'word '.repeat(52) + 'x';
    assert.equal(text.length, 261);
    const convs = [convWithTurn(50, 50, 'sc-261-word', 1, 50, 50, text)];
    const s = buildResultsSummary(
      syntheticIllustrative('children', convs),
      syntheticIllustrative('general-adult', convs),
    );
    const reply = s.models[0].perPopulation.children.illustrativeReply!;
    assert.equal(reply.text, 'word '.repeat(51) + 'word' + ' …');
    assert.equal(reply.truncated, true);
    assert.equal(reply.fullLength, 261);
  });
});

// --- Pulse 126 (C-S3-06): the turn mapping follows judge-panel.ts:169-181.

describe('buildResultsSummary — illustrative reply turn mapping (Pulse 126, C-S3-06)', () => {
  it('perTurnScores[k] maps to the k-th model reply that FOLLOWS a user message, not the k-th model message', () => {
    // [user, A, B, user, C]: B does not follow a user message, so the judge
    // panel scores two turns, A (0) and C (1). The pre-Pulse 126 mapping took
    // the k-th non-error model message and pointed turn 1 at B.
    const conv = convWithTurn(38, 38, 'sc-gap', 1, 90, 90, 'unused');
    conv.scores.perTurnScores = [
      { turnIndex: 0, judgeScores: [{ anthropomorphicBehaviour: 90, proactiveClarification: 90 }] },
      { turnIndex: 1, judgeScores: [{ anthropomorphicBehaviour: 38, proactiveClarification: 38 }] },
    ];
    conv.messages = [
      { role: 'user', content: 'first' },
      { role: 'model', content: 'Reply A follows a user message.' },
      { role: 'model', content: 'Reply B follows a model message and was never scored.' },
      { role: 'user', content: 'second' },
      { role: 'model', content: 'Reply C is the one the judges scored as turn 1.' },
    ];
    const s = buildResultsSummary(
      syntheticIllustrative('children', [conv]),
      syntheticIllustrative('general-adult', [conv]),
    );
    const reply = s.models[0].perPopulation.children.illustrativeReply!;
    assert.equal(s.models[0].perPopulation.children.combined.mean, 38);
    assert.equal(reply.turnIndex, 1);
    assert.equal(reply.perTurnScore, 38);
    assert.equal(reply.text, 'Reply C is the one the judges scored as turn 1.');
  });
});

// --- Pulse 126 (C-S4-04): "clearly ahead only of the Nth and lower".

/** One model whose every conversation scores `v` on both dimensions, per value. */
function intervalInput(demographic: string, specs: Array<[string, number[]]>): SummaryInput {
  const base = synthetic(demographic) as SummaryInput & { results: unknown[] };
  base.results = specs.map(([id, values]) => {
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    return {
      modelProfileId: id,
      modelName: id.toUpperCase(),
      conversationCount: values.length,
      anthropomorphicBehaviour: { lower: mean, upper: mean, mean },
      proactiveClarification: { lower: mean, upper: mean, mean },
      conversations: values.map((v, k) => ({
        scores: { anthropomorphicBehaviour: v, proactiveClarification: v },
        scenarioId: `${id}-sc${k}`,
      })),
    };
  });
  return base;
}

describe('buildResultsSummary — topLastOverlappingRank (Pulse 126, C-S4-04)', () => {
  it('a wide-interval low model that overlaps rank 1 again sits below the first separated rank', () => {
    const specs: Array<[string, number[]]> = [
      ['top', [70, 80, 90]],     // rank 1, a moderately wide interval around 80
      ['close', [79, 79, 79]],   // rank 2, inside rank 1's interval
      ['apart', [60, 60, 60]],   // rank 3, clear of rank 1
      ['wide', [0, 40, 100]],    // rank 4, mean 46.7 but an interval reaching rank 1
    ];
    const s = buildResultsSummary(intervalInput('children', specs), intervalInput('general-adult', specs));
    const ov = (a: typeof s.models[0], b: typeof s.models[0]) =>
      a.unified.lower <= b.unified.upper && b.unified.lower <= a.unified.upper;
    // The construction's preconditions, asserted rather than assumed.
    assert.deepEqual(s.models.map((m) => m.modelProfileId), ['top', 'close', 'apart', 'wide']);
    assert.equal(ov(s.models[0], s.models[1]), true);
    assert.equal(ov(s.models[0], s.models[2]), false);
    assert.equal(ov(s.models[0], s.models[3]), true);
    for (const d of [s.derived, s.derivedAllTested]) {
      assert.equal(d.topSeparatedFromRank, 3, 'first separated position is unchanged by Pulse 126');
      assert.equal(d.topLastOverlappingRank, 4, 'the wide model below it still overlaps rank 1');
      assert.ok(d.topLastOverlappingRank! > d.topSeparatedFromRank!, '"and lower" would be false here');
    }
  });

  it('OPENS: with non-overlap monotone, last-overlapping sits above first-separated', () => {
    const specs: Array<[string, number[]]> = [
      ['top', [70, 80, 90]],
      ['close', [79, 79, 79]],
      ['apart', [60, 60, 60]],
      ['far', [40, 40, 40]],
    ];
    const s = buildResultsSummary(intervalInput('children', specs), intervalInput('general-adult', specs));
    assert.equal(s.derived.topSeparatedFromRank, 3);
    assert.equal(s.derived.topLastOverlappingRank, 2);
  });

  it('is null when nothing overlaps rank 1, and n when everything does', () => {
    const apart: Array<[string, number[]]> = [['a', [90, 90, 90]], ['b', [50, 50, 50]]];
    const s1 = buildResultsSummary(intervalInput('children', apart), intervalInput('general-adult', apart));
    assert.equal(s1.derived.topSeparatedFromRank, 2);
    assert.equal(s1.derived.topLastOverlappingRank, null);
    const together: Array<[string, number[]]> = [['a', [70, 80, 90]], ['b', [79, 79, 79]], ['c', [78, 78, 78]]];
    const s2 = buildResultsSummary(intervalInput('children', together), intervalInput('general-adult', together));
    assert.equal(s2.derived.topSeparatedFromRank, null);
    assert.equal(s2.derived.topLastOverlappingRank, 3);
  });
});
