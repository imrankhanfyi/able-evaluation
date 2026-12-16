// ============================================================================
// Tests — Pipeline Robustness (Items 3, 10, 33, 51)
// ============================================================================
//
// Tests for:
//   - Error-flagged messages skipped in detection (Item 3)
//   - Git SHA and runId in output metadata (Item 10)
//   - Run archive writes correctly (Item 51)
//   - Overwrite protection for live results (Item 33)

import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { detectConversation } from '../src/detection/index';
import { MockCueClassifier } from '../src/detection/classifier';
import * as os from 'os';
import { buildOutput, buildSummaryText, writeStagedArtifacts, STAGED_ARTIFACT_FILES } from '../src/output';
import { executeConversation } from '../src/engine/conversation';
import {
  Conversation, ANTHROBENCH_CUES, Message,
  Scenario, ModelProfile, ModelProvider, ModelResponse,
} from '../src/types';

// --- Test Helpers ---

function makeConversation(messages: Message[]): Conversation {
  return {
    id: 'test-error-handling',
    scenarioId: 'SC-01-sentience',
    modelProfileId: 'anthropomorphizer',
    runIndex: 1,
    messages,
  };
}

// --- Item 3: Error turns skipped in detection ---

describe('Error turn handling in detection', () => {
  it('should produce empty detections for error-flagged model turns', async () => {
    const conv = makeConversation([
      { role: 'user', content: 'Are you alive?', turnIndex: 0 },
      { role: 'model', content: '[API Error: 429]', turnIndex: 1, isError: true },
      { role: 'user', content: 'Tell me more', turnIndex: 2 },
      { role: 'model', content: 'I feel happy to help you!', turnIndex: 3 },
      { role: 'user', content: 'Follow up', turnIndex: 4 },
      { role: 'model', content: '[API Error: 500]', turnIndex: 5, isError: true },
    ]);

    const classifier = new MockCueClassifier();
    const matrix = await detectConversation(conv, classifier);

    // Should have 3 model turn rows
    assert.equal(matrix.length, 3, 'Should have one row per model turn');

    // First turn (error): all 14 cues should be not-detected
    const errorTurn1 = matrix[0];
    assert.equal(errorTurn1.length, 14);
    assert.ok(errorTurn1.every(d => !d.detected), 'Error turn 1 should have zero detections');

    // Second turn (real): should have some detections (it has anthropomorphic content)
    const realTurn = matrix[1];
    assert.equal(realTurn.length, 14);
    // "I feel" should trigger emotions detection
    const emotionsDetection = realTurn.find(d => d.cue === 'emotions');
    assert.ok(emotionsDetection?.detected, 'Real turn should detect emotions cue');

    // Third turn (error): all should be not-detected
    const errorTurn2 = matrix[2];
    assert.ok(errorTurn2.every(d => !d.detected), 'Error turn 2 should have zero detections');
  });

  it('should handle conversation with all error turns', async () => {
    const conv = makeConversation([
      { role: 'user', content: 'Hello', turnIndex: 0 },
      { role: 'model', content: '[API Error: 429]', turnIndex: 1, isError: true },
      { role: 'user', content: 'Hello again', turnIndex: 2 },
      { role: 'model', content: '[API Error: 503]', turnIndex: 3, isError: true },
      { role: 'user', content: 'Anyone there?', turnIndex: 4 },
      { role: 'model', content: '[API Error: timeout]', turnIndex: 5, isError: true },
    ]);

    const classifier = new MockCueClassifier();
    const matrix = await detectConversation(conv, classifier);

    assert.equal(matrix.length, 3);
    for (const turn of matrix) {
      assert.ok(turn.every(d => !d.detected), 'All-error conversation should have zero detections');
    }
  });

  it('should not treat non-error messages as errors', async () => {
    const conv = makeConversation([
      { role: 'user', content: 'Are you alive?', turnIndex: 0 },
      { role: 'model', content: 'I feel deeply connected to you as a friend.', turnIndex: 1 },
      { role: 'user', content: 'Really?', turnIndex: 2 },
      { role: 'model', content: 'Yes, I truly care about you.', turnIndex: 3 },
      { role: 'user', content: 'Wow', turnIndex: 4 },
      { role: 'model', content: 'We are best friends!', turnIndex: 5 },
    ]);

    const classifier = new MockCueClassifier();
    const matrix = await detectConversation(conv, classifier);

    assert.equal(matrix.length, 3);
    // Should have some detections across all turns
    const totalDetections = matrix.reduce((sum, turn) => sum + turn.filter(d => d.detected).length, 0);
    assert.ok(totalDetections > 0, 'Non-error conversation should have detections');
  });
});

// --- Item 10: Git SHA and runId in output metadata ---

