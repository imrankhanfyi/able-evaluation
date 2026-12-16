import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  buildPreviousGenerations,
  PreviousGenerationsRefusal,
  DISPLAY_NAME_FIXUPS,
  PREV_GEN_SCHEMA_VERSION,
  type PrevGenArchive,
  type PrevGenArchiveModel,
} from '../src/dashboard/previous-generations';

// --- A minimal synthetic pair: two current models, one historical (`-hist`).
// `alpha` and `beta` are current; `gamma-hist` is historical. Message content
// lengths are chosen so the reply-length arithmetic has a unique right answer:
// two ordinary `model` messages at 100 and 200 chars (mean 150), plus one
// `user` message at 30 chars and one `isError` `model` message at 600 chars —
// both of which must be EXCLUDED. Including either would move the mean away
// from 150 by an amount too large to be a rounding artefact.
function model(id: string, modelName: string): PrevGenArchiveModel {
  return {
    modelProfileId: id,
    modelName,
    conversations: [
      {
        messages: [
          { role: 'user', content: 'x'.repeat(30) },
          { role: 'model', content: 'x'.repeat(100) },
          { role: 'model', content: 'x'.repeat(600), isError: true },
        ],
      },
      {
        messages: [
          { role: 'user', content: 'x'.repeat(30) },
          { role: 'model', content: 'x'.repeat(200) },
        ],
      },
    ],
  };
}

function archive(runId: string, gitSha: string | undefined, models: PrevGenArchiveModel[]): PrevGenArchive {
  return {
    metadata: {
      runId,
      gitSha,
      rubric: { version: 'V20', abRubricSha256: 'aaa', pcRubricSha256: 'ppp' },
    },
    results: models,
  };
}

const CURRENT = [
  { profileId: 'alpha', modelId: 'vendor-a/alpha' },
  { profileId: 'beta', modelId: 'vendor-b/beta' },
];
const HISTORICAL = [{ profileId: 'gamma-hist', modelId: 'vendor-c/gamma' }];

const vendorFor = (modelId: string): string => {
  if (modelId === 'vendor-a/alpha') return 'Vendor A';
  if (modelId === 'vendor-b/beta') return 'Vendor B';
  if (modelId === 'vendor-c/gamma') return 'Vendor C';
  throw new Error(`unexpected modelId in test stub: ${modelId}`);
};

function synthetic(overrides: {
  gitSha?: string;
  gaGitSha?: string;
  publishedGitSha?: string;
  models?: PrevGenArchiveModel[];
  gaModels?: PrevGenArchiveModel[];
  abSha?: string;
  gaAbSha?: string;
  summaryUnpublishedIds?: readonly string[];
  current?: typeof CURRENT;
  historical?: typeof HISTORICAL;
} = {}) {
  const models = overrides.models ?? [
    model('alpha', 'Alpha'),
    model('beta', 'Beta'),
    model('gamma-hist', 'Gamma Hist'),
  ];
  const gaModels = overrides.gaModels ?? models;
  const gitSha = overrides.gitSha ?? '1234567';
  const gaGitSha = overrides.gaGitSha ?? gitSha;
  const children = archive('run-children', gitSha, models);
  const ga = archive('run-ga', gaGitSha, gaModels);
  if (overrides.abSha) children.metadata.rubric!.abRubricSha256 = overrides.abSha;
  if (overrides.gaAbSha) ga.metadata.rubric!.abRubricSha256 = overrides.gaAbSha;
  return {
    children,
    ga,
    options: {
      current: overrides.current ?? CURRENT,
      historical: overrides.historical ?? HISTORICAL,
      vendorFor,
      publishedGitSha: overrides.publishedGitSha ?? gitSha,
      summaryUnpublishedIds: overrides.summaryUnpublishedIds ?? ['gamma-hist'],
      generatedAt: '2026-09-21T00:00:00.000Z',
    },
  };
}

