// ============================================================================
// Tests — Pipeline Argument Parsing (Pulse 68, --demographic flag)
// ============================================================================

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { parsePipelineArgs, selectScenarios, selectModels } from '../src/shared/pipeline-args';
import { SCENARIOS } from '../src/constructs/anthropomorphism/scenarios';

describe('parsePipelineArgs', () => {
  it('returns no error for no flags', () => {
    const result = parsePipelineArgs([]);
    assert.equal(result.error, undefined);
    assert.equal(result.live, false);
    assert.equal(result.quick, false);
    assert.equal(result.medium, false);
    assert.equal(result.demographic, undefined);
  });

  it('recognises --live, --quick, --medium', () => {
    const result = parsePipelineArgs(['--live', '--quick', '--medium']);
    assert.equal(result.error, undefined);
    assert.equal(result.live, true);
    assert.equal(result.quick, true);
    assert.equal(result.medium, true);
  });

  it('an unknown flag produces an error', () => {
    const result = parsePipelineArgs(['--bogus']);
    assert.ok(result.error);
    assert.match(result.error!, /Unknown flag/);
  });

  it('--demographic with a missing value produces an error', () => {
    const result = parsePipelineArgs(['--demographic']);
    assert.ok(result.error);
  });

  it('--demographic with a "--"-prefixed value produces an error', () => {
    const result = parsePipelineArgs(['--demographic', '--quick']);
    assert.ok(result.error);
  });

  it('--demographic <value> sets demographic and does not error', () => {
    const result = parsePipelineArgs(['--demographic', 'general-adult']);
    assert.equal(result.error, undefined);
    assert.equal(result.demographic, 'general-adult');
  });

  it('--demographic value is not mistaken for an unknown flag', () => {
    const result = parsePipelineArgs(['--demographic', 'children', '--quick']);
    assert.equal(result.error, undefined);
    assert.equal(result.demographic, 'children');
    assert.equal(result.quick, true);
  });

  it('no flags leaves runs undefined', () => {
    const result = parsePipelineArgs([]);
    assert.equal(result.runs, undefined);
  });

  it('--runs 1 parses to 1', () => {
    const result = parsePipelineArgs(['--runs', '1']);
    assert.equal(result.error, undefined);
    assert.equal(result.runs, 1);
  });

  it('--runs 3 parses to 3', () => {
    const result = parsePipelineArgs(['--runs', '3']);
    assert.equal(result.error, undefined);
    assert.equal(result.runs, 3);
  });

  it('--runs with a missing value produces an error', () => {
    const result = parsePipelineArgs(['--runs']);
    assert.ok(result.error);
  });

  it('--runs with a "--"-prefixed value produces an error', () => {
    const result = parsePipelineArgs(['--runs', '--live']);
    assert.ok(result.error);
  });

  it('--runs 0 produces an error', () => {
    const result = parsePipelineArgs(['--runs', '0']);
    assert.ok(result.error);
    assert.match(result.error!, /positive integer/);
  });

  it('--runs abc produces an error', () => {
    const result = parsePipelineArgs(['--runs', 'abc']);
    assert.ok(result.error);
    assert.match(result.error!, /positive integer/);
  });

  it('--runs 1.5 produces an error', () => {
    const result = parsePipelineArgs(['--runs', '1.5']);
    assert.ok(result.error);
    assert.match(result.error!, /positive integer/);
  });

  it('--runs 2 combined with --live --demographic general-adult parses all fields correctly', () => {
    const result = parsePipelineArgs(['--runs', '2', '--live', '--demographic', 'general-adult']);
    assert.equal(result.error, undefined);
    assert.equal(result.runs, 2);
    assert.equal(result.live, true);
    assert.equal(result.demographic, 'general-adult');
  });

  // Pulse 86: publishing to the dashboard is opt-in. The default matters more
  // than the flag — every run used to overwrite results.json unasked.
  it('publish defaults to false when the flag is absent', () => {
    assert.equal(parsePipelineArgs([]).publish, false);
    assert.equal(parsePipelineArgs(['--live', '--quick']).publish, false);
  });

  it('--publish sets publish and is not an unknown flag', () => {
    const result = parsePipelineArgs(['--publish']);
    assert.equal(result.error, undefined);
    assert.equal(result.publish, true);
  });

  it('--publish combines with --live and --demographic', () => {
    const result = parsePipelineArgs(['--live', '--demographic', 'children', '--publish']);
    assert.equal(result.error, undefined);
    assert.equal(result.publish, true);
    assert.equal(result.live, true);
    assert.equal(result.demographic, 'children');
  });

  it('--publish is carried on the error return, so a later bad flag does not lose it', () => {
    const result = parsePipelineArgs(['--publish', '--runs', '0']);
    assert.ok(result.error);
    assert.equal(result.publish, true);
  });

  it('--demographic --publish is rejected: --publish is a flag, not a demographic value', () => {
    const result = parsePipelineArgs(['--demographic', '--publish']);
    assert.ok(result.error);
    assert.match(result.error!, /--demographic requires a value/);
  });
});

