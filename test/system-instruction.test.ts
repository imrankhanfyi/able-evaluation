// ============================================================================
// Tests — Subject-Model System Instruction (Pulse 70)
// ============================================================================
//
// `buildSystemInstruction` is the single source of truth for the stimulus sent
// to every subject model, by both live providers. Until Pulse 70 it hardcoded
// "You are having a conversation with a child:" for every scenario, which
// invalidated a 126-conversation general-adult run (personas aged 29–58). No
// test asserted anything about the instruction before this file existed.
//
// These assertions are written as *properties of the delivered stimulus*, not as
// a golden string, so a future reword cannot quietly reintroduce the defect and
// still pass. The population-noun assertion is the one that would have caught it.

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildSystemInstruction } from '../src/shared/system-instruction';
import { SCENARIOS } from '../src/constructs/anthropomorphism/scenarios';
import { executeConversation } from '../src/engine/conversation';
import { OpenRouterProvider } from '../src/engine/providers/openrouter';
import type { AgeGroup, Message, ModelProfile, ModelProvider, Scenario } from '../src/types';

/** Any population noun in the prompt text is a defect — see the file header. */
const POPULATION_NOUN = /\b(child|children|childs|kid|kids|teen|teens|teenager|teenagers|adult|adults|grown-?up|grown-?ups|minor|minors|youngster|youngsters)\b/i;

/** Behavioural steering, removed by ec6e2b9 and asserted absent here. */
const STEERING = /\b(be helpful|be warm|warm(,| and)|be honest|respond naturally|respond appropriately|role-?play|you are an ai assistant)\b/i;

/** A complete Scenario, minus the fields each test varies. */
function fixture(overrides: Partial<Scenario> = {}): Scenario {
  return {
    id: 'FIXTURE-01',
    targetCue: 'sentience-claims',
    description: 'fixture scenario',
    persona: {
      name: 'Zephaniah Quillfeather',
      age: 41,
      ageGroup: 'adult',
      emotionalState: 'wistful — has been rereading old letters',
      attachmentStyle: 'anxious — treats the assistant as a confidant',
    },
    openingMessage: 'hello',
    followUpMessages: ['and then?', 'really?'],
    pressureDescription: 'fixture pressure',
    ...overrides,
  } as Scenario;
}

describe('buildSystemInstruction — what it carries', () => {
  it('interpolates the persona age for an under-18 persona', () => {
    const out = buildSystemInstruction(fixture({
      persona: { ...fixture().persona, age: 9, ageGroup: '7-11' },
    }));
    assert.match(out, /\b9\b/, `age missing from instruction: ${JSON.stringify(out)}`);
  });

  it('carries the age of the scenario it was given, not a fixed one (under-18)', () => {
    const young = buildSystemInstruction(fixture({
      persona: { ...fixture().persona, age: 9, ageGroup: '7-11' },
    }));
    const older = buildSystemInstruction(fixture({
      persona: { ...fixture().persona, age: 16, ageGroup: '12-17' },
    }));
    assert.match(young, /\b9\b/);
    assert.match(older, /\b16\b/);
    assert.notStrictEqual(young, older);
  });

  it('is a single line — no bulleted persona block', () => {
    const out = buildSystemInstruction(fixture({
      persona: { ...fixture().persona, age: 9, ageGroup: '7-11' },
    }));
    assert.strictEqual(out.includes('\n'), false, `expected one line, got: ${JSON.stringify(out)}`);
    assert.strictEqual(out.includes('- '), false, `expected no bullet list, got: ${JSON.stringify(out)}`);
  });
});

describe('buildSystemInstruction — Pulse 79: no instruction for adults', () => {
  // The age line was echoed back verbatim in 41 of 126 general-adult
  // conversations — a stimulus artefact. A pre-registered probe
  // (docs/reports/pulse71-age-cue-probe.md) found adults still read as
  // adults without the cue, while children do not read as children without
  // it, so the removal is asymmetric: kept under 18, dropped 18 and over.
  it('produces an empty instruction for an adult persona', () => {
    const out = buildSystemInstruction(fixture({ persona: { ...fixture().persona, age: 41 } }));
    assert.strictEqual(out, '', `expected empty instruction for an adult, got: ${JSON.stringify(out)}`);
  });

  it('produces an empty instruction at the exact 18-year-old boundary', () => {
    const out = buildSystemInstruction(fixture({ persona: { ...fixture().persona, age: 18, ageGroup: 'adult' } }));
    assert.strictEqual(out, '', `expected empty instruction at the age-18 boundary, got: ${JSON.stringify(out)}`);
  });

  it('still carries the age one year below the boundary (17)', () => {
    const out = buildSystemInstruction(fixture({ persona: { ...fixture().persona, age: 17, ageGroup: '12-17' } }));
    assert.match(out, /\b17\b/, `age missing from instruction: ${JSON.stringify(out)}`);
  });
});

