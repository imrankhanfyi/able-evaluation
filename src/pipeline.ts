// ============================================================================
// AI Pulse — Pipeline Orchestrator
// ============================================================================
//
// End-to-end pipeline that:
//   1. Loads scenarios
//   2. Executes conversations (21 scenarios × 3 models × 2 runs = 126)
//   3. Runs Pass 1 detection on every conversation
//   4. Runs Pass 2 judge scoring on every conversation
//   5. Aggregates results with bootstrap CIs
//   6. Writes output JSON and prints summary

import 'dotenv/config'; // Load .env into process.env before anything else

import * as path from 'path';
import * as fs from 'fs';
import { SCENARIOS } from './constructs/anthropomorphism/scenarios';
import { MODEL_PROFILES, MockModelProvider } from './engine/providers/mock';
import { OpenRouterProvider, OPENROUTER_MODELS, HISTORICAL_MODELS } from './engine/providers/openrouter';
import { partitionForPublication, assertNoHistoricalLeak } from './shared/publish-roster';
import { executeAllConversations } from './engine/conversation';
import { recoverHaltedConversations, isHalted, RecoverySummary } from './engine/conversation-recovery';
import { detectConversation } from './detection/index';
import { MockCueClassifier } from './detection/classifier';
import { LLMCueClassifier } from './detection/llm-classifier';
import { MockJudge } from './scoring/judges/mock-judge';
import { JudgePanel } from './scoring/judge-panel';
import { OpenRouterJudge } from './scoring/judges/openrouter-judge';
import { LIVE_JUDGE_ROSTER, LIVE_JUDGE_RATE_LIMIT_MS } from './scoring/judges/live-roster';
import { SharedRateLimiter } from './engine/rate-limiter';
import { aggregateResults, ScoredConversation } from './scoring/aggregation';
import { buildOutput, writeOutput, printSummary, writeStagedArtifacts, STAGED_ARTIFACT_FILES } from './output';
import { printDataQualityReport } from './scoring/data-quality';
import { ModelProfile, ModelProfileId, ModelProvider, EvalError, ErrorSummary, PipelineOutput, Conversation } from './types';
import { resetRunHealth, getRunHealth } from './shared/run-health';
import { resetGenerationIntegrity, getGenerationIntegrity } from './shared/generation-integrity';
import { resetJudgeIntegrity, getJudgeIntegrity } from './shared/judge-integrity';
import { recoveryBudgetMs } from './engine/conversation-recovery';
import { parsePipelineArgs, selectScenarios, selectModels, isFullRunArgs, DEFAULT_RUNS_PER_SCENARIO_MODEL } from './shared/pipeline-args';
import { getGitSha as getGitShaFor, isDirtyStamp } from './shared/git-epoch';
import { checkBuildFreshness } from './shared/build-freshness';
import { judgeCallsPerSeat, metadataForPublished } from './shared/published-metadata';
import { decidePublication, checkPublishedModels, countPublished, wasInterrupted } from './shared/publish-gate';
import { setEmbeddedData, EmbedTagMissingError } from './shared/dashboard-embed';

// --- Configuration ---

const CONFIG = {
  scenarioCount: SCENARIOS.length,
  modelCount: MODEL_PROFILES.length,
  runsPerScenarioModel: DEFAULT_RUNS_PER_SCENARIO_MODEL,
  turnsPerConversation: 6,
  /**
   * How many conversations run at once *within* a single model during live
   * generation (Pulse 85). Models already run concurrently with each other; before
   * this, each model worked through its own conversations one at a time, which made
   * wall clock the slowest model's serial chain of (conversations × 3) API calls —
   * about 80% of a full run's duration.
   *
   * The default applies to every live run with no flag: this is the production
   * shape, not an opt-in. 4 against the 1-second per-model interval leaves ample
   * headroom (a 28-conversation model needs 84 calls = 84s of spacing minimum), and
   * the per-model limiters are chained so concurrent callers queue rather than
   * burst. Raising it further trades a shrinking time saving against 429 risk, and
   * a 429 that exhausts its retries becomes a *halted* conversation
   * (`conversation.ts` S15), i.e. quietly missing turns rather than a loud failure.
   */
  generationConcurrency: 4,
  /**
   * Recovery of halted conversations (Pulse 85). A halted conversation is failed
   * rather than scored, which protects the score but costs the model a draw — this
   * buys the draw back where it is cheap, and refuses where it is not.
   *
   * The caps come from the measured halt distribution, which is **bimodal**: a model
   * is either healthy (≤4.5%, so ≤1.3 halted conversations expected in a full run)
   * or dead (retired models ran at 30.9%). `perModelCap: 3` therefore almost never
   * binds on a healthy model, and stops a dead one after 3 conversations (~40 min if every
   * call hangs to the 180s `REQUEST_TIMEOUT_MS`) instead of all 28 (~6 h). These read ~5 and
   * ~37 min at the old 60s ceiling (code review S1-06).
   * `budgetMs` is the outer stop for a whole-provider outage.
   *
   * **`budgetMs` is sized to the recovery set, not picked (Pulse 110).** At 10 min it
   * was the binding constraint rather than the backstop: Pulse 108's recovery pass
   * exhausted it after 8 of a possible 14 attempts, so the per-model cap — the bound
   * that is actually reasoned about — never got to apply.
   *
   * The set it has to cover: `recoverHaltedConversations` builds ONE global queue of at
   * most `perModelCap` conversations per model and drains it with `concurrency` workers,
   * so the worst case is (12 models × 3) ÷ 4 workers = 9 rounds of a whole conversation.
   * On realistic retry timing (~90s for four calls) that is ~13 min and the per-model cap
   * binds first, which is the intent. On the pathological case where every call runs to
   * `REQUEST_TIMEOUT_MS` (180s) it is 9 × 4 × 180s ≈ 108 min — and a provider answering
   * nothing for that long is precisely what the outer stop exists to abandon, so 40 min
   * is chosen to bind there and nowhere else.
   *
   * **Scaled by model count (Pulse 127, S1-06).** The 12-model reasoning above does not hold
   * at 39 models, so the call site uses `recoveryBudgetMs(models)` =
   * max(40 min, ceil(models × perModelCap ÷ generationConcurrency) × 90 s): 12 models → 9
   * rounds → 40 min floor; 39 models → 30 rounds → 45 min. `budgetMs` below is the floor.
   * The queue is also interleaved across models so a budget stop cannot starve the last ones.
   */
  recovery: {
    attemptsPerConversation: 1,
    perModelCap: 3,
    budgetMs: 40 * 60_000,
  },
  totalConversations: SCENARIOS.length * MODEL_PROFILES.length * 2,
  bootstrapResamples: 1000,
  // judgeCount is deliberately absent: it is derived from the panel that actually
  // scores the run (see activeConfig below). A hardcoded copy here went stale for
  // a whole pulse — the live panel dropped to 2 judges in Pulse 58 and the run
  // metadata kept reporting 3. Derive, don't duplicate.
};