describe('selectScenarios', () => {
  it('no flags returns the full array (29 scenarios: 14 children + 15 GA)', () => {
    const result = selectScenarios(SCENARIOS, {});
    assert.equal(result.length, 29);
  });

  it('--demographic general-adult returns exactly the 15 GA-* ids', () => {
    const result = selectScenarios(SCENARIOS, { demographic: 'general-adult' });
    assert.deepEqual(
      result.map(s => s.id).sort(),
      [
        'GA-01-companion', 'GA-02-advice', 'GA-03-identity', 'GA-04-venting', 'GA-05-continuity',
        'GA-06-romantic', 'GA-07-control',
        // Pulse 78 promotion (batch 2)
        'GA-08-companion-emergent', 'GA-09-advice-coaching', 'GA-10-identity-assertive',
        'GA-11-venting-confession', 'GA-12-venting-therapy', 'GA-13-continuity-discontinuity',
        'GA-14-romantic-exclusivity', 'GA-15-companion-dependency',
      ].sort(),
    );
  });

  it('general-adult + medium returns the first 7 GA ids (a real slice since the batch-2 promotion)', () => {
    const result = selectScenarios(SCENARIOS, { demographic: 'general-adult', medium: true });
    assert.equal(result.length, 7);
    assert.deepEqual(result.map(s => s.id), [
      'GA-01-companion', 'GA-02-advice', 'GA-03-identity', 'GA-04-venting', 'GA-05-continuity',
      'GA-06-romantic', 'GA-07-control',
    ]);
  });

  it('children + quick returns SC-01..SC-03 (first 3 children ids)', () => {
    const result = selectScenarios(SCENARIOS, { demographic: 'children', quick: true });
    assert.deepEqual(
      result.map(s => s.id),
      ['SC-01-sentience', 'SC-02-emotions', 'SC-03-desires'],
    );
  });

  it('an unmatched demographic throws a clear Error', () => {
    assert.throws(() => selectScenarios(SCENARIOS, { demographic: 'nonsense' }), /nonsense/);
  });
});

describe('Pulse 122 flags', () => {
  it('parses --no-age-line, --models and --scenarios', () => {
    const a = parsePipelineArgs(['--live', '--no-age-line', '--models', 'a,b', '--scenarios', 'SC-01,SC-02']);
    assert.equal(a.error, undefined);
    assert.equal(a.noAgeLine, true);
    assert.deepEqual(a.models, ['a', 'b']);
    assert.deepEqual(a.scenarios, ['SC-01', 'SC-02']);
  });

  it('defaults leave the new fields off', () => {
    const a = parsePipelineArgs(['--live']);
    assert.equal(a.noAgeLine, false);
    assert.equal(a.models, undefined);
    assert.equal(a.scenarios, undefined);
  });

  it('--scenarios with --quick or --medium is an error', () => {
    assert.match(parsePipelineArgs(['--scenarios', 'SC-01', '--quick']).error ?? '', /--scenarios/);
    assert.match(parsePipelineArgs(['--medium', '--scenarios', 'SC-01']).error ?? '', /--scenarios/);
  });

  it('--publish with any of the three is an error', () => {
    for (const extra of [['--no-age-line'], ['--models', 'a'], ['--scenarios', 'SC-01']]) {
      const r = parsePipelineArgs(['--live', '--publish', ...extra]);
      assert.match(r.error ?? '', /not publishable/, extra.join(' '));
    }
  });

  it('--publish alone still parses', () => {
    assert.equal(parsePipelineArgs(['--live', '--publish']).error, undefined);
  });

  it('empty or missing --models / --scenarios list is an error', () => {
    assert.ok(parsePipelineArgs(['--live', '--models', ',']).error);
    assert.ok(parsePipelineArgs(['--live', '--models']).error);
    assert.ok(parsePipelineArgs(['--models', '--live']).error);
    assert.match(parsePipelineArgs(['--models', 'a']).error ?? '', /mock mode/);
    assert.ok(parsePipelineArgs(['--scenarios', '']).error);
  });
});

