import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { loadConfiguration } from '../../packages/policy/src/index.js';
import { assignmentPrompt, createTask, mapperSeparationProblem, recordRepoMaps, roleInstructions } from '../../packages/runtime/src/index.js';
import { parseAgentResult } from '../../packages/runtime/src/result.js';
import type { AgentAssignment, AgentResult, RepoMap, RunManifest } from '../../packages/schemas/src/index.js';

// The mapper seat (#342 phase 3): a read-only role whose structured result IS a Repo Map.
// The runtime stores the map and binds it to the manifest; the seat may never implement
// what it mapped in the same run.

const map: RepoMap = {
  version: 1, mapId: 'RM-20261228-demo', mapVersion: 1,
  scope: 'Map the repository before planning',
  createdAt: '2026-12-28T10:00:00.000Z',
  sourceState: { commit: 'a'.repeat(40), clean: true },
  entries: [{ id: 'pkg-evidence', kind: 'package', path: 'packages/evidence', summary: 'Run evidence store', confidence: 'verified' }],
  challenges: [],
};

function assignment(role: string, harness: string, authority: string[]): AgentAssignment {
  return { id: `A-${role}-${harness}`, taskId: 'T-1', agentId: `${role}-${harness}`, role, stance: 'neutral', provider: 'anthropic', harness, surface: 'cli', billingChannel: 'subscription', authority, dependsOn: [] };
}

function outcome(payload: unknown) {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: 'claude', surface: 'cli' as const, command: 'claude', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: '', finishedAt: '', timedOut: false } as const;
}

function result(role: string, repoMap?: RepoMap): AgentResult {
  return {
    taskId: 'T-1', assignmentId: `A-${role}-claude`, agentId: `${role}-claude`, role, stance: 'neutral', provider: 'anthropic', harness: 'claude', billingChannel: 'subscription',
    status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review',
    ...(repoMap ? { repoMap } : {}),
  };
}

describe('the mapper role (#342 phase 3)', () => {
  it('is configured read-only, neutral, with the Gemini preference stated and the fallback bench behind it', () => {
    const roles = loadConfiguration<{ roles: Record<string, { stance?: string; may_modify_code?: boolean; may_review?: boolean; preferred_harnesses?: string[] }> }>(resolve('.'), 'roles').document;
    expect(roles.roles.mapper).toMatchObject({ stance: 'neutral', may_modify_code: false, may_review: false });
    expect(roles.roles.mapper!.preferred_harnesses).toEqual(['antigravity', 'claude', 'codex', 'kiro']);
    const rules = roleInstructions(resolve('.'), 'mapper');
    expect(rules.some((rule) => rule.includes('Never modify code'))).toBe(true);
    expect(rules.some((rule) => rule.includes('confidence honestly'))).toBe(true);
  });

  it('keeps the separation: the harness that mapped may not also modify in the same plan', () => {
    const mapperClaude = assignment('mapper', 'claude', ['observe', 'recommend']);
    const builderClaude = assignment('builder', 'claude', ['observe', 'recommend', 'modify_worktree']);
    const builderCodex = assignment('builder', 'codex', ['observe', 'recommend', 'modify_worktree']);
    expect(mapperSeparationProblem([mapperClaude, builderCodex])).toBeUndefined();
    expect(mapperSeparationProblem([mapperClaude])).toBeUndefined();
    expect(mapperSeparationProblem([mapperClaude, builderClaude])).toMatch(/may not implement it in the same run/);
  });
});

describe('mapper prompt and result parsing (#342 phase 3)', () => {
  it('tells the mapper seat its output contract and its input filtering, and no other seat', () => {
    const task = createTask('Map the repository layout', 'R1', resolve('.'));
    const prompt = assignmentPrompt(task, assignment('mapper', 'claude', ['observe', 'recommend']), undefined, roleInstructions(resolve('.'), 'mapper'));
    expect(prompt).toContain('repoMap');
    expect(prompt).toContain('Input filtering for this seat');
    expect(prompt).toContain('Never modify code');
    const builderPrompt = assignmentPrompt(task, assignment('builder', 'claude', ['modify_worktree']), undefined, []);
    expect(builderPrompt).not.toContain('Input filtering for this seat');
  });

  it('carries a well-formed Repo Map through result parsing', () => {
    const parsed = parseAgentResult(assignment('mapper', 'claude', ['observe', 'recommend']), outcome({ status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review', repoMap: map }));
    expect(parsed.status).toBe('completed');
    expect(parsed.repoMap).toEqual(map);
  });

  it('fails closed when the returned map violates the Repo Map contract', () => {
    const bad = { ...map, entries: [{ ...map.entries[0]!, confidence: 'certain' }] };
    const parsed = parseAgentResult(assignment('mapper', 'claude', ['observe', 'recommend']), outcome({ status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review', repoMap: bad }));
    expect(parsed.status).toBe('failed');
    expect(parsed.blockers[0]).toMatch(/contract validation/);
  });
});

describe('recording a run\'s Repo Maps (#342 phase 3)', () => {
  it('stores the mapper\'s map, binds it to the manifest, and journals it', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-mapper-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      const manifest = { runId: 'RUN-9', results: [] } as unknown as RunManifest;
      const mapperResult = result('mapper', map);
      recordRepoMaps(store, 'RUN-9', [mapperResult, result('reviewer')], manifest);

      expect(manifest.repoMap?.mapId).toBe('RM-20261228-demo');
      expect(manifest.repoMap?.mapVersion).toBe(1);
      const stored = store.readRepoMap('RM-20261228-demo', { sha256: manifest.repoMap!.sha256 });
      expect(stored.runId).toBe('RUN-9');
      expect(stored.entries).toHaveLength(1);
      const journal = readFileSync(join(store.root, 'RUN-9', 'events.jsonl'), 'utf8');
      expect(journal).toContain('repo_map.recorded');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('blocks a completed mapper result that returned no map', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-mapper-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      const manifest = { runId: 'RUN-9', results: [] } as unknown as RunManifest;
      const empty = result('mapper');
      recordRepoMaps(store, 'RUN-9', [empty], manifest);
      expect(empty.status).toBe('blocked');
      expect(empty.blockers.join(' ')).toMatch(/no Repo Map/);
      expect(manifest.repoMap).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('records an unstoreable map on its result and binds nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-mapper-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      store.saveRepoMap(map);
      const manifest = { runId: 'RUN-9', results: [] } as unknown as RunManifest;
      const duplicate = result('mapper', map);
      recordRepoMaps(store, 'RUN-9', [duplicate], manifest);
      expect(duplicate.blockers.join(' ')).toMatch(/could not be stored/);
      expect(manifest.repoMap).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