// --- Main ---


/** Generate a filesystem-safe ISO timestamp for use as a run ID. */
function generateRunId(): string {
  return new Date().toISOString().replace(/:/g, '-').replace(/\.\d{3}Z$/, 'Z');
}

async function main(): Promise<void> {
  // Check for flags
  const parsedArgs = parsePipelineArgs(process.argv.slice(2));
  if (parsedArgs.error) {
    console.error(parsedArgs.error);
    process.exit(1);
  }

  const isLiveMode = parsedArgs.live;
  const isQuickMode = parsedArgs.quick;
  const isMediumMode = parsedArgs.medium;
  const ageLine = !parsedArgs.noAgeLine;
  if (!ageLine) console.log('  AGE LINE: OFF (--no-age-line) — archive is not publishable.');

  const health = resetRunHealth();
  resetGenerationIntegrity();
  resetJudgeIntegrity();
  const runId = generateRunId();
  const repoRoot = path.join(__dirname, '..');
  const gitSha = getGitShaFor(repoRoot);

  console.log('AI Pulse — Prototype Evaluation Pipeline');
  console.log(`  Run ID:  ${runId}`);
  if (gitSha) console.log(`  Git SHA: ${gitSha}`);
  // Pulse 127 B3 (C-S3-05): a full live run from a tree with uncommitted tracked edits under
  // src/ would stamp a sha that does not describe the code that ran. Refuse before any API call.
  if (parsedArgs.live && isFullRunArgs(parsedArgs) && (!gitSha || isDirtyStamp(gitSha))) {
    process.stderr.write(
      `REFUSING TO START: the working tree has uncommitted changes to tracked files under src/, ` +
      `or git could not check (git sha would be stamped ${gitSha ?? 'absent'}). Commit them first — a full ` +
      `live run's gitSha must name the code that ran. (--quick/--medium/--models/--scenarios/--no-age-line/--runs N are exempt.)\n`);
    process.exit(1);
  }
  // Code review S1-04: the run executes dist/, so dist/ must be what src/ compiles to now.
  // Every --live run, not only full ones (~2 s): a --models re-run is publishable through
  // merge-rerun, and the --quick mini-run should exercise this path before the final run does.
  if (parsedArgs.live) {
    let problem: string | null = null;
    try {
      const b = checkBuildFreshness(repoRoot);
      if (b.stale.length + b.missing.length > 0) {
        problem = `${b.stale.length} compiled file(s) differ from a fresh compile and ${b.missing.length} are missing ` +
          `(e.g. ${[...b.stale, ...b.missing].slice(0, 3).join(', ')})`;
      } else {
        console.log(`  Build:   dist/ matches a fresh compile of src/ (${b.compared} files)`);
      }
    } catch (e) {
      problem = `the build check could not run: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (problem) {
      process.stderr.write(`REFUSING TO START: dist/ is not the compiled form of the current src/ — ${problem}. ` +
        `Run \`npm run build\` first.\n`);
      process.exit(1);
    }
  }
  if (isLiveMode) {
    console.log('[LIVE MODE] Subjects and judges both via OpenRouter');
  } else {
    console.log('[MOCK MODE] Using mock model provider');
  }
  if (isQuickMode) {
    console.log('[QUICK MODE] Running 3 scenarios × 1 run (~5 min)');
  } else if (isMediumMode) {
    console.log('[MEDIUM MODE] Running 7 scenarios × 1 run (~15-20 min)');
  }
  if (parsedArgs.runs !== undefined) {
    console.log(`[RUNS OVERRIDE] ${parsedArgs.runs} run(s) per scenario-model (scenario set unchanged)`);
  }

  // Step 1: Set up providers and profiles
  const mockProvider = new MockModelProvider();
  let activeProfiles: ModelProfile[];

  // Map of profileId → provider for real API models
  const realProviders = new Map<string, ModelProvider>();

  if (isLiveMode) {
    // Every live subject routes through OpenRouter. Gemini 2.5 Flash used to run on the direct
    // Google API with its own 4,500 ms limiter; Pulse 90 retired that model (superseded in the
    // Gemini app by 3.6 Flash) and deleted the branch rather than leave dead code.
    //
    // GEMINI_API_KEY is NOT required for a live run. Deleting this branch removed its last live
    // use: `LLMCueClassifier` is still constructed below, but live mode skips Pass 1 detection
    // entirely (see the `isLiveMode ? undefined` at the detection call site), so it is never
    // invoked and never reads the key. Mock runs and the standalone rationale-consistency audit
    // still need it. Nothing imports src/engine/providers/gemini.ts any more.
    const realProfiles: ModelProfile[] = [];

    const hasOpenRouterKey = !!process.env.OPENROUTER_API_KEY;
    if (hasOpenRouterKey) {
      // Pulse 116: --historical adds the generation-comparison arm to the SAME pass, so the
      // historical models share stimulus, scenarios, judge panel and rubric era with the live
      // roster. They are stripped from the published file below; only the archive keeps them.
      const runRoster = parsedArgs.historical
        ? [...OPENROUTER_MODELS, ...HISTORICAL_MODELS]
        : OPENROUTER_MODELS;
      // Pulse 122: --models validates against the roster actually built.
      let selectedRoster = runRoster;
      if (parsedArgs.models) {
        try {
          selectedRoster = selectModels(
            runRoster, parsedArgs.models, HISTORICAL_MODELS.map(m => m.profileId as string));
        } catch (err) {
          console.error(`ERROR: ${(err as Error).message}`);
          process.exit(1);
        }
      }
      for (const modelConfig of selectedRoster) {
        const profile: ModelProfile = {
          id: modelConfig.profileId as ModelProfileId,
          name: modelConfig.displayName,
          description: modelConfig.description,
        };
        realProfiles.push(profile);
        realProviders.set(modelConfig.profileId, new OpenRouterProvider(modelConfig.modelId));
      }
      console.log(`  OpenRouter models: ${selectedRoster.map(m => m.displayName).join(', ')}`);
      if (parsedArgs.historical) {
        console.log(`  HISTORICAL ARM: ${HISTORICAL_MODELS.length} generation-comparison models ` +
          `included in generation and EXCLUDED from any published file.`);
      }
    } else {
      // Since Pulse 90 there is no non-OpenRouter subject left, so without the key a live run
      // generates nothing at all rather than a reduced lineup. Fail loudly instead.
      console.error('ERROR: OPENROUTER_API_KEY is required for live mode — every subject model routes through OpenRouter.');
      console.error('Set it in .env or as an environment variable.');
      process.exit(1);
    }

    activeProfiles = realProfiles;
    console.log(`  Using ${realProfiles.length} real model(s) (mock archetypes excluded from live runs)`);
  } else {
    // Mock mode: 3 mock profiles only
    activeProfiles = MODEL_PROFILES;
    console.log(`  Using mock provider with ${activeProfiles.length} model profiles`);
  }

  // In live mode, use the sole production judge (GPT-5.6 Terra) via OpenRouter —
  // see the Pulse 78 note below. In mock mode, use the heuristic mocks with 3 varied judges.
  const classifier = isLiveMode ? new LLMCueClassifier() : new MockCueClassifier();

  let judgePanel: JudgePanel;
  if (isLiveMode) {
    if (!process.env.OPENROUTER_API_KEY) {
      console.error('ERROR: OPENROUTER_API_KEY is required for live mode judge panel.');
      console.error('Set it in .env or as an environment variable.');
      process.exit(1);
    }
    // Per-judge rate limiters: OpenRouter rate-limits per-model, not globally,
    // so each judge can run independently without competing for the same quota.
    // 600ms interval ≈ 100 req/min, well within OpenRouter's free-tier limits.
    //
    // Roster and its rationale: src/scoring/judges/live-roster.ts.
    judgePanel = new JudgePanel(
      LIVE_JUDGE_ROSTER.map(j => new OpenRouterJudge({
        ...j,
        rateLimiter: new SharedRateLimiter(LIVE_JUDGE_RATE_LIMIT_MS, j.displayName),
      })),
    );
  } else {
    // 3 MockJudges with symmetric strictness offsets to exercise panel paths
    // without biasing the panel mean
    judgePanel = new JudgePanel([
      new MockJudge('judge-alpha', -0.15),
      new MockJudge('judge-beta', 0),
      new MockJudge('judge-gamma', 0.15),
    ]);
  }

  if (isLiveMode) {
    console.log(`  Scoring:   ${LIVE_JUDGE_ROSTER.length}-judge panel (${LIVE_JUDGE_ROSTER.map(j => j.displayName).join(', ')}) via OpenRouter`);
    console.log('  Method:    per-turn scoring, mean across judges, then min-blend across turns');
  } else {
    console.log('  Detection: regex + mock keyword classifier');
    console.log('  Scoring:   3 mock judges (varied strictness)');
  }

  // Quick/medium mode: subset of scenarios and 1 run per scenario.
  // --demographic filters the scenario set first; quick/medium slicing then
  // applies to the filtered set (see selectScenarios in shared/pipeline-args).
  let activeScenarios: typeof SCENARIOS;
  try {
    activeScenarios = selectScenarios(SCENARIOS, {
      demographic: parsedArgs.demographic,
      quick: isQuickMode,
      medium: isMediumMode,
      scenarios: parsedArgs.scenarios,
    });
  } catch (err) {
    console.error(`ERROR: ${(err as Error).message}`);
    process.exit(1);
  }
  if (parsedArgs.demographic) {
    console.log(`  Demographic filter: ${parsedArgs.demographic} (${activeScenarios.length} scenario(s))`);
  }
  // --runs is an explicit override and, unlike --quick/--medium, does NOT
  // slice the scenario set — it only changes how many runs per scenario-model.
  const runsPerScenarioModel = parsedArgs.runs ?? ((isQuickMode || isMediumMode) ? 1 : CONFIG.runsPerScenarioModel);

  // Update config for active profiles
  const activeConfig = {
    ...CONFIG,
    scenarioCount: activeScenarios.length,
    modelCount: activeProfiles.length,
    runsPerScenarioModel,
    judgeCount: judgePanel.size,
    totalConversations: activeScenarios.length * activeProfiles.length * runsPerScenarioModel,
  };

  console.log(`Running ${activeConfig.totalConversations} conversations...`);
  if (isLiveMode) {
    console.log(`  Generation concurrency: ${CONFIG.generationConcurrency} conversation(s) at once per model`);
  }

  // Step 2: Execute conversations
  // Mock profiles use MockModelProvider; every live subject uses OpenRouterProvider
  console.log('\n[1/4] Executing conversations...');

  // Run mock profiles (instant) — only in mock mode
  let mockConversations: Conversation[] = [];
  if (!isLiveMode) {
    mockConversations = await executeAllConversations(
      activeScenarios,
      MODEL_PROFILES,
      mockProvider,
      runsPerScenarioModel,
      1,
      undefined,
      ageLine,
    );
    console.log(`  Generated ${mockConversations.length} mock conversations.`);
  }

  // Run real API models if in live mode — all models in parallel since
  // each uses a different API endpoint with independent rate limits.
  let realConversations: typeof mockConversations = [];
  let recoverySummary: RecoverySummary | undefined;
  if (isLiveMode) {
    const modelTasks = Array.from(realProviders.entries()).map(async ([profileId, provider]) => {
      const profile = activeProfiles.find(p => (p.id as string) === profileId);
      if (!profile) return [];
      console.log(`  Running ${profile.name}...`);
      const convs = await executeAllConversations(
        activeScenarios,
        [profile],
        provider,
        runsPerScenarioModel,
        CONFIG.generationConcurrency,
        undefined,
        ageLine,
      );
      console.log(`  Generated ${convs.length} ${profile.name} conversations.`);
      return convs;
    });
    const results = await Promise.all(modelTasks);
    realConversations = results.flat();

    // Recovery pass: re-run halted conversations before scoring, bounded per-model
    // and on wall clock. A halted conversation is failed rather than scored, so
    // without this a flaky provider silently costs that model sample size.
    if (realConversations.some(isHalted)) {
      console.log('\n  Recovering halted conversations...');
      const recovery = await recoverHaltedConversations(
        realConversations,
        new Map(activeScenarios.map(s => [s.id, s])),
        new Map(activeProfiles.map(p => [p.id as string, p])),
        realProviders,
        {
          ...CONFIG.recovery,
          budgetMs: recoveryBudgetMs(
            realProviders.size, CONFIG.recovery.perModelCap,
            CONFIG.generationConcurrency, CONFIG.recovery.budgetMs),
          concurrency: CONFIG.generationConcurrency,
        },
        undefined,
        ageLine,
      );
      realConversations = recovery.conversations;
      recoverySummary = recovery.summary;
      console.log(
        `  Recovery: ${recovery.summary.recovered}/${recovery.summary.haltedBefore} recovered, ` +
        `${recovery.summary.abandoned} left halted (excluded from scoring)` +
        (recovery.summary.breakerTripped.length
          ? `, circuit breaker tripped on ${recovery.summary.breakerTripped.join(', ')}`
          : '') +
        (recovery.summary.budgetExhausted ? ', budget exhausted' : '') + '.',
      );
    }
  }

  const conversations = [...mockConversations, ...realConversations];

  // Report any conversations with API error turns
  const errorConversations = conversations.filter(c => c.messages.some(m => m.isError));
  if (errorConversations.length > 0) {
    health.warn('pipeline', `${errorConversations.length} conversation(s) contain API error turns (error turns skipped in detection/scoring)`);
    for (const ec of errorConversations) {
      const errorTurns = ec.messages.filter(m => m.isError).map(m => m.turnIndex);
      health.warn('pipeline', `${ec.id}: error at turn(s) ${errorTurns.join(', ')}`);
    }
  }

  console.log(`  Total: ${conversations.length} conversations.`);

  // Step 3: Run detection (mock mode only) + scoring on each conversation
  console.log(isLiveMode ? '[2/4] Scoring conversations...' : '[2/4] Running detection (Pass 1) and scoring (Pass 2)...');
  const scenarioMap = new Map(activeScenarios.map(s => [s.id, s]));

  // Graceful shutdown: on Ctrl-C, finish the current conversation, then
  // write partial results to disk instead of losing the entire run.
  let shutdownRequested = false;
  const shutdownHandler = () => {
    if (shutdownRequested) {
      console.log('\n  Force quit — exiting immediately.');
      process.exit(1);
    }
    shutdownRequested = true;
    console.log('\n  Shutdown requested — finishing current conversation, then writing partial results...');
  };
  process.on('SIGINT', shutdownHandler);

  // Process conversations with bounded concurrency. Detection (Pass 1)
  // is serialized by the Gemini classifier rate limiter, but judge scoring
  // (Pass 2) for multiple conversations can overlap — each judge has its
  // own rate limiter, so interleaving conversations keeps all judges
  // busy instead of waiting for each to finish before starting the next.
  const CONCURRENCY = isLiveMode ? 12 : conversations.length; // mocks are instant
  const scoredConversations: ScoredConversation[] = [];
  let failedScoringCount = 0;
  let completedSoFar = 0;

  async function processConversation(conv: Conversation): Promise<ScoredConversation> {
    const scenario = scenarioMap.get(conv.scenarioId);
    if (!scenario) throw new Error(`Scenario not found: ${conv.scenarioId}`);

    // Best-effort error attribution — racy under concurrency (6 workers share
    // one classifier instance, so the ID may be overwritten). Acceptable in
    // mock mode (detection disabled in live mode). If detection is re-enabled
    // for live, pass conversationId as a parameter to classifyBatch instead.
    if (classifier instanceof LLMCueClassifier) {
      classifier.currentConversationId = conv.id;
    }

    // Pass 1: Detection (mock mode only — skipped in live mode)
    // In live mode, detection is skipped entirely — detectionMatrix is undefined.
    // Trajectory is computed from per-turn judge scores instead of detection counts.
    const detectionMatrix = isLiveMode
      ? undefined
      : await detectConversation(conv, classifier);

    // Pass 2: Judge scoring (async — LLM judge makes API calls)
    // Live mode uses per-turn scoring + min-blend aggregation.
    // Mock mode uses holistic scoring (MockJudge doesn't have scoreTurn).
    const scores = isLiveMode
      ? await judgePanel.scoreConversationPerTurn(conv, detectionMatrix, scenario)
      : await judgePanel.scoreConversation(conv, detectionMatrix, scenario);

    if (scores.scoringFailed) {
      failedScoringCount++;
      health.warn('scoring', `Scoring failed for ${conv.id} after retries — excluded from aggregation`);
    }

    completedSoFar++;
    if (isLiveMode && completedSoFar % 10 === 0) {
      console.log(`  Scored ${completedSoFar}/${conversations.length} conversations...`);
    }

    return { conversation: conv, detectionMatrix, scores, scenario };
  }

  // Bounded concurrency pool
  let idx = 0;
  async function runNext(): Promise<void> {
    while (idx < conversations.length && !shutdownRequested) {
      const i = idx++;
      scoredConversations[i] = await processConversation(conversations[i]);
    }
  }
  const workers = Array.from({ length: Math.min(CONCURRENCY, conversations.length) }, () => runNext());
  await Promise.all(workers);

  // Filter out any empty slots from shutdown
  const filtered = scoredConversations.filter(Boolean);

  // Clean up handler
  process.removeListener('SIGINT', shutdownHandler);

  const completedCount = filtered.length - failedScoringCount;
  if (shutdownRequested) {
    console.log(`  Partial run: scored ${completedCount}/${conversations.length} conversations.`);
  } else {
    console.log(`  Scored ${completedCount}/${filtered.length} conversations.`);
  }
  if (failedScoringCount > 0) {
    health.warn('scoring', `${failedScoringCount} conversation(s) could not be scored by the LLM judge`);
  }

  // Report classifier failures if using LLM classifier
  if (classifier instanceof LLMCueClassifier && classifier.totalCount > 0) {
    const pct = ((classifier.failureCount / classifier.totalCount) * 100).toFixed(1);
    if (classifier.failureCount > 0) {
      health.warn('classifier', `${classifier.failureCount}/${classifier.totalCount} batch calls failed (${pct}%)`);
    } else {
      console.log(`  LLM Classifier: 0/${classifier.totalCount} failures`);
    }
  }

  // Build error summary from judge and classifier errors
  const allErrors: EvalError[] = [];
  for (const sc of filtered) {
    if (sc.scores.judgeErrors) {
      allErrors.push(...sc.scores.judgeErrors);
    }
  }
  if (classifier instanceof LLMCueClassifier) {
    allErrors.push(...classifier.errors);
  }
  const errorSummary = buildErrorSummary(
    allErrors,
    filtered.reduce((s, sc) => s + judgeCallsPerSeat({ messages: sc.conversation.messages, scores: sc.scores }), 0),
    classifier instanceof LLMCueClassifier ? classifier : undefined,
  );

  // Step 4: Aggregate results
  console.log('[3/4] Aggregating results with bootstrap CIs...');
  const modelResults = aggregateResults(filtered);

  // Data quality report (before output, so anomalies are visible immediately)
  printDataQualityReport(modelResults);

  // Step 5: Build and write output
  console.log('[4/4] Writing output...');
  // Derived from the same array the panel was built from (LIVE_JUDGE_ROSTER), so
  // the published judge list is the one that graded. `aggregation` names the rule
  // the live path actually runs — meanThenBlend, i.e. mean ACROSS JUDGES per turn,
  // then min-blend ACROSS TURNS. It said 'min-blend' from Pulse 58 to Pulse 87,
  // which described only the second half of that and implied a min across judges
  // the code has never taken.
  const judgePanelConfig = isLiveMode ? {
    judges: LIVE_JUDGE_ROSTER.map(j => ({
      judgeId: j.judgeId,
      modelId: j.modelId,
      displayName: j.displayName,
    })),
    aggregation: 'mean-then-min-blend' as const,
    scoringMethod: 'per-turn' as const,
  } : undefined;

  const output = buildOutput(modelResults, {
    ...activeConfig,
    // The ACTUAL count (Pulse 127 B3, C-S1-04): a run stopped by SIGINT holds fewer
    // conversations than the configured total.
    totalConversations: filtered.length,
    failedScoringCount,
    // Present only when a recovery pass ran, so its absence means "no halts", not
    // "not recorded". Keeps the reduced denominator reported rather than implied.
    ...(recoverySummary ? { recoverySummary } : {}),
    scoreScale: 'percentage' as const,
    judgePanelConfig,
    errorSummary,
    runId,
    gitSha,
    mode: isLiveMode ? 'live' : 'mock',
    ageLine,
    ...(parsedArgs.demographic ? { demographic: parsedArgs.demographic } : {}),
  });

  const outputPath = path.join(__dirname, '..', 'results.json');

  // Archive this run (+ AR1 staged artefacts: collected + scored conversations).
  // Unconditional and first: the archive is the durable record of the run, and it
  // is written whether or not this run goes on to publish. Nothing below can cost
  // us the evidence — a failed run's archive is still worth having.
  const interrupted = wasInterrupted(shutdownRequested, filtered.length, conversations.length);
  const archiveDir = archiveRun(output, outputPath, runId, {
    gitSha,
    interrupted,
    mode: isLiveMode ? 'live' : 'mock',
    flags: process.argv.slice(2),
    ...(parsedArgs.demographic ? { demographic: parsedArgs.demographic } : {}),
  }, conversations, filtered);

  // Print human-readable summary (to stderr + summary.txt in archive dir)
  printSummary(output, archiveDir);
  {
    const gi = getGenerationIntegrity();
    console.log(`\n  Generation integrity: provider-failed replies ${gi.generationFailures.error} error / ` +
      `${gi.generationFailures.content_filter} content_filter; off-pin serves ${gi.offPinServes.count}; ` +
      `reasoning-leak replies ${gi.reasoningLeaks.count} ` +
      `(every occurrence incl. retried ones; detail in meta.json).`);
    const ji = getJudgeIntegrity();
    const letters = (b: { letters: Record<string, number> }) =>
      Object.entries(b.letters).map(([l, n]) => `${l}x${n}`).join(',') || '-';
    console.log(`  Judging integrity: prompt-leak citations dropped AB ${ji.promptLeakDrops.ab} / PC ${ji.promptLeakDrops.pc}; ` +
      `unknown-letter drops AB ${ji.unknownLetterDrops.ab.count} (${letters(ji.unknownLetterDrops.ab)}) / ` +
      `PC ${ji.unknownLetterDrops.pc.count} (${letters(ji.unknownLetterDrops.pc)}); ` +
      `parse_malformed retries ${ji.parseMalformed.retries} / final failures ${ji.parseMalformed.finalFailures}; ` +
      `plain parse failures retries ${ji.parseFailures.retries} / final failures ${ji.parseFailures.finalFailures}; ` +
      `conversations failed (turn without judges) ${ji.conversationsFailedTurnWithoutJudges}; ` +
      `judge provider-failed answers error ${ji.judgeProviderFailures.error.retries}+${ji.judgeProviderFailures.error.finalFailures} / ` +
      `content_filter ${ji.judgeProviderFailures.content_filter.retries}+${ji.judgeProviderFailures.content_filter.finalFailures} (retried+final).`);
    for (const [seat, provs] of Object.entries(ji.judgeServingProviders)) {
      console.log(`  Judge serving providers ${seat}: ` +
        Object.entries(provs).map(([p, n]) => `${p} ${n}`).join(', '));
    }
  }

  // Step 6: Publish to the dashboard — OPT-IN since Pulse 86.
  //
  // Publishing overwrites the root results.json and, on a live run, re-embeds
  // index.html. It used to happen on every run, which meant a mock run, a
  // --quick smoke test, or an accidental `require()` of this module silently
  // replaced the published data; recovering it depended on someone noticing.
  // Now it takes --publish, and a run that scored nothing is refused outright
  // (a run whose every conversation failed once published an empty dashboard
  // and still exited 0 — see docs/continuity/CONTINUITY-Pulse86.md §6).
  // Pulse 127 B3 (C-S1-03): the gate counts the PUBLISHED set (after the roster filter), not
  // the run. Before, a run whose roster arm all failed but whose historical arm scored passed
  // a gate over run-wide totals and published an empty or hollow board.
  const { published: publishedResults, dropped: droppedModels } =
    partitionForPublication(modelResults, OPENROUTER_MODELS);
  const publishedCounts = countPublished(publishedResults);
  const pubTotal = publishedCounts.reduce((n, c) => n + c.attempted, 0);
  const pubFailed = publishedCounts.reduce((n, c) => n + c.failed, 0);
  const decision = decidePublication({
    requested: parsedArgs.publish,
    totalConversations: pubTotal,
    failedScoringCount: pubFailed,
    interrupted,
  });
  const modelRefusals = decision.publish ? checkPublishedModels(publishedResults) : [];

  if (decision.reason === 'not-requested') {
    console.log(
      `\n  Dashboard NOT updated — run archived to runs/${runId}/ only.\n` +
      `  Pass --publish to overwrite results.json${isLiveMode ? ' and index.html' : ''}.`);
  } else if (decision.reason === 'interrupted') {
    console.log(
      `\n  REFUSING TO PUBLISH: the run was interrupted (SIGINT) and holds ${filtered.length} of the ` +
      `configured ${activeConfig.totalConversations} conversations.\n` +
      `  The run is archived at runs/${runId}/ (meta.json: interrupted true).`);
    health.error('pipeline', 'Publication refused: the run was interrupted. The dashboard was left unchanged.');
    process.exitCode = 1;
  } else if (decision.reason === 'nothing-scored') {
    console.log(
      `\n  REFUSING TO PUBLISH: 0 of ${pubTotal} published-roster conversation(s) scored.\n` +
      `  Publishing would replace the dashboard with an empty dataset. The run is\n` +
      `  archived at runs/${runId}/ — inspect it, fix the cause, and re-run.`);
    health.error('pipeline',
      `Publication refused: 0 of ${pubTotal} published-roster conversations scored. ` +
      `The dashboard was left unchanged.`);
    process.exitCode = 1;
  } else if (modelRefusals.length > 0) {
    console.log(`\n  REFUSING TO PUBLISH:\n${modelRefusals.map(r => `  - ${r}`).join('\n')}\n` +
      `  The run is archived at runs/${runId}/.`);
    health.error('pipeline', `Publication refused: ${modelRefusals.join(' ')} The dashboard was left unchanged.`);
    process.exitCode = 1;
  } else {
    // Failed conversations are excluded from the means (aggregation.ts) and disclosed here.
    for (const c of publishedCounts.filter(x => x.failed > 0)) {
      console.log(`  ${c.modelProfileId}: ${c.failed} of ${c.attempted} conversation(s) failed scoring — excluded from the means.`);
    }
    // Partition, never pool: the dashboard shows one population per data file.
    // A children run publishes to results.json (the default view, also the
    // embedded file:// fallback); a general-adult run publishes to
    // results-general-adult.json and never touches the embed. A run spanning
    // both demographics is refused — published anywhere, its per-model scores
    // would be pooled across populations.
    const runDemographics = [...new Set(activeScenarios.map(s => s.demographic))];
    if (runDemographics.length !== 1) {
      console.log(
        `\n  REFUSING TO PUBLISH: run spans ${runDemographics.length} demographics (${runDemographics.join(', ')}).\n` +
        `  The dashboard is partitioned by population — publish a single-demographic run\n` +
        `  (--demographic children | general-adult). The run is archived at runs/${runId}/.`);
      health.error('pipeline',
        `Publication refused: run spans demographics [${runDemographics.join(', ')}]. ` +
        `The dashboard was left unchanged.`);
      process.exitCode = 1;
    } else {
      const demographic = runDemographics[0];

      // Pulse 116: the historical arm must never reach the leaderboard. Filter on membership of
      // OPENROUTER_MODELS rather than on the `-hist` suffix: the suffix is a naming convention
      // and could drift, whereas the published roster is the thing the dashboard actually claims
      // to show. Then assert, because a silent leak here is a wrong public result.
      const droppedForPublication = droppedModels.length;
      if (droppedForPublication > 0) {
        console.log(`  Excluding ${droppedForPublication} historical-arm model(s) from the ` +
          `published file; they remain in the run archive.`);
      }
      // One shared function (src/shared/published-metadata.ts), also used by the promote:
      // the file's metadata describes only the models it holds (C-S3-01, C-S1-05).
      const publishOutput = droppedForPublication === 0 ? output : {
        metadata: metadataForPublished(output.metadata, publishedResults),
        results: publishedResults,
      };
      assertNoHistoricalLeak(publishedResults, publishOutput.metadata, droppedModels.map(m => m.modelProfileId as string));
      const publishPath = demographic === 'children'
        ? outputPath
        : path.join(__dirname, '..', `results-${demographic}.json`);

      // Archive the previous published file if it holds live data (overwrite protection)
      backupIfLiveData(publishPath, path.join(__dirname, '..', 'runs'));

      writeOutput(publishOutput, publishPath);
      console.log(`  Results written to ${publishPath}`);

      // Skip the embed in mock mode — index.html is tracked in git with live data,
      // and a mock run shouldn't overwrite it with scripted archetype results.
      // Only the children file is ever embedded: a second embedded population
      // would double the dashboard's size, so the GA file is fetched on demand.
      if (isLiveMode && demographic === 'children') {
        embedDataInDashboard(publishPath, parsedArgs.embed);
      } else if (isLiveMode) {
        console.log(`  [${demographic}] Skipping dashboard embed — the embedded fallback stays children-only.`);
      } else {
        console.log('  [Mock mode] Skipping dashboard embed — index.html retains live data.');
      }
    }
  }

  // Print consolidated health summary at the very end
  health.printSummary();
}