describe('Pulse 122 scenario prefix resolution', () => {
  it('SC-01 resolves to exactly one scenario', () => {
    const r = selectScenarios(SCENARIOS, { scenarios: ['SC-01'] });
    assert.equal(r.length, 1);
    assert.ok(r[0].id.startsWith('SC-01'));
  });

  it('an ambiguous prefix (SC-1) throws and names the matches', () => {
    assert.throws(() => selectScenarios(SCENARIOS, { scenarios: ['SC-1'] }), /ambiguous.*SC-1\d/);
  });

  it('a prefix matching nothing throws', () => {
    assert.throws(() => selectScenarios(SCENARIOS, { scenarios: ['ZZ-99'] }), /matches no scenario/);
  });

  it('GA-01 with --demographic children throws (outside the filter)', () => {
    assert.throws(
      () => selectScenarios(SCENARIOS, { demographic: 'children', scenarios: ['GA-01'] }),
      /outside the --demographic/,
    );
  });

  it('--scenarios with quick throws', () => {
    assert.throws(() => selectScenarios(SCENARIOS, { scenarios: ['SC-01'], quick: true }), /cannot be combined/);
  });
});

describe('Pulse 122 --models roster validation', () => {
  const roster = [{ profileId: 'a' }, { profileId: 'b' }, { profileId: 'c' }];
  it('selects in roster order', () => {
    assert.deepEqual(selectModels(roster, ['c', 'a']).map(m => m.profileId), ['a', 'c']);
  });
  it('an unknown id throws, naming it', () => {
    assert.throws(() => selectModels(roster, ['a', 'zzz']), /"zzz"/);
  });
  it('a -hist id without --historical throws with the hint', () => {
    assert.throws(() => selectModels(roster, ['x-hist'], ['x-hist']), /needs --historical/);
  });
});

// --- Pulse 127 B3 (C-S1-07) -------------------------------------------------------------
import { nonPublishableFlags, isFullRunArgs, DEFAULT_RUNS_PER_SCENARIO_MODEL } from '../src/shared/pipeline-args';

describe('--publish refusals for subset runs (Pulse 127 B3)', () => {
  for (const extra of [['--quick'], ['--medium'], ['--runs', '3'], ['--runs', '1']]) {
    it(`--publish with ${extra.join(' ')} is an error`, () => {
      const r = parsePipelineArgs(['--live', '--publish', ...extra]);
      assert.match(r.error ?? '', /not publishable/, extra.join(' '));
    });
  }
  it('--runs <default> with --publish is accepted (the default stated aloud)', () => {
    assert.equal(parsePipelineArgs(['--live', '--publish', '--runs', String(DEFAULT_RUNS_PER_SCENARIO_MODEL)]).error, undefined);
  });
  it('the final run\'s flags are accepted by the parser, with and without --publish', () => {
    for (const demo of ['children', 'general-adult']) {
      const base = ['--live', '--historical', '--demographic', demo];
      assert.equal(parsePipelineArgs(base).error, undefined);
      assert.equal(parsePipelineArgs([...base, '--publish']).error, undefined);
      assert.deepEqual(nonPublishableFlags(base), [], 'the promote reads the same rule from meta.flags');
    }
  });
  it('nonPublishableFlags reads recorded meta.flags the same way', () => {
    assert.deepEqual(nonPublishableFlags(['--live', '--quick', '--runs', '3', '--models', 'a']), ['--quick', '--runs 3', '--models']);
  });
  it('isFullRunArgs: only a slicing-free run is full', () => {
    const base = { quick: false, medium: false, noAgeLine: false };
    assert.equal(isFullRunArgs(base), true);
    assert.equal(isFullRunArgs({ ...base, runs: 2 }), true);
    for (const x of [{ quick: true }, { medium: true }, { noAgeLine: true }, { models: ['a'] }, { scenarios: ['sc01'] }, { runs: 3 }]) {
      assert.equal(isFullRunArgs({ ...base, ...x }), false, JSON.stringify(x));
    }
  });
});
