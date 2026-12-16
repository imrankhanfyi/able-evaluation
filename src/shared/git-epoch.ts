// ============================================================================
// AI Pulse — Git epoch stamp (Pulse 127, group B3, C-S3-05)
// ============================================================================
//
// `gitSha` pins COMMITTED code only. A run made from a working tree with edits to
// tracked files under src/ carries the sha of HEAD, which does not describe the code
// that ran. The stamp therefore gets a `-dirty` suffix in that case, the summary
// builder refuses a `-dirty` stamp (Refusal 6), and a full live run refuses to start.
//
// Only tracked changes under src/ count. Untracked files, docs/ and runs/ do not:
// `git diff HEAD -- src` never lists untracked files, and the pathspec excludes the
// rest. `isDirtyFromDiffNames` re-checks the prefix so the decision stays correct even
// if the pathspec were ever dropped.

import { execFileSync } from 'child_process';

export const DIRTY_SUFFIX = '-dirty';

/** True when `git diff --name-only HEAD -- src` output lists any tracked path under src/. */
export function isDirtyFromDiffNames(output: string): boolean {
  return output.split('\n').map(l => l.trim()).some(l => l.startsWith('src/'));
}

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] });

/** Are there uncommitted changes to tracked files under src/ ? undefined = not a git repo. */
export function isSrcDirty(cwd: string): boolean | undefined {
  try {
    return isDirtyFromDiffNames(git(cwd, ['diff', '--name-only', 'HEAD', '--', 'src']));
  } catch {
    return undefined;
  }
}

/**
 * Short HEAD sha, with `-dirty` appended when tracked src/ files differ from HEAD — or
 * when that cannot be checked (code review S3-05): if `rev-parse` worked but `git diff`
 * failed, the tree is NOT known to be clean, so the stamp fails closed.
 */
export function getGitSha(cwd: string): string | undefined {
  try {
    return stampFor(git(cwd, ['rev-parse', '--short', 'HEAD']).trim(), isSrcDirty(cwd));
  } catch {
    return undefined;
  }
}

/** The stamp for a sha: clean only when the dirty check positively said clean (S3-05). */
export function stampFor(sha: string, dirty: boolean | undefined): string {
  return dirty === false ? sha : `${sha}${DIRTY_SUFFIX}`;
}

export function isDirtyStamp(gitSha: string | undefined | null): boolean {
  return typeof gitSha === 'string' && gitSha.endsWith(DIRTY_SUFFIX);
}
