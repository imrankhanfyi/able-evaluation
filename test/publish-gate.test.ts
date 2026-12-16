import { describe, it } from 'node:test';
import assert from 'node:assert';
import { decidePublication } from '../src/shared/publish-gate';

describe('decidePublication', () => {
  it('refuses when --publish was not passed, even on a perfect run', () => {
    const d = decidePublication({
      requested: false, totalConversations: 510, failedScoringCount: 0,
    });
    assert.equal(d.publish, false);
    assert.equal(d.reason, 'not-requested');
    assert.equal(d.scoredCount, 510);
  });

  it('publishes a clean run when --publish was passed', () => {
    const d = decidePublication({
      requested: true, totalConversations: 510, failedScoringCount: 0,
    });
    assert.equal(d.publish, true);
    assert.equal(d.reason, undefined);
    assert.equal(d.scoredCount, 510);
  });

  // The case that shipped unguarded: the failed Pulse 86 GA run published an
  // empty dataset over the dashboard and exited 0.
  it('refuses when nothing scored, even with --publish (the Pulse 86 failure)', () => {
    const d = decidePublication({
      requested: true, totalConversations: 510, failedScoringCount: 510,
    });
    assert.equal(d.publish, false);
    assert.equal(d.reason, 'nothing-scored');
    assert.equal(d.scoredCount, 0);
  });

  it('publishes a partially-failed run — the gate is zero, not a fraction', () => {
    const d = decidePublication({
      requested: true, totalConversations: 510, failedScoringCount: 509,
    });
    assert.equal(d.publish, true);
    assert.equal(d.scoredCount, 1);
  });

  it('reports not-requested (not nothing-scored) when both are true', () => {
    const d = decidePublication({
      requested: false, totalConversations: 510, failedScoringCount: 510,
    });
    assert.equal(d.publish, false);
    assert.equal(d.reason, 'not-requested');
  });

  it('refuses an empty run rather than dividing by nothing', () => {
    const d = decidePublication({
      requested: true, totalConversations: 0, failedScoringCount: 0,
    });
    assert.equal(d.publish, false);
    assert.equal(d.reason, 'nothing-scored');
    assert.equal(d.scoredCount, 0);
  });

  it('refuses rather than publishing if failures somehow exceed the total', () => {
    const d = decidePublication({
      requested: true, totalConversations: 10, failedScoringCount: 12,
    });
    assert.equal(d.publish, false);
    assert.equal(d.reason, 'nothing-scored');
  });
});

// --- Pulse 127 B3 -----------------------------------------------------------------------
import {
  checkPublishedModels, checkArchiveStructure, countPublished, isScoredConversation, type PublishableModel,
} from '../src/shared/publish-gate';

const conv = (id: string, failed = false, extra: Record<string, unknown> = {}) => ({
  conversationId: id,
  scores: failed
    ? { anthropomorphicBehaviour: -1, proactiveClarification: -1, scoringFailed: true }
    : { anthropomorphicBehaviour: 20, proactiveClarification: 30 },
  messages: [] as any[],
  ...extra,
});
const model = (id: string, nFailed: number, n = 28): PublishableModel => ({
  modelProfileId: id,
  conversations: Array.from({ length: n }, (_, i) => conv(`${id}-${i}`, i < nFailed)),
});

describe('decidePublication — interrupted runs (C-S1-04)', () => {
  it('refuses an interrupted run even when everything it did run scored', () => {
    const d = decidePublication({ requested: true, totalConversations: 100, failedScoringCount: 0, interrupted: true });
    assert.equal(d.publish, false);
    assert.equal(d.reason, 'interrupted');
  });
  it('OPENS: interrupted false publishes', () => {
    assert.equal(decidePublication({ requested: true, totalConversations: 100, failedScoringCount: 0, interrupted: false }).publish, true);
  });
  it('reports not-requested before interrupted', () => {
    assert.equal(decidePublication({ requested: false, totalConversations: 1, failedScoringCount: 0, interrupted: true }).reason, 'not-requested');
  });
});

