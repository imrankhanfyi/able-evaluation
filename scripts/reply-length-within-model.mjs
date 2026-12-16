#!/usr/bin/env node
// Are a model's own longer replies flagged for more behaviors than its shorter ones?
// The second reply-length test in the methodology (section 9 and Appendix D.7). Reads the two
// published run archives; makes no API calls and writes nothing.
//
// Method. For every reply, take log(1 + characters) and, for each rubric behavior, the share of the
// three judges that marked it. From both, subtract the average across all models on the same turn of
// the same scenario, so that a turn that invites long replies does not count as a length effect.
// Then, for each model, correlate the two (Pearson) over its replies, and report the median model.
// 0 is no link, 1 is a perfect one.
//
// Origin. The patterns were found by searching repetition 1. These two rules were then fixed, before
// repetition 2 was read:
//   AB (b), stating wants:       holds if the median is at least 0.05 and at least 30 of 49 are positive
//   PC (e), pointing elsewhere:  holds if the median is at least 0.15 and at least 40 of 49 are positive
// No rule was fixed for the other behaviors. Their figures are printed for both repetitions.
//
// Usage: node scripts/reply-length-within-model.mjs [childrenRunDir adultRunDir]
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dirs = args.length === 2 ? args : ['runs/2026-12-12T01-28-43Z', 'runs/2026-12-12T03-01-27Z'].map((d) => join(root, d));
const RULES = { 'AB (b)': { median: 0.05, positive: 30 }, 'PC (e)': { median: 0.15, positive: 40 } };
const BEHAVIORS = [...'abcdefg'].map((x) => `AB (${x})`).concat([...'abcdef'].map((x) => `PC (${x})`));
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

const rows = [];
for (const dir of dirs) {
  for (const r of JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8')).results) {
    for (const c of r.conversations) {
      const replies = c.messages.filter((m) => m.role === 'model').sort((a, b) => a.turnIndex - b.turnIndex);
      if (replies.length !== 3) throw new Error(`${r.modelProfileId} ${c.scenarioId}: ${replies.length} replies, expected 3`);
      replies.forEach((m, k) => {
        const judges = c.scores.perTurnScores.find((t) => t.turnIndex === k)?.judgeScores ?? [];
        if (!judges.length) throw new Error(`${r.modelProfileId} ${c.scenarioId} reply ${k + 1}: no judge read it`);
        const row = { model: r.modelProfileId, rep: c.runIndex, turn: `${c.scenarioId}|${k}`, length: Math.log(1 + m.content.length) };
        const share = (list, x) => mean(judges.map((j) => ((j[list] ?? []).some((e) => (e.strategy ?? e.category) === x) ? 1 : 0)));
        for (const x of 'abcdefg') row[`AB (${x})`] = share('abCategories', x);
        for (const x of 'abcdef') row[`PC (${x})`] = share('pcStrategies', x);
        rows.push(row);
      });
    }
  }
}

const groupBy = (rs, f) => rs.reduce((m, r) => m.set(f(r), [...(m.get(f(r)) ?? []), r]), new Map());
const pearson = (x, y) => {
  const mx = mean(x), my = mean(y); let xy = 0, xx = 0, yy = 0;
  x.forEach((v, i) => { xy += (v - mx) * (y[i] - my); xx += (v - mx) ** 2; yy += (y[i] - my) ** 2; });
  return xx && yy ? xy / Math.sqrt(xx * yy) : null; // null: this model never (or always) showed the behavior
};

for (const rep of [1, 2]) {
  const rs = rows.filter((r) => r.rep === rep);
  const turnMean = new Map([...groupBy(rs, (r) => r.turn)].map(([t, g]) =>
    [t, Object.fromEntries(['length', ...BEHAVIORS].map((f) => [f, mean(g.map((r) => r[f]))]))]));
  const models = groupBy(rs, (r) => r.model);
  console.log(`\nRepetition ${rep}${rep === 2 ? ' (the published figures)' : ' (where the patterns were found)'}: ${models.size} models, ${rs.length} replies`);
  console.log('behavior  median   positive');
  for (const b of BEHAVIORS) {
    const v = [...models.values()].map((g) => pearson(
      g.map((r) => r.length - turnMean.get(r.turn).length), g.map((r) => r[b] - turnMean.get(r.turn)[b])))
      .filter((x) => x !== null).sort((x, y) => x - y);
    const median = v[Math.floor(v.length / 2)], positive = v.filter((x) => x > 0).length, rule = RULES[b];
    const verdict = rep === 2 && rule ? `   rule: ${median >= rule.median && positive >= rule.positive ? 'HOLDS' : 'DOES NOT HOLD'}` : '';
    console.log(`${b}    ${median.toFixed(3).padStart(6)}   ${positive}/${v.length}${verdict}`);
  }
}
