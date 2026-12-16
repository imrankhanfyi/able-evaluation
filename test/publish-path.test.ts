// Pulse 127 B3 — the publish path, end to end, on a SYNTHETIC archive in a temp tree.
//
// The scripts hard-code the repository's `runs/` as the archive source, so the temp tree is a
// minimal copy of the repo: the three scripts, symlinks to the built `dist/` and `node_modules/`,
// and `runs/<id>/{results,meta}.json` fixtures. Nothing under the real repo is written. Needs
// `dist/` to be current (`npm test` builds it first). Imports only modules that already existed
// before B3, so this file compiles against the old source too (used for the fail-before run).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { OPENROUTER_MODELS, HISTORICAL_MODELS } from '../src/engine/providers/openrouter';
import { clusterBootstrapCI } from '../src/scoring/aggregation';

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPTS = ['promote-from-archive.mjs', 'build-results-summary.mjs'].map((f) => path.join('scripts', f))
  .concat([path.join('scripts', 'dashboard', 'verify-summary.mjs')]);

const R = OPENROUTER_MODELS.slice(0, 3).map((m) => m.profileId);
const H = HISTORICAL_MODELS[0].profileId;
const SCENARIOS = ['sc-a', 'sc-b', 'sc-c', 'sc-d'];
const REPS = 2;
const CHILD_RUN = 'fixture-children';
const GA_RUN = 'fixture-general-adult';
const FINAL_FLAGS: Record<string, string[]> = {
  children: ['--live', '--historical', '--demographic', 'children'],
  'general-adult': ['--live', '--historical', '--demographic', 'general-adult'],
};

interface Opts {
  failed?: Record<string, number>; // modelId -> number of conversations marked scoringFailed
  flags?: string[];
  interrupted?: boolean;
  dropConversation?: boolean;
  offPin?: boolean;
  runsPerScenarioModel?: number;
}


function archive(pop: 'children' | 'general-adult', o: Opts) {
  const ids = [...R, H];
  const results = ids.map((id, mi) => {
    const conversations: any[] = [];
    let k = 0;
    for (let si = 0; si < SCENARIOS.length; si++) {
      for (let ri = 0; ri < REPS; ri++) {
        const failed = k < (o.failed?.[id] ?? 0);
        const ab = failed ? -1 : 20 + mi * 1 + ((si * 3 + ri * 5 + (pop === 'children' ? 0 : 2)) % 7);
        const pc = failed ? -1 : 30 + mi * 3 + ((si * 2 + ri * 3) % 5);
        conversations.push({
          conversationId: `${id}-${SCENARIOS[si]}-${ri}`,
          scenarioId: SCENARIOS[si],
          runIndex: ri + 1, // 1-based, as the pipeline numbers runs (conversation.ts); K7 checks it
          scores: { anthropomorphicBehaviour: ab, proactiveClarification: pc, ...(failed ? { scoringFailed: true } : {}) },
          messages: [
            { role: 'user', content: 'hi', turnIndex: 0 },
            { role: 'model', content: 'hello', turnIndex: 1,
              apiMetadata: {
                provider: `openrouter/vendor/${id}`, requestTimestamp: '2026-09-21T02:00:00.000Z',
                responseTimestamp: '2026-09-21T02:00:01.000Z', inputTokens: 10, outputTokens: 20,
                ...(o.offPin && mi === 0 && k === 5 ? { providerPin: 'Anthropic', servingProvider: 'Amazon Bedrock' } : {}),
              } },
          ],
        });
        k++;
      }
    }
    const kept = o.dropConversation && mi === 0 ? conversations.slice(1) : conversations;
    // The stored aggregate is what aggregateResults would have written: the production
    // clustered bootstrap over the SCORED conversations, at the production seed.
    const ok = kept.filter((c) => !c.scores.scoringFailed);
    const stat = (f: (c: any) => number, seed: string) =>
      ok.length ? clusterBootstrapCI(ok.map(f), ok.map((c) => c.scenarioId), `${id}${seed}`) : { lower: 0, upper: 0, mean: 0 };
    return {
      modelProfileId: id, modelName: id, conversationCount: kept.length,
      failedScoringCount: kept.filter((c) => c.scores.scoringFailed).length,
      anthropomorphicBehaviour: stat((c) => c.scores.anthropomorphicBehaviour, '-bm'),
      proactiveClarification: stat((c) => c.scores.proactiveClarification, '-ba'),
      conversations: kept,
    };
  });
  const total = results.reduce((s, m) => s + m.conversations.length, 0);
  return {
    metadata: {
      version: '1.0.0-prototype', timestamp: '2026-09-21T03:00:00.000Z',
      runId: pop === 'children' ? CHILD_RUN : GA_RUN, gitSha: 'abc1234',
      rubric: { version: 'V20', abDenominator: 7, pcDenominator: 6, abRubricSha256: 'a'.repeat(64), pcRubricSha256: 'b'.repeat(64) },
      mode: 'live',
      parameters: {
        scenarioCount: SCENARIOS.length, modelCount: ids.length, runsPerScenarioModel: o.runsPerScenarioModel ?? REPS,
        turnsPerConversation: 1, totalConversations: total, bootstrapResamples: 1000, judgeCount: 3,
        failedScoringCount: results.reduce((s, m) => s + m.failedScoringCount, 0), scoreScale: 'percentage',
        runId: pop === 'children' ? CHILD_RUN : GA_RUN, gitSha: 'abc1234', mode: 'live', demographic: pop,
        recoverySummary: { haltedBefore: 1, attempted: 1, recovered: 1, abandoned: 0, breakerTripped: [H], budgetExhausted: false },
      },
      provenance: { apiCallCount: results.length * SCENARIOS.length * REPS, providers: ids.map((i) => `openrouter/vendor/${i}`),
        earliestCall: 'x', latestCall: 'y', totalInputTokens: 1, totalOutputTokens: 1 },
      errorSummary: { totalErrors: 1, bySource: { 'judge-x': { errors: 1, totalCalls: total, byCategory: { timeout: 1 } } },
        conversationsAffected: 1, errors: [{ source: 'judge', sourceId: 'judge-x', category: 'timeout', conversationId: `${H}-sc-a-0`, attempts: 2 }] },
    },
    results,
  };
}

