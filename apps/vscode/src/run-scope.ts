import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

/** Missing/relative/removed repositories are unassociated, never guessed from text. */
export function sameRepository(repository: unknown, root: string | undefined): boolean {
  if (typeof repository !== 'string' || !root || !isAbsolute(repository)) return false;
  try { return realpathSync.native(repository) === realpathSync.native(root); }
  catch { return false; }
}

export type RunScope = 'hidden' | 'legacy' | 'relocated' | 'actionable';

export function runScope(
  manifest: { task: { repository?: unknown }; repositoryIdentity?: unknown } | undefined,
  root: string | undefined,
  selectedRoots: () => readonly string[] | undefined,
): RunScope {
  const repository = manifest?.task.repository;
  if (!root || typeof repository !== 'string' || !isAbsolute(repository)) return 'hidden';
  const identity = manifest?.repositoryIdentity;
  if (identity === undefined) return sameRepository(repository, root) ? 'legacy' : 'hidden';
  if (!identity || typeof identity !== 'object' || !('rootCommits' in identity)) return 'hidden';
  const roots = identity.rootCommits;
  if (!Array.isArray(roots) || !roots.length || roots.some((sha) => typeof sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))) return 'hidden';
  const selected = selectedRoots();
  if (!selected || selected.length !== roots.length || [...roots].sort().some((sha, index) => sha !== selected[index])) return 'hidden';
  // Actions can refer to the original checkout or its recorded worktrees.
  return sameRepository(repository, root) ? 'actionable' : 'relocated';
}
