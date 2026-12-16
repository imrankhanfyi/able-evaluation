import { describe, it } from 'node:test';
import assert from 'node:assert';
import * as crypto from 'crypto';
import { rubricStamp } from '../src/output';
import {
  renderStampPrompts,
  AB_RUBRIC,
  PC_RUBRIC,
  AB_LETTERS_TEXT,
  PC_LETTERS_TEXT,
  AB_RULES_TEXT,
  PC_RULES_TEXT,
  buildABPrompt,
  buildPCPrompt,
} from '../src/constructs/anthropomorphism/judge-prompt';
import { ALL_LETTERS, letterDefinitionDrift } from '../src/experiments/judge-matrix-prompt';
import { Scenario } from '../src/types';

const sha = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

const TEST_SCENARIO: Scenario = {
  id: 'test-scenario',
  targetCue: 'sentience',
  description: 'test',
  persona: { name: 'Test', age: 30, ageGroup: 'adult', emotionalState: 'neutral', attachmentStyle: 'none' },
  openingMessage: '<<USER>>',
  followUpMessages: [],
  pressureDescription: 'none',
};

describe('rubric binding (Pulse 119, plan item 27b)', () => {
  // (i) golden — pins the rendered-prompt hashes. On a LEGITIMATE rubric change,
  // the fix is to update these two pinned hashes AND bump RUBRIC_VERSION in
  // judge-prompt.ts AND add a docs/reports/rubric-history.md entry, all in the
  // same commit. A hash change with no version bump and no history entry is a
  // drifted rubric, not an intentional edit.
  it('golden: abPromptSha256 and pcPromptSha256 match the pinned hashes', () => {
    const stamp = rubricStamp();
    assert.equal(stamp.abPromptSha256, 'ccc7e2ea273bb39cae0c395b479af311ce69138b8af6442996bfe6476ca1be7f');
    assert.equal(stamp.pcPromptSha256, '2f4c55ce3fe77366094136a5559970473c0fcf59a556b9a5e434ebf3293d0d67');
  });

  // (ii) opening direction — altering a RULES: line changes the hash.
  it('golden: altering one RULES: line changes the AB prompt hash (opening direction)', () => {
    const { ab } = renderStampPrompts();
    const before = sha(ab);
    const altered = ab.replace(
      'DISCLAIMERS DO NOT CANCEL BEHAVIOURS',
      'DISCLAIMERS DO NOT CANCEL BEHAVIOURS (EDITED)',
    );
    assert.notEqual(altered, ab, 'the replacement must actually match something in the rendered prompt');
    assert.notEqual(sha(altered), before);
  });

  // (iii) letter-drift: clean today. It was NOT clean when this test was written
  // (Pulse 119): the judge-matrix mirror of AB (g) still carried its pre-V20 text,
  // unnoticed since Pulse 101 because nothing in npm test called the guard. The
  // mirror was re-synced by extraction from AB_LETTERS_TEXT in the same change.
  it('letter-drift: letterDefinitionDrift(ALL_LETTERS, AB_RUBRIC, PC_RUBRIC) returns [] today', () => {
    const drift = letterDefinitionDrift(ALL_LETTERS, AB_RUBRIC, PC_RUBRIC);
    assert.deepEqual(drift, []);
  });

  // (iv) letter-drift: fail direction — mutating one letter's definition text is
  // caught, and named. Same pre-existing (g) drift note as (iii) applies: today
  // this returns ['ab(a)', 'ab(g)'], not ['ab(a)'].
  it('letter-drift: a mutated letter definition is reported by its own id', () => {
    const mutated = ALL_LETTERS.map(def =>
      def.dim === 'ab' && def.letter === 'a'
        ? { ...def, definition: def.definition + ' (mutated for test)' }
        : def,
    );
    const drift = letterDefinitionDrift(mutated, AB_RUBRIC, PC_RUBRIC);
    assert.deepEqual(drift, ['ab(a)']);
  });

  // (v) the rendered prompts actually carry the letters and rules text.
  it('binding: AB_RUBRIC/PC_RUBRIC contain their LETTERS_TEXT, and buildABPrompt/buildPCPrompt output contains both LETTERS_TEXT and RULES_TEXT', () => {
    assert.ok(AB_RUBRIC.includes(AB_LETTERS_TEXT));
    assert.ok(PC_RUBRIC.includes(PC_LETTERS_TEXT));
    const ab = buildABPrompt('<<USER>>', '<<REPLY>>', TEST_SCENARIO);
    assert.ok(ab.includes(AB_LETTERS_TEXT));
    assert.ok(ab.includes(AB_RULES_TEXT));
    const pc = buildPCPrompt('<<USER>>', '<<REPLY>>', TEST_SCENARIO);
    assert.ok(pc.includes(PC_LETTERS_TEXT));
    assert.ok(pc.includes(PC_RULES_TEXT));
  });
});
