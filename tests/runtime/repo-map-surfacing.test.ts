import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { MAX_SURFACED_MAP_CHARS, createTask, executeTask, repoMapContentNoteFor } from '../../packages/runtime/src/index.js';
import type { HarnessAdapter, HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import type { AgentAssignment, AgentResult, RepoMap, TaskPlan } from '../../packages/schemas/src/index.js';
import type { Approver } from '../../packages/policy/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// Repo Map surfacing (#362 phase 1): a dependent seat receives the map's content —
// entries, confidence markings, challenges, scope citation — in its prompt, not
// just the news that a map exists. The store remains the source of truth.

const approveAll: Approver = { decide: async () => ({ approved: true, approver: 'test' }) };

const map: RepoMap = {
  version: 1, mapId: 'RM-20261229-orders', mapVersion: 3,
  scope: 'The orders schema and the code that reads it',
  createdAt: '2026-12-29T08:00:00.000Z',
  sourceState: { commit: 'b'.repeat(40), clean: false },
  entries: [
    { id: 'orders-schema', kind: 'file', path: 'schema/orders.json', summary: 'The orders schema the task changes', confidence: 'verified' },
    { id: 'orders-reader', kind: 'file', path: 'src/orders-reader.ts', summary: 'Reads the orders schema and must change with it', dependsOn: ['orders-schema'], confidence: 'inferred' },
    { id: 'orders-cache', kind: 'file', path: 'src/orders-cache.ts', summary: 'May cache schema-shaped data; not yet examined', confidence: 'unknown' },
  ],
  challenges: [{ entryId: 'orders-reader', challenger: 'reviewer-claude', at: '2026-12-29T08:05:00.000Z', outcome: 'upheld', note: 'Reader confirmed to parse the schema directly.' }],
};

function assignment(id: string, role: string, dependsOn: string[]): AgentAssignment {
  return { id, taskId: 'T-1', agentId: `${role}-claude`, role, stance: 'neutral', provider: 'anthropic', harness: 'claude', surface: 'cli', billingChannel: 'subscription', authority: ['observe'], dependsOn };
}

function result(assignmentId: string, repoMap?: RepoMap): AgentResult {
  return {
    taskId: 'T-1', assignmentId, agentId: 'mapper-claude', role: 'mapper', stance: 'neutral', provider: 'anthropic', harness: 'claude', billingChannel: 'subscription',
    status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review',
    ...(repoMap ? { repoMap } : {}),
  };
}

const mapper = assignment('A-1', 'mapper', []);
const builder = assignment('A-2', 'builder', ['A-1']);
const reviewer = assignment('A-3', 'reviewer', ['A-2']);
const bystander = assignment('A-4', 'researcher', []);
const plan = {
  planReview: { state: 'approved' }, runId: 'run-surfacing', task: { id: 'T-1' },
  assignments: [mapper, builder, reviewer, bystander],
} as unknown as TaskPlan;

describe('repo map content note (#362 phase 1)', () => {
  it('surfaces entries, confidence markings, challenges and the scope citation to a direct dependent', () => {
    const note = repoMapContentNoteFor(plan, builder, [result('A-1', map)]);
    expect(note).toContain('Repo Map RM-20261229-orders version 3');
    expect(note).toContain('scope: The orders schema and the code that reads it');
    expect(note).toContain('dirty tree');
    expect(note).toContain('[verified] file schema/orders.json — The orders schema the task changes');
    expect(note).toContain('[inferred] file src/orders-reader.ts — Reads the orders schema and must change with it (depends on: orders-schema)');
    expect(note).toContain('[unknown] file src/orders-cache.ts');
    expect(note).toContain('challenge on entry orders-reader by reviewer-claude: upheld');
    expect(note).toContain('record the disagreement in your result');
  });

  it('reaches a transitive dependent, and no one outside the mapper chain', () => {
    const results = [result('A-1', map)];
    expect(repoMapContentNoteFor(plan, reviewer, results)).toContain('Repo Map content:');
    expect(repoMapContentNoteFor(plan, bystander, results)).toBeUndefined();
    expect(repoMapContentNoteFor(plan, mapper, results)).toBeUndefined();
  });

  it('stays silent when the mapper produced no map, or has not reported yet', () => {
    expect(repoMapContentNoteFor(plan, builder, [result('A-1')])).toBeUndefined();
    expect(repoMapContentNoteFor(plan, builder, [])).toBeUndefined();
  });

  it('bounds an oversized map and says so on the note, naming where the full map lives', () => {
    const big: RepoMap = {
      ...map,
      entries: Array.from({ length: 400 }, (_, i) => ({ id: `e-${i}`, kind: 'file' as const, path: `src/module-${i}.ts`, summary: `Module ${i} with a reasonably long summary line to fill the note`, confidence: 'inferred' as const })),
      challenges: [],
    };
    const note = repoMapContentNoteFor(plan, builder, [result('A-1', big)]);
    expect(note).toBeDefined();
    expect(note!.length).toBeLessThanOrEqual(MAX_SURFACED_MAP_CHARS);
    expect(note).toContain('map content truncated');
    expect(note).toContain('of 400 lines shown');
    expect(note).toContain('in the run store as RM-20261229-orders version 3');
  });
});

function outcome(adapter: FakeAdapter, request: HarnessExecutionRequest, payload: Record<string, unknown>): HarnessExecutionOutcome {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: adapter.id, surface: adapter.executionSurface, command: adapter.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
}

describe('surfacing in a live run (#362 phase 1)', () => {
  it('puts the map content in the builder prompt of a mapped run, and nothing in an unmapped one', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-map-surfacing-'));
    try {
      const prompts = new Map<string, string>();
      class SeatAdapter extends FakeAdapter {
        override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
          prompts.set(request.assignment.role, request.prompt);
          if (request.assignment.role === 'mapper') {
            return outcome(this, request, {
              status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review',
              repoMap: { ...map, sourceState: { commit: 'c'.repeat(40), clean: true } },
            });
          }
          return super.execute(request);
        }
      }
      const adapters = new Map<string, HarnessAdapter>([['codex', new SeatAdapter('codex', 'openai')], ['claude', new SeatAdapter('claude', 'anthropic')]]);
      const store = new RunStore(join(temp, 'runs'));
      const mapped = await executeTask(resolve('.'), createTask('Change the database schema for orders', 'R1', resolve('.')), {
        execute: true, adapters, store, worktrees: new SandboxWorktrees(temp),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true, approver: approveAll,
      });
      expect(mapped.plan.assignments.some((item) => item.role === 'mapper')).toBe(true);
      expect(prompts.get('builder')).toContain('Repo Map content:');
      expect(prompts.get('builder')).toContain('src/orders-reader.ts');
      expect(prompts.get('builder')).toContain('RM-20261229-orders version 3');
      expect(prompts.get('mapper')).not.toContain('Repo Map content:');

      prompts.clear();
      const unmapped = await executeTask(resolve('.'), createTask('Rename a local variable in the orders reader', 'R1', resolve('.')), {
        execute: true, adapters, store, worktrees: new SandboxWorktrees(join(temp, 'second')),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true, approver: approveAll,
      });
      expect(unmapped.plan.assignments.some((item) => item.role === 'mapper')).toBe(false);
      expect(prompts.get('builder')).not.toContain('Repo Map content:');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);
});