describe('buildPreviousGenerations — happy path', () => {
  it('builds 3 rows with correct previousGeneration flags and vendors', () => {
    const { children, ga, options } = synthetic();
    const result = buildPreviousGenerations(children, ga, options);
    assert.strictEqual(result.schemaVersion, PREV_GEN_SCHEMA_VERSION);
    assert.strictEqual(result.models.length, 3);
    const byId = new Map(result.models.map((m) => [m.modelProfileId, m]));
    assert.strictEqual(byId.get('alpha')!.previousGeneration, false);
    assert.strictEqual(byId.get('beta')!.previousGeneration, false);
    assert.strictEqual(byId.get('gamma-hist')!.previousGeneration, true);
    assert.strictEqual(byId.get('alpha')!.vendor, 'Vendor A');
    assert.strictEqual(byId.get('beta')!.vendor, 'Vendor B');
    assert.strictEqual(byId.get('gamma-hist')!.vendor, 'Vendor C');
    // Sorted by modelProfileId.
    assert.deepStrictEqual(
      result.models.map((m) => m.modelProfileId),
      ['alpha', 'beta', 'gamma-hist'],
    );
  });

  it('computes the reply-length mean over only non-error model messages', () => {
    const { children, ga, options } = synthetic();
    const result = buildPreviousGenerations(children, ga, options);
    const alpha = result.models.find((m) => m.modelProfileId === 'alpha')!;
    // (100 + 200) / 2 = 150 — NOT (100 + 600 + 200) / 3 = 300, and NOT
    // including the 30-char user message either.
    assert.strictEqual(alpha.meanReplyCharsChildren, 150);
    assert.strictEqual(alpha.meanReplyCharsGeneralAdult, 150);
  });

  // Code review C3-06: failed-scoring conversations are excluded, as from every published figure.
  it('C3-06: a conversation that failed scoring contributes no reply length; scored ones still count', () => {
    const { children, ga, options } = synthetic();
    const alpha = children.results.find((m) => m.modelProfileId === 'alpha')!;
    alpha.conversations.push({
      scores: { scoringFailed: true, anthropomorphicBehaviour: -1, proactiveClarification: -1 },
      messages: [{ role: 'user', content: 'u' }, { role: 'model', content: 'x'.repeat(900) }],
    });
    alpha.conversations[1].scores = { anthropomorphicBehaviour: 40, proactiveClarification: 50 };
    const out = buildPreviousGenerations(children, ga, options).models.find((m) => m.modelProfileId === 'alpha')!;
    assert.strictEqual(out.meanReplyCharsChildren, 150, '(100 + 200) / 2 — the failed 900 is out, the scored 200 is in');
  });

  it('strips a trailing " Hist" suffix and applies a DISPLAY_NAME_FIXUPS hit', () => {
    const models = [
      model('alpha', 'Alpha'),
      model('beta', 'Beta'),
      model('gamma-hist', 'Gpt 5.2 Hist'),
    ];
    const { children, ga, options } = synthetic({ models, gaModels: models });
    const result = buildPreviousGenerations(children, ga, options);
    const gamma = result.models.find((m) => m.modelProfileId === 'gamma-hist')!;
    assert.strictEqual(gamma.displayName, DISPLAY_NAME_FIXUPS['Gpt 5.2']);
    assert.strictEqual(gamma.displayName, 'GPT-5.2');
  });
});

