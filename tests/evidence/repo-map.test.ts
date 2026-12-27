import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_REPO_MAP_BYTES, RunStore } from '../../packages/evidence/src/index.js';
import { validateContract, type RepoMap, type RunManifest } from '../../packages/schemas/src/index.js';

// The Repo Map artifact (#342 phase 2): a versioned, cross-run repository map whose every
// entry carries a confidence mark, stored digest-bound like the usage ledger before it.

function repoMap(mapVersion = 1): RepoMap {
  return {
    version: 1, mapId: 'RM-20261227-demo', mapVersion,
    scope: 'Map the repository before planning the ledger work',
    runId: 'RUN-1', createdAt: '2026-12-27T10:00:00.000Z',
    sourceState: { commit: 'a'.repeat(40), clean: true },
    entries: [
      { id: 'pkg-evidence', kind: 'package', path: 'packages/evidence', summary: 'Run evidence store', confidence: 'verified' },
      { id: 'evidence-index', kind: 'file', path: 'packages/evidence/src/index.ts', summary: 'RunStore implementation', confidence: 'inferred', dependsOn: ['pkg-evidence'] },
      { id: 'tests-evidence', kind: 'test', path: 'tests/evidence', summary: 'Evidence test layout', confidence: 'unexamined' },
    ],
    challenges: [],
  };
}

describe('Repo Map contract (#342 phase 2)', () => {
  it('accepts a well-formed map and rejects malformed confidence marks and identities', () => {
    expect(validateContract('RepoMap', repoMap())).toMatchObject({ ok: true });

    const badConfidence = repoMap() as unknown as { entries: Array<{ confidence: string }> };
    badConfidence.entries[0]!.confidence = 'certain';
    expect(validateContract('RepoMap', badConfidence).ok).toBe(false);

    expect(validateContract('RepoMap', { ...repoMap(), mapId: 'not-an-id' }).ok).toBe(false);
    expect(validateContract('RepoMap', { ...repoMap(), mapVersion: 0 }).ok).toBe(false);
    const noSource = repoMap() as unknown as Record<string, unknown>;
    delete noSource.sourceState;
    expect(validateContract('RepoMap', noSource).ok).toBe(false);
  });

  it('accepts a manifest carrying the reference the store produces', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-repo-map-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      const stored = store.saveRepoMap(repoMap());
      const manifest: RunManifest = { runId: 'RUN-1', task: { id: 'T-1', objective: 'o', acceptanceCriteria: [], risk: 'R0', constraints: [], createdAt: new Date().toISOString() }, assignments: [], results: [], gates: [], repoMap: { mapId: 'RM-20261227-demo', mapVersion: 1, sha256: stored.sha256 } };
      expect(validateContract('RunManifest', manifest)).toMatchObject({ ok: true });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('stored Repo Map (#342 phase 2)', () => {
  it('stores a map owner-only, cross-run, and reads it back verified against the digest', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-repo-map-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      const value = repoMap();
      const stored = store.saveRepoMap(value);

      expect(stored.path).toBe(join(store.root, '.repo-maps', 'RM-20261227-demo', 'v1.json'));
      expect(stored.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(readFileSync(stored.path, 'utf8')).toContain('"mapVersion": 1');
      if (process.platform !== 'win32') expect(statSync(stored.path).mode & 0o777).toBe(0o600);

      expect(store.readRepoMap('RM-20261227-demo')).toEqual(value);
      expect(store.readRepoMap('RM-20261227-demo', { mapVersion: 1, sha256: stored.sha256 })).toEqual(value);
      expect(() => store.readRepoMap('RM-20261227-demo', { sha256: 'b'.repeat(64) })).toThrow(/does not match the digest/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps every version: a newer version never overwrites an older one', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-repo-map-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      store.saveRepoMap(repoMap(1));
      const v2 = repoMap(2);
      v2.entries[0]!.confidence = 'inferred';
      store.saveRepoMap(v2);

      expect(store.listRepoMapVersions('RM-20261227-demo')).toEqual([1, 2]);
      expect(store.readRepoMap('RM-20261227-demo', { mapVersion: 1 }).entries[0]!.confidence).toBe('verified');
      expect(store.readRepoMap('RM-20261227-demo').mapVersion).toBe(2);
      expect(() => store.saveRepoMap(repoMap(1))).toThrow(/never overwritten/);
      expect(() => store.readRepoMap('RM-20261227-demo', { mapVersion: 3 })).toThrow(/is not stored/);
      expect(() => store.readRepoMap('RM-99999999-none')).toThrow(/No stored version/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses maps whose entries do not hold together', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-repo-map-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      const duplicate = repoMap();
      duplicate.entries.push({ ...duplicate.entries[0]! });
      expect(() => store.saveRepoMap(duplicate)).toThrow(/two entries with id/);

      const dangling = repoMap();
      dangling.entries[1]!.dependsOn = ['no-such-entry'];
      expect(() => store.saveRepoMap(dangling)).toThrow(/depends on unknown entry/);

      const orphanChallenge = repoMap();
      orphanChallenge.challenges.push({ entryId: 'no-such-entry', challenger: 'reviewer', at: '2026-12-27T11:00:00.000Z', outcome: 'unresolved', note: 'Is this right?' });
      expect(() => store.saveRepoMap(orphanChallenge)).toThrow(/challenge for unknown entry/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a map over the size bound', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-repo-map-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      const huge = repoMap();
      huge.entries[0]!.summary = 'x'.repeat(MAX_REPO_MAP_BYTES);
      expect(() => store.saveRepoMap(huge)).toThrow(/exceeds/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