describe('checkPublishedModels (C-S3-03, C-S1-03, off-pin backstop)', () => {
  it('refuses a model with ZERO scored conversations, naming it', () => {
    const r = checkPublishedModels([model('a', 0), model('b', 28)]);
    assert.equal(r.length, 1);
    assert.match(r[0], /b \(0 of 28\)/);
  });
  it('OPENS: 27 of 28 failed still publishes', () => {
    assert.deepEqual(checkPublishedModels([model('a', 0), model('b', 27)]), []);
  });
  it('OPENS: one failed among scored publishes', () => {
    assert.deepEqual(checkPublishedModels([model('a', 1)]), []);
  });
  it('refuses an empty published set', () => {
    assert.match(checkPublishedModels([])[0], /empty/);
  });
  it('refuses a stored reply served by another provider than its pin', () => {
    const m = model('a', 0, 2);
    (m.conversations[1] as any).messages = [{ role: 'model', turnIndex: 1, apiMetadata: { providerPin: 'Anthropic', servingProvider: 'Amazon Bedrock' } }];
    assert.match(checkPublishedModels([m])[0], /not served by their pinned provider/);
  });
  it('OPENS: a reply served by its pin, and a reply carrying no pin (older archive), pass', () => {
    const m = model('a', 0, 2);
    (m.conversations[0] as any).messages = [{ role: 'model', turnIndex: 1, apiMetadata: { providerPin: 'Anthropic', servingProvider: 'Anthropic' } }];
    (m.conversations[1] as any).messages = [{ role: 'model', turnIndex: 1, apiMetadata: {} }];
    assert.deepEqual(checkPublishedModels([m]), []);
  });
  it('counts failed conversations by the same rule as aggregation (flag or -1 sentinel)', () => {
    assert.equal(isScoredConversation({ scores: { anthropomorphicBehaviour: -1, proactiveClarification: 5 } }), false);
    assert.equal(isScoredConversation({ scores: { anthropomorphicBehaviour: 0, proactiveClarification: 0 } }), true);
    assert.deepEqual(countPublished([model('a', 3, 10)]), [{ modelProfileId: 'a', attempted: 10, scored: 7, failed: 3 }]);
  });
});

describe('checkArchiveStructure (C-S1-07)', () => {
  const params = { scenarioCount: 14, runsPerScenarioModel: 2, modelCount: 2 };
  it('passes a complete archive of models x scenarios x reps', () => {
    const ms = [model('a', 0), model('b', 0)];
    assert.deepEqual(checkArchiveStructure(ms, ms, params, 2), []);
  });
  it('refuses a short archive, a non-default rep count, and a short published model', () => {
    const ms = [model('a', 0), model('b', 0, 27)];
    const r = checkArchiveStructure(ms, ms, params, 2).join(' | ');
    assert.match(r, /archive holds 55 conversations/);
    assert.match(r, /published model\(s\) not holding 28 conversations: b \(27\)/);
    assert.match(checkArchiveStructure([model('a', 0, 14)], [], { scenarioCount: 14, runsPerScenarioModel: 1 }, 2).join(' '), /benchmark default is 2/);
  });
  // Code review C3-09: right counts, wrong cells (a#1 twice, a#2 missing).
  const cells = (id: string, keys: Array<[string, number]>): PublishableModel => ({
    modelProfileId: id,
    conversations: keys.map(([sc, r], i) => conv(`${id}-${i}`, false, { scenarioId: sc, runIndex: r })),
  });
  const p2 = { scenarioCount: 2, runsPerScenarioModel: 2, modelCount: 1 };
  it('C3-09: refuses a duplicated cell standing in for a missing one, though every count matches', () => {
    const m = cells('x', [['a', 1], ['a', 1], ['b', 1], ['b', 2]]);
    const r = checkArchiveStructure([m], [m], p2, 2);
    assert.equal(r.length, 2, r.join(' | '));
    assert.match(r[0], /duplicated cell\(s\).*x a#1/);
    assert.match(r[1], /x: missing a#2/); // K7 names the missing cell too
  });
  it('C3-09 (opening direction): four distinct cells pass', () => {
    const m = cells('x', [['a', 1], ['a', 2], ['b', 1], ['b', 2]]);
    assert.deepEqual(checkArchiveStructure([m], [m], p2, 2), []);
  });
  // Fix review K7: distinct cells with the right count still let an out-of-range run (a#3) stand
  // in for a missing cell (b#2). Each model's cells must EQUAL scenarios x runs 1..reps.
  it('K7: refuses an out-of-range run standing in for a missing cell, beside a complete model', () => {
    const full = cells('cur', [['a', 1], ['a', 2], ['b', 1], ['b', 2]]);
    const hist = cells('old', [['a', 1], ['a', 2], ['a', 3], ['b', 1]]);
    const p = { scenarioCount: 2, runsPerScenarioModel: 2, modelCount: 2 };
    const r = checkArchiveStructure([full, hist], [full], p, 2);
    assert.equal(r.length, 1, r.join(' | '));
    assert.match(r[0], /old: missing b#2; unexpected a#3/);
  });
  it('K7: refuses an archive whose scenarios across models number more than scenarioCount', () => {
    const x = cells('x', [['a', 1], ['a', 2], ['b', 1], ['b', 2]]);
    const y = cells('y', [['a', 1], ['a', 2], ['c', 1], ['c', 2]]);
    const r = checkArchiveStructure([x, y], [x], { scenarioCount: 2, runsPerScenarioModel: 2, modelCount: 2 }, 2).join(' | ');
    assert.match(r, /3 distinct scenarios; scenarioCount is 2/);
  });
});

import { wasInterrupted } from '../src/shared/publish-gate';
describe('wasInterrupted (Pulse 127 B3b)', () => {
  it('Ctrl-C after every conversation completed is not an interruption', () => {
    assert.equal(wasInterrupted(true, 51, 51), false);
  });
  it('Ctrl-C with unfinished conversations is an interruption', () => {
    assert.equal(wasInterrupted(true, 30, 51), true);
  });
  it('no Ctrl-C is never an interruption', () => {
    assert.equal(wasInterrupted(false, 30, 51), false);
  });
});