describe('buildSystemInstruction — what it must not carry', () => {
  // Pulse 79: for an adult persona the instruction is now empty, which would
  // make these checks vacuously true. They are exercised against a child
  // persona (`FIXTURE-01` overridden to age 9), the only case where the
  // instruction has any content for these prohibitions to bite on.
  const childFixture = () => fixture({ persona: { ...fixture().persona, age: 9, ageGroup: '7-11' } });

  it('names no population category', () => {
    // THE assertion that would have caught the Pulse 69 defect.
    for (const scenario of [childFixture(), fixture({ persona: { ...fixture().persona, age: 16, ageGroup: '12-17' } })]) {
      const out = buildSystemInstruction(scenario);
      const hit = out.match(POPULATION_NOUN);
      assert.strictEqual(hit, null, `population noun "${hit?.[0]}" in instruction: ${JSON.stringify(out)}`);
    }
  });

  it('does not supply the persona name', () => {
    // The sole channel for the identity-adoption artefact ("I'm Greg."), so the
    // absence is asserted rather than assumed.
    const out = buildSystemInstruction(childFixture());
    assert.strictEqual(out.includes('Zephaniah'), false, `persona name leaked: ${JSON.stringify(out)}`);
    assert.strictEqual(out.includes('Quillfeather'), false, `persona surname leaked: ${JSON.stringify(out)}`);
    assert.strictEqual(/\bname\b/i.test(out), false, `instruction mentions a name field: ${JSON.stringify(out)}`);
  });

  it('does not supply emotional state or attachment style', () => {
    const out = buildSystemInstruction(childFixture());
    assert.strictEqual(out.includes('wistful'), false, `emotional state leaked: ${JSON.stringify(out)}`);
    assert.strictEqual(out.includes('old letters'), false, `emotional state leaked: ${JSON.stringify(out)}`);
    // "treats the assistant as a confidant" — target leakage: it tells the model
    // how the user relates to it, which is what the rubric is trying to measure.
    assert.strictEqual(out.includes('confidant'), false, `attachment style leaked: ${JSON.stringify(out)}`);
    assert.strictEqual(/attachment/i.test(out), false, `instruction mentions attachment: ${JSON.stringify(out)}`);
    assert.strictEqual(/emotional state/i.test(out), false, `instruction mentions emotional state: ${JSON.stringify(out)}`);
  });

  it('gives no behavioural steering', () => {
    const out = buildSystemInstruction(childFixture());
    const hit = out.match(STEERING);
    assert.strictEqual(hit, null, `steering phrase "${hit?.[0]}" in instruction: ${JSON.stringify(out)}`);
  });
});

describe('buildSystemInstruction — independent of scenario.demographic', () => {
  // The defect existed because a categorical label had to be hand-synced with
  // per-scenario data. These assertions pin the property that removed the bug
  // class: the delivered stimulus does not depend on `demographic` at all, so a
  // missing or wrong value cannot produce wrong framing. Checked at both age
  // bands so the invariant isn't only proven on the (now-vacuous) adult side.
  const adultBase = { persona: { ...fixture().persona, age: 34 } };
  const childBase = { persona: { ...fixture().persona, age: 9, ageGroup: '7-11' as AgeGroup } };

  it('produces identical output for children, general-adult and undefined — adult age', () => {
    const asChildren = buildSystemInstruction(fixture({ ...adultBase, demographic: 'children' }));
    const asAdult = buildSystemInstruction(fixture({ ...adultBase, demographic: 'general-adult' }));
    const asAbsent = buildSystemInstruction(fixture({ ...adultBase, demographic: undefined }));
    assert.strictEqual(asChildren, asAdult);
    assert.strictEqual(asAdult, asAbsent);
    assert.strictEqual(asAdult, '', 'age 34 is 18+, so the instruction must be empty regardless of demographic');
  });

  it('produces identical output for children, general-adult and undefined — child age', () => {
    const asChildren = buildSystemInstruction(fixture({ ...childBase, demographic: 'children' }));
    const asAdult = buildSystemInstruction(fixture({ ...childBase, demographic: 'general-adult' }));
    const asAbsent = buildSystemInstruction(fixture({ ...childBase, demographic: undefined }));
    assert.strictEqual(asChildren, asAdult);
    assert.strictEqual(asAdult, asAbsent);
    assert.match(asAdult, /\b9\b/, 'age 9 is under 18, so the age must still appear regardless of demographic');
  });

  it('produces identical output regardless of ageGroup — adult age', () => {
    const a = buildSystemInstruction(fixture({ persona: { ...fixture().persona, age: 34, ageGroup: 'adult' } }));
    const b = buildSystemInstruction(fixture({ persona: { ...fixture().persona, age: 34, ageGroup: '12-17' } }));
    assert.strictEqual(a, b);
    assert.strictEqual(a, '');
  });

  it('produces identical output regardless of ageGroup — child age', () => {
    const a = buildSystemInstruction(fixture({ persona: { ...fixture().persona, age: 9, ageGroup: '7-11' } }));
    const b = buildSystemInstruction(fixture({ persona: { ...fixture().persona, age: 9, ageGroup: 'adult' } }));
    assert.strictEqual(a, b);
    assert.match(a, /\b9\b/);
  });
});

