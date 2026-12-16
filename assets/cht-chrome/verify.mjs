#!/usr/bin/env node
// Browser check of the CHT header and footer on any page that carries them. See README.md.
// Serve the repo first (node scripts/dashboard/serve.mjs --port 8822; check its log for EADDRINUSE),
// and have playwright-core available (npm install --no-save playwright-core; drives system Chrome).
//   node assets/cht-chrome/verify.mjs [--port 8822] [--shots <dir>] [--allow host1,host2] [-v] /methodology.html /roadmap.html
// --allow names cross-origin hosts a page may load (index.html: fonts.googleapis.com,fonts.gstatic.com).
// Exit 1 on any failure. Screenshots (closed, menus open, footer at 1440 and 390) go to --shots:
// LOOK at them; these assertions cannot see a visual defect.
import { mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkChrome } from './chrome.mjs';

const arg = (f, d) => { const i = process.argv.indexOf(f); return i > 0 ? process.argv[i + 1] : d; };
const BASE = `http://127.0.0.1:${arg('--port', '8822')}`;
const SHOTS = arg('--shots', null);
const ALLOW = (arg('--allow', '') || '').split(',').filter(Boolean);
const pages = process.argv.slice(2).filter((a, i, all) => a.startsWith('/') && !['--port', '--shots', '--allow'].includes(all[i - 1]));
if (!pages.length) { console.error('usage: verify.mjs [--port N] [--shots dir] [-v] /page.html...'); process.exit(2); }
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let chromium;
try { ({ chromium } = await import('playwright-core')); } catch { console.error('playwright-core missing: npm install --no-save playwright-core'); process.exit(2); }

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const results = [];
const rec = (name, ok, detail = '') => results.push([ok, name, detail]);
const b = await chromium.launch({ channel: 'chrome' });

async function open(path, w, h = 900) {
  const ctx = await b.newContext({ viewport: { width: w, height: h } });
  const p = await ctx.newPage();
  const reqs = [], errs = [];
  p.on('request', (r) => reqs.push(r.url()));
  // the site has no favicon; Chrome's automatic /favicon.ico 404 is not the page's doing
  p.on('console', (m) => { if (m.type() === 'error' && !/favicon\.ico/.test(m.location().url)) errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push(String(e)));
  await p.goto(BASE + path, { waitUntil: 'load' });
  await p.waitForTimeout(150);
  return { p, ctx, reqs, errs };
}
const settle = (p) => p.waitForTimeout(250); // menus carry 200ms transitions
const noSide = async (p, label) => { const [s, i] = await p.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]); rec(`no side-scroll: ${label}`, s <= i, `scrollWidth ${s} vs ${i}`); };
const exp = (p, sel) => p.getAttribute(sel, 'aria-expanded');
const vis = (p, id) => p.evaluate((id) => { const e = document.getElementById(id); return !!e && !e.hidden && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0; }, id);
const focusedControls = (p) => p.evaluate(() => document.activeElement.getAttribute('aria-controls'));

