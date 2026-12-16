#!/usr/bin/env node
// The ONE canonical source of the CHT header and footer on the ABLE pages. See README.md.
//
// Builders import chromeBlocks() and place its three blocks in the page (head, start of body, end of
// body). Hand-maintained pages (index.html) get the same blocks spliced between marker comments:
//   node assets/cht-chrome/chrome.mjs --splice <page.html>...   write the current blocks in
//   node assets/cht-chrome/chrome.mjs --check  <page.html>...   exit 1 if any page has drifted
// A page marks each spot once, either as an empty placeholder (<!-- cht-chrome:header -->) or as a
// block written by an earlier splice (<!-- cht-chrome:header:start --> ... :end -->).
//
// Everything is inlined, so a page carrying the chrome still fetches nothing — until the Adobe Fonts
// line below is turned on.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(join(here, f), 'utf8');
const NAMES = ['head', 'header', 'footer'];
const stripCss = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\n\s*\n/g, '\n').trim();
const stripBanner = (s) => s.replace(/^<!-- GENERATED[^\n]*-->\n/, '').trim();

export function chromeBlocks() {
  const css = stripCss(read('extracted.css')) + '\n' + stripCss(read('local.css'));
  const head = [
    // Adobe Fonts kit kvx4yfh (Elza, Tenon, Argent Pixel); the files may not be self-hosted. Uncomment once CHT has added the ABLE domains to the kit:
    // '<link rel="stylesheet" href="https://use.typekit.net/kvx4yfh.css">',
    // CHT's favicon (humanetech.com/apple-icon.png, fetched 2026-12-15), so every page shows the same one.
    `<link rel="icon" type="image/png" href="data:image/png;base64,${readFileSync(join(here, 'icon.png')).toString('base64')}">`,
    `<style id="cht-chrome-css">\n${css}\n</style>`,
  ];
  const mark = (name, body) => `<!-- cht-chrome:${name}:start -->\n${body}\n<!-- cht-chrome:${name}:end -->`;
  return {
    head: mark('head', head.join('\n')),
    header: mark('header', `<div class="cht-chrome">\n${stripBanner(read('header.html'))}\n</div>`),
    footer: mark('footer', `<div class="cht-chrome">\n${stripBanner(read('footer.html'))}\n</div>\n<script>\n${read('chrome.js').trim()}\n</script>`),
  };
}

const spot = (name) => new RegExp(`<!-- cht-chrome:${name} -->|<!-- cht-chrome:${name}:start -->[\\s\\S]*?<!-- cht-chrome:${name}:end -->`, 'g');

export function spliceChrome(html) {
  const blocks = chromeBlocks();
  for (const name of NAMES) {
    const n = (html.match(spot(name)) || []).length;
    if (n !== 1) throw new Error(`expected one <!-- cht-chrome:${name} --> spot, found ${n}`);
    html = html.replace(spot(name), () => blocks[name]);
  }
  return html;
}

// names of the blocks that are missing, duplicated or differ from the canonical source
export function checkChrome(html) {
  const blocks = chromeBlocks();
  return NAMES.filter((name) => { const m = html.match(spot(name)) || []; return m.length !== 1 || m[0] !== blocks[name]; });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...files] = process.argv.slice(2);
  if (!['--splice', '--check'].includes(mode) || !files.length) { console.error('usage: chrome.mjs --splice|--check <page.html>...'); process.exit(2); }
  let bad = 0;
  for (const f of files) {
    const html = readFileSync(f, 'utf8');
    if (mode === '--splice') { const out = spliceChrome(html); writeFileSync(f, out); console.log(`${f}: ${out === html ? 'already current' : 'chrome written'}`); }
    else { const drift = checkChrome(html); if (drift.length) bad++; console.log(`${f}: ${drift.length ? 'DRIFT in ' + drift.join(', ') : 'chrome current'}`); }
  }
  process.exit(bad ? 1 : 0);
}