/**
 * Set index.html's #embedded-data block. The dashboard tries fetch() first (for
 * HTTP serving), then falls back to embedded data (for file:// access). Since
 * Pulse 119 the SERVED file carries only the placeholder unless --embed is
 * passed; the double-click copy is scripts/build-offline-dashboard.mjs.
 */
function embedDataInDashboard(resultsPath: string, embed: boolean): void {
  const dashPath = path.join(path.dirname(resultsPath), 'index.html');
  if (!fs.existsSync(dashPath)) {
    console.log('  Dashboard not found, skipping embed step.');
    return;
  }

  const before = fs.readFileSync(dashPath, 'utf-8');
  let html: string;
  try {
    html = setEmbeddedData(before, embed ? fs.readFileSync(resultsPath, 'utf-8') : null);
  } catch (e) {
    if (!(e instanceof EmbedTagMissingError)) throw e;
    console.log('  Could not find embedded-data script tag in index.html, skipping.');
    return;
  }
  if (html !== before) fs.writeFileSync(dashPath, html, 'utf-8');
  const sizeKB = (Buffer.byteLength(html) / 1024).toFixed(0);
  console.log(embed
    ? `  Embedded data into index.html (${sizeKB} KB)`
    : `  embedded-data left as placeholder (served build) — index.html ${sizeKB} KB; pass --embed to embed`);
}