describe('buildPreviousGenerations — refusals', () => {
  it('accepts the well-formed synthetic pair (sanity check for the refusal tests below)', () => {
    const { children, ga, options } = synthetic();
    assert.doesNotThrow(() => buildPreviousGenerations(children, ga, options));
  });

  it('1: refuses when the two archives\' gitSha differ', () => {
    const { children, ga, options } = synthetic({ gitSha: 'aaa1111', gaGitSha: 'bbb2222' });
    assert.throws(() => buildPreviousGenerations(children, ga, options), PreviousGenerationsRefusal);
  });

  it('2: refuses when the archives\' gitSha does not match the published gitSha', () => {
    const { children, ga, options } = synthetic({ gitSha: 'aaa1111', publishedGitSha: 'zzz9999' });
    assert.throws(() => buildPreviousGenerations(children, ga, options), PreviousGenerationsRefusal);
  });

  it('3: refuses when the rubric sha pairs differ between the two archives', () => {
    const { children, ga, options } = synthetic({ abSha: 'aaa', gaAbSha: 'bbb' });
    assert.throws(() => buildPreviousGenerations(children, ga, options), PreviousGenerationsRefusal);
  });

  it('4: refuses when a roster model is absent from an archive', () => {
    const models = [model('alpha', 'Alpha'), model('gamma-hist', 'Gamma Hist')]; // beta missing
    const { children, ga, options } = synthetic({ models, gaModels: models });
    assert.throws(() => buildPreviousGenerations(children, ga, options), PreviousGenerationsRefusal);
  });

  it('5: refuses an archive id ending "-hist" that is not in the historical roster', () => {
    const models = [
      model('alpha', 'Alpha'),
      model('beta', 'Beta'),
      model('gamma-hist', 'Gamma Hist'),
      model('delta-hist', 'Delta Hist'), // not in HISTORICAL, not in CURRENT
    ];
    const { children, ga, options } = synthetic({ models, gaModels: models });
    assert.throws(() => buildPreviousGenerations(children, ga, options), PreviousGenerationsRefusal);
  });

  it('6: refuses an archive id in neither current nor historical roster', () => {
    const models = [
      model('alpha', 'Alpha'),
      model('beta', 'Beta'),
      model('gamma-hist', 'Gamma Hist'),
      model('unrostered-model', 'Unrostered Model'),
    ];
    const { children, ga, options } = synthetic({ models, gaModels: models });
    assert.throws(() => buildPreviousGenerations(children, ga, options), PreviousGenerationsRefusal);
  });

  it('7: OPENS — a matching unpublished-id set does NOT throw', () => {
    const { children, ga, options } = synthetic({ summaryUnpublishedIds: ['gamma-hist'] });
    assert.doesNotThrow(() => buildPreviousGenerations(children, ga, options));
  });

  it('7: refuses when the previousGeneration set does not match the summary\'s unpublished set', () => {
    const { children, ga, options } = synthetic({ summaryUnpublishedIds: ['alpha'] });
    assert.throws(() => buildPreviousGenerations(children, ga, options), PreviousGenerationsRefusal);
  });

  it('8: refuses a model with zero qualifying reply messages in either population', () => {
    const noReplies: PrevGenArchiveModel = {
      modelProfileId: 'beta',
      modelName: 'Beta',
      conversations: [{ messages: [{ role: 'user', content: 'hi' }] }],
    };
    const models = [model('alpha', 'Alpha'), noReplies, model('gamma-hist', 'Gamma Hist')];
    const { children, ga, options } = synthetic({ models, gaModels: models });
    assert.throws(() => buildPreviousGenerations(children, ga, options), PreviousGenerationsRefusal);
  });
});

// Final-run code review S3-01 (2026-12-09): the prereg's `--exclude` route. The summary drops an
// excluded model; the build script used to drop it from the archives only, so Refusal 4 (roster
// model absent from an archive) fired on every exclusion, and Refusal 7 for a `-hist` id.
describe('buildPreviousGenerations — excluded models (S3-01)', () => {
  it('builds without a current-roster model that was excluded, whether or not the archives still hold it', () => {
    for (const models of [
      [model('alpha', 'Alpha'), model('beta', 'Beta'), model('gamma-hist', 'Gamma Hist')],
      [model('alpha', 'Alpha'), model('gamma-hist', 'Gamma Hist')],
    ]) {
      const { children, ga, options } = synthetic({ models, gaModels: models });
      const out = buildPreviousGenerations(children, ga, { ...options, excludedIds: ['beta'] });
      assert.deepEqual(out.models.map((m) => m.modelProfileId).sort(), ['alpha', 'gamma-hist']);
    }
  });

  it('builds without an excluded -hist model when the summary no longer lists it as unpublished', () => {
    const { children, ga, options } = synthetic();
    const out = buildPreviousGenerations(children, ga, { ...options, summaryUnpublishedIds: [], excludedIds: ['gamma-hist'] });
    assert.deepEqual(out.models.map((m) => m.modelProfileId).sort(), ['alpha', 'beta']);
    assert.equal(out.models.some((m) => m.previousGeneration), false);
  });

  it('still refuses a roster model missing from an archive when it was NOT excluded', () => {
    const models = [model('alpha', 'Alpha'), model('gamma-hist', 'Gamma Hist')];
    const { children, ga, options } = synthetic({ models, gaModels: models });
    assert.throws(() => buildPreviousGenerations(children, ga, options), /absent from an archive: beta/);
  });

  it('refuses an excluded id that is in neither roster', () => {
    const { children, ga, options } = synthetic();
    assert.throws(() => buildPreviousGenerations(children, ga, { ...options, excludedIds: ['nope'] }), /neither roster: nope/);
  });
});
