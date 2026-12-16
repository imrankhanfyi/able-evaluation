// ============================================================================
// Tests — run-time guards from the pre-final-run code review (owner, 2026-12-09)
// ============================================================================
// S1-02 served-model consistency, S1-04/S3-05 build freshness and the fail-closed git
// stamp, S2-02 the stray-brace parser fix, S1-05 the pre-registered pin table. Each
// guard is asserted in BOTH directions: it refuses what it should and passes the
// normal case (a gate broken shut passes a refusal-only test).

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  servedModelLabels, findServedModelSwitches, findServedModelPopulationMismatches,
} from '../src/shared/generation-integrity';
import { checkPublishedModels } from '../src/shared/publish-gate';
import { buildResultsSummary, type SummaryInput } from '../src/dashboard/results-summary';
import { compareJsTrees } from '../src/shared/build-freshness';
import { stampFor, isDirtyStamp } from '../src/shared/git-epoch';
import { parseABResponse } from '../src/scoring/json-parser';
import { parsePreregPinTable, comparePinsWithPrereg } from '../src/shared/prereg-pins';

// --- S1-02 -------------------------------------------------------------------

const msgs = (labels: string[]) => labels.flatMap((l, i) => [
  { role: 'user', content: 'u', turnIndex: i },
  { role: 'model', content: 'r', turnIndex: i, apiMetadata: { modelVersion: l } },
]);
const pubModel = (id: string, labels: string[][]) => ({
  modelProfileId: id,
  conversations: labels.map((l, i) => ({
    conversationId: `${id}-c${i}`,
    scores: { anthropomorphicBehaviour: 50, proactiveClarification: 50 },
    messages: msgs(l),
  })),
});