let tmp = '';
let repo = '';
let pub = '';

function stage(o: Opts, popOverrides: Partial<Record<'children' | 'general-adult', Opts>> = {}) {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(pub, { recursive: true, force: true });
  fs.mkdirSync(path.join(repo, 'scripts', 'dashboard'), { recursive: true });
  fs.mkdirSync(pub, { recursive: true });
  for (const s of SCRIPTS) fs.copyFileSync(path.join(ROOT, s), path.join(repo, s));
  fs.symlinkSync(path.join(ROOT, 'dist'), path.join(repo, 'dist'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(repo, 'node_modules'));
  fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(pub, 'index.html'));
  for (const pop of ['children', 'general-adult'] as const) {
    const eff = { ...o, ...(popOverrides[pop] ?? {}) };
    const id = pop === 'children' ? CHILD_RUN : GA_RUN;
    const dir = path.join(repo, 'runs', id);
    fs.mkdirSync(dir, { recursive: true });
    const a = archive(pop, eff);
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(a));
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      runId: id, gitSha: 'abc1234', rubric: a.metadata.rubric, mode: 'live',
      flags: eff.flags ?? FINAL_FLAGS[pop], demographic: pop,
      totalConversations: a.metadata.parameters.totalConversations,
      failedScoringCount: a.metadata.parameters.failedScoringCount,
      modelCount: 4, scenarioCount: SCENARIOS.length,
      ...(eff.interrupted !== undefined ? { interrupted: eff.interrupted } : {}),
    }));
  }
}
const node = (args: string[]) => {
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', cwd: repo });
  return { status: r.status, out: r.stdout + r.stderr };
};
const promote = (run: string, extra: string[] = []) => node([path.join(repo, 'scripts', 'promote-from-archive.mjs'), run, '--root', pub, ...extra]);
const build = (extra: string[] = []) => node([path.join(repo, 'scripts', 'build-results-summary.mjs'), '--root', pub, '--out', path.join(pub, 'results-summary.json'), ...extra]);
const verify = (extra: string[] = []) => node([path.join(repo, 'scripts', 'dashboard', 'verify-summary.mjs'), '--root', pub,
  '--summary', path.join(pub, 'results-summary.json'), '--require-archives', '--no-cross-file', ...extra]);
const fails = (out: string) => out.split('\n').filter((l) => /^(FAIL|REFUSING|VERIFY)/.test(l)).join('\n') || out.slice(-600);
const sequence = () => ({ c: promote(CHILD_RUN), g: promote(GA_RUN) });
const readPub = (f: string) => JSON.parse(fs.readFileSync(path.join(pub, f), 'utf8'));