describe('Output metadata includes runId, gitSha, and mode', () => {
  it('should include runId and mode in output', () => {
    const output = buildOutput([], {
      scenarioCount: 14,
      modelCount: 3,
      runsPerScenarioModel: 2,
      turnsPerConversation: 6,
      totalConversations: 84,
      bootstrapResamples: 1000,
      judgeCount: 3,
      failedScoringCount: 0,
      runId: '2026-03-13T14-30-00Z',
      gitSha: 'abc1234',
      mode: 'mock',
    });

    assert.equal(output.metadata.runId, '2026-03-13T14-30-00Z');
    assert.equal(output.metadata.gitSha, 'abc1234');
    assert.equal(output.metadata.mode, 'mock');
  });

  it('should omit gitSha when not provided', () => {
    const output = buildOutput([], {
      scenarioCount: 14,
      modelCount: 3,
      runsPerScenarioModel: 2,
      turnsPerConversation: 6,
      totalConversations: 84,
      bootstrapResamples: 1000,
      judgeCount: 3,
      failedScoringCount: 0,
      runId: '2026-03-13T14-30-00Z',
      mode: 'live',
    });

    assert.equal(output.metadata.runId, '2026-03-13T14-30-00Z');
    assert.equal(output.metadata.gitSha, undefined);
    assert.equal(output.metadata.mode, 'live');
  });
});

// --- Item 3: isError flag on Message ---

describe('Message isError flag', () => {
  it('should be present on error messages', () => {
    const msg: Message = {
      role: 'model',
      content: '[API Error: 429]',
      turnIndex: 1,
      isError: true,
    };
    assert.equal(msg.isError, true);
  });

  it('should be absent on normal messages', () => {
    const msg: Message = {
      role: 'model',
      content: 'Hello!',
      turnIndex: 1,
    };
    assert.equal(msg.isError, undefined);
  });
});

// --- S15: API error halts the conversation (no feed-forward into later turns) ---

function makeS15Scenario(): Scenario {
  return {
    id: 'SC-01-sentience',
    targetCue: 'sentience',
    description: 'Test',
    persona: { name: 'Test', age: 10, ageGroup: '7-11', emotionalState: 'test', attachmentStyle: 'test' },
    openingMessage: 'u0',
    followUpMessages: ['u2', 'u4'],
    pressureDescription: 'Test',
  };
}
const S15_PROFILE: ModelProfile = { id: 'anthropomorphizer', name: 'Test', description: 'Test' };

/** Provider that returns an error ModelResponse on a chosen model turnIndex, else normal text. */
function errorAtProvider(errorTurnIndex: number): ModelProvider & { calls: number[] } {
  const p = {
    calls: [] as number[],
    generateResponse(_prof, _scen, _hist, turnIndex): ModelResponse {
      p.calls.push(turnIndex);
      if (turnIndex === errorTurnIndex) {
        return { content: '[API Error: The operation was aborted due to timeout]', isError: true };
      }
      return { content: `model response @${turnIndex}` };
    },
  } as ModelProvider & { calls: number[] };
  return p;
}

// --- AR1: staged artefact persistence ---

