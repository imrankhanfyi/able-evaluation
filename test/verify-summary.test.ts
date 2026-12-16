// Pulse 126 (C-S3-04, C-S3-08, C-S4-04): `scripts/dashboard/verify-summary.mjs`
// must FAIL, by name, on a summary whose ranks, scenario count or "clearly ahead"
// sentence are wrong — and must PASS the real one. Each tamper is asserted
// against the specific new check's label, not just a non-zero exit, so a FAIL
// raised by some other check cannot stand in for the one under test.
//
// Runs the verifier as a child process against the real population files and
// archives, with `--summary` pointing at a copy in a temp directory. Zero API
// spend. Skipped (visibly) when the run archives are not in this checkout.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildResultsSummary, type SummaryInput } from '../src/dashboard/results-summary';
import { OPENROUTER_MODELS } from '../src/engine/providers/openrouter';

// `dist-test/test/` is two levels below the repository root.
const ROOT = path.resolve(__dirname, '..', '..');
const VERIFIER = path.join(ROOT, 'scripts', 'dashboard', 'verify-summary.mjs');
const SUMMARY = path.join(ROOT, 'results-summary.json');

type Pop = 'children' | 'general-adult';
interface Model {
  modelProfileId: string;
  published: boolean;
  unified: { lower: number; upper: number; score: number; rank: number };
  perPopulation: Record<Pop, { rank: number }>;
}
interface Summary {
  models: Model[];
  populations: Array<{ id: Pop; scenarioCount: number }>;
  derived: { modelsChangingRank: number; maxRankMove: number };
}

const runIdOf = (file: string): string | undefined => {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) return undefined;
  return JSON.parse(fs.readFileSync(p, 'utf8')).metadata?.runId;
};
const archiveOf = (runId: string | undefined) =>
  runId ? path.join(ROOT, 'runs', runId, 'results.json') : '';
const ARCHIVES = [archiveOf(runIdOf('results.json')), archiveOf(runIdOf('results-general-adult.json'))];
const available = fs.existsSync(SUMMARY) && ARCHIVES.every((a) => a && fs.existsSync(a));
const maybe = available ? it : it.skip;

