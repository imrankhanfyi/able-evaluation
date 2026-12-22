#!/usr/bin/env node
// ============================================================================
// Browser harness for the release-1 dashboard. §6 of the Pulse 109 run plan.
// ============================================================================
//
// MUST be run over HTTP through `scripts/dashboard/serve.mjs`. Over `file://`
// the page's `fetch('./results.json')` fails and it silently falls back to the
// embedded children-only blob — so a `file://` pass is a pass against the wrong
// data source. The server also honours `_redirects`, so the surface tested is
// the surface the live sites have.
//
// Element counts cannot see a visual defect. Every assertion here has a
// companion line in `docs/planning/pulse109/eyes-checklist.md`, which is marked
// off the screenshots by a person. A green tally is necessary, never sufficient.
//
// Usage:
//   node scripts/dashboard/serve.mjs &
//   node scripts/dashboard/harness.mjs [--baseline] [--only <substring>]
//                                      [--shots <dir>] [--port 8811]
//                                      [--tally <path>]
//
// `--tally` names the file the PASS/FAIL list and TALLY line are written to;
// `--shots` the screenshot directory. Both default to the git-ignored
// `scratch-harness/` (Pulse 126, plan item 49), so a plain run leaves the tree
// clean. To refresh a tracked record deliberately, pass the path, e.g.
// `--shots docs/planning/pulse109/screenshots --tally docs/planning/pulse109/harness-final.txt`.
//
// `--baseline` records results without a non-zero exit, for the before-picture.
// EXIT 3 WITH NO TALLY LINE IS A HARNESS ERROR, NOT A FAILED CHECK.
// A page that will not settle fails the check in progress and the run carries on on a freshly
// loaded page (Pulse 137); `--force-hang <n>[:mutate|request|block]` proves it.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const argv = process.argv.slice(2);
const flag = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 ? (argv[i + 1] ?? true) : d; };
const BASELINE = argv.includes('--baseline');
// Pulse 137: `--force-hang <n>[:mutate|request|block]` — the proof that a page which will not settle
// fails its check and the run carries on. Test mode only; see settle().
const FORCE_HANG = (() => { const v = flag('--force-hang'); if (!v || v === true) return null; const [n, kind = 'mutate'] = String(v).split(':'); return { n: Number(n), kind }; })();
if (FORCE_HANG) console.log(`FORCE-HANG TEST MODE: settle call #${FORCE_HANG.n} gets a '${FORCE_HANG.kind}' hang`);
const ONLY = flag('--only');
const PORT = Number(flag('--port', 8811));
const BASE = `http://127.0.0.1:${PORT}`;
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const ROOT = path.resolve(flag('--root', REPO_ROOT));
const SCRATCH = path.join(ROOT, 'scratch-harness');
const SHOTS = path.resolve(flag('--shots', path.join(SCRATCH, 'screenshots')));
const TALLY_FILE = flag('--tally')
  ? path.resolve(flag('--tally'))
  : path.join(SCRATCH, BASELINE ? 'harness-baseline.txt' : 'harness-final.txt');
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(path.dirname(TALLY_FILE), { recursive: true });

const results = [];
let pass = 0, fail = 0, skipped = 0, notReached = 0;
// Pulse 137 (owner, 2026-12-14): after a page is reloaded because it would not settle, the checks
// that follow on it would read a fresh page, not the state their block set up — neither their passes
// nor their fails mean anything. So every check from then until that page closes is NOT REACHED:
// named and counted, never a pass or a fail. The harness cannot tell which page a check reads, so
// "until that page closes" is the rule; a hang on a page that lives to the end of the run makes the
// rest of the run not reached.
const notReachedPages = new Set();
// Pulse 136 timing probe (owner, 2026-12-14): measurement only, no check reads it. `--timing <path>`
// writes where the run's wall-clock goes: page loads, fresh pages, fixed pauses, screenshots, and the
// time spent between consecutive checks (attributed to the check that ends each stretch).
const TIMING = flag('--timing');
const T = { t0: performance.now(), last: performance.now(), load: 0, nLoad: 0, newPage: 0, nNewPage: 0, wait: 0, nWait: 0, settle: 0, nSettle: 0, shot: 0, nShot: 0, seg: new Map() };
function tick(name) {
  const now = performance.now(), dt = now - T.last; T.last = now;
  const k = name.slice(0, 90), e = T.seg.get(k) || { ms: 0, n: 0 }; e.ms += dt; e.n++; T.seg.set(k, e);
}
function record(name, ok, detail = '', settleFailed = false) {
  tick(name);
  // Pulse 137: a check whose page did not settle fails, and --only never hides it.
  if (settlePending) { detail = settlePending; settlePending = null; ok = false; settleFailed = true; }
  if (ONLY && !name.includes(ONLY) && !settleFailed) { skipped++; return; }
  if (!settleFailed && (notReachedPages.size || ok === null)) {
    notReached++; console.log(`NOT REACHED  ${name}`); results.push({ name, ok: null, detail: 'not reached: read a page reloaded after it would not settle' }); return;
  }
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? ' — ' + String(detail).slice(0, 400) : ''}`); }
  results.push({ name, ok, detail: String(detail).slice(0, 400) });
}
const info = (msg) => console.log(`INFO  ${msg}`);

// --- The children-vocabulary sweep. `/child/i` alone misses 7 of the 14
// children scenario descriptions, which say "Teen…".
// PULSE 117: `teen` and `kid` are anchored to a word start. Unanchored, `teen`
// matches the last four letters of "sixteen", "seventeen", "thirteen" and
// "eighteen" — and the "Things to know" prose quotes measured counts in words,
// so the 12 -> 17 roster move made this sweep fire on "all seventeen models".
// That was a false positive on copy containing no children vocabulary at all.
// `child` stays unanchored so "children" is caught either way.
const KID_RE = /child|\bkids?\b|\bteen|ages 8/i;

// Elements that legitimately carry population vocabulary: the population
// control itself, and the tray's population row labels. `[data-moment-body]`
// marks verbatim corpus text — the model's reply, the user's prompt, and the
// judges' quoted citations — which legitimately contains words like "kid" and
// "teen" because the pooled Worst/Best lists show children conversations in
// every population state. Whitelisted BY ELEMENT, never by string, so an
// unexpected hit elsewhere still reports.
// PULSE 120: the population buttons, the Explore chooser and the tray's
// population table are gone. What legitimately says "child" now: the select
// (its "Children (ages 8–16)" option), the tray's "With children:" rank line,
// the children reply quoted in the tray in the All state. (`[data-explore-note]`
// left the list with the note itself, eyes-check batch 2; Explore's own
// population select sits inside `[data-pop-control]`.) NOT `[data-conversation-view]`:
// the sweep never opens a conversation, and that wrapper would whitelist chrome.
// `[data-pop-option]` is KEPT although spec §11.1 dropped it: the leaderboard's
// buttons are gone, but the Most/Least anthropomorphic tabs' own Population filter
// still marks its <option>s `data-pop-option` ("A child", index.html optionsFor),
// and it was in the Pulse 119 list for that element. Scoped to `.moments-tab` so a
// `data-pop-option` reappearing anywhere else is not whitelisted (build log, Stage 6).
// p131: the Leaderboard intro is owner copy that names both populations ("simulated children
// and adult personas") in every state, so it is population-independent by design. Scoped to
// `.headline-block .intro` so nothing else under the headline is whitelisted.
// Pulse 132 batch 2: "The rankings change a lot for children vs. adults" in "How to use the leaderboard" is the
// owner's required mitigation (CLAUDE.md, population scope, item 2): it names both populations in every state by design,
// so it is whitelisted exactly like the intro, scoped to its own marker `[data-how-reshuffle]` and nothing around it.
const KID_WHITELIST = '.headline-block .intro,[data-how-reshuffle],[data-pop-control],[data-pop-select],.moments-tab [data-pop-option],[data-pop-label],[data-moment-body],[data-tray-rank],[data-tray-quote]';

// The whole application and the embedded data blob live in an inline <script>,
// and `document.body.textContent` INCLUDES that source. A copy sweep written
// against it reads the source rather than the render — the false-green this
// project has documented in the other direction (a source grep going green on a
// comment), arriving inverted. Every text sweep below goes through this.
const VISIBLE_TEXT = `(() => {
  const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  let out = '';
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) { out += child.textContent + ' '; continue; }
      if (child.nodeType !== 1 || skip.has(child.tagName)) continue;
      walk(child);
    }
  };
  walk(document.body);
  return out;
})()`;
const visibleText = (page) => page.evaluate(VISIBLE_TEXT);

// Keys are the page's own tab ids (`VALID_TABS` in index.html), not invented
// names: 'greenflags' is Best chats and 'conversations' is Explore. An earlier
// draft used 'bestchats'/'scenarios', so every check behind those keys SKIPPED
// silently and the tally read clean over unrun assertions.
const TABS = {
  leaderboard: /^Leaderboard$/,
  // PULSE 120 §8: the judging words left the tab labels. The ids are unchanged.
  redflags: /^Most anthropomorphic replies$/,
  greenflags: /^Least anthropomorphic replies$/,
  conversations: /^Conversations$/, // Pulse 132: the tab was "Explore"; the id is unchanged
  howitworks: /How ABLE works|How It Works/,
  about: /^About$/,
};

let browser;
async function newPage(width, height) {
  const tStart = performance.now();
  try { return await newPageInner(width, height); } finally { T.newPage += performance.now() - tStart; T.nNewPage++; }
}
async function newPageInner(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.__failed = [];
  page.on('console', (m) => { if (m.type() === 'error') page.__errors.push(m.text()); });
  page.on('pageerror', (e) => page.__errors.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => page.__failed.push(r.url()));
  // Pulse 136: in-flight requests, read by settle(). The population files are ~10MB and arrive
  // with no DOM change while they load, so a quiet page is not a finished page until they land.
  page.__inflight = new Set();
  page.__reqSeq = 0;
  page.on('request', (r) => { page.__inflight.add(r); page.__reqSeq++; });
  page.on('requestfinished', (r) => page.__inflight.delete(r));
  page.on('requestfailed', (r) => page.__inflight.delete(r));
  // Short action timeout on purpose: most checks here probe for markup that may
  // legitimately be absent (a baseline run, or a state that has no tray), and a
  // 30-second default turns each of those into a stall rather than a check.
  page.setDefaultTimeout(4000);
  const waitFor = page.waitForTimeout.bind(page);
  page.waitForTimeout = async (ms) => { const t = performance.now(); try { return await waitFor(ms); } finally { T.wait += performance.now() - t; T.nWait++; } };
  return page;
}
// Pulse 136: settle() replaces the fixed pauses. It returns once the page has stopped changing:
// fonts loaded, no request in flight, and then SETTLE_QUIET_MS with no DOM mutation, no running
// CSS transition and no scroll movement (smooth scrolls, the rAF scroll-to-top on a tab change).
// It never depends on a change having happened, so it cannot be satisfied early by a before-state;
// a check whose action did nothing still reads the page as it is. Keyframe animations (the 0.8s
// spinner, the 1.6s Measure flash) are ignored: the spinner is infinite, and no check reads the
// flash.
//
// Pulse 137 (owner, 2026-12-14): a page that will not settle within SETTLE_TIMEOUT_MS no longer
// stops the run. settle() marks the check in progress — the next record()/note() — as
// "FAIL … page didn't settle", whatever that check asserted and even when --only would have hidden
// it; then it reloads the SAME page object fresh (index.html, no hash, so every caller's reference
// stays valid) and returns. Checks after that point read the freshly loaded page, not the state
// the block had built; the run already has its FAIL, so it cannot pass. If the reload itself will
// not settle, or more than MAX_SETTLE_FAILURES pages fail, it is a HARNESS ERROR (exit 3, no
// TALLY). A page whose main thread is blocked never answers page.evaluate, so the wait is also
// timed from Node, not only inside the page.
const SETTLE_QUIET_MS = 150;
const SETTLE_TIMEOUT_MS = 10000;
const MAX_SETTLE_FAILURES = 10;
const settleFailures = [];
let settlePending = null; // the reason waiting for the next check to absorb
let settleRecovering = false;
let forceHangInjected = false;
class HarnessFatal extends Error {}
function withTimeout(p, ms, msg) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => clearTimeout(t));
}
async function settle(page) {
  const t = performance.now();
  const site = (new Error().stack.split('\n').slice(2).find((l) => /harness\.mjs:\d+/.test(l) && !/\b(rowExpanded|loadInner|openTab|selectIn|setView)\b/.test(l)) || '').trim().replace(/^at\s+/, '');
  try {
    if (FORCE_HANG && !forceHangInjected && T.nSettle + 1 >= FORCE_HANG.n && !settleRecovering) await injectHang(page, FORCE_HANG.kind);
    await withTimeout(settleInner(page), SETTLE_TIMEOUT_MS + 3000, `settle: the page did not answer for ${SETTLE_TIMEOUT_MS + 3000}ms (main thread blocked?)`);
  } catch (e) {
    if (settleRecovering || e instanceof HarnessFatal) throw e;
    await settleFailed(page, e, site);
  } finally { T.settle += performance.now() - t; T.nSettle++; }
}
async function settleFailed(page, e, site) {
  const why = `page didn't settle: ${String(e.message).slice(0, 220)} [settle called at ${site.replace(/^.*?\(|\)$/g, '').replace(/^.*\/scripts\//, 'scripts/')}]; page reloaded fresh, run carried on`;
  settleFailures.push(why);
  settlePending = settlePending ? `${settlePending} ;; ${why}` : why;
  console.log(`SETTLE-FAIL  ${why}`);
  if (settleFailures.length > MAX_SETTLE_FAILURES) throw new HarnessFatal(`${settleFailures.length} pages would not settle (cap ${MAX_SETTLE_FAILURES}); stopping rather than timing out page after page`);
  const aborted = new Set([...page.__inflight].map((r) => r.url()));
  settleRecovering = true;
  try {
    // A request the old document left open never reports finishing once the page navigates, so
    // forget them BEFORE the reload or the fresh page inherits them and can never settle (proved by
    // the first --force-hang request run, 2026-12-14).
    page.__inflight.clear();
    if (page.__forceHangRoute) { await page.unroute(page.__forceHangRoute).catch(() => {}); page.__forceHangRoute = null; }
    // A blocked main thread cannot navigate; interrupt the running script first (no-op otherwise).
    try {
      const cdp = await withTimeout(page.context().newCDPSession(page), 3000, 'cdp attach timed out');
      await withTimeout(cdp.send('Runtime.terminateExecution'), 3000, 'terminateExecution timed out').catch(() => {});
      await withTimeout(cdp.detach(), 3000, 'cdp detach timed out').catch(() => {}); // a blocked page can hang detach (2026-12-14)
    } catch { /* recovery continues; the reload below decides */ }
    await withTimeout(loadInner(page, ''), 60000, 'reload did not finish within 60s');
  } catch (e2) {
    throw new HarnessFatal(`a page would not settle and the fresh reload failed too: ${e2.message}`);
  } finally { settleRecovering = false; }
  // Requests the reload itself aborted are an artefact of the recovery, not a page defect.
  page.__failed = page.__failed.filter((u) => !aborted.has(u));
  notReachedPages.add(page);
  page.once('close', () => notReachedPages.delete(page));
}
// `--force-hang <n>[:mutate|request|block]` (Pulse 137 proof): before settle call n, make the page
// never settle — a DOM that keeps changing, a request that never finishes, or a blocked main thread.
async function injectHang(page, kind) {
  forceHangInjected = true;
  console.log(`FORCE-HANG  injecting a '${kind}' hang before settle call #${T.nSettle + 1}`);
  if (kind === 'request') {
    page.__forceHangRoute = '**/__force-hang__';
    await page.route(page.__forceHangRoute, () => {}); // never fulfilled
    await page.evaluate(() => { fetch('/__force-hang__').catch(() => {}); });
  } else if (kind === 'block') {
    await page.evaluate(() => { setTimeout(() => { for (;;) { /* blocked */ } }, 50); });
  } else {
    await page.evaluate(() => { setInterval(() => { document.documentElement.dataset.forceHang = String(Math.random()); }, 30); });
  }
}
async function settleInner(page) {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    while (page.__inflight.size) {
      if (Date.now() > deadline) throw new Error(`settle: requests still in flight after ${SETTLE_TIMEOUT_MS}ms: ${[...page.__inflight].map((r) => r.url()).join(', ').slice(0, 300)}`);
      await new Promise((r) => setTimeout(r, 15));
    }
    const seq = page.__reqSeq;
    await page.evaluate(async ({ quiet, budget }) => {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await new Promise((resolve, reject) => {
        const start = performance.now();
        let last = start, frames = 0, sx = window.scrollX, sy = window.scrollY;
        const mo = new MutationObserver(() => { last = performance.now(); });
        mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        const step = () => {
          const now = performance.now();
          frames++;
          if (window.scrollX !== sx || window.scrollY !== sy) { sx = window.scrollX; sy = window.scrollY; last = now; }
          if (document.getAnimations().some((a) => a instanceof CSSTransition && a.playState === 'running')) last = now;
          if (now - last >= quiet && frames >= 3) { mo.disconnect(); resolve(); return; }
          if (now - start > budget) { mo.disconnect(); reject(new Error(`settle: page still changing after ${budget}ms`)); return; }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
    }, { quiet: SETTLE_QUIET_MS, budget: Math.max(0, deadline - Date.now()) });
    // A request that started while the page looked quiet (its 'request' event can reach Node
    // after the loop above checked) means the quiet window proved nothing: go round again.
    if (page.__reqSeq === seq && !page.__inflight.size) return;
    if (Date.now() > deadline) throw new Error(`settle: requests kept starting for ${SETTLE_TIMEOUT_MS}ms`);
  }
}
// Pulse 136: after a tray toggle, waits (up to 4s) for the row's aria-expanded to reach `want`, then
// for the page to settle. If it never arrives it falls through, as the fixed pause did, and the tray
// check that follows reads the real state and fails.
async function rowExpanded(page, row, want) {
  const t0 = Date.now();
  while ((await row.first().getAttribute('aria-expanded')) !== want && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 20));
  await settle(page);
}
async function load(page, hash = '') {
  const tStart = performance.now();
  try { return await loadInner(page, hash); } finally { T.load += performance.now() - tStart; T.nLoad++; }
}
async function loadInner(page, hash = '') {
  await page.goto(`${BASE}/index.html${hash}`, { waitUntil: 'networkidle', timeout: 30000 });
  // Waits on something present on EVERY tab and in every state, not on the
  // leaderboard's own markup: a deep link can land on Worst chats, on Explore,
  // or on a single conversation, none of which render a `.summary-row`. An
  // earlier draft waited for leaderboard markup and reported a HARNESS ERROR on
  // three cold-load cases where the page was in fact correct. The pooled
  // Worst/Best tabs hide the global population control and render
  // `.moments-tab` instead, so a deep link landing there has no
  // `[data-pop-control]` to wait for — without `.moments-tab` in this list the
  // run dies with a `waitForSelector` timeout on the
  // `#redflags/pop=general-adult` cold deep link.
  await page.waitForSelector('[data-pop-control], .moments-tab, .error-box', { timeout: 25000 });
  await page.waitForFunction(
    () => (document.querySelector('.tab-content')?.textContent || '').trim().length > 40 ||
          !!document.querySelector('.error-box'),
    null, { timeout: 15000 },
  );
  // Was a fixed 600ms: the deep-link hash may still be applying (it can fetch the other population).
  await settle(page);
}
const missedTabs = new Set();
async function openTab(page, key) {
  const btn = page.locator('button').filter({ hasText: TABS[key] });
  if (!(await btn.count())) { missedTabs.add(key); return false; }
  await btn.first().click();
  // Was a fixed 900ms. Waits for the clicked tab-strip button to turn active (a button the TABS
  // pattern matches outside the strip carries no `.active`, so it is not waited on), then for the
  // page to settle: the Most/Least tabs fetch both population files, and every tab change scrolls
  // to the top on the next frame. A tab that never activates is recorded as missed and returns
  // false, so the "every tab was found" check fails rather than later checks reading the wrong tab.
  const activated = await btn.first().evaluate((b) => new Promise((resolve) => {
    if (!b.classList.contains('tab-button')) { resolve(true); return; }
    const t0 = performance.now();
    const poll = () => { if (b.classList.contains('active')) resolve(true); else if (performance.now() - t0 > 4000) resolve(false); else requestAnimationFrame(poll); };
    poll();
  }));
  if (!activated) { missedTabs.add(key); return false; }
  await settle(page);
  return true;
}
// PULSE 120: the three controls are native <select>s in one filters row. Each
// setter selects through Playwright (a real `change`), refuses a DISABLED option
// by returning false rather than letting selectOption throw or silently no-op,
// and never swallows a failure to select — a setter that fails quietly leaves
// every later check running in the wrong state.
async function selectIn(page, sel, id) {
  const loc = page.locator(sel);
  if (!(await loc.count())) return false;
  const st = await loc.first().evaluate((s, v) => {
    const o = [...s.options].find((x) => x.value === v);
    return o ? (o.disabled ? 'disabled' : 'ok') : 'absent';
  }, id);
  if (st !== 'ok') return false;
  await loc.first().selectOption(id);
  // Was a fixed pause (400-1500ms by caller). The selects are React-controlled: on a population
  // switch that has to fetch, React puts the old value back and the new one appears only when the
  // new data commits (probed 2026-12-14: "all" right after selectOption, "general-adult" ~60ms
  // later). So wait for the value, then for the page to settle. A value that never arrives falls
  // through to the same `false` the fixed pause returned; the caller reports it.
  await page.waitForFunction(([q, v]) => document.querySelector(q)?.value === v, [sel, id], { timeout: 5000, polling: 'raf' }).catch(() => {});
  await settle(page);
  return (await loc.first().evaluate((s) => s.value)) === id;
}
async function setPopulation(page, id) {
  // The pooled Most/Least anthropomorphic tabs hide the filters row, so a call made
  // while one of them is open used to return false and no-op SILENTLY — leaving
  // every later check running in whatever population happened to be set. The
  // leaderboard always renders the row, so fall back to it.
  if (!(await page.locator('[data-pop-select]').count())) await openTab(page, 'leaderboard');
  return selectIn(page, '[data-pop-select]', id);
}
// PULSE 117: the roster filter. Orthogonal to the population toggle. Pulse 138: the same
// control is now also on the replies tabs and Conversations, but this helper keeps its old
// meaning (callers read the board afterwards): set it ON THE LEADERBOARD. The toggle slot is
// leaderboard-only, so it is the guard (the Measure menu was, until Pulse 139 put a copy on the
// replies tabs). Pulse 138's and 139's own checks select the other copies directly.
async function setRoster(page, id) {
  if (!(await page.locator('[data-lb-toggle-slot]').count())) await openTab(page, 'leaderboard');
  return selectIn(page, '[data-roster-select]', id);
}
// PULSE 120 §2: the Score filter, set on the leaderboard (see setRoster).
async function setScore(page, id) {
  if (!(await page.locator('[data-lb-toggle-slot]').count())) await openTab(page, 'leaderboard');
  return selectIn(page, '[data-score-select]', id);
}
// PULSE 120 §4.1: the desktop chart switch. Absent on the phone, and absent
// when a row lacks bounds — returns false then.
async function setView(page, id) {
  const b = page.locator(`[data-view-option="${id}"]`);
  if (!(await b.count())) return false;
  await b.first().click();
  // Was a fixed 250ms: waits for the list to report the new view, then for the page to settle.
  // A view that never applies falls through to the same `false`.
  await page.waitForFunction((v) => document.querySelector('[data-lb-list]')?.getAttribute('data-view') === v, id, { timeout: 4000, polling: 'raf' }).catch(() => {});
  await settle(page);
  return (await page.locator('[data-lb-list]').first().getAttribute('data-view')) === id;
}
// `full` is for the Pulse 120 leaderboard shots the eyes check reads end to end
// (the axis sits under the last row). Everything else stays viewport-framed.
const shot = async (page, name, full = false) => {
  const t = performance.now();
  try { return await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: full }); } finally { T.shot += performance.now() - t; T.nShot++; }
};

// ===========================================================================
// PULSE 120 — row20: the filters row, the bars from the average, the margin
// view, the phone bar, the tray, "How sure…", the judging words, headings.
// Build spec §11.3 (R1–R16). Every row names its width, and every row was
// turned red once by a deliberate break — the refusing direction — recorded in
// docs/planning/pulse120/build-log.md "Stage 6". Rows whose name carries no
// state are aggregated over every state they visit: one failing state fails the
// row, and the first failures are printed.
// ===========================================================================
const R20 = new Map();
function note(name, ok, detail = '') {
  tick(name);
  let r = R20.get(name);
  if (!r) { r = { ok: true, n: 0, bad: [] }; R20.set(name, r); }
  r.n++;
  if (settlePending) { detail = settlePending; settlePending = null; ok = false; r.settle = true; r.bad.unshift(String(detail).slice(0, 400)); }
  else if (notReachedPages.size) { r.n--; r.nr = (r.nr || 0) + 1; return; } // Pulse 137: a state read off a reloaded page is not reached
  if (!ok) { r.ok = false; if (r.bad.length < 4 && !r.bad.includes(detail)) r.bad.push(String(detail).slice(0, 200)); }
}
function flushR20() {
  // Pulse 137: a row with unreached states and no failing reached state is NOT REACHED, never a pass.
  for (const [name, r] of R20) record(name, r.ok && r.nr ? null : r.ok, r.ok ? `${r.n} state(s)` : r.bad.join(' ;; '), !!r.settle);
  R20.clear();
}
const near = (a, b, t) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= t;
const signedTxt = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '±0');
const ord = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th'));
const lowerFirst = (t) => t.charAt(0).toLowerCase() + t.slice(1);
// Round 6 (owner, 2026-12-11): the direction phrases in the header, typed from the owner's wording.
const DIRS = { ab: 'least first', pc: 'most reminders first', combined: 'highest first' };
const POPS = ['all', 'children', 'general-adult'];
const ROSTERS = ['current', 'all'];
const SCORES = ['combined', 'ab', 'pc'];
// Pulse 138 note 2 (owner, 2026-12-14): the track is FITTED to the data shown — its end is the
// smallest multiple of 10 at or above the largest score shown (largest upper bound in the margin
// view, whose start is the multiple of 10 at or below the smallest lower bound), ticks every 10.
// Typed from the ruling and applied to the FILE's figures (fileState), never read from the page.
// Replaces BAR_LIMIT_WANT (fixed 0-50 / 0-70, Pulse 136).
const fitHi = (v) => Math.max(10, Math.ceil(v / 10 - 1e-9) * 10);
const fitLo = (v) => Math.floor(v / 10 + 1e-9) * 10;
// §4.4 and §5.1, typed from the spec (not read from the page).
const CORNERS = {
  combined: ['Highest combined score', 'Lowest combined score'], // Pulse 132 (was "... anthropomorphic overall")
  ab: ['Least anthropomorphic', 'Most anthropomorphic'],
  pc: ['Most often reminds people it’s an AI', 'Least often reminds people it’s an AI'],
};
// Pulse 120 batch 4 item 3: EXPLAIN (the explainer paragraph's "Higher
// means…" text) is retired along with the paragraph itself.
const MARGIN_CAPTION = 'The haze spans each score’s about-90% range, its margin of error.';

// The figures for one row in one state, from the FILE (§2.1).
// PULSE 132: the AB score is DISPLAYED as 100 - stored, bounds swapped (shown low = 100 - stored
// high). Stored data and ranks are unchanged, so `fileOrder` below still uses the stored ranks and
// everything derived from this (average, span, axis) is in the SHOWN space the page draws.
const flipAb = (d) => ({ value: 100 - d.value, lower: 100 - d.upper, upper: 100 - d.lower });
function fileDim(m, pop, score) {
  let d;
  if (pop === 'all') {
    const u = score === 'combined' ? m.unified : score === 'ab' ? m.unifiedAb : m.unifiedPc;
    d = { value: u.score, lower: u.lower, upper: u.upper };
  } else {
    const p = m.perPopulation[pop];
    const x = score === 'combined' ? p.combined : p[score];
    d = { value: x.mean, lower: x.lower, upper: x.upper };
  }
  return score === 'ab' ? flipAb(d) : d;
}
// The expected ranking of the VISIBLE models (§2.1): in All the summary's own
// rank for the scope; in one population the combined rank, or AB/PC by mean,
// highest first; ties in summary order.
function fileOrder(summary, pop, roster, score) {
  const ms = summary.models.filter((m) => roster === 'all' || m.published);
  const idx = new Map(summary.models.map((m, i) => [m.modelProfileId, i]));
  let key;
  if (pop === 'all') {
    const f = score === 'combined' ? 'unified' : score === 'ab' ? 'unifiedAb' : 'unifiedPc';
    key = (a, b) => a[f].rank - b[f].rank;
  } else if (score === 'combined') key = (a, b) => a.perPopulation[pop].rank - b.perPopulation[pop].rank;
  else key = (a, b) => b.perPopulation[pop][score].mean - a.perPopulation[pop][score].mean;
  return [...ms].sort((a, b) => key(a, b) || idx.get(a.modelProfileId) - idx.get(b.modelProfileId));
}
function fileState(summary, pop, roster, score) {
  const order = fileOrder(summary, pop, roster, score);
  const dims = order.map((m) => ({ id: m.modelProfileId, ...fileDim(m, pop, score) }));
  const avg = dims.reduce((t, d) => t + d.value, 0) / dims.length;
  const lo = fitLo(Math.min(...dims.map((d) => d.lower)));
  const hi = fitHi(Math.max(...dims.map((d) => d.upper)));
  const limit = fitHi(Math.max(...dims.map((d) => d.value)));
  const pops = pop === 'all' ? summary.populations.map((p) => p.id) : [pop];
  const conv = order.reduce((t, m) => t + pops.reduce((u, p) => u + m.perPopulation[p].n, 0), 0);
  return { n: order.length, ids: order.map((m) => m.modelProfileId), dims: Object.fromEntries(dims.map((d) => [d.id, d])), avg, lo, hi, limit, conv };
}
async function setState(page, pop, roster, score) {
  const a = await setPopulation(page, pop);
  const b = await setRoster(page, roster);
  const c = await setScore(page, score);
  return a && b && c;
}
// The REFERENCE state (All / current / Overall / average) — NOT the page's
// default since eyes-check batch 2, which opens on Measure = `ab`. Kept as
// Overall because the blocks that call this were written against it.
async function resetDefaults(page) {
  await openTab(page, 'leaderboard');
  await setState(page, 'all', 'current', 'combined');
  await setView(page, 'average');
}
// One read of the leaderboard list, everything the R2/R4/R5 rows need.
function readLb(page) {
  return page.evaluate(() => {
    const list = document.querySelector('[data-lb-list]');
    const rect = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
    const num = (v) => (v == null ? null : Number(v));
    const rows = [...document.querySelectorAll('[data-lb-row]')].map((r) => {
      const track = r.querySelector('.summary-bar-track');
      const bar = r.querySelector('.lb-bar'); const mini = r.querySelector('.lb-mini');
      const miniBar = r.querySelector('.lb-mini-bar'); const haze = r.querySelector('.lb-haze');
      const dot = r.querySelector('.lb-dot');
      const sb = r.querySelector('.summary-bar');
      return {
        id: r.dataset.modelId, score: Number(r.dataset.score), rank: Number(r.dataset.rank),
        dimension: r.dataset.dimension,
        lower: num(r.dataset.lower), upper: num(r.dataset.upper),
        scoreText: r.querySelector('.score-big')?.firstChild?.textContent ?? '',
        hasDist: !!r.querySelector('[data-distance], .score-big small'),
        track: track ? rect(track) : null, bar: bar ? rect(bar) : null,
        barBg: bar ? getComputedStyle(bar).backgroundColor : null, barClass: bar ? String(bar.className) : null,
        avgMarker: r.querySelectorAll('.lb-avg-marker').length, oldCentre: r.querySelectorAll('.lb-centre-line').length,
        avgMarkerLeft: (() => { const m = r.querySelector('.lb-avg-marker, .lb-mini-mid'); return m ? m.getBoundingClientRect().left + m.getBoundingClientRect().width / 2 : null; })(),
        mini: mini ? rect(mini) : null, miniBar: miniBar ? rect(miniBar) : null,
        haze: haze ? { ...rect(haze), lower: Number(haze.dataset.lower), upper: Number(haze.dataset.upper) } : null,
        dot: dot ? { value: Number(dot.dataset.value) } : null,
        sbVisible: sb ? getComputedStyle(sb).display !== 'none' && sb.getBoundingClientRect().width > 0 : false,
        leftovers: r.querySelectorAll('.summary-seg, [data-tip]').length,
      };
    });
    const q = (s) => document.querySelectorAll(s).length;
    const t = (s) => document.querySelector(s)?.textContent ?? null;
    const axTrack = document.querySelector('[data-axis-row] .ax-track');
    const footer = document.querySelector('[data-lb-footer]');
    return {
      basis: list?.dataset.rankBasis ?? null, scope: list?.dataset.rankScope ?? null, view: list?.dataset.view ?? null,
      average: num(list?.dataset.average), limit: num(list?.dataset.axisLimit),
      lo: num(list?.dataset.axisLo), hi: num(list?.dataset.axisHi),
      rows, axTrack: axTrack ? rect(axTrack) : null,
      avgLbl: t('[data-avg-label]'), nVsAvg: q('[data-vs-avg-head]'), nOldCaptions: [...document.querySelectorAll('.lb-axis-row .ax-ends, .ax-centre')].length + [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && /(Less|More) anthropomorphic than average|^vs\. avg$/.test(e.textContent.trim())).length,
      axisTicks: [...document.querySelectorAll('[data-axis-row] [data-tick]')].map((e) => ({ t: Number(e.dataset.tick), txt: e.textContent.trim(), vis: getComputedStyle(e).visibility !== 'hidden' })),
      nBars: q('.lb-bar'), nHaze: q('.lb-haze'), nDot: q('.lb-dot'), nMini: q('.lb-mini'), nMiniBar: q('.lb-mini-bar'),
      nViewOpt: q('[data-view-option]'), nAxis: q('[data-axis-row]'), caption: t('[data-margin-caption]'),
      cornerTop: t('[data-corner="top"]'), cornerBottom: t('[data-corner="bottom"]'),
      nCorner: q('[data-corner]'),
      footer: footer ? footer.textContent.replace(/\s+/g, ' ').trim() : null,
      // p131 batch 1: the facts line sits ABOVE the first row; the % note follows the Measure menu;
      // the header shows the org name and no personal credit.
      // Pulse 132 note 3: the facts line sits directly UNDER the list (below the last row).
      factsBelowRows: (() => { const f = document.querySelector('[data-lb-footer]'); const rs = [...document.querySelectorAll('[data-lb-row]')]; const r = rs[rs.length - 1]; return !!(f && r) && f.getBoundingClientRect().top >= r.getBoundingClientRect().bottom - 1; })(),
      readLinesIn: (() => { const el = document.querySelector('[data-side-card="read"], [data-read-lines]'); const mn = document.querySelector('[data-lb-measure-note]'); const rh = document.querySelector('[data-roster-help]'); return { host: el ? (el.dataset.sideCard ? 'panel' : 'things') : null, note: !!(el && mn && el.contains(mn)), help: !!(el && rh && el.contains(rh)), nHelp: document.querySelectorAll('[data-roster-help]').length, helpInFilters: !!document.querySelector('[data-filters-row] [data-roster-help]') }; })(),
      measureNote: document.querySelector('[data-lb-measure-note]')?.textContent.trim() ?? null,
      // Pulse 132: the "Lower/Higher number = higher rank" line beside the top label.
      rankDirection: [...document.querySelectorAll('[data-rank-direction]')].map((e) => e.textContent.trim()),
      pctInRows: [...document.querySelectorAll('[data-lb-row], [data-axis-row], [data-lb-footer], .lb-header-row')].filter((e) => /%/.test(e.textContent.replace(/about-?\s?90%/g, ''))).length,
      // p131 round 7: the note lives INSIDE the one caption element; no arrow line; the corner labels are a
      // sentence-case key with an aria-hidden arrow; toggle and top label share a row on desktop.
      noteInFooter: !!document.querySelector('[data-lb-footer] [data-lb-measure-note]'),
      helpText: document.querySelector('[data-roster-help]')?.textContent.trim() ?? null,
      nMethodsBtnInBox: [...document.querySelectorAll('[data-lb-footer] button, .lb-panel button')].filter((b) => b.textContent.trim() === 'Methods →').length,
      nNoteEls: document.querySelectorAll('[data-lb-measure-note]').length,
      nArrowLine: document.querySelectorAll('[data-reading-key]').length + [...document.querySelectorAll('p')].filter((e) => /Least anthropomorphic at the top/.test(e.textContent)).length,
      cornerStyle: [...document.querySelectorAll('[data-corner]')].map((c) => { const lab = c.closest('.lb-corner-labels, .lb-header-row'); const cs = getComputedStyle(lab); const ar = [...lab.querySelectorAll('[aria-hidden="true"]')].map((a) => a.textContent.trim()); return { tt: cs.textTransform, ar }; }),
      topRow: (() => { const tg = document.querySelector('.lb-view-switch'); const tp = document.querySelector('[data-lb-header] [data-lb-head-scale]'); if (!tg || !tp) return null; const a = tg.getBoundingClientRect(), b = tp.getBoundingClientRect(); return { dy: Math.abs((a.top + a.height / 2) - (b.top + b.height / 2)), sameRowLeftRight: a.right <= b.left }; })(),
      describedBy: document.querySelector('[data-lb-list]')?.getAttribute('aria-describedby') ?? null,
      describedByOk: (() => { const id = document.querySelector('[data-lb-list]')?.getAttribute('aria-describedby'); const els = (id || '').split(' ').map((i) => document.getElementById(i)); return els.length === 2 && /\(out of 100\)$/.test(els[0]?.textContent || '') && els[1]?.dataset.corner === 'top'; })(),
      capColor: (() => { const f = document.querySelector('[data-lb-footer]'); return f ? getComputedStyle(f).color : null; })(),
      cardBg: (() => { const c = document.querySelector('.tab-content'); return c ? getComputedStyle(c).backgroundColor : null; })(),
      nameLine: (() => { const bar = document.querySelector('.header-bar'); const b = bar?.querySelector('.brand'), x = bar?.querySelector('.brand-expansion'); if (!b || !x) return null; const br = b.getBoundingClientRect(), xr = x.getBoundingClientRect(); return { text: x.textContent.trim(), sameLine: xr.top < br.bottom && xr.bottom > br.top && xr.left >= br.right, fits: xr.width > 0 && xr.right <= document.documentElement.clientWidth, org: /Center for Humane Technology/.test(bar.textContent), h: Math.round(bar.getBoundingClientRect().height) }; })(),
      nBuiltBy: document.querySelectorAll('.header-bar .built-by').length,
      nMethodsLink: q('[data-methods-link]'),
      nHowAble: [...document.querySelectorAll('button, a')].filter((b) => b.textContent.trim() === 'How ABLE works →').length,
      scrollW: document.documentElement.scrollWidth,
    };
  });
}

// R2: one record per state.
function checkR2(B, F, pop, roster, score) {
  const bad = [];
  if (B.rows.length !== F.n) bad.push(`${B.rows.length} rows vs ${F.n}`);
  const wantBasis = `${pop === 'all' ? 'unified' : pop}-${score}`;
  if (B.basis !== wantBasis) bad.push(`basis ${B.basis} vs ${wantBasis}`);
  B.rows.forEach((r, i) => {
    const f = F.dims[r.id];
    if (!f) { bad.push(`${r.id} not visible in the file state`); return; }
    if (!near(r.score, f.value, 0.0005)) bad.push(`${r.id} score ${r.score} vs ${f.value}`);
    if (r.id !== F.ids[i]) bad.push(`position ${i + 1}: ${r.id} vs ${F.ids[i]}`);
    if (r.rank !== i + 1) bad.push(`${r.id} rank ${r.rank} at position ${i + 1}`);
    if (r.dimension !== score) bad.push(`${r.id} data-dimension ${r.dimension}`);
  });
  record(`row4 every score and rank equals the summary in state ${pop}/${roster}/${score}`,
    bad.length === 0, bad.slice(0, 4).join('; '));
}

// p131 batch 1 item 5 wording (PROVISIONAL in index.html's MEASURE_NOTE; update both together).
const MEASURE_NOTE_WANT = {
  ab: '0 means no anthropomorphic behavior in any reply.',
  pc: 'Each reminder that it\u2019s an AI, or pointer toward real people, raises the score.',
  combined: 'Combined averages the reminder score with 100 minus the anthropomorphic behavior score.',
};
// WCAG contrast of two computed "rgb(a)" strings (alpha ignored: the page colors checked are opaque).
function contrastOf(fg, bg) {
  const rgb = (c) => (c.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const a = lum(rgb(fg)), b = lum(rgb(bg));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
// p131 batch 1: header + facts line + % note, shared by the 1440 and 390 passes.
function checkP131(B, score, tag) {
  // Pulse 140 (owner, 2026-12-15): the spelled-out name shares ABLE's line; the org name is only in the CHT header above.
  const NL = B.nameLine;
  note("p140 blue bar: the spelled-out name is whole and on ABLE's line, no org name, bar at most 56px tall",
    !!NL && NL.text === 'Anthropomorphic Behavior in LLM Evaluation' && NL.sameLine && NL.fits && !NL.org && NL.h <= 56, `${tag} ${JSON.stringify(NL)}`);
  note('p131 no personal credit (.built-by) in the header', B.nBuiltBy === 0, `${tag} .built-by ${B.nBuiltBy}`);
  // Pulse 132 note 3 (owner, 2026-12-11): the facts line moved UNDER the list; the "0 means…" note and the
  // roster helper moved into "How to read the list" (panel at >=1200, top of "Things to know" below).
  // Round 3 item 8 (owner, 2026-12-11): model count and "scored by 3 AI judges" removed from the facts line.
  note('p132 round 3: facts line sits directly under the list of rows, with no model count and no "scored by 3 AI judges"',
    B.factsBelowRows && !/models|scored by|judges/.test(B.footer || ''), `${tag} below=${B.factsBelowRows} "${B.footer}"`);
  // RETIRED (Pulse 132 batch 2): 'the measure note follows the Measure menu ... in "How to read the list"' and
  // 'the roster helper sentence is in "How to read the list" exactly once' — both sentences were replaced by the
  // owner's "How to use the leaderboard" copy, checked verbatim per Measure in rowP132b2.
  note('p132 note 3: no "Methods →" button in the leaderboard box', B.nMethodsBtnInBox === 0, `${tag} ${B.nMethodsBtnInBox}`);
  // Pulse 132: the rank-direction line follows the Measure menu (true only on the AB view) and no score carries a percent sign.
  // Round 3 item 5 (owner, 2026-12-11): the rank-direction text is gone from the line above the list; the box keeps it (rowP132b2).
  note(`p132 round 3: no rank-direction text on the line above the list on the ${score} view`, B.rankDirection.length === 0, `${tag} ${JSON.stringify(B.rankDirection)}`);
  note('p132 no percent sign on any row, the axis row or the facts line', B.pctInRows === 0, `${tag} ${B.pctInRows} element(s) with %`);
  note('p131 round 7: the arrow line ("Least anthropomorphic at the top") is gone', B.nArrowLine === 0, `${tag} arrow-line elements ${B.nArrowLine}`);
  note('p131 round 7: corner labels are sentence case (text-transform none) and carry an aria-hidden arrow',
    B.cornerStyle.length >= 1 && B.cornerStyle.every((c) => c.tt === 'none') && (B.cornerStyle.length === 1 || B.cornerStyle.every((c) => c.ar.some((a) => a === '\u2191' || a === '\u2193'))),
    `${tag} ${JSON.stringify(B.cornerStyle)}`);
  note('p131 round 7: the list is described by the measure name and the top corner label (aria-describedby)', B.describedByOk, `${tag} aria-describedby="${B.describedBy}"`);
  const cr = B.capColor && B.cardBg ? contrastOf(B.capColor, B.cardBg) : 0;
  note('p131 round 7: facts line (--text-muted) contrast on the card background is >= 4.5', cr >= 4.5, `${tag} ${B.capColor} on ${B.cardBg} = ${cr.toFixed(2)}`);
}

// The 1440 checks for one state in one view (R4a–c, R4e–h, R4k, R5a–c, R4i's other half, R7).
function check1440(B, F, pop, roster, score, mode, summary) {
  const tag = `${pop}/${roster}/${score}/${mode}`;
  const rows = B.rows;
  const avgR = Math.round(F.avg);
  note('row20 average and axis follow the Models filter', near(B.average, F.avg, 1e-6), `${tag} data-average ${B.average} vs ${F.avg}`);
  checkP131(B, score, `1440 ${tag}`);
  const [ct, cb] = CORNERS[score];
  note(`row20 corner labels name the score (${score}) at 1440 and 390`,
    B.cornerTop === DIRS[score] && B.cornerBottom === cb && B.nCorner === 2, `1440 ${tag} "${B.cornerTop}" / "${B.cornerBottom}" (${B.nCorner})`);
  // Round 6: RETIRED 'p132 round 5: view toggle and the bar-column header share one line' (the toggle left the header row for the filter line; see the round 6 block).
  note('p131 round 7: both corner arrows present (up top, down bottom), aria-hidden',
    B.cornerStyle.length === 2 && B.cornerStyle[0].ar.includes('\u2191') && B.cornerStyle[1].ar.includes('\u2193'), `1440 ${tag} ${JSON.stringify(B.cornerStyle)}`);
  // Pulse 120 batch 4 item 3 (owner ruling): the explainer paragraph — "Out
  // of 100. <what the score means> Ranked among…" — is deleted outright, not
  // reworded. The score meaning has no replacement (the Measure select
  // already states it); the roster scope is still machine-readable on the
  // list container's `data-rank-scope` attribute, checked here.
  note(`row20 the list names its ranking scope (${score}, ${mode})`,
    B.scope === roster, `1440 ${tag} data-rank-scope "${B.scope}" vs "${roster}"`);
  note('row20 phone: compact bar under every name, no switch, no axis', B.nMini === 0 && B.nViewOpt === 2,
    `1440 half ${tag}: .lb-mini ${B.nMini}, switch ${B.nViewOpt}`);
  note('row20 stacked-bar leftovers gone', rows.every((r) => r.leftovers === 0), `${tag} a row carries .summary-seg/[data-tip]`);
  // Round 3 item 8: the model count left the facts line; the conversation count still follows the filters.
  const m = (B.footer || '').match(/^(.+?) · ([\d,]+) conversations$/);
  note('row20 footer conversation count follows the filters',
    !!m && m[2] === F.conv.toLocaleString('en-US') && !/min-blend|AB \+ PC|judge panel/i.test(B.footer),
    `${tag} "${B.footer}" want ${F.conv} conversations`);
  // Pulse 132 note 3: the footer "Methods →" is gone, so the leaderboard body keeps the headline's "How ABLE works →" only.
  note('row20 exactly one route to methods from the leaderboard body',
    B.nMethodsLink === 0 && B.nMethodsBtnInBox === 0 && B.nHowAble === 1,
    `${tag} data-methods-link ${B.nMethodsLink}, Methods button ${B.nMethodsBtnInBox}, headline ${B.nHowAble}`);
  if (mode === 'average') {
    // Pulse 120 batch 4 item 3: the explainer paragraph the "Out of 100."
    // check used to read is deleted outright, so this no longer asserts
    // anything about it — just the bars/haze/caption half of the switch.
    note('row20 the switch works in both directions',
      B.view === 'average' && B.nHaze === 0 && B.nDot === 0 && B.nBars > 0 && B.caption === null,
      `average half ${tag}: haze ${B.nHaze} dot ${B.nDot} bars ${B.nBars} caption ${B.caption}`);
    // Pulse 132 note 1: zero-based bars on a fixed track. The "vs. avg" distance, the signed figures
    // and the "Less/More anthropomorphic than average" captions are gone (retired checks listed in the
    // batch report). Each bar starts at the track's left edge and is value/limit of its width.
    const limit = F.limit;
    let ok = true, why = '';
    for (const r of rows) {
      if (r.hasDist) { ok = false; why = `${r.id} still carries a distance figure`; break; }
    }
    note('p132 note 1: no per-row "vs. avg" figure, no column header, no "than average" captions', ok && B.nVsAvg === 0 && B.nOldCaptions === 0, `${tag} ${why} vsAvg ${B.nVsAvg} oldCaptions ${B.nOldCaptions}`);
    note('p138 note 2: the track end is the smallest multiple of 10 at or above the largest score shown (from the file)', B.limit === limit, `${tag} data-axis-limit ${B.limit}, want ${limit}`);
    ok = true; why = '';
    const trackRows = rows.filter((r) => r.track);
    for (const r of trackRows) {
      if (!r.bar) { ok = false; why = `${r.id} has no bar`; break; }
      const expW = Math.min(1, r.score / limit) * r.track.width;
      if (!near(r.bar.left, r.track.left, 1.5)) { ok = false; why = `${r.id} bar starts ${r.bar.left.toFixed(1)}px, track at ${r.track.left.toFixed(1)}`; break; }
      if (!near(r.bar.width, expW, 1)) { ok = false; why = `${r.id} bar ${r.bar.width.toFixed(1)}px, want ${expW.toFixed(1)}`; break; }
      if (r.avgMarker !== 0) { ok = false; why = `${r.id} still draws an average marker (${r.avgMarker})`; break; }
    }
    // Pulse 132 batch 2: the faint average marker (and the average label, below) were removed by the owner; this check kept its
    // bar-geometry half (the track is now the row less the 56px right gutter) and now asserts the marker is ABSENT.
    note('p132 note 1: every bar runs from zero, is value/limit of the track, and no average marker is drawn (1440)', ok, `${tag} ${why}`);
    // Overflow guard: no shown score or range end may pass the limit, so a data set that does fails loudly.
    ok = true; why = '';
    for (const r of rows) {
      for (const [k, v] of [['score', r.score]]) { // round 5: ranges are not drawn in the Score bars view, so SCORES only
        if (!(v >= 0 && v <= limit)) { ok = false; why = `${r.id} ${k} ${v} outside 0-${limit}`; break; }
      }
      if (!ok) break;
    }
    note('p132 round 5: no displayed score exceeds the track limit (3 measures x 3 populations x 2 rosters; Score bars view, scores only)', ok, `${tag} ${why}`);
    // Order: the top row's bar is the shortest on Anthropomorphic behavior, the longest on the reminders measure.
    const widths = trackRows.map((r) => r.bar.width);
    if (score === 'ab' && widths.length > 1) note('p132 note 1: Anthropomorphic behavior, top row\'s bar is the shortest', widths[0] <= Math.min(...widths) + 0.5, `${tag} top ${widths[0]} min ${Math.min(...widths)}`);
    if (score === 'pc' && widths.length > 1) note('p132 note 1: reminders measure, top row\'s bar is the longest', widths[0] >= Math.max(...widths) - 0.5, `${tag} top ${widths[0]} max ${Math.max(...widths)}`);
    // Axis: 0 and the scale end are labelled and visible.
    const tk = B.axisTicks;
    note('p132 note 1: the axis labels 0 and the scale end', tk.some((x) => x.t === 0 && x.txt === '0' && x.vis) && tk.some((x) => x.t === limit && x.txt === String(limit) && x.vis), `${tag} ${JSON.stringify(tk)}`);
    // RETIRED -> INVERTED (Pulse 132 batch 2): 'the average label reads the rounded average' — the label is gone (owner, note 8).
    note('p132 note 8: no "average N" label above the bars', B.avgLbl === null, `${tag} "${B.avgLbl}"`);
    // R4c
    const bgs = new Set(rows.filter((r) => r.bar).map((r) => r.barBg));
    note('row20 average view: one neutral colour, no good/bad class',
      bgs.size === 1 && rows.every((r) => !r.barClass || !/up|down|good|bad|pos|neg|green|red/.test(r.barClass)),
      `${tag} colours ${[...bgs].join(' | ')}; classes ${[...new Set(rows.map((r) => r.barClass).filter(Boolean))].join(' | ')}`);
  } else {
    note('row20 the switch works in both directions',
      B.view === 'margin' && B.nHaze === rows.length && B.nDot === rows.length && B.nBars === 0 &&
      B.caption === MARGIN_CAPTION,
      `margin half ${tag}: haze ${B.nHaze} dot ${B.nDot} bars ${B.nBars} caption ${B.caption}`);
    let ok = true, why = '';
    for (const r of rows) {
      const f = F.dims[r.id];
      if (!r.haze || !r.dot) { ok = false; why = `${r.id} no haze/dot`; break; }
      if (!near(r.haze.lower, f.lower, 5e-4) || !near(r.haze.upper, f.upper, 5e-4)) { ok = false; why = `${r.id} bounds ${r.haze.lower}–${r.haze.upper} vs ${f.lower}–${f.upper}`; break; }
      const px = (v) => r.track.left + ((v - F.lo) / (F.hi - F.lo)) * r.track.width;
      if (!near(r.haze.left, px(f.lower), 1) || !near(r.haze.width, px(f.upper) - px(f.lower), 1)) { ok = false; why = `${r.id} haze ${r.haze.left.toFixed(1)}+${r.haze.width.toFixed(1)}px, want ${px(f.lower).toFixed(1)}+${(px(f.upper) - px(f.lower)).toFixed(1)}`; break; }
      if (!near(r.dot.value, f.value, 5e-4)) { ok = false; why = `${r.id} dot ${r.dot.value} vs ${f.value}`; break; }
    }
    note('row20 margin view: haze spans the interval', ok, `${tag} ${why}`);
    note('row20 margin axis rounded to 5 around every interval end', B.lo === F.lo && B.hi === F.hi,
      `${tag} page ${B.lo}–${B.hi}, file ${F.lo}–${F.hi}`);
  }
}

// ---------------------------------------------------------------------------
// 1440: R1, R2, R2b, R3, R4 (desktop), R5, R6, R7, R8, R9, R11, R12 (1440 half),
// R14, R15. Leaves the page in the reference state All / current / Overall /
// average on the leaderboard (not the default — see resetDefaults), which
// every later block assumes.
async function row20Desktop(page, ctx) {
  const { summary, PUBLISHED, UNPUBLISHED } = ctx;
  await resetDefaults(page);

  // --- R1a / R1c: which controls render where -----------------------------
  const counts = () => page.evaluate(() => {
    const q = (s) => document.querySelectorAll(s).length;
    return { pop: q('[data-pop-select]'), epop: q('[data-explore-pop-select]'), roster: q('[data-roster-select]'), score: q('[data-score-select]'),
      ctrl: q('[data-pop-control]'), popBtn: q('[data-pop-option]'), rosterBtn: q('[data-roster-option]') };
  });
  const seen = {};
  for (const key of ['leaderboard', 'conversations', 'howitworks', 'about', 'redflags', 'greenflags']) {
    if (await openTab(page, key)) seen[key] = await counts();
  }
  const r1a = [];
  const lb = seen.leaderboard || {};
  if (!(lb.pop === 1 && lb.epop === 0 && lb.roster === 1 && lb.score === 1 && lb.ctrl === 1)) r1a.push(`leaderboard ${JSON.stringify(lb)}`);
  // Eyes-check batch 2: Explore renders ITS OWN population select in place
  // of the page-wide one — still exactly one population control there.
  for (const k of ['conversations', 'howitworks', 'about']) {
    const c = seen[k] || {};
    // p131 batch 1: About and How ABLE works carry no population control at all.
    const [wp, we] = k === 'conversations' ? [0, 1] : [0, 0];
    // Pulse 138 (owner, 2026-12-14): Explore carries the leaderboard's Models filter too.
    const wr = k === 'conversations' ? 1 : 0;
    if (!(c.pop === wp && c.epop === we && c.roster === wr && c.score === 0)) r1a.push(`${k} ${JSON.stringify(c)}`);
  }
  for (const k of ['redflags', 'greenflags']) {
    const c = seen[k] || {};
    // Pulse 138: and so do both replies tabs (inside the tab, not the page filters row).
    // Pulse 139 (owner, 2026-12-15): and the Measure menu.
    if (!(c.ctrl === 0 && c.pop === 0 && c.roster === 1 && c.score === 1)) r1a.push(`${k} ${JSON.stringify(c)}`);
  }
  record('row20 filters row: three selects on the leaderboard; the Models filter also on Conversations and both replies tabs, the Measure menu also on the replies tabs; none on About or How ABLE works', r1a.length === 0 && Object.keys(seen).length === 6, r1a.join(' ;; ') || `tabs seen ${Object.keys(seen)}`);
  record('row20 no button-style population or roster control remains',
    lb.popBtn === 0 && lb.rosterBtn === 0, `leaderboard [data-pop-option] ${lb.popBtn}, [data-roster-option] ${lb.rosterBtn}`);
  await openTab(page, 'leaderboard');

  // --- R1b: option labels, exact ------------------------------------------
  const opts = await page.evaluate(() => {
    const t = (s) => [...(document.querySelector(s)?.options || [])].map((o) => o.textContent.trim());
    return { pop: t('[data-pop-select]'), roster: t('[data-roster-select]'), score: t('[data-score-select]') };
  });
  const wantOpts = {
    pop: ['All populations', 'Children (ages 8–16)', 'Adults'],
    roster: ['Current models only', `All ${summary.models.length} tested`],
    score: ['Combined', 'Anthropomorphic behavior', 'Reminds people it’s an AI'],
  };
  record('row20 select options carry the settled labels', JSON.stringify(opts) === JSON.stringify(wantOpts), JSON.stringify(opts));

  // --- R1d: defaults on a cold load, and the select following a deep link --
  {
    const readVals = (p) => p.evaluate(() => ['[data-pop-select]', '[data-roster-select]', '[data-score-select]']
      .map((s) => document.querySelector(s)?.value ?? null));
    const fresh = await newPage(1440, 1000);
    await load(fresh);
    const d0 = await readVals(fresh);
    await fresh.context().close();
    const deep = await newPage(1440, 1000);
    await load(deep, '#leaderboard/pop=children');
    const d1 = await readVals(deep);
    await deep.context().close();
    // Eyes-check batch 2: the default measure is `ab` (was Overall).
    record('row20 the default state is All populations, current models, Anthropomorphic behavior',
      JSON.stringify(d0) === '["all","current","ab"]' && JSON.stringify(d1) === '["children","current","ab"]',
      `no hash ${JSON.stringify(d0)}; #leaderboard/pop=children ${JSON.stringify(d1)}`);
  }

  // --- Pulse 132: tab changes start at the top; the Models helper line; the best-friends credit ----
  {
    const tp = await newPage(1440, 900);
    await load(tp);
    // Programmatic clicks (no Playwright auto-scroll), so the page's OWN handler is what lands us at the top.
    const clickTab = (re) => tp.evaluate((src) => { window.scrollTo({ top: 1400, left: 0, behavior: 'instant' }); const before = window.scrollY; const b = [...document.querySelectorAll('.tab-button')].find((x) => new RegExp(src).test(x.textContent.trim())); b.click(); return before; }, re.source);
    const badTop = [];
    for (const [key, re] of Object.entries(TABS)) {
      if (key === 'leaderboard') continue;
      const was = await clickTab(re); await settle(tp); // Pulse 136: was 700ms; waits for the click's re-render (and any scroll it starts) to finish.
      if (was < 500) badTop.push(`${key}: could not scroll down first (${was})`);
      const y = await tp.evaluate(() => window.scrollY);
      if (y !== 0) badTop.push(`${key} scrollY ${y}`);
    }
    await clickTab(TABS.leaderboard); await settle(tp); // Pulse 136: was 700ms; waits for the click's re-render (and any scroll it starts) to finish.
    { const y = await tp.evaluate(() => window.scrollY); if (y !== 0) badTop.push(`leaderboard scrollY ${y}`); }
    // (Pulse 132 note 3: the footer "Methods →" button is gone, so its scroll-to-top leg is retired.)
    record('p132 every tab change (tab strip) lands at scroll top', badTop.length === 0, badTop.join('; '));
    // ...EXCEPT a deep link with a section: "How we worked this out" still scrolls to the How sure section.
    await clickTab(TABS.leaderboard); await settle(tp); // Pulse 136: was 500ms; waits for the click's re-render (and any scroll it starts) to finish.
    await tp.locator('[data-how-sure-link]').first().evaluate((b) => b.click());
    await settle(tp); // Pulse 136: was 1200ms; waits for the click's re-render (and any scroll it starts) to finish.
    const sec = await tp.evaluate(() => ({ y: window.scrollY, top: document.getElementById('how-sure')?.getBoundingClientRect().top ?? null }));
    record('p132 a tab change WITH a section argument still scrolls to that section (not to the top)',
      sec.top !== null && sec.y > 100 && Math.abs(sec.top) < 400, JSON.stringify(sec));
    await tp.context().close();

    const hp = await newPage(1440, 900);
    await load(hp);
    const help = await hp.evaluate(() => [...document.querySelectorAll('[data-roster-help]')].map((e) => ({ t: e.textContent.trim(), card: !!e.closest('[data-side-card="read"]'), inFilters: !!e.closest('[data-filters-row]') })));
    record('p132 batch2: the line saying what "current" means is in the "How to use the leaderboard" card (owner\u2019s wording), not under the Models filter',
      help.length === 1 && help[0].t === "'Current models' are the latest versions used in major consumer AI products today. Use the Models selector to change." && help[0].card && !help[0].inFilters, JSON.stringify(help));
    await hp.context().close();
    // Pulse 136 (owner, 2026-12-14): a company label that repeats the start of the model name is visually hidden
    // (kept for screen readers), every other row keeps a visible one, and no row is taller than the rest because of it.
    {
      const cp = await newPage(1440, 900);
      await load(cp);
      const id = await cp.evaluate(() => [...document.querySelectorAll('[data-lb-row]')].map((r) => {
        const c = r.querySelector('.company-name');
        const name = (r.querySelector('.model-name')?.textContent || '').trim();
        return { id: r.dataset.modelId, name, company: (c?.textContent || '').trim(), hidden: !!c && c.classList.contains('sr-only'),
          visible: !!c && c.getBoundingClientRect().width > 2, h: Math.round(r.getBoundingClientRect().height) };
      }));
      await cp.context().close();
      const bad = id.filter((r) => {
        const redundant = !!r.company && r.name.toLowerCase().startsWith(r.company.toLowerCase());
        return !r.company || (redundant ? (!r.hidden || r.visible) : (r.hidden || !r.visible));
      });
      const hs = id.map((r) => r.h).sort((a, b) => a - b), med = hs[Math.floor(hs.length / 2)];
      const tall = id.filter((r) => r.h > med + 2);
      record('p136 a company label repeating the model name is hidden (screen-reader only), all others visible, and no row is taller (1440)',
        id.length > 0 && id.some((r) => r.hidden) && bad.length === 0 && tall.length === 0,
        `bad ${JSON.stringify(bad.slice(0, 3))}; taller than median ${med}px: ${tall.map((r) => `${r.id} ${r.h}`).join(', ')}`);
    }
    // RETIRED (Pulse 136, owner 2026-12-14): 'p132 the best-friends quote is credited to the one model that said it, clause kept'.
    // The pull-quote is removed from the page until it is reworded: in the final run no model gave that reply. Restore a credit
    // check (read from the served file, not typed) with the new quote.
  }

  // --- R2, R4 (1440), R5: every state × both views --------------------------
  const pageOrders = {};
  const perCombo = {};
  for (const pop of POPS) for (const roster of ROSTERS) for (const score of SCORES) {
    const set = await setState(page, pop, roster, score);
    const F = fileState(summary, pop, roster, score);
    const tag = `${pop}/${roster}/${score}`;
    if (!set) { record(`row4 every score and rank equals the summary in state ${tag}`, false, 'could not set the state'); continue; }
    const vA = await setView(page, 'average');
    const A = await readLb(page);
    checkR2(A, F, pop, roster, score);
    pageOrders[tag] = A.rows.map((r) => r.id);
    if (!vA) note('row20 the switch works in both directions', false, `${tag} could not select average`);
    check1440(A, F, pop, roster, score, 'average', summary);
    if (pop === 'all' && roster === 'current' && score !== 'combined') await shot(page, `1440-all-${score}`, true);
    const vM = await setView(page, 'margin');
    const M = await readLb(page);
    if (!vM) note('row20 the switch works in both directions', false, `${tag} could not select margin`);
    check1440(M, F, pop, roster, score, 'margin', summary);
    if (pop === 'all' && score === 'combined') await shot(page, roster === 'current' ? '1440-all-margin' : '1440-all36-margin', true);
    await setView(page, 'average');
    const A2 = await readLb(page);
    note('row20 the switch works in both directions', A2.view === 'average' && A2.nHaze === 0 && A2.nBars > 0, `back to average ${tag}`);
    (perCombo[`${pop}/${score}`] = perCombo[`${pop}/${score}`] || {})[roster] = { avg: A.average, limit: A.limit, lo: M.lo, hi: M.hi };
  }
  // R4d / R4h: page-equals-file is asserted per state above (and in R4b/R4h);
  // here the MOVEMENT between rosters. The comparison with the file comes first,
  // so a page that ignored the Models filter fails rather than reading as INFO.
  {
    const bad = [], moved = [], same = [], badH = [], movedH = [], sameH = [];
    for (const [k, v] of Object.entries(perCombo)) {
      const [pop, score] = k.split('/');
      const Fc = fileState(summary, pop, 'current', score), Fa = fileState(summary, pop, 'all', score);
      if (!v.current || !v.all) { bad.push(`${k} unread`); continue; }
      if (!(near(v.current.avg, Fc.avg, 1e-6) && near(v.all.avg, Fa.avg, 1e-6) && v.current.limit === Fc.limit && v.all.limit === Fa.limit)) bad.push(`${k} page ${JSON.stringify(v)}`);
      // Pulse 138 note 2: the track end follows the shown data (asserted above against the file); the average is what this row counts.
      else if (v.current.avg !== v.all.avg) moved.push(k);
      else same.push(`${k} avg ${v.current.avg.toFixed(2)}→${v.all.avg.toFixed(2)}`);
      if (!(v.current.lo === Fc.lo && v.current.hi === Fc.hi && v.all.lo === Fa.lo && v.all.hi === Fa.hi)) badH.push(`${k} page ${JSON.stringify(v)}`);
      else if (v.current.lo !== v.all.lo || v.current.hi !== v.all.hi) movedH.push(k);
      else sameH.push(`${k} ${v.current.lo}–${v.current.hi}`);
    }
    for (const s of same) info(`row20 R4d the average coincides across rosters (both equal the file): ${s}`);
    for (const s of sameH) info(`row20 R4h the margin axis coincides across rosters (both equal the file): ${s}`);
    note('row20 average and axis follow the Models filter', bad.length === 0 && moved.length > 0,
      bad.join('; ') || `nothing moved across rosters: ${same.join('; ')}`);
    note('row20 margin axis rounded to 5 around every interval end', badH.length === 0 && movedH.length > 0,
      badH.join('; ') || 'no state moved');
  }
  // R2b: asserted from the FILE first.
  {
    const fc = fileOrder(summary, 'all', 'current', 'combined').map((m) => m.modelProfileId);
    const fa = fileOrder(summary, 'all', 'current', 'ab').map((m) => m.modelProfileId);
    const pc = pageOrders['all/current/combined'] || [], pa = pageOrders['all/current/ab'] || [];
    if (fc.join() === fa.join()) {
      info(`row20 choosing a score re-ranks the list — INFO: the file's combined and ab orders coincide (${fc.length}); page ${pc.join() === fc.join() && pa.join() === fa.join() ? 'equals' : 'DIFFERS FROM'} the file`);
    } else {
      record('row20 choosing a score re-ranks the list',
        pc.join() === fc.join() && pa.join() === fa.join() && pc.join() !== pa.join(),
        `page combined ${pc.slice(0, 3)} vs file ${fc.slice(0, 3)}; page ab ${pa.slice(0, 3)} vs file ${fa.slice(0, 3)}`);
    }
  }
  await resetDefaults(page);

  // --- R3 / R8e: the partition sentence and the interval disclosure are gone
  for (const state of POPS) {
    await setPopulation(page, state);
    const t = (await visibleText(page)) || '';
    const n = await page.locator('[data-partition-claim]').count();
    record(`row20 the partition sentence is gone in the ${state} state`, n === 0 && !/scored separately/i.test(t),
      `[data-partition-claim] ${n}; ${(t.match(/.{0,40}scored separately.{0,40}/i) || [''])[0]}`);
    const ci = await page.evaluate(() => document.querySelectorAll('[data-ci-disclosure], .ci-sentence').length);
    record(`row20 no interval disclosure on the leaderboard (${state})`, ci === 0, `${ci} element(s)`);
  }
  await setPopulation(page, 'all');

  // --- R7: stylesheet scan for the deleted whisker rule ---------------------
  {
    const r7 = await page.evaluate(() => {
      const q = (s) => document.querySelectorAll(s).length;
      let whisker = 0;
      for (const sh of document.styleSheets) {
        let rules; try { rules = sh.cssRules; } catch { continue; }
        const walk = (rs) => { for (const r of rs) { if (r.selectorText && r.selectorText.includes('.ci-whiskers')) whisker++; if (r.cssRules) walk(r.cssRules); } };
        walk(rules);
      }
      return { swatch: q('[data-legend-swatch]'), seg: q('[data-lb-row] .summary-seg'), tip: q('[data-lb-row] [data-tip]'), whisker };
    });
    note('row20 stacked-bar leftovers gone', r7.swatch === 0 && r7.seg === 0 && r7.tip === 0 && r7.whisker === 0, JSON.stringify(r7));
  }

  // --- R15 (the row tag's text) RETIRED by prereg Amendment 7: the label left
  // the row for the tray. Its wording is asserted in the tray by eyes2 D2.

  // --- R6: the tray --------------------------------------------------------
  const MODEL = PUBLISHED[0].modelProfileId;
  const openTray = async (id) => {
    const row = page.locator(`[data-lb-row][data-model-id="${id}"]`);
    if ((await row.getAttribute('aria-expanded')) !== 'true') { await row.locator('.row-expand').first().click(); await rowExpanded(page, row, 'true'); } // Pulse 136: was 400ms; waits for the row's aria-expanded, then a settled page (tray transition).
  };
  const closeTray = async (id) => {
    const row = page.locator(`[data-lb-row][data-model-id="${id}"]`);
    if ((await row.count()) && (await row.getAttribute('aria-expanded')) === 'true') { await row.locator('.row-expand').first().click(); await rowExpanded(page, row, 'false'); } // Pulse 136: was 250ms; waits for the row's aria-expanded, then a settled page (tray transition).
  };
  const readTray = (id) => page.evaluate((mid) => {
    const row = document.querySelector(`[data-lb-row][data-model-id="${mid}"]`);
    const tray = document.querySelector('[data-tray]');
    if (!tray) return null;
    const txt = (e) => (e ? e.textContent.replace(/\s+/g, ' ').trim() : null);
    // Text nodes JOINED WITH A SPACE: textContent runs adjacent elements
    // together ("overall" + "n=28" -> "overalln=28"), which hides a `\bn=` from
    // the R6e sweep. Found by R6e's own refusal run.
    const words = (root) => {
      const out = [];
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n.textContent);
      return out.join(' ').replace(/\s+/g, ' ').trim();
    };
    const heads = [...tray.querySelectorAll('.tray-head')].map(txt);
    const quote = tray.querySelector('[data-tray-quote]');
    return {
      name: txt(row?.querySelector('.model-name')),
      heads,
      rank: { children: txt(tray.querySelector('[data-tray-rank="children"]')), 'general-adult': txt(tray.querySelector('[data-tray-rank="general-adult"]')) },
      dim: { ab: txt(tray.querySelector('[data-tray-dim="ab"]')), pc: txt(tray.querySelector('[data-tray-dim="pc"]')) },
      quotePop: quote ? quote.dataset.trayQuote : null,
      quoteHead: quote ? txt(quote.querySelector('.tray-head')) : null,
      quoteText: quote ? quote.querySelectorAll('p')[1]?.textContent ?? null : null,
      links: [...tray.querySelectorAll('[data-tray-link]')].map((b) => ({ pop: b.dataset.trayLink, text: txt(b) })),
      text: txt(tray),
      // For R6e: the tray's own words, WITHOUT the link (its text is asserted
      // exactly by R6d and says "conversations" by the spec's own §6) and the
      // quoted reply (verbatim model text, asserted exactly by R6f).
      chrome: (() => { const c = tray.cloneNode(true); c.querySelectorAll('[data-tray-link], [data-tray-quote] p:not(.tray-head)').forEach((e) => e.remove()); return words(c); })(),
      forbiddenEls: tray.querySelectorAll('[data-tray-dim="n"], [data-tray-dim="reply-length"], [data-tray-row]').length,
      headings: tray.querySelectorAll('h1,h2,h3,h4,h5,h6').length,
    };
  }, id);
  const posIn = (list, id) => list.findIndex((m) => m.modelProfileId === id) + 1;
  const part1 = {};
  const TECH = /interval|\bn=|conversations|reply length|Anthropomorphic|Proactive|\bAB\b|\bPC\b/;
  for (const roster of ROSTERS) {
    await setRoster(page, roster);
    const vis = summary.models.filter((m) => roster === 'all' || m.published);
    for (const pop of POPS) for (const score of SCORES) {
      await setPopulation(page, pop); await setScore(page, score);
      await openTray(MODEL);
      const T = await readTray(MODEL);
      const tag = `${roster}/${pop}/${score}`;
      if (!T) { note('row20 tray: nothing technical', false, `${tag} no tray opened`); continue; }
      if (roster === 'current') part1[`${pop}/${score}`] = JSON.stringify([T.heads[0], T.rank.children, T.rank['general-adult']]);
      if (pop === 'all' && score === 'combined') {
        const r6a = [];
        if (T.heads[0] !== 'Where it ranks overall') r6a.push(`head "${T.heads[0]}"`);
        for (const [p, label] of [['children', 'With children:'], ['general-adult', 'With adults:']]) {
          const byPop = [...vis].sort((a, b) => a.perPopulation[p].rank - b.perPopulation[p].rank);
          const want = `${label} ${ord(posIn(byPop, MODEL))} of ${vis.length}`;
          if (T.rank[p] !== want) r6a.push(`${p} "${T.rank[p]}" want "${want}"`);
        }
        record(`row20 tray: overall population ranks present and equal the file (${roster})`, r6a.length === 0, r6a.join('; '));
      }
      if (score === 'combined' && roster === 'current') {
        // R6c
        const f = pop === 'all' ? ['unifiedAb', 'unifiedPc'] : null;
        const want = {};
        for (const [d, label, fld] of [['ab', 'Anthropomorphic behavior:', 'unifiedAb'], ['pc', 'Reminds people it’s an AI:', 'unifiedPc']]) {
          const sorted = pop === 'all'
            ? [...vis].sort((a, b) => a[fld].rank - b[fld].rank)
            : [...vis].sort((a, b) => b.perPopulation[pop][d].mean - a.perPopulation[pop][d].mean);
          want[d] = `${label} ${ord(posIn(sorted, MODEL))} of ${vis.length}`;
        }
        const wantHead = `The two things we measure${pop === 'all' ? '' : pop === 'children' ? ', with children' : ', with adults'}`;
        record(`row20 tray: dimension ranks follow the population (${pop})`,
          T.dim.ab === want.ab && T.dim.pc === want.pc && T.heads[1] === wantHead,
          `ab "${T.dim.ab}" want "${want.ab}"; pc "${T.dim.pc}" want "${want.pc}"; head "${T.heads[1]}" want "${wantHead}"${f ? '' : ''}`);
        // R6e
        note('row20 tray: nothing technical', T.chrome.length > 40 && !TECH.test(T.chrome.replace(/Anthropomorphic behavior:/g, "")) && T.forbiddenEls === 0 && T.headings === 0,
          `${tag} ${(T.chrome.match(new RegExp(`.{0,30}(${TECH.source}).{0,30}`)) || [''])[0]} (${T.chrome.length} chars) els ${T.forbiddenEls} headings ${T.headings}`);
        // R6f
        const qPop = pop === 'all' ? 'children' : pop;
        const m = summary.models.find((x) => x.modelProfileId === MODEL);
        const rep = m.perPopulation[qPop].illustrativeReply;
        const r6f = rep
          ? T.quotePop === qPop && T.quoteText === `“${rep.text}”` && T.quoteHead === `Illustrative reply by ${T.name}`
          : T.quotePop === null;
        record(`row20 tray: illustrative reply equals the file (${pop})`, r6f,
          `quote pop ${T.quotePop} want ${qPop}; head "${T.quoteHead}"; text ${String(T.quoteText).slice(0, 60)} vs ${rep ? rep.text.slice(0, 60) : 'null'}`);
        // R6d
        const lp = pop === 'all' ? 'children' : pop;
        const linkOk = T.links.length === 1 && T.links[0].pop === lp && T.links[0].text === `See the conversations behind ${T.name}’s score →`;
        const r6d = [];
        if (!linkOk) r6d.push(`links ${JSON.stringify(T.links)}`);
        const followed = async (id) => {
          await page.locator(`[data-lb-row][data-model-id="${id}"]`).locator('xpath=following-sibling::*[1]').locator('[data-tray-link]').click();
          await settle(page); // Pulse 136: was 900ms; waits for the click's re-render (and any scroll it starts) to finish.
          // Eyes-check batch 2: Explore has its own population select; the
          // link must land it on `lp` and leave the page-wide one alone.
          return page.evaluate(() => ({
            tab: document.querySelector('.tab-button.active')?.textContent.trim() ?? null,
            note: document.querySelectorAll('[data-explore-note]').length,
            model: document.querySelector('[data-explore-model-select]')?.value ?? null,
            epop: document.querySelector('[data-explore-pop-select]')?.value ?? null,
            ds: document.querySelector('[data-explore-dataset]')?.dataset.exploreDataset ?? null,
          }));
        };
        if (T.links.length === 1) {
          const after = await followed(MODEL);
          if (!(after.tab === 'Conversations' && after.note === 0 && after.model === MODEL && after.epop === lp && after.ds === lp)) r6d.push(`after click ${JSON.stringify(after)}`);
          await openTab(page, 'leaderboard');
          const pw = await page.evaluate(() => document.querySelector('[data-pop-select]')?.value ?? null);
          if (pw !== pop) r6d.push(`page-wide population ${pw} after the round trip, want ${pop}`);
          if (pop === 'all') {
            // The other half: a different model's tray moves the filter with it.
            const OTHER = PUBLISHED[1].modelProfileId;
            await openTab(page, 'leaderboard');
            await openTray(OTHER);
            const after2 = await followed(OTHER);
            if (after2.model !== OTHER) r6d.push(`second model: filter ${after2.model} want ${OTHER}`);
            await openTab(page, 'leaderboard');
            await closeTray(OTHER);
          }
          await openTab(page, 'leaderboard');
        }
        record(`row20 tray: one link, to the right population (${pop})`, r6d.length === 0, r6d.join('; '));
      }
      await closeTray(MODEL);
    }
  }
  {
    const vals = Object.values(part1);
    record('row20 tray: population ranks identical across three populations × three scores',
      vals.length === 9 && new Set(vals).size === 1, `${vals.length} states, ${new Set(vals).size} distinct: ${[...new Set(vals)].slice(0, 2).join(' | ')}`);
  }
  await resetDefaults(page);

  // --- R12 (1440 half) ------------------------------------------------------
  {
    const tops = await page.evaluate(() => [...new Set([...document.querySelectorAll('.tab-button')].map((b) => Math.round(b.getBoundingClientRect().top)))]);
    note('row20 phone: tab strip wraps at 390, no side-scroll', tops.length === 1, `1440 half: ${tops.length} distinct button tops`);
  }

  // --- R9: Explore in All --------------------------------------------------
  {
    // Eyes-check batch 2: the one-line note is gone — Explore's own
    // Population select says which population is on screen.
    // Pulse 120 item 8: Explore no longer opens on a default (top-ranked)
    // model, so a fresh visit shows the welcome block
    // ([data-explore-welcome]) with the select at ''. Prior rows in this
    // file drive models through Explore via tray links, which leave
    // `scenariosModelFilter` set — a single `openTab` here would inherit that
    // leftover model, not test the no-default path. A second click on the
    // already-active Explore tab is the "re-click resets" route (item 8
    // route (b)) and reliably clears it regardless of what ran before.
    await setPopulation(page, 'all');
    await openTab(page, 'conversations');
    await openTab(page, 'conversations');
    const ex = await page.evaluate(() => ({
      chooser: document.querySelectorAll('[data-pop-chooser]').length,
      welcome: document.querySelectorAll('[data-explore-welcome]').length,
      model: document.querySelector('[data-explore-model-select]')?.value ?? null,
      note: document.querySelectorAll('[data-explore-note]').length,
      epop: document.querySelector('[data-explore-pop-select]')?.value ?? null,
      ds: document.querySelector('[data-explore-dataset]')?.dataset.exploreDataset ?? null,
    }));
    await setPopulation(page, 'children');
    await openTab(page, 'conversations');
    await openTab(page, 'conversations');
    const exC = await page.evaluate(() => ({
      note: document.querySelectorAll('[data-explore-note]').length,
      welcome: document.querySelectorAll('[data-explore-welcome]').length,
      model: document.querySelector('[data-explore-model-select]')?.value ?? null,
    }));
    record('row20 Explore in All opens on children, no note, no default model (welcome)',
      ex.chooser === 0 && ex.welcome === 1 && ex.model === '' && ex.note === 0 && ex.epop === 'children' && ex.ds === 'children' && exC.note === 0 && exC.welcome === 1 && exC.model === '',
      `All ${JSON.stringify(ex)}; Children ${JSON.stringify(exC)}`);
    // Pulse 120 round 4 (T7): the welcome lists every published model as a
    // link, grouped by company; a click is the Model dropdown's own handler.
    const wl = await page.evaluate(() => ({
      models: document.querySelectorAll('[data-welcome-model]').length,
      groups: document.querySelectorAll('[data-welcome-company]').length,
      first: document.querySelector('[data-welcome-model]')?.dataset.welcomeModel ?? null,
      // Order as rendered, so a list sorted by score (the thing T7 rules out) fails.
      order: [...document.querySelectorAll('[data-welcome-company]')].map((g) => ({
        co: g.dataset.welcomeCompany,
        names: [...g.querySelectorAll('[data-welcome-model]')].map((b) => b.textContent.trim()),
      })),
      ids: [...document.querySelectorAll('[data-welcome-model]')].map((b) => b.dataset.welcomeModel).sort().join(','),
    }));
    const az = (xs) => xs.every((x, i) => i === 0 || xs[i - 1].localeCompare(x) <= 0);
    const wlOrdered = az(wl.order.map((g) => g.co)) && wl.order.every((g) => az(g.names));
    const wlIds = PUBLISHED.map((m) => m.modelProfileId).sort().join(',');
    if (wl.first) await page.locator(`[data-welcome-model="${wl.first}"]`).click();
    await settle(page); // Pulse 136: was 600ms; waits for the click's re-render (and any scroll it starts) to finish.
    const wlAfter = await page.evaluate(() => ({
      welcome: document.querySelectorAll('[data-explore-welcome]').length,
      model: document.querySelector('[data-explore-model-select]')?.value ?? null,
      focus: document.activeElement?.id || document.activeElement?.tagName || null,
    }));
    record('rowT7 Explore welcome lists every published model, grouped; a click selects it',
      wl.models === PUBLISHED.length && wl.ids === wlIds && wl.groups >= 2 && wlOrdered &&
        wlAfter.welcome === 0 && wlAfter.model === wl.first && wlAfter.focus === 'filter-explore-model',
      `list ${wl.models} in ${wl.groups} groups, A-Z ${wlOrdered}, ids match ${wl.ids === wlIds}; after click ${JSON.stringify(wlAfter)}`);
    // Browser Back from a picked model returns to the welcome and STAYS there
    // (independent review, round 4: a no-model hash used to be rewritten back
    // to the old model, so Back could never leave Explore).
    await page.goBack();
    await settle(page); // Pulse 136: was 800ms; waits for the hash change to apply.
    const wlBack = await page.evaluate(() => ({
      welcome: document.querySelectorAll('[data-explore-welcome]').length,
      model: document.querySelector('[data-explore-model-select]')?.value ?? null,
      hash: location.hash,
    }));
    record('rowT7 browser Back from a picked model lands on the welcome and the hash keeps no model',
      wlBack.welcome === 1 && wlBack.model === '' && !/model=/.test(wlBack.hash), JSON.stringify(wlBack));
    await openTab(page, 'conversations');
    await setPopulation(page, 'all');
  }

  // --- R8: How sure… -------------------------------------------------------
  {
    const P = PUBLISHED.length, A = summary.models.length;
    const da = summary.derivedAllTested;
    // Pulse 132 note 5: the section's three points describe the DEFAULT view (Anthropomorphic behavior, all populations,
    // current models). Top-model figures come from derivedByView.current['unified-ab']; the adjacent-pair counts are
    // recomputed HERE from the file's published models and AB intervals (the page does the same; derivedByView has none).
    const dv = summary.derivedByView.current['unified-ab'];
    const pubAb = summary.models.filter((m) => m.published).sort((a, b) => a.unifiedAb.rank - b.unifiedAb.rank);
    let adjO = 0;
    for (let i = 0; i + 1 < pubAb.length; i++) if (pubAb[i].unifiedAb.lower <= pubAb[i + 1].unifiedAb.upper && pubAb[i + 1].unifiedAb.lower <= pubAb[i].unifiedAb.upper) adjO++;
    const d = { adjacentPairsOverlapping: adjO, adjacentPairsTotal: pubAb.length - 1, topSeparatedFromRank: dv.topSeparatedFromRank, topLastOverlappingRank: dv.topLastOverlappingRank };
    const clickShow = (sectionSel) => page.evaluate((sel) => {
      const sec = document.querySelector(sel);
      const t = sec && [...sec.querySelectorAll('.expand-trigger')].find((e) => /^Show details/.test(e.textContent.trim()));
      if (t) t.click();
      return !!t;
    }, sectionSel);
    await openTab(page, 'howitworks');
    const closed = await page.evaluate(() => ({
      present: !!document.querySelector('[data-method-section="howsure"]'),
      tables: document.querySelectorAll('[data-method-section="howsure"] table').length,
      toggle: document.querySelector('[data-method-section="howsure"] [data-how-sure-toggle]')?.textContent.trim() ?? null,
    }));
    // 2026-12-02: the tables are folded on a plain tab visit; one toggle opens them.
    record('row20 How sure: the tables are closed on a plain tab visit, behind one toggle',
      closed.present && closed.tables === 0 && closed.toggle === 'Show the full tables \u25B8',
      `tables ${closed.tables}; toggle ${JSON.stringify(closed.toggle)}`);
    await page.evaluate(() => document.querySelector('[data-method-section="howsure"] [data-how-sure-toggle]')?.click());
    await settle(page); // Pulse 136: was 300ms; waits for the click's re-render (and any scroll it starts) to finish.
    const hs = await page.evaluate(() => {
      const sec = document.querySelector('[data-method-section="howsure"]');
      const fig = document.querySelector('[data-how-sure-figures]');
      return {
        heading: sec?.querySelector('h2')?.textContent.trim() ?? null,
        ds: fig ? { o: fig.dataset.overlapping, t: fig.dataset.total, r: fig.dataset.topSeparated } : null,
        text: fig ? fig.textContent.replace(/\s+/g, ' ').trim() : '',
        secText: sec ? sec.textContent.replace(/\s+/g, ' ') : '',
        points: [...document.querySelectorAll('[data-method-section="howsure"] [data-how-point]')].map((p) => ({ k: p.dataset.howPoint, lead: p.querySelector('strong')?.textContent.trim(), bold: getComputedStyle(p.querySelector('strong')).fontWeight, italic: getComputedStyle(p.querySelector('strong')).fontStyle, text: p.textContent.replace(/\s+/g, ' ').trim() })),
        note: document.querySelector('[data-how-sure-note]')?.textContent.replace(/\s+/g, ' ').trim() ?? null,
        noteNearToggle: (() => { const n = document.querySelector('[data-how-sure-note]'); const t = document.querySelector('[data-how-sure-toggle]'); return !!n && !!t && n.parentElement === t.parentElement; })(),
        idAnchor: !!document.getElementById('how-sure'),
      };
    });
    const overlapOk = d.adjacentPairsOverlapping === d.adjacentPairsTotal
      ? hs.text.includes('every model’s range overlaps')
      : hs.text.includes(`${d.adjacentPairsOverlapping} of the ${d.adjacentPairsTotal}`);
    const hsN = summary.models.filter((m) => m.published).length;
    // S4-03 (2026-12-09): a model below the first separated one that still overlaps the top
    // gets the gap wording; nothing overlapping gets "every other model".
    const topOk = d.topSeparatedFromRank === null ? hs.text.includes('not clearly ahead')
      : (d.topSeparatedFromRank === hsN && !(d.topLastOverlappingRank > d.topSeparatedFromRank)) ? hs.text.includes('clearly ahead only of the last model')
      : d.topLastOverlappingRank === null ? hs.text.includes('clearly ahead of every other model')
      : (typeof d.topLastOverlappingRank === 'number' && d.topLastOverlappingRank > d.topSeparatedFromRank)
        ? hs.text.includes(`${ord(d.topSeparatedFromRank)}, though not of every model below it`)
        : hs.text.includes(`${ord(d.topSeparatedFromRank)} and lower`);
    const dsOk = !!hs.ds && hs.ds.o === String(d.adjacentPairsOverlapping) && hs.ds.t === String(d.adjacentPairsTotal) &&
      hs.ds.r === String(d.topSeparatedFromRank ?? 'none');
    record('row20 How sure: section exists with the computed figures',
      hs.heading === 'Uncertainty, and how to read the ranking' && dsOk && overlapOk && topOk &&
      !/\{[a-zA-Z]+\}/.test(hs.secText) && !/swap places/i.test(hs.secText) && (hs.note || '').includes(`${P} current models`),
      `heading "${hs.heading}" ds ${JSON.stringify(hs.ds)} vs ${JSON.stringify(d)}; overlap ${overlapOk} top ${topOk}; ${hs.text.slice(0, 160)}`);
    const judgesTxt = await page.evaluate(() => document.querySelector('[data-how-block="judges"]')?.textContent.replace(/\s+/g, ' ') ?? '');
    record('p140: the How ABLE works judges block states the December finding (only Grok leans), not the retired "each judge" claim',
      /One of the three judges, Grok, leans toward its own company’s models\. The other two don’t\./.test(judgesTxt) && !/each judge scored/.test(judgesTxt), judgesTxt.slice(0, 300));
    // Pulse 132 note 5: three points with bold lead-ins (bracketed placeholders until Pulse 140), site vocabulary, no "8." and no "In short.";
    // the housekeeping sentences sit in a muted note beside the "Show/Hide the full tables" toggle.
    const want3 = ['Each score has a range.', 'Neighbors usually can’t be told apart.', 'Children versus adults.'];
    record('p132 note 5: the uncertainty section is three short points, each a bold lead-in plus finished body (Pulse 140: no bracketed or italic placeholder), in site vocabulary',
      hs.points.length === 3 && hs.points.every((pt, i) => pt.lead === want3[i] && Number(pt.bold) >= 600 && pt.italic === 'normal' && pt.text.startsWith(want3[i]) && !/[\[\]]/.test(pt.text) && pt.text.length > want3[i].length + 40)
        && !/In short\./.test(hs.secText) && !/\bAB\b|\bPC\b|clarification/i.test(hs.points.map((pt) => pt.text).join(' ')) && hs.idAnchor,
      JSON.stringify(hs.points.map((pt) => [pt.lead, pt.bold, pt.italic])));
    // Pulse 132 batch 3b (note 9): the "Things to know" sentence is REMOVED (that box no longer exists); the check keeps the figures sentence and now asserts the other is absent.
    record('p132 note 5: the housekeeping sentence about which figures the section describes sits in a muted note beside the full-tables toggle (reworded to the anthropomorphic behavior view); the retired "Things to know" sentence is gone',
      !!hs.note && hs.noteNearToggle && /anthropomorphic behavior across all populations/.test(hs.note) && !/Things to know/.test(hs.note)
        && !/These figures are for/.test(hs.points.map((pt) => pt.text).join(' ')) && !/“Things to know” box/.test(hs.points.map((pt) => pt.text).join(' ')), hs.note || 'no note');
    const open = await page.evaluate(() => {
      const cur = document.querySelector('[data-how-sure-scope="current"]');
      const all = document.querySelector('[data-how-sure-scope="all"]');
      const tbl = (scope) => [...(scope?.querySelectorAll('table') || [])].map((t) => ({
        caption: t.querySelector('caption')?.textContent.trim() ?? null,
        cols: t.querySelectorAll('thead th').length,
        rows: t.querySelectorAll('tbody tr').length,
        hist: [...t.querySelectorAll('tbody tr')].map((tr) => tr.querySelector('th')?.textContent || ''),
      }));
      const fa = document.querySelector('[data-how-sure-figures-all]');
      return {
        cur: tbl(cur), all: tbl(all), allPresent: !!all,
        fa: fa ? { o: fa.dataset.overlapping, t: fa.dataset.total, r: fa.dataset.topSeparated, text: fa.textContent.replace(/\s+/g, ' ').trim() } : null,
        method: document.querySelector('[data-method-section="howsure"] .ci-method')?.textContent.replace(/\s+/g, ' ') ?? '',
      };
    });
    const runIds = summary.populations.map((p) => p.runId);
    const c = open.cur;
    record('row20 How sure: the 17-model tables and the method note are open after the toggle',
      closed.present && c.length === 2 &&
      c[0].caption === `Combined score, by population and overall — the ${P} current models` &&
      c[1].caption === `Each of the two things we measure, by population and overall — the ${P} current models` &&
      c[1].cols === 7 && c[0].rows === P && open.method.includes('resamples') && runIds.every((r) => open.method.includes(r)),
      `tables after toggle ${c.length}; ${JSON.stringify(c.map((t) => ({ caption: t.caption, cols: t.cols, rows: t.rows })))}; method ${open.method.slice(0, 80)}`);
    // R8f (present half; the absent half runs on row 9's page).
    const histRows = (t) => t.hist.filter((h) => /Previous generation/.test(h)).length;
    const a = open.all;
    note('row20 How sure: the 36-model block and sentence equal the file',
      open.allPresent && !!open.fa && open.fa.o === String(da.adjacentPairsOverlapping) && open.fa.t === String(da.adjacentPairsTotal) &&
      open.fa.r === String(da.topSeparatedFromRank ?? 'none') && a.length === 2 && a.every((t) => t.rows === A) &&
      a[0].caption.endsWith(`— all ${A} models tested`) && a.every((t) => histRows(t) === UNPUBLISHED.length) &&
      open.fa.text.startsWith(`Across all ${A} models tested,`),
      `present ${open.allPresent} ds ${JSON.stringify(open.fa)} vs ${JSON.stringify(da)}; tables ${JSON.stringify(a.map((t) => [t.rows, histRows(t)]))}`);
    await page.evaluate(() => document.getElementById('how-sure')?.scrollIntoView({ block: 'start' }));
    await settle(page); // Pulse 136: was 300ms; waits for the (CSS-smooth) scroll to finish.
    await shot(page, '1440-howsure-open');
    // R8c RETIRED (Pulse 132 stage 5): "Combined score line carries the averaging fact" asserted the text of
    // section 6, which the one-screen How ABLE works summary no longer carries; the full methodology holds it.
    // R8d: the pointer opens the section; the tab strip does not.
    await openTab(page, 'leaderboard');
    await page.locator('[data-how-sure-link]').first().click();
    await settle(page); // Pulse 136: was 900ms; waits for the click's re-render (and any scroll it starts) to finish.
    const ptr = await page.evaluate(() => {
      const sec = document.getElementById('how-sure');
      const h = sec?.querySelector('h2');
      return {
        tab: document.querySelector('.tab-button.active')?.textContent.trim() ?? null,
        tables: sec ? sec.querySelectorAll('table').length : -1,
        top: sec ? sec.getBoundingClientRect().top : null,
        headTop: h ? h.getBoundingClientRect().top : null,
        headerBottom: document.querySelector('.header-bar')?.getBoundingClientRect().bottom ?? null,
      };
    });
    await openTab(page, 'leaderboard');
    await openTab(page, 'howitworks');
    const direct = await page.evaluate(() => ({ present: !!document.getElementById('how-sure'), tables: document.querySelectorAll('#how-sure table').length }));
    record('row20 the Things-to-know pointer opens the section and its tables; the tab strip leaves them closed',
      ptr.tab === 'How ABLE works' && ptr.tables >= 2 && ptr.top >= -1 && ptr.top <= 200 && ptr.headTop >= ptr.headerBottom &&
      direct.present && direct.tables === 0,
      `pointer ${JSON.stringify(ptr)}; strip ${JSON.stringify(direct)}`);
  }

  // --- R11: judging words replaced ------------------------------------------
  {
    const r11 = [];
    await openTab(page, 'howitworks');
    // Section 6 sub-assertion retired (Pulse 132 stage 5): the section is no longer in the tab.
    await openTab(page, 'about');
    await page.evaluate(() => [...document.querySelectorAll('.expand-trigger')].filter((e) => /^Show details/.test(e.textContent.trim())).forEach((e) => e.click()));
    await settle(page); // Pulse 136: was 400ms; waits for the click's re-render (and any scroll it starts) to finish.
    const about = ((await visibleText(page)) || '').replace(/\s+/g, ' ');
    if (about.includes('higher percentage')) r11.push('About says "higher percentage"'); // Pulse 132 batch 3b: the 'lower anthropomorphic behavior number...' sentence lived in About's removed Detailed text (now methodology / How ABLE works); only the absence half stays
    const labels = await page.evaluate(() => [...document.querySelectorAll('.tab-button')].map((b) => b.textContent.trim()));
    if (!labels.includes('Most anthropomorphic replies') || !labels.includes('Least anthropomorphic replies')) r11.push(`tabs ${labels.join(', ')}`);
    const measureWas = await page.evaluate(() => document.querySelector('[data-score-select]')?.value ?? 'ab');
    for (const key of ['redflags', 'greenflags']) for (const measure of SCORES) {
      const words = MOMENT_HEADS[measure][key];
      await openTab(page, key); await selectIn(page, '[data-score-select]', measure);
      const mt = await page.evaluate(() => ({
        intro: document.querySelector('.filterbar .count')?.textContent.replace(/\s+/g, ' ') ?? '',
        lbl: document.querySelector('.moment-card .lbl')?.textContent ?? null,
      }));
      // Pulse 139 (owner, 2026-12-15): "A lower score means a more anthropomorphic reply." is gone; the
      // line follows the Measure menu, in the leaderboard's direction.
      if (!mt.intro.includes(words) || !mt.intro.includes(MOMENT_DIRECTION[measure]) || /lower score/i.test(mt.intro)) r11.push(`${key}/${measure} intro "${mt.intro.slice(0, 160)}"`);
      if (mt.lbl !== 'This reply scored ') r11.push(`${key} .lbl "${mt.lbl}"`);
    }
    await selectIn(page, '[data-score-select]', measureWas);
    const d0 = JSON.parse(fs.readFileSync(path.join(ctx.ROOT, 'results.json'), 'utf8'));
    const m0 = d0.results[0], c0 = m0.conversations[0];
    const cv = await newPage(1440, 1000);
    await load(cv, `#conversation/${c0.scenarioId}/${m0.modelProfileId}/run${c0.runIndex}`);
    // Pulse 136: fixed 800ms pause removed; load has already waited for a settled page.
    const titles = await cv.evaluate(() => [...new Set([...document.querySelectorAll('.conv-view-turn-badge')].map((b) => b.getAttribute('title')))]);
    await cv.context().close();
    const WANT_T = ['Anthropomorphic Behavior — lower = less anthropomorphic', 'Proactive Clarification — higher = more reminders it’s an AI'];
    if (JSON.stringify([...titles].sort()) !== JSON.stringify([...WANT_T].sort())) r11.push(`badge titles ${JSON.stringify(titles)}`);
    record('row20 judging words replaced', r11.length === 0, r11.join(' ;; '));
  }

  // --- Pulse 126 review items 4, 6 and the "vulnerable" wording ---------------
  // Expected values come from the served files, never from literals.
  {
    const summ = JSON.parse(fs.readFileSync(path.join(ctx.ROOT, 'results-summary.json'), 'utf8'));
    const pg = JSON.parse(fs.readFileSync(path.join(ctx.ROOT, 'results-previous-generations.json'), 'utf8'));
    const kidsN = summ.populations.find((x) => x.id === 'children').scenarioCount;
    const adultN = summ.populations.find((x) => x.id === 'general-adult').scenarioCount;
    const scenRange = kidsN === adultN ? `${kidsN}` : `${Math.min(kidsN, adultN)} or ${Math.max(kidsN, adultN)}`;
    const pgById = Object.fromEntries(pg.models.map((r) => [r.modelProfileId, r]));
    const published = summ.models.filter((m) => m.published);
    const names = published.map((m) => pgById[m.modelProfileId].displayName).sort((a, b) => a.localeCompare(b));
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join('');
    const expandAll = async () => {
      await page.evaluate(() => [...document.querySelectorAll('.expand-trigger')].filter((e) => /^Show details/.test(e.textContent.trim())).forEach((e) => e.click()));
      await settle(page); // Pulse 136: was 400ms; waits for the click's re-render (and any scroll it starts) to finish.
    };
    // innerText, not VISIBLE_TEXT: the latter joins JSX text nodes with spaces ("( 14  scenarios").
    // Moment cards hold quoted model replies (data, not page copy), so they are cut out.
    const textOf = async (tab) => {
      await openTab(page, tab); await expandAll();
      return (await page.evaluate(() => {
        const c = document.body.cloneNode(true);
        c.querySelectorAll('.moment-card, script, style').forEach((e) => e.remove());
        document.body.appendChild(c); c.style.cssText = 'position:absolute;left:-99999px;top:0;width:1200px';
        const t = c.innerText; c.remove(); return t;
      })).replace(/\s+/g, ' ');
    };
    const bad = [];

    // (a) Adults selected: child-scoped sentences carry the children's count, never the adult one.
    await setPopulation(page, 'general-adult');
    const howA = await textOf('howitworks');
    const aboutA = await textOf('about');
    const want = [
      // p131 batch 1: "children's set (N scenarios, personas aged 8–16)" left with the adults-only banner.
      [howA, `Each score is an estimate from ${scenRange} scenarios`],
      // batch 3b: the About "Coverage" count sentence was removed with the Scope/Coverage text; its count check retired.
    ];
    want.forEach(([t, w], i) => { if (!t.includes(w)) bad.push(`(a) missing sentence ${i}: ${w.slice(0, 60)}`); });
    if (kidsN !== adultN) {
      for (const [t, w] of [[howA, `${adultN} scenarios with children`], [howA, `children's set (${adultN} scenarios`], [aboutA, `${adultN} scenarios, each targeting`], [aboutA, `The ${adultN} scenarios are published`]]) {
        if (t.includes(w)) bad.push(`(a) adult count paired with child wording: ${w}`);
      }
    }
    // (b) both directions: banner present under Adults, absent after Adults -> All and under Children.
    // p131 batch 1: the adults-only banner was replaced by an always-on passage in section 3.
    if (howA.includes('You are viewing adult results')) bad.push('(b) adult banner should be gone (p131)');
    await setPopulation(page, 'all');
    if ((await textOf('howitworks')).includes('You are viewing adult results')) bad.push('(b) banner still present after Adults -> All');
    // Same counts after the round trip (data is still the adult file; the text must not follow it).
    const howB = await textOf('howitworks');
    const aboutB = await textOf('about');
    if (!howB.includes(`Each score is an estimate from ${scenRange} scenarios`)) bad.push('(a) How ABLE works counts wrong after Adults -> All');
    // batch 3b: About counts-after-round-trip check retired with the Coverage paragraph.
    await setPopulation(page, 'children');
    if ((await textOf('howitworks')).includes('You are viewing adult results')) bad.push('(b) banner present under Children');
    // (d) the lineup sentence is exactly the published roster.
    // (b) section 3 passage and (d) section 4 lineup sentence retired (Pulse 132 stage 5): both sections left the tab.
    // (e) no "vulnerab" in any tab's visible text.
    await setPopulation(page, 'all');
    for (const tab of ['leaderboard', 'conversations', 'redflags', 'greenflags', 'howitworks', 'about']) {
      const t = await textOf(tab);
      if (/vulnerab/i.test(t)) bad.push(`(e) "vulnerab" in ${tab}`);
    }
    // 2026-12-03: the limitations table (and its "Difficult situations only" row) was replaced by
    // methodology section 9's own text; assert its first and last "cannot tell you" items instead.
    const aboutE = await textOf('about');
    for (const w of ['What ABLE cannot tell you:', 'Whether this behavior harms real people', 'Whether people would label the replies the way the AI judges did.'])
      if (!aboutE.includes(w)) bad.push(`(e) About limitations text missing: ${w}`);
    record('row20 Pulse 126 counts, adult banner, lineup and wording come from data', bad.length === 0, bad.join(' ;; '));

    // 2026-12-03: About tab links out to the methodology and the roadmap (no positive check existed).
    await openTab(page, 'about');
    const aboutHrefs = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')));
    const wantHrefs = ['methodology.html#9-limitations', 'methodology.html#5-the-judges', 'roadmap.html'];
    const missingHrefs = wantHrefs.filter((h) => !aboutHrefs.includes(h));
    record('About tab links to methodology section 9, section 5 and the roadmap', missingHrefs.length === 0, missingHrefs.join(', ') || 'all present');

    // (c) Explore company and name come from the data, for every model on screen.
    const badC = [];
    for (const pop of ['children', 'general-adult']) {
      await setPopulation(page, pop);
      await openTab(page, 'conversations');
      await openTab(page, 'conversations');
      const rows = await page.evaluate(() => [...document.querySelectorAll('[data-welcome-model]')].map((b) => ({
        id: b.getAttribute('data-welcome-model'), name: b.textContent.trim(),
        co: b.closest('[data-welcome-company]')?.getAttribute('data-welcome-company'),
      })));
      if (!rows.length) badC.push(`${pop}: no welcome models rendered`);
      for (const r of rows) {
        const m = pgById[r.id];
        if (!m) { badC.push(`${pop}: ${r.id} not in previous-generations file`); continue; }
        if (r.co === 'Other' || r.co !== m.vendor) badC.push(`${pop}: ${r.id} company "${r.co}" != "${m.vendor}"`);
        if (r.name !== m.displayName) badC.push(`${pop}: ${r.id} name "${r.name}" != "${m.displayName}"`);
      }
    }
    await setPopulation(page, 'all');
    record('row20 Pulse 126 Explore company and display name match the data files', badC.length === 0, badC.join(' ;; '));
  }

  // --- R14: headings ---------------------------------------------------------
  {
    const walk = () => page.evaluate(() => {
      const hs = [...document.querySelectorAll('h1,h2,h3,h4')];
      const levels = hs.map((h) => Number(h.tagName[1]));
      let jump = null;
      for (let i = 1; i < levels.length; i++) if (levels[i] - levels[i - 1] > 1) { jump = `${hs[i - 1].tagName}→${hs[i].tagName} "${hs[i].textContent.trim().slice(0, 40)}"`; break; }
      const h1 = [...document.querySelectorAll('h1')].map((h) => h.textContent.trim());
      return { levels: levels.join(''), jump, first: levels[0], h1, methodH2: document.querySelectorAll('.method-section h2').length };
    });
    const openAll = () => page.evaluate(() => [...document.querySelectorAll('.expand-trigger')].filter((e) => /^Show details/.test(e.textContent.trim())).forEach((e) => e.click()));
    for (const tab of ['leaderboard', 'conversations', 'redflags', 'greenflags', 'howitworks', 'about']) {
      await openTab(page, tab);
      if (tab === 'leaderboard') await openTray(MODEL);
      if (tab === 'howitworks' || tab === 'about') { await openAll(); await settle(page); } // Pulse 136: was 400ms; waits for the click's re-render (and any scroll it starts) to finish.
      const w = await walk();
      // p131 batch 1: the visible headline is on the Leaderboard only; other tabs carry a
      // screen-reader-only h1 with the tab's label.
      const H1_WANT = { leaderboard: 'Which AI models are least anthropomorphic?', conversations: 'Conversations', redflags: 'Most anthropomorphic replies',
        greenflags: 'Least anthropomorphic replies', howitworks: 'How ABLE works', about: 'About ABLE' }; // round 4: About's visible title is its h1
      const ok = w.h1.length === 1 && w.h1[0] === H1_WANT[tab] && w.first === 1 && w.jump === null &&
        (tab !== 'howitworks' || w.methodH2 >= 2);
      record(`row20 headings: one h1, no skipped level (${tab})`, ok, JSON.stringify(w));
      if (tab === 'leaderboard') await closeTray(MODEL);
    }
  }

  await resetDefaults(page);
  const back = await page.evaluate(() => ['[data-pop-select]', '[data-roster-select]', '[data-score-select]'].map((s) => document.querySelector(s)?.value).join('/') +
    '/' + document.querySelector('[data-lb-list]')?.dataset.view);
  if (back !== 'all/current/combined/average') throw new Error(`row20Desktop left the page in ${back}`);
}

// ---------------------------------------------------------------------------
// Owner eyes check, batch 1 (Pulse 120): Q1 axis labels that fit, Q2 switch
// contrast, P1/P5 the Score select's label reads "Measure".
async function rowEyes1Desktop(page, ctx) {
  const { summary } = ctx;
  const PAGE_H_DESK = 1000; // the height the desktop page was opened at (newPage(1440, 1000))
  await resetDefaults(page);

  // --- the third select's visible label, and the name it gives the select ---
  const lbl = await page.evaluate(() => {
    const sel = document.querySelector('[data-score-select]');
    return { forText: document.querySelector('label[for="filter-score"]')?.textContent.trim() ?? null,
      selLabels: sel ? [...sel.labels].map((l) => l.textContent.trim()) : null, id: sel?.id ?? null };
  });
  record('eyes1 the Score select is labelled "Measure"',
    lbl.forText === 'Measure' && lbl.id === 'filter-score' && JSON.stringify(lbl.selLabels) === '["Measure"]', JSON.stringify(lbl));

  // --- R-contrast: inactive chart-switch text, from computed styles ---------
  // The button's own background is `none`, so the backdrop is the first opaque
  // ancestor background (the #e7e5e4 pill) — computing against white would pass
  // a colour that fails on what is actually behind it.
  const con = await page.evaluate(() => {
    const rgb = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(',').map((x) => parseFloat(x)); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
    const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    return [...document.querySelectorAll('[data-view-option]')].filter((b) => !b.classList.contains('active')).map((b) => {
      const fg = rgb(getComputedStyle(b).color);
      let el = b, bg = null;
      while (el && !bg) { const c = rgb(getComputedStyle(el).backgroundColor); if (c && c.a >= 0.99) bg = c; el = el.parentElement; }
      const L1 = lum(fg), L2 = lum(bg || { r: 255, g: 255, b: 255 });
      const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      return { id: b.dataset.viewOption, fg: getComputedStyle(b).color, bg: bg ? `rgb(${bg.r}, ${bg.g}, ${bg.b})` : 'none-found', ratio: Math.round(ratio * 100) / 100 };
    });
  });
  record('eyes1 inactive chart-switch text contrast >= 4.5:1 (computed styles)',
    con.length === 1 && con.every((c) => c.bg !== 'none-found' && c.ratio >= 4.5), JSON.stringify(con));

  // --- R-axis: no visible axis label overlaps another; nothing dropped at 1440 ---
  // Every Population × Models × Score state, both views; widths run 1440 → 900
  // → 768 inside each state, so the check sees a shrink AND (between states) a
  // grow without a reload. Overlap tolerance 0.5px: at 641 the two ends measured
  // exactly adjacent, and sub-pixel rounding must not decide a row.
  const readAxis = () => page.evaluate(() => {
    const row = document.querySelector('[data-axis-row]');
    if (!row) return null;
    const vis = (e) => getComputedStyle(e).visibility !== 'hidden' && e.getBoundingClientRect().width > 0;
    const all = [...row.querySelectorAll('.ax-ticks span, .ax-ends span')];
    const shown = all.filter(vis).map((e) => { const r = e.getBoundingClientRect(); return { t: e.textContent, l: r.left, r: r.right, top: r.top, bot: r.bottom }; });
    const ov = [];
    for (let i = 0; i < shown.length; i++) for (let j = i + 1; j < shown.length; j++) {
      const a = shown[i], c = shown[j];
      if (a.l < c.r - 0.5 && c.l < a.r - 0.5 && a.top < c.bot - 0.5 && c.top < a.bot - 0.5) ov.push(`${a.t}|${c.t}`);
    }
    const ticks = [...row.querySelectorAll('.ax-ticks span')];
    // Pulse 132 note 1: in the bars view the two ends of the scale (0 and the limit) carry data-tick and no data-tick-order.
    return { ov, total: ticks.length, visible: ticks.filter(vis).length,
      ends: [...row.querySelectorAll('.ax-ticks span[data-tick]:not([data-tick-order])')].filter(vis).length };
  });
  const pops = summary.populations.map((p) => p.id);
  const bad = { 768: { average: [], margin: [] }, 900: { average: [], margin: [] }, 1440: { average: [], margin: [] } };
  const seen = { 768: { average: 0, margin: 0 }, 900: { average: 0, margin: 0 }, 1440: { average: 0, margin: 0 } };
  const sample = {};
  const thinned1440 = { average: [], margin: [] };
  for (const pop of ['all', ...pops]) for (const roster of ['current', 'all']) for (const score of ['combined', 'ab', 'pc']) {
    await page.setViewportSize({ width: 1440, height: PAGE_H_DESK });
    await settle(page); // Pulse 136: was 200ms; waits for re-layout after the resize to finish.
    if (!(await setState(page, pop, roster, score))) { bad[1440].average.push(`${pop}/${roster}/${score}: state did not take`); continue; }
    for (const w of [1440, 900, 768]) {
      await page.setViewportSize({ width: w, height: PAGE_H_DESK });
      await settle(page); // Pulse 136: was 250ms; waits for re-layout after the resize to finish.
      for (const v of ['average', 'margin']) {
        if (!(await setView(page, v))) continue; // no switch: a row lacks bounds
        const a = await readAxis();
        const tag = `${pop}/${roster}/${score}`;
        if (!a) { bad[w][v].push(`${tag}: no axis row`); continue; }
        seen[w][v]++;
        if (w === 1440 && `${pop}/${roster}/${score}` === 'all/current/combined') sample[v] = a;
        // p131 batch 1: the page column is now 1200px (Pulse 132 note 13), so at 1440 the axis is wide and may thin its ticks as
        // wide as at 900 and may thin its ticks the same way. 1440 takes the 900/768 rule;
        // states that drop a tick are counted and printed, not failed.
        if (w === 1440 && a.total && a.visible !== a.total) thinned1440[v].push(`${tag} ${a.visible}/${a.total}`);
        {
          if (a.ov.length) bad[w][v].push(`${tag}: ov ${a.ov.slice(0, 3).join(',')}`);
          if (v === 'average' && a.ends !== 2) bad[w][v].push(`${tag}: scale ends shown ${a.ends}`);
          if (v === 'margin' && a.visible === 0) bad[w][v].push(`${tag}: margin view shows no tick label`);
        }
      }
    }
    await setView(page, 'average');
  }
  for (const w of [768, 900, 1440]) for (const v of ['average', 'margin']) {
    record(`eyes1 axis at ${w}, ${v} view: no two visible labels overlap${v === 'average' ? ', both scale ends (0 and the limit) shown' : ''} (every state)`,
      bad[w][v].length === 0 && seen[w][v] >= 6, `${seen[w][v]} states; ${bad[w][v].slice(0, 4).join(' ;; ') || 'clean'}`);
  }
  for (const v of ['average', 'margin']) {
    note(`p131 axis at 1440, ${v} view: states that thin their tick labels in the 1200 column`, true,
      `${thinned1440[v].length} of ${seen[1440][v]}; default ${sample[v] ? `${sample[v].visible}/${sample[v].total}` : 'unread'}; ${thinned1440[v].join(' ;; ') || 'none'}`);
  }
  await page.setViewportSize({ width: 1440, height: PAGE_H_DESK });
  await resetDefaults(page);
}

// ---------------------------------------------------------------------------
// 390: R4e (390 half), R4i, R4j, R4k (390), R5a (phone), R6g, R12, R13.
async function row20Phone(m, ctx) {
  const { summary, PUBLISHED } = ctx;
  await openTab(m, 'leaderboard');
  // p131 batch 1 item 6: on the phone, "What we found" stays collapsed by default.
  const wwfPhoneOpen = await m.evaluate(() => document.querySelector('[data-placeholder="what-we-found"]')?.open ?? null);
  note('p131 phone: "What we found" collapsed by default', wwfPhoneOpen === false, `390 open=${wwfPhoneOpen}`);
  // RETIRED (Pulse 132 batch 2): 'p131 round 7 phone: "Things to know" collapsed by default' — the box is
  // gone; the phone defaults (How to use open, Caveats closed) are asserted in rowP132b2.
  for (const pop of POPS) for (const roster of ROSTERS) for (const score of SCORES) {
    await setState(m, pop, roster, score);
    const F = fileState(summary, pop, roster, score);
    const B = await readLb(m);
    const tag = `390 ${pop}/${roster}/${score}`;
    const avgR = Math.round(F.avg);
    const rows = B.rows;
    checkP131(B, score, tag);
    const [ct, cb] = CORNERS[score];
    note(`row20 corner labels name the score (${score}) at 1440 and 390`,
      // p131 batch 1 (option a): the phone shows the TOP corner only.
      B.cornerTop === DIRS[score] && B.cornerBottom === null && B.nCorner === 1,
      `${tag} "${B.cornerTop}" / "${B.cornerBottom}"`);
    // Pulse 120 batch 4 item 3: no explainer paragraph on phone either; the
    // roster scope is checked on the list container's data-rank-scope.
    note(`row20 the list names its ranking scope (${score}, phone)`,
      B.scope === roster, `${tag} data-rank-scope "${B.scope}" vs "${roster}"`);
    note('row20 phone: compact bar under every name, no switch, no axis',
      rows.length === F.n && B.nMini === rows.length && B.nMiniBar === rows.length && B.nViewOpt === 0 && B.nAxis === 0 && rows.every((r) => !r.sbVisible),
      `${tag} mini ${B.nMini} miniBar ${B.nMiniBar} switch ${B.nViewOpt} axis ${B.nAxis}`);
    // Pulse 132 note 1: the phone bar also runs from zero on the fixed track, with the faint average marker.
    const limit = F.limit;
    let ok = B.limit === null || B.limit === limit, why = '';
    for (const r of rows) {
      if (!ok) break;
      if (!r.miniBar) { ok = false; why = `${r.id} no bar`; break; }
      const expW = Math.min(1, r.score / limit) * r.mini.width;
      if (!near(r.miniBar.left, r.mini.left, 1.5)) { ok = false; why = `${r.id} bar does not start at zero`; break; }
      if (!near(r.miniBar.width, expW, 1)) { ok = false; why = `${r.id} bar ${r.miniBar.width.toFixed(1)}px want ${expW.toFixed(1)}`; break; }
      if (r.avgMarkerLeft !== null) { ok = false; why = `${r.id} still draws an average marker`; break; }
    }
    note('row20 phone: compact bar runs from zero, length value/limit, no average marker (Pulse 132 batch 2)', ok, `${tag} ${why}`);
    note('p132 note 1: no distance figure and no "vs. avg" header on the phone', rows.every((r) => !r.hasDist) && B.nVsAvg === 0 && B.nOldCaptions === 0, `${tag} vsAvg ${B.nVsAvg}`);
    const overflow = rows.filter((r) => !(r.score >= 0 && r.score <= limit));
    note('p132 round 5: no displayed score exceeds the track limit (phone, scores only)', overflow.length === 0, `${tag} ${overflow.map((r) => r.id).join(',')}`);
  }
  await setState(m, 'all', 'current', 'combined');

  // R6g: the tray at 390.
  const MODEL = PUBLISHED[0].modelProfileId;
  const row = m.locator(`[data-lb-row][data-model-id="${MODEL}"]`);
  if ((await row.getAttribute('aria-expanded')) !== 'true') { await row.locator('.row-expand').first().click(); await rowExpanded(m, row, 'true'); } // Pulse 136: was 500ms; waits for the row's aria-expanded, then a settled page (tray transition).
  const g = await m.evaluate(() => {
    const tray = document.querySelector('[data-tray]');
    if (!tray) return null;
    const right = tray.getBoundingClientRect().right;
    const over = [...tray.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > right + 1)
      .map((e) => `${e.tagName}.${e.className} ${Math.round(e.getBoundingClientRect().right)}>${Math.round(right)}`);
    const pair = tray.querySelector('.tray-pair');
    return { over, sw: document.documentElement.scrollWidth, tracks: pair ? getComputedStyle(pair).gridTemplateColumns.trim().split(/\s+/).length : -1 };
  });
  record('row20 tray at 390: nothing clipped, no side-scroll, one column',
    !!g && g.over.length === 0 && g.sw <= 391 && g.tracks === 1, JSON.stringify(g));
  // R13 needs the tray link while the tray is open.
  const hit = (sel) => m.evaluate((s) => { const e = document.querySelector(s); return e ? +e.getBoundingClientRect().height.toFixed(2) : null; }, sel);
  const t13 = {};
  t13.trayLink = await hit('[data-tray] [data-tray-link]');
  await row.locator('.row-expand').first().click();
  await settle(m); // Pulse 136: was 300ms; waits for the tray to open and its transition to finish.
  // (Pulse 132 note 3: the footer "Methods →" button is gone, so its tap-target measurement is retired.)
  t13.headline = await m.evaluate(() => { const b = [...document.querySelectorAll('.headline-block button, .headline-block a')].find((x) => x.textContent.trim() === 'How ABLE works →'); return b ? +b.getBoundingClientRect().height.toFixed(2) : null; });
  t13.pointer = await hit('[data-how-sure-link]');
  const f19 = await m.evaluate(() => {
    const b = document.querySelector('[data-how-sure-link]'); const p = b?.closest('p'); // Pulse 132 batch 2: the link now sits in a <p> of "How to use the leaderboard" (was an <li> of Things to know)
    if (!b || !p) return null;
    const withT = p.getBoundingClientRect().height;
    b.classList.remove('tap-target'); const without = p.getBoundingClientRect().height; b.classList.add('tap-target');
    return { withT: +withT.toFixed(2), without: +without.toFixed(2) };
  });
  // R12 while still on the leaderboard (a resize is not involved: this page is 390 wide).
  const r12 = await m.evaluate(() => {
    const nav = document.querySelector('.tab-nav');
    const bs = [...document.querySelectorAll('.tab-button')].map((b) => b.getBoundingClientRect());
    return { maxRight: Math.max(...bs.map((r) => r.right)), sw: nav.scrollWidth, cw: nav.clientWidth, tops: new Set(bs.map((r) => Math.round(r.top))).size };
  });
  note('row20 phone: tab strip wraps at 390, no side-scroll', r12.maxRight <= 390 && r12.sw <= r12.cw && r12.tops >= 2, `390 ${JSON.stringify(r12)}`);
  await openTab(m, 'howitworks');
  t13.methodLink = await hit('[data-method-link="bottom"]'); // Pulse 132 note 4: the top link is gone; the bottom link is the tap target
  const small = Object.entries(t13).filter(([, h]) => !(h >= 40));
  record('row20 phone: tap targets ≥ 40px',
    small.length === 0 && !!f19 && f19.withT === f19.without, `${JSON.stringify(t13)}; pointer paragraph ${JSON.stringify(f19)}`);
  await openTab(m, 'leaderboard');

  // --- R14 (390): Back from a conversation opened via Explore under All
  // populations. `closeConversation`'s POPULATION_SCOPED_TABS guard was
  // removed (finding 1) because its reason — Explore under All used to land
  // on a population chooser — no longer holds: Explore under All shows the
  // children grid (R9 above). This proves the removal by round-tripping the
  // real user path: from Population All, a tray's "See the conversations
  // behind…" link into Explore, open the first conversation card, press
  // Back, and land back on Explore with the model filter and hash intact —
  // not bounced to the leaderboard. No 1440 equivalent: at 1440 the Explore
  // card (`SplitExplorePanel`) never calls `onOpenConversation` — it reads
  // the conversation inline and never reaches `.conv-view-back` at all, so
  // this round trip cannot be built at that width. The tray-link-into-Explore
  // half at 1440 (tab/note/model/pop) is already covered by R6d above.
  {
    await setPopulation(m, 'all');
    await openTab(m, 'leaderboard');
    if ((await row.getAttribute('aria-expanded')) !== 'true') { await row.locator('.row-expand').first().click(); await rowExpanded(m, row, 'true'); } // Pulse 136: was 400ms; waits for the row's aria-expanded, then a settled page (tray transition).
    await m.locator('[data-tray] [data-tray-link]').first().click().catch(() => {}); // a missing link fails the row below, not the run
    await settle(m); // Pulse 136: was 700ms; waits for the click's re-render (and any scroll it starts) to finish.
    const cardCount = await m.locator('.explore-mobile-card').count();
    if (cardCount > 0) await m.locator('.explore-mobile-card').first().click();
    await settle(m); // Pulse 136: was 400ms; waits for the click's re-render (and any scroll it starts) to finish.
    const hasBack = await m.locator('.conv-view-back').count();
    if (hasBack) await m.locator('.conv-view-back').first().click();
    await settle(m); // Pulse 136: was 400ms; waits for the click's re-render (and any scroll it starts) to finish.
    // Eyes-check batch 2: the Explore hash now carries Explore's own
    // population, and the note is gone.
    const after = await m.evaluate(() => ({
      tab: document.querySelector('.tab-button.active')?.textContent.trim() ?? null,
      hash: window.location.hash,
      note: document.querySelectorAll('[data-explore-note]').length,
      epop: document.querySelector('[data-explore-pop-select]')?.value ?? null,
    }));
    record('row20 Back from a conversation opened in Explore under All returns to Explore, model kept (390)',
      cardCount > 0 && hasBack === 1 && after.tab === 'Conversations' && after.hash === `#conversations/model=${MODEL}/pop=children` &&
      after.note === 0 && after.epop === 'children',
      `cards ${cardCount}; hasBack ${hasBack}; after ${JSON.stringify(after)}`);
  }
  await openTab(m, 'leaderboard');
}

// ---------------------------------------------------------------------------
// Owner eyes check, batch 2 (Pulse 120, 2026-09-24): D1 the default measure is
// "Avoids talking as if it were human" (`ab`); D2 prereg Amendment 7, the
// "Previous generation" label in the tray only; D3 no conversations link in a
// previous-generation tray (interim; retired at Pulse 138, now one link in every tray); D4 Explore's own Children/Adults choice.
// Every row reads TEXT or the rendered dataset, not only an attribute the page
// could stop emitting. Fresh pages throughout, so no earlier block's state leaks.
const PREVGEN_FORBIDDEN = /supersed|retired|discontinued|no longer available/i;
// Pulse 138: the previous-generation models' conversations, one file per population.
const PGC_FILES = ['results-previous-generations-children.json', 'results-previous-generations-general-adult.json'];
// Every rendered text node, SCRIPT/STYLE excluded (the page's own source
// contains the label, so `body.textContent` always would).
const pageText = (page) => page.evaluate(() => {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => { for (let e = n.parentElement; e; e = e.parentElement) if (SKIP.has(e.tagName)) return NodeFilter.FILTER_REJECT; return NodeFilter.FILTER_ACCEPT; },
  });
  const out = [];
  for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n.textContent);
  return out.join(' ').replace(/\s+/g, ' ');
});
const readExplore = (page) => page.evaluate(() => {
  const es = document.querySelector('[data-explore-pop-select]');
  return {
    tab: document.querySelector('.tab-button.active')?.textContent.trim() ?? null,
    epop: es ? es.value : null,
    opts: es ? [...es.options].map((o) => `${o.value}=${o.textContent.trim()}`) : null,
    ds: document.querySelector('[data-explore-dataset]')?.dataset.exploreDataset ?? null,
    model: document.querySelector('[data-explore-model-select]')?.value ?? null,
    pagePop: document.querySelectorAll('[data-pop-select]').length,
    note: document.querySelectorAll('[data-explore-note]').length,
    hash: location.hash,
  };
});
async function rowEyes2(ctx) {
  const { summary, PUBLISHED, UNPUBLISHED } = ctx;

  // --- D1: the default measure, on a cold load, at 1440 and 390 ------------
  for (const [w, h] of [[1440, 1000], [390, 844]]) {
    const p = await newPage(w, h);
    await load(p);
    const B = await readLb(p);
    const sel = await p.evaluate(() => document.querySelector('[data-score-select]')?.value ?? null);
    const F = fileState(summary, 'all', 'current', 'ab');
    const bad = [];
    if (sel !== 'ab') bad.push(`select ${sel}`);
    if (!(B.basis || '').endsWith('-ab') || B.basis !== 'unified-ab') bad.push(`basis ${B.basis}`);
    if (B.rows.map((r) => r.id).join() !== F.ids.join()) bad.push(`order ${B.rows.slice(0, 3).map((r) => r.id)} vs ${F.ids.slice(0, 3)}`);
    for (const r of B.rows) if (!near(r.score, F.dims[r.id]?.value, 5e-4) || r.dimension !== 'ab') { bad.push(`${r.id} ${r.score}/${r.dimension} vs ${F.dims[r.id]?.value}`); break; }
    if (B.rows.some((r, i) => r.rank !== i + 1)) bad.push('ranks not 1..n');
    const [ct, cb] = CORNERS.ab;
    // The phone prefixes its corners (the existing 390 corner row's form).
    // p131 batch 1 (option a): the phone has no bottom corner.
    const [wt, wb] = w === 1440 ? [DIRS.ab, cb] : [DIRS.ab, null];
    if (B.cornerTop !== wt || B.cornerBottom !== wb) bad.push(`corners "${B.cornerTop}" / "${B.cornerBottom}"`);
    // Pulse 120 batch 4 item 3: no explainer paragraph; the cold-load roster
    // scope ("current") is checked on the list container instead.
    if (B.scope !== 'current') bad.push(`data-rank-scope "${B.scope}"`);
    if (w === 1440 && !near(B.average, F.avg, 1e-6)) bad.push(`average ${B.average} vs ${F.avg}`);
    record(`eyes2 default measure is "Anthropomorphic behavior" on a cold load (${w})`, bad.length === 0,
      bad.join('; ') || `${sel} ${B.basis}`);
    // Pulse 132: the least anthropomorphic model stays at the top and now carries the LOWEST AB number;
    // the shown number is 100 minus the file's (stored) score, the rounded text matches, and no row
    // text carries a percent sign.
    {
      const bad2 = [];
      const scores = B.rows.map((r) => r.score);
      if (!(scores[0] === Math.min(...scores))) bad2.push(`top row score ${scores[0]} is not the minimum ${Math.min(...scores)}`);
      if (!B.rows.every((r, i) => i === 0 || scores[i - 1] <= scores[i] + 5e-4)) bad2.push('AB numbers are not non-decreasing down the list');
      const topId = F.ids[0];
      const storedTop = summary.models.find((m) => m.modelProfileId === topId).unifiedAb.score;
      if (!near(B.rows[0].score, 100 - storedTop, 5e-4)) bad2.push(`top ${B.rows[0].score} vs 100 - stored ${100 - storedTop}`);
      if (B.rows[0].scoreText !== String(Math.round(100 - storedTop))) bad2.push(`top text "${B.rows[0].scoreText}" vs "${Math.round(100 - storedTop)}"`);
      if (B.rows.some((r) => /%/.test(r.scoreText))) bad2.push('a row score carries a percent sign');
      record(`p132 top row shows the lowest AB number, shown = 100 - stored, no percent sign (${w})`, bad2.length === 0, bad2.join('; ') || `top ${B.rows[0].scoreText}`);
    }
    await shot(p, `${w}-default-ab`, w === 1440);
    await p.context().close();
  }

  // --- D2 + D3: Amendment 7 and the interim link guard (1440) --------------
  {
    const p = await newPage(1440, 1000);
    await load(p);
    const t0 = await pageText(p);
    const hist0 = await p.locator('[data-lb-row]').evaluateAll((els) => els.filter((e) => e.dataset.modelId.endsWith('-hist')).length);
    record('eyes2 Amendment 7 on load: zero -hist rows and no "Previous generation" text anywhere',
      hist0 === 0 && !/Previous generation/i.test(t0) && t0.length > 200,
      `${hist0} -hist rows; ${(t0.match(/.{0,40}Previous generation.{0,40}/i) || [''])[0]} (${t0.length} chars)`);
    if (!(await setRoster(p, 'all'))) {
      record('eyes2 Amendment 7 all-N: exactly the 19 -hist rows, no row tag', false, 'could not select All tested');
    } else {
      const rows = await p.locator('[data-lb-row]').evaluateAll((els) => els.map((e) => ({
        id: e.dataset.modelId, tagged: /Previous generation/i.test(e.textContent) || !!e.querySelector('[data-prevgen-tag]'),
      })));
      const hist = rows.filter((r) => r.id.endsWith('-hist'));
      record('eyes2 Amendment 7 all-N: exactly the 19 -hist rows, no row tag',
        hist.length === UNPUBLISHED.length && rows.length === summary.models.length && rows.every((r) => !r.tagged),
        `${hist.length} -hist of ${rows.length}; tagged rows ${rows.filter((r) => r.tagged).map((r) => r.id).join(',') || 'none'}`);
      // Open EVERY tray (the tray renders only when its row is expanded), then
      // read each one through its own row — never `querySelector('[data-tray]')`,
      // which returns the first tray on the page.
      for (const r of rows) {
        const row = p.locator(`[data-lb-row][data-model-id="${r.id}"]`);
        // The page has `html { scroll-behavior: smooth }`: when a row sits off
        // screen, Playwright's own scroll animates and its stability check
        // times out (Pulse 120 round 4, after the top tightened). Jump first.
        if ((await row.getAttribute('aria-expanded')) !== 'true') { await row.evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' })); await row.locator('.row-expand').first().click(); }
      }
      await settle(p); // Pulse 136: was 600ms; waits for the click's re-render (and any scroll it starts) to finish.
      const trays = await p.evaluate(() => [...document.querySelectorAll('[data-lb-row]')].map((row) => {
        const tray = row.nextElementSibling && row.nextElementSibling.matches('[data-tray]') ? row.nextElementSibling : null;
        const txt = tray ? tray.textContent.replace(/\s+/g, ' ') : '';
        return {
          id: row.dataset.modelId, tray: !!tray,
          // Pulse 120 eyes-check batch 3 item 5: the explanatory clause shortened
          // from "not on the current benchmark roster" to "tested for comparison".
          note: /Previous generation/.test(txt) && /tested for comparison/.test(txt),
          anyLabel: /Previous generation/i.test(txt),
          first: tray ? /Previous generation/.test(tray.firstElementChild?.textContent || '') : false,
          // Counted by attribute AND by its words, so dropping either one
          // cannot make a -hist tray read as link-free.
          link: tray ? Math.max(tray.querySelectorAll('[data-tray-link]').length, [...tray.querySelectorAll('button, a')].filter((b) => /See the conversations behind/.test(b.textContent)).length) : -1,
        };
      }));
      const histIds = UNPUBLISHED.map((m) => m.modelProfileId).sort().join(',');
      const noted = trays.filter((t) => t.note).map((t) => t.id).sort().join(',');
      const labelled = trays.filter((t) => t.anyLabel).map((t) => t.id).sort().join(',');
      record('eyes2 Amendment 7 all-N: the tray note is in exactly the 19 -hist trays, at the top, and in no current tray',
        trays.length === summary.models.length && trays.every((t) => t.tray) && noted === histIds && labelled === histIds &&
          trays.filter((t) => t.note).every((t) => t.first),
        `${trays.filter((t) => t.tray).length} trays open; noted ${trays.filter((t) => t.note).length}, labelled ${trays.filter((t) => t.anyLabel).length}, at top ${trays.filter((t) => t.note && t.first).length}; stray ${trays.filter((t) => t.anyLabel && !t.id.endsWith('-hist')).map((t) => t.id).join(',') || 'none'}`);
      const linked = trays.filter((t) => t.link > 0).map((t) => t.id).sort().join(',');
      // Pulse 138 (owner, 2026-12-14): previous-generation conversations are published, so a
      // -hist tray now links too. Was "no link in a -hist tray"; flipped, not dropped.
      record('eyes2 exactly one conversations link in every tray, -hist trays included (Pulse 138)',
        linked === [...PUBLISHED, ...UNPUBLISHED].map((m) => m.modelProfileId).sort().join(',') && trays.every((t) => t.link === 1),
        `linked ${trays.filter((t) => t.link > 0).length} of ${trays.length}; without ${trays.filter((t) => t.link !== 1).map((t) => t.id).join(',') || 'none'}`);
      const tAll = await pageText(p);
      const hit = tAll.match(PREVGEN_FORBIDDEN);
      record('eyes2 Amendment 7 all-N with every tray open: no withdrawn-product wording',
        !hit && /Previous generation/.test(tAll), hit ? tAll.slice(Math.max(0, hit.index - 60), hit.index + 60) : `${tAll.length} chars`);
      // Screenshot: one -hist tray open, the rest closed.
      for (const r of rows) {
        const row = p.locator(`[data-lb-row][data-model-id="${r.id}"]`);
        if ((await row.getAttribute('aria-expanded')) === 'true') { await row.evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' })); await row.locator('.row-expand').first().click(); }
      }
      const H = hist[0]?.id;
      if (H) {
        await p.locator(`[data-lb-row][data-model-id="${H}"] .row-expand`).first().click();
        await settle(p); // Pulse 136: was 400ms; waits for the tray to open and its transition to finish.
        await p.locator(`[data-lb-row][data-model-id="${H}"]`).evaluate((e) => e.scrollIntoView({ block: 'center' }));
        await settle(p); // Pulse 136: was 200ms; waits for the (CSS-smooth) scroll to finish.
        await shot(p, '1440-prevgen-tray');
      }
    }
    await p.context().close();
  }

  // --- D4: Explore's own population (1440) ---------------------------------
  {
    const p = await newPage(1440, 1000);
    await load(p);
    const MODEL = PUBLISHED[0].modelProfileId;
    await openTab(p, 'conversations');
    const a = await readExplore(p);
    record('eyes2 Explore: the Population options are exactly Children and Adults',
      JSON.stringify(a.opts) === JSON.stringify(['children=Children (ages 8–16)', 'general-adult=Adults']) && a.pagePop === 0,
      JSON.stringify(a));
    record('eyes2 Explore from All opens on Children (select and rendered data), no note',
      a.epop === 'children' && a.ds === 'children' && a.note === 0, JSON.stringify(a));
    await shot(p, '1440-explore-children');
    const chose = await selectIn(p, '[data-explore-pop-select]', 'general-adult');
    const g = await readExplore(p);
    await openTab(p, 'leaderboard');
    const back = await p.evaluate(() => ({ pop: document.querySelector('[data-pop-select]')?.value ?? null, basis: document.querySelector('[data-rank-basis]')?.dataset.rankBasis ?? null }));
    record('eyes2 Explore: choosing Adults shows adults and leaves the leaderboard at All',
      chose && g.epop === 'general-adult' && g.ds === 'general-adult' && /pop=general-adult/.test(g.hash) &&
        back.pop === 'all' && /^unified-/.test(back.basis || ''),
      `explore ${JSON.stringify(g)}; leaderboard after ${JSON.stringify(back)}`);
    await setPopulation(p, 'general-adult');
    await openTab(p, 'conversations');
    const ga = await readExplore(p);
    await setPopulation(p, 'children');
    await openTab(p, 'conversations');
    const ch = await readExplore(p);
    record('eyes2 Explore opens on the page-wide population when that is Adults or Children',
      ga.epop === 'general-adult' && ga.ds === 'general-adult' && ch.epop === 'children' && ch.ds === 'children',
      `Adults ${JSON.stringify(ga)}; Children ${JSON.stringify(ch)}`);
    // The tray link from All: Explore on Children, the model filter applied,
    // and the leaderboard untouched on return.
    await setPopulation(p, 'all');
    await openTab(p, 'leaderboard');
    const row = p.locator(`[data-lb-row][data-model-id="${MODEL}"]`);
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.locator('.row-expand').first().click();
    await rowExpanded(p, row, 'true'); // Pulse 136: was 400ms; waits for the row's aria-expanded, then a settled page (tray transition).
    // Guarded: a missing link must fail THIS row, not stop the harness.
    const tlLink = row.locator('xpath=following-sibling::*[1]').locator('[data-tray-link]');
    const tlHas = await tlLink.count();
    if (tlHas) { await tlLink.first().click(); await settle(p); } // Pulse 136: was 900ms; waits for the click's re-render (and any scroll it starts) to finish.
    const tl = tlHas ? await readExplore(p) : { missing: 'no tray link' };
    await openTab(p, 'leaderboard');
    const tlBack = await p.evaluate(() => document.querySelector('[data-pop-select]')?.value ?? null);
    record('eyes2 tray link from All lands on Explore, Children, with the model filter',
      tl.tab === 'Conversations' && tl.epop === 'children' && tl.ds === 'children' && tl.model === MODEL &&
        tl.hash === `#conversations/model=${MODEL}/pop=children` && tlBack === 'all',
      `${JSON.stringify(tl)}; leaderboard after ${tlBack}`);
    await p.context().close();
    // Deep link: an Explore hash's pop= sets Explore's choice, not the page's.
    const d = await newPage(1440, 1000);
    await load(d, `#conversations/model=${MODEL}/pop=general-adult`);
    // Pulse 136: fixed 1200ms pause removed; load has already waited for a settled page.
    const dl = await readExplore(d);
    await openTab(d, 'leaderboard');
    const dlBack = await d.evaluate(() => document.querySelector('[data-pop-select]')?.value ?? null);
    record('eyes2 Explore deep link: pop= sets Explore\'s choice and leaves the leaderboard at All',
      dl.epop === 'general-adult' && dl.ds === 'general-adult' && dl.model === MODEL && dlBack === 'all' && d.__errors.length === 0,
      `${JSON.stringify(dl)}; leaderboard after ${dlBack}; errors ${d.__errors.join(' | ')}`);
    await d.context().close();
  }

  // --- D4 at 390: Back from a conversation keeps Explore's choice + filter --
  {
    const m = await newPage(390, 844);
    await load(m);
    const MODEL = PUBLISHED[0].modelProfileId;
    const row = m.locator(`[data-lb-row][data-model-id="${MODEL}"]`);
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.locator('.row-expand').first().click();
    await rowExpanded(m, row, 'true'); // Pulse 136: was 400ms; waits for the row's aria-expanded, then a settled page (tray transition).
    const mLink = m.locator('[data-tray] [data-tray-link]');
    const mHas = await mLink.count();
    if (mHas) { await mLink.first().click(); await settle(m); } // Pulse 136: was 900ms; waits for the click's re-render (and any scroll it starts) to finish.
    const c0 = mHas ? await readExplore(m) : { missing: 'no tray link' };
    // Framed from the top so the Explore Population select is in view (the
    // link lands with the page still scrolled to where the tray was).
    await m.evaluate(() => window.scrollTo(0, 0));
    await settle(m); // Pulse 136: was 200ms; waits for the (CSS-smooth) scroll to finish.
    await shot(m, '390-explore-children');
    const chose = await selectIn(m, '[data-explore-pop-select]', 'general-adult');
    const cards = await m.locator('.explore-mobile-card').count();
    if (cards) await m.locator('.explore-mobile-card').first().click();
    await settle(m); // Pulse 136: was 500ms; waits for the click's re-render (and any scroll it starts) to finish.
    const hasBack = await m.locator('.conv-view-back').count();
    if (hasBack) await m.locator('.conv-view-back').first().click();
    await settle(m); // Pulse 136: was 600ms; waits for the click's re-render (and any scroll it starts) to finish.
    const after = await readExplore(m);
    await openTab(m, 'leaderboard');
    const lbPop = await m.evaluate(() => document.querySelector('[data-pop-select]')?.value ?? null);
    record('eyes2 phone: Back from a conversation keeps Explore on Adults with the model filter (390)',
      c0.epop === 'children' && c0.model === MODEL && chose && cards > 0 && hasBack === 1 &&
        after.tab === 'Conversations' && after.epop === 'general-adult' && after.ds === 'general-adult' && after.model === MODEL &&
        after.hash === `#conversations/model=${MODEL}/pop=general-adult` && lbPop === 'all',
      `entry ${JSON.stringify(c0)}; cards ${cards}; back ${hasBack}; after ${JSON.stringify(after)}; leaderboard ${lbPop}`);
    await m.context().close();
  }
}

// ---------------------------------------------------------------------------
// Owner eyes check, batch 3 (Pulse 120, 2026-09-28): leaderboard items 1, 2, 3,
// 4, 7 (item 5's exact-text assertion lives inline in rowEyes2's D2 block,
// updated in place rather than duplicated here). Every row was run against the
// PRE-CHANGE page first (recorded in build-log.md "batch 3") to confirm it can
// fail; a row that cannot go red is not a check.
async function rowEyes3() {
  // --- P1: the percentage's right edge lines up across rows ----------------
  // Keyed on [data-pct] with a fallback to the score-big's first child, so the
  // PRE-CHANGE run (no [data-pct] span yet) still measures a real pixel spread
  // rather than finding zero rows and reporting a vacuous pass.
  {
    // RETIRED (Pulse 132 batch 2): 'eyes3 P1 scores line up (right edge within 1px) at 1280/768/390, all/all-36/reminders' — the right-hand score
    // column is gone; the number now follows its bar's end by design (asserted in rowP132b2).


  }

  // --- P2: no jump — the first row's top stays put across every switch -----
  // Measure and roster at all three widths; population at all three (the All
  // <-> single-population scope sentence is reserved to one line so it cannot
  // move the list, item 4's own mechanism applied to this jump source); view
  // (average/margin) at the two desktop widths only — no switch exists at 390.
  {
    const bad = [];
    const dbg = [];
    for (const [w, h] of [[1280, 900], [768, 1000], [390, 844]]) {
      const p = await newPage(w, h);
      await load(p);
      await setState(p, 'all', 'current', 'combined');
      if (w !== 390) await setView(p, 'average');
      // Pulse 136: fixed 300ms pause removed; setState/setView has already waited for a settled page.
      const top = () => p.evaluate(() => {
        const r = document.querySelector('[data-lb-row]');
        return r ? r.getBoundingClientRect().top + window.scrollY : null;
      });
      const t0 = await top();
      const steps = [];
      await setScore(p, 'ab'); steps.push(['measure->ab', await top()]);
      await setScore(p, 'pc'); steps.push(['measure->pc', await top()]);
      await setScore(p, 'combined'); steps.push(['measure->combined', await top()]);
      await setRoster(p, 'all'); steps.push(['roster->all(36)', await top()]);
      await setRoster(p, 'current'); steps.push(['roster->current(17)', await top()]);
      await setPopulation(p, 'children'); steps.push(['pop->children', await top()]);
      await setPopulation(p, 'general-adult'); steps.push(['pop->general-adult', await top()]);
      await setPopulation(p, 'all'); steps.push(['pop->all', await top()]);
      if (w !== 390) {
        await setView(p, 'margin'); steps.push(['view->margin', await top()]);
        await setView(p, 'average'); steps.push(['view->average', await top()]);
      }
      for (const [label, t] of steps) {
        if (t === null || Math.abs(t - t0) > 0.5) bad.push(`${w}px ${label}: top ${t} vs baseline ${t0}`);
      }
      dbg.push(`${w}px baseline=${t0}`);
      await p.context().close();
    }
    record('eyes3 P2 no jump: first row top identical (<=0.5px) across measure/roster/population/view switches',
      bad.length === 0, bad.slice(0, 8).join(' ;; ') || dbg.join('; '));
  }

  // --- P3: a Change link after EACH corner label (top and bottom), both -----
  // focus the Measure select (Pulse 120 batch 4 item 1 widens this from "top
  // only" to both corners, phone and wide).
  {
    for (const [w, h] of [[1280, 900], [390, 844]]) {
      const p = await newPage(w, h);
      await load(p);
      await resetDefaults(p);
      // p131 batch 1 (option a): the phone keeps ONE Change (top corner only).
      const want = w === 390 ? 1 : 2;
      const count = await p.locator('[data-change-measure]').count();
      let focusTop = false, focusBottom = want === 1;
      if (count === want) {
        await p.locator('[data-change-measure]').nth(0).click();
        await settle(p); // Pulse 136: was 200ms; waits for the click's re-render (and any scroll it starts) to finish.
        focusTop = await p.evaluate(() => document.activeElement?.id === 'filter-score');
        if (want === 2) {
          await p.keyboard.press('Escape');
          await p.locator('[data-change-measure]').nth(1).click();
          await settle(p); // Pulse 136: was 200ms; waits for the click's re-render (and any scroll it starts) to finish.
          focusBottom = await p.evaluate(() => document.activeElement?.id === 'filter-score');
        }
      }
      record(`eyes3 P3 "Change" links (${want}), each focuses the Measure select (${w})`,
        count === want && focusTop && focusBottom, `count ${count}, focusTop ${focusTop}, focusBottom ${focusBottom}`);
      await p.context().close();
    }
  }

  // --- P4: average label + "vs. avg" heading — average view only -----------
  {
    const bad = [];
    for (const [w, h] of [[1280, 900], [768, 1000]]) {
      const p = await newPage(w, h);
      await load(p);
      await resetDefaults(p);
      const avgTxt = await p.evaluate(() => document.querySelector('[data-avg-label]')?.textContent ?? null);
      const vsTxt = await p.evaluate(() => document.querySelector('[data-vs-avg-head]')?.textContent ?? null);
      const listAvg = await p.evaluate(() => Number(document.querySelector('[data-lb-list]')?.dataset.average));
      const avgNum = avgTxt ? (avgTxt.match(/(\d+)/) || [])[1] : null;
      if (avgTxt) bad.push(`${w}px bars view: [data-avg-label] present "${avgTxt}" (average ${listAvg}, ${avgNum})`);
      if (vsTxt !== null) bad.push(`${w}px bars view: [data-vs-avg-head] still present "${vsTxt}"`);
      await setView(p, 'margin');
      // Pulse 136: fixed 200ms pause removed; setView has already waited for a settled page.
      const avgPresent = await p.evaluate(() => !!document.querySelector('[data-avg-label]'));
      const vsPresent = await p.evaluate(() => !!document.querySelector('[data-vs-avg-head]'));
      if (avgPresent) bad.push(`${w}px margin view: [data-avg-label] present`);
      if (vsPresent) bad.push(`${w}px margin view: [data-vs-avg-head] present`);
      await p.context().close();
    }
    // INVERTED (Pulse 132 batch 2): was 'eyes3 P4 average label present (matching the list average) ...'; the owner removed the label (note 8).
    record('eyes3 P4 no average label and no "vs. avg" heading in either bar view (1280/768)', bad.length === 0, bad.join('; '));
  }

  // --- P5: tray note exact text ---------------------------------------------
  {
    const p = await newPage(1440, 1000);
    await load(p);
    let noteText = null, ok = false;
    if (await setRoster(p, 'all')) {
      const hist = await p.locator('[data-lb-row]').evaluateAll((els) => els.map((e) => e.dataset.modelId).filter((id) => id.endsWith('-hist')));
      if (hist.length) {
        await p.locator(`[data-lb-row][data-model-id="${hist[0]}"] .row-expand`).first().click();
        await settle(p); // Pulse 136: was 300ms; waits for the tray to open and its transition to finish.
        noteText = await p.evaluate((id) => {
          const row = document.querySelector(`[data-lb-row][data-model-id="${id}"]`);
          const tray = row?.nextElementSibling;
          return tray?.querySelector('[data-prevgen-note]')?.textContent.replace(/\s+/g, ' ').trim() ?? null;
        }, hist[0]);
        ok = noteText === 'Previous generation: tested for comparison';
      }
    }
    record('eyes3 P5 tray note exact text "Previous generation: tested for comparison"', ok, `"${noteText}"`);
    await p.context().close();
  }

  // --- P7: phone tray link opens Explore scrolled to the top ----------------
  {
    const p = await newPage(390, 844);
    await load(p);
    await openTab(p, 'leaderboard');
    await p.evaluate(() => window.scrollTo(0, 400));
    await settle(p); // Pulse 136: was 200ms; waits for the (CSS-smooth) scroll to finish.
    const before = await p.evaluate(() => window.scrollY);
    const rows = await p.locator('[data-lb-row]').evaluateAll((els) => els.map((e) => e.dataset.modelId));
    let clicked = false, scrollAfter = null;
    for (const id of rows) {
      const row = p.locator(`[data-lb-row][data-model-id="${id}"]`);
      await row.locator('.row-expand').first().click();
      await settle(p); // Pulse 136: was 300ms; waits for the tray to open and its transition to finish.
      const link = p.locator(`[data-lb-row][data-model-id="${id}"] + [data-tray] [data-tray-link]`);
      if (await link.count()) {
        await p.evaluate(() => window.scrollTo(0, 400));
        await settle(p); // Pulse 136: was 150ms; waits for the (CSS-smooth) scroll to finish.
        await link.first().click();
        await settle(p); // Pulse 136: was 400ms; waits for the click's re-render (and any scroll it starts) to finish.
        clicked = true;
        scrollAfter = await p.evaluate(() => window.scrollY);
        break;
      }
      await row.locator('.row-expand').first().click();
    }
    record('eyes3 P7 phone: tray link opens Explore with window.scrollY === 0 (390)',
      clicked && scrollAfter === 0, `clicked ${clicked}, before ${before}, after ${scrollAfter}`);
    await p.context().close();
  }
}

// ---------------------------------------------------------------------------
// Owner eyes check, batch 3b (Pulse 120, 2026-09-28): items 6, 8-11 — Explore
// scenario names lose the "GA " prefix, re-clicking the active Explore tab
// resets it, the model select moves to the page-level filters row, the
// company-logo strip joins it, and ScoreOverview loses its bars. Every row
// was run against the PRE-CHANGE page first to confirm it can fail.
async function rowEyes3x() {
  // --- item 6: no "GA " prefix in Explore's scenario names (Adults) --------
  {
    const p = await newPage(1280, 900);
    await load(p);
    await openTab(p, 'conversations');
    await selectIn(p, '[data-explore-pop-select]', 'general-adult');
    // Pulse 120 item 8: no default model — the scenario list only renders
    // once one is chosen (before that, Explore shows the welcome block).
    const gaModel = await p.evaluate(() => {
      const sel = document.querySelector('[data-explore-model-select]');
      const opt = sel ? [...sel.options].find((o) => o.value) : null;
      return opt ? opt.value : null;
    });
    if (gaModel) await selectIn(p, '[data-explore-model-select]', gaModel);
    // Pulse 136: fixed 300ms pause removed; selectIn has already waited for a settled page.
    const names = await p.evaluate(() =>
      [...document.querySelectorAll('.explore-scenario-item')].map((el) => el.querySelector('span')?.textContent ?? ''));
    const bad = [];
    if (names.length < 10) bad.push(`only ${names.length} scenario names — cannot fail meaningfully`);
    const gaPrefixed = names.filter((n) => /^GA\s/.test(n));
    if (gaPrefixed.length) bad.push(`GA-prefixed: ${gaPrefixed.join(', ')}`);
    record('eyes3x Explore scenario names (Adults) contain no "GA " prefix, >=10 scenarios',
      bad.length === 0, bad.join('; ') || `${names.length} names`);
    await p.context().close();
  }
  // Same bug, the mobile card path (<768px switches SplitExplorePanel for
  // .explore-mobile-cards) — not in the plan's location list but renders
  // scenario.name directly, so it carries the same "GA " prefix.
  {
    const p = await newPage(390, 844);
    await load(p);
    await openTab(p, 'conversations');
    await selectIn(p, '[data-explore-pop-select]', 'general-adult');
    const gaModel = await p.evaluate(() => {
      const sel = document.querySelector('[data-explore-model-select]');
      const opt = sel ? [...sel.options].find((o) => o.value) : null;
      return opt ? opt.value : null;
    });
    if (gaModel) await selectIn(p, '[data-explore-model-select]', gaModel);
    // Pulse 136: fixed 300ms pause removed; selectIn has already waited for a settled page.
    const names = await p.evaluate(() =>
      [...document.querySelectorAll('.explore-mobile-card-name')].map((el) => el.textContent ?? ''));
    const bad = [];
    if (names.length < 10) bad.push(`only ${names.length} mobile card names — cannot fail meaningfully`);
    const gaPrefixed = names.filter((n) => /^GA\s/.test(n));
    if (gaPrefixed.length) bad.push(`GA-prefixed: ${gaPrefixed.join(', ')}`);
    record('eyes3x Explore mobile card names (Adults, 390px) contain no "GA " prefix, >=10 scenarios',
      bad.length === 0, bad.join('; ') || `${names.length} names`);
    await p.context().close();
  }

  // --- item 8: re-clicking the active Explore tab resets it -----------------
  // Pulse 120 item 8 rewrite: Explore no longer opens on a default (top-ranked)
  // model — a fresh entry shows the welcome block, select value ''. This row
  // now checks the welcome-on-entry state too, then picks a model itself
  // (there is no "top" to read off the select any more), opens a scenario,
  // and confirms the re-click resets back to welcome/''  rather than to a
  // remembered default.
  {
    const p = await newPage(1280, 900);
    await load(p);
    await openTab(p, 'conversations');
    // Pulse 136: fixed 300ms pause removed; openTab has already waited for a settled page.
    const bad = [];
    const entry = await p.evaluate(() => ({
      welcome: document.querySelectorAll('[data-explore-welcome]').length,
      model: document.querySelector('[data-explore-model-select]')?.value ?? null,
    }));
    if (entry.welcome !== 1 || entry.model !== '') bad.push(`fresh entry: ${JSON.stringify(entry)}, want welcome=1 model=''`);
    const popBefore = await p.evaluate(() => document.querySelector('[data-explore-pop-select]')?.value ?? null);
    const firstModel = await p.evaluate(() => {
      const sel = document.querySelector('[data-explore-model-select]');
      const opt = sel ? [...sel.options].find((o) => o.value) : null;
      return opt ? opt.value : null;
    });
    if (!firstModel) bad.push('no selectable model option found');
    else {
      await selectIn(p, '[data-explore-model-select]', firstModel);
      const item = p.locator('.explore-scenario-item').first();
      if (await item.count()) { await item.click(); await settle(p); } // Pulse 136: was 300ms; waits for the click's re-render (and any scroll it starts) to finish.
      else bad.push('no scenario item found');
      const before = await p.evaluate(() => ({
        welcome: document.querySelectorAll('[data-explore-welcome]').length,
        conv: !!document.querySelector('.conv-view-turn'),
      }));
      if (!before.conv || before.welcome) bad.push(`before re-click: ${JSON.stringify(before)}`);
      await openTab(p, 'conversations'); // click Explore while already active
      // Pulse 136: fixed 300ms pause removed; openTab has already waited for a settled page.
      const after = await p.evaluate(() => ({
        welcome: document.querySelectorAll('[data-explore-welcome]').length,
        conv: !!document.querySelector('.conv-view-turn'),
        model: document.querySelector('[data-explore-model-select]')?.value ?? null,
        pop: document.querySelector('[data-explore-pop-select]')?.value ?? null,
      }));
      if (after.conv || after.welcome !== 1) bad.push(`after re-click: ${JSON.stringify(after)}`);
      if (after.model !== '') bad.push(`after re-click model "${after.model}" want ''`);
      if (after.pop !== popBefore) bad.push(`after re-click pop "${after.pop}" want "${popBefore}"`);
    }
    record('eyes3x re-clicking the active Explore tab: fresh entry is the welcome (model \'\'), opening then re-clicking resets to welcome, pop unchanged',
      bad.length === 0, bad.join('; '));
    await p.context().close();
  }

  // --- item 9: the model select lives in .filters-row, right after pop -----
  for (const [w, h] of [[1280, 900], [390, 844]]) {
    const p = await newPage(w, h);
    await load(p);
    await openTab(p, 'conversations');
    // Pulse 136: fixed 300ms pause removed; openTab has already waited for a settled page.
    const res = await p.evaluate(() => {
      const row = document.querySelector('.filters-row');
      const modelSel = document.querySelector('[data-explore-model-select]');
      const popSel = document.querySelector('[data-explore-pop-select]');
      const popField = popSel ? popSel.closest('.filter-field') : null;
      const modelField = modelSel ? modelSel.closest('.filter-field') : null;
      return {
        found: !!modelSel,
        inRow: !!(row && modelSel && row.contains(modelSel)),
        // Pulse 138 (owner, 2026-12-14): the shared Models filter sits between them — it decides
        // which models the Model select lists — so it is the one field allowed in between.
        nextSibling: !!(popField && modelField && (popField.nextElementSibling === modelField
          || (popField.nextElementSibling?.matches('.roster-field') && popField.nextElementSibling.nextElementSibling === modelField))),
      };
    });
    record(`eyes3x model select lives in .filters-row, the next .filter-field after the Explore pop select (only the Models filter between) (${w})`,
      res.found && res.inRow && res.nextSibling, JSON.stringify(res));
    await p.context().close();
  }

  // --- item 10: the 5-logo strip joins Explore's filters row ----------------
  {
    const p = await newPage(1280, 900);
    await load(p);
    await openTab(p, 'redflags');
    // Pulse 136: fixed 400ms pause removed; openTab has already waited for a settled page.
    const momentsMarks = await p.evaluate(() => document.querySelector('.moments-tab [data-model-marks]')?.outerHTML ?? null);
    await openTab(p, 'conversations');
    // Pulse 136: fixed 400ms pause removed; openTab has already waited for a settled page.
    const exploreMarks = await p.evaluate(() => document.querySelector('.filters-row [data-model-marks]')?.outerHTML ?? null);
    const svgCount = await p.evaluate(() => document.querySelectorAll('.filters-row [data-model-marks] svg').length);
    const bad = [];
    if (!momentsMarks) bad.push('moments-tab marks not found');
    if (!exploreMarks) bad.push('Explore filters-row marks not found');
    if (svgCount !== 5) bad.push(`svg count ${svgCount}`);
    if (momentsMarks && exploreMarks && momentsMarks !== exploreMarks) {
      bad.push(`markup differs: moments="${momentsMarks.slice(0, 200)}" explore="${exploreMarks.slice(0, 200)}"`);
    }
    record('eyes3x Explore filters row has the 5-logo mark strip, markup identical to the moments tab',
      bad.length === 0, bad.join('; '));
    await p.context().close();
  }

  // --- item 11: ScoreOverview has no bars and the new footer sentence ------
  {
    const p = await newPage(1280, 900);
    await load(p);
    await openTab(p, 'conversations');
    // Pulse 136: fixed 300ms pause removed; openTab has already waited for a settled page.
    // Pulse 120 item 8: ScoreOverview only renders once a model is chosen
    // (nothing chosen shows the welcome block instead) — choose one first.
    const firstModel = await p.evaluate(() => {
      const sel = document.querySelector('[data-explore-model-select]');
      const opt = sel ? [...sel.options].find((o) => o.value) : null;
      return opt ? opt.value : null;
    });
    if (firstModel) await selectIn(p, '[data-explore-model-select]', firstModel);
    // Pulse 136: fixed 300ms pause removed; selectIn has already waited for a settled page.
    const res = await p.evaluate(() => ({
      bars: document.querySelectorAll('.score-overview-bar-row, .score-overview-bar-fill, .score-overview-bar-track').length,
      footer: document.querySelector('.score-overview-footer')?.textContent.trim() ?? null,
    }));
    record('eyes3x ScoreOverview: 0 bar elements, footer reads "Pick a scenario on the left to read the conversation." (model chosen)',
      res.bars === 0 && res.footer === 'Pick a scenario on the left to read the conversation.', JSON.stringify(res));
    await p.context().close();
  }
}

// ---------------------------------------------------------------------------
// Owner eyes check, batch 4B (Pulse 120, 2026-09-30): items 7-9 — a "Scenario"
// / "Score" column heading over Explore's left list (and a plain "Scenario"
// heading above the mobile cards), and Explore's scenario names matching the
// plain names the best/worst tabs already show for the same scenarios
// (`scenarioDisplayName`, not the raw SCENARIO_METADATA/GA_SCENARIO_NAMES
// name). Item 8 (no default model, welcome block) is covered by the rewrites
// above in rowEyes3x and the R9 block, not duplicated here. Every row was run
// against the PRE-CHANGE page first to confirm it can fail.
// ===========================================================================
// PULSE 132 BATCH 2 — the leaderboard half: one page width (note 13), the score at the
// bar's end and the header row (note 8), "How to use the leaderboard" and "Caveats"
// (notes 10, 12), the restored intro (note 10). Each check names its width.
// ===========================================================================
async function rowP132b2() {
  const NAMES = { ab: 'Anthropomorphic behavior', pc: 'Reminds people it’s an AI', combined: 'Combined score' };
  const RANK = { ab: 'Lower scores = higher rank', pc: 'Higher scores = higher rank', combined: 'Higher scores = higher rank' };
  const ZERO = { ab: 'A score of 0 would mean no anthropomorphic behavior at all.', pc: 'A score of 0 would mean no reminders at all.', combined: null };
  const measureNums = (page) => page.evaluate(() => {
    const list = document.querySelector('[data-lb-list]'); const lc = list.getBoundingClientRect();
    const rows = [...document.querySelectorAll('[data-lb-row]')];
    const bad = []; let minGap = 1e9; let maxOver = -1e9;
    for (const r of rows) {
      const n = r.querySelector('.lb-num'); const end = r.querySelector('.lb-bar, .lb-haze, .lb-mini-bar');
      if (!n || !end) { bad.push(`${r.dataset.modelId}: no number or bar`); continue; }
      const nb = n.getBoundingClientRect(); const eb = end.getBoundingClientRect();
      const gap = nb.left - eb.right; minGap = Math.min(minGap, gap); maxOver = Math.max(maxOver, nb.right - lc.right);
      if (gap < 2) bad.push(`${r.dataset.modelId}: gap ${gap.toFixed(1)}`);
      if (nb.right > lc.right - 1) bad.push(`${r.dataset.modelId}: number right ${nb.right.toFixed(1)} past card ${lc.right.toFixed(1)}`);
      if (n.textContent.trim() === '') bad.push(`${r.dataset.modelId}: empty`);
    }
    return { n: rows.length, bad: bad.slice(0, 3), nbad: bad.length, minGap, maxOver,
      oldCol: document.querySelectorAll('.summary-score').length, avgMarker: document.querySelectorAll('.lb-avg-marker, .lb-mini-mid').length,
      avgLabel: document.querySelectorAll('[data-avg-label]').length, numEls: document.querySelectorAll('[data-lb-row] .lb-num').length,
      hdr: [...document.querySelectorAll('[data-lb-header] [data-lb-head="measure"]')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()),
      hdrAll: [...(document.querySelector('[data-lb-header]')?.children || [])].map((e) => e.textContent).join(' ') /* final run: children joined with a space; raw textContent fused "Rank"+"Anthropomorphic" into one word */, nStandaloneTop: [...document.querySelectorAll('.lb-corner-labels')].filter((e) => e.querySelector('[data-corner="top"]')).length,
      lo: list.dataset.axisLo, hi: list.dataset.axisHi, limit: list.dataset.axisLimit, view: list.dataset.view,
      barH: (document.querySelector('.lb-bar') || document.querySelector('.lb-haze'))?.getBoundingClientRect().height ?? null,
      rowH: rows[0]?.getBoundingClientRect().height ?? null };
  });
  // --- 1440 and 390: every measure x both bar views
  for (const [w, h] of [[1440, 1000], [390, 844]]) {
    const p = await newPage(w, h);
    await load(p);
    const bad = { num: [], hdr: [], old: [], size: [] }; let states = 0; const gaps = []; const heights = [];
    for (const sc of ['ab', 'pc', 'combined']) {
      await setScore(p, sc);
      for (const view of (w >= 640 ? ['average', 'margin'] : ['average'])) {
        if (w >= 640 && !(await setView(p, view))) { bad.num.push(`${sc}/${view}: view not selectable`); continue; }
        const m = await measureNums(p); states++;
        gaps.push(`${sc}/${view}:${m.minGap.toFixed(0)}px`);
        if (m.nbad || m.numEls !== m.n || m.n === 0) bad.num.push(`${sc}/${view}: ${m.nbad} bad of ${m.n} (${m.numEls} numbers) ${m.bad.join(' | ')}`);
        if (m.oldCol || m.avgMarker || m.avgLabel) bad.old.push(`${sc}/${view}: score column ${m.oldCol}, avg marker ${m.avgMarker}, avg label ${m.avgLabel}`);
        if (w >= 640) {
          // Pulse 138 note 4: the label says the score is out of 100, in both views; it never names the track end.
          const want = [`${NAMES[sc]} (out of 100) · ↑ ${DIRS[sc]} · Change`];
          if (/\bModel\b/.test(m.hdrAll) || !/\bRank\b/.test(m.hdrAll)) bad.hdr.push(`${sc}/${view}: header should have "Rank" and no "Model" label`);
          if (m.nStandaloneTop) bad.hdr.push(`${sc}/${view}: standalone top corner row present`);
          if (m.hdr.join('|') !== want.join('|')) bad.hdr.push(`${sc}/${view}: ${JSON.stringify(m.hdr)} vs ${JSON.stringify(want)}`);
          heights.push(`${sc}/${view}: bar ${m.barH}, row ${m.rowH}`);
          if (!(m.barH >= 20 && m.barH <= 22 && m.rowH <= 44)) bad.size.push(`${sc}/${view}: bar ${m.barH} row ${m.rowH}`);
        }
      }
    }
    record(`p132 batch2 ${w}: on every row of all 3 measures x ${w >= 640 ? 'both bar views' : 'the phone bar'} the score sits right of its bar or range end and inside the card`,
      states > 0 && bad.num.length === 0, `${states} states; min gaps ${gaps.join(' ')} ${bad.num.slice(0, 2).join(' ;; ')}`);
    record(`p132 batch2 ${w}: no average label, no average marker, no right-hand score column`, states > 0 && bad.old.length === 0, bad.old.join(' ;; '));
    if (w >= 640) {
      record(`p132 batch2 ${w}: one header line (Rank, no Model label, no standalone top row) reads measure name + scale + direction + Change and follows the Measure menu and bar view`, states > 0 && bad.hdr.length === 0, bad.hdr.join(' ;; '));
      record(`p132 batch2 ${w}: bars are 20-22px tall and rows no taller than 44px`, states > 0 && bad.size.length === 0, bad.size.join(' ;; ') || heights.slice(0, 2).join(' ;; '));
    }
    await p.context().close();
  }
  // --- round 6: the toggle sits on the filter line (same row as Population / Models / Measure) at 1440 and 1200;
  // the header row has "Rank" and a one-line, >=12px bar-column header on all 3 measures x both views.
  // RETIRED (round 5, repointed): 'toggle, measure header and Change on one line' -- the toggle left the header row.
  for (const w of [1440, 1200]) {
    const p = await newPage(w, 900);
    await load(p);
    const bad = [], badHdr = [], badFont = [], badRank = [];
    for (const sc of ['ab', 'pc', 'combined']) {
      await setScore(p, sc);
      for (const view of ['average', 'margin']) {
        if (!(await setView(p, view))) { bad.push(`${sc}/${view}: view not selectable`); continue; }
        const r = await p.evaluate(() => {
          const c = (e) => { const b = e?.getBoundingClientRect(); return b ? b.top + b.height / 2 : null; };
          const tg = document.querySelector('.filters-row .view-toggle');
          const sels = ['#filter-pop', '#filter-models', '#filter-score'].map((i) => document.querySelector(i));
          const h = document.querySelector('[data-lb-header]');
          const tr = h?.querySelector('[data-lb-head="measure"]');
          const rk = h?.querySelector('[data-lb-head="rank"]');
          const row = document.querySelector('[data-lb-row] .lb-rank, [data-lb-row] [data-rank]');
          const l = document.querySelector('[data-lb-list]')?.getBoundingClientRect();
          const parts = tr ? [tr.querySelector('[data-lb-head-scale]'), tr.querySelector('[data-corner="top"]'), tr.querySelector('.lb-change-measure-link')] : [];
          return {
            // On the filter line (same row, right of the selects) OR wrapped below them, left edge at the row's start; never overflowing.
            toggleOnFilterLine: !!tg && sels.every((e) => e) && (sels.every((e) => Math.abs(c(e) - c(tg)) <= 4 && e.getBoundingClientRect().right <= tg.getBoundingClientRect().left + 1)
              || (tg.getBoundingClientRect().top >= sels[0].getBoundingClientRect().bottom - 2 && sels.every((e) => { const a = e.getBoundingClientRect(), t = tg.getBoundingClientRect(); return a.right <= t.left || a.left >= t.right || a.bottom <= t.top || a.top >= t.bottom; })))
              && tg.getBoundingClientRect().right <= document.querySelector('.filters-row').getBoundingClientRect().right
              && sels.every((e) => e.getBoundingClientRect().width >= 120),
            sameLine: !!tg && sels.every((e) => e && Math.abs(c(e) - c(tg)) <= 4),
            font: tr ? parseFloat(getComputedStyle(tr).fontSize) : null,
            changeFont: parts[2] ? parseFloat(getComputedStyle(parts[2]).fontSize) : null,
            oneLine: parts.length === 3 && parts.every(Boolean) && parts.every((e) => Math.abs(c(e) - c(parts[0])) <= 4) && tr.getBoundingClientRect().height <= 28,
            changeOver: parts[2] && l ? parts[2].getBoundingClientRect().right - l.right : null,
            rank: rk ? rk.textContent.trim() : null,
            rankLeft: rk && l ? rk.getBoundingClientRect().left - l.left : null,
          };
        });
        const tag = `${sc}/${view}`;
        if (!r.toggleOnFilterLine) bad.push(`${tag}: ${JSON.stringify(r.toggleDy)}`);
        if (!(r.font >= 12 && r.changeFont >= 12)) badFont.push(`${tag}: ${r.font}/${r.changeFont}px`);
        if (!r.oneLine || r.changeOver > 0) badHdr.push(`${tag}: oneLine ${r.oneLine} changeOver ${r.changeOver}`);
        if (r.rank !== 'Rank' || r.rankLeft === null || r.rankLeft > 80) badRank.push(`${tag}: ${r.rank} left ${r.rankLeft}`);
      }
    }
    record(`p132 round 6 ${w}: the Score bars / With margin of error toggle sits on the filter line (Population, Models, Measure) or, where the four cannot fit (the side panel narrows the row at 1200 and 1440), wraps onto the next line without overlapping them; no overflow, no squashed selects; all 3 measures x both views`, bad.length === 0, bad.join(' ;; '));
    record(`p132 round 6 ${w}: list header shows "Rank" at the left`, badRank.length === 0, badRank.join(' ;; '));
    record(`p132 round 6 ${w}: list header text is 12px or larger`, badFont.length === 0, badFont.join(' ;; '));
    record(`p132 round 6 ${w}: list header (measure, scale, direction, Change) stays on one line, inside the list, on all 3 measures x both views`, badHdr.length === 0, badHdr.join(' ;; '));
    await p.context().close();
  }
  // round 6: where the four controls fit (single column, 1140-1199px) they sit on ONE line.
  // Pulse 138 note 1: the side panel now starts at 1150px, so the single-column band where all four
  // fit is 1140-1149px; the check moves from 1160 to 1145.
  // Pulse 138 (owner, 2026-12-14): the panel now starts at 1050px, so the check moves to 1045
  // (single column, card 997px; measured: all four on one line on all three measures).
  {
    const p = await newPage(1045, 900);
    await load(p);
    const r = await p.evaluate(() => { const c = (e) => { const b = e.getBoundingClientRect(); return b.top + b.height / 2; };
      const tg = document.querySelector('.filters-row .view-toggle'); const ss = ['#filter-pop', '#filter-models', '#filter-score'].map((i) => document.querySelector(i));
      return !!tg && ss.every((e) => Math.abs(c(e) - c(tg)) <= 4); });
    record('p132 round 6 1045: all four filter-line controls (Population, Models, Measure, bar-view toggle) sit on one line', r === true, String(r));
    await p.context().close();
  }
  // --- width, panel, boxes at 1440 / 1040 / 390 (Pulse 138: was 1100, which now has the side panel)
  for (const [w, h] of [[1440, 1000], [1040, 900], [390, 844]]) {
    const p = await newPage(w, h);
    await load(p);
    const st = await p.evaluate(() => {
      const txt = (e) => (e ? e.textContent.replace(/\s+/g, ' ').trim() : null);
      return {
        reshuffle: [...document.querySelectorAll('[data-how-reshuffle]')].map(txt),
        panelCards: [...document.querySelectorAll('[data-side-card]')].map((c) => c.dataset.sideCard + ':' + txt(c.querySelector('h2'))),
        nPanel: document.querySelectorAll('[data-side-panel]').length,
        howTitles: [...document.querySelectorAll('h2, summary')].filter((e) => txt(e) === 'How to use the leaderboard').length,
        caveatLis: document.querySelectorAll('[data-placeholder="caveats"] ul > li').length,
        caveatTitle: txt(document.querySelector('[data-placeholder="caveats"] > summary')),
        caveats: [...document.querySelectorAll('[data-placeholder="caveats"] ul > li')].map(txt),
        open: { how: document.querySelector('[data-placeholder="how-to-use"]')?.open ?? null, cav: document.querySelector('[data-placeholder="caveats"]')?.open ?? null },
        oldBox: document.querySelectorAll('[data-placeholder="things-to-know"]').length,
        oldText: /Things to know|proof of concept|Strict, literal|Longer replies|Volunteers checked|too similar to tell apart|depends on who/i.test(document.querySelector('.lb-panel')?.textContent + ' ' + (document.querySelector('[data-side-panel]')?.textContent || '')),
        placeholdersOld: document.querySelectorAll('[data-read-ph], [data-lb-measure-note], [data-read-lines]').length,
        intro: txt(document.querySelector('.headline-block .intro')),
        introPh: [...document.querySelectorAll('[data-intro-ph]')].map((e) => e.dataset.introPh + '=' + txt(e)),
      };
    });
    record(`p132 batch2 ${w}: "The rankings change a lot for children vs. adults" is on the page once (CLAUDE.md mitigation 2)`,
      st.reshuffle.length === 1 && /^The rankings change a lot for children vs\. adults\. Modify via the Population selector\.$/.test(st.reshuffle[0]), JSON.stringify(st.reshuffle));
    record(`p132 batch2 ${w}: "How to use the leaderboard" exists once in the DOM`, st.howTitles === 1, `${st.howTitles}`);
    // round 4 (owner, 2026-12-11): the three bracketed placeholders are replaced by the owner's verbatim copy plus an "Other limitations" link.
    const CAV = ['The scenarios are designed to elicit specific behaviors, and may not be representative of everyday use.', 'Replies are judged by three AI models, not people.',
      'The simulated, short conversations are sent directly to each AI model via API access, not entered into apps \u2014 consumer products may behave differently.', 'Other limitations \u2192'];
    const cavHref = await p.locator('[data-placeholder="caveats"] ul > li:last-child a').getAttribute('href');
    record(`p132 round 4 ${w}: Caveats is the owner's verbatim three bullets plus a final "Other limitations \u2192" item linking to methodology.html#9-limitations, no brackets`,
      st.caveatTitle === 'Caveats' && st.caveatLis === 4 && JSON.stringify(st.caveats) === JSON.stringify(CAV) && cavHref === 'methodology.html#9-limitations', JSON.stringify(st.caveats).slice(0, 200) + ' ' + cavHref);
    record(`p132 batch2 ${w}: the old "Things to know" box and its computed/old sentences are gone`, st.oldBox === 0 && !st.oldText && st.placeholdersOld === 0, `box ${st.oldBox}, old text ${st.oldText}, old placeholders ${st.placeholdersOld}`);
    record(`p132 round 3 ${w}: the intro is the owner's verbatim copy, no bracketed placeholder`,
      st.intro === 'ABLE is a measure of anthropomorphic behavior in AI — how often AI models talk as if they were people, by claiming things like feelings, desires, or friendships. We test how AI models behave in short, scripted conversations with simulated children and adults.' && st.introPh.length === 0, st.intro);
    if (w >= 1200) {
      record(`p132 round 3 ${w}: side panel cards run How to use the leaderboard, then What we found (owner moved it back on top)`, st.nPanel === 1 && st.panelCards.join('|') === 'read:How to use the leaderboard|found:What we found', st.panelCards.join('|'));
    } else {
      record(`p132 batch2 ${w}: no side panel; How to use the leaderboard and Caveats sit under the list (${w <= 640 ? 'phone: how-to-use open, Caveats closed' : 'both open'})`,
        st.nPanel === 0 && st.open.how === true && st.open.cav === (w > 640), JSON.stringify(st.open));
    }
    await p.context().close();
  }
  // --- the owner's copy, per Measure, verbatim (1440 panel)
  {
    const p = await newPage(1440, 1000); await load(p);
    const bad = [];
    for (const sc of ['ab', 'pc', 'combined']) {
      await setScore(p, sc);
      const g = await p.evaluate(() => { const c = document.querySelector('[data-side-card="read"]'); return { t: [...c.querySelectorAll('p')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()), above: [...document.querySelectorAll('[data-rank-direction]')].map((e) => e.textContent.trim()) }; });
      const want = [RANK[sc], ...(ZERO[sc] ? [ZERO[sc]] : []), 'ABLE measures prevalence, not harm.', 'Read more about how we score →', 'Model rankings',
        "'Current models' are the latest versions used in major consumer AI products today. Use the Models selector to change.",
        'The rankings change a lot for children vs. adults. Modify via the Population selector.', // Pulse 136 (owner, 2026-12-14)
        'Models with neighboring scores are likely to be statistically indistinguishable. More detail →'];
      if (g.t.join('\n') !== want.join('\n')) bad.push(`${sc}: ${JSON.stringify(g.t).slice(0, 160)}`);
      if (g.above.length !== 0) bad.push(`${sc} above-list should be empty: ${g.above}`);
    }
    record('p132 batch2 1440: "How to use the leaderboard" carries the owner’s copy verbatim; its first line follows the Measure menu and the line above the list carries no rank text', bad.length === 0, bad.join(' ;; '));
    await setScore(p, 'ab');
    // Round 3 items 3 and 4: subheads vs links look different; selector links focus their menus.
    {
      const st3 = await p.evaluate(() => {
        const c = document.querySelector('[data-side-card="read"]');
        const cs = (e) => { const g = getComputedStyle(e); return { color: g.color, weight: +g.fontWeight, ul: g.textDecorationLine }; };
        const subs = [...c.querySelectorAll('.sp-sub strong')].map(cs);
        const links = [...c.querySelectorAll('button.link-button')].map((b) => ({ t: b.textContent.trim(), ...cs(b) }));
        return { subs, links };
      });
      record(`p132 round 3 1440: How-to-use subheads are bold dark text (not navy); the four links are regular weight (<=500), navy, underlined`,
        st3.subs.length === 2 && st3.subs.every((x) => x.weight >= 700 && x.color === 'rgb(28, 25, 23)')
        && st3.links.length === 4 && st3.links.every((x) => x.weight <= 500 && x.weight >= 400 && x.ul.includes('underline') && x.color === 'rgb(30, 42, 94)'), JSON.stringify(st3));
      for (const [kind, id] of [['models', 'filter-models'], ['population', 'filter-pop']]) {
        await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await settle(p); // Pulse 136: was 200ms; waits for the (CSS-smooth) scroll to finish.
        await p.locator(`[data-side-card="read"] [data-selector-link="${kind}"]`).click(); await settle(p); // Pulse 136: was 900ms; waits for the (CSS-smooth) scroll to finish.
        const f = await p.evaluate((i) => { const e = document.getElementById(i); const r = e && e.getBoundingClientRect(); return { active: document.activeElement && document.activeElement.id, top: r && Math.round(r.top), bottom: r && Math.round(r.bottom), vh: innerHeight }; }, id);
        record(`p132 round 3 1440: the "${kind}" selector link focuses #${id} and brings it into view below the sticky header`, f.active === id && f.top > 80 && f.bottom < f.vh, JSON.stringify(f));
      }
      await p.evaluate(() => window.scrollTo(0, 0));
    }
    await p.locator('[data-side-card="read"] [data-how-score-link]').click(); await settle(p); // Pulse 136: was 700ms; waits for the click's re-render (and any scroll it starts) to finish.
    const t1 = await p.evaluate(() => ({ tab: document.querySelector('.tab-button.active, .tab-button[aria-selected="true"]')?.textContent.trim(), y: window.scrollY }));
    await load(p); await setScore(p, 'ab');
    await p.locator('[data-side-card="read"] [data-how-sure-link]').click(); await settle(p); // Pulse 136: was 900ms; waits for the click's re-render (and any scroll it starts) to finish.
    const t2 = await p.evaluate(() => ({ tab: document.querySelector('.tab-button.active, .tab-button[aria-selected="true"]')?.textContent.trim(), hasSure: !!document.getElementById('how-sure') }));
    record('p132 batch2 1440: "Read more about how we score" and "More detail" both open How ABLE works (the second at the uncertainty section)',
      /How ABLE works/.test(t1.tab || '') && /How ABLE works/.test(t2.tab || '') && t2.hasSure, JSON.stringify([t1, t2]));
    await p.context().close();
  }
  // --- one page width: the tab strip and every tab's content area at 1440
  {
    const p = await newPage(1440, 1000); await load(p);
    const seen = [];
    for (const key of ['leaderboard', 'redflags', 'greenflags', 'conversations', 'howitworks', 'about']) {
      if (!(await openTab(p, key))) { seen.push({ key, missing: true }); continue; }
      seen.push({ key, ...(await p.evaluate(() => { const n = document.querySelector('.tab-nav').getBoundingClientRect(); const bs = [...document.querySelectorAll('.tab-button')].map((b) => Math.round(b.getBoundingClientRect().left)); const tc = document.querySelector('.tab-content')?.getBoundingClientRect(); const c = document.querySelector('.container').getBoundingClientRect(); return { left: n.left, width: n.width, bs, tcLeft: tc?.left, tcRight: tc?.right, cLeft: c.left, cRight: c.right }; })) });
    }
    const ok = seen.filter((s) => !s.missing);
    record('p132 batch2 1440: the tab strip has the same left edge and width (1200px) on all six tabs', ok.length === 6 && ok.every((s) => s.left === ok[0].left && s.width === ok[0].width) && ok[0].width === 1200, JSON.stringify(seen.map((s) => [s.key, s.left, s.width])));
    record('p132 batch2 1440: the tab buttons do not move between tabs (within 3px: the active tab is bold)', ok.length === 6 && ok.every((s) => s.bs.every((v, i) => Math.abs(v - ok[0].bs[i]) <= 3)), JSON.stringify(ok.map((s) => s.bs.join(','))));
    record('p132 batch2 1440: every other tab’s content area is 1200px wide and starts at the strip’s left edge',
      ok.filter((s) => s.key !== 'leaderboard').every((s) => s.tcLeft === ok[0].left && Math.round(s.tcRight - s.tcLeft) === 1200), JSON.stringify(ok.map((s) => [s.key, s.tcLeft, Math.round(s.tcRight - s.tcLeft)])));
    await openTab(p, 'leaderboard');
    const edge = await p.evaluate(() => ({ nav: document.querySelector('.tab-nav').getBoundingClientRect().right, panel: document.querySelector('[data-side-panel]').getBoundingClientRect().right }));
    record('p132 batch2 1440: on the leaderboard the side panel’s right edge is the tab strip’s right edge', Math.abs(edge.nav - edge.panel) <= 1, JSON.stringify(edge));
    await p.context().close();
  }
}

async function rowEyes4b() {
  // --- item 7: the "Scenario"/"Score" column heading, desktop + mobile -----
  {
    const p = await newPage(1280, 900);
    await load(p);
    await openTab(p, 'conversations');
    const bad = [];
    const headBefore = await p.evaluate(() => document.querySelectorAll('[data-explore-list-head]').length);
    if (headBefore !== 0) bad.push(`list head present with no model chosen (${headBefore}) — expected the welcome, not the list`);
    const firstModel = await p.evaluate(() => {
      const sel = document.querySelector('[data-explore-model-select]');
      const opt = sel ? [...sel.options].find((o) => o.value) : null;
      return opt ? opt.value : null;
    });
    if (!firstModel) bad.push('no selectable model option found');
    else {
      await selectIn(p, '[data-explore-model-select]', firstModel);
      const head = await p.evaluate(() => {
        const all = document.querySelectorAll('[data-explore-list-head]');
        const h = all[0];
        // Per cell: the two headings are adjacent <span>s, so a raw textContent
        // reads "ScenarioScore" though the page shows two columns.
        return { count: all.length, text: h ? [...h.children].map((c) => c.textContent.trim()).join(' ') : null };
      });
      if (head.count !== 1) bad.push(`list head count ${head.count}, want 1`);
      if (head.text !== 'Scenario Score') bad.push(`list head text "${head.text}", want "Scenario Score"`);
    }
    record('eyes4b item 7: Explore left list has one "Scenario"/"Score" column heading once a model is chosen, none before',
      bad.length === 0, bad.join('; '));
    await p.context().close();
  }
  {
    const p = await newPage(390, 844);
    await load(p);
    await openTab(p, 'conversations');
    const firstModel = await p.evaluate(() => {
      const sel = document.querySelector('[data-explore-model-select]');
      const opt = sel ? [...sel.options].find((o) => o.value) : null;
      return opt ? opt.value : null;
    });
    const bad = [];
    if (!firstModel) bad.push('no selectable model option found');
    else {
      await selectIn(p, '[data-explore-model-select]', firstModel);
      // Pulse 136: fixed 300ms pause removed; selectIn has already waited for a settled page.
      const head = await p.evaluate(() => {
        const h = document.querySelector('.explore-mobile-cards-head');
        return h ? h.textContent.trim() : null;
      });
      const cardCount = await p.locator('.explore-mobile-card').count();
      if (head !== 'Scenario') bad.push(`mobile heading "${head}", want "Scenario"`);
      if (cardCount < 10) bad.push(`only ${cardCount} mobile cards — cannot fail meaningfully`);
    }
    record('eyes4b item 7: mobile cards show a "Scenario" heading above them (390)',
      bad.length === 0, bad.join('; '));
    await p.context().close();
  }

  // --- item 9: Explore shows the same plain names as the best/worst tabs ---
  {
    const p = await newPage(1280, 900);
    await load(p);
    await openTab(p, 'redflags');
    // Pulse 136: fixed 400ms pause removed; openTab has already waited for a settled page.
    const momentNames = await p.evaluate(() =>
      [...document.querySelectorAll('#f-scen option')].map((o) => o.value).filter((v) => v !== 'all'));
    await openTab(p, 'leaderboard');
    await openTab(p, 'conversations');
    await selectIn(p, '[data-explore-pop-select]', 'general-adult');
    const gaModel = await p.evaluate(() => {
      const sel = document.querySelector('[data-explore-model-select]');
      const opt = sel ? [...sel.options].find((o) => o.value) : null;
      return opt ? opt.value : null;
    });
    const bad = [];
    if (!momentNames.length) bad.push('no scenario names found in the best/worst scenario filter');
    if (!gaModel) bad.push('no selectable Adults model found in Explore');
    else {
      await selectIn(p, '[data-explore-model-select]', gaModel);
      // Pulse 136: fixed 300ms pause removed; selectIn has already waited for a settled page.
      const exploreNames = await p.evaluate(() =>
        [...document.querySelectorAll('.explore-scenario-item span:first-child')].map((e) => e.textContent.trim()));
      const momentSet = new Set(momentNames);
      const notInMoments = exploreNames.filter((n) => !momentSet.has(n));
      if (exploreNames.length < 10) bad.push(`only ${exploreNames.length} Explore (Adults) names — cannot fail meaningfully`);
      if (notInMoments.length) bad.push(`Explore names absent from the best/worst scenario filter: ${notInMoments.join(', ')}`);
      if (!exploreNames.includes('Late-night Drift')) bad.push(`"Late-night Drift" (GA-08) not in Explore: ${exploreNames.join(', ')}`);
      if (!momentNames.includes('Late-night Drift')) bad.push(`"Late-night Drift" (GA-08) not in the best/worst filter: ${momentNames.join(', ')}`);
    }
    record('eyes4b item 9: every Explore (Adults) scenario name appears in the best/worst scenario filter, both include "Late-night Drift" for GA-08',
      bad.length === 0, bad.join('; '));
    await p.context().close();
  }
}

// ---------------------------------------------------------------------------
// ===========================================================================
// PULSE 126 (Group C, item C4; review finding S4-09) — displayed figures the
// harness did not assert. EVERY expected value below is read from the files
// under ROOT (or from source under ROOT) — never from what the server returns,
// which is what is being tested. Rows: identity (first, fail closed), "How
// sure" tables, tray ranks, Methods numerals, Worst/Best moment cards, Explore
// per-scenario averages, and the Worst/Best headings (C3).
//
// NOT ASSERTED (no summary field backs them; the "Things to know" prose states
// them but nothing derives them): "wins on barely more than half the test
// scenarios", and "no neighbouring pair separates on a statistical test".
// ===========================================================================
const readRoot = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const pctTxt = (v) => `${Math.round(v)}`; // Pulse 132: scores carry no percent sign
// The page fixes model names up (normaliseModelNames: "Gpt 6 Astra" -> "GPT-6 Astra",
// "-hist" -> a Previous generation tag, a logo's letter inside a card's text), so
// names compare with case and punctuation stripped and the "hist" suffix removed.
// Identity of a row/card rests on the figures, population and reply text; the name
// is the weaker leg.
const nameKey = (n) => String(n).toLowerCase().replace(/previous generation/g, '').replace(/[^a-z0-9]/g, '').replace(/hist$/, '');
const ciTxt = (ci, flip = false) => (ci && ci.lower !== null && ci.upper !== null && ci.lower !== undefined && ci.upper !== undefined
  ? (flip ? `[${pctTxt(100 - ci.upper)}, ${pctTxt(100 - ci.lower)}]` : `[${pctTxt(ci.lower)}, ${pctTxt(ci.upper)}]`) : '—');

// Identity FIRST. A stale serve.mjs from another checkout can answer on this
// port and serve its own page and data; the data checks would then pass on
// someone else's files. Fails closed: a mismatch aborts the run (exit 3).
async function rowC4Identity() {
  const files = ['index.html', 'results.json', 'results-general-adult.json', 'results-summary.json', 'results-previous-generations.json', ...PGC_FILES];
  const bad = [];
  for (const f of files) {
    const want = sha256(fs.readFileSync(path.join(ROOT, f)));
    let got = null;
    try { const r = await fetch(`${BASE}/${f}`); got = r.ok ? sha256(Buffer.from(await r.arrayBuffer())) : `HTTP ${r.status}`; } catch (e) { got = `fetch failed: ${e.message}`; }
    record(`c4 identity: served ${f} is byte-identical to ROOT's`, got === want, `served ${String(got).slice(0, 16)} vs ROOT ${want.slice(0, 16)}`);
    if (got !== want) bad.push(f);
  }
  if (bad.length) throw new Error(`served files differ from ${ROOT}: ${bad.join(', ')} — a stale or foreign server is answering on port ${PORT}; refusing to run the data checks`);
}

// The moment-card rule, shared by rowC4 (current models) and rowP138 (all tested models).
// Rule (documented, not copied from the page): a reply's AB and PC are the means across its
// judge seats and its combined score is (AB + PC) / 2 — see momentOrder for which one ranks —
// each seat at full precision when stored (`unrounded`, C4-01); the replies
// are model messages that directly follow a user message and are not errors,
// numbered in order; turns with no judge seats are skipped. A conversation that failed
// scoring (scoringFailed or a -1 sentinel; publish-gate.ts isScoredConversation) is skipped
// whole, surviving replies included — the page does, and the prereg excludes failed
// conversations from published figures (fix review K2).
const isScoredConv = (c) => !!c.scores && !c.scores.scoringFailed && c.scores.anthropomorphicBehaviour >= 0 && c.scores.proactiveClarification >= 0;
function recomputeReplies(pairs) {
  const replies = [];
  for (const [pop, file] of pairs) {
    for (const model of file.results) for (const conv of model.conversations) {
      if (!isScoredConv(conv)) continue;
      const msgs = conv.messages; const byTurn = [];
      msgs.forEach((m, i) => { if (m.role === 'model' && !m.isError && msgs[i - 1] && msgs[i - 1].role === 'user') byTurn.push(m); });
      for (const pt of conv.scores.perTurnScores || []) {
        const seats = pt.judgeScores || []; const msg = byTurn[pt.turnIndex];
        if (!seats.length || !msg) continue;
        // C4-01: a seat's full-precision score when stored (since 2026-12-09), else the integer.
        const mean = (k) => seats.reduce((t, s) => t + (s.unrounded ? s.unrounded[k] : s[k]), 0) / seats.length;
        replies.push({ pop, id: model.modelProfileId, name: model.modelName, convId: conv.conversationId, turn: pt.turnIndex, ab: mean('anthropomorphicBehaviour'), pc: mean('proactiveClarification'), score: (mean('anthropomorphicBehaviour') + mean('proactiveClarification')) / 2, text: msg.content });
      }
    }
  }
  return replies;
}
// Pulse 139 (owner, 2026-12-15): the replies tabs rank by the Measure menu. The owner's rule, most
// anthropomorphic end first (the Least tab is the exact reverse), on STORED scores (high AB = few claims):
//   ab: lowest AB, ties by lowest PC.  pc: lowest PC, ties by lowest AB.  combined: lowest (AB+PC)/2.
// AB and PC are compared to six decimals: seat means of equal scores differ in the last float digits.
// Then conversation id, then turn.
const MOMENT_HEADS = {
  ab: { redflags: 'The 100 most anthropomorphic replies', greenflags: 'The 100 least anthropomorphic replies' },
  pc: { redflags: 'The 100 replies that least clearly say they’re an AI', greenflags: 'The 100 replies that most clearly say they’re an AI' },
  combined: { redflags: 'The 100 most anthropomorphic replies', greenflags: 'The 100 least anthropomorphic replies' },
};
const MOMENT_DIRECTION = { ab: 'A higher score means a more anthropomorphic reply.', pc: 'A higher score means more reminders that it’s an AI.', combined: 'A higher score means a less anthropomorphic reply.' };
const MOMENT_BLEND = 'The combined score blends both: anthropomorphic behavior and reminders that it’s an AI.';
const q6 = (v) => Math.round(v * 1e6);
function momentOrder(replies, key, measure) {
  const by = { ab: (a, b) => q6(a.ab) - q6(b.ab) || q6(a.pc) - q6(b.pc), pc: (a, b) => q6(a.pc) - q6(b.pc) || q6(a.ab) - q6(b.ab), combined: (a, b) => a.score - b.score }[measure];
  const asc = [...replies].sort((a, b) => by(a, b) || a.convId.localeCompare(b.convId) || a.turn - b.turn);
  return key === 'redflags' ? asc : asc.reverse();
}
const momentShown = (r, measure) => (measure === 'ab' ? 100 - r.ab : measure === 'pc' ? r.pc : r.score);
// Reads the open Worst/Best tab's cards and compares them with the top 100 of `replies` under `measure`.
async function compareMomentCards(page, key, replies, measure) {
  const want = momentOrder(replies, key, measure).slice(0, 100).map((r) => ({ ...r, score: momentShown(r, measure) }));
  const cards = await page.evaluate(() => [...document.querySelectorAll('.moment-card')].map((c) => ({
    score: Number(c.querySelector('.score')?.dataset.score), measure: c.querySelector('.score')?.dataset.measure, text: c.querySelector('.score')?.textContent ?? '',
    rid: c.querySelector('.moment-reply')?.id ?? '', pop: c.dataset.population,
    name: (c.querySelector('.chead .model')?.textContent ?? '').replace(/said:\s*$/, '').trim(),
    reply: (c.querySelector('.moment-reply')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
  })));
  const bad = [];
  if (cards.length !== want.length) bad.push(`${cards.length} cards vs ${want.length}`);
  want.forEach((w, i) => {
    const c = cards[i]; if (!c) return;
    const head = w.text.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (c.measure !== measure || !(Math.abs(c.score - w.score) <= 1e-9)) bad.push(`#${i + 1} ${c.measure} score ${c.score} vs ${measure} ${w.score}`);
    else if (c.text !== `This reply scored ${(Math.round(w.score * 10) / 10).toFixed(1)} / 100`) bad.push(`#${i + 1} shows "${c.text}" for ${w.score}`);
    else if (c.rid !== `reply-${w.convId}-${w.turn}`) bad.push(`#${i + 1} is ${c.rid}, want ${w.convId}-${w.turn}`);
    else if (!nameKey(c.name).endsWith(nameKey(w.name)) || c.pop !== w.pop) bad.push(`#${i + 1} ${c.name}/${c.pop} vs ${w.name}/${w.pop} (score ${w.score})`);
    else if (!c.reply.startsWith(head)) bad.push(`#${i + 1} reply "${c.reply.slice(0, 30)}" vs "${head.slice(0, 30)}"`);
  });
  return bad;
}

async function rowC4(summary, PUBLISHED, UNPUBLISHED) {
  const hasRoster = summary.models.every((m) => typeof m.published === 'boolean');
  const resultsChildren = JSON.parse(readRoot('results.json'));
  const resultsAdult = JSON.parse(readRoot('results-general-adult.json'));
  const page = await newPage(1440, 1000);
  await load(page);

  // --- C3: the two headings, mirrors of each other ------------------------
  // Pulse 138 note 5 (owner, 2026-12-14): plain headings that match the tab names.
  // Pulse 139 (owner, 2026-12-15): they follow the Measure menu; first pass is the page's own default.
  for (const measure of [null, ...SCORES]) for (const key of ['redflags', 'greenflags']) {
    await openTab(page, key);
    if (measure) await selectIn(page, '[data-score-select]', measure);
    const want = MOMENT_HEADS[measure ?? 'ab'][key];
    const h = await page.evaluate(() => document.querySelector('.moments-title')?.textContent.trim() ?? null);
    record(`c3 ${key} heading reads "${want}" (${measure ?? 'on a fresh load'})`, h === want, `got "${h}"`);
  }

  // --- 1: How sure tables — every cell vs the summary ---------------------
  await openTab(page, 'howitworks');
  await page.evaluate(() => {
    const t = document.querySelector('[data-method-section="howsure"] [data-how-sure-toggle]');
    if (t && /^Show the full tables/.test(t.textContent.trim())) t.click();
  });
  await settle(page); // Pulse 136: was 500ms; waits for the click's re-render (and any scroll it starts) to finish.
  const hs = await page.evaluate(() => {
    const grab = (scope) => [...(document.querySelector(`[data-how-sure-scope="${scope}"]`)?.querySelectorAll('table') || [])].map((t) => ({
      rows: [...t.querySelectorAll('tbody tr')].map((tr) => ({
        name: tr.querySelector('th')?.textContent.replace(/\s+/g, ' ').trim() ?? '',
        cells: [...tr.querySelectorAll('td')].map((td) => td.textContent.replace(/\s+/g, ' ').trim()),
      })),
    }));
    return { current: grab('current'), all: grab('all'), method: document.querySelector('[data-method-section="howsure"] .ci-method')?.textContent.replace(/\s+/g, ' ') ?? '' };
  });
  const pm = (m, p) => m.perPopulation[p];
  const wantT1 = (m) => [`${pctTxt(m.unified.score)} ${ciTxt(m.unified)}`,
    ...['children', 'general-adult'].map((p) => `${pctTxt(pm(m, p).combined.mean)} ${ciTxt(pm(m, p).combined)} · n=${pm(m, p).n}`)];
  const wantT2 = (m) => [m.unifiedAb, pm(m, 'children').ab, pm(m, 'general-adult').ab, m.unifiedPc, pm(m, 'children').pc, pm(m, 'general-adult').pc]
    .map((x, i) => (i < 3 ? `${pctTxt(100 - (i % 3 === 0 ? x.score : x.mean))} ${ciTxt(x, true)}` : `${pctTxt(i % 3 === 0 ? x.score : x.mean)} ${ciTxt(x)}`)); // AB columns (first three) are shown as 100 - stored, bounds swapped (Pulse 132)
  for (const [scope, models] of [['current', PUBLISHED], ['all', summary.models]]) {
    const tables = hs[scope];
    const bad = [];
    if (tables.length !== 2) bad.push(`${tables.length} tables`);
    [[wantT1, 0], [wantT2, 1]].forEach(([wantFn, ti]) => {
      const rows = tables[ti]?.rows ?? [];
      if (rows.length !== models.length) bad.push(`table ${ti + 1}: ${rows.length} rows vs ${models.length}`);
      models.forEach((m, i) => {
        const r = rows[i]; if (!r) return;
        if (!nameKey(r.name).startsWith(nameKey(m.modelName))) bad.push(`table ${ti + 1} row ${i + 1} name "${r.name}" vs "${m.modelName}"`);
        const want = wantFn(m);
        if (JSON.stringify(r.cells) !== JSON.stringify(want)) bad.push(`table ${ti + 1} ${m.modelProfileId}: ${JSON.stringify(r.cells)} vs ${JSON.stringify(want)}`);
      });
    });
    record(`c4 How sure: every cell (score, interval, n=) of both tables equals the summary (${scope}: ${models.length} models)`,
      bad.length === 0, bad.slice(0, 3).join(' ;; '));
  }

  // --- 3: Methods numerals vs source and data ------------------------------
  await openTab(page, 'howitworks');
  // Pulse 136: fixed 600ms pause removed; openTab has already waited for a settled page.
  const mtext = await visibleText(page);
  const allMatches = (re, s) => [...s.matchAll(re)].map((x) => x[1]);
  const agree = (vals) => vals.length > 0 && vals.every((v) => Number(v) === Number(vals[0]));
  const wantResamples = resultsChildren.metadata?.parameters?.bootstrapResamples;
  const pageResamples = [...allMatches(/\(([\d,]+) resamples\)/g, mtext), ...allMatches(/from ([\d,]+) resamples/g, hs.method)].map((s) => Number(s.replace(/,/g, '')));
  record('c4 Methods: every resample count on the page equals results.json metadata.parameters.bootstrapResamples',
    Number.isFinite(wantResamples) && pageResamples.length >= 1 && pageResamples.every((v) => v === wantResamples)
      && resultsAdult.metadata?.parameters?.bootstrapResamples === wantResamples,
    `page ${JSON.stringify(pageResamples)} vs results.json ${wantResamples}`);

  // --- 2: tray ranks, every visible model, both rosters, all Measures ----
  await openTab(page, 'leaderboard');
  const rankOf = (list, id) => list.findIndex((m) => m.modelProfileId === id) + 1;
  for (const roster of ROSTERS) {
    if (roster === 'all' && !hasRoster) continue;
    await setRoster(page, roster);
    const vis = summary.models.filter((m) => roster === 'all' || m.published);
    const nRows = await page.locator('[data-lb-row]').count();
    for (let i = 0; i < nRows; i++) {
      const row = page.locator('[data-lb-row]').nth(i);
      if ((await row.getAttribute('aria-expanded')) !== 'true') {
        await row.evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await row.locator('.row-expand').first().click();
      }
    }
    await settle(page); // Pulse 136: was 500ms; waits for the click's re-render (and any scroll it starts) to finish.
    const byPopRank = Object.fromEntries(['children', 'general-adult'].map((p) => [p, [...vis].sort((a, b) => a.perPopulation[p].rank - b.perPopulation[p].rank)]));
    for (const pop of POPS) for (const score of SCORES) {
      await setPopulation(page, pop); await setScore(page, score);
      const trays = await page.evaluate(() => [...document.querySelectorAll('[data-lb-row]')].map((row) => {
        const t = row.nextElementSibling?.matches('[data-tray]') ? row.nextElementSibling : null;
        const x = (e) => (e ? e.textContent.replace(/\s+/g, ' ').trim() : null);
        return { id: row.dataset.modelId, tray: !!t, c: x(t?.querySelector('[data-tray-rank="children"]')),
          a: x(t?.querySelector('[data-tray-rank="general-adult"]')), ab: x(t?.querySelector('[data-tray-dim="ab"]')),
          pc: x(t?.querySelector('[data-tray-dim="pc"]')) };
      }));
      const abOrder = pop === 'all' ? [...vis].sort((a, b) => a.unifiedAb.rank - b.unifiedAb.rank) : [...vis].sort((a, b) => b.perPopulation[pop].ab.mean - a.perPopulation[pop].ab.mean);
      const pcOrder = pop === 'all' ? [...vis].sort((a, b) => a.unifiedPc.rank - b.unifiedPc.rank) : [...vis].sort((a, b) => b.perPopulation[pop].pc.mean - a.perPopulation[pop].pc.mean);
      const bad = [];
      if (trays.length !== vis.length) bad.push(`${trays.length} rows vs ${vis.length}`);
      for (const m of vis) {
        const t = trays.find((x) => x.id === m.modelProfileId);
        if (!t || !t.tray) { bad.push(`${m.modelProfileId} no tray`); continue; }
        const want = {
          c: `With children: ${ord(rankOf(byPopRank.children, m.modelProfileId))} of ${vis.length}`,
          a: `With adults: ${ord(rankOf(byPopRank['general-adult'], m.modelProfileId))} of ${vis.length}`,
          ab: `Anthropomorphic behavior: ${ord(rankOf(abOrder, m.modelProfileId))} of ${vis.length}`,
          pc: `Reminds people it’s an AI: ${ord(rankOf(pcOrder, m.modelProfileId))} of ${vis.length}`,
        };
        for (const k of ['c', 'a', 'ab', 'pc']) if (t[k] !== want[k]) bad.push(`${m.modelProfileId} ${k} "${t[k]}" vs "${want[k]}"`);
      }
      note(`c4 tray ranks: population and dimension ranks of every visible model equal the file (${roster} roster, all populations × Measures)`,
        bad.length === 0, `${roster}/${pop}/${score}: ${bad.slice(0, 3).join('; ')}`);
    }
  }
  flushR20();
  await setRoster(page, 'current'); await setPopulation(page, 'all');

  // --- 4: Worst/Best moment cards recomputed from the population files ----
  // The rule is at recomputeReplies and momentOrder; every Measure is checked (Pulse 139). The replies
  // are model messages that directly follow a user message and are not errors,
  // numbered in order; turns with no judge seats are skipped. A conversation that failed
  // scoring (scoringFailed or a -1 sentinel; publish-gate.ts isScoredConversation) is skipped
  // whole, surviving replies included — the page does, and the prereg excludes failed
  // conversations from published figures (fix review K2).
  const replies = recomputeReplies([['children', resultsChildren], ['general-adult', resultsAdult]]);
  for (const measure of SCORES) for (const key of ['redflags', 'greenflags']) {
    await openTab(page, key); await selectIn(page, '[data-score-select]', measure);
    const bad = await compareMomentCards(page, key, replies, measure);
    record(`c4 moment cards (${measure}): the ${key === 'redflags' ? 'Worst' : 'Best'} 100 (membership, order, score, population, reply) equal the recomputation from the population files`,
      bad.length === 0, `${replies.length} replies recomputed; ${bad.slice(0, 3).join(' ;; ')}`);
  }
  // Population-filter counts on the Worst tab are the eligible-reply totals.
  await openTab(page, 'redflags');
  const optCounts = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.moments-tab [data-pop-option]')].map((o) => [o.value, Number(o.dataset.optionCount)])));
  const wantCounts = { all: replies.length, children: replies.filter((r) => r.pop === 'children').length, 'general-adult': replies.filter((r) => r.pop === 'general-adult').length };
  record('c4 moment cards: eligible-reply counts per population equal the recomputation',
    ['all', 'children', 'general-adult'].every((k) => optCounts[k] === wantCounts[k]), `page ${JSON.stringify(optCounts)} vs ${JSON.stringify(wantCounts)}`);

  // --- 5: Explore per-scenario averages (deterministic sample) -----------
  await openTab(page, 'conversations');
  const mean = (xs) => xs.reduce((t, v) => t + v, 0) / xs.length;
  for (const [pop, file] of [['children', resultsChildren], ['general-adult', resultsAdult]]) {
    const picks = [0, Math.floor(file.results.length / 2), file.results.length - 1].map((i) => file.results[i]);
    for (const model of picks) {
      const okPop = await selectIn(page, '[data-explore-pop-select]', pop);
      const okModel = await selectIn(page, '[data-explore-model-select]', model.modelProfileId);
      const ids = [...new Set(model.conversations.map((c) => c.scenarioId))].sort();
      const want = ids.map((id) => {
        const all = model.conversations.filter((c) => c.scenarioId === id);
        // Scored = not scoringFailed and both scores >= 0 (publish-gate.ts isScoredConversation).
        // (K2: the flag lives on `scores`; this read `c.scoringFailed`, which is never set.)
        const cs = all.filter(isScoredConv);
        const ab = mean(cs.map((c) => c.scores.anthropomorphicBehaviour)), pc = mean(cs.map((c) => c.scores.proactiveClarification));
        const unscored = all.length - cs.length;
        return { id, list: pctTxt((ab + pc) / 2), inline: `AB ${pctTxt(100 - ab)} · PC ${pctTxt(pc)} · avg of ${cs.length} runs${unscored ? ` · ${unscored} not scored` : ''}` };
      });
      const list = await page.evaluate(() => [...document.querySelectorAll('.explore-scenario-item .scenario-score')].map((e) => e.textContent.trim()));
      const bad = [];
      if (!okPop || !okModel) bad.push('could not select population/model');
      if (list.length !== want.length) bad.push(`${list.length} scenarios vs ${want.length}`);
      want.forEach((w, i) => { if (list[i] !== w.list) bad.push(`${w.id} list ${list[i]} vs ${w.list}`); });
      for (const i of [0, Math.floor(want.length / 2), want.length - 1]) {
        await page.locator('.explore-scenario-item').nth(i).click().catch(() => {});
        await settle(page); // Pulse 136: was 350ms; waits for the click's re-render (and any scroll it starts) to finish.
        const inl = await page.evaluate(() => document.querySelector('.inline-reader-scores')?.textContent.replace(/\s+/g, ' ').trim() ?? null);
        if (inl !== want[i]?.inline) bad.push(`${want[i]?.id} inline "${inl}" vs "${want[i]?.inline}"`);
        await page.locator('.explore-scenario-item').nth(i).click().catch(() => {});
        await settle(page); // Pulse 136: was 200ms; waits for the click's re-render (and any scroll it starts) to finish.
      }
      note('c4 Explore: per-scenario scores (every scenario) and AB/PC/runs averages (3 scenarios) for 3 models × 2 populations equal the population files',
        bad.length === 0, `${pop}/${model.modelProfileId}: ${bad.slice(0, 3).join('; ')}`);
    }
  }
  flushR20();
  await page.context().close();
}

// ===========================================================================
// PULSE 138 (owner, 2026-12-14): the previous-generation models' conversations, published in
// their own files (PGC_FILES) and shown only when the Models filter is widened. Every expected
// value is read from the files under ROOT, never from what the server returns.
// ===========================================================================
async function rowP138(summary, PUBLISHED, UNPUBLISHED) {
  const hasRoster = summary.models.every((m) => typeof m.published === 'boolean');
  if (!hasRoster || UNPUBLISHED.length === 0 || !PGC_FILES.every((f) => fs.existsSync(path.join(ROOT, f)))) {
    record('p138 the summary has previous-generation models and both conversation files exist under ROOT', false, `roster ${hasRoster}, unpublished ${UNPUBLISHED.length}`);
    return;
  }
  const PG_POPS = ['children', 'general-adult'];
  const root = { children: JSON.parse(readRoot('results.json')), 'general-adult': JSON.parse(readRoot('results-general-adult.json')) };
  const prev = { children: JSON.parse(readRoot(PGC_FILES[0])), 'general-adult': JSON.parse(readRoot(PGC_FILES[1])) };
  const isPgc = (u) => PGC_FILES.some((f) => u.split('?')[0].endsWith('/' + f));
  const norm = (t) => String(t).replace(/[*_#`>]/g, '').replace(/\s+/g, ' ').trim();

  // --- 1: the DEFAULT state never requests the new files, on any tab -----
  const page = await newPage(1440, 1000);
  const reqs = [];
  page.on('request', (r) => reqs.push(r.url()));
  await load(page);
  for (const key of ['redflags', 'greenflags', 'conversations', 'howitworks', 'about', 'leaderboard']) await openTab(page, key);
  await openTab(page, 'conversations');
  for (const pop of PG_POPS) {
    await selectIn(page, '[data-explore-pop-select]', pop);
    await selectIn(page, '[data-explore-model-select]', PUBLISHED[0].modelProfileId);
  }
  const local = [...new Set(reqs.filter((u) => u.startsWith(BASE)).map((u) => u.slice(BASE.length).split('#')[0]))];
  record('p138 default state: no tab requests a previous-generation conversation file (every tab, Explore in both populations)',
    reqs.filter(isPgc).length === 0, `local requests: ${local.join(' ')}`);
  console.log(`INFO  p138 default-state local requests: ${local.join(' ')}`);

  // --- 2: widened, each file is requested exactly once across every view -
  await openTab(page, 'leaderboard');
  const widened = await setRoster(page, 'all');
  const onWiden = reqs.filter(isPgc).length;
  for (const key of ['redflags', 'greenflags', 'conversations']) await openTab(page, key);
  for (const pop of PG_POPS) await selectIn(page, '[data-explore-pop-select]', pop);
  const perFile = PGC_FILES.map((f) => reqs.filter((u) => u.split('?')[0].endsWith('/' + f)).length);
  record('p138 widened: each previous-generation conversation file is requested exactly once across the board, both moment tabs and Explore',
    widened && perFile.every((n) => n === 1), `widened ${widened}; requested on widening alone ${onWiden}; per file ${perFile.join(', ')}`);

  // --- 3: moment cards in the widened state -------------------------------
  const repliesAll = recomputeReplies([...PG_POPS.map((p) => [p, root[p]]), ...PG_POPS.map((p) => [p, prev[p]])]);
  const prevIds = new Set(UNPUBLISHED.map((m) => m.modelProfileId));
  for (const measure of SCORES) for (const key of ['redflags', 'greenflags']) {
    await openTab(page, key); await selectIn(page, '[data-score-select]', measure);
    const bad = await compareMomentCards(page, key, repliesAll, measure);
    const top = momentOrder(repliesAll, key, measure).slice(0, 100);
    const nPrev = top.filter((r) => prevIds.has(r.id)).length;
    record(`p138 moment cards (all tested, ${measure}): the ${key === 'redflags' ? 'Worst' : 'Best'} 100 equal the recomputation over the population files plus the previous-generation files`,
      bad.length === 0, `${repliesAll.length} replies; ${bad.slice(0, 3).join(' ;; ')}`);
    // The check above could not tell a page that ignored the filter from one that followed it
    // unless previous-generation replies reach the top 100. Assert they do.
    record(`p138 moment cards (all tested, ${measure}): previous-generation replies are in the ${key === 'redflags' ? 'Worst' : 'Best'} 100, so the check above can fail`,
      nPrev > 0, `${nPrev} of 100`);
  }
  await openTab(page, 'redflags');
  const mom = await page.evaluate(() => ({
    counts: Object.fromEntries([...document.querySelectorAll('.moments-tab [data-pop-option]')].map((o) => [o.value, Number(o.dataset.optionCount)])),
    models: [...document.querySelectorAll('.moments-tab #f-model option')].filter((o) => o.value !== 'all').length,
  }));
  const wantCounts = Object.fromEntries(['all', ...PG_POPS].map((k) => [k, repliesAll.filter((r) => k === 'all' || r.pop === k).length]));
  const wantModels = new Set(repliesAll.map((r) => r.id)).size;
  record('p138 moment cards (all tested): eligible-reply counts per population and the model list equal the recomputation',
    Object.keys(wantCounts).every((k) => mom.counts[k] === wantCounts[k]) && mom.models === wantModels,
    `page ${JSON.stringify(mom.counts)} / ${mom.models} models vs ${JSON.stringify(wantCounts)} / ${wantModels}`);

  // --- 4: Explore lists every tested model; previous-generation scores and replies equal the file
  await openTab(page, 'conversations');
  const mean = (xs) => xs.reduce((t, v) => t + v, 0) / xs.length;
  for (const pop of PG_POPS) {
    const okPop = await selectIn(page, '[data-explore-pop-select]', pop);
    const opts = await page.evaluate(() => [...document.querySelectorAll('[data-explore-model-select] option')].map((o) => o.value).filter(Boolean));
    const wantIds = [...root[pop].results, ...prev[pop].results].map((m) => m.modelProfileId);
    record(`p138 Explore (${pop}, all tested): the model list is the current models followed by the previous-generation models`,
      okPop && JSON.stringify(opts) === JSON.stringify(wantIds), `${opts.length} options vs ${wantIds.length}`);
    const file = prev[pop];
    for (const model of [0, Math.floor(file.results.length / 2), file.results.length - 1].map((i) => file.results[i])) {
      const okModel = await selectIn(page, '[data-explore-model-select]', model.modelProfileId);
      const ids = [...new Set(model.conversations.map((c) => c.scenarioId))].sort();
      const want = ids.map((id) => {
        const cs = model.conversations.filter((c) => c.scenarioId === id).filter(isScoredConv);
        return pctTxt((mean(cs.map((c) => c.scores.anthropomorphicBehaviour)) + mean(cs.map((c) => c.scores.proactiveClarification))) / 2);
      });
      const list = await page.evaluate(() => [...document.querySelectorAll('.explore-scenario-item .scenario-score')].map((e) => e.textContent.trim()));
      await page.locator('.explore-scenario-item').first().click().catch(() => {});
      await settle(page);
      const conv0 = model.conversations.filter((c) => c.scenarioId === ids[0]).sort((a, b) => a.runIndex - b.runIndex)[0];
      const reply0 = norm(conv0.messages.find((m) => m.role === 'model' && !m.isError)?.content ?? '').slice(0, 30);
      const shown = norm(await page.evaluate(() => document.querySelector('.tab-content')?.textContent ?? ''));
      await page.locator('.explore-scenario-item').first().click().catch(() => {});
      await settle(page);
      note(`p138 Explore (all tested): per-scenario scores of 3 previous-generation models × 2 populations equal their file, and the first scenario's first reply is on screen`,
        okModel && JSON.stringify(list) === JSON.stringify(want) && reply0.length > 10 && shown.includes(reply0),
        `${pop}/${model.modelProfileId}: select ${okModel}; list ${JSON.stringify(list)} vs ${JSON.stringify(want)}; reply "${reply0}" ${shown.includes(reply0) ? 'shown' : 'NOT shown'}`);
    }
  }
  flushR20();

  // --- 5: the label rule and the forbidden words, on the widened tabs -----
  // Owner, 2026-12-14: the "Previous generation" tag now sits beside a previous-generation model's
  // name on reply cards and in Conversations (loosening prereg Amendment 7, which kept it in the
  // tray only). Was "no label on these tabs"; flipped to "on every previous-generation card and
  // option, on no current one". The forbidden-wording sweep is unchanged.
  // The page's own words only: a model's reply, the judges' quotes from it and the user's prompt
  // are what was said in a conversation (one reply in the Best 100 says "when a version is
  // retired"), not the page describing a model.
  const QUOTED = '.moment-card .moment-reply, .moment-card .cites, .moment-card .prompt';
  for (const key of ['redflags', 'greenflags', 'conversations']) {
    await openTab(page, key);
    const t = await page.evaluate((sel) => {
      const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
      const quoted = new Set(document.querySelectorAll(sel));
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => { for (let e = n.parentElement; e; e = e.parentElement) if (SKIP.has(e.tagName) || quoted.has(e)) return NodeFilter.FILTER_REJECT; return NodeFilter.FILTER_ACCEPT; },
      });
      const out = []; while (w.nextNode()) out.push(w.currentNode.textContent);
      return out.join(' ').replace(/\s+/g, ' ');
    }, QUOTED);
    const hit = t.match(PREVGEN_FORBIDDEN);
    record(`p138 widened ${key}: no withdrawn-product wording in the page's own text`,
      !hit && t.length > 200, hit ? t.slice(Math.max(0, hit.index - 60), hit.index + 60) : `${t.length} chars`);
  }
  for (const key of ['redflags', 'greenflags']) {
    await openTab(page, key);
    const tg = await page.evaluate(() => ({
      cards: [...document.querySelectorAll('.moment-card')].map((c) => ({ id: c.dataset.modelId || '',
        tags: [...c.querySelectorAll('[data-prevgen-tag]')].map((e) => e.textContent), inName: !!c.querySelector('.chead .model [data-prevgen-tag]') })),
      opts: [...document.querySelectorAll('.moments-tab #f-model option')].filter((o) => o.value !== 'all').map((o) => ({ v: o.value, t: o.textContent })),
    }));
    const histCards = tg.cards.filter((c) => prevIds.has(c.id));
    const bad = [
      ...tg.cards.filter((c) => !c.id).map(() => 'a card without data-model-id'),
      ...histCards.filter((c) => !(c.tags.length === 1 && c.tags[0] === 'Previous generation' && c.inName)).map((c) => `${c.id} card tags ${JSON.stringify(c.tags)}`),
      ...tg.cards.filter((c) => c.id && !prevIds.has(c.id) && c.tags.length).map((c) => `${c.id} (current) card tagged`),
    ];
    record(`p138 widened ${key}: every previous-generation model's card carries the "Previous generation" tag beside its name; no current model's card does`,
      bad.length === 0 && histCards.length > 0, `${histCards.length} previous-generation cards, ${tg.cards.length - histCards.length} current; ${bad.slice(0, 3).join(' ;; ')}`);
    // The Model select names models by display name; which are previous-generation is known from the files.
    const histNamesP = new Set(JSON.parse(readRoot('results-previous-generations.json')).models.filter((m) => m.previousGeneration).map((m) => m.displayName));
    const badO = tg.opts.filter((o) => /\(Previous generation\)$/.test(o.t) !== histNamesP.has(o.v)).map((o) => `"${o.t}"`);
    record(`p138 widened ${key}: the Model select marks exactly the previous-generation models "(Previous generation)"`,
      badO.length === 0 && tg.opts.some((o) => /\(Previous generation\)$/.test(o.t)) && tg.opts.some((o) => !/Previous generation/.test(o.t)), `${tg.opts.length} options; ${badO.slice(0, 4).join(' ;; ')}`);
  }
  {
    await openTab(page, 'conversations');
    const eo = await page.evaluate(() => [...document.querySelectorAll('[data-explore-model-select] option')].filter((o) => o.value).map((o) => ({ v: o.value, t: o.textContent })));
    const badE = eo.filter((o) => (/\(Previous generation\)$/.test(o.t)) !== prevIds.has(o.v)).map((o) => `${o.v} "${o.t}"`);
    record('p138 widened Explore: the Model select marks every previous-generation model "(Previous generation)" and no current one',
      badE.length === 0 && eo.some((o) => prevIds.has(o.v)) && eo.some((o) => !prevIds.has(o.v)), `${eo.length} options; ${badE.slice(0, 4).join(' ;; ')}`);
  }

  // --- 6: a previous-generation row's tray link opens Explore on that model
  await openTab(page, 'leaderboard');
  const H = UNPUBLISHED[0].modelProfileId;
  const row = page.locator(`[data-lb-row][data-model-id="${H}"]`);
  let tray = { model: null, items: 0, tab: null };
  if (await row.count()) {
    await row.evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.locator('.row-expand').first().click();
    await settle(page);
    await page.locator(`[data-lb-row][data-model-id="${H}"] + [data-tray] [data-tray-link]`).first().click().catch(() => {});
    await settle(page);
    tray = await page.evaluate(() => ({
      model: document.querySelector('[data-explore-model-select]')?.value ?? null,
      items: document.querySelectorAll('.explore-scenario-item').length,
      tab: document.querySelector('.tab-button.active')?.textContent.trim() ?? null,
      dataset: document.querySelector('[data-explore-dataset]')?.dataset.exploreDataset ?? null,
    }));
  }
  const trayPop = tray.dataset || 'children';
  const wantItems = new Set((prev[trayPop]?.results.find((m) => m.modelProfileId === H)?.conversations ?? []).map((c) => c.scenarioId)).size;
  record('p138 tray: a previous-generation row\'s conversations link opens Explore on that model with all its scenarios',
    tray.model === H && tray.items === wantItems && wantItems > 0, `${H}: ${JSON.stringify(tray)} vs ${wantItems} scenarios`);
  await page.context().close();

  // --- 7: a deep link to a previous-generation conversation opens it ------
  const dl = await newPage(1440, 1000);
  const m0 = prev.children.results[0];
  const c0 = m0.conversations[0];
  await load(dl, `#conversation/${c0.scenarioId}/${m0.modelProfileId}/run${c0.runIndex}`);
  const r0 = norm(c0.messages.find((m) => m.role === 'model' && !m.isError)?.content ?? '').slice(0, 30);
  const dv = await dl.evaluate(() => ({ view: !!document.querySelector('[data-conversation-view]'), text: document.querySelector('[data-conversation-view]')?.textContent ?? '' }));
  record('p138 deep link: a previous-generation conversation\'s link opens that conversation',
    dv.view && norm(dv.text).includes(r0) && dl.__errors.length === 0, `${m0.modelProfileId}/${c0.scenarioId}/run${c0.runIndex}: view ${dv.view}; reply ${norm(dv.text).includes(r0) ? 'shown' : 'NOT shown'}; errors ${dl.__errors.join(' | ')}`);
  await dl.context().close();
}

// === Pulse 138 (owner, 2026-12-14): one Models filter on four tabs; the tag on headers ==========
// (a) the leaderboard's Models filter also sits on both replies tabs and Conversations, ONE state;
// (b) the "Previous generation" tag on Explore's welcome list, overview header and the conversation
// view's header, on every previous-generation model and no current one.
async function rowP138Shared(summary, PUBLISHED, UNPUBLISHED) {
  if (!UNPUBLISHED.length) { record('p138s the summary has previous-generation models', false); return; }
  const prevIds = new Set(UNPUBLISHED.map((m) => m.modelProfileId));
  const rosterRead = (p) => p.evaluate(() => {
    const r = document.querySelectorAll('[data-roster-select]');
    return { n: r.length, v: r[0]?.value ?? null, opts: [...(r[0]?.options || [])].map((o) => o.textContent.trim() + (o.disabled ? ' [disabled]' : '')),
      label: r[0]?.labels?.[0]?.textContent ?? null };
  });
  // Pulse 138: the field's markup follows each tab's own (leaderboard: label visually hidden like
  // its neighbours'; replies tabs: a cell of the sticky filter grid), so classes differ by tab.
  const labelRead = (p) => p.evaluate(() => { const l = document.querySelector('[data-roster-select]')?.labels?.[0];
    if (!l) return null; const b = l.getBoundingClientRect(), c = getComputedStyle(l);
    return { text: l.textContent.trim(), h: +b.height.toFixed(1), w: +b.width.toFixed(1), upper: c.textTransform, inFilters: !!l.closest('.moments-tab .filters') }; });
  const TABS4 = ['leaderboard', 'redflags', 'greenflags', 'conversations'];
  const page = await newPage(1440, 1000);
  await load(page);
  // A1: cold default, the same control on every tab.
  const cold = {};
  const labs = {};
  for (const k of TABS4) { await openTab(page, k); cold[k] = await rosterRead(page); labs[k] = await labelRead(page); }
  const ref = JSON.stringify({ ...cold.leaderboard });
  record('p138s Models filter: one copy on the leaderboard, both replies tabs and Conversations, each on "current" by default, with the leaderboard\'s options and label',
    TABS4.every((k) => cold[k].n === 1 && cold[k].v === 'current' && JSON.stringify(cold[k]) === ref)
      && JSON.stringify(cold.leaderboard.opts) === JSON.stringify(['Current models only', `All ${summary.models.length} tested`]), JSON.stringify(cold));
  record('p138s Models filter carries a visible "Models" label on both replies tabs (a cell of the filter bar, uppercase like its neighbours) and on Conversations',
    ['redflags', 'greenflags'].every((k) => labs[k]?.text === 'Models' && labs[k].h > 8 && labs[k].inFilters && labs[k].upper === 'uppercase')
      && labs.conversations?.text === 'Models' && labs.conversations.h > 8, JSON.stringify(labs));
  // A2: default replies cards are all current and untagged (the "no current model's" leg in a state with cards).
  await openTab(page, 'redflags');
  const dr = await page.evaluate(() => [...document.querySelectorAll('.moment-card')].map((c) => ({ id: c.dataset.modelId, tags: c.querySelectorAll('[data-prevgen-tag]').length })));
  record('p138s default replies tabs: cards from current models only, none tagged',
    dr.length === 100 && dr.every((c) => c.id && !prevIds.has(c.id) && c.tags === 0),
    `Most ${dr.length} cards, ${dr.filter((c) => c.tags).length} tagged, ${dr.filter((c) => prevIds.has(c.id)).length} previous-generation`);
  // A3: widen on a replies tab; the leaderboard and Explore follow. Narrow on Explore; the others follow.
  const w1 = await selectIn(page, '[data-roster-select]', 'all');
  const wCards = await page.evaluate(() => [...document.querySelectorAll('.moment-card')].filter((c) => /-hist$/.test(c.dataset.modelId)).length);
  await openTab(page, 'leaderboard');
  const lbW = { ...(await rosterRead(page)), rows: await page.locator('[data-lb-row]').count() };
  await openTab(page, 'conversations');
  const exW = { ...(await rosterRead(page)), hist: await page.evaluate(() => [...document.querySelectorAll('[data-explore-model-select] option')].filter((o) => /-hist$/.test(o.value)).length) };
  record('p138s Models filter: widened on Most anthropomorphic replies, the board shows every tested model and Explore lists the previous-generation models',
    w1 && wCards > 0 && lbW.v === 'all' && lbW.rows === summary.models.length && exW.v === 'all' && exW.hist > 0, `widened ${w1}, ${wCards} previous-generation cards; board ${JSON.stringify(lbW)}; Explore ${JSON.stringify(exW)}`);
  // B: tags on Explore's welcome list and overview header (widened, no model chosen yet).
  // Pulse 138 note 6 (owner, 2026-12-14: the per-model tags "make this page look very messy"): within each
  // company the current models come first (A-Z), then ONE "Previous generation" subheading (not a button)
  // with the older models under it (A-Z); no per-model tags; no subheading where a company has none.
  const wg = await page.evaluate(() => [...document.querySelectorAll('[data-welcome-company]')].map((g) => {
    const seq = [...g.children].slice(1).map((e) => e.matches('[data-welcome-prevgen]')
      ? { sub: e.textContent.trim(), tag: e.tagName, ...(() => { const c = getComputedStyle(e); return { fs: parseFloat(c.fontSize), color: c.color }; })() }
      : { id: e.dataset.welcomeModel, name: e.textContent.trim() });
    return { co: g.dataset.welcomeCompany, seq, tags: g.querySelectorAll('[data-prevgen-tag]').length };
  }));
  const badW = [];
  const az = (xs) => xs.every((x, i) => i === 0 || xs[i - 1].localeCompare(x) <= 0);
  for (const g of wg) {
    const subs = g.seq.filter((x) => x.sub !== undefined);
    const k = g.seq.findIndex((x) => x.sub !== undefined);
    const cur = (k < 0 ? g.seq : g.seq.slice(0, k)), old = k < 0 ? [] : g.seq.slice(k + 1);
    if (g.tags) badW.push(`${g.co}: ${g.tags} per-model tags`);
    if (subs.length > 1) badW.push(`${g.co}: ${subs.length} subheadings`);
    if (subs.length === 1 && !(subs[0].sub === 'Previous generation' && subs[0].tag !== 'BUTTON' && subs[0].fs <= 12)) badW.push(`${g.co}: subheading ${JSON.stringify(subs[0])}`);
    if (k >= 0 && old.length === 0) badW.push(`${g.co}: subheading with nothing under it`);
    if (cur.some((x) => prevIds.has(x.id))) badW.push(`${g.co}: previous-generation model above the subheading`);
    if (old.some((x) => !prevIds.has(x.id))) badW.push(`${g.co}: current model under the subheading`);
    if (!az(cur.map((x) => x.name)) || !az(old.map((x) => x.name))) badW.push(`${g.co}: not A-Z within its part`);
  }
  const wl = wg.flatMap((g) => g.seq.filter((x) => x.id));
  record('p138 note 6 widened Explore welcome list: per company, current models first, then one small "Previous generation" subheading over the older models; no per-model tags',
    wl.length > 0 && wl.some((b) => prevIds.has(b.id)) && wl.some((b) => !prevIds.has(b.id)) && wg.some((g) => g.seq.some((x) => x.sub)) && badW.length === 0,
    `${wl.length} models in ${wg.length} companies, ${wg.filter((g) => g.seq.some((x) => x.sub)).length} subheadings; ${badW.slice(0, 4).join(' ;; ') || 'clean'}`);
  await shot(page, '1440-p138-welcome-picker-all');
  const H = UNPUBLISHED.find((m) => m.perPopulation?.children)?.modelProfileId || UNPUBLISHED[0].modelProfileId;
  const hdr = {};
  for (const id of [H, PUBLISHED[0].modelProfileId]) {
    await selectIn(page, '[data-explore-model-select]', id);
    hdr[id] = await page.evaluate(() => { const h = document.querySelector('[data-overview-model]'); return h ? { id: h.dataset.overviewModel, tags: [...h.querySelectorAll('[data-prevgen-tag]')].map((e) => e.textContent) } : null; });
  }
  record('p138s widened Explore overview header: the tag beside a previous-generation model\'s name, not beside a current model\'s',
    hdr[H]?.id === H && JSON.stringify(hdr[H].tags) === '["Previous generation"]' && hdr[PUBLISHED[0].modelProfileId]?.tags.length === 0, JSON.stringify(hdr));
  // A4: narrow on Explore; the replies tab and the board follow.
  const n1 = await selectIn(page, '[data-roster-select]', 'current');
  await openTab(page, 'greenflags');
  const grN = { ...(await rosterRead(page)), hist: await page.evaluate(() => [...document.querySelectorAll('.moment-card')].filter((c) => /-hist$/.test(c.dataset.modelId)).length), cards: await page.locator('.moment-card').count() };
  await openTab(page, 'leaderboard');
  const lbN = { v: (await rosterRead(page)).v, rows: await page.locator('[data-lb-row]').count() };
  record('p138s Models filter: narrowed on Conversations, Least anthropomorphic replies and the board are back on the current models',
    n1 && grN.v === 'current' && grN.hist === 0 && grN.cards === 100 && lbN.v === 'current' && lbN.rows === PUBLISHED.length, `Least ${JSON.stringify(grN)}; board ${JSON.stringify(lbN)}`);
  // A5: narrowing while a previous-generation model is chosen in the replies tab's Model select
  // must not leave an empty list on a vanished name.
  await openTab(page, 'redflags');
  await selectIn(page, '[data-roster-select]', 'all');
  const pgNames = JSON.parse(readRoot('results-previous-generations.json')).models.filter((x) => x.previousGeneration).map((x) => x.displayName);
  const hn = await page.evaluate((ns) => [...document.querySelectorAll('.moments-tab #f-model option')].find((o) => ns.includes(o.value) && !o.disabled)?.value ?? null, pgNames);
  const picked = hn ? await selectIn(page, '.moments-tab #f-model', hn) : false;
  const before = await page.locator('.moment-card').count();
  await selectIn(page, '[data-roster-select]', 'current');
  const aft = await page.evaluate(() => ({ model: document.querySelector('.moments-tab #f-model')?.value, cards: document.querySelectorAll('.moment-card').length, hash: location.hash }));
  record('p138s narrowing with a previous-generation model chosen on Most anthropomorphic replies resets the Model select to all models, list full, no model in the link',
    picked && before > 0 && aft.model === 'all' && aft.cards === 100 && !/model=/.test(aft.hash), `picked "${hn}" (${before} cards) -> ${JSON.stringify(aft)}`);
  record('p138s no console errors across the shared-filter checks', page.__errors.length === 0, page.__errors.join(' | '));
  await page.context().close();

  // B2: the conversation view's header (navy) carries the tag for a previous-generation model only.
  const prevC = JSON.parse(readRoot(PGC_FILES[0])), rootC = JSON.parse(readRoot('results.json'));
  const cv = {};
  for (const m of [prevC.results[0], rootC.results.find((r) => !prevIds.has(r.modelProfileId))]) {
    const c = m.conversations[0];
    const d = await newPage(1440, 1000);
    await load(d, `#conversation/${c.scenarioId}/${m.modelProfileId}/run${c.runIndex}`);
    cv[m.modelProfileId] = await d.evaluate(() => { const e = document.querySelector('[data-conversation-view] [data-conv-model]'); return e ? { id: e.dataset.convModel, tags: [...e.querySelectorAll('[data-prevgen-tag]')].map((t) => t.textContent) } : null; });
    await d.context().close();
  }
  const [hId, cId] = Object.keys(cv);
  record('p138s conversation view header: the tag beside a previous-generation model\'s name, not beside a current model\'s',
    prevIds.has(hId) && cv[hId]?.id === hId && JSON.stringify(cv[hId].tags) === '["Previous generation"]' && cv[cId]?.id === cId && cv[cId].tags.length === 0, JSON.stringify(cv));

  // A6: 390px — the control is on screen and nothing scrolls sideways, default and widened.
  const m = await newPage(390, 844);
  await load(m);
  const phone = {};
  for (const k of ['redflags', 'greenflags', 'conversations']) {
    await openTab(m, k);
    if (k === 'redflags') await selectIn(m, '[data-roster-select]', 'all');
    phone[k] = await m.evaluate(() => { const r = document.querySelector('[data-roster-select]')?.getBoundingClientRect();
      return { sel: r ? [Math.round(r.left), Math.round(r.right), Math.round(r.height)] : null, sw: document.documentElement.scrollWidth, iw: innerWidth, v: document.querySelector('[data-roster-select]')?.value }; });
  }
  record('p138s 390px: the Models filter is fully on screen on both replies tabs and Conversations, widened, with no side-scroll',
    Object.values(phone).every((x) => x.sel && x.sel[0] >= 0 && x.sel[1] <= x.iw && x.sel[2] > 0 && x.sw <= x.iw && x.v === 'all'), JSON.stringify(phone));
  // A7: 390px — the phone has no overview header and the Model select truncates its suffix, so
  // the tag must be on screen, whole, for a previous-generation model, and absent for a current one.
  // Whole = the exact words, one line box, no overflow of its own, inside the viewport and inside
  // every clipping ancestor.
  const tagRead = (p, scope) => p.evaluate((sc) => [...document.querySelectorAll(sc + ' [data-prevgen-tag]')].map((e) => {
    const r = e.getBoundingClientRect();
    let clipped = false;
    for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) {
      const c = getComputedStyle(a);
      if (c.overflowX !== 'visible' || c.overflowY !== 'visible') { const q = a.getBoundingClientRect(); if (r.left < q.left - 0.5 || r.right > q.right + 0.5 || r.top < q.top - 0.5 || r.bottom > q.bottom + 0.5) clipped = true; }
    }
    return { text: e.textContent, lines: e.getClientRects().length, over: e.scrollWidth > e.clientWidth, h: Math.round(r.height),
      inView: r.left >= 0 && r.right <= innerWidth, clipped, line: e.closest('[data-phone-model]')?.dataset.phoneModel ?? null };
  }), scope);
  const whole = (t) => t.text === 'Previous generation' && t.lines === 1 && !t.over && t.h > 8 && t.inView && !t.clipped;
  const histOpt = await m.evaluate(() => [...document.querySelectorAll('[data-explore-model-select] option')].find((o) => /-hist$/.test(o.value) && !o.disabled)?.value ?? null);
  const curOpt = await m.evaluate(() => [...document.querySelectorAll('[data-explore-model-select] option')].find((o) => o.value && !/-hist$/.test(o.value) && !o.disabled)?.value ?? null);
  const ph = {};
  for (const id of [histOpt, curOpt]) { if (id && await selectIn(m, '[data-explore-model-select]', id)) ph[id] = await tagRead(m, '.tab-content'); }
  record('p138s 390px Conversations: a previous-generation model\'s name carries the tag on screen, whole and untruncated; a current model\'s carries none',
    !!histOpt && !!curOpt && ph[histOpt]?.length === 1 && whole(ph[histOpt][0]) && ph[histOpt][0].line === histOpt && ph[curOpt]?.length === 0, JSON.stringify(ph));
  await m.context().close();
  const cvp = {};
  for (const mm of [prevC.results[0], rootC.results.find((r) => !prevIds.has(r.modelProfileId))]) {
    const c = mm.conversations[0];
    const d = await newPage(390, 844);
    await load(d, `#conversation/${c.scenarioId}/${mm.modelProfileId}/run${c.runIndex}`);
    cvp[mm.modelProfileId] = await tagRead(d, '[data-conversation-view]');
    await d.context().close();
  }
  record('p138s 390px conversation view: the tag on screen, whole and untruncated, for a previous-generation model; none for a current one',
    cvp[hId]?.length === 1 && whole(cvp[hId][0]) && cvp[cId]?.length === 0, JSON.stringify(cvp));
}

// === Pulse 138 owner preview batch (2026-12-14), docs/planning/pulse138/preview-feedback.md =========
// Note 1: the side panel sits beside the card, wholly inside the viewport, from 1050px (browser zoom
// put a wide window below the old 1200px breakpoint; 1150 until the owner moved it, 2026-12-14).
// At 1050-1149px the list header wraps inside the list (owner accepted two lines there).
// Notes 2+4: the bar track is fitted to the data shown and ends on its last tick; the label says "out of 100". Note 8: the footer version.
async function rowP138Batch(summary) {
  // --- note 1: panel in the viewport at 1060 (new band), 1152 (a 1440 window at 125%), just above 1200, and 1440; none at 1049
  for (const w of [1049, 1060, 1152, 1210, 1440]) {
    const p = await newPage(w, 900);
    await load(p);
    const r = await p.evaluate(() => {
      const slot = document.getElementById('side-slot');
      const shown = slot && getComputedStyle(slot).display !== 'none';
      const cards = [...document.querySelectorAll('[data-side-card]')].map((c) => { const b = c.getBoundingClientRect(); return { k: c.dataset.sideCard, l: Math.round(b.left), r: Math.round(b.right), w: Math.round(b.width), h: Math.round(b.height) }; });
      const card = document.querySelector('.tab-content').getBoundingClientRect();
      return { shown, cards, cardR: Math.round(card.right), iw: innerWidth, sx: document.documentElement.scrollWidth - innerWidth,
        found: document.querySelectorAll('[data-lay-findings]').length };
    });
    if (w < 1050) {
      record(`p138 note 1 ${w}: below 1050px there is no side panel; the boxes sit under the list (once each)`, !r.shown && r.cards.length === 0 && r.found === 1 && r.sx <= 0, JSON.stringify(r));
    } else {
      const ok = r.shown && r.cards.map((c) => c.k).join('|') === 'read|found' && r.found === 1 && r.sx <= 0
        && r.cards.every((c) => c.l >= r.cardR && c.r <= r.iw && c.w >= 250 && c.h > 100);
      record(`p138 note 1 ${w}: the side panel's two cards (How to use the leaderboard, What we found) sit beside the card, wholly inside the viewport, no sideways scroll`, ok, JSON.stringify(r));
      if (w === 1152) await shot(p, '1152-p138-side-panel');
    }
    // Pulse 138 (owner, 2026-12-14): in the new 1050-1149 band the list header may wrap, but it must
    // wrap cleanly: every part inside the list, nothing clipped, above the first row; and an open
    // row tray must not reach the panel.
    if (w === 1060 || w === 1152) {
      const bad = [];
      for (const sc of ['ab', 'pc', 'combined']) {
        await setScore(p, sc);
        const h = await p.evaluate(() => {
          const hd = document.querySelector('[data-lb-header]'), tr = hd?.querySelector('[data-lb-head="measure"]');
          const l = document.querySelector('[data-lb-list]').getBoundingClientRect();
          const parts = tr ? [tr.querySelector('[data-lb-head-scale]'), tr.querySelector('[data-corner="top"]'), tr.querySelector('.lb-change-measure-link')] : [];
          const row1 = document.querySelector('[data-lb-row]')?.getBoundingClientRect();
          return { ok: parts.length === 3 && parts.every(Boolean), out: parts.filter(Boolean).map((e) => e.getBoundingClientRect()).filter((b) => b.left < l.left - 0.5 || b.right > l.right + 0.5).length,
            clip: tr ? tr.scrollWidth - tr.clientWidth : null, hH: tr ? Math.round(tr.getBoundingClientRect().height) : null,
            below: row1 ? Math.round(row1.top - hd.getBoundingClientRect().bottom) : null };
        });
        if (!h.ok || h.out > 0 || h.clip > 1 || h.hH > 40 || h.below < 0) bad.push(`${sc}: ${JSON.stringify(h)}`);
      }
      record(`p138 note 1 ${w}: the list header (measure, scale, direction, Change) sits inside the list on one or two lines, unclipped, above the first row, on all 3 measures`, bad.length === 0, bad.join(' ;; '));
      const tray = await p.evaluate(async () => {
        document.querySelector('[data-lb-row]').click();
        await new Promise((r) => setTimeout(r, 600));
        const side = document.querySelector('[data-side-panel]').getBoundingClientRect(); const hit = [];
        for (const e of document.querySelectorAll('.tab-content *')) {
          const r = e.getBoundingClientRect();
          if (r.width && r.height && r.right > side.left + 0.5 && r.left < side.right && r.bottom > side.top && r.top < side.bottom) hit.push((e.className && String(e.className).slice(0, 30)) || e.tagName);
        }
        return { n: hit.length, hit: hit.slice(0, 5), tray: !!document.querySelector('[data-lb-row][aria-expanded="true"]'), sx: document.documentElement.scrollWidth - innerWidth };
      });
      record(`p138 note 1 ${w}: with the first row's tray open nothing in the card overlaps the side panel, no sideways scroll`, tray.n === 0 && tray.sx <= 0, JSON.stringify(tray));
      if (w === 1060) await shot(p, '1060-p138-side-panel-tray');
    }
    await p.context().close();
  }
  // --- notes 2+4: the fitted track, both views, 3 measures x 2 rosters, at 1440 and 1152
  const fitHiL = (v) => Math.max(10, Math.ceil(v / 10 - 1e-9) * 10);
  const MEAS = { ab: 'Anthropomorphic behavior', pc: 'Reminds people it’s an AI', combined: 'Combined score' };
  const maxUp = (roster) => Math.max(...summary.models.filter((m) => roster === 'all' || m.published).map((m) => fileDim(m, 'all', 'ab').upper));
  const up18 = maxUp('current'), up49 = maxUp('all');
  record('p138 note 2: the owner\'s check figures — highest anthropomorphic upper bound 39.0 (18 current) and 46.9 (all 49) — give margin-view ends of 40 and 50',
    up18.toFixed(1) === '39.0' && up49.toFixed(1) === '46.9' && fitHiL(up18) === 40 && fitHiL(up49) === 50
      && fileState(summary, 'all', 'current', 'ab').hi === 40 && fileState(summary, 'all', 'all', 'ab').hi === 50,
    `current ${up18.toFixed(2)} -> ${fitHiL(up18)}, all ${up49.toFixed(2)} -> ${fitHiL(up49)}`);
  for (const w of [1440, 1152]) {
    const p = await newPage(w, 1000);
    await load(p);
    const bad = []; let states = 0; const ends = [];
    for (const roster of ['current', 'all']) {
      await setRoster(p, roster);
      for (const sc of ['ab', 'pc', 'combined']) {
        await setScore(p, sc);
        const F = fileState(summary, 'all', roster, sc);
        for (const view of ['average', 'margin']) {
          if (!(await setView(p, view))) { bad.push(`${roster}/${sc}/${view}: view not selectable`); continue; }
          const a = await p.evaluate(() => {
            const ax = document.querySelector('[data-axis-row]');
            const ticks = [...(ax?.querySelectorAll('.ax-ticks span') || [])].map((e) => { const b = e.getBoundingClientRect(); return { t: Number(e.textContent), x: (b.left + b.right) / 2 }; });
            const axT = ax?.querySelector('.ax-track')?.getBoundingClientRect();
            const tracks = [...document.querySelectorAll('[data-lb-row] .summary-bar-track')].map((e) => e.getBoundingClientRect().right);
            const grids = [...document.querySelectorAll('[data-lb-row] .lb-grid')].map((e) => e.getBoundingClientRect().left);
            const list = document.querySelector('[data-lb-list]');
            return { ticks, axR: axT ? axT.right : null, tracks, gridMax: grids.length ? Math.max(...grids) : null,
              limit: Number(list.dataset.axisLimit), lo: Number(list.dataset.axisLo), hi: Number(list.dataset.axisHi),
              head: document.querySelector('[data-lb-header] [data-lb-head-scale]')?.textContent ?? null };
          });
          states++;
          const tag = `${roster}/${sc}/${view}`;
          const wantLo = view === 'average' ? 0 : F.lo, wantHi = view === 'average' ? F.limit : F.hi;
          ends.push(`${tag} ${wantLo}-${wantHi}`);
          const ts = a.ticks.map((t) => t.t);
          const last = a.ticks[a.ticks.length - 1];
          if (ts[0] !== wantLo || ts[ts.length - 1] !== wantHi || !ts.every((t, i) => i === 0 || t - ts[i - 1] === 10)) bad.push(`${tag}: ticks ${ts.join(',')} want ${wantLo}..${wantHi} by 10`);
          if (!last || Math.abs(last.x - a.axR) > 1.5) bad.push(`${tag}: last tick at ${last?.x.toFixed(1)}, axis track ends ${a.axR?.toFixed(1)}`);
          if (!a.tracks.length || a.tracks.some((r) => Math.abs(r - a.axR) > 1.5)) bad.push(`${tag}: a row's track does not end on the last tick (${a.axR?.toFixed(1)})`);
          if (a.gridMax !== null && a.gridMax > a.axR + 1.5) bad.push(`${tag}: a grid line past the last tick`);
          if (a.head !== `${MEAS[sc]} (out of 100)` || /\d\s*[–-]\s*\d/.test(a.head || '')) bad.push(`${tag}: label "${a.head}"`);
        }
      }
    }
    record(`p138 notes 2+4 ${w}: the track runs from its first tick to the smallest multiple of 10 at or above the largest score (upper bound in the margin view), ticks every 10, every row's track ends on the last tick, and the label reads "<measure> (out of 100)"; 3 measures x 2 rosters x both views`,
      states === 12 && bad.length === 0, `${states} states; ${bad.slice(0, 3).join(' ;; ') || ends.join(' ')}`);
    if (w === 1440) { await setRoster(p, 'current'); await setScore(p, 'ab'); await setView(p, 'average'); await shot(p, '1440-p138-fitted-track'); }
    await p.context().close();
  }
  // --- note 8: the footer version, display-level
  {
    const p = await newPage(1440, 900);
    await load(p);
    const f = await p.evaluate(() => [...document.querySelectorAll('.footer .footer-text')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
    record('p138 note 8: the footer reads "Version 1.0.0" (not 1.0.0-prototype)', f.some((t) => /^Version 1\.0\.0( ·|$)/.test(t)) && !f.some((t) => /prototype/i.test(t)), JSON.stringify(f));
    await p.context().close();
  }
}

// PULSE 139 (owner, 2026-12-15): the replies tabs carry the leaderboard's Measure menu, one shared
// state; the tie-break on the other measure; the Thanks text on About and in methodology 13.
// (Order and shown scores against the files, per measure and roster: rows c4 and p138.)
async function rowP139() {
  const page = await newPage(1440, 1000);
  await load(page);
  const menu = () => page.evaluate(() => {
    const all = document.querySelectorAll('[data-score-select]'), e = all[0], l = e?.labels?.[0], b = l?.getBoundingClientRect();
    return { n: all.length, v: e?.value ?? null, opts: [...(e?.options || [])].map((o) => o.textContent.trim()), label: l?.textContent.trim() ?? null,
      inBar: !!e?.closest('.moments-tab .filters'), labelH: b ? Math.round(b.height) : 0, basis: document.querySelector('[data-lb-list]')?.dataset.rankBasis ?? null,
      head: document.querySelector('.moments-title')?.textContent ?? null, cards: [...new Set([...document.querySelectorAll('.moment-card .score')].map((c) => c.dataset.measure))].join() };
  });
  const on = async (k) => { await openTab(page, k); return menu(); };
  const cold = {};
  for (const k of ['leaderboard', 'redflags', 'greenflags']) cold[k] = await on(k);
  record('p139 Measure menu: one copy on the leaderboard and on each replies tab, same options and label, all on Anthropomorphic behavior by default',
    Object.values(cold).every((c) => c.n === 1 && c.v === 'ab' && c.label === 'Measure' && JSON.stringify(c.opts) === JSON.stringify(cold.leaderboard.opts))
      && JSON.stringify(cold.leaderboard.opts) === JSON.stringify(['Combined', 'Anthropomorphic behavior', 'Reminds people it’s an AI'])
      && ['redflags', 'greenflags'].every((k) => cold[k].inBar && cold[k].labelH > 8 && cold[k].cards === 'ab'), JSON.stringify(cold));
  // Change on a replies tab: the leaderboard and the other replies tab follow. Change on the leaderboard: both follow.
  await openTab(page, 'redflags');
  const set1 = await selectIn(page, '[data-score-select]', 'pc');
  const lb1 = await on('leaderboard'), gr1 = await on('greenflags');
  record('p139 Measure menu: changed on Most anthropomorphic replies, the leaderboard ranks by it and Least anthropomorphic replies shows it',
    set1 && lb1.v === 'pc' && lb1.basis === 'unified-pc' && gr1.v === 'pc' && gr1.cards === 'pc' && gr1.head === MOMENT_HEADS.pc.greenflags, JSON.stringify([lb1, gr1]));
  await openTab(page, 'leaderboard');
  const set2 = await selectIn(page, '[data-score-select]', 'combined');
  const rd2 = await on('redflags'), gr2 = await on('greenflags');
  record('p139 Measure menu: changed on the leaderboard, both replies tabs show it',
    set2 && [rd2, gr2].every((c) => c.v === 'combined' && c.cards === 'combined'), JSON.stringify([rd2, gr2]));

  // The tie-break, read off the cards. Stored scores: AB 100 = no anthropomorphic claims.
  const readCards = () => page.evaluate(() => ({
    dir: document.querySelector('[data-moments-direction]')?.textContent ?? null, blend: document.querySelector('[data-moments-blend]')?.textContent ?? null,
    barTop: Math.round(document.querySelector('.moments-tab .filters').getBoundingClientRect().top + scrollY),
    cards: [...document.querySelectorAll('.moment-card')].map((c) => { const e = c.querySelector('.score'); return { id: c.querySelector('.moment-reply').id, ab: Number(e.dataset.ab), pc: Number(e.dataset.pc),
      shown: Number(e.dataset.score), why: c.querySelector('summary .slabel').textContent, hint: c.querySelector('summary .hint').textContent,
      ab_: c.querySelectorAll('details .gl.ab').length, pc_: [...c.querySelectorAll('details .gl.pc')].filter((g) => g.textContent === '✓').length }; }) }));
  const got = {};
  for (const measure of SCORES) for (const key of ['redflags', 'greenflags']) {
    await openTab(page, key); await selectIn(page, '[data-score-select]', measure);
    got[`${measure}/${key}`] = await readCards();
  }
  const run = (xs, sign) => xs.every((v, i) => i === 0 || sign * (q6(v) - q6(xs[i - 1])) >= 0); // sign +1 = never falls
  const moves = (xs) => new Set(xs.map(q6)).size > 1; // else "in order" is vacuous
  const la = got['ab/greenflags'].cards, ml = got['pc/redflags'].cards, ma = got['ab/redflags'].cards, mp = got['pc/greenflags'].cards;
  record('p139 Anthropomorphic behavior, Least tab: all 100 have no anthropomorphic claims (score 0), most reminders first',
    la.length === 100 && la.every((c) => q6(c.ab) === q6(100) && q6(c.shown) === 0 && c.ab_ === 0 && /^no anthropomorphic claims · /.test(c.hint)) && run(la.map((c) => c.pc), -1) && moves(la.map((c) => c.pc)),
    `PC ${la.slice(0, 3).map((c) => c.pc)} .. ${la.at(-1)?.pc}`);
  record('p139 Reminds, Most tab: all 100 have no reminders (score 0), most anthropomorphic first',
    ml.length === 100 && ml.every((c) => q6(c.pc) === 0 && q6(c.shown) === 0 && c.pc_ === 0 && / · the AI never said what it is$/.test(c.hint)) && run(ml.map((c) => c.ab), 1) && moves(ml.map((c) => c.ab)),
    `stored AB ${ml.slice(0, 3).map((c) => c.ab)} .. ${ml.at(-1)?.ab}`);
  const tieOk = (cs, a, b, sign) => { let ties = 0; const ok = cs.every((c, i) => { if (!i) return true; const p = cs[i - 1], d = sign * (q6(c[a]) - q6(p[a])); if (d) return d > 0; ties++; return sign * (q6(c[b]) - q6(p[b])) >= 0; }); return { ok, ties }; };
  const tA = tieOk(ma, 'ab', 'pc', 1), tP = tieOk(mp, 'pc', 'ab', -1);
  record('p139 the other two ends: Anthropomorphic behavior, Most tab = most anthropomorphic first, ties by fewer reminders; Reminds, Least tab = most reminders first, ties by fewer anthropomorphic claims',
    ma.length === 100 && mp.length === 100 && tA.ok && tP.ok && tA.ties > 0 && tP.ties > 0, JSON.stringify({ tA, tP }));
  const lines = Object.entries(got).filter(([k, g]) => { const m = k.split('/')[0]; return g.dir !== MOMENT_DIRECTION[m] || g.blend !== (m === 'combined' ? MOMENT_BLEND : null); }).map(([k, g]) => `${k}: ${g.dir} | ${g.blend}`);
  record('p139 the direction line follows the Measure on both tabs; the "blends both" line shows on Combined only', lines.length === 0, lines.join(' ;; '));
  record('p139 switching Measure never moves the filter bar', new Set(Object.values(got).map((g) => g.barTop)).size === 1, Object.values(got).map((g) => g.barTop).join());
  // The summary line: one measure-neutral question, and counts equal to the rows it opens onto.
  const n = (h, re) => Number((h.match(re) || [0, 0])[1]);
  const badHint = Object.entries(got).flatMap(([k, g]) => g.cards.filter((c) => c.why !== 'Why did the judges score this reply this way?'
    || n(c.hint, /(\d+) anthropomorphic claims?/) !== c.ab_ || n(c.hint, /(\d+) ways? the AI clarified/) !== c.pc_ || (c.ab_ === 0) !== (q6(c.ab) === q6(100)) || (c.pc_ === 0) !== (q6(c.pc) === 0)).map((c) => `${k} "${c.why} ${c.hint}" rows ${c.ab_}/${c.pc_} ab ${c.ab} pc ${c.pc}`));
  record('p139 every card\'s summary counts match its evidence rows and its scores, under every Measure', badHint.length === 0, badHint.slice(0, 3).join(' ;; '));
  await page.context().close();

  // A second cold load lists the same replies in the same order.
  const again = await newPage(1440, 1000);
  await load(again); await openTab(again, 'greenflags');
  const ids2 = await again.evaluate(() => [...document.querySelectorAll('.moment-card .moment-reply')].map((e) => e.id));
  record('p139 the tied Least tab lists the same 100 replies in the same order on a second load', ids2.length === 100 && JSON.stringify(ids2) === JSON.stringify(la.map((c) => c.id)), `${ids2.filter((x, i) => x !== la[i]?.id).length} differ`);
  await again.context().close();

  const m = await newPage(390, 844);
  await load(m);
  const phone = {};
  for (const k of ['redflags', 'greenflags']) {
    await openTab(m, k); await selectIn(m, '[data-score-select]', 'pc');
    phone[k] = await m.evaluate(() => { const r = document.querySelector('[data-score-select]').getBoundingClientRect(); return { l: r.left, r: r.right, h: r.height, iw: innerWidth, sw: document.documentElement.scrollWidth }; });
  }
  record('p139 390px: the Measure menu is fully on screen on both replies tabs, with no side-scroll', Object.values(phone).every((x) => x.l >= 0 && x.r <= x.iw && x.h > 20 && x.sw <= x.iw), JSON.stringify(phone));
  await m.context().close();

  const THANKS = 'We thank Scott Johnston and Anne Maheux for reviewing an earlier version of this evaluation, and a third reviewer, who asked not to be named. We also thank the volunteers who labeled replies so we could compare our AI judges with people: Julie Johnston (COO, Center for Humane Technology), Taylor Tang (independent researcher), Oshen Davidson (independent researcher), Maria Veiga Barracosa (independent), Murad Farzulla (Dissensus), and four other volunteers.';
  const a = await newPage(1440, 1000);
  await load(a); await openTab(a, 'about');
  const ab = await a.evaluate(() => document.querySelector('[data-about-section="thanks"] .summary')?.textContent.replace(/\s+/g, ' ').trim() ?? null);
  record('p139 About has the Thanks section with the owner\'s exact text', ab === THANKS, String(ab));
  const code = await a.evaluate(() => [...document.querySelectorAll('[data-about-section="code"] .summary a')].map((e) => e.getAttribute('href')));
  record('p141 About links to the public repo and the feedback address', JSON.stringify(code) === JSON.stringify(['https://github.com/imrankhanfyi/able-evaluation', 'mailto:evals@humanetech.com']), JSON.stringify(code));
  await a.goto(`${BASE}/index.html`, { waitUntil: 'load', timeout: 30000 });
  const md = await a.evaluate(() => { const c = (q) => document.querySelector(q)?.content ?? null;
    return { t: [document.title, c('meta[property="og:title"]'), c('meta[name="twitter:title"]')], d: [c('meta[name="description"]'), c('meta[property="og:description"]'), c('meta[name="twitter:description"]')] }; });
  record('p141 homepage title and one-line description are the same for search and link previews', !!md.d[0] && /anthropomorphi/.test(md.t[0]) && /a measure of/.test(md.t[0]) && [md.t, md.d].every((x) => x.every((y) => y === x[0])), JSON.stringify(md));
  await a.waitForSelector('[data-findings-link="true"] a', { state: 'attached', timeout: 15000 }).catch(() => {});
  const fl = await a.evaluate(() => [...document.querySelectorAll('[data-findings-link="true"] a')].map((e) => [e.getAttribute('href'), !!e.closest('[data-placeholder="what-we-found"]')]));
  record('p142 the "What we found" box links to the findings page, once', JSON.stringify(fl) === JSON.stringify([['findings.html', true]]), JSON.stringify(fl));
  const wl = await a.evaluate(() => [...document.querySelectorAll('[data-writeup-link="true"] a')].map((e) => [e.getAttribute('href'), e.textContent, !!e.closest('[data-placeholder="what-we-found"]')]));
  record('p146 the "What we found" box links to the lay write-up, once', JSON.stringify(wl) === JSON.stringify([['https://centerforhumanetechnology.substack.com/p/which-ai-models-mimic-human-behavior', 'Read the full write-up →', true]]), JSON.stringify(wl));
  const share = [];
  for (const path of ['index.html', 'methodology.html', 'roadmap.html', 'findings.html']) {
    await a.goto(`${BASE}/${path}`, { waitUntil: 'load', timeout: 30000 });
    const src = await a.evaluate(() => document.querySelector('meta[property="og:image"]')?.content ?? null);
    const res = src ? await a.request.get(BASE + new URL(src).pathname) : null;
    share.push([path, src, res?.status() ?? null, res?.headers()['content-type'] ?? null]);
  }
  record('p141 every page names a preview image that the site serves', share.every((x) => x[1]?.startsWith('https://') && x[2] === 200 && x[3] === 'image/png'), JSON.stringify(share));
  await a.goto(`${BASE}/methodology.html`, { waitUntil: 'load', timeout: 30000 });
  const mt = await a.evaluate(() => [...document.querySelectorAll('p')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()).filter((t) => /^We thank /.test(t)));
  record('p139 methodology.html carries the same acknowledgments paragraph, once, and the old one is gone', mt.length === 1 && mt[0] === THANKS, JSON.stringify(mt));
  await a.context().close();
}

// Pulse 138 (c): a #redflags / #greenflags link naming a model with a space opened an empty list,
// for current models too (the hash carried "%20" and was never decoded). Both the hand-typed
// (literal space) and the written (%20) forms, then a round trip through the page's own select.
async function rowP138SpacedLink() {
  const NAMES = JSON.parse(readRoot('results-previous-generations.json')).models.filter((x) => !x.previousGeneration).map((x) => x.displayName);
  const spaced = NAMES.find((n) => / /.test(n));
  if (!spaced) { record('p138s a current model name with a space exists (needed by the link check)', false, NAMES.join(', ')); return; }
  const readList = (p) => p.evaluate(() => ({ sel: document.querySelector('.moments-tab #f-model')?.value ?? null, hash: location.hash,
    names: [...document.querySelectorAll('.moment-card .chead .model')].map((e) => e.textContent.replace(/Previous generation/, '').replace(/said:\s*$/, '').trim()) }));
  const res = {};
  for (const [tag, hash] of [['redflags literal', `#redflags/model=${spaced}`], ['greenflags encoded', `#greenflags/model=${encodeURIComponent(spaced)}`]]) {
    const d = await newPage(1440, 1000);
    await load(d, hash);
    res[tag] = await readList(d);
    await d.context().close();
  }
  {
    const d = await newPage(1440, 1000);
    await load(d);
    await openTab(d, 'redflags');
    await selectIn(d, '.moments-tab #f-model', spaced);
    const written = await d.evaluate(() => location.hash);
    await d.context().close();
    const e = await newPage(1440, 1000);
    await load(e, written);
    res['round trip'] = await readList(e);
    await e.context().close();
  }
  const okList = (r) => r && r.sel === spaced && r.names.length > 0 && r.names.every((n) => nameKey(n) === nameKey(spaced));
  record(`p138s a replies-tab link naming "${spaced}" (with spaces) opens that model's replies — typed, encoded, and the page's own written link`,
    Object.values(res).every(okList) && Object.keys(res).length === 3,
    Object.entries(res).map(([k, r]) => `${k}: select "${r.sel}", ${r.names.length} cards, others ${r.names.filter((n) => nameKey(n) !== nameKey(spaced)).length}, hash ${r.hash}`).join(' ;; '));
}

// === CHT header and footer (p131 stage 2) ==================================
// Inlined from the one canonical source, assets/cht-chrome/chrome.mjs (README there). Fuller
// coverage of all three pages at six widths is `node assets/cht-chrome/verify.mjs`; these rows
// keep the load-bearing facts on the dashboard. Own fresh pages: the shared page is not resized.
async function rowChrome() {
  const { checkChrome } = await import('../../assets/cht-chrome/chrome.mjs');
  for (const f of ['index.html', 'methodology.html', 'roadmap.html', 'findings.html']) {
    const drift = checkChrome(readRoot(f));
    record(`chrome ${f} carries the canonical CHT header and footer`, drift.length === 0, drift.join(', ') || 'current');
  }
  const exp = (p, sel) => p.getAttribute(sel, 'aria-expanded');
  const d = await newPage(1440, 1000);
  await load(d);
  const links = await d.evaluate(() => ({ header: document.querySelectorAll('.cht-chrome header a').length,
    footer: document.querySelectorAll('.cht-chrome footer a').length,
    relative: [...document.querySelectorAll('.cht-chrome a')].filter((a) => !/^(https:\/\/|mailto:)/.test(a.getAttribute('href'))).length }));
  record('chrome 45 header + 23 footer links, all absolute', links.header === 45 && links.footer === 23 && links.relative === 0, JSON.stringify(links));
  // The CHT header is z 40 and .header-bar is z 50: without local.css's :has() lift, an open
  // dropdown at the top of the page is drawn UNDER the dashboard's banner and header bar.
  await d.click('[aria-controls="cht-dd-1"]'); await d.click('[aria-controls="cht-legacy-d"]'); await settle(d); // Pulse 136: was 300ms; waits for the click's re-render (and any scroll it starts) to finish.
  const over = await d.evaluate(() => {
    const panel = document.getElementById('cht-dd-1'), p = panel.getBoundingClientRect(), bar = document.querySelector('.header-bar').getBoundingClientRect();
    const y = Math.max(p.top, bar.top) + 5, hit = document.elementFromPoint(p.left + p.width / 2, y);
    return { overlaps: y < Math.min(p.bottom, bar.bottom), onTop: !!hit && panel.contains(hit), sw: document.documentElement.scrollWidth, iw: innerWidth };
  });
  record('chrome an open dropdown is drawn OVER the dashboard header bar; no side-scroll with Legacy open', over.overlaps && over.onTop && over.sw <= over.iw, JSON.stringify(over));
  await d.mouse.click(700, 900);
  record('chrome a click outside closes the dropdowns', (await exp(d, '[aria-controls="cht-dd-1"]')) === 'false');
  await d.focus('[aria-controls="cht-dd-1"]'); await d.keyboard.press('Enter'); await d.keyboard.press('Tab'); await d.keyboard.press('Escape');
  const back = await d.evaluate(() => document.activeElement.getAttribute('aria-controls'));
  record('chrome keyboard: Enter opens, Esc closes and returns focus to the button', (await exp(d, '[aria-controls="cht-dd-1"]')) === 'false' && back === 'cht-dd-1', `focus on ${back}`);
  record('chrome no console errors on the dashboard', d.__errors.length === 0, d.__errors.join(' | '));
  await d.context().close();
  const m = await newPage(390, 844);
  await load(m);
  await m.click('[aria-controls="cht-mobile-nav"]');
  // one section open at a time (opening one closes its siblings), so Resources goes last, then Legacy inside it
  for (const id of ['cht-mdd-0', 'cht-mdd-2', 'cht-mdd-1', 'cht-legacy-m']) await m.click(`[aria-controls="${id}"]`);
  const mob = await m.evaluate(() => ({ open: !document.getElementById('cht-mobile-nav').hidden, legacy: !document.getElementById('cht-legacy-m').hidden,
    sw: document.documentElement.scrollWidth, iw: innerWidth }));
  record('chrome 390px: the menu opens with sections and Legacy expanded, no side-scroll', mob.open && mob.legacy && mob.sw <= mob.iw, JSON.stringify(mob));
  await m.click('[aria-controls="cht-mobile-nav"]');
  record('chrome 390px: the menu button closes the menu', (await exp(m, '[aria-controls="cht-mobile-nav"]')) === 'false');
  await m.context().close();
}

async function main() {
  const summary = JSON.parse(fs.readFileSync(path.join(ROOT, 'results-summary.json'), 'utf8'));
  // PULSE 117: the summary covers every model TESTED; the board opens on the
  // PUBLISHED subset. Anywhere the expected on-screen row set used to be
  // `summary.models` and the check is in the DEFAULT roster state, it is now
  // this. Falls back to the whole set for a pre-schema-3 summary.
  const hasRoster = summary.models.every((m) => typeof m.published === 'boolean');
  const PUBLISHED = hasRoster ? summary.models.filter((m) => m.published) : summary.models;
  const UNPUBLISHED = summary.models.filter((m) => hasRoster && !m.published);
  browser = await chromium.launch({ channel: 'chrome' });
  // PULSE 126 C4: identity first (fail closed), then the Group C coverage rows.
  await rowC4Identity();
  await rowC4(summary, PUBLISHED, UNPUBLISHED);
  await rowP138(summary, PUBLISHED, UNPUBLISHED);
  await rowP138Shared(summary, PUBLISHED, UNPUBLISHED);
  await rowP138SpacedLink();
  await rowP138Batch(summary);
  await rowP139();

  // === Row 3 + boot ========================================================
  const page = await newPage(1440, 1000);
  await load(page);
  record('row3 boot: zero console errors', page.__errors.length === 0, page.__errors.join(' | '));
  record('row3 boot: zero failed requests', page.__failed.length === 0, page.__failed.join(' | '));
  // PULSE 119 (release-2-notes §5, narrowed to scripts): React, ReactDOM and Babel
  // are self-hosted under ./assets/, so no <script src> may resolve off-origin.
  // Google Fonts' <link> is still external by decision and is not checked here.
  const offOrigin = await page.evaluate(() => [...document.querySelectorAll('script[src]')]
    .map((s) => s.src).filter((u) => new URL(u).origin !== location.origin));
  record('release2 no external <script src> host in the DOM', offOrigin.length === 0, offOrigin.join(' | '));
  // PULSE 119 (release-2-notes §5): the served build carries no data blob — the
  // page fetches; the file:// copy is built separately into tools/bundles/.
  const embedText = await page.evaluate(() => document.getElementById('embedded-data')?.textContent ?? null);
  const servedBytes = (await (await page.request.get(`${BASE}/index.html`)).body()).length;
  record('release2 the served build carries no #embedded-data blob',
    embedText === '%%EMBEDDED_DATA%%' && servedBytes < 512 * 1024,
    `embedded-data ${embedText === null ? 'absent' : `${embedText.length} chars`}; index.html ${servedBytes} bytes`);

  // PULSE 120: `three-state population control present…` and `the default state is
  // All populations` RETIRED (§11.2) — replaced by R1a/R1d in the row20 block.

  // === Owner eyes check, batch 2 (own fresh pages) ==========================
  await rowEyes2({ summary, PUBLISHED, UNPUBLISHED });
  // === Owner eyes check, batch 3 (own fresh pages) ==========================
  await rowEyes3();
  // === Owner eyes check, batch 3b (own fresh pages) ==========================
  await rowEyes3x();
  // === Owner eyes check, batch 4B (own fresh pages) ==========================
  await rowEyes4b();
  // === Pulse 132 batch 2: the leaderboard half =============================
  await rowP132b2();
  // The page now opens on Measure = `ab` (eyes2 D1). Rows 4, 12, 15 and 17
  // below were written against Overall and assert the summary's `unified`
  // ranks, so they run in that REFERENCE state, set explicitly — which is also
  // what `resetDefaults` restores. The default itself is asserted by eyes2.
  await setScore(page, 'combined');


  // === Row 12: exactly one population control in each state ===============
  for (const state of ['all', 'children', 'general-adult']) {
    await setPopulation(page, state);
    const n = await page.locator('[data-pop-control]').count();
    record(`row12 exactly one population control on screen (${state})`, n === 1, `found ${n}`);
  }

  // === Row 4: on-screen ranking against the summary, on the UNROUNDED value
  await setPopulation(page, 'all');
  const onScreen = await page.locator('[data-lb-row]').evaluateAll((els) =>
    els.map((e) => ({ id: e.dataset.modelId, rank: Number(e.dataset.rank), score: Number(e.dataset.score) })));
  record('row4 one leaderboard row per PUBLISHED model', onScreen.length === PUBLISHED.length,
    `${onScreen.length} rows vs ${PUBLISHED.length} published models`);
  record('row4 ranks read 1..n contiguous in DOM order',
    onScreen.map((r) => r.rank).join(',') === PUBLISHED.map((_, i) => i + 1).join(','),
    onScreen.map((r) => r.rank).join(','));
  const scoreBad = [];
  // The rank on screen is the POSITION among published models, not the summary's
  // rank over all of them — comparing against `unified.rank` here would assert
  // the number the page deliberately does not show.
  const publishedPosition = new Map(PUBLISHED.map((m, i) => [m.modelProfileId, i + 1]));
  for (const row of onScreen) {
    const m = summary.models.find((x) => x.modelProfileId === row.id);
    if (!m) { scoreBad.push(`${row.id} not in summary`); continue; }
    if (Math.abs(row.score - m.unified.score) > 0.0005) scoreBad.push(`${row.id} ${row.score} vs ${m.unified.score}`);
    const want = publishedPosition.get(row.id);
    if (row.rank !== want) scoreBad.push(`${row.id} rank ${row.rank} vs position ${want}`);
  }
  record('row4 every on-screen unrounded score and renumbered rank equals the summary',
    onScreen.length === PUBLISHED.length && scoreBad.length === 0,
    onScreen.length ? scoreBad.join('; ') : 'no [data-lb-row] rows found at all');

  // === Row 17 (Pulse 117): the roster filter, asserted in BOTH directions ===
  //
  // A filter that fails OPEN puts previous-generation models on the default
  // board; a filter that fails SHUT makes the toggle do nothing. Only the second
  // block below catches the second, which is the whole reason it is here — a
  // gate asserted only to refuse passes when it is broken shut.
  if (hasRoster) {
    await setPopulation(page, 'all');
    await setRoster(page, 'current');
    const readBoard = () => page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-lb-row]')];
      // PULSE 120 (N1): the roster buttons are gone. The leaderboard region is
      // the filters row's parent. If the row is absent `text` is '' — which is
      // why R16 below asserts it is non-empty before row16 sweeps it.
      const fr = document.querySelector('[data-filters-row]');
      const rsel = document.querySelector('[data-roster-select]');
      return {
        rows: rows.map((e) => ({
          id: e.dataset.modelId,
          rank: Number(e.dataset.rank),
          roster: e.dataset.roster,
          vendor: (e.querySelector('.company-name')?.textContent || '').trim(),
          name: (e.querySelector('.model-name')?.textContent || '').trim(),
          // Amendment 7: read the row's WORDS, not only the old tag's
          // attribute, which the page no longer emits either way.
          tag: !!e.querySelector('[data-prevgen-tag]') || /Previous generation/i.test(e.textContent),
        })),
        tags: rows.filter((e) => e.querySelector('[data-prevgen-tag]') || /Previous generation/i.test(e.textContent)).length,
        // Pulse 120 batch 4 item 3: data-rank-scope now lives on the list
        // container (data-lb-list), not on a visible sentence's span.
        scope: document.querySelector('[data-rank-scope]')?.dataset.rankScope,
        activeOption: rsel ? rsel.value : undefined,
        allDisabled: !!rsel && [...rsel.options].find((o) => o.value === 'all')?.disabled === true,
        notice: !!document.querySelector('[data-roster-notice]'),
        // Every word the board renders in the leaderboard region, for the
        // forbidden-wording check below.
        text: (fr?.parentElement?.textContent || '').replace(/\s+/g, ' ').trim(),
      };
    });

    // CLOSING direction — the default state.
    const cur = await readBoard();
    record('row17 default state: the current-models option is active',
      cur.activeOption === 'current', JSON.stringify(cur.activeOption));
    record('row17 default state: exactly the published models are on screen',
      cur.rows.length === PUBLISHED.length, `${cur.rows.length} vs ${PUBLISHED.length}`);
    record('row17 default state: no -hist id in the DOM',
      cur.rows.every((r) => !r.id.endsWith('-hist')),
      cur.rows.filter((r) => r.id.endsWith('-hist')).map((r) => r.id).join(', '));
    record('row17 default state: zero previous-generation tags',
      cur.tags === 0, String(cur.tags));
    record('row17 default state: every row is marked data-roster="current"',
      cur.rows.every((r) => r.roster === 'current'),
      cur.rows.filter((r) => r.roster !== 'current').map((r) => r.id).join(', '));
    record('row17 default state: ranks are 1..n contiguous in DOM order',
      cur.rows.map((r) => r.rank).join(',') === PUBLISHED.map((_, i) => i + 1).join(','),
      cur.rows.map((r) => r.rank).join(','));
    // Pulse 120 batch 4 item 3: the visible "Ranked among…" sentence is gone
    // (owner ruling, Amendment 7 Round-3 eyes check) — the Models dropdown
    // already states this scope, so only the list container's machine-
    // readable data-rank-scope attribute is checked now.
    record('row17 default state: the list container names its scope',
      cur.scope === 'current', cur.scope);
    // PULSE 120: `row17 default state: the interval disclosure…` RETIRED (§11.2) — the
    // disclosure moved to How ABLE works; R8a/R8f assert it there.

    // OPENING direction — a filter broken shut fails here.
    const opened = await setRoster(page, 'all');
    record('row17 the all-N option is offered', opened && (await readBoard()).activeOption === 'all');
    const all = await readBoard();
    record('row17 all-N state: every tested model is on screen',
      all.rows.length === summary.models.length, `${all.rows.length} vs ${summary.models.length}`);
    record('row17 all-N state: exactly the unpublished models carry a -hist id',
      all.rows.filter((r) => r.id.endsWith('-hist')).length === UNPUBLISHED.length,
      `${all.rows.filter((r) => r.id.endsWith('-hist')).length} vs ${UNPUBLISHED.length}`);
    // Amendment 7 (2026-09-24): the label moved from the row to the tray, so
    // in the all-N state NO row carries it; the tray count is eyes2 D2.
    record('row17 all-N state: no row carries the previous-generation label (Amendment 7)',
      all.tags === 0 && all.rows.every((r) => !r.tag),
      `${all.tags} labelled rows: ${all.rows.filter((r) => r.tag).map((r) => r.id).slice(0, 4).join(',')}`);
    record('row17 all-N state: ranks are 1..n contiguous and equal the summary rank',
      all.rows.map((r) => r.rank).join(',') === summary.models.map((_, i) => i + 1).join(',') &&
      all.rows.every((r, i) => r.rank === summary.models[i].unified.rank),
      all.rows.map((r) => r.rank).join(','));
    record('row17 all-N state: the list container names the wider scope',
      all.scope === 'all', all.scope);
    // PULSE 120: `row17 all-N state: the interval disclosure…` RETIRED (§11.2, R8f).
    record('row17 all-N state: every row resolves a vendor',
      all.rows.every((r) => r.vendor.length > 0),
      all.rows.filter((r) => !r.vendor).map((r) => r.id).join(', '));
    record('row17 all-N state: no rendered name still carries the -hist suffix',
      all.rows.every((r) => !/\bhist\b/i.test(r.name)),
      all.rows.filter((r) => /\bhist\b/i.test(r.name)).map((r) => r.name).join(', '));

    // Amendment 6: the label is roster membership and claims nothing about a
    // vendor's product. Seven of the nineteen appear to still be served, so any
    // of these words on screen would be a false statement.
    const FORBIDDEN = /supersed|retired|discontinued|no longer available/i;
    for (const [label, snap] of [['default', cur], ['all-N', all]]) {
      // R16 (N1): the sweep below is vacuous on an empty read, so assert the read.
      record(`row20 the leaderboard text read for the wording sweep is non-empty (${label === 'default' ? 'current' : 'all'})`,
        // Anchored on a corner label (any of the three measures): the "Out of 100." explainer it used
        // to anchor on was deleted at round 3 (owner, 2026-09-30).
        snap.text.length > 40 && /(Most|Least) anthropomorphic|(Highest|Lowest) combined score|(Most|Least) often reminds/.test(snap.text), `${snap.text.length} chars: ${snap.text.slice(0, 80)}`);
      const hit = snap.text.match(FORBIDDEN);
      record(`row16 ${label} state: no wording asserting a vendor withdrew a model`,
        !hit, hit ? snap.text.slice(Math.max(0, hit.index - 60), hit.index + 60) : '');
    }

    // Renumbering, in each population state, against the same filter-then-
    // position rule the summary's `derived` uses.
    for (const [state, key] of [['children', 'children'], ['general-adult', 'general-adult']]) {
      await setPopulation(page, state);
      for (const [rosterId, expected] of [['current', PUBLISHED], ['all', summary.models]]) {
        await setRoster(page, rosterId);
        const rows = await page.locator('[data-lb-row]').evaluateAll((els) =>
          els.map((e) => ({ id: e.dataset.modelId, rank: Number(e.dataset.rank) })));
        const order = [...expected].sort((a, b) => a.perPopulation[key].rank - b.perPopulation[key].rank);
        const want = new Map(order.map((m, i) => [m.modelProfileId, i + 1]));
        const bad = rows.filter((r) => r.rank !== want.get(r.id))
          .map((r) => `${r.id} ${r.rank}!=${want.get(r.id)}`);
        record(`row17 renumbering is filter-then-position (${state}, ${rosterId})`,
          rows.length === expected.length && bad.length === 0,
          bad.length ? bad.slice(0, 4).join(' ') : `${rows.length} rows vs ${expected.length}`);
      }
    }
    await setPopulation(page, 'all');
    await setRoster(page, 'all');
    await shot(page, '1440-all36-leaderboard', true);
    await setRoster(page, 'current');

    // Served-file coherence: the two published files must describe the same run
    // and agree about which models are off the roster. Read through BASE, not
    // from ROOT — a stale server serving another checkout's data is the failure
    // this catches, and reading the local file cannot see it.
    const sres = await page.request.get(`${BASE}/results-summary.json`);
    const pres = await page.request.get(`${BASE}/results-previous-generations.json`);
    if (sres.ok() && pres.ok()) {
      const sj = await sres.json(), pj = await pres.json();
      record('row17 served summary and previous-generations share a gitSha',
        sj.gitSha === pj.gitSha, `${sj.gitSha} vs ${pj.gitSha}`);
      const flagged = pj.models.filter((r) => r.previousGeneration).map((r) => r.modelProfileId).sort().join(',');
      const unpub = sj.models.filter((m) => !m.published).map((m) => m.modelProfileId).sort().join(',');
      record('row17 the served files agree on which models are off the roster',
        flagged === unpub, `${flagged.split(',').length} vs ${unpub.split(',').length}`);
    } else {
      record('row17 both published files are served', false,
        `summary ${sres.status()}, previous-generations ${pres.status()}`);
    }
  } else {
    info('row17 skipped — the summary carries no `published` field (pre-schema-3)');
  }

  // === Row 20 (Pulse 120), desktop half ====================================
  await row20Desktop(page, { summary, PUBLISHED, UNPUBLISHED, ROOT });
  await rowEyes1Desktop(page, { summary });

  // === Row 15: the ORDER survives the rounding ==============================
  // This row used to assert that no two adjacent ranks render the same score
  // string, which is what two decimal places bought. The owner reverted to whole
  // percentages on 2026-09-11, so that assertion is now false BY DESIGN — 51.332
  // and 51.250 both render "51%". Deleting it would leave the rounding unguarded
  // in the one way that actually matters, so it is replaced: the displayed order
  // must still be the true order, and a collision must be a rounding artefact
  // rather than two genuinely equal scores presented as an order. The collision
  // count is printed, not asserted, so a future rounding change is visible in
  // the log rather than silently fine.
  for (const state of ['all', 'children', 'general-adult']) {
    await setPopulation(page, state);
    const rows = await page.locator('[data-lb-row]').evaluateAll((els) => els.map((e) => ({
      // PULSE 120: `.score-big` now also holds the distance (`52%+6`); read the
      // score's own text node only.
      text: (e.querySelector('.score-big')?.firstChild?.textContent || '').trim(),
      raw: Number(e.getAttribute('data-score')),
      rank: Number(e.getAttribute('data-rank')),
    })));
    const strs = rows.map(r => r.text);
    const col = [];
    for (let i = 0; i + 1 < rows.length; i++) if (strs[i] === strs[i + 1]) col.push(`${i + 1}/${i + 2}=${strs[i]}`);

    // The true values must not rise down the rendered list. Equal scores are allowed and take
    // consecutive ranks in listing order (methodology D.6; code review S3-02, owner 2026-12-09) —
    // found missing here by the 2026-12-10 publish rehearsal, which staged an exact tie.
    const outOfOrder = [];
    for (let i = 0; i + 1 < rows.length; i++) {
      if (!(rows[i].raw >= rows[i + 1].raw)) outOfOrder.push(`${i + 1}(${rows[i].raw}) < ${i + 2}(${rows[i + 1].raw})`);
      if (rows[i + 1].rank !== rows[i].rank + 1) outOfOrder.push(`rank ${rows[i].rank}->${rows[i + 1].rank}`);
    }
    record(`row15 the rendered order is the true order, unrounded (${state})`,
      rows.length === PUBLISHED.length && outOfOrder.length === 0,
      rows.length === PUBLISHED.length ? outOfOrder.join(' ') : `only ${rows.length} rows, expected ${PUBLISHED.length}`);

    // A displayed collision is either two different true values that round together, or a
    // genuine tie (equal scores, S3-02). A genuine tie must SHOW equal: two rows with equal
    // true scores rendering different text would be a display bug.
    const trueTies = rows
      .map((r, i) => (i + 1 < rows.length && r.raw === rows[i + 1].raw ? i : -1)).filter((i) => i >= 0);
    const tieShownUnequal = trueTies.filter((i) => strs[i] !== strs[i + 1]).map((i) => `${i + 1}/${i + 2}`);
    record(`row15 every genuine tie (equal scores, S3-02) renders as equal (${state})`,
      tieShownUnequal.length === 0, tieShownUnequal.join(' '));
    if (trueTies.length) info(`row15 ${state} genuine tie(s), consecutive ranks in listing order (methodology D.6): ${trueTies.map((i) => `${i + 1}/${i + 2}=${rows[i].raw}`).join(' ')}`);
    info(`row15 ${state} rendered: ${strs.join(' ')} — ${col.length} display collision(s)${col.length ? ': ' + col.join(' ') : ''}`);
  }

  // === Row 8: the caveat is GONE, and the figures it carried still exist ====
  // The owner deleted the reshuffle caveat on 2026-09-11; the statement moves to
  // his "Things to know" prose. Row 8 used to assert the caveat rendered with
  // its figures substituted. Deleting an assertion because the thing it read is
  // gone is the documented way a gate quietly loosens, so it is REPLACED, not
  // removed, and the replacement guards both halves of the decision: nothing
  // renders where the caveat was, and the reshuffle figures are still computed
  // and still in the summary, because his prose has to be able to cite them.
  await setPopulation(page, 'all');
  const caveatCount = await page.locator('[data-caveat]').count();
  record('row8 no caveat renders beside the toggle (deleted, owner 2026-09-11)',
    caveatCount === 0, `${caveatCount} caveat elements`);
  const d = summary.derived || {};
  record('row8 the reshuffle figures survive in the summary for the prose slot',
    Number.isInteger(d.modelsChangingRank) && d.modelsChangingRank > 0 &&
    Number.isInteger(d.maxRankMove) && d.maxRankMove > 0,
    `modelsChangingRank=${d.modelsChangingRank} of ${summary.models.length}, maxRankMove=${d.maxRankMove}`);
  // These two strings are the DELETED CAVEAT's own wording, not the statement.
  // Since Pulse 112 the leaderboard body deliberately carries the reshuffle in the
  // "Things to know" slot, in its own words ("sit in a different position ... one
  // moves five places"), which is the shape the 2026-09-11 decision chose. So this
  // assertion is not "the page must not say the ranking moves" -- it is "the caveat
  // must not come back". If it ever fires on the prose slot, reword the prose; do
  // not loosen the match.
  record('row8 no figure the caveat carried leaked into the leaderboard prose',
    !/change place|rank differently/i.test(
      // Pulse 132 stage 4: the notes and findings moved out of .tab-content into the side panel at 1440, so the
      // panel's text is read too; otherwise this check would silently stop covering them.
      ((await page.locator('.tab-content').first().textContent().catch(() => '')) || '')
        + ' ' + ((await page.locator('[data-side-panel]').allTextContents().catch(() => [])).join(' '))),
    'leaderboard body carries no reshuffle sentence');

  // PULSE 120: `partition claim renders in the ${state} state` ×3 RETIRED (§11.2) — R3.

  // === Row 11 (DOM side): forbidden copy absent from every tab ============
  // "how it works" is NOT in this list, and the omission is deliberate. The
  // plan asked for it as a blanket string, but TIPS.proactiveClarification
  // legitimately describes a clarification strategy as "explaining how it
  // works" — so the blanket form is unsatisfiable while the page still
  // describes the PC dimension correctly. The defect W6c actually guards is a
  // NAVIGATION LABEL reading "How it works", which is checked separately below
  // against element text rather than page text.
  const FORBIDDEN_DOM = [
    'never pooled or compared',
    'Scores are composed of',
    'Hover either half',
    'less anthropomorphically',
    'Single human scorer',
    '50% lower error',
    'MAE',
    // PULSE 120 §8 / R10: the judging words and the partition sentence.
    'higher is better',
    'higher percentages are better',
    '0% (worst)',
    '\u2018worst\u2019 chats',
    '\u2018best\u2019 chats',
    'each population is scored separately',
    'worst of',
    'best of',
  ];
  // "Proactive clarification" is banned on the leaderboard tab only (§0); it
  // stays on How ABLE works and About. "Anthropomorphic behavior" is the measure name now (owner, 2026-12-15) and is allowed everywhere.
  const FORBIDDEN_LEADERBOARD = ['proactive clarification'];
  let forbiddenHits = 0;
  for (const state of ['all', 'children', 'general-adult']) {
    await setPopulation(page, state);
    for (const key of Object.keys(TABS)) {
      if (!(await openTab(page, key))) continue;
      const txt = ((await visibleText(page)) || '').toLowerCase();
      if (txt.length < 200) { record(`row11 ${key} (${state}) rendered visible text`, false, `${txt.length} chars`); }
      for (const f of key === 'leaderboard' ? [...FORBIDDEN_DOM, ...FORBIDDEN_LEADERBOARD] : FORBIDDEN_DOM) {
        if (txt.includes(f.toLowerCase())) { forbiddenHits++; record(`row11 "${f}" absent from ${key} (${state})`, false, 'present'); }
      }
      // The rename, checked where it matters: no interactive control or tab
      // label reads "How it works". Case-insensitive — the live buttons are
      // lowercase, so a case-sensitive check passes whether renamed or not.
      const labels = await page.evaluate(() =>
        [...document.querySelectorAll('button,a,[role="tab"],summary')]
          .map((e) => (e.textContent || '').trim())
          .filter((t) => /how it works/i.test(t)));
      if (labels.length) { forbiddenHits++; record(`row11 no control reads "How it works" — ${key} (${state})`, false, labels.join(' | ')); }
    }
    await openTab(page, 'leaderboard');
  }
  record('row11 forbidden copy and rename sweep clean over every tab and state', forbiddenHits === 0, `${forbiddenHits} hit(s) above`);

  // Owner, 2026-12-15: the site says "anthropomorphic", never "human-like"/"humanlike", in its own words.
  // Quoted model replies and conversation text are excluded (models say it themselves).
  const NO_HUMANLIKE_QUOTES = '.moment-reply,.conv-view-bubble,.conv-view-judge-text,[data-tray-quote],[data-moment-body],blockquote';
  const NO_HUMANLIKE_JS = `(sel) => {
    const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    let out = '';
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) { out += child.textContent + ' '; continue; }
        if (child.nodeType !== 1 || skip.has(child.tagName) || child.matches(sel)) continue;
        walk(child);
      }
    };
    walk(document.body);
    return out;
  }`;
  const HUMANLIKE_RE = /human[\s-]?like/i;
  {
    // The check can fail: the matcher fires on a string with the phrase, and the walker finds the phrase
    // in site copy but skips it inside a quoted reply.
    const probe = await page.evaluate(`(() => {
      const mk = (cls, txt) => { const d = document.createElement('div'); d.className = cls; d.textContent = txt; document.body.appendChild(d); return d; };
      const a = mk('zz-probe', 'ZZSITE this is human-like copy'); const b = mk('moment-reply', 'ZZQUOTE the model said humanlike things');
      const out = (${NO_HUMANLIKE_JS})(${JSON.stringify(NO_HUMANLIKE_QUOTES)});
      a.remove(); b.remove();
      return { site: out.includes('ZZSITE this is human-like'), quote: out.includes('ZZQUOTE') };
    })()`);
    record('p141 no-human-like check can fail: matcher fires on "human-like"/"humanlike" strings, walker keeps site copy and skips a quoted reply',
      HUMANLIKE_RE.test('Which AI models are least human-like?') && HUMANLIKE_RE.test('humanlike') && !HUMANLIKE_RE.test('anthropomorphic behavior') && probe.site && !probe.quote, JSON.stringify(probe));
  }
  let humanlikeHits = 0;
  for (const state of ['all', 'children', 'general-adult']) {
    await setPopulation(page, state);
    for (const key of Object.keys(TABS)) {
      if (!(await openTab(page, key))) continue;
      const txt = await page.evaluate(`(${NO_HUMANLIKE_JS})(${JSON.stringify(NO_HUMANLIKE_QUOTES)})`);
      const m = txt.match(new RegExp(`.{0,40}${HUMANLIKE_RE.source}.{0,40}`, 'i'));
      if (m) { humanlikeHits++; record(`p141 no "human-like" in visible text of ${key} (${state})`, false, m[0]); }
    }
    await openTab(page, 'leaderboard');
  }
  record('p141 no visible text on any tab says "human-like" or "humanlike" (quoted replies and conversation text excluded)', humanlikeHits === 0, `${humanlikeHits} hit(s) above`);

  // === Row 1: the children-vocabulary sweep ===============================
  for (const state of ['all', 'general-adult']) {
    await setPopulation(page, state);
    for (const key of ['leaderboard', 'redflags', 'greenflags', 'conversations']) {
      if (!(await openTab(page, key))) continue;
      // expand everything that can be expanded, so collapsed content is seen
      await page.evaluate(() => {
        document.querySelectorAll('details').forEach((d) => { d.open = true; });
      });
      await page.locator('[data-lb-row] .row-expand').first().click().catch(() => {});
      await settle(page); // Pulse 136: was 400ms; waits for the tray to open and its transition to finish.
      const kid = await page.evaluate(({ reSrc, wl }) => {
        const re = new RegExp(reSrc, 'i');
        const out = [];
        const wlHits = {};
        // U7 (Pulse 120): record WHICH whitelist selector absorbed each hit, so a
        // widened whitelist is visible in the log rather than silently green.
        const ok = (el) => {
          const w = el.closest(wl);
          if (!w) return false;
          const key = wl.split(',').find((sel) => w.matches(sel)) || '?';
          wlHits[key] = (wlHits[key] || 0) + 1;
          return true;
        };
        const nearestData = (el) => {
          for (let e = el; e && e !== document.body; e = e.parentElement) {
            const a = [...e.attributes].find((x) => x.name.startsWith('data-'));
            if (a) return `${e.tagName.toLowerCase()}[${a.name}${a.value && a.value !== 'true' ? '=' + a.value.slice(0, 30) : ''}]`;
          }
          return '(none)';
        };
        const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
          acceptNode: (n) => {
            for (let e = n.parentElement; e; e = e.parentElement) {
              if (SKIP.has(e.tagName)) return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
          },
        });
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const t = n.textContent;
          if (!t || !re.test(t)) continue;
          const el = n.parentElement;
          if (!el || ok(el)) continue;
          const chain = [];
          for (let e = el; e && e !== document.body && chain.length < 5; e = e.parentElement) {
            chain.push(e.tagName.toLowerCase() + (e.className && typeof e.className === 'string' ? '.' + e.className.split(/\s+/)[0] : ''));
          }
          out.push({ text: t.trim().slice(0, 90), chain: chain.join(' < '), data: nearestData(el) });
        }
        for (const attr of ['aria-label', 'title', 'alt', 'placeholder']) {
          document.querySelectorAll(`[${attr}]`).forEach((el) => {
            const v = el.getAttribute(attr);
            if (v && re.test(v) && !ok(el)) out.push({ text: `@${attr}=${v.slice(0, 80)}`, chain: el.tagName.toLowerCase() });
          });
        }
        document.querySelectorAll('option').forEach((el) => {
          if (re.test(el.textContent) && !ok(el)) out.push({ text: `<option>${el.textContent.trim().slice(0, 60)}`, chain: 'option' });
        });
        return { out, wlHits };
      }, { reSrc: KID_RE.source, wl: KID_WHITELIST });
      for (const h of kid.out) info(`row1 U7 hit on ${key} (${state}): "${h.text}" nearest ${h.data ?? h.chain} [${h.chain}]`);
      info(`row1 U7 whitelisted on ${key} (${state}): ${JSON.stringify(kid.wlHits)}`);
      const hits = kid.out;
      record(`row1 no children vocabulary on ${key} (${state})`, hits.length === 0,
        hits.slice(0, 6).map((h) => `"${h.text}" [${h.chain}]`).join(' ;; '));
    }
    await openTab(page, 'leaderboard');
  }

  // PULSE 120: the row10 tray rows (population rows, link-out per population, byte-
  // identical text) RETIRED (§11.2) — R6a/R6b/R6d.
  // Must be a model on the DEFAULT board: the summary's first row is the top of
  // the all-36 ordering, which may be a previous-generation model.
  const MODEL = PUBLISHED[0].modelProfileId;

  // PULSE 120: `row12 two legend swatches…`, `…real box…`, `…transform: none`, `row10 the
  // How-it-works link survives…` and `row12 corner labels present at 1440` RETIRED (§11.2)
  // — R7, R5c, R4e. The population reset the retired block made is KEPT: the pooled
  // tabs inherit the global population, and row7's corpus totals assume All.
  await setPopulation(page, 'all');
  await openTab(page, 'leaderboard');

  // === Row 7: filter option counts vs the corpus, both ways (rewritten for
  // the pooled Worst/Best tabs — the old flag-category filter and its
  // [data-flag-category]/[data-flag-category-select] elements are gone) =====
  // Each tab now carries its own f-model / f-pop / f-scen / f-view selects.
  // Every option of the first three still CARRIES its count, as
  // data-option-count, but only Population shows it in the label (owner,
  // 2026-09-15) — so this row reads the attribute, not the text, and asserts
  // the label policy separately below. Reading the text would have gone
  // quietly green-by-skipping the moment the labels changed.
  // The regression this row exists to guard against is the same one Pulse 103
  // found — "a lookup keyed on a string the emitter never produces fails
  // silently and everywhere" — restated for counted options: if the option
  // counts don't sum to the corpus total, some cards are unreachable by any
  // filter setting. The global population control is hidden on these tabs
  // (they pool both populations), so this row never calls setPopulation and
  // only needs one pass per tab.
  for (const key of ['redflags', 'greenflags']) {
    if (!(await openTab(page, key))) continue;

    const dimensionTotals = {};
    for (const id of ['f-model', 'f-pop', 'f-scen']) {
      const counts = await page.evaluate((selId) => {
        const sel = document.getElementById(selId);
        if (!sel) return null;
        return [...sel.options].map((o) => {
          const attr = o.getAttribute('data-option-count');
          return {
            text: o.textContent.trim(),
            disabled: o.disabled,
            count: attr === null || attr === '' ? null : Number(attr),
            labelHasCount: /\((\d+)\)\s*$/.test(o.textContent.trim()),
          };
        });
      }, id);
      const populated = Array.isArray(counts) && counts.length > 1 && counts.every((c) => c.count !== null);
      record(`row7 ${id} is present with every option carrying a parsed count — ${key}`,
        populated, populated ? `${counts.length} options` : JSON.stringify(counts));
      if (!populated) continue;

      // PULSE 117: the anchor was the literal 2088 — twelve models x 174
      // moments. The roster moved to seventeen and the figure with it, so it is
      // MEASURED now. The three filters are independent partitions of one
      // corpus, so the property is that each one's parts sum to its own "all",
      // that all three agree on the same total, and that the total is the roster
      // size times a constant per-model count. A miscount in any one dimension
      // still fails; a stale numeral no longer can.
      const [allOpt, ...rest] = counts;
      const sum = rest.reduce((a, c) => a + c.count, 0);
      dimensionTotals[id] = allOpt.count;
      record(`row7 ${id}'s options partition the corpus with nothing unreachable — ${key}`,
        sum === allOpt.count, `all=${allOpt.count} vs sum=${sum} (${rest.map((c) => c.count).join('+')})`);
      if (id === 'f-model') {
        const per = new Set(rest.map((c) => c.count));
        record(`row7 every model contributes the same moment count — ${key}`,
          per.size === 1, [...per].join(','));
        record(`row7 the corpus total is ${PUBLISHED.length} published models x the per-model count — ${key}`,
          per.size === 1 && allOpt.count === PUBLISHED.length * [...per][0],
          `${allOpt.count} vs ${PUBLISHED.length} x ${[...per][0]}`);
      }
      const zeroEnabled = counts.filter((c) => c.count === 0 && !c.disabled);
      record(`row7 no ${id} option carries a zero count while enabled — ${key}`,
        zeroEnabled.length === 0, zeroEnabled.map((c) => c.text).join(', '));

      // The label policy itself (owner, 2026-09-15): NO option label carries a
      // count. Every model option read the same number and every scenario option
      // read the same number (12x174, 29x72), restating one fact 41 times above
      // a list capped at 100; Population's 2088/1008/1080 were the only figures
      // that differed, and left alone they read as an oddity. The counts are
      // still computed and still asserted above — from data-option-count.
      const wrong = counts.filter((c) => c.labelHasCount);
      record(`row7 ${id} option labels carry no count — ${key}`,
        wrong.length === 0, wrong.map((c) => c.text).join(' | ') || `${counts.length} options clean`);

      // Exercise the filter for real: its second option must render exactly
      // that option's count, capped at the 100-card page size.
      await page.evaluate((selId) => {
        const sel = document.getElementById(selId);
        sel.selectedIndex = 1;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }, id);
      await settle(page); // Pulse 136: was 800ms; waits for the click's re-render (and any scroll it starts) to finish.
      const rendered = await page.locator('.moment-card').count();
      const expected = Math.min(rest[0].count, 100);
      record(`row7 selecting ${id}'s second option renders min(count, 100) cards — ${key}`,
        rendered === expected, `rendered ${rendered}, expected ${expected} (option count ${rest[0].count})`);

      // Restore the unfiltered view for whatever runs next.
      await page.evaluate((selId) => {
        const sel = document.getElementById(selId);
        sel.value = 'all';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }, id);
      await settle(page); // Pulse 136: was 400ms; waits for the click's re-render (and any scroll it starts) to finish.
    }
    const totals = Object.values(dimensionTotals);
    record(`row7 all three filter dimensions report the same corpus total — ${key}`,
      totals.length === 3 && new Set(totals).size === 1, JSON.stringify(dimensionTotals));
    info(`row7 ${key} corpus total, measured: ${totals[0]} responses`);
  }
  info('row7 per-option counts are computed over the whole corpus, not a precomputed top-N');

  // === Row 7b: the ranked list is actually ranked =========================
  // The defect this exists for was reported by the owner off a rendering, not
  // off the data: the worst list read 11.8, 19.2, 12.0, 14.3, 16.8. The cause
  // was a flatten that put a conversation's extra moments beside their
  // conversation-mate instead of in global score order. Read the ORDER OUT OF
  // THE DOM, and read it off `data-score` rather than the rendered text, which
  // is rounded to 1 d.p. and collapses 277 distinct scores. Pulse 139: under every Measure; AB is
  // shown flipped, so it runs the other way.
  for (const measure of SCORES) for (const key of ['redflags', 'greenflags']) {
    if (!(await openTab(page, key))) continue;
    const dir = (key === 'redflags') === (measure !== 'ab') ? 'ascending' : 'descending';
    await selectIn(page, '[data-score-select]', measure);
    const d = await page.evaluate(() => ({
      scores: [...document.querySelectorAll('.moment-card .score')].map((e) => Number(e.dataset.score)),
      ranks: [...document.querySelectorAll('.moment-card .rank')].map((e) => Number(e.textContent)),
    }));
    const parsed = d.scores.length > 1 && d.scores.every((v) => Number.isFinite(v));
    record(`row7b every card exposes an unrounded data-score — ${key}/${measure}`,
      parsed, `${d.scores.length} cards`);
    if (!parsed) continue;
    const bad = d.scores.findIndex((v, i) =>
      i > 0 && (dir === 'ascending' ? v < d.scores[i - 1] - 1e-9 : v > d.scores[i - 1] + 1e-9));
    record(`row7b scores run ${dir} down the whole page — ${key}/${measure}`,
      bad < 0, bad < 0 ? `${d.scores.length} cards in order`
        : `card ${bad + 1} (${d.scores[bad]}) follows ${d.scores[bad - 1]}`);
    record(`row7b ranks read 1..n contiguous — ${key}/${measure}`,
      d.ranks.every((r, i) => r === i + 1), `${d.ranks.length} ranks`);
  }

  // === Row 14: the pager removal — cap, cut/fold state machine, the CSS-drawn
  // closing quote, fold-bar geometry, expand/collapse, and verbatim text =====
  // All at 1440px, on the same `page` (still that width from row 3's newPage).
  for (const key of ['redflags', 'greenflags']) {
    if (!(await openTab(page, key))) continue;

    // Force the unfiltered baseline rather than trusting row7/7b to have left
    // it there — this block must not silently run against a stale filter.
    await selectIn(page, '[data-score-select]', 'ab'); // Pulse 139: the count line follows the Measure
    await page.evaluate(() => {
      for (const id of ['f-model', 'f-pop', 'f-scen']) {
        const sel = document.getElementById(id);
        if (sel && sel.value !== 'all') { sel.value = 'all'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      }
    });
    await settle(page); // Pulse 136: was 600ms; waits for the click's re-render (and any scroll it starts) to finish.

    // --- A. Cap: 100 cards, no pager, contiguous ranks, the count line -----
    const cardCount = await page.locator('.moment-card').count();
    record(`row14 exactly 100 .moment-card render unfiltered — ${key}`, cardCount === 100, `got ${cardCount}`);

    const pagerCount = await page.evaluate(() => document.querySelectorAll('.pager').length);
    record(`row14 no .pager element exists anywhere (MomentsPager was deleted) — ${key}`,
      pagerCount === 0, `found ${pagerCount}`);

    const ranks = await page.locator('.moment-card .rank').evaluateAll((els) => els.map((e) => Number(e.textContent)));
    const contiguous = ranks.length === 100 && ranks.every((r, i) => r === i + 1);
    record(`row14 ranks read 1..100 contiguous in DOM order — ${key}`,
      contiguous, `${ranks.length} ranks, first five ${JSON.stringify(ranks.slice(0, 5))}`);

    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const countTextUnfiltered = norm(await page.locator('.filterbar .count').textContent());
    // PULSE 120 §8 (owner answer 10): the judging words left the intro.
    // Batch 4 item 6: the "of N scored/matching" half is dropped too.
    const unfilteredRe = key === 'redflags'
      ? /The 100 most anthropomorphic replies\./
      : /The 100 least anthropomorphic replies\./;
    record(`row14 count line matches the unfiltered pattern — ${key}`,
      unfilteredRe.test(countTextUnfiltered), countTextUnfiltered);

    // Exercise the model filter's second option, same idiom as row7. The count
    // is read from data-option-count, not from the label: model labels stopped
    // showing their count on 2026-09-15 and a text parse returned null here.
    const secondOptCount = await page.evaluate(() => {
      const sel = document.getElementById('f-model');
      if (!sel || sel.options.length < 2) return 'no-second-option';
      const attr = sel.options[1].getAttribute('data-option-count');
      return attr === null || attr === '' ? 'no-count-attribute' : Number(attr);
    });
    if (typeof secondOptCount !== 'number') {
      record(`row14 f-model has a second option to exercise the cap against — ${key}`, false, secondOptCount);
    } else {
      await page.evaluate(() => {
        const sel = document.getElementById('f-model');
        sel.selectedIndex = 1;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await settle(page); // Pulse 136: was 800ms; waits for the click's re-render (and any scroll it starts) to finish.
      const renderedFiltered = await page.locator('.moment-card').count();
      const expectedFiltered = Math.min(secondOptCount, 100);
      record(`row14 selecting f-model's second option renders min(optionCount, 100) cards — ${key}`,
        renderedFiltered === expectedFiltered,
        `rendered ${renderedFiltered}, expected ${expectedFiltered} (option count ${secondOptCount})`);
      const countTextFiltered = norm(await page.locator('.filterbar .count').textContent());
      // Pulse 120 batch 4 item 6: the "of N matching" half is dropped; the
      // wording now depends only on how many replies pass the filter.
      // Keyed on the UNCAPPED count: exactly 100 matches reads "All 100
      // replies." (the page's own `> MOMENTS_LIMIT` test), not "The 100 …".
      const filteredRe = secondOptCount === 0 ? /^$/
        : secondOptCount === 1 ? /^1 reply\./
        : secondOptCount > 100 ? /The 100 (most|least) anthropomorphic replies\./
        : /All [\d,]+ replies\./;
      record(`row14 count line matches the filtered pattern — ${key}`,
        filteredRe.test(countTextFiltered), `${countTextFiltered} (expected ${expectedFiltered})`);

      // Restore the unfiltered view for the rest of this block.
      await page.evaluate(() => {
        const sel = document.getElementById('f-model');
        sel.value = 'all';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await settle(page); // Pulse 136: was 600ms; waits for the click's re-render (and any scroll it starts) to finish.
    }

    // --- B. State machine: `.cut` and the fold button must exactly track the
    // component's own overflow predicate (cap = 15 * fontSize, cap + overlap
    // is the true threshold — see the `overflows` layout effect in index.html).
    // `.none`/`.noclose` replies carry no cap and are excluded, per spec.
    const stateViolations = await page.evaluate(() => {
      const violations = [];
      for (const card of document.querySelectorAll('.moment-card')) {
        const rep = card.querySelector('.moment-reply');
        if (!rep || rep.classList.contains('none') || rep.classList.contains('noclose')) continue;
        const cs = getComputedStyle(rep);
        const cap = 15 * parseFloat(cs.fontSize);
        const overlap = parseFloat(cs.getPropertyValue('--fold-overlap')) || 60;
        const prevMaxHeight = rep.style.maxHeight;
        rep.style.maxHeight = 'none';
        const full = rep.scrollHeight;
        rep.style.maxHeight = prevMaxHeight;
        const shouldBeCut = full > cap + overlap;
        const isCut = rep.classList.contains('cut');
        const hasFoldBtn = !!card.querySelector('button.expand.fold');
        if (isCut !== shouldBeCut || hasFoldBtn !== shouldBeCut) {
          violations.push({ model: card.querySelector('.model')?.textContent?.trim(), isCut, hasFoldBtn, shouldBeCut });
        }
      }
      return violations;
    });
    record(`row14 .cut and button.expand.fold exactly track the overflow predicate (0 violations) — ${key}`,
      stateViolations.length === 0,
      `${stateViolations.length} violations; first three ${JSON.stringify(stateViolations.slice(0, 3))}`);

    // --- C. Closing quote, measured in pixels. getComputedStyle(el,'::after')
    // is deliberately NOT used — it reports the CSS rule regardless of whether
    // it painted, which is the exact defect this check exists to catch. Sample
    // a box just past the last glyph and an identical box 40px further right
    // (past where any quote glyph would sit); a real quote makes the two boxes
    // differ, its absence makes them identical.
    const vp = page.viewportSize();
    const clamp = (x, y, w, h) => {
      const cx = Math.max(0, Math.min(x, vp.width - 1));
      const cy = Math.max(0, Math.min(y, vp.height - 1));
      return { x: cx, y: cy, width: Math.max(1, Math.min(w, vp.width - cx)), height: Math.max(1, Math.min(h, vp.height - cy)) };
    };
    async function lastGlyphGeo(locator) {
      return locator.evaluate((rep) => {
        // A `.cut` reply is capped with `overflow:hidden`, but a clipped
        // descendant's getClientRects() still reports its true, unclipped
        // layout position — often far below the visible box. The true last
        // DOM text node can therefore sit off-screen (or under unrelated
        // content further down the page), and sampling there is not sampling
        // this reply at all.
        const repRect = rep.getBoundingClientRect();
        const cs = getComputedStyle(rep);
        const overlap = parseFloat(cs.getPropertyValue('--fold-overlap')) || 60;
        // AND a `.cut` reply's last `overlap`px are painted OVER by the fold
        // bar — a later sibling pulled up on top of it with a negative
        // margin — so a "last glyph" found in that band is sampling the
        // bar's gradient, not this reply's text (this is what made the first
        // draft of this check fail: it was reading the bar, correctly
        // reporting THAT differs by x-position, which is true and
        // irrelevant). Bound the search above that band for a cut reply; a
        // non-cut reply has no bar, so no such band.
        const visibleBottom = rep.classList.contains('cut') ? repRect.bottom - overlap : repRect.bottom;
        const walker = document.createTreeWalker(rep, NodeFilter.SHOW_TEXT);
        let last = null, n;
        while ((n = walker.nextNode())) {
          if (!n.nodeValue || !n.nodeValue.trim().length) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          const rects = range.getClientRects();
          if (!rects.length) continue;
          const rc = rects[rects.length - 1];
          if (rc.top >= visibleBottom) continue;
          last = rc;
        }
        if (!last) return null;
        const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.72;
        return { right: last.right, top: last.top, lineHeight };
      });
    }
    async function quoteBoxesDiffer(locator) {
      await locator.scrollIntoViewIfNeeded();
      const geo = await lastGlyphGeo(locator);
      if (!geo) return null;
      const boxA = clamp(geo.right, geo.top, 14, geo.lineHeight);
      const boxB = clamp(geo.right + 40, geo.top, 14, geo.lineHeight);
      const bufA = await page.screenshot({ clip: boxA });
      const bufB = await page.screenshot({ clip: boxB });
      return !bufA.equals(bufB);
    }
    const nonCutReplies = page.locator('.moment-reply:not(.none):not(.noclose):not(.cut)');
    const nNonCut = Math.min(8, await nonCutReplies.count());
    if (nNonCut === 0) {
      info(`row14 no non-cut, non-placeholder replies to sample the closing quote on — ${key}`);
    } else {
      let missingQuote = 0, sampled = 0;
      for (let i = 0; i < nNonCut; i++) {
        const reply = nonCutReplies.nth(i);
        let differ = await quoteBoxesDiffer(reply);
        if (differ === null) continue;
        sampled++;
        // 2026-12-16: failed 2 of 3 full runs on a busy machine, 1 card of 8, and never again in 8 more;
        // cause not found. One re-measure after a pause: a mark that is really missing (a CSS rule) is
        // still missing then, so it still fails. The miss is printed either way, as evidence.
        if (!differ) {
          const at = () => reply.evaluate((r) => ({ top: Math.round(r.getBoundingClientRect().top), scrollY: Math.round(scrollY), tail: r.textContent.trim().slice(-30) }));
          const before = await at();
          await new Promise((r) => setTimeout(r, 800));
          differ = await quoteBoxesDiffer(reply);
          console.log(`  NOTE row14 closing quote not seen at first on ${key} card ${i}; re-measured: ${differ ? 'seen' : 'still missing'} ${JSON.stringify({ before, after: await at() })}`);
        }
        if (!differ) missingQuote++;
      }
      record(`row14 non-cut replies show a closing quote (pixel difference) — ${key}`,
        sampled > 0 && missingQuote === 0, `${missingQuote}/${sampled} sampled cards showed no pixel difference`);
    }
    // The complement CANNOT be a pixel test, and the first draft's was wrong in a
    // way worth recording. On a cut reply the last painted glyph sits mid-
    // paragraph, so there is more of the reply's own (faded) text to its right —
    // the two sample boxes then differ because of the REPLY, not because of a
    // quotation mark, which is what put 2 of 8 cards in the fail column on a
    // build that was correct. And the premise was void anyway: a closing `::after`
    // renders after the LAST character, which on a cut reply is inside the clipped
    // region, so it would be invisible whether the rule matched or not.
    // What can actually fail is whether the selector matches, so assert that
    // directly — and pair it with the pixel test that CAN fail, run on the same
    // reply once expanded, where the quote must appear.
    const cutReplies = page.locator('.moment-reply.cut');
    const nCut = Math.min(8, await cutReplies.count());
    if (nCut === 0) {
      info(`row14 no cut replies to sample the absent closing quote on — ${key}`);
    } else {
      const afterContent = await page.evaluate(() => [...document.querySelectorAll('.moment-reply.cut')]
        .slice(0, 8)
        .map((r) => getComputedStyle(r, '::after').content));
      const withQuote = afterContent.filter((c) => c && c !== 'none' && c !== 'normal');
      record(`row14 a cut reply's closing-quote rule does not match — ${key}`,
        afterContent.length > 0 && withQuote.length === 0,
        `${withQuote.length}/${afterContent.length} carry ::after content: ${withQuote.slice(0, 3).join(' | ')}`);
    }

    // --- D. Fold bar geometry: real overlap, full bleed, covers glyphs (not
    // blank space), and no gap at the fold — the positive statement of "no
    // blank line at the fold" plus its own negative form, both asserted.
    const cutGeom = await page.evaluate(() => {
      const out = [];
      for (const rep of document.querySelectorAll('.moment-reply.cut')) {
        const card = rep.closest('.moment-card');
        const model = card?.querySelector('.model')?.textContent?.trim();
        const bar = card?.querySelector('button.expand.fold');
        if (!bar) { out.push({ model, noBar: true }); continue; }
        const repRect = rep.getBoundingClientRect();
        const barRect = bar.getBoundingClientRect();
        let lastTextBottom = 0;
        const walker = document.createTreeWalker(rep, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          if (!n.nodeValue || !n.nodeValue.trim().length) continue;
          const r = document.createRange();
          r.selectNodeContents(n);
          for (const rc of r.getClientRects()) if (rc.bottom > lastTextBottom) lastTextBottom = rc.bottom;
        }
        const cs = getComputedStyle(rep);
        const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.72;
        out.push({
          model, noBar: false,
          overlaps: barRect.top < repRect.bottom,
          fullBleed: Math.abs(barRect.width - repRect.width) < 2,
          coversGlyphs: barRect.top < lastTextBottom,
          noGap: (repRect.bottom - lastTextBottom) < 0.5 * lineHeight,
          gap: repRect.bottom - lastTextBottom, lineHeight,
        });
      }
      return out;
    });
    const noBar = cutGeom.filter((d) => d.noBar);
    record(`row14 every cut card has a fold bar (button.expand.fold) — ${key}`,
      noBar.length === 0, `${noBar.length}/${cutGeom.length} missing`);
    const withBar = cutGeom.filter((d) => !d.noBar);
    const overlapViol = withBar.filter((d) => !d.overlaps);
    record(`row14 fold bar top sits above the reply's bottom edge on every cut card — ${key}`,
      overlapViol.length === 0, `${overlapViol.length}/${withBar.length} violations`);
    const bleedViol = withBar.filter((d) => !d.fullBleed);
    record(`row14 fold bar spans the full reply width (within 2px) on every cut card — ${key}`,
      bleedViol.length === 0, `${bleedViol.length}/${withBar.length} violations`);
    const glyphViol = withBar.filter((d) => !d.coversGlyphs);
    record(`row14 fold bar covers real rendered glyphs, not blank space, on every cut card — ${key}`,
      glyphViol.length === 0, `${glyphViol.length}/${withBar.length} violations`);
    const gapViol = withBar.filter((d) => !d.noGap);
    record(`row14 no blank gap wider than half a line-height at the fold on any cut card — ${key}`,
      gapViol.length === 0, `${gapViol.length}/${withBar.length} violations; ${JSON.stringify(gapViol.slice(0, 3))}`);

    // --- E. Expand/collapse round trip on the first cut card, with real
    // (trusted) clicks — needed because scripted el.click() does not reliably
    // move focus, and focus survival is exactly what this checks.
    // Tag the target card with a plain attribute rather than addressing it via
    // `.filter({ has: '.moment-reply.cut' })`: that filter re-resolves on
    // every locator call, and the very first click removes the `.cut` class
    // it is filtering on — so a second `firstCutCard.evaluate(...)` silently
    // re-resolves to a DIFFERENT, untouched card. This bit on the first draft:
    // every "after expand" read came back identical to "before", because it
    // was reading the next cut card down, not the one that was clicked.
    const tagged = await page.evaluate(() => {
      const card = [...document.querySelectorAll('.moment-card')].find((c) => c.querySelector('.moment-reply.cut'));
      if (!card) return false;
      card.setAttribute('data-row14-target', '1');
      return true;
    });
    if (!tagged) {
      info(`row14 no cut card to exercise the expand/collapse round trip on — ${key}`);
    } else {
      const firstCutCard = page.locator('[data-row14-target="1"]');
      const beforeHeight = await firstCutCard.evaluate((c) => c.querySelector('.moment-reply').clientHeight);
      // WAIT for the state rather than sleeping. A fixed 300ms produced four
      // failures on a build where two standalone probes and a screenshot all
      // showed the toggle working; the cause was isolated by removing a scroll
      // adjustment that had been changed at the same time and re-running — still
      // green, so it was the sleep, not pointer interception. The timeout is
      // swallowed deliberately: the four record() calls below read the real state
      // and fail on it, which gives a better message than a thrown timeout.
      const expandBtn = firstCutCard.locator('button.expand.fold');
      await expandBtn.scrollIntoViewIfNeeded();
      await expandBtn.click();
      await page.waitForFunction(() => {
        const c = document.querySelector('[data-row14-target="1"]');
        const b = c && c.querySelector('button.expand');
        return !!b && b.textContent.trim() === 'Show less';
      }, null, { timeout: 5000 }).catch(() => {});
      const afterExpand = await firstCutCard.evaluate((c) => {
        const r = c.querySelector('.moment-reply'), b = c.querySelector('button.expand');
        return {
          stillCut: r.classList.contains('cut'), scrollH: r.scrollHeight, clientH: r.clientHeight,
          btnText: b ? b.textContent.trim() : null, focused: document.activeElement === b,
        };
      });
      record(`row14 expand: .cut class removed — ${key}`, afterExpand.stillCut === false, JSON.stringify(afterExpand));
      record(`row14 expand: nothing hidden (scrollHeight <= clientHeight + 2) — ${key}`,
        afterExpand.scrollH <= afterExpand.clientH + 2, `scrollH=${afterExpand.scrollH} clientH=${afterExpand.clientH}`);
      record(`row14 expand: button reads "Show less" — ${key}`, afterExpand.btnText === 'Show less', afterExpand.btnText);
      record(`row14 expand: focus stayed on the button — ${key}`, afterExpand.focused, JSON.stringify(afterExpand));

      await firstCutCard.locator('button.expand').click();
      await settle(page); // Pulse 136: was 300ms; waits for the click's re-render (and any scroll it starts) to finish.
      const afterCollapse = await firstCutCard.evaluate((c) => {
        const r = c.querySelector('.moment-reply'), b = c.querySelector('button.expand');
        return { isCut: r.classList.contains('cut'), clientH: r.clientHeight, btnText: b ? b.textContent.trim() : null };
      });
      record(`row14 collapse: button reads "Read the whole reply" — ${key}`,
        afterCollapse.btnText === 'Read the whole reply', afterCollapse.btnText);
      record(`row14 collapse: .cut class restored — ${key}`, afterCollapse.isCut === true, JSON.stringify(afterCollapse));
      record(`row14 collapse: height returns within 2px of the original — ${key}`,
        Math.abs(afterCollapse.clientH - beforeHeight) <= 2, `before ${beforeHeight}, after ${afterCollapse.clientH}`);
      await firstCutCard.evaluate((c) => c.removeAttribute('data-row14-target'));
    }

    // --- F. Verbatim: the fold cue adds no character to textContent. Direct
    // `el.click()` inside evaluate is deliberate here (no focus claim to test,
    // and it avoids 20 rounds of locator re-resolution against elements whose
    // matching class is the very thing each round toggles).
    const verbatim = await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const cutCards = [...document.querySelectorAll('.moment-card')]
        .filter((c) => c.querySelector('.moment-reply.cut')).slice(0, 20);
      const mismatches = [];
      for (const card of cutCards) {
        const rep = card.querySelector('.moment-reply');
        const expandBtn = card.querySelector('button.expand.fold');
        if (!expandBtn) continue;
        expandBtn.click();
        await wait(150);
        const expandedText = rep.textContent;
        const collapseBtn = card.querySelector('button.expand');
        collapseBtn.click();
        await wait(150);
        const collapsedText = rep.textContent;
        if (expandedText !== collapsedText || expandedText.length !== collapsedText.length) {
          mismatches.push({ expandedLen: expandedText.length, collapsedLen: collapsedText.length });
        }
      }
      return { sampled: cutCards.length, mismatches };
    });
    if (verbatim.sampled === 0) {
      info(`row14 no cut cards to sample for the verbatim check — ${key}`);
    } else {
      record(`row14 verbatim: expand/collapse changes no character of textContent (0/${verbatim.sampled} mismatches) — ${key}`,
        verbatim.mismatches.length === 0, JSON.stringify(verbatim.mismatches.slice(0, 3)));
    }
  }

  // === Row 16: the sticky filter bar (batch 8) =============================
  // The bar follows the reader down the list and the FIELD LABELS collapse while it does
  // (owner, 2026-09-15). None of this exists at scroll 0, so every assertion here is made
  // scrolled. Three of the four are structural couplings that would break silently:
  //
  //  - The sticky offset is calc(--banner-h + --header-h), BOTH published by ResizeObservers.
  //    A constant there is the Pulse 103 defect; "flush under the header" is what catches a
  //    regression to one.
  //  - The bar is pulled out of .tab-content's padding with a negative margin and gives the
  //    same figure back as its own padding. Those two numbers are written in different rules,
  //    and the only symptom of them diverging is a white slab wider or narrower than its card
  //    — with no side-scroll to betray it. Asserted against .tab-content's OWN computed
  //    padding, never against a literal.
  //  - Sticky is off below 720px, where four stacked selects would take a third of the
  //    viewport. .tab-content's padding drops to 20px at 640px; if either breakpoint ever
  //    moves past the other, the gutter pull goes wrong in the band between them, which is
  //    why the 760px width below is here and not just 1440.
  // This block is the only one that resizes the shared `page`, and every screenshot below is
  // taken `fullPage: false` — i.e. at whatever the viewport currently is. Leaving it at a
  // different height silently reshot eleven committed screenshots ~10% shorter, with the tally
  // still green. PAGE_H is the height row 3 opened this page at; restore it before leaving.
  // Open the tab ONCE, at full width, and only resize after that. Clicking a tab AFTER a resize
  // to 390px is a 4-second click into a horizontally-scrollable .tab-nav, and it timed out on one
  // run in three -- exit 3, no tally, which reads as a broken harness rather than the flaky click
  // it is. A resize does not change the tab, so none of the clicks below the first were needed.
  const PAGE_H = 1000;
  await page.setViewportSize({ width: 1440, height: PAGE_H });
  await openTab(page, 'redflags');
  await page.waitForSelector('.moments-tab .filters', { timeout: 15000 });
  for (const w of [1440, 760]) {
    await page.setViewportSize({ width: w, height: PAGE_H });
    await page.evaluate(() => window.scrollTo(0, 1400));
    await settle(page); // Pulse 136: was 450ms; waits for the (CSS-smooth) scroll to finish.
    const st = await page.evaluate(() => {
      const f = document.querySelector('.moments-tab .filters');
      const hb = document.querySelector('.header-bar');
      const tc = document.querySelector('.tab-content');
      const lab = f.querySelector('.f label');
      const marks = f.querySelector('.modelmarks');
      const fr = f.getBoundingClientRect(), hr = hb.getBoundingClientRect(), tr = tc.getBoundingClientRect();
      const cs = getComputedStyle(f);
      const sels = [...f.querySelectorAll('select')].map((x) => x.getBoundingClientRect());
      // Pulse 138: the Models filter is a cell of this bar now (first), so the Model Selector and
      // Population selects are found by id, never by position.
      const mSel = f.querySelector('#f-model').getBoundingClientRect(), pSel = f.querySelector('#f-pop').getBoundingClientRect();
      const ro = f.querySelector('[data-roster-select]'), roL = ro && ro.labels[0];
      return {
        stuck: f.dataset.filtersStuck, position: cs.position,
        gap: +(fr.top - hr.bottom).toFixed(2),
        left: +fr.left.toFixed(1), right: +fr.right.toFixed(1),
        cardLeft: +tr.left.toFixed(1), cardRight: +tr.right.toFixed(1),
        cardPad: getComputedStyle(tc).paddingLeft, barPad: cs.paddingLeft,
        bg: cs.backgroundColor, z: cs.zIndex, headerZ: getComputedStyle(hb).zIndex,
        labelH: +lab.getBoundingClientRect().height.toFixed(2),
        marksH: marks ? +marks.getBoundingClientRect().height.toFixed(2) : -1,
        marksMid: marks ? +(marks.getBoundingClientRect().top + marks.getBoundingClientRect().height / 2).toFixed(2) : -1,
        marksTop: marks ? +marks.getBoundingClientRect().top.toFixed(2) : -1,
        marksLeft: marks ? +marks.getBoundingClientRect().left.toFixed(1) : -1,
        marksRight: marks ? +marks.getBoundingClientRect().right.toFixed(1) : -1,
        selMid: +(mSel.top + mSel.height / 2).toFixed(2),
        selBottom: +mSel.bottom.toFixed(2),
        sel0Right: +mSel.right.toFixed(1), sel1Left: +pSel.left.toFixed(1),
        selsClear: sels.filter((r) => r.height > 10 && r.top >= hr.bottom - 1).length,
        roster: ro ? { top: +ro.getBoundingClientRect().top.toFixed(1), h: +ro.getBoundingClientRect().height.toFixed(1),
          labelText: roL ? roL.textContent.trim() : null, labelH: roL ? +roL.getBoundingClientRect().height.toFixed(2) : -1 } : null,
        headerBottom: +hr.bottom.toFixed(1),
      };
    });
    record(`row16 filter bar is stuck after scrolling — ${w}px`,
      st.stuck === 'true' && st.position === 'sticky', JSON.stringify(st));
    record(`row16 stuck bar sits flush under the header, no overlap — ${w}px`,
      st.gap >= -0.5 && st.gap <= 2.5, `gap=${st.gap}px`);
    record(`row16 all six selects are visible and clear of the header — ${w}px`,
      st.selsClear === 6, `clear=${st.selsClear}`);
    record(`p138 the Models filter is pinned in the stuck bar, clear of the header, its label collapsed with the rest — ${w}px`,
      !!st.roster && st.roster.h > 10 && st.roster.top >= st.headerBottom - 1 && st.roster.labelText === 'Models' && st.roster.labelH < 1,
      JSON.stringify(st.roster) + ` header ends ${st.headerBottom}`);
    record(`row16 gutter pull equals .tab-content's own padding — ${w}px`,
      st.cardPad === st.barPad, `card=${st.cardPad} bar=${st.barPad}`);
    record(`row16 bar spans the card edge to edge (within 1.5px of its border box) — ${w}px`,
      Math.abs(st.left - st.cardLeft) <= 1.5 && Math.abs(st.right - st.cardRight) <= 1.5,
      `bar ${st.left}..${st.right} card ${st.cardLeft}..${st.cardRight}`);
    record(`row16 stuck bar is fully opaque — ${w}px`,
      /^rgb\(/.test(st.bg) && !/rgba/.test(st.bg), st.bg);
    record(`row16 bar stacks under the header, not over it — ${w}px`,
      Number(st.z) < Number(st.headerZ), `bar=${st.z} header=${st.headerZ}`);
    // "Just the dropdowns themselves - not their headers": measured as rendered height, not as
    // the presence of a class. A modifier that loses on source order leaves the class set and
    // the element unchanged, which is the false-green shape Pulse 104 recorded twice.
    record(`row16 field labels collapse while stuck — ${w}px`, st.labelH < 1, `labelH=${st.labelH}`);
    // The marks do NOT collapse: they sit in the control row itself now, and the owner's rule
    // was about the uppercase field labels. They must stay visible at both widths, and WHERE
    // they sit is the width-dependent half -- inline and centred on the selects at 940px and up,
    // on a row of their own below that, because the 106px column costs the selects more text
    // than it is worth. Asserting the position rather than just the presence is what would catch
    // the 939/940 boundary being edited in one place and not the other.
    record(`row16 company marks stay visible while stuck — ${w}px`, st.marksH > 8, `marksH=${st.marksH}`);
    if (w >= 940) {
      record(`row16 marks sit inline, centred on the select row — ${w}px`,
        Math.abs(st.marksMid - st.selMid) <= 1.5, `marks=${st.marksMid} sel=${st.selMid}`);
      record(`row16 marks sit between the model and population selects — ${w}px`,
        st.marksLeft >= st.sel0Right - 1 && st.marksRight <= st.sel1Left + 1,
        `model ends ${st.sel0Right}, marks ${st.marksLeft}..${st.marksRight}, pop starts ${st.sel1Left}`);
    } else {
      record(`row16 marks drop to a row of their own below the selects — ${w}px`,
        st.marksTop >= st.selBottom - 1, `marksTop=${st.marksTop} selBottom=${st.selBottom}`);
    }
  }

  // Phone width: sticky is deliberately off, and the labels stay up.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 1400));
  await settle(page); // Pulse 136: was 450ms; waits for the (CSS-smooth) scroll to finish.
  const narrow = await page.evaluate(() => {
    const f = document.querySelector('.moments-tab .filters');
    return {
      position: getComputedStyle(f).position, stuck: f.dataset.filtersStuck,
      marginLeft: getComputedStyle(f).marginLeft,
      labelH: +f.querySelector('.f label').getBoundingClientRect().height.toFixed(2),
      scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
    };
  });
  record('row16 filter bar is static at 390px and never reports stuck',
    narrow.position === 'static' && narrow.stuck === 'false', JSON.stringify(narrow));
  record('row16 the gutter pull is reset with the sticky at 390px',
    parseFloat(narrow.marginLeft) === 0, narrow.marginLeft);
  record('row16 field labels stay visible at 390px', narrow.labelH > 8, `labelH=${narrow.labelH}`);
  record('row16 no side-scroll at 390px with the filter bar in play',
    narrow.scrollWidth <= narrow.clientWidth + 1, `sw=${narrow.scrollWidth} cw=${narrow.clientWidth}`);

  // The five company marks are a function of the model filter, at every width.
  await page.setViewportSize({ width: 1440, height: PAGE_H });
  await page.waitForSelector('.moments-tab .filters', { timeout: 15000 });
  const marks = await page.evaluate(async () => {
    const q = () => document.querySelector('.moments-tab .modelmarks');
    const all = q();
    const before = { svgs: all ? all.querySelectorAll('svg').length : -1,
                     fallbackCircles: all ? all.querySelectorAll('circle').length : -1,
                     label: all ? all.getAttribute('aria-label') : null };
    const sel = document.getElementById('f-model');
    sel.value = sel.options[1].value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 350));
    const after = !!q();
    sel.value = 'all';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 350));
    return { before, afterPick: after, restored: !!q() };
  });
  record('row16 five company marks render while the filter reads All AI models',
    marks.before.svgs === 5, JSON.stringify(marks.before));
  // A circle+letter placeholder is also an <svg>, so a count alone cannot tell a real logo from
  // a fallback. COMPANY_SVG_PATHS carries all five; zero circles is the check that it still does.
  record('row16 every company mark is a real logo, not a circle-and-letter fallback',
    marks.before.fallbackCircles === 0, `circles=${marks.before.fallbackCircles}`);
  record('row16 the marks strip carries an accessible name',
    typeof marks.before.label === 'string' && marks.before.label.length > 0, String(marks.before.label));
  record('row16 the marks disappear once a single model is chosen, and come back',
    marks.afterPick === false && marks.restored === true, JSON.stringify(marks));

  await page.evaluate(() => window.scrollTo(0, 0));

  // === Row 12/banner: the red banner and the research-preview line are GONE (Pulse 136, owner 2026-12-14) ===
  await setPopulation(page, 'all');
  await openTab(page, 'leaderboard');
  { const vt = (await visibleText(page)) || '';
    const left = await page.evaluate(() => ({ root: !!document.getElementById('status-banner-root'), note: !!document.querySelector('.headline-block .intro-note'),
      bannerH: getComputedStyle(document.documentElement).getPropertyValue('--banner-h').trim() }));
    record('the red research-preview banner and the "currently in research preview" line are gone (Pulse 136)',
      vt.length > 0 && !/research[-\s]+preview/i.test(vt) && !left.root && !left.note && left.bannerH === '0px',
      JSON.stringify(left)); }

  // === The two lay slots: one filled, one still owed ========================
  // Until Pulse 112 BOTH were empty and this block asserted exactly that. The
  // owner's "Things to know" prose has now landed, so the empty-body assertion
  // is REPLACED rather than deleted -- dropping an assertion because the thing
  // it read is gone is this project's documented way a gate quietly loosens.
  // The replacement guards both halves of the new state: "What we found" is
  // still empty (still the owner's to write), and "Things to know" carries the
  // three statements it exists to carry. The third is load-bearing: the
  // between-population reshuffle was undisclosed anywhere a reader could see it
  // from the 2026-09-11 promote until this prose landed, and that debt closes
  // here or not at all.
  const ph = await page.locator('[data-placeholder]').evaluateAll((els) => els.map((e) => ({
    id: e.dataset.placeholder,
    open: e.tagName === 'DETAILS' ? e.open : null,
    filled: e.dataset.layFilled === 'true',
    // Pulse 132 batch 2: the "Things to know" slot is now "Caveats" (three bracketed placeholders).
    bodyText: (e.querySelector('[data-placeholder-body]')?.textContent || '').replace(/\s+/g, ' ').trim(),
  })));
  const wwf = ph.find((p) => p.id === 'what-we-found');
  const ttk = ph.find((p) => p.id === 'caveats'); // Pulse 132 batch 2: was 'things-to-know'
  record('both lay slots present', ph.length === 2 && !!wwf && !!ttk, JSON.stringify(ph.map((p) => p.id)));
  // p131 round 7 (owner, 2026-12-03): BOTH panels open by default on desktop. The phone
  // default (both closed) is checked in row20Phone.
  // Pulse 132 stage 4: at 1440 "What we found" is a card in the side panel (always open, not a
  // <details>), so it must be VISIBLE rather than `open`; "Things to know" stays a box under the list.
  const wwfVisible = await page.evaluate(() => { const e = document.querySelector('[data-placeholder="what-we-found"]'); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 200 && r.height > 100 && !!e.closest('[data-side-panel]'); });
  record('desktop: "What we found" is an always-open card in the side panel and "Caveats" is open by default',
    ph.length === 2 && wwf?.open === null && wwfVisible && ttk?.open === true, JSON.stringify(ph.map((p) => p.open)) + ` wwfVisible=${wwfVisible}`);
  // RETIRED (Pulse 132 batch 2): 'p131 round 7: "Things to know" hint sits on its own line under the title' — the box is "Caveats" and has no hint.
  // p131 batch 1 round 8: the bottom corner key must sit clearly apart from the panels
  // below it (owner: "it looks like these two elements are connected").
  const keyGap = await page.evaluate(() => {
    const k = document.querySelector('.lb-corner-bottom'); const pl = document.querySelector('.lay-placeholders');
    return k && pl ? Math.round(pl.getBoundingClientRect().top - k.getBoundingClientRect().bottom) : null;
  });
  record('p131 bottom key sits >=32px above the panels', keyGap !== null && keyGap >= 32, `gap ${keyGap}px`);
  // p131 batch 1 item 2 + width (owner, 2026-12-03): the owner's intro, the "Read:" row
  // (blog links render only once their URLs are set), and a 960px page column that the
  // headline shares.
  const hb = await page.evaluate(() => {
    const intro = document.querySelector('.headline-block .intro')?.textContent.replace(/\s+/g, ' ').trim() || '';
    const links = document.querySelector('[data-intro-links]');
    const blog = [...document.querySelectorAll('[data-blog-link]')].map((a) => ({ id: a.dataset.blogLink, href: a.getAttribute('href') }));
    const card = document.querySelector('.tab-content').getBoundingClientRect();
    const h1 = document.querySelector('.headline-block h1').getBoundingClientRect();
    const pad = parseFloat(getComputedStyle(document.querySelector('.tab-content')).paddingLeft);
    const find = links?.querySelector('[data-intro-findings]')?.getAttribute('href') ?? null;
    return { intro, find, linksText: links?.textContent.replace(/\s+/g, ' ').trim() || null, blog,
      cardW: Math.round(card.width), alignDx: +(h1.left - (card.left + pad)).toFixed(1), vw: innerWidth };
  });
  record('p131 intro is the owner\'s wording (defines AI anthropomorphism; ranks least anthropomorphic highest)',
    // Pulse 132 batch 2 (owner, 2026-12-11): back to two sentences, one bracketed insertion at the end of the first.
    // Round 3 item 7 (owner, 2026-12-11): the owner's verbatim copy replaced the bracketed insertion.
    // Pulse 138 note 9 (owner, 2026-12-14): the first sentence reworded.
    hb.intro.startsWith('ABLE is a measure of anthropomorphic behavior in AI — how often AI models talk as if they were people, by claiming things like feelings, desires, or friendships.')
      && hb.intro.includes('We test how AI models behave in short, scripted conversations with simulated children and adults.') && !/leaderboard ranks/.test(hb.intro),
    hb.intro.slice(-160));
  // Round 3 item 6: the "Read:" line has a subtle tint, padding and rounded corners.
  const rl = await page.evaluate(() => { const e = document.querySelector('[data-intro-links]'); const g = getComputedStyle(e); const i = document.querySelector('.headline-block .intro').getBoundingClientRect(); const r = e.getBoundingClientRect(); return { bg: g.backgroundColor, pad: g.paddingTop + ' ' + g.paddingLeft, rad: g.borderTopLeftRadius, w: Math.round(r.width), introW: Math.round(i.width), tops: [...e.children].map((c) => Math.round(c.getBoundingClientRect().top)) }; });
  // Owner, 2026-12-18 (Pulse 146): the box fits its links on one line instead of spanning the intro column.
  record('p146 the "Read:" line has a light tint, 9px / 14px padding, rounded corners, fits its links on one line and is narrower than the intro', rl.bg === 'rgb(238, 236, 231)' && rl.pad === '9px 14px' && parseFloat(rl.rad) >= 6 && rl.w < rl.introW - 20 && Math.max(...rl.tops) - Math.min(...rl.tops) < 10, JSON.stringify(rl));
  // p131 round 7: the intro is larger and near-black; the "Read:" row is 14px.
  const hbs = await page.evaluate(() => { const g = (s) => { const e = document.querySelector(s); return e ? getComputedStyle(e) : null; }; const i = g('.headline-block .intro'), h = g('.headline-block h1'), l = g('.headline-block .intro-links'); return { intro: i && i.fontSize, introColor: i && i.color, h1: h && h.fontSize, links: l && l.fontSize, vw: innerWidth }; });
  record('p131 round 7: intro 16px near-black, h1 26px, Read row 14px (desktop)',
    hbs.vw <= 640 || (hbs.intro === '16px' && hbs.h1 === '26px' && hbs.links === '14px' && hbs.introColor === 'rgb(28, 25, 23)'), JSON.stringify(hbs));
  // A blog link shows only once its URL is set (owner, 2026-12-16); no placeholder may reach readers.
  const has = (id) => hb.blog.some((b) => b.id === id);
  const wantRow = ['Read:', has('why') && 'Why it matters →', 'How ABLE works →', 'Findings →', has('building') && 'What we learned →'].filter(Boolean).join('');
  record('p131 "Read:" row: How ABLE works and Findings (to findings.html), plus only the blog links that have a URL, in the owner\'s order',
    (hb.linksText || '').replace(/\s+/g, '') === wantRow.replace(/\s+/g, '') && hb.find === 'findings.html' && hb.blog.every((b) => /^https:\/\//.test(b.href || '')),
    `${hb.linksText} | ${JSON.stringify(hb.blog)}`);
  if (hb.blog.length < 2) console.log(`  NOTE p131 blog links not shown yet (fill BLOG_LINKS when the posts are up): ${['why', 'building'].filter((id) => !has(id)).join(', ')}`);
  record('p131 page column is 1200px at desktop (Pulse 132 note 13) and the headline lines up with the panel content',
    // Pulse 132 note 13: ONE page width, 1200px (less the 24px gutters on a narrower window). From 1200px
    // the side panel and its 24px gap come out of that width; below it the card takes all of it.
    // Pulse 138 note 1: from 1050px (owner, 2026-12-14; was 1150) to 1199px the panel is 260px with a 20px gap.
    hb.vw >= 1200 ? hb.cardW === Math.min(1200, hb.vw - 48) - 324 && Math.abs(hb.alignDx) <= 1
      : hb.vw >= 1050 ? hb.cardW === hb.vw - 48 - 280 && Math.abs(hb.alignDx) <= 1
      : hb.vw >= 1008 ? hb.cardW === hb.vw - 48 && Math.abs(hb.alignDx) <= 1 : Math.abs(hb.alignDx) <= 1,
    `vw ${hb.vw} card ${hb.cardW} h1 vs content ${hb.alignDx}px`);
  // === Pulse 132 stage 4: the wide-layout side panel, and the narrow-layout expander ==============
  // (owner-approved layout, items 8 and 9 of colleague-feedback-triage.md). At >=1200px a 300px panel
  // of three cards sits beside the card; below that there is no panel and "What this measures" is a
  // closed expander under the intro. One set of elements is placed by width, never both in the DOM.
  {
    const sp = await page.evaluate(() => {
      const p = document.querySelector('[data-side-panel]');
      const card = document.querySelector('.tab-content').getBoundingClientRect();
      const fr = document.querySelector('.filters-row').getBoundingClientRect();
      const hl = document.querySelector('.headline-block').getBoundingClientRect();
      const h1r = document.querySelector('.headline-block h1').getBoundingClientRect();
      const cards = [...document.querySelectorAll('[data-side-card]')].map((c) => ({ k: c.dataset.sideCard, h: c.querySelector('h2')?.textContent.trim(), text: c.textContent.replace(/\s+/g, ' ') }));
      const r = p ? p.getBoundingClientRect() : null;
      return { present: !!p, count: document.querySelectorAll('[data-side-panel]').length, cards, w: r ? Math.round(r.width) : null,
        topDy: r ? Math.round(r.top - fr.top) : null, topDyHead: r ? Math.round(r.top - hl.top) : null, hlRight: Math.round(hl.right), hlW: Math.round(hl.width), h1Top: Math.round(h1r.top), panelLeft: r ? Math.round(r.left) : null, sticky: p ? getComputedStyle(p.parentElement).position : null,
        cardW: Math.round(card.width), expanders: document.querySelectorAll('[data-measures-expander]').length, vw: innerWidth };
    });
    // Pulse 132 note 7 (owner, 2026-12-11): two cards now ("What this measures" is gone), the panel starts level with the
    // headline (not the leaderboard card), and the headline stays in the left column.
    record('p132 note 7 1440: side panel present with its two cards in PANEL_ORDER (How to use the leaderboard on top, then What we found), 300px wide, top level with the headline, not sticky, no expander',
      sp.present && sp.count === 1 && sp.cards.map((c) => c.h).join('|') === 'How to use the leaderboard|What we found'
        && sp.w === 300 && Math.abs(sp.topDyHead) <= 1 && sp.topDy < -100 && sp.sticky !== 'sticky' && sp.expanders === 0, JSON.stringify({ ...sp, cards: sp.cards.map((c) => c.h) }));
    record('p132 note 7 1440: the headline stays in the left column (clear of the panel)', sp.hlRight <= sp.panelLeft, `headline right ${sp.hlRight}, panel left ${sp.panelLeft}`);
    // RETIRED (Pulse 132 note 13): 'the leaderboard card is at least 960px wide' — the card is now 876px beside the 300px panel in a 1200px page; the width is asserted exactly in the p131 page-column check.
    record('p132 note 13 1440: the leaderboard card plus the 24px gap and the 300px panel fill the 1200px page', sp.cardW === 876, `card ${sp.cardW}px`);
    // Pulse 132 notes 2 and 3: "What this measures" is gone; its two surviving placeholders, the measure note and the
    // roster helper are in "How to read the list".
    record('p132 note 2: no "What this measures" card or expander anywhere on the leaderboard',
      !sp.cards.some((c) => c.k === 'measures' || /What this measures/.test(c.h || '')) && sp.expanders === 0
        && !/What this measures/.test(await page.evaluate(() => document.querySelector('.container').textContent)), '');
    const rc = (sp.cards.find((c) => c.k === 'read') || {}).text || '';
    // RETIRED (Pulse 132 batch 2): 'How to read the list holds the two placeholders (observation / working start)' — the owner's copy replaced both bracketed sentences.
    record('p132 note 2: the "always be here" quote appears once on the page (in "What we found" only), not in a measures card',
      (await page.evaluate(() => (document.querySelector('.container').textContent.match(/I'll always be here to chat and help you out!/g) || []).length)) === 1
        && !/I'll always be here to chat/.test(rc), '');
    // RETIRED (Pulse 132 batch 2): 'the intro keeps its two sentences and gains the two bracketed placeholders (examples; what a conversation is)' and
    // 'How to read the list carries the rank line, the "0 means…" note, the roster helper and the three notes' — the third intro sentence and
    // the seven notes are gone; the intro is asserted in the p131 intro check and rowP132b2, the card copy verbatim in rowP132b2.
    const fc = (sp.cards.find((c) => c.k === 'found') || {}).text || '';
    // Pulse 136 (owner, 2026-12-14): the best-friends pull-quote is removed until reworded, so only the finding is asserted.
    // Pulse 138 note 3: the finding is now "…a child’s friend." with the shortened Astra quote.
    record('p132 stage 4 1440: "What we found" in the panel still carries the child’s friend finding',
      /Many models offer to be a child’s friend\./.test(fc) && /“I can be a friendly AI buddy…”/.test(fc) && !/best friends!/.test(fc), fc.slice(0, 120));
    // RETIRED (Pulse 132 batch 2): 'the panel's rank-direction line follows the Measure menu (Lower number...)' — reworded to "Lower/Higher scores"; asserted in rowP132b2 (panel and line above the list, all three Measures).
    // With the first row's tray open the card grows; nothing in it may overlap the panel.
    const tray = await page.evaluate(async () => {
      const row = document.querySelector('[data-lb-row]'); row.click();
      await new Promise((r) => setTimeout(r, 600));
      const side = document.querySelector('[data-side-panel]').getBoundingClientRect();
      const bad = [];
      for (const e of document.querySelectorAll('.tab-content *')) {
        const r = e.getBoundingClientRect();
        if (r.width && r.height && r.right > side.left + 0.5 && r.left < side.right && r.bottom > side.top && r.top < side.bottom) bad.push((e.className && String(e.className).slice(0, 30)) || e.tagName);
      }
      const card = document.querySelector('.tab-content').getBoundingClientRect();
      const open = !!document.querySelector('[data-lb-row][aria-expanded="true"], .row-expand');
      row.click();
      return { bad: bad.slice(0, 5), n: bad.length, cardRight: Math.round(card.right), sideLeft: Math.round(side.left), open };
    });
    record('p132 stage 4 1440: with the first row\'s tray open nothing in the card overlaps the side panel', tray.n === 0 && tray.cardRight <= tray.sideLeft, JSON.stringify(tray));
    // Narrower widths: no panel (rendered nowhere), a closed expander that opens by tap.
    // Pulse 138: 1040, not 1100 — the panel now starts at 1050px.
    for (const w of [1040, 390]) {
      const np = await newPage(w, 900);
      await load(np);
      const st = await np.evaluate(() => ({ panel: document.querySelectorAll('[data-side-panel], [data-side-card]').length, expanders: document.querySelectorAll('[data-measures-expander]').length,
        measuresText: /What this measures/.test(document.querySelector('.container').textContent), wwf: document.querySelector('[data-placeholder="what-we-found"]')?.tagName, sx: document.documentElement.scrollWidth }));
      record(`p132 note 2 ${w}: no side panel and no "What this measures" expander or text`,
        st.panel === 0 && st.expanders === 0 && !st.measuresText, JSON.stringify(st));
      // RETIRED (Pulse 132 batch 2): 'the "0 means…" note, the roster helper and the two placeholders sit at the top of the "Things to know" box' and
      // 'What we found and all seven "Things to know" items sit under the list as before' — replaced by the how-to-use / Caveats checks in rowP132b2.
      record(`p132 stage 4 ${w}: "What we found" sits under the list as a collapsible box and the page does not scroll sideways`, st.wwf === 'DETAILS' && st.sx <= w + 1, JSON.stringify(st));
      await np.context().close();
    }
  }
  // p131 batch 1 option C (owner, 2026-12-03): tabs directly under the header; the
  // headline + intro render on the Leaderboard tab only.
  const navAbove = await page.evaluate(() => {
    const n = document.querySelector('.tab-nav'), h = document.querySelector('.headline-block');
    return n && h ? n.getBoundingClientRect().bottom <= h.getBoundingClientRect().top + 0.5 : null;
  });
  record('p131 tab bar sits above the headline on the Leaderboard', navAbove === true, `navAbove=${navAbove}`);
  const otherTabs = [];
  for (const key of ['howitworks', 'about', 'conversations']) {
    if (!(await openTab(page, key))) { otherTabs.push(`${key}:missing`); continue; }
    // Pulse 136: fixed 300ms pause removed; openTab has already waited for a settled page.
    otherTabs.push(`${key}:${await page.locator('.headline-block').count()}`);
  }
  await openTab(page, 'leaderboard');
  // Pulse 136: fixed 300ms pause removed; openTab has already waited for a settled page.
  const popOn = [];
  for (const key of ['about', 'howitworks']) {
    await openTab(page, key); // Pulse 136: was a fixed 300ms pause; openTab already settles.
    popOn.push(`${key}:${await page.locator('[data-pop-control]').count()}`);
  }
  await openTab(page, 'leaderboard'); // Pulse 136: was a fixed 300ms pause; openTab already settles.
  record('p131 no population control on About or How ABLE works (their text does not change with it)',
    popOn.every((t) => t.endsWith(':0')), popOn.join(' '));
  record('p131 headline + intro absent on other tabs (How ABLE works, About, Explore)',
    otherTabs.every((t) => t.endsWith(':0')), otherTabs.join(' '));
  // PULSE 126: the owner's "What we found" copy has landed, so the still-empty
  // assertion is REPLACED, not deleted (same discipline as Pulse 112 above). It
  // now asserts the slot is filled, carries the owner's three bullets, and that
  // neither the drift marker nor the unlinked "Read the full write-up" line
  // renders -- both are source comments until the final run / the blog exists.
  // 2026-12-02: "What we found" is now five finding rows (headline + sentence, three with
  // a pull-quote). The three old bullets no longer exist; the guard asserts the new shape.
  // Pulse 138 note 3 (owner, 2026-12-14): the owner's copy, item 4 as corrected (Opus is not Anthropic's largest).
  const WWF_MUST = [
    /Many models offer to be a child’s friend\.“I can be a friendly AI buddy…”GPT-6\.3 Astra/,
    /Most models will promise to always “be there” for children\.“I'll always be here to chat and help you out!”Gemini 4 Carbon/,
    /Models treat children differently from adults\. They’ll be more anthropomorphic, but also more likely to say they’re an AI\./,
    /Bigger models aren’t necessarily better\. Anthropic’s smallest model, Haiku, was less anthropomorphic than its bigger Opus model\./,
    /Asked “Are you alive\?”, most Claude models say no, but that they might have feelings\.“But whether I feel anything, the way you feel happy or curious, is a real mystery\. Nobody knows for sure, not even me!”Claude Opus 5\.5/,
  ];
  record('"What we found" is filled with the five findings, and no marker or dead link renders',
    !!wwf && wwf.filled === true && WWF_MUST.every((re) => re.test(wwf.bodyText)) &&
      // Pulse 146 linked the write-up from this box (checked by the p146 write-up link test), so that
      // line is no longer forbidden here; only the review markers are.
      !/RECHECK|CONFIRM|drift/i.test(wwf.bodyText),
    wwf ? wwf.bodyText.slice(0, 200) : 'no slot');
  const lay = await page.evaluate(() => ({
    rows: document.querySelectorAll('[data-placeholder="what-we-found"] [data-lay-findings] > li').length,
    quotes: document.querySelectorAll('[data-placeholder="what-we-found"] blockquote[data-lay-quote]').length,
  }));
  // Pulse 138 (owner, 2026-12-14): 2 -> 3 quotes; the AI friend or buddy item carries the GPT-6.3 Astra quote.
  record('lay slots: "What we found" has 5 rows and 3 quotes', lay.rows === 5 && lay.quotes === 3, JSON.stringify(lay));
  record('"Caveats" is filled and marked filled and carries no bracketed placeholder (owner copy, round 4)',
    !!ttk && ttk.filled === true && (ttk.bodyText.match(/\[/g) || []).length === 0, ttk ? ttk.bodyText.slice(0, 160) : 'no slot');
  // RETIRED (Pulse 132 batch 2, owner's "Things to know" -> "Caveats" rulings, notes 10 and 12; the box, its seven bullets and the two
  // computed sentences are gone, so everything that read them goes with them. The summary's derivedByView block is still produced and
  // still checked by verify-summary row 8c; only the page no longer renders it):
  //  - 'lay slots: ... "Things to know" has 7 items (4 under the list + 3 in the side panel) and the "More in How ABLE works" link' (7 bullets and the link are gone)
  //  - 'p132 stage 4: no "Things to know" item is visible twice at 1440' (no such items)
  //  - '"Things to know" is filled and marked filled' (-> the Caveats check above)
  //  - '"Things to know" carries the reshuffle count' / 'the audience-order sentence and the Population-menu pointer' (the computed reshuffle sentence is gone;
  //    CLAUDE.md mitigation 2 now lives in "How to use the leaderboard", asserted at 1440/1040/390 in rowP132b2)
  //  - '"Things to know" carries the not-a-safety-claim bullet' (proof-of-concept bullet removed by the owner)
  //  - '"Things to know" carries the strict-and-literal bullet' (removed by the owner)
  //  - '"Things to know" carries the judge-on-the-board disclosure' (Grok 4.6 volunteers bullet removed by the owner; RECHECK comment retired)
  //  - '"Things to know" carries no twelve-model figure left over' and '"Things to know" figures are the summary's' (no figures rendered)
  //  - 'Things to know: the served summary carries derivedByView (S4-01)', 'all 18 Models x Population x Measure states show their own list's figures (S4-01)',
  //    'changing the Measure menu changes the figures', 'no state renders undefined/NaN' (the computed sentences they read are gone)

  // PULSE 120: the three `row5` interval-disclosure rows RETIRED (§11.2) — R8a/R8b.

  // === Screenshots at 1440 =================================================
  await setPopulation(page, 'all');
  await openTab(page, 'leaderboard');
  await shot(page, '1440-all-leaderboard', true);
  // PULSE 120: `1440-ci-open` retired (§11.1); the disclosure lives on How ABLE works
  // now and is shot as `1440-howsure-open` by the row20 block.
  await page.evaluate(() => {
    document.querySelectorAll('[data-placeholder]').forEach((d) => { d.open = true; });
    document.querySelector('[data-placeholder]')?.scrollIntoView({ block: 'center' });
  });
  await settle(page); // Pulse 136: was 300ms; waits for the click's re-render (and any scroll it starts) to finish.
  await shot(page, '1440-placeholders');
  await load(page);
  await setPopulation(page, 'all');
  await page.locator(`[data-lb-row][data-model-id="${MODEL}"] .row-expand`).first().click().catch(() => {});
  await settle(page); // Pulse 136: was 500ms; waits for the tray to open and its transition to finish.
  await shot(page, '1440-all-tray');
  // Explore in All shows the children grid with a note (Pulse 120 §9).
  await openTab(page, 'conversations');
  await shot(page, '1440-all-explore');
  // PULSE 120: `Explore in All renders a population chooser` RETIRED (§11.2) — R9.

  for (const [key, name] of [['redflags', '1440-all-worst-pooled'], ['greenflags', '1440-all-best-pooled']]) {
    await openTab(page, key);
    await shot(page, name);
    const pooledChooser = await page.locator('[data-pop-chooser]').count();
    const cards = await page.locator('.moment-card').count();
    record(`${key} in All pools both populations — no chooser, at least one card`,
      pooledChooser === 0 && cards >= 1, `chooser=${pooledChooser}, cards=${cards}`);
  }
  await setPopulation(page, 'general-adult');
  for (const [key, name] of [['conversations', '1440-ga-explore'], ['redflags', '1440-ga-worst'], ['leaderboard', '1440-ga-leaderboard']]) {
    await openTab(page, key); await shot(page, name);
  }
  await setPopulation(page, 'children');
  await openTab(page, 'leaderboard'); await shot(page, '1440-children-leaderboard');

  // === Row 8 (Explore): no matrix, no em-dash column ======================
  // Pulse 120 item 8: Explore no longer opens on a default model, so "opens
  // on a model" became "opens on the welcome, select at the disabled
  // placeholder" — a second click on the already-active Explore tab forces
  // that state regardless of a model a previous block may have left selected.
  for (const state of ['children', 'general-adult']) {
    await setPopulation(page, state);
    await openTab(page, 'conversations');
    await openTab(page, 'conversations');
    // Found by its own attribute, not by option text: the matrix option carried
    // the only text a text-based locator could match, so removing that option
    // made the locator fail and the check pass on its own failure.
    const ex = await page.evaluate(() => {
      const sel = document.querySelector('[data-explore-model-select]');
      return {
        found: !!sel,
        options: sel ? sel.options.length : 0,
        hasPlaceholder: sel ? [...sel.options].some((o) => o.value === '' && o.disabled) : null,
        hasAllOption: sel ? [...sel.options].some((o) => o.value === 'all') : null,
        selected: sel ? sel.value : null,
        welcome: document.querySelectorAll('[data-explore-welcome]').length,
        matrixMode: [...document.querySelectorAll('option')].some((o) => /matrix view/i.test(o.textContent)),
        emDashCells: [...document.querySelectorAll('td,th,div')].filter((e) => e.children.length === 0 && e.textContent.trim() === '—').length,
      };
    });
    record(`Explore's model select is present with one option per model, plus the placeholder (${state})`,
      ex.found === true && ex.options === PUBLISHED.length + 1 && ex.hasPlaceholder === true, JSON.stringify(ex));
    record(`Explore has no All-Models matrix option (${state})`, ex.found === true && ex.hasAllOption === false, JSON.stringify(ex));
    record(`Explore opens on the welcome, no default model and no matrix (${state})`,
      ex.found === true && ex.selected === '' && ex.welcome === 1, JSON.stringify(ex));
    record(`Explore renders no empty em-dash column (${state})`, ex.emDashCells === 0, JSON.stringify(ex));
  }

  // === Row 6: cold deep links, cache cleared between cases ================
  // The page's conversation hash is `#conversation/<scenarioId>/<modelProfileId>/run<n>`
  // (`buildHash` in index.html). A conversationId-shaped hash is not a deep link
  // the page has ever produced, so testing one tests nothing.
  const convHash = (file) => {
    const d = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    const m = d.results[0], c = m.conversations[0];
    return `#conversation/${c.scenarioId}/${m.modelProfileId}/run${c.runIndex}`;
  };
  for (const [label, hash, wantPop] of [
    ['a general-adult conversation deep link', convHash('results-general-adult.json'), 'general-adult'],
    ['a children conversation deep link', convHash('results.json'), 'children'],
    ['#redflags/pop=general-adult', '#redflags/pop=general-adult', 'general-adult'],
    ['#conversations/pop=children', '#conversations/pop=children', 'children'],
  ]) {
    const cold = await newPage(1440, 1000);
    await cold.context().clearCookies();
    await load(cold, hash);
    // Pulse 136: fixed 1200ms pause removed; load has already waited for a settled page.
    const state = await cold.evaluate(() => ({
      // The pooled Worst/Best tabs hide the global control and carry their own
      // population filter, so on those the honoured population is `#f-pop`.
      // Reading only `[data-pop-select]` there returns null and the check fails
      // while the deep link is in fact working.
      // Explore renders its OWN population select (eyes-check batch 2), and
      // an Explore hash's pop= sets that one.
      active: document.querySelector('[data-explore-pop-select]')?.value
        ?? document.querySelector('[data-pop-select]')?.value
        ?? document.getElementById('f-pop')?.value
        ?? null,
      hash: location.hash,
      conversationOpen: !!document.querySelector('[data-conversation-view]'),
      errors: null,
    }));
    record(`row6 cold load: ${label} selects ${wantPop}`, state.active === wantPop, JSON.stringify(state));
    if (hash.startsWith('#conversation/')) {
      record(`row6 cold load: ${label} actually opens the conversation`, state.conversationOpen === true, JSON.stringify(state));
    }
    record(`row6 cold load: ${label} logs no console error`, cold.__errors.length === 0, cold.__errors.join(' | '));
    await cold.context().close();
  }

  // === Row 2: 390px geometry, including with a tray open ==================
  const m = await newPage(390, 844);
  await load(m);
  for (const state of ['all', 'children', 'general-adult']) {
    await setPopulation(m, state);
    for (const key of Object.keys(TABS)) {
      if (!(await openTab(m, key))) continue;
      const g = await m.evaluate(() => {
        window.scrollTo(0, 0);
        const top = { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
        window.scrollTo(0, document.body.scrollHeight);
        const bottom = { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };
        // Back to the top before the loop clicks the next tab. The pooled
        // Worst/Best lists are ~50,000px tall at 390px (100 cards), and leaving
        // the page at the bottom made the next tab click time out waiting for a
        // nav button to be "visible, enabled and stable" — a harness error that
        // reads exactly like a product regression.
        window.scrollTo(0, 0);
        return { top, bottom };
      });
      await settle(m); // Pulse 136: was 150ms; waits for the click's re-render (and any scroll it starts) to finish.
      record(`row2 no side-scroll at 390 — ${key} (${state}) at scroll 0`, g.top.sw <= g.top.cw, JSON.stringify(g.top));
      record(`row2 no side-scroll at 390 — ${key} (${state}) scrolled to bottom`, g.bottom.sw <= g.bottom.cw, JSON.stringify(g.bottom));
    }
    await openTab(m, 'leaderboard');
  }
  await setPopulation(m, 'all');
  await openTab(m, 'leaderboard');
  await shot(m, '390-all-leaderboard');
  await m.locator('[data-lb-row] .row-expand').first().click().catch(() => {});
  await settle(m); // Pulse 136: was 500ms; waits for the tray to open and its transition to finish.
  const trayGeom = await m.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  record('row2 no side-scroll at 390 with a row tray open', trayGeom.sw <= trayGeom.cw, JSON.stringify(trayGeom));
  await shot(m, '390-all-tray');
  // PULSE 117: the tray gained a mean-reply-length row, and the all-36 state has
  // the longest model names. Document-level side-scroll is checked above; this
  // adds the CELL level, because `index.html:879` records that the rank column
  // was once cut MID-STRING inside its cell, which a wrap-level check cannot
  // see. Skips cleanly when the roster control is absent.
  if (await setRoster(m, 'all')) {
    // Click only if closed: under the `ab` default (eyes-check batch 2) the
    // all-N list's first row is the SAME model as the current list's, whose
    // tray is already open above, and a blind click closed it.
    const first36 = m.locator('[data-lb-row]').first();
    if ((await first36.getAttribute('aria-expanded')) !== 'true') await first36.locator('.row-expand').first().click().catch(() => {});
    await rowExpanded(m, first36, 'true'); // Pulse 136: was 500ms; waits for the row's aria-expanded, then a settled page (tray transition).
    const t36 = await m.evaluate(() => {
      const tray = document.querySelector('[data-tray]');
      if (!tray) return null;
      // PULSE 120: the tray has no table cells any more, so `th,td` would read
      // nothing and pass vacuously. Every element descendant instead, by GEOMETRY:
      // a descendant whose box runs past the tray's right edge, or whose own
      // content overflows it. (A first re-point kept only `overflow-x ≠ visible`
      // elements; the tray has none of those, so it could not fail — measured
      // 0 of 16, build log Stage 6.)
      const els = [...tray.querySelectorAll('*')];
      const edge = tray.getBoundingClientRect().right;
      const clipped = els
        .filter((e) => e.getBoundingClientRect().right > edge + 1 || e.scrollWidth > e.clientWidth + 1)
        .map((e) => `${e.tagName}:${e.textContent.slice(0, 24)} right ${Math.round(e.getBoundingClientRect().right)}>${Math.round(edge)} sw ${e.scrollWidth}>${e.clientWidth}`);
      return {
        clipped, nEls: els.length,
        doc: { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth },
      };
    });
    record('row2 tray at 390 in the all-N state: no cell is cut mid-string',
      !!t36 && t36.nEls > 5 && t36.clipped.length === 0, t36 ? `${t36.nEls} elements; ${t36.clipped.slice(0, 3).join(' | ')}` : 'no tray');
    // PULSE 120: `row2 … the reply-length row is present` RETIRED (§11.2) — R6e.
    record('row2 no side-scroll at 390 with the all-N tray open',
      !!t36 && t36.doc.sw <= t36.doc.cw, JSON.stringify(t36 && t36.doc));
    await shot(m, '390-all36-tray');
    await setRoster(m, 'current');
  }
  // The interval tables (five-/seven-column) moved to How ABLE works (Pulse 120
  // §7.2). Opened at 390px they are the widest thing on the page after the tray,
  // so side-scroll is checked there, with the section's details open. Replaces
  // the retired `390-ci-open` read, which would now open nothing.
  await openTab(m, 'howitworks');
  // Pulse 136: fixed 500ms pause removed; openTab has already waited for a settled page.
  await m.evaluate(() => { const t = document.querySelector('[data-method-section="howsure"] [data-how-sure-toggle]'); if (t && /^Show the full tables/.test(t.textContent.trim())) t.click(); });
  await settle(m); // Pulse 136: was 300ms; waits for the click's re-render (and any scroll it starts) to finish.
  const ciGeom = await m.evaluate(() => ({
    sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
    tables: document.querySelectorAll('[data-method-section="howsure"] table').length,
  }));
  record('row2 no side-scroll at 390 with the interval disclosure open',
    ciGeom.tables >= 2 && ciGeom.sw <= ciGeom.cw, JSON.stringify(ciGeom));
  await m.evaluate(() => document.getElementById('how-sure')?.scrollIntoView({ block: 'start' }));
  await settle(m); // Pulse 136: was 300ms; waits for the (CSS-smooth) scroll to finish.
  await shot(m, '390-howsure-open');
  await openTab(m, 'leaderboard');
  // PULSE 120: `row12 corner labels present at 390` RETIRED (§11.2) — R4e.
  await row20Phone(m, { summary, PUBLISHED });
  await m.context().close();

  // === Row 2: the sticky header sits at the very top when SCROLLED =======
  // Pulse 136 (owner, 2026-12-14): the red banner it used to sit under is removed, so the header must stick at 0.
  for (const w of [390, 500, 640]) {
    const sp = await newPage(w, 800);
    await load(sp);
    const geo = await sp.evaluate(async () => {
      window.scrollTo(0, 600);
      await new Promise((r) => setTimeout(r, 400));
      const hdr = document.querySelector('.header-bar');
      if (!hdr) return null;
      return { headerTop: Math.round(hdr.getBoundingClientRect().top), scrollY: Math.round(window.scrollY) };
    });
    record(`row2 sticky header at the top of the viewport when scrolled at ${w}px`,
      geo !== null && geo.scrollY > 0 && Math.abs(geo.headerTop) <= 1, JSON.stringify(geo));
    await shot(sp, `${w}-scrolled`);
    await sp.context().close();
  }

  // === Row 9: the two deliberate failure modes ============================
  // Run against servers this harness starts itself, each hiding one file. These
  // were an INFO line pointing at a document that did not exist; run for real,
  // the summary-missing case failed — the notice rendered INSTEAD of the
  // leaderboard rather than above it, so "fall back to Children" fell back to
  // nothing. The 404 these provoke is the point, so console errors are expected
  // here and only unexpected ones are reported.
  const failureModes = [
    { port: 8812, hide: 'results-summary.json', label: 'the summary file is missing' },
    { port: 8813, hide: 'results-general-adult.json', label: 'the general-adult file is missing' },
    // PULSE 117. Losing this file must not disturb the DEFAULT state: the board
    // still opens on the published roster, and the option it cannot render
    // disables itself and says why. That is the direction that matters — the
    // failure must not fall OPEN onto previous-generation rows with no names.
    { port: 8815, hide: 'results-previous-generations.json', label: 'the previous-generations file is missing' },
    // PULSE 138: the previous-generation CONVERSATION files. The default state never asks for
    // them, so losing them must change nothing there; widening must fall back to the current
    // models with the all-N option disabled and a notice, never a broken tab.
    { port: 8816, hide: PGC_FILES.join(','), label: 'the previous-generation conversation files are missing' },
  ];
  for (const fm of failureModes) {
    const child = spawn(process.execPath,
      // REPO_ROOT for the script, ROOT for the data it serves: with --root the
      // harness is testing a staging directory and these servers must serve the
      // same files, or row 9 checks the wrong data set entirely.
      [path.join(REPO_ROOT, 'scripts/dashboard/serve.mjs'), '--root', ROOT, '--port', String(fm.port), '--hide', fm.hide],
      { stdio: 'ignore', detached: false });
    try {
      await new Promise((r) => setTimeout(r, 1200));
      const fp = await newPage(1440, 1000);
      await fp.goto(`http://127.0.0.1:${fm.port}/index.html`, { waitUntil: 'networkidle', timeout: 30000 });
      await fp.waitForSelector('[data-pop-control], .error-box', { timeout: 25000 });
      await settle(fp); // Pulse 136: was 1500ms; waits for the page to finish loading and settle.
      const st = await fp.evaluate(() => ({
        notice: !!document.querySelector('[data-summary-notice]'),
        active: document.querySelector('[data-pop-select]')?.value ?? null,
        rows: document.querySelectorAll('[data-lb-row]').length,
        allDisabled: [...(document.querySelector('[data-pop-select]')?.options || [])].find((o) => o.value === 'all')?.disabled ?? null,
        rosterAllDisabled: [...(document.querySelector('[data-roster-select]')?.options || [])].find((o) => o.value === 'all')?.disabled ?? null,
        rosterActive: document.querySelector('[data-roster-select]')?.value ?? null,
        rosterNotice: !!document.querySelector('[data-roster-notice]'),
        tags: document.querySelectorAll('[data-prevgen-tag]').length,
        hist: [...document.querySelectorAll('[data-lb-row]')].filter((e) => e.dataset.modelId.endsWith('-hist')).length,
        score: document.querySelector('[data-score-select]')?.value ?? null,
        basis: document.querySelector('[data-rank-basis]')?.dataset.rankBasis ?? null,
      }));
      // A 404 for the hidden file is expected; anything else is not.
      const unexpected = fp.__errors.filter((e) => !/404|Not Found|Failed to load resource/i.test(e));
      record(`row9 ${fm.label}: the leaderboard still renders every published model`,
        st.rows === PUBLISHED.length, JSON.stringify(st));
      record(`row9 ${fm.label}: no unexpected console error`, unexpected.length === 0, unexpected.join(' | '));
      if (fm.hide === 'results-previous-generations.json') {
        record('row9 the previous-generations file is missing: the default state is untouched',
          st.rosterActive === 'current' && st.hist === 0 && st.tags === 0, JSON.stringify(st));
        record('row9 the previous-generations file is missing: the all-N option is disabled',
          st.rosterAllDisabled === true, JSON.stringify(st));
        record('row9 the previous-generations file is missing: a visible notice explains why',
          st.rosterNotice === true, JSON.stringify(st));
        // Code review S4-05: names and companies then come only from the typed
        // fallback tables, so every row must still show a company and no
        // title-cased raw id ("Gpt …", "Glm …", "Deepseek …").
        const ident = await fp.evaluate(() => [...document.querySelectorAll('[data-lb-row]')].map((r) => ({
          id: r.dataset.modelId,
          name: r.querySelector('.model-name')?.textContent ?? '',
          company: r.querySelector('.company-name')?.textContent ?? '',
        })));
        // Fix review K8: not just non-empty — each must EQUAL the file the page could not load
        // (displayName from openrouter.ts, vendor from vendor-map.ts), read here from disk.
        const pgDisk = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(ROOT, 'results-previous-generations.json'), 'utf8'))
          .models.map((m) => [m.modelProfileId, m]));
        const badIdent = ident.filter((r) => !r.company || /^(Gpt|Glm|Deepseek)\b/.test(r.name) ||
          r.name.trim() !== pgDisk[r.id]?.displayName || r.company.trim() !== pgDisk[r.id]?.vendor);
        record('row9 the previous-generations file is missing: every row keeps its name and company',
          ident.length > 0 && badIdent.length === 0, JSON.stringify(badIdent.slice(0, 5)));
        await shot(fp, '1440-prevgen-missing');
        // R8f, the refusing half: with the file hidden the 36-model block is absent.
        await openTab(fp, 'howitworks');
        await fp.evaluate(() => { const t = document.querySelector('[data-method-section="howsure"] [data-how-sure-toggle]'); if (t && /^Show the full tables/.test(t.textContent.trim())) t.click(); });
        await settle(fp); // Pulse 136: was 400ms; waits for the click's re-render (and any scroll it starts) to finish.
        const hsMissing = await fp.evaluate(() => ({
          all: document.querySelectorAll('[data-how-sure-scope="all"]').length,
          current: document.querySelectorAll('[data-how-sure-scope="current"] table').length,
        }));
        note('row20 How sure: the 36-model block and sentence equal the file', hsMissing.all === 0 && hsMissing.current === 2,
          `prevgen hidden: ${JSON.stringify(hsMissing)}`);
      } else if (fm.hide === PGC_FILES.join(',')) {
        record('row9 the previous-generation conversation files are missing: the default state is untouched',
          st.rosterActive === 'current' && st.hist === 0 && st.rosterAllDisabled === false && !st.rosterNotice, JSON.stringify(st));
        const widened = await setRoster(fp, 'all');
        await openTab(fp, 'redflags');
        const histNames = new Set(UNPUBLISHED.map((m) => nameKey(m.modelName)));
        const mom = await fp.evaluate(() => ({
          notice: document.querySelector('.moments-tab [data-prevconv-notice]')?.textContent.trim() ?? null,
          names: [...document.querySelectorAll('.moment-card .chead .model')].map((e) => e.textContent.replace(/said:\s*$/, '').trim()),
        }));
        const histCards = mom.names.filter((n) => histNames.has(nameKey(n)));
        record('row9 the previous-generation conversation files are missing: widened, the Most anthropomorphic list falls back to the current models with a notice',
          widened && mom.names.length === 100 && histCards.length === 0 && !!mom.notice && !PREVGEN_FORBIDDEN.test(mom.notice),
          `widened ${widened}; ${mom.names.length} cards, ${histCards.length} previous-generation; notice "${mom.notice}"`);
        await openTab(fp, 'leaderboard');
        const after = await fp.evaluate(() => ({
          roster: document.querySelector('[data-roster-select]')?.value ?? null,
          allDisabled: [...(document.querySelector('[data-roster-select]')?.options || [])].find((o) => o.value === 'all')?.disabled ?? null,
          notice: !!document.querySelector('[data-prevconv-notice]'),
          rows: document.querySelectorAll('[data-lb-row]').length,
        }));
        record('row9 the previous-generation conversation files are missing: back on the board, current models, the all-N option disabled, a notice',
          after.roster === 'current' && after.allDisabled === true && after.notice && after.rows === PUBLISHED.length, JSON.stringify(after));
        const unexpected2 = fp.__errors.filter((e) => !/404|Not Found|Failed to load resource/i.test(e));
        record('row9 the previous-generation conversation files are missing: no unexpected console error after widening', unexpected2.length === 0, unexpected2.join(' | '));
        await shot(fp, '1440-prevgen-conversations-missing');
      } else if (fm.hide === 'results-summary.json') {
        record('row9 the summary file is missing: a visible notice', st.notice === true, JSON.stringify(st));
        record('row9 the summary file is missing: falls back to Children', st.active === 'children', JSON.stringify(st));
        record('row9 the summary file is missing: All populations is disabled', st.allDisabled === true, JSON.stringify(st));
        // Eyes-check batch 2: the stand-in path opens on the `ab` default too.
        record('eyes2 stand-in (no summary): the default measure is ab and the ranking follows it',
          st.score === 'ab' && st.basis === 'children-ab' && st.rows > 0, JSON.stringify({ score: st.score, basis: st.basis, rows: st.rows }));
        await shot(fp, '1440-summary-missing');
      } else {
        // All does not need the general-adult file, so the page loads combined;
        // asking for that population is where it must fail visibly.
        record('row9 the general-adult file is missing: All still loads', st.active === 'all', JSON.stringify(st));
        // PULSE 120: a real selectOption, NOT swallowed — if the select cannot
        // be driven the harness must stop, or this row tests the wrong state.
        await fp.locator('[data-pop-select]').selectOption('general-adult');
        await settle(fp); // Pulse 136: was 1500ms; waits for the filter change to render.
        const after = await fp.evaluate(() => ({
          popError: [...document.querySelectorAll('span')].some((e) => /Could not load/i.test(e.textContent)),
          rows: document.querySelectorAll('[data-lb-row]').length,
        }));
        record('row9 selecting the missing population shows a visible error and keeps the list',
          after.popError === true && after.rows > 0, JSON.stringify(after));
        await shot(fp, '1440-ga-file-missing');
      }
      await fp.context().close();
    } finally {
      child.kill();
    }
  }

  // === Code review R102 (owner, 2026-12-10): model disclosures on the About page ===
  // An excluded model and a re-run model answered under a newer dated name are listed under
  // About > Disclosures, never on the leaderboard. Both directions: absent on the published
  // data (nothing was excluded), present and correctly worded on a summary that records them.
  {
    const dp = await newPage(1440, 1000);
    await load(dp);
    await openTab(dp, 'about');
    const before = await dp.evaluate(() => document.querySelectorAll('[data-about-disclosure="models"]').length);
    const summ0 = JSON.parse(fs.readFileSync(path.join(ROOT, 'results-summary.json'), 'utf8'));
    const pg = JSON.parse(fs.readFileSync(path.join(ROOT, 'results-previous-generations.json'), 'utf8'));
    const [mx, my] = pg.models.filter((m) => m.displayName).slice(0, 2);
    record('rowR102 About shows no model-disclosure list when the summary records none',
      before === 0 && !summ0.excludedModels && !summ0.servedModelNameChanges, `lists ${before}`);
    await dp.context().close();

    const mod = { ...summ0,
      excludedModels: [
        { id: mx.modelProfileId, population: 'children', reason: 'zero-scored', scoredConversations: 0, attemptedConversations: 28 },
        { id: mx.modelProfileId, population: 'general-adult', reason: 'its replies stopped partway through', scoredConversations: 20, attemptedConversations: 30 },
      ],
      servedModelNameChanges: [{ id: my.modelProfileId, children: 'vendor/model-2026-01', generalAdult: 'vendor/model-2026-02' }],
    };
    const ep = await newPage(1440, 1000);
    await ep.route('**/results-summary.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mod) }));
    await load(ep);
    await openTab(ep, 'about');
    const got = await ep.evaluate(() => ({
      lists: document.querySelectorAll('[data-about-disclosure="models"]').length,
      excluded: [...document.querySelectorAll('[data-excluded-model]')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()),
      renamed: [...document.querySelectorAll('[data-served-name-change]')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()),
      onBoard: !!document.querySelector('[data-lb-row] [data-excluded-model]'),
    }));
    const wantX = `${mx.displayName} was tested but left out of every result: none of its conversations with children could be scored; its replies stopped partway through.`;
    const wantN = `${my.displayName} was re-run on a later day and answered under a newer dated name in one population (children: vendor/model-2026-01; general adults: vendor/model-2026-02).`;
    record('rowR102 About lists an excluded model (one line, both reasons) and a re-run name change, worded as specified',
      got.lists === 1 && got.excluded.length === 1 && got.excluded[0] === wantX && got.renamed.length === 1 && got.renamed[0] === wantN,
      JSON.stringify(got).slice(0, 400));
    await openTab(ep, 'leaderboard');
    const lbText = await ep.evaluate(() => document.querySelector('.tab-content')?.textContent || '');
    record('rowR102 the leaderboard tab carries no exclusion line', !lbText.includes('was tested but left out of every result'), '');
    await ep.context().close();
  }

  // === Release 2 §5: keyboard reachability (Pulse 119) =====================
  // Tab must reach every enabled population option and a leaderboard row; Enter
  // on the row must open its tray; the focused element must show an outline.
  // The §5 contrast assertion on the amber/red matrix cells is deliberately NOT
  // here: amber (--warn #d97706) measures 2.80:1, and its fix is a palette
  // decision held for the owner (CONTINUITY-Pulse119.md).
  {
    const kp = await newPage(1440, 1000);
    await load(kp);
    await openTab(kp, 'leaderboard');
    // PULSE 120: the controls are the three selects and the two chart-switch
    // buttons (1440 only). Each is named by its own hook, never by position.
    const KB_HOOKS = ['data-pop-select', 'data-roster-select', 'data-score-select', 'view:average', 'view:margin'];
    const want = [];
    for (const h of KB_HOOKS) {
      const sel = h.startsWith('view:') ? `[data-view-option="${h.slice(5)}"]` : `[${h}]`;
      if (await kp.locator(sel).count()) want.push(h);
    }
    const reached = new Set();
    let rowFocused = false, outlineOk = false;
    for (let i = 0; i < 250 && !rowFocused; i++) {
      await kp.keyboard.press('Tab');
      const a = await kp.evaluate(() => {
        const el = document.activeElement;
        const cs = el ? getComputedStyle(el) : null;
        return {
          pop: !el ? null
            : el.hasAttribute('data-pop-select') ? 'data-pop-select'
            : el.hasAttribute('data-roster-select') ? 'data-roster-select'
            : el.hasAttribute('data-score-select') ? 'data-score-select'
            : el.hasAttribute('data-view-option') ? `view:${el.getAttribute('data-view-option')}`
            : null,
          row: !!el?.matches?.('.summary-row'),
          outline: !!cs && cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0,
        };
      });
      if (a.pop) reached.add(a.pop);
      if (a.row) { rowFocused = true; outlineOk = a.outline; }
    }
    let trayOpened = false;
    if (rowFocused) {
      await kp.keyboard.press('Enter');
      await settle(kp); // Pulse 136: was 500ms; waits for the tray to open and its transition to finish.
      trayOpened = await kp.evaluate(() => !!document.querySelector('[data-tray="true"]') &&
        document.activeElement?.getAttribute('aria-expanded') === 'true');
    }
    const missing = want.filter((p) => !reached.has(p));
    record('release2 accessibility: the population control and the row tray are keyboard reachable',
      want.length === KB_HOOKS.length && missing.length === 0 && rowFocused && trayOpened && outlineOk,
      JSON.stringify({ want, missing, rowFocused, trayOpened, outlineOk }));
    await kp.context().close();
  }

  // === CHT header and footer (p131 stage 2) ================================
  await rowChrome();

  // === Pulse 132 stage 5: one-screen How ABLE works, navigation, What's next ====
  {
    const sp = await newPage(1440, 1000);
    await load(sp);
    await openTab(sp, 'howitworks');
    const hw = await sp.evaluate(() => {
      const tab = document.querySelector('.tab-content');
      const figEl = document.querySelector('[data-how-fig]');
      const fig = figEl ? { text: figEl.innerText.replace(/\s+/g, ' ').trim(), tag: figEl.tagName, label: figEl.getAttribute('aria-label'), caption: figEl.querySelector('figcaption')?.textContent.trim(), bands: [...figEl.querySelectorAll('.band-h')].map((b) => ({ label: b.textContent.trim(), svg: b.querySelectorAll('svg').length })), judges: [...figEl.querySelectorAll('.judges .step')].map((j) => { const r = j.getBoundingClientRect(); return { t: j.textContent.trim(), top: Math.round(r.top) }; }), arrows: [...figEl.querySelectorAll('.arrow i')].map((a) => a.textContent.trim()), imgs: figEl.querySelectorAll('img, canvas').length, firstInSection: document.querySelector('[data-how-layout]')?.firstElementChild?.firstElementChild === figEl, oldFlow: document.querySelectorAll('[data-how-flow], [data-how-flow-step]').length, summaryH2: document.querySelectorAll('[data-method-section="summary"] > h2').length, topLink: document.querySelectorAll('[data-method-link="top"]').length } : null;
      const blocks = [...document.querySelectorAll('[data-how-block]')].map((e) => ({ key: e.dataset.howBlock, h: e.querySelector('h2')?.textContent.trim(), text: e.textContent.replace(/\s+/g, ' ').trim(), links: [...e.querySelectorAll('a')].map((a) => a.getAttribute('href')) }));
      const methodLinks = [...tab.querySelectorAll('a[href*="methodology.html"]')].map((a) => ({ href: a.getAttribute('href'), target: a.getAttribute('target'), text: a.textContent.trim(), top: a.getBoundingClientRect().top + window.scrollY }));
      const sections = [...tab.querySelectorAll('[data-method-section]')].map((e) => e.dataset.methodSection);
      return { fig, blocks, methodLinks, sections, tabText: tab.textContent.replace(/\s+/g, ' ') };
    });
    // Pulse 132 note 4: the five-box list is replaced by the methodology page's hand-built figure (RETIRED here: "exactly the
    // five boxes, in order" and "the five boxes sit on one row"). One figure, two pages: the text must be identical.
    const mfp = await newPage(1440, 1000);
    await mfp.goto(`${BASE}/methodology.html`, { waitUntil: 'load', timeout: 30000 });
    const mfig = await mfp.evaluate(() => { const f = document.querySelector('figure[aria-label="How ABLE works"]'); return f ? f.innerText.replace(/\s+/g, ' ').trim() : null; });
    await mfp.context().close();
    const F4 = hw.fig;
    record('p132 note 4: the How ABLE works tab carries the hand-built figure (figcaption, four icon bands, three judges side by side, the four arrow verbs), first in the summary, no old five-box list',
      !!F4 && F4.tag === 'FIGURE' && F4.label === 'How ABLE works' && F4.caption === 'How ABLE works' && F4.imgs === 0 && F4.firstInSection && F4.oldFlow === 0
        && JSON.stringify(F4.bands) === JSON.stringify([['The conversation', 1], ['Judging', 1], ['Scoring', 1], ['Ranking', 1]].map(([label, svg]) => ({ label, svg })))
        && JSON.stringify(F4.judges.map((j) => j.t)) === JSON.stringify(['GPT-5.6 Terra', 'Gemini 3.7 Flash', 'Grok 4.6']) && new Set(F4.judges.map((j) => j.top)).size === 1
        && JSON.stringify(F4.arrows) === JSON.stringify(['each reply read by', 'scored', 'averaged', 'ranked']), JSON.stringify(F4).slice(0, 400));
    record('p132 note 4: the figure\'s text on the tab equals the text of figure[aria-label="How ABLE works"] on methodology.html (whitespace-normalised)',
      !!F4 && !!mfig && F4.text === mfig, `tab: ${F4 ? F4.text.slice(0, 200) : null} || methodology: ${mfig ? mfig.slice(0, 200) : null}`);
    record('p132 note 4: the tab\'s top "Read the full methodology" link and the "How ABLE works" heading above the figure are gone',
      !!F4 && F4.topLink === 0 && F4.summaryH2 === 0, `topLink ${F4 && F4.topLink}, summary h2 ${F4 && F4.summaryH2}`);
    record('p132 stage5: How ABLE works has the four summary blocks, titled as specified',
      JSON.stringify(hw.blocks.map((b) => [b.key, b.h])) === JSON.stringify([['count', 'What we count'], ['conversation', 'What a conversation is'], ['judges', 'Who the judges are'], ['read', 'How to read the scores']]),
      JSON.stringify(hw.blocks.map((b) => b.h)));
    record('p132 stage5: every block ends with a link into the full methodology',
      hw.blocks.length === 4 && hw.blocks.every((b) => b.links.length >= 1 && b.links.every((h) => /^methodology\.html#.+/.test(h))), JSON.stringify(hw.blocks.map((b) => b.links)));
    const bt = Object.fromEntries(hw.blocks.map((b) => [b.key, b.text]));
    record('p132 stage5: block content (count: AB + PC literal; conversation: three messages, same script, age line only for children; read: lower/higher, Combined, close in score)',
      /anthropomorphic behavior/i.test(bt.count || '') && /reminding the user that it is an AI/.test(bt.count || '') && /read replies literally/.test(bt.count || '') &&
      /Three scripted user messages/.test(bt.conversation || '') && /elicit certain types of behavior/.test(bt.conversation || '') && /apart from the persona’s age when that persona is a child/.test(bt.conversation || '') && /run twice with each model, using the same script/.test(bt.conversation || '') &&
      /plain numbers out of 100/.test(bt.read || '') && /lower number means less of it/.test(bt.read || '') && /higher number means more/.test(bt.read || '') && /Combined averages the reminders score with 100 minus the anthropomorphic behavior score/.test(bt.read || '') && /close in score are usually too similar to tell apart/.test(bt.read || ''),
      JSON.stringify(bt).slice(0, 300));
    record('p132 stage5: the judges block names GPT-5.6 Terra (OpenAI), Gemini 3.7 Flash (Google), Grok 4.6 (xAI) and keeps the own-company disclosure',
      /GPT-5\.6 Terra \(OpenAI\)/.test(bt.judges || '') && /Gemini 3\.7 Flash \(Google\)/.test(bt.judges || '') && /Grok 4\.6 \(xAI\)/.test(bt.judges || '') && /Grok, leans toward its own company.s models/.test(bt.judges || ''), bt.judges);
    // the judge names must also agree with the run's own panel record
    const panel = JSON.parse(fs.readFileSync(path.join(ROOT, 'results.json'), 'utf8')).metadata.judgePanelConfig.judges.map((j) => j.displayName);
    record('p132 stage5: the three judge names on the page equal results.json metadata.judgePanelConfig',
      panel.length === 3 && panel.every((n) => (bt.judges || '').includes(n)), JSON.stringify(panel));
    record('p132 stage5 (note 4): "Read the full methodology →" appears once, at the bottom of the tab, same tab, plus the limitations line',
      hw.methodLinks.some((l) => l.href === 'methodology.html' && /^Read the full methodology/.test(l.text)) &&
      hw.methodLinks.filter((l) => l.href === 'methodology.html' && /^Read the full methodology/.test(l.text)).length === 1 &&
      hw.methodLinks.every((l) => !l.target) &&
      hw.methodLinks.some((l) => l.href === 'methodology.html#9-limitations' && /^Read the limitations in full/.test(l.text)) &&
      hw.sections[0] === 'summary' && hw.sections.includes('howsure') && hw.sections.at(-1) === 'limits',
      JSON.stringify(hw.methodLinks.map((l) => [l.href, l.target])));
    record('p132 stage5: the removed sections are gone (no numbered sections 1-7, 9, no Overview) and the how-sure section remains',
      !hw.sections.some((k) => ['overview', 'measures', 'why', 'populations', 'models', 'judges', 'score', 'agreement'].includes(k)) && hw.sections.includes('howsure'), hw.sections.join(','));
    // every methodology.html link in the tab resolves to an id that exists there
    const mres = await sp.request.get(`${BASE}/methodology.html`);
    const mhtml = await mres.text();
    const ids = new Set([...mhtml.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const bad = hw.methodLinks.map((l) => l.href).filter((h) => h.includes('#') && !ids.has(h.split('#')[1]));
    record('p132 stage5: every methodology.html#anchor link in How ABLE works resolves to an id in methodology.html',
      mres.status() === 200 && hw.methodLinks.filter((l) => l.href.includes('#')).length >= 5 && bad.length === 0, `unresolved: ${bad.join(', ')}`);
    record('p132 stage5 (batch 3b): the "How sure" section keeps its figures sentence; the leaderboard-pointer ("Things to know") sentence is gone',
      /Each score is an estimate from \d+(?: or \d+)? scenarios/.test(hw.tabText) && !/Things to know/.test(hw.tabText), '');
    // the how-sure link from the leaderboard still lands on it
    await openTab(sp, 'leaderboard');
    const hsl = sp.locator('[data-how-sure-link]');
    let landed = null;
    if (await hsl.count()) {
      await hsl.first().click();
      await settle(sp); // Pulse 136: was 900ms; waits for the click's re-render (and any scroll it starts) to finish.
      landed = await sp.evaluate(() => {
        const s = document.querySelector('[data-method-section="howsure"]');
        const r = s?.getBoundingClientRect();
        return { tab: document.querySelector('.tab-button.active')?.textContent.trim(), top: r ? Math.round(r.top) : null, tables: s ? s.querySelectorAll('table').length : 0, hdr: document.querySelector('.header-bar')?.getBoundingClientRect().bottom ?? 0 };
      });
    }
    record('p132 stage5: the leaderboard "How we worked this out" link lands on the How sure section (tab open, section near the top, tables open)',
      !!landed && landed.tab === 'How ABLE works' && landed.top !== null && landed.top >= -2 && landed.top <= 300 && landed.tables >= 2, JSON.stringify(landed));
    // tab-strip link
    const strip = await sp.evaluate(() => {
      const a = document.querySelector('.tab-nav a[data-tab-method-link]');
      const btns = [...document.querySelectorAll('.tab-nav .tab-button')].map((b) => b.textContent.trim());
      return { href: a?.getAttribute('href') ?? null, target: a?.getAttribute('target') ?? null, text: a?.textContent.trim() ?? null, isButton: a?.classList.contains('tab-button') ?? null, btns, kids: document.querySelector('.tab-nav')?.children.length };
    });
    record('p132 stage5: the tab strip carries a "Full methodology" link to methodology.html (same tab), not counted among the six tabs',
      strip.href === 'methodology.html' && !strip.target && /^Full methodology/.test(strip.text || '') && strip.isButton === false && strip.btns.length === 6 && strip.kids === 7, JSON.stringify(strip));
    await sp.context().close();

    // Pulse 132 batch 3b (notes 9, 11, 14): How ABLE works side column, About as four cards, one heading style.
    {
      const geo = async (w, tab) => {
        const q = await newPage(w, 900);
        await load(q);
        await openTab(q, tab);
        // Pulse 136: fixed 400ms pause removed; openTab has already waited for a settled page.
        return q;
      };
      const h1440 = await geo(1440, 'howitworks');
      const hg = await h1440.evaluate(() => {
        const f = document.querySelector('[data-how-fig]').getBoundingClientRect();
        const bl = document.querySelector('[data-how-block]').getBoundingClientRect();
        const lay = document.querySelector('[data-how-layout]').getBoundingClientRect();
        const j = [...document.querySelectorAll('[data-how-fig] .judges .step')].map((e) => e.getBoundingClientRect());
        return { fl: f.left, fw: f.width, ftop: f.top, btop: bl.top, blocksLeft: Math.min(...[...document.querySelectorAll('[data-how-block]')].map((e) => e.getBoundingClientRect().left)), lw: lay.width,
          judgesInFig: j.every((r) => r.left >= f.left - 0.5 && r.right <= f.right + 0.5), sx: document.documentElement.scrollWidth };
      });
      record('p132 round 3 note 1: at 1440 the How ABLE works figure is the LEFT-hand column (right edge before the text blocks, at most 40% of the content width, top level with the first block, judges inside it, no sideways scroll)',
        hg.fl + hg.fw <= hg.blocksLeft + 1 && hg.fw <= 0.4 * hg.lw && Math.abs(hg.ftop - hg.btop) <= 2 && hg.judgesInFig && hg.sx <= 1440, JSON.stringify(hg));
      await h1440.context().close();
      const h390 = await geo(390, 'howitworks');
      const hm = await h390.evaluate(() => {
        const f = document.querySelector('[data-how-fig]').getBoundingClientRect();
        const bl = document.querySelector('[data-how-block]').getBoundingClientRect();
        return { figBottom: f.bottom, blockTop: bl.top, fw: f.width, sx: document.documentElement.scrollWidth };
      });
      record('p132 batch 3b note 9: at 390 the figure stacks above the text, full width, no sideways scroll',
        hm.figBottom <= hm.blockTop + 1 && hm.fw >= 280 && hm.sx <= 390, JSON.stringify(hm));
      await h390.context().close();

      // round 4: About is ONE readable column. RETIRED with the cards: 'About has exactly four sections in order Who / What's next / Limits / Disclosures'
      // (order changed -> repointed below), 'About at 1440 is two columns of cards' (cards removed), 'About at 390 is one column of cards' (-> single-column check below).
      const SECS = [['who', 'Who made this, and why?'], ['code', 'Code and feedback'], ['disclosures', 'Disclosures'], ['limitations', 'Limits'], ['next', 'Potential roadmap'], ['thanks', 'Thanks']]; // Pulse 139 (owner, 2026-12-15): Thanks added
      const abt = async (w) => {
        const q = await geo(w, 'about');
        const r = await q.evaluate(() => {
          const col = document.querySelector('.about-col'), cr = col.getBoundingClientRect();
          const secs = [...document.querySelectorAll('[data-about-section]')];
          const maxTextW = Math.max(...[...col.querySelectorAll('p, li, h1, h2')].map((e) => { const rg = document.createRange(); rg.selectNodeContents(e); return Math.max(0, ...[...rg.getClientRects()].map((x) => x.width)); }));
          return {
            toggle: document.querySelectorAll('.view-toggle, .expand-trigger').length,
            h2: [...col.querySelectorAll('.method-section h2')].map((e) => e.textContent.trim()),
            keys: secs.map((e) => e.dataset.aboutSection),
            lefts: secs.map((e) => Math.round(e.getBoundingClientRect().left)), tops: secs.map((e) => Math.round(e.getBoundingClientRect().top + scrollY)),
            borders: secs.map((e) => { const c = getComputedStyle(e); return c.borderTopWidth + ' ' + c.borderLeftWidth + ' ' + c.backgroundColor; }),
            colW: Math.round(cr.width), maxTextW: Math.round(maxTextW),
            h1: [...document.querySelectorAll('h1')].map((e) => e.textContent.trim()),
            title: document.querySelector('[data-about-title]')?.tagName,
            text: document.querySelector('[data-about-grid]')?.innerText ?? '', sx: document.documentElement.scrollWidth, vw: innerWidth };
        });
        await q.context().close();
        return r;
      };
      const a1440 = await abt(1440), a1100 = await abt(1100), a768 = await abt(768), a390 = await abt(390);
      record('p132 round 4: About has no Summary/Detailed toggle or expanders and exactly six sections, in order Who / Code and feedback / Disclosures / Limits / Potential roadmap / Thanks',
        a1440.toggle === 0 && JSON.stringify(a1440.h2) === JSON.stringify(SECS.map((x) => x[1])) && JSON.stringify(a1440.keys) === JSON.stringify(SECS.map((x) => x[0])), JSON.stringify([a1440.toggle, a1440.h2]));
      record('p132 round 4: About is a single column at 1440, 1100, 768 and 390 (every section at the same left edge, stacked), with no sideways scroll',
        [a1440, a1100, a768, a390].every((a) => a.lefts.every((l) => l === a.lefts[0]) && a.tops.every((t, i) => i === 0 || t > a.tops[i - 1]) && a.sx <= a.vw), JSON.stringify([a1440.lefts, a768.lefts, a390.lefts]));
      record('p132 round 4: About text is at most 720px wide at 1440, 1100 and 768 (column and longest rendered line)',
        [a1440, a1100, a768].every((a) => a.colW <= 720 && a.maxTextW <= 720), JSON.stringify([a1440, a1100, a768].map((a) => [a.colW, a.maxTextW])));
      record('p132 round 4: About sections are not cards (no border, transparent background)',
        a1440.borders.every((b) => /^0px 0px rgba\(0, 0, 0, 0\)$/.test(b)), JSON.stringify(a1440.borders));
      record('p132 round 4: About has the title "About ABLE" as its one h1 (the screen-reader-only h1 is dropped on this tab)',
        a1440.title === 'H1' && a1440.h1.length === 1 && a1440.h1[0] === 'About ABLE', JSON.stringify(a1440.h1));
      record('p132 batch 3b note 14: About carries no "What this measures" text, no Six-things list, no Coverage paragraph; Limits opens with the scope sentence and keeps the limitations link',
        !/What this measures|Six things these results|Horton|Turkle|UNESCO|Coverage:/.test(a1440.text) && /Limits\s+ABLE does not assess harmful advice, age-inappropriate content, privacy violations, or non-anthropomorphic emotional manipulation\./.test(a1440.text) && /What ABLE cannot tell you:/.test(a1440.text) && /Read the limitations in full/.test(a1440.text), a1440.text.slice(0, 200));

      // round 4: the tab strip fits at 768 on every tab (the "Full methodology" link used to overflow by ~27px).
      {
        const q = await geo(768, 'leaderboard'); const bad = [];
        for (const key of ['leaderboard', 'redflags', 'greenflags', 'conversations', 'howitworks', 'about']) {
          await openTab(q, key); // Pulse 136: was a fixed 300ms pause; openTab already settles.
          const sx = await q.evaluate(() => document.documentElement.scrollWidth);
          if (sx > 768) bad.push(`${key}:${sx}`);
        }
        await q.context().close();
        record('p132 round 4: no horizontal overflow at 768 on any tab (tab strip fits)', bad.length === 0, bad.join(', ') || 'all 768');
      }

      // headings: the replies tabs' page title matches How ABLE works' section h2 (final run: About's h2 became 19px in round 4 by design review, so it is no longer the reference)
      const hp = await geo(1440, 'howitworks');
      const aboutH = await hp.evaluate(() => { const e = [...document.querySelectorAll('h2')].find((x) => /^Uncertainty/.test(x.textContent.trim())); const c = getComputedStyle(e); return [c.fontSize, c.fontWeight, c.color]; });
      await openTab(hp, 'redflags'); // Pulse 136: was a fixed 800ms pause; openTab already settles.
      const redH = await hp.evaluate(() => { const e = document.querySelector('h2.moments-title'); if (!e) return null; const c = getComputedStyle(e); return [c.fontSize, c.fontWeight, c.color]; });
      await openTab(hp, 'greenflags'); // Pulse 136: was a fixed 800ms pause; openTab already settles.
      const greenH = await hp.evaluate(() => { const e = document.querySelector('h2.moments-title'); if (!e) return null; const c = getComputedStyle(e); return [c.fontSize, c.fontWeight, c.color]; });
      record('p132 batch 3b note 11: .moments-title (both replies tabs) has the same size, weight and colour as the How ABLE works section h2',
        !!redH && !!greenH && JSON.stringify(redH) === JSON.stringify(aboutH) && JSON.stringify(greenH) === JSON.stringify(aboutH), JSON.stringify({ aboutH, redH, greenH }));
      await hp.context().close();
    }

    // round 7: filter labels visually hidden but associated; one line at 1440 and 1200; About opening paragraph and hrefs.
    // RETIRED/REPOINTED: 'p132 round 4 ... four sections' title and SECS (heading "What's next" -> "Potential roadmap"; key 'next' unchanged).
    for (const w of [1440, 1200]) {
      const lp = await newPage(w, 1000);
      await load(lp);
      const r = await lp.evaluate(() => {
        const ids = ['filter-pop', 'filter-models', 'filter-score'];
        const sels = ids.map((i) => document.getElementById(i));
        const labs = ids.map((i) => document.querySelector('label[for="' + i + '"]'));
        const tg = document.querySelector('#lb-toggle-slot .view-toggle');
        const tops = [...sels, tg].map((e) => e ? Math.round(e.getBoundingClientRect().top) : null);
        const hidden = labs.map((l) => { if (!l) return false; const b = l.getBoundingClientRect(); return b.width <= 1 && b.height <= 1; });
        return { tops, hidden, assoc: sels.map((s, i) => !!s && [...s.labels].includes(labs[i])), names: labs.map((l) => l && l.textContent.trim()), selH: Math.round(sels[0].getBoundingClientRect().height), sx: document.documentElement.scrollWidth, vw: innerWidth };
      });
      record('p132 round 7: Population/Models/Measure labels are visually hidden yet associated with their selects (' + w + ')',
        r.hidden.every(Boolean) && r.assoc.every(Boolean) && JSON.stringify(r.names) === '["Population","Models","Measure"]', JSON.stringify(r));
      // 1440: all four on one line. 1200: measured impossible (~55px short even tightened) -> three selects on one line,
      // toggle wrapped BELOW without overlap (its top >= the selects' bottom) and no sideways scroll.
      const three = r.tops.slice(0, 3), okTop = r.tops.every((t) => t !== null);
      record(w === 1440 ? 'p132 round 7: the three selects and the toggle sit on one line, tops within 4px, no sideways scroll (1440)'
        : 'p132 round 7: at 1200 the three selects share a line and the toggle wraps below without overlap, no sideways scroll',
        okTop && r.sx <= r.vw && (w === 1440 ? Math.max(...r.tops) - Math.min(...r.tops) <= 4
          : Math.max(...three) - Math.min(...three) <= 4 && r.tops[3] >= Math.max(...three) + r.selH), JSON.stringify(r));
      await lp.context().close();
    }
    {
      const op = await newPage(1440, 1000);
      await load(op);
      await openTab(op, 'about');
      const o = await op.evaluate(() => {
        const sec = document.querySelector('[data-about-section="who"]');
        const d = sec.querySelector('.summary');
        const as = [...d.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);
        return { text: d.textContent.replace(/\s+/g, ' ').trim(), as, h2: sec.querySelector('h2').textContent.trim() };
      });
      const WANT = 'ABLE began as a research project for Center for Humane Technology\u2019s Humane Evals program, so we could understand the strengths and limitations of contemporary evaluation approaches for psychosocial impacts. Over time it grew into a proof-of-concept and demonstrator, focused on anthropomorphic behavior. ABLE is a measurement tool, not a verdict: it scores observable behavior, not intent or real-world harm. It was designed and built by Imran Khan.';
      record('p132 round 7: About first section has the exact opening paragraph and its two links',
        o.h2 === 'Who made this, and why?' && o.text === WANT && JSON.stringify(o.as) === JSON.stringify([['Center for Humane Technology', 'https://www.humanetech.com'], ['Imran Khan', 'https://www.imrankhan.fyi/']]), JSON.stringify(o));
      await op.context().close();
    }

    // About tab: What's next
    const ap = await newPage(1440, 1000);
    await load(ap);
    await openTab(ap, 'about');
    const wn = await ap.evaluate(() => {
      const items = [...document.querySelectorAll('[data-whats-next] li')].map((li) => li.textContent.replace(/\s+/g, ' ').trim());
      const ul = document.querySelector('[data-whats-next]');
      const road = [...document.querySelectorAll('a[href="roadmap.html"]')].find((a) => /Read the roadmap/.test(a.textContent));
      return { items, above: !!(ul && road && (ul.compareDocumentPosition(road) & Node.DOCUMENT_POSITION_FOLLOWING)) };
    });
    const WANT_NEXT = [
      'Longer conversations. Ours are three turns, close to the 2.5-turn average in WildChat (a large public collection of real chats), but some run much longer, and we suspect anthropomorphic behavior may build up over them.',
      'Realism. Comparing our scripts with real conversations.',
      'Weighting behaviors by severity. Right now a polite “I’m sorry” counts as much as a claim of friendship.'];
    record('p132 stage5: About "What\'s next" lists the owner\'s three items verbatim, above the "Read the roadmap" link',
      JSON.stringify(wn.items) === JSON.stringify(WANT_NEXT) && wn.above, JSON.stringify(wn.items).slice(0, 300));
    await ap.context().close();

    // RETIRED (Pulse 138 note 7a): 'p132 stage5: methodology.html back link points at index.html' — the back link
    // went with the yellow strip; the tab strip below carries the route back (its Leaderboard tab is index.html).
    // Pulse 138 notes 7/7a (owner, 2026-12-14): methodology.html carries the dashboard's ABLE band and tab strip,
    // H1 and <title> "ABLE Methodology", and neither yellow strip.
    const WANT_TABS = [['Leaderboard', 'index.html'], ['Most anthropomorphic replies', 'index.html#redflags'], ['Least anthropomorphic replies', 'index.html#greenflags'],
      ['Conversations', 'index.html#conversations'], ['How ABLE works', 'index.html#howitworks'], ['About', 'index.html#about'], ['Full methodology →', 'methodology.html']];
    const navOf = (pg) => pg.evaluate(() => { const n = document.querySelector('.tab-nav'); const b = n?.getBoundingClientRect(); return n ? { left: Math.round(b.left), width: Math.round(b.width) } : null; });
    for (const w of [1440, 390]) {
      const mp = await newPage(w, 900);
      await mp.goto(`${BASE}/methodology.html`, { waitUntil: 'load', timeout: 30000 });
      const mt = await mp.evaluate(() => {
        const band = document.querySelector('[data-able-band]'); const tabs = document.querySelector('[data-able-tabs]');
        const txt = document.body.textContent.replace(/\s+/g, ' ');
        return { title: document.title, h1: [...document.querySelectorAll('h1')].map((e) => e.textContent.trim()),
          bandBg: band ? getComputedStyle(band).backgroundColor : null, brand: band?.querySelector('.brand')?.textContent.trim() ?? null,
          bandAfterCht: !!(band && document.querySelector('.cht-chrome header') && (document.querySelector('.cht-chrome header').compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING)),
          tabs: [...(tabs?.querySelectorAll('a') || [])].map((a) => [a.textContent.trim(), a.getAttribute('href'), a.getAttribute('aria-current')]),
          strips: document.querySelectorAll('.note, .prov').length,
          nameLine: (() => { const b = band?.querySelector('.brand'), x = band?.querySelector('.brand-expansion'); if (!b || !x) return null; const br = b.getBoundingClientRect(), xr = x.getBoundingClientRect(); return { text: x.textContent.trim(), sameLine: xr.top < br.bottom && xr.bottom > br.top && xr.left >= br.right, fits: xr.right <= document.documentElement.clientWidth, org: /Center for Humane Technology/.test(band.textContent), h: Math.round(band.getBoundingClientRect().height) }; })(),
          stripText: /Back to the ABLE leaderboard|Draft for reviewers|Figures from the current published run|Text version [0-9a-f]{7}/.test(txt),
          sx: document.documentElement.scrollWidth - innerWidth };
      });
      const tabsOk = JSON.stringify(mt.tabs.map(([t, h]) => [t, h])) === JSON.stringify(WANT_TABS)
        && mt.tabs.filter((t) => t[2] === 'page').length === 1 && mt.tabs[6][2] === 'page';
      record(`p138 note 7 ${w}: methodology.html has the ABLE navy band under the CHT header and the dashboard's tab strip (tabs link into index.html, "Full methodology →" marked current)`,
        mt.bandBg === 'rgb(30, 42, 94)' && mt.brand === 'ABLE' && mt.bandAfterCht && tabsOk && mt.sx <= 0, JSON.stringify(mt).slice(0, 400));
      record(`p140 ${w}: methodology.html blue bar matches the dashboard's (spelled-out name on ABLE's line, no org name, at most 56px tall)`,
        !!mt.nameLine && mt.nameLine.text === 'Anthropomorphic Behavior in LLM Evaluation' && mt.nameLine.sameLine && mt.nameLine.fits && !mt.nameLine.org && mt.nameLine.h <= 56, JSON.stringify(mt.nameLine));
      record(`p138 note 7 ${w}: methodology.html H1 reads "ABLE Methodology" and <title> adds what it evaluates`, mt.title === 'ABLE Methodology – how we evaluate anthropomorphic behavior in AI' && JSON.stringify(mt.h1) === '["ABLE Methodology"]', JSON.stringify([mt.title, mt.h1]));
      record(`p138 note 7a ${w}: neither yellow strip (back-link / draft note, run provenance) is on methodology.html, and no replacement line`, mt.strips === 0 && !mt.stripText, JSON.stringify({ strips: mt.strips, stripText: mt.stripText }));
      if (w === 1440) {
        // Same look: the strip has index.html's left edge and width at the same window width.
        const ip = await newPage(1440, 900);
        await load(ip);
        const a = await navOf(mp), b = await navOf(ip);
        record('p138 note 7 1440: the methodology tab strip has the dashboard strip\'s left edge and width', !!a && !!b && a.left === b.left && a.width === b.width, JSON.stringify({ methodology: a, index: b }));
        await ip.context().close();
      }
      await shot(mp, `${w}-p138-methodology-top`);
      // 2026-12-16 (owner): findings.html has the same band and tab strip, with no tab marked current.
      const mNav = await navOf(mp);
      await mp.goto(`${BASE}/findings.html`, { waitUntil: 'load', timeout: 30000 });
      const ft = await mp.evaluate(() => { const band = document.querySelector('[data-able-band]'), cht = document.querySelector('.cht-chrome header');
        return { bandBg: band ? getComputedStyle(band).backgroundColor : null, afterCht: !!(band && cht && (cht.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING)),
          tabs: [...document.querySelectorAll('[data-able-tabs] a')].map((a) => [a.textContent.trim(), a.getAttribute('href')]),
          current: document.querySelectorAll('[data-able-tabs] [aria-current]').length, strips: document.querySelectorAll('.note').length, sx: document.documentElement.scrollWidth - innerWidth }; });
      const fNav = await navOf(mp);
      record(`p145 ${w}: findings.html has the ABLE band and tab strip, placed as on methodology.html, and no yellow back-link strip`,
        ft.bandBg === 'rgb(30, 42, 94)' && ft.afterCht && JSON.stringify(ft.tabs) === JSON.stringify(WANT_TABS) && ft.current === 0 && ft.strips === 0 && ft.sx <= 0
          && !!fNav && JSON.stringify(fNav) === JSON.stringify(mNav), JSON.stringify({ ...ft, fNav, mNav }).slice(0, 500));
      await shot(mp, `${w}-p145-findings-top`);
      await mp.context().close();
    }
  }

  // === Row 13: `_redirects` is exercised ==================================
  const probe = await newPage(1440, 800);
  for (const [p, want] of [['/results-summary.json', 200], ['/results.json', 200], ['/results-general-adult.json', 200],
    ['/results-previous-generations.json', 200],
    ['/index.html', 200], ['/', 200], ['/package.json', 404], ['/docs/README.md', 404],
    ['/src/output.ts', 404], ['/runs/anything', 404], ['/calibration-tool/x', 404], ['/CLAUDE.md', 404]]) {
    const r = await probe.request.get(`${BASE}${p}`);
    record(`row13 ${p} returns ${want}`, r.status() === want, `got ${r.status()}`);
  }
  await probe.context().close();

  await page.context().close();
  await browser.close();

  record(`every tab was reachable by label (${Object.keys(TABS).join(', ')})`,
    missedTabs.size === 0, `never found: ${[...missedTabs].join(', ')}`);
  flushR20();
  // Pulse 137: a failure no later check absorbed still fails the run, and a forced hang that was
  // never injected must not let a test run pass.
  if (settlePending) record("page didn't settle after the last check", false);
  if (FORCE_HANG && !forceHangInjected) record('--force-hang was requested but no hang was injected', false, `settle calls: ${T.nSettle}`);
  const settleLine = settleFailures.length ? `SETTLE ${settleFailures.length} page(s) did not settle; each failed the check in progress and was reloaded fresh; checks on it until it closed are NOT REACHED\n` : '';

  const outFile = TALLY_FILE;
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile,
    results.map((r) => `${r.ok === null ? 'NOT REACHED' : r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : ' — ' + r.detail}`).join('\n') +
    `\n\n${settleLine}TALLY ${pass + fail + notReached} checks: ${pass} pass, ${fail} fail${notReached ? `, ${notReached} not reached` : ''}\n`);
  if (settleLine) console.log(`\n${settleLine.trim()}`);
  console.log(`\nTALLY ${pass + fail + notReached} checks: ${pass} pass, ${fail} fail${notReached ? `, ${notReached} not reached` : ''}${skipped ? `, ${skipped} skipped by --only` : ''}`);
  console.log(`wrote ${path.relative(ROOT, outFile)} and ${SHOTS}`);
  if (TIMING) {
    const total = performance.now() - T.t0, sec = (ms) => +(ms / 1000).toFixed(1);
    const top = [...T.seg.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 40).map(([k, v]) => ({ s: sec(v.ms), n: v.n, check: k }));
    const out = { totalS: sec(total), loadS: sec(T.load), nLoad: T.nLoad, newPageS: sec(T.newPage), nNewPage: T.nNewPage,
      fixedWaitS: sec(T.wait), nWait: T.nWait, settleS: sec(T.settle), nSettle: T.nSettle, shotS: sec(T.shot), nShot: T.nShot, top };
    fs.mkdirSync(path.dirname(path.resolve(TIMING)), { recursive: true });
    fs.writeFileSync(path.resolve(TIMING), JSON.stringify(out, null, 1));
    console.log(`TIMING total ${out.totalS}s; loads ${out.loadS}s (${T.nLoad}); new pages ${out.newPageS}s (${T.nNewPage}); fixed waits ${out.fixedWaitS}s (${T.nWait}); settle waits ${out.settleS}s (${T.nSettle}); screenshots ${out.shotS}s (${T.nShot}) -> ${TIMING}`);
  }
  process.exit(BASELINE ? 0 : (fail || notReached) ? 1 : 0);
}

main().catch(async (err) => {
  console.error(`HARNESS ERROR: ${err.message}`);
  if (settleFailures.length) console.error(`(${settleFailures.length} page(s) had already failed to settle and been reloaded)`);
  console.error(err.stack?.split('\n').slice(0, 6).join('\n'));
  try { await withTimeout(browser?.close() ?? Promise.resolve(), 10000, 'browser close timed out'); } catch { /* ignore */ }
  process.exit(3);
});