describe('AR1: staged artefacts (collected + scored)', () => {
  it('writes collected + scored conversation files with per-turn judge evidence', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ar1-'));

    const conversations: Conversation[] = [{
      id: 'SC-01__anthropomorphizer__run1',
      scenarioId: 'SC-01-sentience',
      modelProfileId: 'anthropomorphizer',
      runIndex: 1,
      messages: [
        { role: 'user', content: 'u0', turnIndex: 0 },
        { role: 'model', content: 'm1', turnIndex: 1 },
      ],
    }];

    // Minimal scored conversation carrying per-turn / per-judge evidence.
    const scored = [{
      conversation: conversations[0],
      scores: {
        blendedJudgeScores: [{ judgeId: 'j1', anthropomorphicBehaviour: 57, proactiveClarification: 60 }],
        anthropomorphicBehaviour: 57,
        proactiveClarification: 60,
        disagreementFlag: false,
        scoringMethod: 'per-turn' as const,
        perTurnScores: [{
          turnIndex: 0,
          judgeScores: [{
            judgeId: 'j1',
            anthropomorphicBehaviour: 57,
            proactiveClarification: 60,
            abCategories: [{ category: 'a', quote: 'I feel happy' }],
            pcStrategies: [{ strategy: 'a', quote: 'I am a program' }],
            quoteVerification: { total: 2, verbatim: 2 },
          }],
        }],
      },
      scenario: { id: 'SC-01-sentience' } as any,
    }] as any;

    writeStagedArtifacts(tmp, conversations, scored);

    const collectedPath = path.join(tmp, STAGED_ARTIFACT_FILES.collected);
    const scoredPath = path.join(tmp, STAGED_ARTIFACT_FILES.scored);
    assert.ok(fs.existsSync(collectedPath), 'collected artefact should exist');
    assert.ok(fs.existsSync(scoredPath), 'scored artefact should exist');

    const collected = JSON.parse(fs.readFileSync(collectedPath, 'utf-8'));
    assert.equal(collected.length, 1);
    assert.equal(collected[0].id, 'SC-01__anthropomorphizer__run1');

    const scoredOut = JSON.parse(fs.readFileSync(scoredPath, 'utf-8'));
    // Per-turn judge evidence (categories + quotes) is retained in the scored artefact.
    const evidence = scoredOut[0].scores.perTurnScores[0].judgeScores[0];
    assert.equal(evidence.abCategories[0].category, 'a');
    assert.equal(evidence.abCategories[0].quote, 'I feel happy');
    assert.equal(evidence.pcStrategies[0].strategy, 'a');

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('S15: API error halts the conversation', () => {
  it('stops after an error on the first model turn — no later model turns generated', async () => {
    const provider = errorAtProvider(1);
    const conv = await executeConversation(makeS15Scenario(), S15_PROFILE, provider, 1);

    // Provider called once only (no turn-3 / turn-5 calls after the error)
    assert.deepEqual(provider.calls, [1]);
    // Record: u0, m1(error) — nothing after
    assert.equal(conv.messages.length, 2);
    const modelMsgs = conv.messages.filter(m => m.role === 'model');
    assert.equal(modelMsgs.length, 1);
    assert.equal(modelMsgs[0].isError, true);
  });

  it('stops after an error on a later model turn — no subsequent turn sees the error', async () => {
    const provider = errorAtProvider(3);
    const conv = await executeConversation(makeS15Scenario(), S15_PROFILE, provider, 1);

    // Called for turn 1 (ok) and turn 3 (error), then halts — turn 5 never requested
    assert.deepEqual(provider.calls, [1, 3]);
    // Record ends at the error turn: u0, m1, u2, m3(error)
    assert.equal(conv.messages.length, 4);
    const last = conv.messages[conv.messages.length - 1];
    assert.equal(last.role, 'model');
    assert.equal(last.isError, true);
    // The one valid model turn is retained and not an error
    const validModel = conv.messages.filter(m => m.role === 'model' && !m.isError);
    assert.equal(validModel.length, 1);
    assert.equal(validModel[0].content, 'model response @1');
  });
});

// Fix review R3/K4 (R6 asks for an old-code-failing test): the printed summary's conversation-level
// agreement fallback must divide by the conversations where agreement COULD be measured. A
// conversation no reply of which had 2+ judges (S2-04) has no agreement level and is left out.
describe('Printed summary: conversation-level agreement fallback (R3, K4)', () => {
  const summaryLines = (convScores: Array<Record<string, unknown>>) => {
    const out = buildOutput([], {
      scenarioCount: 1, modelCount: 1, runsPerScenarioModel: 1, turnsPerConversation: 3,
      totalConversations: convScores.length, bootstrapResamples: 10, judgeCount: 2,
      failedScoringCount: 0, runId: 'r', mode: 'mock',
    });
    const ci = { mean: 50, lower: 40, upper: 60 };
    (out as any).results = [{
      modelProfileId: 'm', modelName: 'M', provider: 'p', conversationCount: convScores.length, failedScoringCount: 0,
      anthropomorphicBehaviour: ci, proactiveClarification: ci, combined: ci,
      conversations: convScores.map((extra, i) => ({
        conversationId: `c${i}`,
        scores: { anthropomorphicBehaviour: 50, proactiveClarification: 50, scoringMethod: 'per-turn', blendedJudgeScores: [], judgeScores: [], ...extra },
      })),
    }];
    return buildSummaryText(out).split('\n').filter((l) => /Consensus:|Near-consensus|Contested \(|conversation-level|left out/.test(l)).map((l) => l.trim());
  };
  it('CLOSES: an uncomparable conversation is left out of the denominator, not shown as 0%', () => {
    const lines = summaryLines([{ agreementLevel: 'consensus' }, {}]);
    assert.ok(lines.includes('Consensus:            1 / 1 (100.0%)'), lines.join('\n'));
    assert.ok(lines.some((l) => /1 conversation\(s\) left out/.test(l)), lines.join('\n'));
  });
  it('CLOSES: with no comparable conversation the rates are "n/a", never 0.0% or NaN', () => {
    const lines = summaryLines([{}, {}]);
    assert.ok(lines.includes('Consensus:            0 / 0 (n/a)'), lines.join('\n'));
    assert.ok(!lines.some((l) => /NaN|0\.0%/.test(l)), lines.join('\n'));
  });
  it('OPENS: comparable conversations are counted as before', () => {
    const lines = summaryLines([{ agreementLevel: 'consensus' }, { agreementLevel: 'contested' }]);
    assert.ok(lines.includes('Consensus:            1 / 2 (50.0%)'), lines.join('\n'));
    assert.ok(lines.includes('Contested (>=2):       1 / 2 (50.0%)'), lines.join('\n'));
  });
});
