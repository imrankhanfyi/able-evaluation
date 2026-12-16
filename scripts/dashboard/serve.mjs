#!/usr/bin/env node
// ============================================================================
// A static server for the dashboard that HONOURS `_redirects`.
// ============================================================================
//
// Why this exists rather than `python -m http.server`: `_redirects` is a
// security fix (a forced allowlist), and a plain static server serves the
// repository root exactly as if that file did not exist. Every earlier check of
// the dashboard therefore tested a surface the live sites do not have, and
// nothing ever exercised the file it edits. A typo in an allow, or a rule placed
// below the catch-all, ships a production leaderboard that silently falls back
// to Children with the harness at full marks.
//
// Netlify semantics reproduced here: every rule in this file is FORCED (the
// trailing `!`), so forced rules are applied ahead of static files and the first
// matching rule wins — document order alone decides. Anything unmatched is 404.
//
// Usage:
//   node scripts/dashboard/serve.mjs                      # :8811, rules applied
//   node scripts/dashboard/serve.mjs --port 8812
//   node scripts/dashboard/serve.mjs --raw                # bypass the rules
//   node scripts/dashboard/serve.mjs --hide results-summary.json[,other]
//
// `--hide` simulates a file that is absent or unreachable, which is how the
// production failure mode is tested without breaking the checkout.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? true) : fallback;
};
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const ROOT = path.resolve(flag('--root', REPO_ROOT));
const PORT = Number(flag('--port', 8811));
const RAW = argv.includes('--raw');
const HIDDEN = new Set(
  String(flag('--hide', '') || '')
    .split(',')
    .map((s) => s.trim().replace(/^\//, ''))
    .filter(Boolean),
);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

/** Parse `_redirects` into ordered rules. Comments and blank lines are dropped. */
export function parseRedirects(text) {
  const rules = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const [from, to, statusToken] = parts;
    const forced = statusToken.endsWith('!');
    const status = Number(statusToken.replace('!', ''));
    rules.push({ from, to, status, forced });
  }
  return rules;
}

function matches(from, urlPath) {
  if (from.endsWith('/*')) return urlPath.startsWith(from.slice(0, -1));
  if (from === '/*') return true;
  return from === urlPath;
}

// `_redirects` is the allowlist and always comes from the real repo checkout, never
// from ROOT: a staging directory has no `_redirects`, and falling back to "no rules"
// would serve everything under it and prove nothing about the allowlist.
const rulesText = fs.existsSync(path.join(REPO_ROOT, '_redirects'))
  ? fs.readFileSync(path.join(REPO_ROOT, '_redirects'), 'utf8')
  : '';
const RULES = parseRedirects(rulesText);
const unforced = RULES.filter((r) => !r.forced);

function resolveTarget(urlPath) {
  if (RAW) return { status: 200, file: urlPath === '/' ? '/index.html' : urlPath, rule: null };
  for (const rule of RULES) {
    if (!matches(rule.from, urlPath)) continue;
    if (rule.status === 200) return { status: 200, file: rule.to, rule };
    return { status: rule.status, file: null, rule };
  }
  return { status: 404, file: null, rule: null };
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  const target = resolveTarget(urlPath);

  if (target.status !== 200 || !target.file) {
    res.writeHead(target.status, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`${target.status} ${target.rule ? target.rule.to : 'not-matched'}\n`);
    return;
  }

  const rel = target.file.replace(/^\//, '');
  if (HIDDEN.has(rel)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404 hidden-for-test\n');
    return;
  }

  const full = path.join(ROOT, rel);
  // Never serve outside the root, whatever a rule or a traversal asks for.
  if (!full.startsWith(ROOT + path.sep) && full !== ROOT) {
    res.writeHead(403).end('403\n');
    return;
  }
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404 absent\n');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(full)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  const mode = RAW ? 'RAW (rules bypassed)' : `${RULES.length} rules from _redirects`;
  console.log(`serving ${ROOT} on http://127.0.0.1:${PORT} — ${mode}`);
  if (!RAW && unforced.length) {
    console.log(`WARNING: ${unforced.length} unforced rule(s) — the catch-all can shadow them`);
  }
  if (HIDDEN.size) console.log(`hidden: ${[...HIDDEN].join(', ')}`);
});
