import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readRepositoryIdentity, readRepositoryRoots, readRepositoryRootsAsync } from '../../packages/git/src/index.js';
import { runScope, sameRepository } from '../../apps/vscode/src/run-scope.js';

function git(...args: string[]): void {
  execFileSync('git', args, { timeout: 10_000, stdio: 'pipe' });
}

function init(path: string, message?: string): void {
  git('init', '--quiet', path);
  if (message) git('-C', path, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', message);
}

describe('repository scoping', () => {
  it('rejects foreign, missing, relative and legacy associations and accepts canonical aliases', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-scope-'));
    const other = mkdtempSync(join(tmpdir(), 'cc-foreign-'));
    try {
      expect(sameRepository(root, root)).toBe(true);
      expect(sameRepository(other, root)).toBe(false);
      for (const value of [undefined, null, {}, '.', root + '/absent']) expect(sameRepository(value, root)).toBe(false);
      expect(sameRepository(root, undefined)).toBe(false);
      symlinkSync(root, join(other, 'alias'), 'junction');
      expect(sameRepository(join(other, 'alias'), root)).toBe(true);
    } finally { rmSync(other, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
  });

  it('hides a replaced repository, but still shows its runs after a move and re-clone', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-identity-'));
    const original = join(temp, 'original');
    const moved = join(temp, 'moved');
    const unrelated = join(temp, 'unrelated');
    const clone = join(temp, 'clone');
    try {
      init(original, 'A');
      init(unrelated, 'B');
      git('-C', original, 'remote', 'add', 'origin', 'https://user:secret@example.invalid/org/repo.git?token=hidden');
      const repositoryIdentity = readRepositoryIdentity(original);
      expect(repositoryIdentity).toEqual({ rootCommits: [expect.stringMatching(/^[a-f0-9]{40,64}$/)], origin: 'https://example.invalid/org/repo' });
      expect(await readRepositoryRootsAsync(original)).toEqual(repositoryIdentity.rootCommits);
      const manifest = { task: { repository: original }, repositoryIdentity };
      const scope = (path: string) => runScope(manifest, path, () => readRepositoryRoots(path));
      expect(scope(original)).toBe('actionable');
      renameSync(original, moved);
      expect(scope(moved)).toBe('relocated');
      git('clone', '--quiet', moved, clone);
      expect(scope(clone)).toBe('relocated');
      git('clone', '--quiet', unrelated, original);
      git('-C', original, 'remote', 'set-url', 'origin', 'https://example.invalid/org/repo');
      expect(scope(original)).toBe('hidden');
      rmSync(original, { recursive: true, force: true });
      git('clone', '--quiet', moved, original);
      expect(scope(original)).toBe('actionable');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('allows legacy path matches as read-only but never scopes newly recorded empty or invalid identities', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-identity-'));
    const original = join(temp, 'original');
    const replacement = join(temp, 'replacement');
    try {
      init(original);
      init(replacement, 'Replacement');
      const task = { repository: original };
      const read = () => readRepositoryRoots(original);
      const repositoryIdentity = readRepositoryIdentity(original);
      expect(repositoryIdentity.rootCommits).toEqual([]);
      expect(runScope({ task }, original, read)).toBe('legacy');
      expect(runScope({ task }, replacement, () => readRepositoryRoots(replacement))).toBe('hidden');
      expect(runScope({ task, repositoryIdentity }, original, read)).toBe('hidden');
      expect(runScope({ task, repositoryIdentity: null }, original, read)).toBe('hidden');
      rmSync(original, { recursive: true, force: true });
      renameSync(replacement, original);
      expect(runScope({ task, repositoryIdentity }, original, read)).toBe('hidden');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