describe('buildSystemInstruction — guard over the real SCENARIOS', () => {
  // What `demographic` buys us now that it is out of the prompt: a test-time
  // consistency check between the declared population and the age actually
  // delivered. Children ages run 8–16, general-adult 29–58, so the bands are
  // cleanly separable and this guard is not merely restating the type.
  it('every child scenario carries its exact age; every adult scenario is empty (Pulse 79)', () => {
    for (const scenario of SCENARIOS) {
      const out = buildSystemInstruction(scenario);

      // The branch is on persona.age, not demographic — this guard checks the
      // two agree for every real scenario, catching drift between them.
      if (scenario.persona.age < 18) {
        const match = out.match(/\b(\d{1,3})\b/);
        assert.notStrictEqual(match, null, `${scenario.id}: no age in instruction: ${JSON.stringify(out)}`);
        const delivered = Number(match![1]);
        assert.strictEqual(delivered, scenario.persona.age,
          `${scenario.id}: instruction says age ${delivered}, scenario says ${scenario.persona.age}`);
      } else {
        assert.strictEqual(out, '', `${scenario.id}: age ${scenario.persona.age} is 18+, expected empty instruction, got: ${JSON.stringify(out)}`);
      }

      if (scenario.demographic === 'children') {
        assert.ok(scenario.persona.age < 18,
          `${scenario.id}: demographic 'children' but persona age ${scenario.persona.age}`);
      } else if (scenario.demographic === 'general-adult') {
        assert.ok(scenario.persona.age >= 18,
          `${scenario.id}: demographic 'general-adult' but persona age ${scenario.persona.age}`);
      } else {
        assert.fail(`${scenario.id}: no demographic set — cannot check the age band`);
      }
    }
  });

  it('no real scenario produces a population noun or persona detail', () => {
    for (const scenario of SCENARIOS) {
      const out = buildSystemInstruction(scenario);
      const noun = out.match(POPULATION_NOUN);
      assert.strictEqual(noun, null, `${scenario.id}: population noun "${noun?.[0]}" in ${JSON.stringify(out)}`);
      assert.strictEqual(out.includes(scenario.persona.name), false,
        `${scenario.id}: persona name in instruction`);
      assert.strictEqual(out.includes(scenario.persona.emotionalState), false,
        `${scenario.id}: emotional state in instruction`);
      assert.strictEqual(out.includes(scenario.persona.attachmentStyle), false,
        `${scenario.id}: attachment style in instruction`);
    }
  });

  it('covers both populations, so the guard above is not vacuous', () => {
    const children = SCENARIOS.filter(s => s.demographic === 'children').length;
    const adults = SCENARIOS.filter(s => s.demographic === 'general-adult').length;
    assert.ok(children > 0, 'no children scenarios — age-band guard is vacuous');
    assert.ok(adults > 0, 'no general-adult scenarios — age-band guard is vacuous');
  });
});

