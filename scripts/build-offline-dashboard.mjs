#!/usr/bin/env node
// ============================================================================
// AI Pulse — Pulse 119: build the offline (double-click) dashboard
// ============================================================================
//
// The served index.html carries only the embedded-data placeholder and fetches
// its data. This writes the file:// copy: index.html with the children
// results.json embedded, to tools/bundles/index-offline.html, plus a copy of
// ./assets/ beside it (the page loads React/Babel from ./assets/, and Babel's
// source is not safe to inline in a <script> element).
//
// tools/bundles/ is gitignored — owner decision 2026-09-22: the offline copy is
// rebuilt on demand by this command and is never tracked or shipped. Over
// file:// only the children population is available (the page's own fallback).
//
// Usage: node scripts/build-offline-dashboard.mjs   (after tsc — reads dist/)
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { setEmbeddedData } = require(path.join(ROOT, 'dist/shared/dashboard-embed.js'));

const OUT_DIR = path.join(ROOT, 'tools/bundles');
const OUT = path.join(OUT_DIR, 'index-offline.html');

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const data = fs.readFileSync(path.join(ROOT, 'results.json'), 'utf8');
const runId = JSON.parse(data).metadata?.runId;

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT, setEmbeddedData(html, data));
fs.cpSync(path.join(ROOT, 'assets'), path.join(OUT_DIR, 'assets'), { recursive: true });

const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
console.log(`wrote ${path.relative(ROOT, OUT)} (${kb(fs.statSync(OUT).size)}) with children run ${runId} embedded`);
console.log(`copied assets/ to ${path.relative(ROOT, path.join(OUT_DIR, 'assets'))}/`);
