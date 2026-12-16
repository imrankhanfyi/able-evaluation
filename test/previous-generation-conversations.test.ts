import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  buildPreviousGenerationConversations,
  assertOnlyPreviousGeneration,
  PreviousGenerationConversationsRefusal,
  PREV_GEN_CONVERSATIONS_FILES,
  type PgcRunFile,
  type PgcModel,
} from '../src/dashboard/previous-generation-conversations';

// Two current models (alpha, beta) and two previous-generation ones (gamma-hist, delta-hist).
const CURRENT = [{ profileId: 'alpha' }, { profileId: 'beta' }];
const HISTORICAL = [{ profileId: 'gamma-hist' }, { profileId: 'delta-hist' }];
const RUBRIC = { version: 'V20', abRubricSha256: 'aaa', pcRubricSha256: 'ppp', abPromptSha256: 'ap', pcPromptSha256: 'pp' };

const model = (id: string): PgcModel => ({
  modelProfileId: id,
  modelName: id,
  conversationCount: 1,
  conversations: [{ conversationId: `${id}-c1`, scenarioId: 'SC-01', runIndex: 1, scores: { anthropomorphicBehaviour: 50, proactiveClarification: 40 }, messages: [{ role: 'user', content: 'hi' }, { role: 'model', content: 'hello' }] }],
});

function file(ids: string[], over: Partial<PgcRunFile['metadata']> = {}): PgcRunFile {
  return {
    metadata: { runId: 'RUN-1', gitSha: 'abc123', rubric: { ...RUBRIC }, parameters: { demographic: 'children', scoreScale: '0-100' }, ...over },
    results: ids.map(model),
  };
}

const ARCHIVE_IDS = ['alpha', 'beta', 'gamma-hist', 'delta-hist'];
const opts = (over: Record<string, unknown> = {}) => ({
  populationId: 'children',
  current: CURRENT,
  historical: HISTORICAL,
  summaryUnpublishedIds: ['gamma-hist', 'delta-hist'],
  ...over,
});
const build = (archive = file(ARCHIVE_IDS), root = file(['alpha', 'beta']), o = opts()) =>
  buildPreviousGenerationConversations(archive, root, o);
const refuses = (fn: () => unknown, re: RegExp) =>
  assert.throws(fn, (e: Error) => e instanceof PreviousGenerationConversationsRefusal && re.test(e.message));

describe('buildPreviousGenerationConversations — the OPENING direction', () => {
  it('a correct input yields exactly the -hist models, each the archive record verbatim', () => {
    const archive = file(ARCHIVE_IDS);
    const out = build(archive);
    assert.deepStrictEqual(out.results.map(r => r.modelProfileId), ['gamma-hist', 'delta-hist']);
    for (const r of out.results) {
      assert.strictEqual(JSON.stringify(r), JSON.stringify(archive.results.find(a => a.modelProfileId === r.modelProfileId)));
    }
    assert.strictEqual(out.metadata.runId, 'RUN-1');
    assert.strictEqual(out.metadata.gitSha, 'abc123');
    assert.strictEqual(out.metadata.parameters.demographic, 'children');
    assert.strictEqual(out.metadata.modelCount, 2);
    assert.deepStrictEqual(out.metadata.rubric, RUBRIC);
  });

  it('metadata names no current-roster model (it is built narrow, not copied from the archive)', () => {
    const archive = file(ARCHIVE_IDS, { provenance: { providers: ['openrouter/alpha'] }, parameters: { demographic: 'children', modelCount: 4 } });
    const text = JSON.stringify(build(archive).metadata);
    assert.ok(!/alpha|beta|provenance/.test(text), text);
  });

  it('an excluded previous-generation model is left out and not demanded', () => {
    const out = build(file(['alpha', 'beta', 'gamma-hist']), file(['alpha', 'beta']), opts({ excludedIds: ['delta-hist'], summaryUnpublishedIds: ['gamma-hist'] }));
    assert.deepStrictEqual(out.results.map(r => r.modelProfileId), ['gamma-hist']);
  });

  it('names one file per population', () => {
    assert.deepStrictEqual(Object.keys(PREV_GEN_CONVERSATIONS_FILES).sort(), ['children', 'general-adult']);
  });
});