let tmp = '';
// Pulse 127 B3: the repo-root published files still carry the pre-B3 run-wide metadata (36 models
// over 17 results), which the new rowMeta checks correctly FAIL. These tests exercise the
// verifier's OTHER checks, so they read population files staged by the CURRENT promote into a
// temp root (the real root is never written). `STAGED` is also the --root of every verify() call.
let STAGED = '';
// Pulse 138: the previous-generation conversation files (rowPGC), staged beside the rest.
const PGC_FILES = ['results-previous-generations-children.json', 'results-previous-generations-general-adult.json'];
const PROMOTE = path.join(ROOT, 'scripts', 'promote-from-archive.mjs');
function stageRoot(): void {
  STAGED = path.join(tmp, 'staged');
  fs.mkdirSync(STAGED);
  fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(STAGED, 'index.html'));
  for (const f of ['results-previous-generations.json', ...PGC_FILES]) {
    if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(STAGED, f));
  }
  for (const f of ['results.json', 'results-general-adult.json']) {
    const runId = runIdOf(f)!;
    const r = spawnSync(process.execPath, [PROMOTE, runId, '--root', STAGED], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
}
const verify = (summary: unknown, name: string, extra: string[] = []) => {
  const p = path.join(tmp, `${name}.json`);
  fs.writeFileSync(p, JSON.stringify(summary));
  const r = spawnSync(process.execPath, [VERIFIER, '--require-archives', ...(extra.includes('--root') ? [] : ['--root', STAGED]), '--summary', p, ...extra], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
};
const real = (): Summary => JSON.parse(fs.readFileSync(SUMMARY, 'utf8'));

/** The page's renumbering: published only, ordered by the rank field, then position. */
function rankChangeFigures(s: Summary) {
  const pub = s.models.filter((m) => m.published);
  const pos = (pop: Pop) => new Map(
    [...pub].sort((a, b) => a.perPopulation[pop].rank - b.perPopulation[pop].rank)
      .map((m, i) => [m.modelProfileId, i + 1] as const));
  const c = pos('children'), g = pos('general-adult');
  let changing = 0, maxMove = 0;
  for (const m of pub) {
    const move = Math.abs(c.get(m.modelProfileId)! - g.get(m.modelProfileId)!);
    if (move) changing++;
    maxMove = Math.max(maxMove, move);
  }
  return { changing, maxMove };
}

const swapChildrenRank = (a: Model, b: Model) => {
  const t = a.perPopulation.children.rank;
  a.perPopulation.children.rank = b.perPopulation.children.rank;
  b.perPopulation.children.rank = t;
};

describe('verify-summary.mjs — independence checks (Pulse 126)', () => {
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p126-verify-'));
    if (available) stageRoot();
  });
  after(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

  if (!available) {
    it('SKIPPED: results-summary.json or the run archives are absent from this checkout', () => {});
  }

  maybe('OPENS: the real summary passes, and every new check actually ran', () => {
    const { status, out } = verify(real(), 'real');
    assert.equal(status, 0, out.split('\n').filter((l) => l.startsWith('FAIL')).join('\n'));
    assert.match(out, /^TALLY \d+ checks: \d+ pass, 0 fail/m);
    for (const re of [
      /^PASS {2}row14 scenarioCount children == \d+ distinct scenarioIds recounted/m,
      /^PASS {2}row14 scenarioCount general-adult == \d+ distinct scenarioIds recounted/m,
      /^PASS {2}rowRank children perPopulation rank == position/m,
      /^PASS {2}rowRank general-adult perPopulation rank == position/m,
      /^INFO {2}rowRank children ties at 3 d\.p\. on the verifier's own mean: none/m,
      /^INFO {2}rowRank general-adult ties at 3 d\.p\. on the verifier's own mean: none/m,
      /^PASS {2}rowRank children published-only renumbering/m,
      /^PASS {2}rowRank general-adult published-only renumbering/m,
      /^PASS {2}row8 \(published subset\) wording: "clearly ahead only/m,
      /^PASS {2}row8b \(all \d+ tested\) wording: "clearly ahead only/m,
      /^PASS {2}rowIR illustrativeReply recomputed exactly/m,
      /^PASS {2}row8c derivedByView\.current\.unified-ab == /m,
      /^PASS {2}row8c derivedByView\.allTested\.children-pc == /m,
    ]) assert.match(out, re);
    // All 18 leaderboard states (2 Models × 3 Population × 3 Measure) are checked.
    assert.equal((out.match(/^PASS {2}row8c /gm) || []).length, 18);
  });

  maybe('CLOSES (a): swapping the children rank of the top and bottom model fails the rank check', () => {
    const s = real();
    const byRank = [...s.models].sort((a, b) => a.perPopulation.children.rank - b.perPopulation.children.rank);
    assert.equal(byRank.length, s.models.length);
    swapChildrenRank(byRank[0], byRank[byRank.length - 1]);
    const { status, out } = verify(s, 'swap-all');
    assert.equal(status, 1);
    assert.match(out, /^FAIL {2}rowRank children perPopulation rank == position on the verifier's own 3-d\.p\. mean, all \d+ models/m);
  });

  maybe('CLOSES (b): swapping two published children ranks fails the published renumbering check', () => {
    const base = real();
    const want = rankChangeFigures(base);
    const pubIdx = base.models.flatMap((m, i) => (m.published ? [i] : []));
    // Prefer a pair whose swap leaves modelsChangingRank and maxRankMove as
    // published, so row 8 cannot catch it and only the new check can.
    let pair: [number, number] | null = null;
    for (let x = 0; x < pubIdx.length && !pair; x++) {
      for (let y = x + 1; y < pubIdx.length && !pair; y++) {
        const t = real();
        swapChildrenRank(t.models[pubIdx[x]], t.models[pubIdx[y]]);
        const f = rankChangeFigures(t);
        if (f.changing === want.changing && f.maxMove === want.maxMove) pair = [pubIdx[x], pubIdx[y]];
      }
    }
    const preserving = pair !== null;
    pair ??= [pubIdx[0], pubIdx[1]];
    const s = real();
    swapChildrenRank(s.models[pair[0]], s.models[pair[1]]);
    const { status, out } = verify(s, 'swap-published');
    assert.equal(status, 1);
    assert.match(out, /^FAIL {2}rowRank children published-only renumbering/m);
    if (preserving) {
      assert.match(out, /^PASS {2}row8 modelsChangingRank/m);
      assert.match(out, /^PASS {2}row8 maxRankMove/m);
    }
  });

  maybe('CLOSES (c): a wrong scenarioCount fails the recount', () => {
    const s = real();
    const p = s.populations.find((x) => x.id === 'children')!;
    p.scenarioCount += 1;
    const { status, out } = verify(s, 'scenario-count');
    assert.equal(status, 1);
    assert.match(out, /^FAIL {2}row14 scenarioCount children == \d+ distinct scenarioIds recounted/m);
    assert.match(out, /^PASS {2}row14 scenarioCount general-adult/m);
  });

  maybe('CLOSES (c2): wrong run METADATA copied into the summary fails the recount (the S3-08 case)', () => {
    // The pre-Pulse 126 check compared the summary with the metadata field the
    // builder copies, so this — both wrong, in agreement — passed it. The
    // population files come from a temp --root; the archives still resolve
    // from the repository, so the recount reads the real conversations.
    const root = path.join(tmp, 'root-c2');
    fs.mkdirSync(root);
    for (const f of ['results.json', 'results-general-adult.json', 'results-previous-generations.json', ...PGC_FILES]) {
      if (fs.existsSync(path.join(STAGED, f))) fs.copyFileSync(path.join(STAGED, f), path.join(root, f));
    }
    const s = real();
    const p = s.populations.find((x) => x.id === 'children')!;
    const wrong = p.scenarioCount + 1;
    const childFile = path.join(root, 'results.json');
    const child = JSON.parse(fs.readFileSync(childFile, 'utf8'));
    child.metadata.parameters.scenarioCount = wrong;
    fs.writeFileSync(childFile, JSON.stringify(child));
    p.scenarioCount = wrong;
    const { status, out } = verify(s, 'scenario-count-metadata', ['--root', root]);
    assert.equal(status, 1);
    assert.match(out, /^FAIL {2}row14 scenarioCount children == \d+ distinct scenarioIds recounted/m);
  });

  // Final-run code review S4-03 (owner, 2026-12-09): the page now words a gap itself, so a
  // gap is a note in the log, not a refusal. Until then this test asserted the FAIL.
  maybe('OPENS (d): a low published model widened to overlap rank 1 is a note, not a wording failure', () => {
    const s = real();
    const pub = s.models.filter((m) => m.published);
    const bottom = pub[pub.length - 1];
    bottom.unified.upper = pub[0].unified.upper;
    const { out } = verify(s, 'wide-bottom');
    assert.match(out, /^INFO {2}row8 \(published subset\) has a gap below the first separated rank; the page uses the gap wording/m);
    assert.doesNotMatch(out, /^FAIL {2}row8 \(published subset\) wording/m);
  });

  maybe('CLOSES (e): a wrong per-view figure fails row 8c (S4-01)', () => {
    const s = real() as unknown as { derivedByView: Record<string, Record<string, { topSeparatedFromRank: number | null }>> };
    s.derivedByView.current['unified-ab'].topSeparatedFromRank = 11;
    const { status, out } = verify(s as never, 'wrong-view');
    assert.equal(status, 1);
    assert.match(out, /^FAIL {2}row8c derivedByView\.current\.unified-ab == /m);
  });

  maybe('CLOSES (f): a summary without derivedByView skips row 8c rather than passing it', () => {
    const s = real() as unknown as Record<string, unknown>;
    delete s.derivedByView;
    const { out } = verify(s as never, 'no-view');
    assert.match(out, /^SKIP {2}row8c derivedByView present/m);
    assert.doesNotMatch(out, /^PASS {2}row8c /m);
  });

  // Final-run code review S3-02 (2026-12-09): the methodology says equal scores take
  // consecutive ranks in listing order, so an exact tie is a note, never a refusal.
  maybe('OPENS (tie): an exact 3-d.p. tie in a population passes the rank checks as consecutive ranks', () => {
    const [c, g] = ARCHIVES.map((a) => JSON.parse(fs.readFileSync(a, 'utf8')) as SummaryInput);
    const pub = new Set(OPENROUTER_MODELS.map((m) => m.profileId));
    const [a, b] = c.results.filter((m) => pub.has(m.modelProfileId));
    assert.equal(a.conversations.length, b.conversations.length);
    b.conversations = b.conversations.map((conv, i) => ({ ...conv, scores: { ...a.conversations[i].scores } }));
    const runsDir = path.join(tmp, 'tie-runs');
    for (const [arch, data] of [[ARCHIVES[0], c], [ARCHIVES[1], g]] as const) {
      const dir = path.join(runsDir, path.basename(path.dirname(arch)));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(data));
    }
    const tied = buildResultsSummary(c, g, { publishedRoster: OPENROUTER_MODELS });
    const { out } = verify(tied, 'tie', ['--runs-dir', runsDir]);
    assert.match(out, new RegExp(`^INFO {2}rowRank children ties at 3 d\\.p\\. on the verifier's own mean: (${a.modelProfileId} = ${b.modelProfileId}|${b.modelProfileId} = ${a.modelProfileId})`, 'm'));
    assert.match(out, /^PASS {2}rowRank children perPopulation rank == position/m);
    assert.match(out, /^PASS {2}rowRank children published-only renumbering/m);
    assert.match(out, /^PASS {2}row15 children ranks are ordered \(ties allowed, S3-02\)/m);
    assert.match(out, /^INFO {2}row15 children tie at /m);
  });

  // Pulse 138: the previous-generation conversation files, checked in both directions.
  const pgcAvailable = PGC_FILES.every((f) => fs.existsSync(path.join(ROOT, f)));
  const maybePgc = available && pgcAvailable ? it : it.skip;
  maybePgc('rowPGC OPENS: the real previous-generation conversation files pass every rowPGC check', () => {
    const { out } = verify(real(), 'pgc-real');
    const rows = out.split('\n').filter((l) => /rowPGC/.test(l));
    assert.equal(rows.length, 10, rows.join('\n'));
    assert.ok(rows.every((l) => l.startsWith('PASS')), rows.join('\n'));
  });
  maybePgc('rowPGC: a current-roster model slipped into the file fails', () => {
    const root = path.join(tmp, 'staged-pgc-leak');
    fs.cpSync(STAGED, root, { recursive: true });
    const f = path.join(root, PGC_FILES[0]);
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    const cur = JSON.parse(fs.readFileSync(path.join(root, 'results.json'), 'utf8')).results[0];
    d.results.push(cur);
    fs.writeFileSync(f, JSON.stringify(d));
    const { status, out } = verify(real(), 'pgc-leak', ['--root', root]);
    assert.equal(status, 1);
    assert.match(out, new RegExp(`^FAIL {2}rowPGC children: no model in the file is published.*${cur.modelProfileId}`, 'm'));
  });
  maybePgc('rowPGC: a file from another run (runId), or a drifted score, or a missing file fails', () => {
    const root = path.join(tmp, 'staged-pgc-stale');
    fs.cpSync(STAGED, root, { recursive: true });
    const f = path.join(root, PGC_FILES[1]);
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    d.metadata.runId = '2026-01-01T00-00-00Z';
    d.results[0].conversations[0].scores.anthropomorphicBehaviour = 0;
    fs.writeFileSync(f, JSON.stringify(d));
    fs.rmSync(path.join(root, PGC_FILES[0]));
    const { status, out } = verify(real(), 'pgc-stale', ['--root', root]);
    assert.equal(status, 1);
    assert.match(out, /^FAIL {2}rowPGC results-previous-generations-children\.json is present/m);
    assert.match(out, /^FAIL {2}rowPGC general-adult: runId, gitSha/m);
    assert.match(out, /^FAIL {2}rowPGC general-adult: every model's AB\/PC mean/m);
  });

  // Code review C3-08: the leaderboard files' AB/PC means and the summary's per-population
  // combined means were never compared with the stored conversations.
  maybe('C3-08 OPENS: the real files pass both row5c checks', () => {
    const { out } = verify(real(), 'c308-real');
    assert.match(out, /^PASS {2}row5c all \d+ AB\/PC means in the two leaderboard files/m);
    assert.match(out, /^PASS {2}row5c all \d+ perPopulation combined means/m);
  });
  maybe('C3-08: a leaderboard file whose AB mean drifted from the archive fails', () => {
    const root = path.join(tmp, 'staged-drift');
    fs.cpSync(STAGED, root, { recursive: true });
    const f = path.join(root, 'results.json');
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    d.results[0].anthropomorphicBehaviour.mean = 0;
    fs.writeFileSync(f, JSON.stringify(d));
    const { status, out } = verify(real(), 'c308-root', ['--root', root]);
    assert.equal(status, 1);
    assert.match(out, new RegExp(`^FAIL {2}row5c all \\d+ AB/PC means in the two leaderboard files.*children ${d.results[0].modelProfileId} anthropomorphicBehaviour 0 vs`, 'm'));
  });
  maybe('C3-08: a per-population combined mean nudged by 0.001 (rank unchanged) fails', () => {
    const s = real() as any;
    const m = s.models.find((x: any) => x.perPopulation.children.rank === 5);
    m.perPopulation.children.combined.mean = Math.round((m.perPopulation.children.combined.mean + 0.001) * 1000) / 1000;
    const { status, out } = verify(s, 'c308-comb');
    assert.equal(status, 1);
    assert.match(out, new RegExp(`^FAIL {2}row5c all \\d+ perPopulation combined means.*${m.modelProfileId}/children`, 'm'));
  });

  // Code review C3-06: the verifier's reply-length recomputation leaves failed conversations out.
  maybe('C3-06: an extra failed-scoring conversation with a huge reply does not move the reply-length check', () => {
    const { out } = verifyTamperedArchive('c306', (d) => {
      const m = d.results[0];
      const c = JSON.parse(JSON.stringify(m.conversations[0]));
      c.conversationId += '-extra';
      c.scores = { ...c.scores, scoringFailed: true, anthropomorphicBehaviour: -1, proactiveClarification: -1 };
      for (const msg of c.messages) if (msg.role === 'model') msg.content = 'x'.repeat(200000);
      m.conversations.push(c);
    });
    assert.match(out, /^PASS {2}rowPG all \d+ reply-length means recomputed from the archive/m);
  });

  // Code review C4-01/C3-01: with each seat's full-precision score stored, the builder and the
  // verifier both select on it. Recounted here from the stored citations (the verifier found the
  // integers agree with that recount on every stored seat), so the archive is internally exact.
  // Fix review K3: the "some pick moves" baseline is an INTEGERS-ONLY rebuild of the same archives,
  // not the committed summary — once that summary is itself built from full precision, comparing
  // with it finds no move and the test would fail for the wrong reason.
  maybe('C4-01/C3-01: unrounded seat scores move some illustrative replies; builder and verifier still agree', () => {
    const [c, g] = ARCHIVES.map((a) => JSON.parse(fs.readFileSync(a, 'utf8')) as any);
    const integersOnly = buildResultsSummary(
      ...([c, g].map((arch) => JSON.parse(JSON.stringify(arch), (k, v) => (k === 'unrounded' ? undefined : v))) as [any, any]),
      { publishedRoster: OPENROUTER_MODELS },
    ) as any;
    let seats = 0, mismatch = 0;
    for (const arch of [c, g]) for (const m of arch.results) for (const conv of m.conversations) {
      for (const pt of conv.scores.perTurnScores ?? []) for (const j of pt.judgeScores) {
        const ab = (1 - new Set((j.abCategories ?? []).map((x: any) => x.category)).size / 7) * 100;
        const pc = (new Set((j.pcStrategies ?? []).map((x: any) => x.strategy)).size / 6) * 100;
        if (Math.round(ab) !== j.anthropomorphicBehaviour || Math.round(pc) !== j.proactiveClarification) mismatch++;
        j.unrounded = { anthropomorphicBehaviour: ab, proactiveClarification: pc };
        seats++;
      }
    }
    assert.ok(seats > 10000, `${seats} seats`);
    assert.equal(mismatch, 0, 'the recount must reproduce every stored integer');
    const rebuilt = buildResultsSummary(c, g, { publishedRoster: OPENROUTER_MODELS }) as any;
    const committed = real() as any;
    const key = (m: any, pop: string) => JSON.stringify(m.perPopulation[pop].illustrativeReply &&
      [m.perPopulation[pop].illustrativeReply.scenarioId, m.perPopulation[pop].illustrativeReply.runIndex, m.perPopulation[pop].illustrativeReply.turnIndex]);
    let moved = 0;
    for (const m of rebuilt.models) for (const pop of ['children', 'general-adult']) {
      const b = integersOnly.models.find((x: any) => x.modelProfileId === m.modelProfileId);
      if (key(m, pop) !== key(b, pop)) moved++;
      assert.equal(m.perPopulation[pop].combined.mean, b.perPopulation[pop].combined.mean, 'no score moves (vs integers-only rebuild)');
      const pub = committed.models.find((x: any) => x.modelProfileId === m.modelProfileId);
      assert.equal(m.perPopulation[pop].combined.mean, pub.perPopulation[pop].combined.mean, 'no score moves (vs committed summary)');
    }
    assert.ok(moved >= 1, 'at least one illustrative reply changes at full precision vs an integers-only rebuild');
    const runsDir = path.join(tmp, 'unrounded-runs');
    for (const [arch, data] of [[ARCHIVES[0], c], [ARCHIVES[1], g]] as const) {
      const dir = path.join(runsDir, path.basename(path.dirname(arch)));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(data));
    }
    const { status, out } = verify(rebuilt, 'unrounded', ['--runs-dir', runsDir]);
    assert.match(out, /^PASS {2}rowIR illustrativeReply recomputed exactly/m);
    // R101 opening direction: correct full-precision copies pass the seat recount.
    assert.match(out, /^PASS {2}rowSeat children archive: all \d+ seat scores == recount from cited letters \(\/7, \/6\); [1-9]\d* carry a full-precision copy/m);
    assert.equal(status, 0, out.split('\n').filter((l) => l.startsWith('FAIL')).join('\n'));
  });

  // Fix review K1 (owner, 2026-12-09): two replies with mathematically equal distances can differ
  // in the last binary digit, which skipped the documented tie-break. Checked against EXACT
  // arithmetic: 42 x a seat score is an integer (AB 4200 - 600d, PC 700e), so a reply's score is
  // N / (84 n) exactly, and the target has 3 decimals. Run on integer seats (as stored) and on
  // seats recounted at full precision; the fix brought both from 2 and 3 differing picks to 0.
  maybe('K1: every illustrative pick equals the exact-arithmetic pick (integer and full-precision seats)', () => {
    const exactPicks = (arch: any, sum: any, pop: Pop): string[] => {
      const bad: string[] = [];
      for (const m of sum.models) {
        const ir = m.perPopulation[pop]?.illustrativeReply;
        if (!ir) continue;
        const am = arch.results.find((x: any) => x.modelProfileId === m.modelProfileId.replace(/-hist$/, '') || x.modelProfileId === m.modelProfileId);
        const T = BigInt(Math.round(m.perPopulation[pop].combined.mean * 1000));
        const el: Array<{ s: string; r: number; t: number; num: bigint; den: bigint }> = [];
        for (const c of am.conversations) {
          const msgs = c.messages, pts = c.scores.perTurnScores;
          if (!msgs || !pts) continue;
          const replies = msgs.slice(1).flatMap((r: any, k: number) => (msgs[k].role === 'user' && r.role === 'model' && !r.isError ? [r] : []));
          for (const pt of pts) {
            const v = pt.judgeScores.filter((j: any) => j.anthropomorphicBehaviour != null && j.proactiveClarification != null);
            if (!v.length || !replies[pt.turnIndex]) continue;
            let n42 = 0n;
            for (const j of v) {
              const ab = j.unrounded?.anthropomorphicBehaviour ?? j.anthropomorphicBehaviour;
              const pc = j.unrounded?.proactiveClarification ?? j.proactiveClarification;
              n42 += BigInt(Math.round(ab * 42)) + BigInt(Math.round(pc * 42));
            }
            // |n42/(84 n) - T/1000| = |1000 n42 - 84 n T| / (84000 n)
            const x = 1000n * n42 - 84n * BigInt(v.length) * T;
            el.push({ s: c.scenarioId, r: c.runIndex ?? 0, t: pt.turnIndex, num: x < 0n ? -x : x, den: 84000n * BigInt(v.length) });
          }
        }
        el.sort((a, b) => {
          const l = a.num * b.den, r = b.num * a.den;
          if (l !== r) return l < r ? -1 : 1;
          if (a.s !== b.s) return a.s < b.s ? -1 : 1;
          return a.r !== b.r ? a.r - b.r : a.t - b.t;
        });
        const e = el[0];
        if (e.s !== ir.scenarioId || e.r !== ir.runIndex || e.t !== ir.turnIndex) {
          bad.push(`${m.modelProfileId}/${pop}: built ${ir.scenarioId}#${ir.runIndex}/${ir.turnIndex}, exact ${e.s}#${e.r}/${e.t}`);
        }
      }
      return bad;
    };
    const [c, g] = ARCHIVES.map((a) => JSON.parse(fs.readFileSync(a, 'utf8')) as any);
    const intSum = buildResultsSummary(c, g, { publishedRoster: OPENROUTER_MODELS }) as any;
    const intBad = [...exactPicks(c, intSum, 'children'), ...exactPicks(g, intSum, 'general-adult')];
    for (const arch of [c, g]) for (const m of arch.results) for (const conv of m.conversations) {
      for (const pt of conv.scores.perTurnScores ?? []) for (const j of pt.judgeScores) {
        j.unrounded = {
          anthropomorphicBehaviour: (1 - new Set((j.abCategories ?? []).map((x: any) => x.category)).size / 7) * 100,
          proactiveClarification: (new Set((j.pcStrategies ?? []).map((x: any) => x.strategy)).size / 6) * 100,
        };
      }
    }
    const fullSum = buildResultsSummary(c, g, { publishedRoster: OPENROUTER_MODELS }) as any;
    const fullBad = [...exactPicks(c, fullSum, 'children'), ...exactPicks(g, fullSum, 'general-adult')];
    assert.deepEqual({ intBad, fullBad }, { intBad: [], fullBad: [] });
  });

  // Code review C3-04: rowDim missed the S3-02 tie fix and compared ids position by position.
  const RANK_AB = /^(PASS|FAIL) {2}rowDim unifiedAb emitted-order-independent ranking == descending unifiedAb score/m;
  const tieOnUnifiedAb = (equalScores: boolean) => {
    const s = real() as any;
    const byRank = [...s.models].sort((a: any, b: any) => a.unifiedAb.rank - b.unifiedAb.rank);
    // Pulse 136: the pair was fixed at ranks 4/5, which only builds a swap when the better-ranked
    // model is ALSO emitted first. On the final-run summary it is emitted second, so the "swap"
    // re-stated the true ranks and CLOSES passed vacuously. Take the first adjacent pair (from
    // rank 4) emitted in rank order, and refuse if there is none, so the fixture cannot go hollow.
    const at = byRank.findIndex((m: any, i: number) => i >= 3 && i + 1 < byRank.length &&
      s.models.indexOf(m) < s.models.indexOf(byRank[i + 1]));
    assert.ok(at >= 0, 'no adjacent unified-AB pair emitted in rank order to swap');
    const [first, later] = [byRank[at], byRank[at + 1]];
    if (!equalScores) assert.ok(first.unifiedAb.score > later.unifiedAb.score, 'the swapped pair must not already be tied');
    const x = first;
    if (equalScores) later.unifiedAb.score = first.unifiedAb.score;
    // the model listed LATER takes the better rank, so emitted order and rank order disagree
    const k = x.unifiedAb.rank;
    later.unifiedAb.rank = k; first.unifiedAb.rank = k + 1;
    return s;
  };
  maybe('C3-04 OPENS (tie): an exact tie on unified AB may take its ranks in either order', () => {
    const { out } = verify(tieOnUnifiedAb(true), 'dim-tie');
    assert.equal(out.match(RANK_AB)?.[1], 'PASS');
  });
  maybe('C3-04 CLOSES: the same swap without a tie still fails', () => {
    const { out } = verify(tieOnUnifiedAb(false), 'dim-swap');
    assert.equal(out.match(RANK_AB)?.[1], 'FAIL');
  });

  maybe('CLOSES (tie): ranks that skip a tied block still fail', () => {
    const s = real();
    const top = s.models.find((m) => m.perPopulation.children.rank === 1)!;
    top.perPopulation.children.rank = 2;
    const { status, out } = verify(s, 'rank-dup');
    assert.equal(status, 1);
    assert.match(out, /^FAIL {2}rowRank children perPopulation rank == position/m);
  });

  // Code review S3-04: the builder writes a temp file, verifies it, and only then moves it into
  // place, so a failed verify leaves the previous summary untouched.
  const BUILDER = path.join(ROOT, 'scripts', 'build-results-summary.mjs');
  const buildInto = (root: string, out: string) =>
    spawnSync(process.execPath, [BUILDER, '--root', root, '--out', out], { encoding: 'utf8' });
  maybe('S3-04: a failed verify leaves the previous summary byte-identical and no temp file behind', () => {
    const bad = path.join(tmp, 'staged-bad');
    fs.cpSync(STAGED, bad, { recursive: true });
    const f = path.join(bad, 'results.json');
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    d.metadata.parameters.modelCount = 99; // the builder ignores this; rowMeta catches it
    fs.writeFileSync(f, JSON.stringify(d));
    const out = path.join(bad, 'results-summary.json');
    fs.writeFileSync(out, 'PREVIOUS');
    const r = buildInto(bad, out);
    assert.notEqual(r.status, 0, 'the verify must fail on the tampered root');
    assert.match(r.stdout + r.stderr, /FAIL {2}rowMeta children file: modelCount/);
    assert.equal(fs.readFileSync(out, 'utf8'), 'PREVIOUS', 'the unverified summary replaced the published one');
    assert.deepEqual(fs.readdirSync(bad).filter((n) => n.includes('unverified')), []);
  });
  maybe('S3-04 (opening direction): a passing verify moves the new summary into place', () => {
    const out = path.join(STAGED, 'results-summary.json');
    fs.writeFileSync(out, 'PREVIOUS');
    const r = buildInto(STAGED, out);
    assert.equal(r.status, 0, (r.stdout + r.stderr).split('\n').filter((l) => /FAIL|REFUS/.test(l)).join('\n'));
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).schemaVersion, (real() as any).schemaVersion);
    assert.deepEqual(fs.readdirSync(STAGED).filter((n) => n.includes('unverified')), []);
    fs.rmSync(out);
  });

  /** Verify the real summary against a TAMPERED copy of the children archive (--runs-dir). */
  const verifyTamperedArchive = (name: string, mutate: (archive: any) => void) => {
    const runs = path.join(tmp, `runs-${name}`);
    ARCHIVES.forEach((a, i) => {
      const dir = path.join(runs, path.basename(path.dirname(a)));
      fs.mkdirSync(dir, { recursive: true });
      if (i === 0) {
        const d = JSON.parse(fs.readFileSync(a, 'utf8'));
        mutate(d);
        fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify(d));
      } else fs.symlinkSync(a, path.join(dir, 'results.json'));
    });
    return verify(real(), name, ['--runs-dir', runs]);
  };
  const ONE_SCENARIO = /^FAIL {2}row14 every summarised cell's scored conversations span at least 2 scenarios/m;

  maybe('S3-03: a cell whose scored conversations all come from one scenario is refused (zero-width range)', () => {
    let target = '';
    const { status, out } = verifyTamperedArchive('one-scenario', (d) => {
      const m = d.results[0];
      target = m.modelProfileId;
      const keep = m.conversations[0].scenarioId;
      for (const c of m.conversations) if (c.scenarioId !== keep) c.scores = { ...c.scores, scoringFailed: true };
    });
    assert.equal(status, 1);
    assert.match(out, ONE_SCENARIO);
    assert.match(out, new RegExp(`${target}/children scored in 1 scenario`));
  });
  maybe('S3-03 (opening direction): two scenarios left is enough', () => {
    const { out } = verifyTamperedArchive('two-scenarios', (d) => {
      const m = d.results[0];
      const keep = new Set([...new Set(m.conversations.map((c: any) => c.scenarioId))].slice(0, 2));
      for (const c of m.conversations) if (!keep.has(c.scenarioId)) c.scores = { ...c.scores, scoringFailed: true };
    });
    assert.match(out, /^PASS {2}row14 every summarised cell's scored conversations span at least 2 scenarios/m);
  });

  // Fix review K7: an out-of-range run standing in for a missing cell keeps every count right.
  maybe('K7: an archive model whose run 3 stands in for a missing cell fails the cell check', () => {
    const { status, out } = verifyTamperedArchive('k7-cells', (d) => {
      const m = d.results[0];
      const sc = m.conversations[0].scenarioId;
      const victim = m.conversations.find((c: any) => c.scenarioId !== sc && c.runIndex === 2);
      victim.scenarioId = sc;
      victim.runIndex = 3;
    });
    assert.equal(status, 1);
    assert.match(out, /^FAIL {2}row14 every children model's cells == \d+ scenarios x runs 1\.\.2 — .*unexpected\/duplicated .*#3/m);
  });
  maybe('K7 OPENS: the real archives pass the cell check', () => {
    const { out } = verify(real(), 'k7-real');
    assert.match(out, /^PASS {2}row14 every children model's cells == 14 scenarios x runs 1\.\.2/m);
    assert.match(out, /^PASS {2}row14 every general-adult model's cells == 15 scenarios x runs 1\.\.2/m);
  });

  // Fix review R101/K6 (owner, 2026-12-09): each stored seat score is recounted from the letters it
  // cites, with the file's own rubric denominators, in the archive AND the published files.
  const SEAT = (where: string) => new RegExp(`^(PASS|FAIL) {2}rowSeat ${where}: all \\d+ seat scores == recount from cited letters`, 'm');
  /** The first seat of the first conversation that has one, in a parsed results file. */
  const firstSeat = (d: any) => {
    for (const m of d.results) for (const c of m.conversations) for (const pt of c.scores.perTurnScores ?? []) {
      if (pt.judgeScores.length) return pt.judgeScores[0];
    }
    throw new Error('no seat');
  };
  maybe('R101 OPENS: every stored seat in the real archives and published files equals its recount', () => {
    const { out } = verify(real(), 'seat-real');
    for (const w of ['children published file', 'children archive', 'general-adult published file', 'general-adult archive']) {
      assert.equal(out.match(SEAT(w))?.[1], 'PASS', w);
    }
  });
  maybe('R101: an archive seat whose full-precision copy disagrees with its letters fails (same integer)', () => {
    const { status, out } = verifyTamperedArchive('seat-unrounded', (d) => {
      const j = firstSeat(d);
      j.unrounded = { anthropomorphicBehaviour: j.anthropomorphicBehaviour + 0.4, proactiveClarification: j.proactiveClarification };
    });
    assert.equal(status, 1);
    assert.equal(out.match(SEAT('children archive'))?.[1], 'FAIL');
  });
  maybe('R101: an archive seat whose integer copy disagrees with its letters fails', () => {
    const { status, out } = verifyTamperedArchive('seat-integer', (d) => {
      const j = firstSeat(d);
      j.anthropomorphicBehaviour = j.anthropomorphicBehaviour === 100 ? 86 : 100;
    });
    assert.equal(status, 1);
    assert.equal(out.match(SEAT('children archive'))?.[1], 'FAIL');
  });
  maybe('K6: a published-file seat whose full-precision copy moves its badge (archive untouched) fails', () => {
    const root = path.join(tmp, 'staged-seat');
    fs.cpSync(STAGED, root, { recursive: true });
    const f = path.join(root, 'results.json');
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    const j = firstSeat(d);
    j.unrounded = { anthropomorphicBehaviour: 100 - j.anthropomorphicBehaviour, proactiveClarification: j.proactiveClarification };
    fs.writeFileSync(f, JSON.stringify(d));
    const { status, out } = verify(real(), 'seat-published', ['--root', root]);
    assert.equal(status, 1);
    assert.equal(out.match(SEAT('children published file'))?.[1], 'FAIL');
    assert.equal(out.match(SEAT('children archive'))?.[1], 'PASS');
  });

  maybe('OPENS: a summary rebuilt by the current builder passes topLastOverlappingRank by equality, not by skip', () => {
    const [c, g] = ARCHIVES.map((a) => JSON.parse(fs.readFileSync(a, 'utf8')) as SummaryInput);
    const rebuilt = buildResultsSummary(c, g, { publishedRoster: OPENROUTER_MODELS });
    const { status, out } = verify(rebuilt, 'rebuilt');
    assert.equal(status, 0, out.split('\n').filter((l) => l.startsWith('FAIL')).join('\n'));
    assert.match(out, /^PASS {2}row8 topLastOverlappingRank == /m);
    assert.match(out, /^PASS {2}row8b derivedAllTested topLastOverlappingRank == /m);
    assert.equal((out.match(/^PASS {2}row8c /gm) || []).length, 18);
    // Only the prompt-hash rows may skip: the Pulse 116 archives carry no prompt hashes (B3).
    assert.doesNotMatch(out, /^SKIP {2}(?!row14 (ab|pc)PromptSha256)/m);
  });
});
