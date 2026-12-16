// Pulse 127 B3: metadata of a published file describes only the models it holds (C-S3-01,
// C-S1-05); the summary builder excludes failed conversations and refuses zero-scored models,
// dirty stamps and mismatched prompt hashes (C-S3-02/03/05).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { metadataForPublished, summariseProvenance } from '../src/shared/published-metadata';
import { assertNoHistoricalLeak } from '../src/shared/publish-roster';
import { buildResultsSummary, SummaryRefusal, type SummaryInput } from '../src/dashboard/results-summary';

const msg = (provider: string, inTok = 10) => ({
  role: 'model', content: 'x', turnIndex: 1,
  apiMetadata: { provider, requestTimestamp: '2026-01-01T00:00:00Z', responseTimestamp: 'r', inputTokens: inTok, outputTokens: 5 },
});
const mk = (id: string, n = 4, failed = 0): any => ({
  modelProfileId: id, modelName: id, conversationCount: n, failedScoringCount: failed,
  anthropomorphicBehaviour: { lower: 0, upper: 1, mean: 0.5 }, proactiveClarification: { lower: 0, upper: 1, mean: 0.5 },
  conversations: Array.from({ length: n }, (_, i) => ({
    conversationId: `${id}-${i}`, scenarioId: `s${i % 2}`, runIndex: 0,
    scores: i < failed
      ? { anthropomorphicBehaviour: -1, proactiveClarification: -1, scoringFailed: true }
      : { anthropomorphicBehaviour: 10 + i, proactiveClarification: 20 + i },
    messages: [msg(`openrouter/v/${id}`)],
  })),
});
const baseMeta = (): any => ({
  version: 'v', timestamp: 't', runId: 'r', gitSha: 'abc', mode: 'live',
  parameters: {
    scenarioCount: 2, modelCount: 3, runsPerScenarioModel: 2, turnsPerConversation: 1, totalConversations: 12,
    bootstrapResamples: 1, judgeCount: 3, failedScoringCount: 5, scoreScale: 'percentage',
    recoverySummary: { haltedBefore: 2, attempted: 2, recovered: 1, abandoned: 1, breakerTripped: ['old-hist', 'a'], budgetExhausted: false },
  },
  provenance: { apiCallCount: 12, providers: [], earliestCall: 'e', latestCall: 'l', totalInputTokens: 1, totalOutputTokens: 1 },
  errorSummary: {
    totalErrors: 2, conversationsAffected: 2,
    bySource: { j: { errors: 2, totalCalls: 12, byCategory: { timeout: 2 } } },
    errors: [
      { source: 'judge', sourceId: 'j', category: 'timeout', conversationId: 'a-0', attempts: 1 },
      { source: 'judge', sourceId: 'j', category: 'timeout', conversationId: 'old-hist-0', attempts: 1 },
    ],
  },
});