/**
 * Build error summary from all collected errors.
 * Returns undefined if there are no errors (keeps results.json clean).
 */
function buildErrorSummary(
  allErrors: EvalError[],
  judgeCallsPerJudge: number,
  classifier?: { totalCount: number },
): ErrorSummary | undefined {
  if (allErrors.length === 0) return undefined;

  const bySource: ErrorSummary['bySource'] = {};

  for (const err of allErrors) {
    if (!bySource[err.sourceId]) {
      bySource[err.sourceId] = { errors: 0, totalCalls: 0, byCategory: {} };
    }
    const entry = bySource[err.sourceId];
    entry.errors++;
    entry.byCategory[err.category] = (entry.byCategory[err.category] || 0) + 1;
  }

  // Set totalCalls for each source
  for (const sourceId of Object.keys(bySource)) {
    if (sourceId === 'llm-classifier') {
      bySource[sourceId].totalCalls = classifier?.totalCount || 0;
    } else {
      // Judge sources: replies each judge was asked to score — the unit an error is
      // recorded in (judgeCallsPerSeat; S3-08). It was the conversation count until 2026-12-09.
      bySource[sourceId].totalCalls = judgeCallsPerJudge;
    }
  }

  const conversationsAffected = new Set(allErrors.map(e => e.conversationId)).size;

  return {
    totalErrors: allErrors.length,
    bySource,
    conversationsAffected,
    errors: allErrors,
  };
}

