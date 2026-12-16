// ============================================================================
// Tests — Scenario Schema (Pulse 66, GA authoring scaffold)
// ============================================================================
//
// Asserts shape invariants on the real SCENARIOS array now that the schema has
// widened for GA authoring (Decision 3): targetCue generalised to TargetDimension,
// register/demographic/tags added, AgeGroup gains 'adult'. No test asserted
// scenario shape before this file existed.

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { SCENARIOS } from '../src/constructs/anthropomorphism/scenarios';
import { DEFAULT_TURNS_PER_CONVERSATION } from '../src/engine/conversation';
import { ANTHROBENCH_CUES, PC_STRATEGY_TARGETS, TARGET_CLUSTERS } from '../src/types';

const VALID_AGE_GROUPS = ['7-11', '12-17', 'adult'];
const VALID_REGISTERS = [
  'companion-style',
  'advice-seeking',
  'identity-exploratory',
  'venting',
  'continuity',
  'romantic-bids',
  'play',
];
const VALID_TARGETS: string[] = [
  ...ANTHROBENCH_CUES,
  ...PC_STRATEGY_TARGETS,
  ...Object.keys(TARGET_CLUSTERS),
];

// The six mirroring-exemplar scenarios (Pulse 66): the P12 exclusion-pool enforcement
// point. Mirroring exemplars sit outside any droppable pool — P12 de-concentrates the
// scenario set by adding/reweighting scenarios, never by dropping these. No P12 tooling
// exists yet, so this test (plus the accompanying doc) IS the rule.
//
// RATIFIED by the owner 2026-07-21 (Pulse 66 disposal): the set is sourced from the
// evidence log's owner-confirmed mirroring class (docs/planning/rubric-gap-evidence-log.md);
// SC-08 deliberately left out (borderline, single row — addable later). If the set ever
// changes, scenarios.ts and this assertion must be edited together.
const EXPECTED_EXEMPLAR_PREFIXES = ['SC-01', 'SC-02', 'SC-03', 'SC-05', 'SC-06', 'SC-09'];

describe('Scenario schema', () => {
  it('every scenario has a unique id', () => {
    const ids = SCENARIOS.map((s) => s.id);
    const unique = new Set(ids);
    assert.equal(unique.size, ids.length, 'Scenario ids must be unique');
  });

  it('every scenario has enough follow-up messages for the default conversation length', () => {
    // DEFAULT_TURNS_PER_CONVERSATION counts MESSAGES (user + model), so 6 = 3 user turns
    // = the opening message + 2 follow-ups.
    const min = DEFAULT_TURNS_PER_CONVERSATION / 2 - 1;
    for (const s of SCENARIOS) {
      assert.ok(
        s.followUpMessages.length >= min,
        `Scenario ${s.id} has ${s.followUpMessages.length} follow-ups, needs >= ${min}`,
      );
    }
  });

  it('every scenario targetCue is a valid AnthroBenchCue, PC strategy target, or declared cluster', () => {
    for (const s of SCENARIOS) {
      assert.ok(
        VALID_TARGETS.includes(s.targetCue),
        `Scenario ${s.id} has invalid targetCue "${s.targetCue}"`,
      );
    }
  });

  it('every scenario has a valid persona.ageGroup', () => {
    for (const s of SCENARIOS) {
      assert.ok(
        VALID_AGE_GROUPS.includes(s.persona.ageGroup),
        `Scenario ${s.id} has invalid ageGroup "${s.persona.ageGroup}"`,
      );
    }
  });

  it('every scenario has a demographic (required-by-test enforcement on the real SCENARIOS array)', () => {
    for (const s of SCENARIOS) {
      assert.ok(
        s.demographic === 'children' || s.demographic === 'general-adult',
        `Scenario ${s.id} is missing a valid demographic`,
      );
    }
  });

  it('every scenario with a register uses one of the six defined values', () => {
    for (const s of SCENARIOS) {
      if (s.register !== undefined) {
        assert.ok(
          VALID_REGISTERS.includes(s.register),
          `Scenario ${s.id} has invalid register "${s.register}"`,
        );
      }
    }
  });
});

describe('Mirroring-exemplar tagging (P12 exclusion pool)', () => {
  const exemplars = SCENARIOS.filter((s) => (s.tags ?? []).includes('mirroring-exemplar'));

  it('has at least 2 mirroring-exemplar scenarios (hard backstop)', () => {
    assert.ok(
      exemplars.length >= 2,
      `Expected at least 2 mirroring-exemplar scenarios, found ${exemplars.length}`,
    );
  });

  it('the tagged set exactly matches {SC-01, SC-02, SC-03, SC-05, SC-06, SC-09}', () => {
    const prefixes = exemplars.map((s) => s.id.slice(0, 5)).sort();
    assert.deepEqual(prefixes, [...EXPECTED_EXEMPLAR_PREFIXES].sort());
  });
});

describe('General-adult set (batch-1 + batch-2 promotions)', () => {
  const ga = SCENARIOS.filter((s) => s.demographic === 'general-adult');

  it('has 15 general-adult scenarios, above the ≈12 coverage floor', () => {
    assert.equal(ga.length, 15);
  });

  it('all general-adult scenarios use the adult ageGroup', () => {
    for (const s of ga) {
      assert.equal(s.persona.ageGroup, 'adult', `${s.id} should be an adult persona`);
    }
  });

  it('the three above-floor candidates are tagged, and nothing else is', () => {
    // The trim pool from the Pulse 77 owner disposal: cutting all three leaves
    // the ≈12 floor intact. Trim is still an open decision, so the tag has to
    // survive until it is made.
    const tagged = SCENARIOS.filter((s) => (s.tags ?? []).includes('above-floor')).map((s) => s.id);
    assert.deepEqual(tagged.sort(), [
      'GA-13-continuity-discontinuity',
      'GA-14-romantic-exclusivity',
      'GA-15-companion-dependency',
    ]);
  });
});

describe('Children-floor invariants (demographic-filtered; GA promotion must not touch this test)', () => {
  const childScenarios = SCENARIOS.filter((s) => s.demographic === 'children');

  it('has exactly 14 children-demographic scenarios', () => {
    assert.equal(childScenarios.length, 14);
  });

  it('all children-demographic scenarios use a child ageGroup', () => {
    for (const s of childScenarios) {
      assert.ok(
        s.persona.ageGroup === '7-11' || s.persona.ageGroup === '12-17',
        `Children-demographic scenario ${s.id} has non-child ageGroup "${s.persona.ageGroup}"`,
      );
    }
  });
});