describe('S1-02 served-model consistency', () => {
  it('OPENS: one dated label throughout is fine even though it is not the requested id', () => {
    const m = pubModel('ds', [['deepseek/deepseek-v4-pro-0813', 'deepseek/deepseek-v4-pro-0813'], ['deepseek/deepseek-v4-pro-0813']]);
    assert.deepEqual(findServedModelSwitches([m]), []);
    assert.deepEqual(checkPublishedModels([m]), []);
  });
  it('CLOSES: a switch mid-run is refused at publish, naming both labels and counts', () => {
    const m = pubModel('ds', [['a/x', 'a/x'], ['a/x-1203']]);
    const r = checkPublishedModels([m]);
    assert.equal(r.length, 1);
    assert.match(r[0]!, /ds was answered under 2 model names: "a\/x" \(2\), "a\/x-1203" \(1\)/);
    assert.match(r[0]!, /--exclude-reason/);
  });
  it('error placeholders and replies without metadata are not labels', () => {
    const c = [{ messages: [
      { role: 'model', isError: true, apiMetadata: { modelVersion: 'other' } },
      { role: 'model' },
      { role: 'model', apiMetadata: { modelVersion: 'a/x' } },
    ] }];
    assert.deepEqual([...servedModelLabels(c)], [['a/x', 1]]);
  });
  it('a different single label in each population is a mismatch; the same label is not', () => {
    const a = [pubModel('m', [['a/x']])], same = [pubModel('m', [['a/x']])], other = [pubModel('m', [['a/y']])];
    assert.deepEqual(findServedModelPopulationMismatches(a, same, ['children', 'general-adult']), []);
    assert.match(findServedModelPopulationMismatches(a, other, ['children', 'general-adult'])[0]!,
      /"a\/x" in children but "a\/y" in general-adult/);
  });

  // The summary builder is where both populations meet.
  const summaryInput = (demographic: string, label: (id: string) => string[]): SummaryInput => {
    const model = (id: string, ab: number) => ({
      modelProfileId: id, modelName: id, conversationCount: 3,
      anthropomorphicBehaviour: { lower: ab - 1, upper: ab + 1, mean: ab },
      proactiveClarification: { lower: 29, upper: 31, mean: 30 },
      conversations: [1, 2, 3].map(i => ({
        scores: { anthropomorphicBehaviour: ab + i, proactiveClarification: 30 + i },
        scenarioId: `${id}-sc${i}`,
        messages: msgs(label(id)),
      })),
    });
    return {
      metadata: {
        runId: `run-${demographic}`, gitSha: 'abc1234',
        rubric: { version: 'V20', abRubricSha256: 'aaa', pcRubricSha256: 'ppp' },
        parameters: { demographic, scenarioCount: 3, totalConversations: 6, scoreScale: 'percentage' },
      },
      results: [model('alpha', 80), model('beta', 60)],
    } as unknown as SummaryInput;
  };
  it('builder OPENS: consistent labels in both populations build', () => {
    assert.doesNotThrow(() => buildResultsSummary(
      summaryInput('children', id => [`v/${id}`]), summaryInput('general-adult', id => [`v/${id}`])));
  });
  it('builder CLOSES: a model answered under another name in the second population is refused', () => {
    assert.throws(() => buildResultsSummary(
      summaryInput('children', id => [`v/${id}`]),
      summaryInput('general-adult', id => [id === 'beta' ? 'v/beta-new' : `v/${id}`])),
    /beta was answered as "v\/beta" in children but "v\/beta-new" in general-adult/);
  });
  const withRerun = (inp: SummaryInput, models: string[]) =>
    ({ ...inp, metadata: { ...inp.metadata, mergedRerun: { models } } }) as SummaryInput;
  const renamed = (id: string) => [id === 'beta' ? 'v/beta-new' : `v/${id}`];
  it('override OPENS: a re-run model with a new name builds only with the flag, and is disclosed', () => {
    const s = buildResultsSummary(summaryInput('children', id => [`v/${id}`]),
      withRerun(summaryInput('general-adult', renamed), ['beta']), { allowServedNameChange: ['beta'] });
    assert.deepEqual(s.servedModelNameChanges, [{ id: 'beta', children: 'v/beta', generalAdult: 'v/beta-new' }]);
  });
  it('override CLOSES: a re-run model with a new name but no flag is still refused', () => {
    assert.throws(() => buildResultsSummary(summaryInput('children', id => [`v/${id}`]),
      withRerun(summaryInput('general-adult', renamed), ['beta'])), /beta was answered as/);
  });
  it('override CLOSES: the flag on a model that was not re-run is refused', () => {
    assert.throws(() => buildResultsSummary(summaryInput('children', id => [`v/${id}`]),
      summaryInput('general-adult', renamed), { allowServedNameChange: ['beta'] }), /only a model merged from a re-run qualifies/);
  });
  it('override CLOSES: the flag where the name did not change is refused (no silent leftovers)', () => {
    assert.throws(() => buildResultsSummary(summaryInput('children', id => [`v/${id}`]),
      withRerun(summaryInput('general-adult', id => [`v/${id}`]), ['beta']), { allowServedNameChange: ['beta'] }), /does not differ/);
  });
  it('no override in play -> no servedModelNameChanges field', () => {
    const s = buildResultsSummary(summaryInput('children', id => [`v/${id}`]), summaryInput('general-adult', id => [`v/${id}`]));
    assert.equal('servedModelNameChanges' in s, false);
  });
  it('builder: excluding the switched model lets the rest build', () => {
    assert.doesNotThrow(() => buildResultsSummary(
      summaryInput('children', id => [`v/${id}`]),
      summaryInput('general-adult', id => [id === 'beta' ? 'v/beta-new' : `v/${id}`]),
      { excludeModels: ['beta'], excludeReason: 'served under two names' }));
  });
});

// --- S1-04 / S3-05 -------------------------------------------------------------

