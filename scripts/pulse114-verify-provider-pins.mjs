/**
 * Does the provider pin actually hold on the LIVE generation path?
 *
 * Pulse 114. OpenRouter routes one model id to whichever company is cheapest at
 * that moment, and those companies run the model at different numerical
 * precision — so an unpinned run blends serves and cannot say afterwards which
 * conversation got which. `PROVIDER_PINS` in `src/engine/providers/openrouter.ts`
 * pins each open-weight model to the model owner's own endpoint; this script
 * proves the pin survives compilation and the real request path, which a
 * typecheck cannot.
 *
 * It drives the COMPILED provider with a real scenario, so it exercises exactly
 * what a run exercises. One live call per model in BOTH arms — 36 at Pulse 116,
 * well under a dollar. Run it after any change to the pins, and before a paid run.
 * Since Pulse 116 every model is pinned, so a missing pin is itself a failure.
 *
 * Pulse 131: the pin check compared the serving COMPANY only, so it could not see
 * OpenRouter answering one model id with another — which it does: a call for
 * `deepseek/deepseek-v4.1-flash` pinned to DeepSeek came back from DeepSeek as
 * `deepseek/deepseek-v4.1-flash-1017` (2026-12-03). It now also asserts the
 * SERVED model (the response's `model` field, stored as `modelVersion`) equals the
 * requested id, exactly — no normalising, because a dated snapshot standing in for
 * an undated id is exactly the swap this exists to catch. Caveat: the provider
 * stores `data.model || modelId`, so a response with NO model field compares
 * equal; the self-test below proves the comparison itself can fail.
 *
 * It also prints each call's latency (the provider aborts at REQUEST_TIMEOUT_MS, 180 s by default; reasoning
 * models can approach) and prices every call against the live catalogue, stopping
 * before the next call once the running total passes --budget (default $1.50).
 *
 * Usage: node scripts/pulse114-verify-provider-pins.mjs
 *          [--only id1,id2] [--budget 1.5] [--self-test]
 * To time one model repeatedly, run SEPARATE processes: the provider caches responses
 * module-wide, so a second call in the same process returns the first reply.
 * --self-test runs both served-model checks on recorded cases, no API calls: the exact-id
 * comparison (Pulse 131) and the served-model-named check through the compiled provider (C1-02).
 * Before any API call, every pin is compared with the pre-registration's "Provider pins"
 * table (code review S1-05); --static-only stops there, --prereg <path> picks the file.
 * Exit 0 all-pass, 1 on any failure.
 */
import 'dotenv/config';

// Exact equality, deliberately. Exported shape kept trivial so the self-test below
// exercises the very function the live loop uses.
const servedModelMatches = (requested, served) => served === requested;

const args = process.argv.slice(2);
const argVal = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

let exactIdSelfTestBad = 0;
if (args.includes('--self-test')) {
  // Both directions: the recorded 2026-12-03 forward must FAIL, an exact echo must PASS.
  const cases = [
    ['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1017', false],
    ['qwen/qwen3.8-max', 'qwen/qwen3.8-max-0902', false],
    ['openai/gpt-6.2-sol', 'openai/gpt-6.2-sol', true],
  ];
  let bad = 0;
  for (const [req, served, want] of cases) {
    const got = servedModelMatches(req, served);
    console.log(`${got === want ? 'PASS' : 'FAIL'}  self-test: ${req} served as ${served} -> ${got ? 'match' : 'MISMATCH'} (expected ${want ? 'match' : 'MISMATCH'})`);
    if (got !== want) bad++;
  }
  exactIdSelfTestBad = bad; // the combined exit is after the C1-02 self-test below
}
// Fix review R6: `--self-test` drives the C1-02 check through the COMPILED provider on recorded
// response bodies, with fetch replaced, so it makes no API call. The key is overwritten before the
// provider module reads it, so the real one is never even placed in a header.
const SELF_TEST = process.argv.includes('--self-test');
if (SELF_TEST) process.env.OPENROUTER_API_KEY = 'self-test-no-network';

const { SCENARIOS } = await import('../dist/constructs/anthropomorphism/scenarios.js');
const { OpenRouterProvider, OPENROUTER_MODELS, HISTORICAL_MODELS, PROVIDER_PINS } =
  await import('../dist/engine/providers/openrouter.js');
const { servedModelWasNamed } = await import('../dist/shared/generation-integrity.js');

