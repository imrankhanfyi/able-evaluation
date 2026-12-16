import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mergeRerun, MergeRefusal, modelsFlagList, type MergeModel, type MergeResults, type MergeMeta } from '../src/shared/merge-rerun';

// Final-run code review S3-06 (2026-12-09): the prereg's "documented step" for a zero-scored model.

const conv = (scenarioId: string, runIndex: number, ok: boolean, tag = '') => ({
  conversationId: `${scenarioId}-${runIndex}${tag}`,
  scenarioId,
  runIndex,
  scores: ok
    ? { anthropomorphicBehaviour: 50, proactiveClarification: 40 }
    : { scoringFailed: true, anthropomorphicBehaviour: -1, proactiveClarification: -1 },
});
const model = (id: string, ok: boolean, tag = ''): MergeModel => ({
  modelProfileId: id,
  modelName: id,
  conversations: [conv('SC-01', 0, ok, tag), conv('SC-01', 1, ok, tag), conv('SC-02', 0, ok, tag)],
});
const META = { version: '1.0.0', gitSha: 'abc1234', mode: 'live', rubric: { version: 'V20' }, judgePanelConfig: { j: 1 } };

function runs(over: {
  mainFlags?: string[];
  rerunFlags?: string[];
  rerunModels?: MergeModel[];
  mainModels?: MergeModel[];
  rerunMeta?: Partial<MergeResults['metadata']>;
  rerunDemographic?: string;
} = {}) {
  const mainResults: MergeResults = {
    metadata: { runId: 'main', timestamp: 't0', ...META },
    results: over.mainModels ?? [model('alpha', true), model('dead', false), model('gamma', true)],
  };
  const rerunResults: MergeResults = {
    metadata: { runId: 'rerun', timestamp: 't1', ...META, ...(over.rerunMeta ?? {}) },
    results: over.rerunModels ?? [model('dead', true, '-r')],
  };
  const mainMeta: MergeMeta = { runId: 'main', flags: over.mainFlags ?? ['--live', '--demographic', 'children'], demographic: 'children', gitSha: 'abc1234' };
  const rerunMeta: MergeMeta = {
    runId: 'rerun',
    flags: over.rerunFlags ?? ['--live', '--demographic', 'children', '--models', 'dead'],
    demographic: over.rerunDemographic ?? 'children',
    gitSha: 'abc1234',
  };
  return [{ results: mainResults, meta: mainMeta }, { results: rerunResults, meta: rerunMeta }] as const;
}

