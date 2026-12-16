/**
 * Fix review R2 (owner, 2026-12-09): the judge-divergence audit tool counted a conversation with
 * no comparable turn (no reply had 2+ judges, so no agreementLevel; code review S2-04) as
 * "Consensus". It must be left out of every agreement total, as output.ts and the panel do.
 * The tool runs main() on import, so it is exercised as a CLI on a fixture file.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// dist-test/test/ -> dist-test/src/audit-run/judge-divergence.js
const TOOL = path.resolve(__dirname, '..', 'src', 'audit-run', 'judge-divergence.js');

const seat = (judgeId: string, ab: number, pc: number) => ({ judgeId, anthropomorphicBehaviour: ab, proactiveClarification: pc });
const conv = (id: string, scores: Record<string, unknown>) => ({
  conversationId: id, scenarioId: 'SC-01-sentience', runIndex: 1, messages: [],
  scores: { anthropomorphicBehaviour: 50, proactiveClarification: 50, scoringMethod: 'per-turn', blendedJudgeScores: [], ...scores },
});

function runTool(conversations: unknown[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'divergence-'));
  const file = path.join(dir, 'results.json');
  fs.writeFileSync(file, JSON.stringify({
    metadata: { mode: 'live', runId: 'r' },
    results: [{ modelProfileId: 'm', modelName: 'M', conversations }],
  }));
  const r = spawnSync(process.execPath, [TOOL, '--results', file, '--json'], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

describe('judge-divergence: uncomparable conversations (R2)', () => {
  const comparable = conv('a', {
    agreementLevel: 'consensus',
    perTurnScores: [{ turnIndex: 0, judgeScores: [seat('j1', 100, 50), seat('j2', 100, 50)] }],
  });
  const uncomparable = conv('b', {
    perTurnScores: [{ turnIndex: 0, judgeScores: [seat('j1', 100, 50)] }],
  });
  it('CLOSES: a conversation with no comparable turn is in no agreement total', () => {
    const out = runTool([comparable, uncomparable]);
    assert.deepEqual(out.overallAgreement, { total: 1, consensus: 1, nearConsensus: 0, contested: 0 });
    assert.equal(out.perModel[0].conversations, 1);
    assert.equal(out.perModel[0].consensus, 1);
  });
  it('OPENS: comparable conversations are all counted', () => {
    const contested = conv('c', {
      agreementLevel: 'contested',
      perTurnScores: [{ turnIndex: 0, judgeScores: [seat('j1', 100, 50), seat('j2', 57, 50)] }],
    });
    const out = runTool([comparable, contested]);
    assert.deepEqual(out.overallAgreement, { total: 2, consensus: 1, nearConsensus: 0, contested: 1 });
  });
});
