// Pulse 127 B3 (C-S3-05): the `-dirty` stamp counts tracked changes under src/ and nothing else.
// The decision is the pure `isDirtyFromDiffNames`; the real git command is exercised in a TEMP
// repository, so this repository is never mutated.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDirtyFromDiffNames, isSrcDirty, getGitSha, isDirtyStamp } from '../src/shared/git-epoch';

describe('isDirtyFromDiffNames (pure)', () => {
  it('is clean on empty output, and on paths outside src/', () => {
    assert.equal(isDirtyFromDiffNames(''), false);
    assert.equal(isDirtyFromDiffNames('docs/CHANGELOG.md\nruns/x/meta.json\n'), false);
  });
  it('is dirty when any listed path is under src/', () => {
    assert.equal(isDirtyFromDiffNames('docs/a.md\nsrc/pipeline.ts\n'), true);
  });
  it('isDirtyStamp reads the suffix', () => {
    assert.equal(isDirtyStamp('abc1234-dirty'), true);
    assert.equal(isDirtyStamp('abc1234'), false);
    assert.equal(isDirtyStamp(undefined), false);
  });
});

describe('isSrcDirty / getGitSha against a temp repository', () => {
  let dir = '';
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p127-git-'));
    git('init', '-q');
    git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'docs'));
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'a');
    fs.writeFileSync(path.join(dir, 'docs', 'x.md'), 'x');
    git('add', '.'); git('commit', '-q', '-m', 'init');
  });
  after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  it('OPENS: an UNTRACKED file under src/ and a TRACKED docs/ edit are not dirty', () => {
    fs.writeFileSync(path.join(dir, 'src', 'new.ts'), 'untracked');
    fs.writeFileSync(path.join(dir, 'docs', 'x.md'), 'edited');
    assert.equal(isSrcDirty(dir), false);
    assert.doesNotMatch(getGitSha(dir) ?? '', /-dirty$/);
  });
  it('CLOSES: an edit to a tracked file under src/ is dirty, and the stamp says so', () => {
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'changed');
    assert.equal(isSrcDirty(dir), true);
    assert.match(getGitSha(dir) ?? '', /^[0-9a-f]+-dirty$/);
  });
  it('a staged src/ edit counts too (diff against HEAD)', () => {
    git('add', 'src/a.ts');
    assert.equal(isSrcDirty(dir), true);
  });
  it('returns undefined outside a git repository', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'p127-nogit-'));
    try { assert.equal(isSrcDirty(plain), undefined); assert.equal(getGitSha(plain), undefined); }
    finally { fs.rmSync(plain, { recursive: true, force: true }); }
  });
});