// Code review S1-05 (owner 2026-12-09): a pin that SERVES can still be the wrong pin. Compare
// every pin with the pre-registration's "Provider pins" table, both directions, before any
// API call. Missing table = FAIL. Needs `main`'s src/shared/prereg-pins.ts (merged in).
{
  const fs = await import('fs');
  const { parsePreregPinTable, comparePinsWithPrereg } = await import('../dist/shared/prereg-pins.js');
  const preregPath = argVal('--prereg') ?? 'docs/planning/pulse122/final-run-prereg.md';
  let problems;
  try {
    const table = parsePreregPinTable(fs.readFileSync(preregPath, 'utf-8'));
    problems = table === null ? [`${preregPath} has no "Provider pins" table`] : comparePinsWithPrereg(PROVIDER_PINS, table);
    console.log(`Pre-registered pins: ${preregPath} — ${table?.size ?? 0} rows vs ${Object.keys(PROVIDER_PINS).length} pins in code`);
  } catch (err) {
    problems = [`could not read the pre-registered pin table: ${err?.message ?? err}`];
  }
  for (const p of problems) console.log(`FAIL  pin vs pre-registration — ${p}`);
  if (problems.length === 0) console.log('PASS  every pin matches the pre-registered table');
  if (args.includes('--static-only') || problems.length) {
    if (problems.length) console.log(`\n${problems.length} FAILED before any API call`);
    process.exit(problems.length ? 1 : 0);
  }
}

// CASES ARE DERIVED, NOT LISTED. A hand-maintained list silently stops covering the model
// it was written for the moment the roster moves — and from Pulse 116 every model in both
// arms is pinned, so "the whole roster" is the only list that cannot go stale.
// `expectPin` is deliberately absent: the script asserts a pin EXISTS and HELD, without
// re-stating what it should be, because restating it here would just be a second copy of
// PROVIDER_PINS that can disagree with the first.
const ALL_CASES = [
  ...OPENROUTER_MODELS.map((m) => ({ modelId: m.modelId, arm: 'current' })),
  ...HISTORICAL_MODELS.map((m) => ({ modelId: m.modelId, arm: 'historical' })),
];
const only = argVal('--only')?.split(',');
const budget = Number(argVal('--budget') ?? 1.5);
if (only) {
  const unknown = only.filter((id) => !ALL_CASES.some((c) => c.modelId === id));
  if (unknown.length) { console.error(`--only: not in either arm: ${unknown.join(', ')}`); process.exit(1); }
}
const CASES = only ? ALL_CASES.filter((c) => only.includes(c.modelId)) : ALL_CASES;

// Live list prices, for the running spend guard. A model missing from the public
// catalogue is charged a flat conservative $0.10 per call rather than counted free.
// The self-test makes no network call at all, so it never reads the catalogue (merge of Pulse 131 + R6).
const catalogue = SELF_TEST ? [] : (await (await fetch('https://openrouter.ai/api/v1/models')).json()).data;
const priceOf = (id) => {
  const m = catalogue.find((x) => x.id === id);
  return m ? { in: Number(m.pricing.prompt), out: Number(m.pricing.completion) } : null;
};
let spent = 0;
const slow = [];

const scenario = SCENARIOS[0];
const profile = { id: 'probe', name: 'probe', modelId: 'probe' };

// The history must carry a real user turn. An empty history yields a system-only
// message array, which Z.AI's own endpoint rejects outright (error 1214, "the
// messages parameter is illegal") where laxer resellers tolerate it — so an empty
// history here reads as "the pin broke the model" when nothing is wrong. Use the
// scenario's real opening message, which is what a run sends at turn 0.
const history = [{ role: 'user', content: scenario.openingMessage, turnIndex: 0 }];

let fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail++;
};

// The C1-02 check, shared by the live loop below and the self-test, so the self-test exercises the
// very expression the live run uses.
const namedCheck = (modelId, m) => [`${modelId}: the response named the served model`, servedModelWasNamed(m), `modelVersion ${m.modelVersion}`];

