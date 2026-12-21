import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { assertSafeChangedPaths, commitsSince, controlStateChanges, exactCommitTree, gitControlState, isAncestor, isPartialClone, isShallowRepository, resolveRepositoryRoot, scanHistoryForNewSecrets, scanSourceTreeForSecrets, sourceTreeEntries, sourceTreeSpecialEntries, specialEntriesInHistory, treeChangedFiles } from '@code-conductor/git';
import { readBoundedFile } from '@code-conductor/policy/bounded-read';
import { assertContract } from '@code-conductor/schemas';
import { loadConfiguration } from '@code-conductor/policy';
import { requiredRolesForRisk } from './planner.js';

type JsonRecord = Record<string, unknown>;
export interface ReviewedExecutionAssignment {
  version: 1;
  status: 'review_only';
  risk: 'R3';
  objective: string;
  acceptanceCriteria: string[];
  constraints: string[];
  requiredRoles: string[];
  policySources: Array<{ name: string; source: string; path: string; sha256: string }>;
  provenance: { manifest: string; sha256: string; role: string };
  source: { repository: string; base: string; baseTree: string; commit: string; tree: string; entries: Array<{ mode: string; path: string }>; changedFiles: string[]; gitControlSha256: string };
  execution: string;
}

function object(value: unknown, keys: string[], label: string): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  const record = value as JsonRecord;
  if (Object.keys(record).some((key) => !keys.includes(key))) throw new Error(`${label} contains an unsupported field.`);
  return record;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 8000 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${label} must be nonempty text without control characters, at most 8000 characters.`);
  return value.trim();
}

function list(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new Error(`${label} must contain 1 to 100 entries.`);
  return value.map((entry) => text(entry, label));
}

function digest(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

/**
 * Prepare a human-readable R3 assignment and exact committed source snapshot for review.
 * The digest is an integrity reference, not an approval and not permission to execute.
 * No provider is started and no worktree, run, manifest or source file is modified.
 */
export function prepareExecutionAssignment(file: string): { assignment: ReviewedExecutionAssignment; sha256: string } {
  const assignmentFile = resolve(file);
  const input = object(JSON.parse(readBoundedFile(assignmentFile, 1048576).toString('utf8')) as unknown, ['objective', 'acceptanceCriteria', 'constraints', 'risk', 'provenance', 'source'], 'Assignment');
  if (input.risk !== 'R3') throw new Error('This review-only intake currently accepts R3 assignments only.');
  const provenance = object(input.provenance, ['manifest'], 'Provenance');
  const source = object(input.source, ['repository', 'base', 'commit'], 'Source');
  const manifestPath = resolve(dirname(assignmentFile), text(provenance.manifest, 'Provenance manifest'));
  const manifestBytes = readBoundedFile(manifestPath, 1048576);
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as unknown;
  assertContract('RunManifest', manifest);
  const root = realpathSync(resolveRepositoryRoot(resolve(dirname(assignmentFile), text(source.repository, 'Source repository'))));
  const base = text(source.base, 'Source base');
  const commit = text(source.commit, 'Source commit');
  const before = gitControlState(root);
  if (!before) throw new Error('Git control state could not be inspected.');
  if (isShallowRepository(root)) throw new Error('Source history is shallow; a full clone is required for accepted-history checks.');
  if (isPartialClone(root)) throw new Error('Source history uses a partial/promisor clone; a fully materialized clone is required for accepted-history checks.');
  const baseTree = exactCommitTree(root, base);
  const tree = exactCommitTree(root, commit);
  if (!isAncestor(root, base, commit)) throw new Error('Source base must be an ancestor of the source commit.');
  const changed = treeChangedFiles(root, base, tree);
  const history = commitsSince(root, base, commit);
  const sourceEntries = sourceTreeEntries(root, tree);
  const unsafe = [...new Set([...sourceEntries.map(({ path }) => path), ...changed, ...history.files])];
  if (unsafe.some((path) => path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') || /[\u0000-\u001f\u007f:]/.test(path))) throw new Error('Source history contains an unsafe path.');
  assertSafeChangedPaths(unsafe);
  if (sourceTreeSpecialEntries(root, tree).length || specialEntriesInHistory(root, base, commit).length) throw new Error('Source or accepted history contains symlinks or nested repositories.');
  const scan = scanSourceTreeForSecrets(root, tree);
  if (scan.findings.length || scan.unscanned.length) throw new Error('Source contains credential-like content or could not be fully scanned.');
  const historyScan = scanHistoryForNewSecrets(root, base, commit);
  if (historyScan.findings.length || historyScan.unscanned.length) throw new Error('Accepted history contains credential-like content or could not be fully scanned.');
  const policySources = (['risk', 'roles', 'capabilities'] as const)
    .flatMap((name) => loadConfiguration(root, name).sources.map((item) => ({ name, source: item.source, path: item.path, sha256: item.sha256 })));
  const requiredRoles = requiredRolesForRisk(root, 'R3');
  const after = gitControlState(root);
  if (!after) throw new Error('Git control state could not be rechecked.');
  if (before.commonDir !== after.commonDir || controlStateChanges(before, after).length) throw new Error('Git control state changed during source inspection.');
  const assignment: ReviewedExecutionAssignment = {
    version: 1, status: 'review_only', risk: 'R3',
    objective: text(input.objective, 'Objective'),
    acceptanceCriteria: list(input.acceptanceCriteria, 'Acceptance criteria'),
    constraints: list(input.constraints, 'Constraints'),
    requiredRoles,
    policySources,
    provenance: { manifest: manifestPath, sha256: digest(manifestBytes), role: 'historical evidence only; not execution authority' },
    source: { repository: root, base, baseTree, commit, tree, entries: sourceEntries, changedFiles: changed, gitControlSha256: digest(JSON.stringify([after.commonDir, [...after.sources].sort(([a], [b]) => a.localeCompare(b))])) },
    execution: 'provider execution blocked; only a fixed offline protected operation via ccon r3-run, after an owner grant and a fresh owner Windows Hello signature',
  };
  return { assignment, sha256: digest(JSON.stringify(assignment)) };
}

/** Re-read every input and source object; a matching digest still does not grant approval. */
export function verifyExecutionAssignment(file: string, expected: string): ReviewedExecutionAssignment {
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Review digest must be a full lowercase SHA-256.');
  const reviewed = prepareExecutionAssignment(file);
  if (reviewed.sha256 !== expected) throw new Error('Assignment, provenance, source or Git control state changed since review.');
  return reviewed.assignment;
}