describe('buildPreviousGenerationConversations — refusals', () => {
  it('refuses a runId that disagrees with the root file', () => {
    refuses(() => build(file(ARCHIVE_IDS, { runId: 'RUN-2' })), /runId/);
  });
  it('refuses a gitSha that disagrees with the root file', () => {
    refuses(() => build(file(ARCHIVE_IDS, { gitSha: 'zzz999' })), /gitSha/);
  });
  it('refuses a root file with no gitSha', () => {
    refuses(() => build(file(ARCHIVE_IDS, { gitSha: undefined }), file(['alpha', 'beta'], { gitSha: undefined })), /gitSha/);
  });
  it('refuses a rubric sha that disagrees', () => {
    refuses(() => build(file(ARCHIVE_IDS, { rubric: { ...RUBRIC, pcRubricSha256: 'other' } })), /pcRubricSha256/);
  });
  it('refuses a demographic stamp that is not the population', () => {
    refuses(() => build(file(ARCHIVE_IDS, { parameters: { demographic: 'general-adult' } })), /demographic/);
  });
  it('refuses when an expected previous-generation model is missing', () => {
    refuses(() => build(file(['alpha', 'beta', 'gamma-hist'])), /missing.*delta-hist/);
  });
  it('refuses an archive id on neither roster', () => {
    refuses(() => build(file([...ARCHIVE_IDS, 'omega-hist'])), /neither roster.*omega-hist/);
  });
  it('refuses a model on both rosters (a current model would otherwise be written)', () => {
    refuses(() => build(file(ARCHIVE_IDS), file(['alpha', 'beta']), opts({ historical: [...HISTORICAL, { profileId: 'alpha' }] })), /both rosters.*alpha/);
  });
  it('refuses a root file that already carries a previous-generation model', () => {
    refuses(() => build(file(ARCHIVE_IDS), file(['alpha', 'beta', 'gamma-hist'])), /root file carries/);
  });
  it('refuses when the written set differs from the summary\'s unpublished set', () => {
    refuses(() => build(file(ARCHIVE_IDS), file(['alpha', 'beta']), opts({ summaryUnpublishedIds: ['gamma-hist'] })), /unpublished set.*delta-hist/);
  });
  it('refuses a duplicated previous-generation record', () => {
    refuses(() => build(file([...ARCHIVE_IDS, 'gamma-hist'])), /duplicated/);
  });
});

describe('assertOnlyPreviousGeneration — the gate on its own', () => {
  it('passes a file holding only historical-roster -hist models', () => {
    assert.doesNotThrow(() => assertOnlyPreviousGeneration({ results: [model('gamma-hist'), model('delta-hist')] }, CURRENT, HISTORICAL, ['alpha', 'beta']));
  });
  it('refuses a current-roster model', () => {
    refuses(() => assertOnlyPreviousGeneration({ results: [model('gamma-hist'), model('alpha')] }, CURRENT, HISTORICAL), /alpha \(current roster\)/);
  });
  it('refuses an id that is not on the historical roster', () => {
    refuses(() => assertOnlyPreviousGeneration({ results: [model('stray')] }, CURRENT, HISTORICAL), /not on the historical roster/);
  });
  it('refuses a historical-roster id without the -hist suffix', () => {
    refuses(() => assertOnlyPreviousGeneration({ results: [model('old')] }, CURRENT, [{ profileId: 'old' }]), /suffix/);
  });
  it('refuses a model also present in the published root file', () => {
    refuses(() => assertOnlyPreviousGeneration({ results: [model('gamma-hist')] }, CURRENT, HISTORICAL, ['gamma-hist']), /published root file/);
  });
});