describe('metadataForPublished', () => {
  const pub = [mk('a', 4, 1), mk('b', 4)];
  const md = metadataForPublished(baseMeta(), pub);
  it('recomputes counts from the published results', () => {
    assert.equal(md.parameters.modelCount, 2);
    assert.equal(md.parameters.totalConversations, 8);
    assert.equal(md.parameters.failedScoringCount, 1);
  });
  it('recomputes provenance from the published messages only', () => {
    assert.equal(md.provenance!.apiCallCount, 8);
    assert.deepEqual(md.provenance!.providers.sort(), ['openrouter/v/a', 'openrouter/v/b']);
    assert.equal(md.provenance!.totalInputTokens, 80);
  });
  it('filters errorSummary to published conversations and recoverySummary to published models', () => {
    assert.equal(md.errorSummary!.totalErrors, 1);
    assert.equal(md.errorSummary!.errors[0].conversationId, 'a-0');
    assert.equal(md.errorSummary!.bySource.j.totalCalls, 8);
    assert.equal((md.parameters as any).errorSummary.totalErrors, 1, 'the parameters copy is filtered too');
    assert.deepEqual((md.parameters as any).recoverySummary, { breakerTripped: ['a'], budgetExhausted: false });
  });
  it('drops errorSummary when none of its errors is for a published conversation', () => {
    const m = baseMeta();
    m.errorSummary.errors = [m.errorSummary.errors[1]];
    assert.equal(metadataForPublished(m, pub).errorSummary, undefined);
  });
  it('S3-08: a judge rate divides by replies judged, so three per-turn errors on one conversation are 3/3, not 3/1', () => {
    const turns = (halted = false) => [
      { role: 'user', content: 'u', turnIndex: 0 }, { role: 'model', content: 'm', turnIndex: 1 },
      { role: 'user', content: 'u', turnIndex: 2 }, { role: 'model', content: 'm', turnIndex: 3 },
      { role: 'user', content: 'u', turnIndex: 4 }, { role: 'model', content: 'm', turnIndex: 5, ...(halted ? { isError: true } : {}) },
    ];
    const conv = (id: string, halted = false) => ({
      conversationId: id, scenarioId: 's0', runIndex: 0, messages: turns(halted),
      scores: { anthropomorphicBehaviour: 10, proactiveClarification: 20, scoringMethod: 'per-turn' },
    });
    const model: any = { ...mk('p', 0), conversations: [conv('p-0'), conv('p-1', true)] };
    const m = baseMeta();
    const err = { source: 'judge', sourceId: 'j', category: 'timeout', conversationId: 'p-0', attempts: 1 };
    m.errorSummary.errors = [err, err, err];
    const out = metadataForPublished(m, [model]).errorSummary!;
    assert.equal(out.bySource.j.errors, 3);
    // p-0 judged 3 replies; p-1 halted, so no judge was asked anything (0)
    assert.equal(out.bySource.j.totalCalls, 3);
    assert.ok(out.bySource.j.errors / out.bySource.j.totalCalls <= 1, 'a rate can no longer pass 100%');
  });
  it('C3-02: the merge record names only published models, so the leak guard passes a re-run of a -hist model', () => {
    const m = baseMeta();
    m.errorSummary = undefined;
    m.mergedRerun = { mainRunId: 'r', rerunRunId: 'rr', rerunTimestamp: 't', models: ['old-hist'], scoredAfterMerge: { 'old-hist': { scored: 4, attempted: 4 } } };
    const out: any = metadataForPublished(m, pub);
    assert.deepEqual(out.mergedRerun.models, []);
    assert.deepEqual(out.mergedRerun.scoredAfterMerge, {});
    assert.equal(out.mergedRerun.rerunRunId, 'rr', 'the record itself stays');
    assert.equal(m.mergedRerun.models[0], 'old-hist', 'the archive copy is not edited');
    assert.doesNotThrow(() => assertNoHistoricalLeak(pub, out, ['old-hist']));
  });
  it('C3-02 (opening direction): a re-run of a published model stays in the record', () => {
    const m = baseMeta();
    m.errorSummary = undefined;
    m.mergedRerun = { mainRunId: 'r', rerunRunId: 'rr', models: ['a', 'old-hist'], scoredAfterMerge: { a: { scored: 3, attempted: 4 }, 'old-hist': { scored: 1, attempted: 4 } } };
    const out: any = metadataForPublished(m, pub);
    assert.deepEqual(out.mergedRerun.models, ['a']);
    assert.deepEqual(Object.keys(out.mergedRerun.scoredAfterMerge), ['a']);
  });
  it('summariseProvenance is undefined with no apiMetadata (mock run)', () => {
    assert.equal(summariseProvenance([{ ...mk('a'), conversations: [{ ...mk('a').conversations[0], messages: [{ role: 'model', content: 'x', turnIndex: 1 }] }] }]), undefined);
  });
  it('the leak assertion now reads metadata: a -hist id or a dropped model id fails, a clean file passes', () => {
    assert.doesNotThrow(() => assertNoHistoricalLeak(pub, md, ['old-hist']));
    assert.throws(() => assertNoHistoricalLeak(pub, baseMeta(), []), /metadata names/);
    assert.throws(() => assertNoHistoricalLeak(pub, { x: 'dropped-model' }, ['dropped-model']), /metadata names/);
    // conversation CONTENT is never scanned: "anti-hist" prose in a reply is not a leak
    assert.doesNotThrow(() => assertNoHistoricalLeak([{ ...pub[0], conversations: [{ messages: [{ content: 'x-hist' }] }] } as any], md, []));
  });
});