for (const page of pages) {
  const tag = page.replace(/^\/|\.html$/g, '') || 'index';
  const file = join(root, page === '/' ? 'index.html' : page);
  const drift = checkChrome(readFileSync(file, 'utf8'));
  rec(`${tag}: chrome blocks match the canonical source`, drift.length === 0, drift.join(', '));

  // ---- every width: requests, side-scroll in every menu state, console
  for (const w of [390, 768, 992, 1299, 1300, 1440]) {
    const { p, ctx, reqs, errs } = await open(page, w);
    const foreign = reqs.filter((u) => !u.startsWith(BASE) && !ALLOW.includes(new URL(u).hostname));
    rec(`${tag}@${w} no cross-origin requests${ALLOW.length ? ' beyond --allow' : ''}`, foreign.length === 0, foreign.join(' ') || `${reqs.length} same-origin request(s)`);
    await noSide(p, `${tag}@${w} closed`);
    if (SHOTS && (w === 1440 || w === 390)) await p.screenshot({ path: `${SHOTS}/${tag}-${w}-closed.png`, clip: { x: 0, y: 0, width: w, height: 260 } });
    const desktop = w >= 1300;
    rec(`${tag}@${w} ${desktop ? 'desktop nav shown, menu button hidden' : 'menu button shown, desktop nav hidden'}`,
      await p.evaluate((d) => { const shown = (e) => getComputedStyle(e).display !== 'none';
        const nav = document.querySelector('.cht-chrome header nav'), bg = document.querySelector('[aria-controls="cht-mobile-nav"]');
        return d ? shown(nav) && !shown(bg) : !shown(nav) && shown(bg); }, desktop));
    if (desktop) {
      for (const n of [0, 1, 2]) { await p.click(`[aria-controls="cht-dd-${n}"]`); await noSide(p, `${tag}@${w} dropdown ${n} open`); }
      await p.click('[aria-controls="cht-dd-1"]'); await p.click('[aria-controls="cht-legacy-d"]');
      rec(`${tag}@${w} Resources and Legacy both open`, (await vis(p, 'cht-dd-1')) && (await vis(p, 'cht-legacy-d')));
      await noSide(p, `${tag}@${w} Resources+Legacy open`);
      const r = await p.evaluate(() => { const a = document.getElementById('cht-legacy-d').getBoundingClientRect(); return [Math.round(a.left), Math.round(a.right)]; });
      rec(`${tag}@${w} Legacy flyout inside the viewport`, r[0] >= 0 && r[1] <= w, `x ${r[0]}..${r[1]}`);
      if (SHOTS && w === 1440) { await settle(p); await p.screenshot({ path: `${SHOTS}/${tag}-1440-menus.png`, clip: { x: 0, y: 0, width: 1440, height: 560 } }); }
    } else {
      await p.click('[aria-controls="cht-mobile-nav"]');
      rec(`${tag}@${w} menu button opens the panel`, (await exp(p, '[aria-controls="cht-mobile-nav"]')) === 'true' && (await vis(p, 'cht-mobile-nav')));
      for (const n of [0, 1, 2]) { await p.click(`[aria-controls="cht-mdd-${n}"]`); await noSide(p, `${tag}@${w} mobile section ${n} open`); }
      await p.click('[aria-controls="cht-mdd-1"]'); await p.click('[aria-controls="cht-legacy-m"]');
      rec(`${tag}@${w} mobile Resources+Legacy open, all 7 legacy links visible`, await p.evaluate(() => [...document.querySelectorAll('#cht-legacy-m a')].filter((a) => a.getBoundingClientRect().height > 0).length === 7));
      await noSide(p, `${tag}@${w} mobile Resources+Legacy open`);
      await settle(p);
      rec(`${tag}@${w} open section: chevron flipped, Legacy teal`, await p.evaluate(() => getComputedStyle(document.querySelector('[aria-controls="cht-mdd-1"] > svg')).transform.startsWith('matrix(-1')
        && getComputedStyle(document.querySelector('[aria-controls="cht-legacy-m"]')).color === 'rgb(0, 121, 129)'));
      if (SHOTS && w === 390) await p.screenshot({ path: `${SHOTS}/${tag}-390-menu.png` });
      await p.click('[aria-controls="cht-mobile-nav"]');
      rec(`${tag}@${w} menu button closes the panel and its open sections`, !(await vis(p, 'cht-mobile-nav')) && (await exp(p, '[aria-controls="cht-mdd-1"]')) === 'false');
    }
    rec(`${tag}@${w} no console errors`, errs.length === 0, errs.join(' | '));
    if (SHOTS && (w === 1440 || w === 390)) await (await p.$('.cht-chrome footer')).screenshot({ path: `${SHOTS}/${tag}-${w}-footer.png` });
    await ctx.close();
  }

  // ---- desktop behaviour and isolation
  {
    const { p, ctx } = await open(page, 1440);
    const t0 = '[aria-controls="cht-dd-0"]', t1 = '[aria-controls="cht-dd-1"]';
    await p.click(t0); await p.click(t1);
    rec(`${tag}: opening Resources closes The Issues`, (await exp(p, t0)) === 'false' && (await exp(p, t1)) === 'true' && !(await vis(p, 'cht-dd-0')));
    await p.mouse.click(700, 850);
    rec(`${tag}: a click outside the header closes desktop menus`, (await exp(p, t1)) === 'false' && !(await vis(p, 'cht-dd-1')));
    await p.focus(t1); await p.keyboard.press('Enter');
    rec(`${tag}: Enter opens Resources`, (await exp(p, t1)) === 'true');
    await p.keyboard.press('Tab');
    rec(`${tag}: Tab moves into the Resources panel`, await p.evaluate(() => document.getElementById('cht-dd-1').contains(document.activeElement)));
    const ring = await p.evaluate(() => { const s = getComputedStyle(document.activeElement); return `${s.outlineStyle} ${s.outlineWidth}`; });
    rec(`${tag}: a focused menu link shows a 2px outline`, ring === 'solid 2px', ring);
    await p.keyboard.press('Escape');
    rec(`${tag}: Esc closes Resources and focuses its button`, (await exp(p, t1)) === 'false' && (await focusedControls(p)) === 'cht-dd-1');
    await p.keyboard.press('Enter');
    for (let i = 0; i < 8; i++) await p.keyboard.press('Tab');
    rec(`${tag}: Tab reaches the Legacy Resources button`, (await focusedControls(p)) === 'cht-legacy-d');
    await p.keyboard.press('Enter'); await p.keyboard.press('Tab');
    rec(`${tag}: Legacy opens by keyboard and Tab enters it`, (await vis(p, 'cht-legacy-d')) && await p.evaluate(() => document.getElementById('cht-legacy-d').contains(document.activeElement)));
    await p.keyboard.press('Escape');
    rec(`${tag}: first Esc closes Legacy only, focus on its button`, !(await vis(p, 'cht-legacy-d')) && (await vis(p, 'cht-dd-1')) && (await focusedControls(p)) === 'cht-legacy-d');
    await p.keyboard.press('Escape');
    rec(`${tag}: second Esc closes Resources, focus on its button`, !(await vis(p, 'cht-dd-1')) && (await focusedControls(p)) === 'cht-dd-1');
    await p.focus('[aria-controls="cht-dd-2"]'); await p.keyboard.press('Enter');
    for (let i = 0; i < 5; i++) await p.keyboard.press('Tab');
    rec(`${tag}: tabbing past About Us closes it, focus on Donate`, !(await vis(p, 'cht-dd-2')) && await p.evaluate(() => /donate/.test(document.activeElement.href || '')));
    rec(`${tag}: closed header exposes 5 controls (logo, 3 menus, Donate)`, await p.evaluate(() => [...document.querySelectorAll('.cht-chrome header a, .cht-chrome header button')].filter((e) => e.getClientRects().length).length) === 5);
    const iso = await p.evaluate(() => { const g = (s) => getComputedStyle(document.querySelector(s)); const h = document.querySelector('.cht-chrome header');
      return { h3: g('.cht-chrome footer h2').color, h3size: g('.cht-chrome footer h2').fontSize, a: g('.cht-chrome footer ul a').color, asize: g('.cht-chrome footer ul a').fontSize,
        pos: getComputedStyle(h).position, height: h.offsetHeight, font: getComputedStyle(h).fontFamily }; });
    rec(`${tag}: host page rules do not leak in (footer h2 white 20px, links white 17px)`, iso.h3 === 'rgb(255, 255, 255)' && iso.h3size === '20px' && iso.a === 'rgb(255, 255, 255)' && iso.asize === '17px', JSON.stringify(iso));
    rec(`${tag}: header static, 65px, font stack starts with elza`, iso.pos === 'relative' && iso.height === 65 && /^elza/.test(iso.font), `${iso.pos} ${iso.height} ${iso.font}`);
    await p.focus('.cht-chrome footer ul a'); await p.keyboard.press('Shift+Tab'); await p.keyboard.press('Tab'); await settle(p); // keyboard modality; outline transitions
    const fring = await p.evaluate(() => { const s = getComputedStyle(document.activeElement); return `${s.outlineStyle} ${s.outlineColor} ${s.outlineOffset}`; });
    rec(`${tag}: a focused footer link shows a WHITE ring (navy would vanish on the navy footer)`, fring === 'solid rgb(255, 255, 255) 2px', fring);
    const hrefs = await p.evaluate(() => [...document.querySelectorAll('.cht-chrome a')].map((a) => a.getAttribute('href')));
    rec(`${tag}: all ${hrefs.length} chrome links absolute`, hrefs.every((h) => /^(https:\/\/|mailto:)/.test(h)), hrefs.filter((h) => !/^(https:\/\/|mailto:)/.test(h)).join(' '));
    if (await p.$('#sidebar')) { // methodology's own sticky sidebar and scroll-spy
      await p.evaluate(() => document.getElementById('9-limitations').scrollIntoView({ behavior: 'instant' })); await settle(p);
      const sb = await p.evaluate(() => [Math.round(document.getElementById('sidebar').getBoundingClientRect().top), document.querySelector('#sidebar a.active')?.getAttribute('data-id')]);
      rec(`${tag}: sidebar still sticks at 16px and scroll-spy follows`, sb[0] === 16 && sb[1] === '9-limitations', JSON.stringify(sb));
    }
    await ctx.close();
  }

  // ---- mobile behaviour
  {
    const { p, ctx } = await open(page, 390, 844);
    const bg = '[aria-controls="cht-mobile-nav"]';
    rec(`${tag}: menu button shows the menu icon when closed`, await p.evaluate(() => getComputedStyle(document.querySelector('.cht-icon-open')).display !== 'none' && getComputedStyle(document.querySelector('.cht-icon-close')).display === 'none'));
    await p.focus(bg); await p.keyboard.press('Enter');
    rec(`${tag}: menu opens by keyboard and shows the close icon`, (await exp(p, bg)) === 'true' && await p.evaluate(() => getComputedStyle(document.querySelector('.cht-icon-close')).display !== 'none'));
    await p.keyboard.press('Tab'); await p.keyboard.press('Enter');
    rec(`${tag}: Tab then Enter opens The Issues`, (await exp(p, '[aria-controls="cht-mdd-0"]')) === 'true');
    await p.keyboard.press('Tab'); await p.keyboard.press('Escape');
    rec(`${tag}: Esc in a section closes it, focus on its button`, (await exp(p, '[aria-controls="cht-mdd-0"]')) === 'false' && (await exp(p, bg)) === 'true' && (await focusedControls(p)) === 'cht-mdd-0');
    await p.keyboard.press('Escape');
    rec(`${tag}: second Esc closes the menu, focus on the menu button`, (await exp(p, bg)) === 'false' && (await focusedControls(p)) === 'cht-mobile-nav');
    if (await p.$('#menuBtn')) { // methodology's sticky Contents button: sticks while reading, stops above the CHT footer
      await p.evaluate(() => window.scrollTo(0, 3000)); await settle(p);
      const top = await p.evaluate(() => Math.round(document.getElementById('menuBtn').getBoundingClientRect().top));
      rec(`${tag}: Contents button sticks at top 0 mid-page`, top === 0, `top ${top}`);
      await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await settle(p);
      const [btn, foot] = await p.evaluate(() => [document.getElementById('menuBtn').getBoundingClientRect().bottom, document.querySelector('.cht-chrome footer').getBoundingClientRect().top].map(Math.round));
      rec(`${tag}: Contents button does not ride over the CHT footer`, btn <= foot, `button bottom ${btn}, footer top ${foot}`);
      await p.evaluate(() => window.scrollTo(0, 3000)); await p.click('#menuBtn'); await settle(p);
      rec(`${tag}: Contents drawer still opens`, await p.evaluate(() => document.getElementById('sidebar').classList.contains('open')));
      await noSide(p, `${tag}@390 Contents drawer open`);
    }
    await ctx.close();
  }
}
await b.close();
const fails = results.filter((r) => !r[0]);
for (const [ok, n, d] of results) if (!ok || process.argv.includes('-v')) console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`);
console.log(`\n${results.length - fails.length}/${results.length} passed`);
process.exit(fails.length ? 1 : 0);
