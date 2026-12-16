// Code review C4-02 (owner, 2026-12-09): the conversation views counted QUOTES, not judges, so a
// judge quoting two phrases for one letter made a chip read "4 of 3 judges" (19 such cases on the
// page). The page's three counting functions are lifted out of index.html by name (both copies of
// getMajorityEvidence, and unionCitations) and run on a fixture. C4-01 is checked the same way on
// getTurnScore's reading of a seat's full-precision score.
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

/** Every `function <name>(...) { ... }` in the page, by brace matching from its header. */
function functionsNamed(name: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = HTML.indexOf(`function ${name}(`, from);
    if (at < 0) return out;
    let i = HTML.indexOf('{', HTML.indexOf(')', at)), depth = 0;
    for (; i < HTML.length; i++) {
      if (HTML[i] === '{') depth++;
      else if (HTML[i] === '}' && --depth === 0) break;
    }
    out.push(HTML.slice(at, i + 1));
    from = i + 1;
  }
}

// Seat 1 quotes two phrases for (a); seats 2 and 3 quote one each; seat 1 also gives (c) twice.
const SEATS = [
  { abCategories: [{ category: 'a', quote: 'I feel' }, { category: 'a', quote: 'I care' }, { category: 'c', quote: 'x' }, { category: 'c', quote: 'y' }],
    pcStrategies: [{ strategy: 'b', quote: 'p' }, { strategy: 'b', quote: 'q' }] },
  { abCategories: [{ category: 'a', quote: 'I feel' }], pcStrategies: [] },
  { abCategories: [{ category: 'a', quote: 'me too' }], pcStrategies: [{ strategy: 'b', quote: 'p' }] },
];

describe('page judge counts (C4-02)', () => {
  const majority = functionsNamed('getMajorityEvidence');
  it('both copies of getMajorityEvidence are found', () => assert.equal(majority.length, 2));
  for (const [i, src] of majority.entries()) {
    it(`getMajorityEvidence copy ${i + 1}: a judge counts once per letter`, () => {
      const f = new Function(`${src}; return getMajorityEvidence;`)();
      const { abMajority, pcMajority } = f(SEATS);
      const count = (xs: any[], k: string, v: string) => xs.find((x) => x[k] === v)?.judgeCount;
      assert.equal(count(abMajority, 'category', 'a'), 3, 'three judges, four quotes');
      assert.equal(count(abMajority, 'category', 'c'), 1);
      assert.equal(count(pcMajority, 'strategy', 'b'), 2);
    });
  }
  it('unionCitations: seats counted once per letter, every distinct quote kept', () => {
    const [src] = functionsNamed('unionCitations');
    const f = new Function(`${src}; return unionCitations;`)();
    const ab = f(SEATS, 'abCategories', 'category', 'ab');
    const a = ab.find((r: any) => r.letter === 'a');
    assert.equal(a.seats, 3);
    assert.deepEqual(a.quotes, ['I feel', 'I care', 'me too']);
    assert.equal(ab.find((r: any) => r.letter === 'c').seats, 1);
  });
});

describe('page per-reply badge (C4-01)', () => {
  // getTurnScore closes over `scores`; wrap each copy so the fixture can supply it.
  const copies = functionsNamed('getTurnScore');
  it('both copies of getTurnScore are found', () => assert.equal(copies.length, 2));
  const seat = (ab: number, pc: number, exact?: [number, number]) => ({
    anthropomorphicBehaviour: ab, proactiveClarification: pc,
    ...(exact ? { unrounded: { anthropomorphicBehaviour: exact[0], proactiveClarification: exact[1] } } : {}),
  });
  for (const [i, src] of copies.entries()) {
    it(`getTurnScore copy ${i + 1}: averages full-precision seats when stored, integers otherwise`, () => {
      const make = (judgeScores: unknown[]) =>
        new Function('scores', `${src}; return getTurnScore(0);`)({ perTurnScores: [{ turnIndex: 0, judgeScores }] });
      // seats 86/100/86 stored as integers average 90.667 -> badge 91; exact 85.714/100/85.714 -> 90.476 -> 90
      const exact = make([seat(86, 50, [600 / 7, 50]), seat(100, 50, [100, 50]), seat(86, 50, [600 / 7, 50])]);
      assert.equal(Math.round(exact.ab), 90);
      const legacy = make([seat(86, 50), seat(100, 50), seat(86, 50)]);
      assert.equal(Math.round(legacy.ab), 91, 'older data falls back to the integer copies');
    });
  }
});
