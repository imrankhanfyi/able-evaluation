// ============================================================================
// AI Pulse — Build freshness check (code review S1-04, owner 2026-12-09)
// ============================================================================
//
// A run executes dist/, but the dirty-tree guard (git-epoch.ts) only proves src/ matches
// HEAD. A commit or checkout without a rebuild therefore ran stale compiled code under a
// clean sha. Before a full live run the pipeline compiles src/ afresh into a temporary
// directory (about 2 s, measured 2026-12-09) and refuses if any emitted .js file is
// missing from dist/ or differs from it byte for byte. Only .js files are compared: the
// .map files embed the output path and so always differ. Extra files in dist/ (from
// deleted sources) are ignored — nothing imports them.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface BuildComparison { compared: number; stale: string[]; missing: string[] }

function listJs(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listJs(p, base));
    else if (e.name.endsWith('.js')) out.push(path.relative(base, p));
  }
  return out.sort();
}

/** Pure comparison: every .js under `freshDir` must exist, identical, under `distDir`. */
export function compareJsTrees(freshDir: string, distDir: string): BuildComparison {
  const files = listJs(freshDir);
  const stale: string[] = [], missing: string[] = [];
  for (const f of files) {
    const d = path.join(distDir, f);
    if (!fs.existsSync(d)) { missing.push(f); continue; }
    if (!fs.readFileSync(path.join(freshDir, f)).equals(fs.readFileSync(d))) stale.push(f);
  }
  return { compared: files.length, stale, missing };
}

/**
 * Compile src/ with the repo's own tsconfig into a temp dir and compare with dist/.
 * Throws if the compiler cannot run or emits nothing — the caller treats a throw as a
 * refusal (fail closed).
 */
export function checkBuildFreshness(repoRoot: string): BuildComparison {
  const tsc = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pulse-build-check-'));
  try {
    const r = spawnSync(process.execPath, [tsc, '-p', path.join(repoRoot, 'tsconfig.json'), '--outDir', tmp],
      { cwd: repoRoot, encoding: 'utf-8' });
    if (r.status !== 0) {
      throw new Error(`fresh compile failed (exit ${r.status}): ${(r.stdout + r.stderr).slice(0, 300)}`);
    }
    const cmp = compareJsTrees(tmp, path.join(repoRoot, 'dist'));
    if (cmp.compared === 0) throw new Error('fresh compile emitted no .js files');
    return cmp;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