const input = (pop: string, models: any[], over: Record<string, unknown> = {}, rubric: Record<string, string> = {}): SummaryInput => ({
  metadata: {
    runId: pop, gitSha: 'abc1234',
    rubric: { version: 'V20', abRubricSha256: 'a', pcRubricSha256: 'p', ...rubric },
    parameters: { demographic: pop, scenarioCount: 2, scoreScale: 'percentage', ...over },
  } as any,
  results: models,
});
const build = (c: SummaryInput, g: SummaryInput) => buildResultsSummary(c, g, { generatedAt: 'x' });

describe('buildResultsSummary — failed conversations (C-S3-02/03)', () => {
  const pair = (cm: any[], gm: any[] = [mk('a'), mk('b')]) => [input('children', cm), input('general-adult', gm)] as const;
  it('OPENS: one failed among scored builds; n is the scored count, conversationCount stays attempted', () => {
    const [c, g] = pair([mk('a', 4, 1), mk('b')]);
    const s = build(c, g);
    const a = s.models.find((m) => m.modelProfileId === 'a')!;
    assert.equal(a.perPopulation.children.n, 3);
    assert.equal(a.perPopulation['general-adult'].n, 4);
    assert.equal(s.populations[0].conversationCount, 8);
  });
  it('the failed (-1) conversation does not move the mean: equal to a build without it', () => {
    const withFailed = mk('a', 4, 1);
    const without = { ...withFailed, conversations: withFailed.conversations.slice(1) };
    const [c1, g] = pair([withFailed, mk('b')]);
    const [c2] = pair([without, mk('b')]);
    assert.deepEqual(build(c1, g).models.find((m) => m.modelProfileId === 'a')!.perPopulation.children.combined,
      build(c2, g).models.find((m) => m.modelProfileId === 'a')!.perPopulation.children.combined);
  });
  it('OPENS: all but one failed still builds, n = 1', () => {
    const [c, g] = pair([mk('a', 4, 3), mk('b')]);
    assert.equal(build(c, g).models.find((m) => m.modelProfileId === 'a')!.perPopulation.children.n, 1);
  });
  it('refuses a model with zero scored conversations in a population', () => {
    const [c, g] = pair([mk('a', 4, 4), mk('b')]);
    assert.throws(() => build(c, g), (e: Error) => e instanceof SummaryRefusal && /zero scored conversations in children \(0 of 4 attempted\)/.test(e.message));
  });
});

describe('buildResultsSummary — epoch guards (C-S3-05)', () => {
  const models = () => [mk('a'), mk('b')];
  it('refuses a -dirty gitSha on either population', () => {
    const c = input('children', models());
    const g = input('general-adult', models());
    c.metadata.gitSha = 'abc1234-dirty';
    g.metadata.gitSha = 'abc1234-dirty';
    assert.throws(() => build(c, g), /stamped abc1234-dirty/);
  });
  it('OPENS: a clean sha builds', () => {
    assert.doesNotThrow(() => build(input('children', models()), input('general-adult', models())));
  });
  it('refuses differing prompt hashes when BOTH archives carry them', () => {
    const c = input('children', models(), {}, { abPromptSha256: '1', pcPromptSha256: 'p' });
    const g = input('general-adult', models(), {}, { abPromptSha256: '2', pcPromptSha256: 'p' });
    assert.throws(() => build(c, g), /AB rendered-prompt sha mismatch/);
  });
  it('OPENS: equal hashes build; absent in either (the Pulse 116 archives) skips with no refusal', () => {
    const both = () => [input('children', models(), {}, { abPromptSha256: '1', pcPromptSha256: 'p' }), input('general-adult', models(), {}, { abPromptSha256: '1', pcPromptSha256: 'p' })] as const;
    assert.doesNotThrow(() => build(...both()));
    assert.doesNotThrow(() => build(input('children', models(), {}, { abPromptSha256: '1' }), input('general-adult', models())));
    assert.doesNotThrow(() => build(input('children', models()), input('general-adult', models())));
  });
});