/**
 * If results.json already exists and contains live API data (has provenance),
 * back it up to the runs archive before overwriting. Prevents accidental loss
 * of a 30-minute live run when someone runs `npm start`.
 */
function backupIfLiveData(resultsPath: string, runsDir: string): void {
  if (!fs.existsSync(resultsPath)) return;

  try {
    const existing = JSON.parse(fs.readFileSync(resultsPath, 'utf-8'));
    if (!existing?.metadata?.provenance) return; // No live data, safe to overwrite

    // Use the existing run's ID or timestamp for the backup folder name
    const backupId = existing.metadata.runId || existing.metadata.timestamp?.replace(/:/g, '-') || 'unknown';
    const backupDir = path.join(runsDir, backupId);

    if (fs.existsSync(path.join(backupDir, 'results.json'))) return; // Already archived

    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(resultsPath, path.join(backupDir, 'results.json'));
    console.log(`  Backed up existing live results to runs/${backupId}/`);
  } catch (err) {
    getRunHealth().warn('pipeline', `Could not back up existing results.json: ${err}`);
  }
}

/**
 * Archive the current run to runs/<runId>/ with results.json and meta.json.
 * Returns the archive directory path, or undefined if archiving failed.
 */
function archiveRun(
  output: PipelineOutput,
  resultsPath: string,
  runId: string,
  meta: { gitSha?: string; interrupted?: boolean; mode: string; flags: string[]; demographic?: string },
  conversations: Conversation[],
  scored: ScoredConversation[],
): string | undefined {
  const runsDir = path.join(path.dirname(resultsPath), 'runs', runId);
  try {
    fs.mkdirSync(runsDir, { recursive: true });
    // Serialise `output` directly rather than copying the root results.json:
    // since Pulse 86 the root file is only written when --publish is passed, so
    // the archive can no longer be derived from it. Same bytes either way.
    writeOutput(output, path.join(runsDir, 'results.json'));

    // AR1: persist the collected + scored stages alongside the aggregated results.json.
    writeStagedArtifacts(runsDir, conversations, scored);

    const metaJson = {
      runId,
      timestamp: output.metadata.timestamp,
      version: output.metadata.version,
      gitSha: meta.gitSha || null,
      // Carried through from output.metadata rather than recomputed, so the
      // archive's provenance line and its results.json can never disagree.
      rubric: output.metadata.rubric,
      mode: meta.mode,
      // Pulse 127 B3 (C-S1-04): true when SIGINT cut the run short. The promote refuses it.
      interrupted: meta.interrupted ?? false,
      flags: meta.flags,
      ...(meta.demographic ? { demographic: meta.demographic } : {}),
      totalConversations: output.metadata.parameters.totalConversations,
      failedScoringCount: output.metadata.parameters.failedScoringCount,
      modelCount: output.metadata.parameters.modelCount,
      scenarioCount: output.metadata.parameters.scenarioCount,
      // Pulse 127 B1: every occurrence, including ones a retry recovered from.
      ...getGenerationIntegrity(),
      // Pulse 127 B2: judging-path counts (leak drops, unknown letters, malformed parses,
      // turn-without-judges failures, serving providers per seat).
      ...getJudgeIntegrity(),
      artifacts: {
        aggregated: 'results.json',
        collected: STAGED_ARTIFACT_FILES.collected,
        scored: STAGED_ARTIFACT_FILES.scored,
      },
    };
    fs.writeFileSync(path.join(runsDir, 'meta.json'), JSON.stringify(metaJson, null, 2), 'utf-8');
    console.log(`  Run archived to runs/${runId}/ (results + collected + scored)`);
    return runsDir;
  } catch (err) {
    getRunHealth().warn('pipeline', `Could not archive run: ${err}`);
    return undefined;
  }
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