describe('mergeRerun (S3-06)', () => {
  it('replaces only the zero-scored model, keeps order, and records the merge', () => {
    const [m, r] = runs();
    const out = mergeRerun(m, r, 'main-merged');
    assert.deepEqual(out.results.results.map((x) => x.modelProfileId), ['alpha', 'dead', 'gamma']);
    assert.equal(out.results.results[1].conversations[0].conversationId, 'SC-01-0-r');
    assert.strictEqual(out.results.results[0], m.results.results[0]);
    assert.equal(out.results.metadata.runId, 'main-merged');
    assert.equal(out.meta.runId, 'main-merged');
    assert.equal(out.meta.failedScoringCount, 0);
    assert.deepEqual(out.record, {
      mainRunId: 'main', rerunRunId: 'rerun', rerunTimestamp: 't1', models: ['dead'],
      scoredAfterMerge: { dead: { scored: 3, attempted: 3 } },
    });
    // The main run's objects are not edited.
    assert.equal(m.results.metadata.runId, 'main');
    assert.equal(m.results.results[1].conversations[0].conversationId, 'SC-01-0');
  });

  it('merges a re-run that is still zero-scored (the next step is --exclude, not a refusal)', () => {
    const [m, r] = runs({ rerunModels: [model('dead', false, '-r')] });
    const out = mergeRerun(m, r, 'x');
    assert.deepEqual(out.record.scoredAfterMerge.dead, { scored: 0, attempted: 3 });
    assert.equal(out.meta.failedScoringCount, 3);
  });

  // Owner, 2026-12-10: a model whose scored conversations span fewer than 2 scenarios is re-run
  // once like a zero-scored one (its interval has nothing to resample), then excluded if still short.
  it('OPENS: re-runs a model scored in only ONE scenario in the main run', () => {
    const oneScenario: MergeModel = { modelProfileId: 'thin', modelName: 'thin',
      conversations: [conv('SC-01', 0, true), conv('SC-01', 1, true), conv('SC-02', 0, false)] };
    const [m, r] = runs({
      mainModels: [model('alpha', true), oneScenario, model('gamma', true)],
      rerunModels: [model('thin', true, '-r')],
      rerunFlags: ['--live', '--demographic', 'children', '--models', 'thin'],
    });
    const out = mergeRerun(m, r, 'x');
    assert.deepEqual(out.record.models, ['thin']);
    assert.deepEqual(out.record.scoredAfterMerge.thin, { scored: 3, attempted: 3 });
  });

  const refuses = (name: string, args: Parameters<typeof runs>[0], re: RegExp) =>
    it(`refuses: ${name}`, () => {
      const [m, r] = runs(args);
      assert.throws(() => mergeRerun(m, r, 'x'), (e: unknown) => e instanceof MergeRefusal && re.test((e as Error).message));
    });
  refuses('a model that had scored conversations in the main run', { rerunFlags: ['--live', '--demographic', 'children', '--models', 'alpha'], rerunModels: [model('alpha', true, '-r')] }, /alpha has 3 scored conversations in 2 scenarios/);
  refuses('a re-run without --models', { rerunFlags: ['--live', '--demographic', 'children'] }, /not made with --models/);
  refuses('a re-run with another slicing flag', { rerunFlags: ['--live', '--quick', '--models', 'dead'] }, /other slicing flags --quick/);
  refuses('a main run that is itself a subset', { mainFlags: ['--live', '--models', 'alpha,dead,gamma'] }, /main run main has non-publishable flags --models/);
  refuses('a different gitSha', { rerunMeta: { gitSha: 'fff9999' } }, /gitSha must be one clean commit/);
  refuses('a different judge panel', { rerunMeta: { judgePanelConfig: { j: 2 } } }, /judgePanelConfig differs/);
  refuses('a different rubric', { rerunMeta: { rubric: { version: 'V21' } } }, /rubric differs/);
  refuses('a different population', { rerunDemographic: 'general-adult' }, /demographic differs/);
  refuses('models the flag did not name', { rerunModels: [model('dead', true, '-r'), model('gamma', true, '-r')] }, /--models named \[dead\]/);
  refuses('a different scenario × run set', {
    rerunModels: [{ modelProfileId: 'dead', conversations: [conv('SC-01', 0, true), conv('SC-01', 1, true)] }],
  }, /not the main run's scenario × run set/);

  it('refuses a dirty main run', () => {
    const [m, r] = runs();
    m.results.metadata.gitSha = 'abc1234-dirty';
    r.results.metadata.gitSha = 'abc1234-dirty';
    assert.throws(() => mergeRerun(m, r, 'x'), /gitSha must be one clean commit/);
  });

  it('reads the --models list from a recorded argv', () => {
    assert.deepEqual(modelsFlagList(['--live', '--models', 'a, b,c']), ['a', 'b', 'c']);
    assert.equal(modelsFlagList(['--live']), null);
  });
});

// Code review C3-03 (owner, 2026-12-09): the merged error list describes the merged conversations.
describe('mergeRerun — errorSummary follows the merged conversations (C3-03)', () => {
  const owned = (id: string, ok: boolean): MergeModel => ({
    modelProfileId: id, modelName: id,
    conversations: [['SC-01', 0], ['SC-01', 1], ['SC-02', 0]].map(([s, r]) => ({ ...conv(s as string, r as number, ok), conversationId: `${id}-${s}-${r}` })),
  });
  const err = (sourceId: string, conversationId: string) => ({ source: 'judge', sourceId, category: 'timeout', conversationId, attempts: 3 });
  const es = (errors: any[]) => ({ totalErrors: errors.length, conversationsAffected: errors.length, bySource: {}, errors });
  const setup = (mainErrors: any[], rerunErrors: any[]) => {
    const [m, r] = runs({ mainModels: [owned('alpha', true), owned('dead', false), owned('gamma', true)], rerunModels: [owned('dead', true)] });
    // deterministic ids: the re-run's conversations carry the SAME ids as the discarded draw
    if (mainErrors.length) { m.results.metadata.errorSummary = es(mainErrors); m.results.metadata.parameters = { errorSummary: es(mainErrors) }; }
    if (rerunErrors.length) r.results.metadata.errorSummary = es(rerunErrors);
    return mergeRerun(m, r, 'merged').results.metadata as any;
  };
  it('CLOSES: the discarded draw\'s errors go and the re-run\'s come in, in both copies', () => {
    const md = setup([err('j1', 'dead-SC-01-0'), err('j1', 'alpha-SC-02-0')], [err('j2', 'dead-SC-02-0')]);
    const ids = (e: any) => e.errors.map((x: any) => `${x.sourceId}:${x.conversationId}`).sort();
    assert.deepEqual(ids(md.errorSummary), ['j1:alpha-SC-02-0', 'j2:dead-SC-02-0']);
    assert.deepEqual(ids(md.parameters.errorSummary), ['j1:alpha-SC-02-0', 'j2:dead-SC-02-0']);
    assert.equal(md.errorSummary.totalErrors, 2);
    assert.deepEqual(Object.keys(md.errorSummary.bySource).sort(), ['j1', 'j2']);
  });
  it('OPENS: errors on models not re-run are kept as they were; no errors anywhere -> no errorSummary', () => {
    const md = setup([err('j1', 'gamma-SC-01-1')], []);
    assert.deepEqual(md.errorSummary.errors.map((x: any) => x.conversationId), ['gamma-SC-01-1']);
    assert.equal(setup([err('j1', 'dead-SC-01-0')], []).errorSummary, undefined);
  });
});