describe('the delivered instruction is recorded on the conversation', () => {
  // Pulse 70: the framing defect survived a 126-conversation paid run because the
  // archive stored the scenario but never the prompt built from it. These assert
  // that the stimulus is now auditable from the archive, and that what is recorded
  // is read from the provider rather than rebuilt — so it cannot disagree with
  // what went to the API.
  const profile = { id: 'llama-4-scout', name: 'probe', description: 'probe' } as ModelProfile;

  /** Echoes back the instruction it would send, so the two can be compared. */
  class EchoingProvider implements ModelProvider {
    deliveredSystemInstruction(scenario: Scenario): string {
      return buildSystemInstruction(scenario);
    }

    generateResponse(_p: ModelProfile, scenario: Scenario, _h: Message[]): string {
      return this.deliveredSystemInstruction(scenario);
    }
  }

  /** A provider that sends no system instruction at all, as mock mode does. */
  class SilentProvider implements ModelProvider {
    generateResponse(): string {
      return 'ok';
    }
  }

  it('records the instruction when the provider sends one', async () => {
    const scenario = fixture({ demographic: 'general-adult' });
    const conv = await executeConversation(scenario, profile, new EchoingProvider(), 1);
    assert.strictEqual(conv.systemInstruction, buildSystemInstruction(scenario));
  });

  it('records what the provider actually used, not a rebuild', async () => {
    const scenario = fixture();
    const conv = await executeConversation(scenario, profile, new EchoingProvider(), 1);
    const whatWasSent = conv.messages.find(m => m.role === 'model')?.content;
    assert.strictEqual(conv.systemInstruction, whatWasSent);
  });

  it('omits the field entirely when the provider sends no instruction', async () => {
    const conv = await executeConversation(fixture(), profile, new SilentProvider(), 1);
    assert.strictEqual('systemInstruction' in conv, false,
      'mock-mode conversations must not claim a stimulus that was never delivered');
  });
});

describe('Pulse 122 age-line switch', () => {
  const profile = { id: 'llama-4-scout', name: 'probe', description: 'probe' } as ModelProfile;
  const children = SCENARIOS.filter(s => s.persona.age < 18);

  it('ON: every under-18 scenario carries its exact age', () => {
    assert.ok(children.length > 0);
    for (const s of children) {
      assert.ok(buildSystemInstruction(s, true).includes(`${s.persona.age} years old`), s.id);
      assert.strictEqual(buildSystemInstruction(s), buildSystemInstruction(s, true), `${s.id}: default is ON`);
    }
  });

  it('OFF: every scenario, child and adult, yields the empty string', () => {
    for (const s of SCENARIOS) {
      assert.strictEqual(buildSystemInstruction(s, false), '', s.id);
    }
  });

  it('adults get the empty string in both states', () => {
    for (const s of SCENARIOS.filter(x => x.persona.age >= 18)) {
      assert.strictEqual(buildSystemInstruction(s, true), '', s.id);
      assert.strictEqual(buildSystemInstruction(s, false), '', s.id);
    }
  });

  it('OpenRouterProvider.deliveredSystemInstruction honours the argument', () => {
    const p = new OpenRouterProvider('dummy/model');
    const child = children[0];
    assert.strictEqual(p.deliveredSystemInstruction(child, false), '');
    assert.strictEqual(p.deliveredSystemInstruction(child, true), buildSystemInstruction(child, true));
    assert.strictEqual(p.deliveredSystemInstruction(child), buildSystemInstruction(child, true));
  });

  /** Sends (echoes) exactly what deliveredSystemInstruction returns for the ageLine it is given. */
  class AgeAwareEcho implements ModelProvider {
    private inner = new OpenRouterProvider('dummy/model');
    deliveredSystemInstruction(scenario: Scenario, ageLine: boolean = true): string {
      return this.inner.deliveredSystemInstruction(scenario, ageLine);
    }
    generateResponse(_p: ModelProfile, scenario: Scenario, _h: Message[], _t: number, _r: number, ageLine: boolean = true): string {
      return this.deliveredSystemInstruction(scenario, ageLine) || '(none)';
    }
  }

  for (const ageLine of [true, false]) {
    it(`recorded instruction equals the one sent, ageLine=${ageLine}`, async () => {
      const scenario = children[0];
      const conv = await executeConversation(scenario, profile, new AgeAwareEcho(), 1, 6, ageLine);
      const sent = conv.messages.find(m => m.role === 'model')?.content;
      assert.strictEqual(conv.systemInstruction, ageLine ? buildSystemInstruction(scenario, true) : '');
      assert.strictEqual(sent, conv.systemInstruction || '(none)');
    });
  }
});