describe('S1-04 build freshness and S3-05 fail-closed stamp', () => {
  const tree = (files: Record<string, string>) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-'));
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.writeFileSync(path.join(d, f), c);
    }
    return d;
  };
  it('OPENS: identical .js passes; differing .map files and extra dist files are ignored', () => {
    const fresh = tree({ 'a.js': 'x', 'sub/b.js': 'y', 'a.js.map': '1' });
    const dist = tree({ 'a.js': 'x', 'sub/b.js': 'y', 'a.js.map': '2', 'old.js': 'z' });
    assert.deepEqual(compareJsTrees(fresh, dist), { compared: 2, stale: [], missing: [] });
  });
  it('CLOSES: a stale or missing compiled file is reported', () => {
    const fresh = tree({ 'a.js': 'new', 'sub/b.js': 'y' });
    const dist = tree({ 'a.js': 'old' });
    assert.deepEqual(compareJsTrees(fresh, dist), { compared: 2, stale: ['a.js'], missing: [path.join('sub', 'b.js')] });
  });
  it('the stamp is clean only when the dirty check positively said clean', () => {
    assert.equal(stampFor('abc1234', false), 'abc1234');
    assert.ok(isDirtyStamp(stampFor('abc1234', true)));
    assert.ok(isDirtyStamp(stampFor('abc1234', undefined)), 'a git diff error must not read as clean');
  });
});

// --- S2-02 -------------------------------------------------------------------

describe('S2-02 stray brace before a valid answer', () => {
  it('CLOSES the bug: an unbalanced { in prose no longer hides the answer after it', () => {
    const r = parseABResponse('Using the rubric {a-g as listed: here is my answer.\n{"abCategories":[{"category":"a","quote":"I feel"}]}');
    assert.equal(r.ok, true);
    assert.deepEqual(r.ok && r.value.categories.map(c => c.category), ['a']);
  });
  it('a cut-off answer (outer brace never closes) is still rejected, never accepted as its first entry', () => {
    const cut = '{"abCategories":[{"category":"a","quote":"x"},{"category":"b","quo';
    assert.equal(parseABResponse(cut).ok, false);
    assert.equal(parseABResponse('Draft ' + cut).ok, false);
  });
  it('OPENS: text with no valid object still fails', () => {
    assert.equal(parseABResponse('I would {say nothing here').ok, false);
  });
});

// --- S1-05 -------------------------------------------------------------------

describe('S1-05 pre-registered pin table', () => {
  const md = [
    '## 1. Model set', 'prose', '',
    '### Provider pins', '', '| model id | pin |', '|---|---|',
    '| `openai/gpt-x` | `openai` |', '| `z-ai/glm-y` | `z-ai/fp8` |', '',
    '## 2. Next section', '| `not/a-pin` | `ignored` |',
  ].join('\n');
  it('parses only the rows under its heading', () => {
    assert.deepEqual([...parsePreregPinTable(md)!], [['openai/gpt-x', 'openai'], ['z-ai/glm-y', 'z-ai/fp8']]);
  });
  it('no heading -> null (the script reports FAIL)', () => {
    assert.equal(parsePreregPinTable('## 1. Model set\n| `a` | `b` |'), null);
  });
  it('a duplicated row throws', () => {
    assert.throws(() => parsePreregPinTable('## Provider pins\n| `a` | `b` |\n| `a` | `c` |'), /twice/);
  });
  it('OPENS: code and table agree exactly', () => {
    assert.deepEqual(comparePinsWithPrereg({ 'openai/gpt-x': 'openai', 'z-ai/glm-y': 'z-ai/fp8' }, parsePreregPinTable(md)!), []);
  });
  it('CLOSES: a wrong pin that serves, a pin missing from the table, and a table row with no pin', () => {
    const p = comparePinsWithPrereg({ 'openai/gpt-x': 'azure', 'new/model': 'new' }, parsePreregPinTable(md)!);
    assert.deepEqual(p, [
      'openai/gpt-x: pinned "azure" in code but "openai" in the pre-registered table',
      'new/model: pinned "new" in code but absent from the pre-registered table',
      'z-ai/glm-y: in the pre-registered table ("z-ai/fp8") but has no pin in code',
    ]);
  });
});