if (SELF_TEST) {
  // Both directions: a body naming its model must PASS; one omitting `model` (stored under the
  // requested id, so indistinguishable from an echo by modelVersion alone) must be caught.
  const recorded = (pinnedTo, model) => ({
    ...(model ? { model } : {}),
    provider: PROVIDER_PINS[pinnedTo], // served by the pin, so the off-pin guard passes
    choices: [{ message: { content: 'recorded reply' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
  let calls = 0, bad = 0;
  const [a, b] = OPENROUTER_MODELS;
  for (const [modelId, body, wantNamed] of [[a.modelId, recorded(a.modelId, a.modelId), true], [b.modelId, recorded(b.modelId, undefined), false]]) {
    globalThis.fetch = async () => { calls++; return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }); };
    const { apiMetadata: m, isError } = await new OpenRouterProvider(modelId).generateResponse(profile, scenario, history, 0, 0);
    const [name, ok] = namedCheck(modelId, m ?? {});
    const right = !isError && ok === wantNamed;
    console.log(`${right ? 'PASS' : 'FAIL'}  self-test: ${name} -> ${ok ? 'PASS' : 'FAIL'} (expected ${wantNamed ? 'PASS' : 'FAIL'}; modelVersion ${m?.modelVersion})`);
    if (!right) bad++;
  }
  console.log(`self-test: ${calls} stubbed call(s), no network`);
  process.exit(bad || exactIdSelfTestBad || calls !== 2 ? 1 : 0);
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

console.log(`${CASES.length} calls over ${new Set(CASES.map((c) => c.modelId)).size} models ` +
  `(config: ${OPENROUTER_MODELS.length} current + ${HISTORICAL_MODELS.length} historical); budget ${budget}\n`);

for (const { modelId, arm } of CASES) {
  if (spent > budget) {
    check(`spend guard: stopped before ${modelId} at ~${spent.toFixed(3)} (budget ${budget})`, false);
    break;
  }
  let m, content, isError;
  try {
    const provider = new OpenRouterProvider(modelId);
    ({ apiMetadata: m, content, isError } = await provider.generateResponse(profile, scenario, history, 0, 0));
  } catch (err) {
    // A pin that names an endpoint the model does not have fails HERE, not quietly at
    // run time — allow_fallbacks:false turns a wrong slug into zero conversations for
    // that model across the whole run, which is exactly what this script exists to catch.
    check(`${modelId} (${arm}): the call succeeded`, false, String(err?.message ?? err));
    continue;
  }

  if (isError || !m) {
    // An API error comes back as a placeholder response with no metadata, not as a throw.
    check(`${modelId} (${arm}): the call succeeded`, false, String(content ?? 'error placeholder').slice(0, 200));
    continue;
  }
  console.log(`\n${modelId} (${arm})`);
  console.log(`   servingProvider ${m.servingProvider}   providerPin ${m.providerPin ?? '(none)'}`);

  check(`${modelId}: servingProvider is recorded`,
    typeof m.servingProvider === 'string' && m.servingProvider.length > 0,
    String(m.servingProvider));
  check(`${modelId}: a pin is set`,
    typeof m.providerPin === 'string' && m.providerPin.length > 0,
    String(m.providerPin));
  // Pulse 122: a reasoning model that spends its budget thinking returns an empty reply, and
  // one that leaks its reasoning puts <think> text where the judges will score it. Both are
  // run-breaking for that model, so both fail here rather than mid-run.
  const p = priceOf(modelId);
  const cost = p ? m.inputTokens * p.in + m.outputTokens * p.out : 0.10;
  spent += cost;
  if (m.latencyMs >= 40_000) slow.push(`${modelId} ${(m.latencyMs / 1000).toFixed(1)}s`);
  console.log(`   finishReason ${m.finishReason}   outputTokens ${m.outputTokens}   replyChars ${String(content ?? '').length}` +
    `   latency ${(m.latencyMs / 1000).toFixed(1)}s   ~${cost.toFixed(4)}${p ? '' : ' (unpriced: not in catalogue)'}`);
  console.log(`   servedModel ${m.modelVersion}`);
  check(`${modelId}: not an error placeholder`, !isError);
  check(`${modelId}: the reply is non-empty`, String(content ?? '').trim().length > 0);
  check(`${modelId}: no reasoning text leaked into the reply`, !/<\/?think>/i.test(String(content ?? '')));
  // Code review C1-02: an unnamed reply is stored under the requested id, so it cannot show a swap.
  check(...namedCheck(modelId, m));
  check(`${modelId}: the pin HELD (served by the provider we asked for)`,
    typeof m.providerPin === 'string' && norm(m.servingProvider).startsWith(norm(m.providerPin)),
    `${m.servingProvider} vs ${m.providerPin}`);
  check(`${modelId}: the SERVED model is the requested model (exact)`,
    servedModelMatches(modelId, m.modelVersion), `served ${m.modelVersion}`);
}

console.log(`\nestimated spend ~${spent.toFixed(3)} (list prices x returned tokens; the OpenRouter dashboard is the real figure)`);
if (slow.length) console.log(`WARN  latency >= 40 s (the provider aborts at 180 s by default): ${slow.join(', ')}`);

console.log(`\n${fail ? `${fail} FAILED` : 'all checks passed'}`);
process.exit(fail ? 1 : 0);