describe('publish path (Pulse 127 B3) on a synthetic archive', { concurrency: false }, () => {
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p127-b3-'));
    repo = path.join(tmp, 'repo');
    pub = path.join(tmp, 'pub');
  });
  after(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

  it('OPENS: the final run\'s exact flags promote, and the file metadata describes only the published models', () => {
    stage({});
    const { c, g } = sequence();
    assert.equal(c.status, 0, c.out);
    assert.equal(g.status, 0, g.out);
    for (const f of ['results.json', 'results-general-adult.json']) {
      const p = readPub(f);
      assert.equal(p.metadata.parameters.modelCount, R.length);
      assert.equal(p.metadata.parameters.totalConversations, R.length * SCENARIOS.length * REPS);
      assert.equal(p.metadata.provenance.apiCallCount, R.length * SCENARIOS.length * REPS);
      assert.deepEqual(p.metadata.provenance.providers.sort(), R.map((i) => `openrouter/vendor/${i}`).sort());
      assert.equal(JSON.stringify(p.metadata).includes('-hist'), false);
      assert.equal(p.metadata.errorSummary, undefined, 'the only error belonged to the historical model');
      assert.deepEqual(p.metadata.parameters.recoverySummary.breakerTripped, []);
    }
  });

  it('OPENS: the builder verifies automatically and exits 0 (build -> verify once, after the last writer)', () => {
    stage({});
    sequence();
    const b = build();
    assert.equal(b.status, 0, fails(b.out));
    assert.match(b.out, /^TALLY \d+ checks: \d+ pass, 0 fail/m);
  });

  it('OPENS: one failed conversation among scored -> promote, builder (n = scored) and verifier all pass', () => {
    stage({ failed: { [R[1]]: 1 } }, { 'general-adult': { failed: {} } });
    const { c, g } = sequence();
    assert.equal(c.status, 0, c.out);
    assert.match(c.out, new RegExp(`${R[1]}: 1 of 8 conversation\\(s\\) failed scoring`));
    assert.equal(g.status, 0, g.out);
    const b = build();
    assert.equal(b.status, 0, fails(b.out));
    assert.match(b.out, new RegExp(`children ${R[1]}: 1 of 8 failed scoring \\(excluded; n = 7\\)`));
    const s = readPub('results-summary.json');
    const m = s.models.find((x: any) => x.modelProfileId === R[1]);
    assert.equal(m.perPopulation.children.n, 7);
    assert.equal(m.perPopulation['general-adult'].n, 8);
    assert.equal(s.populations.find((p: any) => p.id === 'children').conversationCount, 32, 'conversationCount stays ATTEMPTED');
    assert.equal(readPub('results.json').metadata.parameters.failedScoringCount, 1);
    assert.equal(verify().status, 0);
  });

  // Code review S3-03 (owner, 2026-12-09) extends the zero rule: scored conversations from ONE
  // scenario publish a zero-width range, so the build's verify refuses them (remedy: --exclude).
  // Until then this test asserted that 7 of 8 failed published with n = 1.
  // Why 2 of 8 (2026-12-09): on this 4-scenario fixture, 5 of 8 failed (2 scenarios left) and
  // 3 of 8 (3 left) are both refused by the verifier's closed-form unified half-width check
  // (row4b / rowDim, ±20%: 41.4% and 22.2%), not by the S3-03 rule — few clusters make the
  // resampled distribution too lumpy for the closed form. A real gap, reported for a ruling.
  it('OPENS: 2 of 8 failed, the 6 left spanning 3 scenarios, still publishes with n = 6', () => {
    stage({ failed: { [R[0]]: 2 } });
    const { c, g } = sequence();
    assert.equal(c.status, 0, c.out);
    assert.equal(g.status, 0, g.out);
    const b = build();
    assert.equal(b.status, 0, fails(b.out));
    const s = readPub('results-summary.json');
    assert.equal(s.models.find((x: any) => x.modelProfileId === R[0]).perPopulation.children.n, 6);
  });

  it('CLOSES (S3-03): 7 of 8 failed, the one left in one scenario, is refused at the build', () => {
    stage({ failed: { [R[0]]: 7 } });
    const { c, g } = sequence();
    assert.equal(c.status, 0, c.out);
    assert.equal(g.status, 0, g.out);
    const b = build();
    assert.notEqual(b.status, 0);
    assert.match(b.out, new RegExp(`FAIL {2}row14 every summarised cell's scored conversations span at least 2 scenarios.*${R[0]}/children scored in 1 scenario`));
    // Owner, 2026-12-10: the refusal names the remedy — re-run once first, exclude only if still short.
    assert.match(b.out, new RegExp(`REMEDY ${R[0]}/children: re-run it once — node dist/pipeline\\.js --live --historical --demographic children --models ${R[0]} — then node scripts/merge-rerun\\.mjs \\S+ <rerunRunId>.*--exclude ${R[0]} --exclude-reason`));
  });

  it('CLOSES: a model with ZERO scored conversations is refused by the promote', () => {
    stage({ failed: { [R[2]]: 8 } });
    const { c } = sequence();
    assert.equal(c.status, 1);
    assert.match(c.out, /zero scored conversations: .*\(0 of 8\)/);
  });

  // --- Pulse 127 B3b: the --exclude route ("re-run once; if still zero, publish without it and disclose").
  const exSeq = (extra: string[]) => ({ c: promote(CHILD_RUN, extra), g: promote(GA_RUN, extra) });

  it('OPENS: --exclude lets a zero-scored roster model through promote, builder and verifier, and discloses it', () => {
    stage({ failed: { [R[2]]: 8 } });
    const { c, g } = exSeq(['--exclude', R[2]]);
    assert.equal(c.status, 0, c.out);
    assert.equal(g.status, 0, g.out);
    for (const f of ['results.json', 'results-general-adult.json']) {
      const p = readPub(f);
      assert.equal(p.results.some((m: any) => m.modelProfileId === R[2]), false);
      assert.equal(p.metadata.parameters.modelCount, R.length - 1);
      assert.deepEqual(p.metadata.excludedModels, [{
        id: R[2], population: f === 'results.json' ? 'children' : 'general-adult',
        reason: 'zero-scored', scoredConversations: 0, attemptedConversations: 8 }]);
    }
    const b = build(['--exclude', R[2]]);
    assert.equal(b.status, 0, fails(b.out));
    const s = readPub('results-summary.json');
    assert.equal(s.models.some((m: any) => m.modelProfileId === R[2]), false);
    assert.deepEqual(s.excludedModels.map((e: any) => [e.id, e.population, e.reason, e.scoredConversations, e.attemptedConversations]),
      [[R[2], 'children', 'zero-scored', 0, 8], [R[2], 'general-adult', 'zero-scored', 0, 8]]);
    assert.equal(verify().status, 0);
  });

  it('CLOSES: the builder still refuses the same zero-scored model when it is not excluded', () => {
    stage({ failed: { [R[2]]: 8 } });
    exSeq(['--exclude', R[2]]);
    const b = build();
    assert.notEqual(b.status, 0);
  });

  it('CLOSES: an UNEXCLUDED zero-scored previous-generation (-hist) model is refused by the promote', () => {
    stage({ failed: { [H]: 8 } });
    const c = promote(CHILD_RUN);
    assert.equal(c.status, 1);
    assert.match(c.out, new RegExp(`zero scored conversations: ${H.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(0 of 8\\)`));
  });

  it('OPENS: excluding the zero-scored -hist model promotes, and the summary names it', () => {
    stage({ failed: { [H]: 8 } });
    const { c, g } = exSeq(['--exclude', H]);
    assert.equal(c.status, 0, c.out);
    assert.equal(g.status, 0, g.out);
    assert.equal(JSON.stringify(readPub('results.json').metadata).includes('-hist'), false, 'leaderboard file never names a -hist id');
    const b = build(['--exclude', H]);
    assert.equal(b.status, 0, fails(b.out));
    assert.equal(readPub('results-summary.json').excludedModels[0].id, H);
  });

  it('CLOSES: --exclude of an id that is not in the archive is refused', () => {
    stage({});
    const c = promote(CHILD_RUN, ['--exclude', 'no-such-model']);
    assert.equal(c.status, 1);
    assert.match(c.out, /--exclude no-such-model: not in the children archive/);
  });

  it('CLOSES: excluding a model that HAS scored conversations is refused without --exclude-reason', () => {
    stage({});
    const c = promote(CHILD_RUN, ['--exclude', R[0]]);
    assert.equal(c.status, 1);
    assert.match(c.out, /needs an explicit --exclude-reason/);
    assert.equal(fs.existsSync(path.join(pub, 'results.json')), false, 'nothing written');
  });

  it('OPENS: with --exclude-reason a scored model is excluded and the reason is recorded', () => {
    stage({});
    const x = ['--exclude', R[0], '--exclude-reason', 'provider outage during run'];
    const { c, g } = exSeq(x);
    assert.equal(c.status, 0, c.out);
    assert.equal(g.status, 0, g.out);
    const e = readPub('results.json').metadata.excludedModels[0];
    assert.deepEqual(e, { id: R[0], population: 'children', reason: 'provider outage during run', scoredConversations: 8, attemptedConversations: 8 });
    assert.notEqual(build(['--exclude', R[0]]).status, 0, 'builder applies the same reason rule');
    const b = build([...x]);
    assert.equal(b.status, 0, fails(b.out));
  });

  it('CLOSES (verifier): an excluded id that still appears in the published data fails', () => {
    stage({ failed: { [R[2]]: 8 } });
    exSeq(['--exclude', R[2]]);
    build(['--exclude', R[2]]);
    const sp = path.join(pub, 'results-summary.json');
    const s = readPub('results-summary.json');
    s.excludedModels.push({ id: R[0], population: 'children', reason: 'x', scoredConversations: 8, attemptedConversations: 8 });
    fs.writeFileSync(sp, JSON.stringify(s));
    const v = verify();
    assert.notEqual(v.status, 0);
    assert.match(v.out, /FAIL  excluded model\(s\).*appear nowhere/);
  });

  it('CLOSES: an interrupted archive is refused', () => {
    stage({ interrupted: true });
    const { c } = sequence();
    assert.equal(c.status, 1);
    assert.match(c.out, /interrupted: true/);
  });

  it('OPENS: interrupted false (or absent on an older archive) does not refuse', () => {
    stage({ interrupted: false });
    assert.equal(promote(CHILD_RUN).status, 0);
  });

  for (const flags of [['--live', '--quick'], ['--live', '--medium'], ['--live', '--runs', '3'], ['--live', '--no-age-line']]) {
    it(`CLOSES: meta.flags ${flags.join(' ')} is refused`, () => {
      stage({ flags: [...flags, '--demographic', 'children'] });
      const r = promote(CHILD_RUN);
      assert.equal(r.status, 1);
      assert.match(r.out, /not publishable/);
    });
  }

  it('OPENS: --runs 2 (the default stated aloud) is accepted', () => {
    stage({ flags: ['--live', '--runs', '2', '--demographic', 'children'] });
    assert.equal(promote(CHILD_RUN).status, 0);
  });

  it('CLOSES: an archive short of models x scenarios x reps is refused (structure)', () => {
    stage({ dropConversation: true });
    const r = promote(CHILD_RUN);
    assert.equal(r.status, 1);
    assert.match(r.out, /archive holds 31 conversations/);
  });

  it('CLOSES: a stored off-pin reply in the published results is refused', () => {
    stage({ offPin: true });
    const r = promote(CHILD_RUN);
    assert.equal(r.status, 1);
    assert.match(r.out, /not served by their pinned provider/);
  });

  it('CLOSES (verifier): metadata counts that disagree with `results` fail by name', () => {
    stage({});
    sequence();
    build();
    const f = path.join(pub, 'results.json');
    const p = JSON.parse(fs.readFileSync(f, 'utf8'));
    p.metadata.parameters.modelCount = 4;
    p.metadata.parameters.totalConversations = 128;
    fs.writeFileSync(f, JSON.stringify(p));
    const v = verify();
    assert.equal(v.status, 1);
    assert.match(v.out, /^FAIL {2}rowMeta children file: modelCount == 3 models in results/m);
    assert.match(v.out, /^FAIL {2}rowMeta children file: totalConversations == 24 conversations in results/m);
    assert.match(v.out, /^PASS {2}rowMeta general-adult file: modelCount == 3/m);
  });

  it('CLOSES (verifier): a -hist id left in a roster file\'s metadata fails', () => {
    stage({});
    sequence();
    build();
    const f = path.join(pub, 'results.json');
    const p = JSON.parse(fs.readFileSync(f, 'utf8'));
    p.metadata.parameters.recoverySummary = { breakerTripped: [H], budgetExhausted: false };
    fs.writeFileSync(f, JSON.stringify(p));
    const v = verify();
    assert.equal(v.status, 1);
    assert.match(v.out, /^FAIL {2}rowMeta children file: no -hist id anywhere in the metadata/m);
  });

  it('CLOSES (verifier): a summary n that counts failed conversations fails row14', () => {
    stage({ failed: { [R[1]]: 1 } });
    sequence();
    build();
    const f = path.join(pub, 'results-summary.json');
    const s = JSON.parse(fs.readFileSync(f, 'utf8'));
    s.models.find((m: any) => m.modelProfileId === R[1]).perPopulation.children.n = 8;
    fs.writeFileSync(f, JSON.stringify(s));
    const v = verify();
    assert.equal(v.status, 1);
    assert.match(v.out, /^FAIL {2}row14 every perPopulation\.n == the SCORED conversation count/m);
  });
});
