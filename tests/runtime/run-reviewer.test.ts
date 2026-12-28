import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { loadConfiguration } from '../../packages/policy/src/index.js';
import { assignmentPrompt, createTask, executeTask, planTask } from '../../packages/runtime/src/index.js';
import { parseAgentResult } from '../../packages/runtime/src/result.js';
import type { HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import type { AgentAssignment, ReviewRecord } from '../../packages/schemas/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

function outcome(adapter: FakeAdapter, request: HarnessExecutionRequest, payload: Record<string, unknown>): HarnessExecutionOutcome {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: adapter.id, surface: adapter.executionSurface, command: adapter.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
}

function assignment(role: string, harness: string, authority: string[]): AgentAssignment {
  return { id: `A-${role}-${harness}`, taskId: 'T-1', agentId: `${role}-${harness}`, role, stance: 'critical', provider: 'aws', harness, surface: 'cli', billingChannel: 'subscription', authority, dependsOn: [] };
}

function resultOutcome(payload: unknown) {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: 'kiro', surface: 'cli' as const, command: 'kiro', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: '', finishedAt: '', timedOut: false } as const;
}

// The run-level reviewer seat (#351 phase 3, ruling A + E): at planning one lab is
// reserved that does nothing else in the run; it reviews the final integrated change
// set at the seams and returns a run-scoped Review Record. Single-implementer runs
// double the task review; when every lab contributed, the least contributor holds
// the review as a disclosed fallback.

const FILES = ['schema/orders.json', 'src/orders-reader.ts', 'src/orders-writer.ts'];

function runRecord(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    version: 1, recordId: 'RR-20261228-orders-fixture', recordVersion: 1,
    scope: 'run', round: 1,
    changeSet: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
    reviewer: { agentId: 'run_reviewer-kiro', role: 'run_reviewer', harness: 'kiro', provider: 'aws' },
    independence: { statement: 'The reviewer was reserved at planning and held no other seat in this run.' },
    checkInputs: [{ kind: 'tests', summary: 'Fixture gates passed' }],
    findings: [],
    createdAt: '2026-12-28T12:00:00.000Z',
    ...overrides,
  };
}

describe('run_reviewer role (#351 phase 3)', () => {
  it('is a read-only reviewing role with seams-only instructions', () => {
    const roles = loadConfiguration<{ roles: Record<string, { stance?: string; may_modify_code?: boolean; may_review?: boolean; instructions?: string[] }> }>(resolve('.'), 'roles').document;
    const role = roles.roles['run_reviewer'];
    expect(role).toBeDefined();
    expect(role!.may_modify_code).toBe(false);
    expect(role!.may_review).toBe(true);
    expect((role!.instructions ?? []).join(' ')).toMatch(/integration seams/);
    expect((role!.instructions ?? []).join(' ')).toMatch(/Never implement, map or task-review/);
  });
});

describe('the planner reservation (#351 phase 3)', () => {
  it('doubles the task review on a plain single-implementer R1 run', () => {
    const task = createTask('Fix a typo in the orders reader', 'R1');
    const plan = planTask(process.cwd(), task);
    expect(plan.planReview.runReview?.state).toBe('doubled');
    expect(plan.assignments.some((assignment) => assignment.role === 'run_reviewer')).toBe(false);
  });

  it('takes no run-level review at R0 and leaves it to the human at R4', () => {
    expect(planTask(process.cwd(), createTask('Trivial cleanup', 'R0')).planReview.runReview?.state).toBe('not_required');
    const r4 = planTask(process.cwd(), createTask('Drop the production database', 'R4'));
    expect(r4.planReview.runReview?.state).toBe('human');
    expect(r4.assignments.some((assignment) => assignment.role === 'run_reviewer')).toBe(false);
  });

  it('reserves a lab that holds no other seat when the mapping trigger fires', () => {
    const task = createTask('Change the orders schema and keep its readers consistent', 'R1');
    const plan = planTask(process.cwd(), task, { mapping: { files: FILES } });
    expect(plan.planReview.runReview?.state).toBe('reserved');
    const seat = plan.assignments.find((assignment) => assignment.role === 'run_reviewer');
    expect(seat).toBeDefined();
    const others = plan.assignments.filter((assignment) => assignment.role !== 'run_reviewer');
    expect(others.some((assignment) => assignment.provider === seat!.provider)).toBe(false);
    expect(plan.planReview.runReview?.reservedProvider).toBe(seat!.provider);
    const builder = plan.assignments.find((assignment) => assignment.role === 'builder');
    expect(seat!.dependsOn).toContain(builder!.id);
    expect(seat!.authority).not.toContain('modify_worktree');
  });

  it('reserves a seat at R3 even without a mapping signal', () => {
    const plan = planTask(process.cwd(), createTask('Rework the payments boundary', 'R3'));
    expect(plan.planReview.runReview?.state).toBe('reserved');
    const seat = plan.assignments.find((assignment) => assignment.role === 'run_reviewer');
    expect(seat).toBeDefined();
    expect(plan.assignments.filter((assignment) => assignment.role !== 'run_reviewer').some((assignment) => assignment.provider === seat!.provider)).toBe(false);
  });

  it('falls back to the least contributor, disclosed, when every available lab contributed', () => {
    const task = createTask('Change the orders schema and keep its readers consistent', 'R1');
    const plan = planTask(process.cwd(), task, { mapping: { files: FILES }, availableHarnesses: new Set(['claude', 'codex']) });
    expect(plan.planReview.runReview?.state).toBe('fallback');
    expect(plan.planReview.runReview?.fallbackProvider).toBe('anthropic');
    expect(plan.planReview.runReview?.fallbackContribution).toMatch(/staffed \d+ assignment\(s\)/);
    const seat = plan.assignments.find((assignment) => assignment.role === 'run_reviewer');
    expect(seat?.provider).toBe('anthropic');
  });

  it('tells the seat it holds the reservation, and other seats that a seat is held', () => {
    const task = createTask('Change the orders schema and keep its readers consistent', 'R1');
    const plan = planTask(process.cwd(), task, { mapping: { files: FILES } });
    const seat = plan.assignments.find((assignment) => assignment.role === 'run_reviewer')!;
    const seatPrompt = assignmentPrompt(task, seat, undefined, [], undefined, 'Run review: you hold this run\'s reserved run-level review seat (aws was reserved at planning and held no other seat in this run). Review the final integrated change set at its seams and return the Review Record at run scope.');
    expect(seatPrompt).toContain('reviewRecord');
    expect(seatPrompt).toContain('reserved run-level review seat');
    const builder = plan.assignments.find((assignment) => assignment.role === 'builder')!;
    const builderPrompt = assignmentPrompt(task, builder, undefined, [], undefined, 'Run review: a run-level reviewer seat is held in this run and reviews the final integrated change set at its seams when implementation is done.');
    expect(builderPrompt).toContain('a run-level reviewer seat is held');
  });
});

describe('result parsing (#351 phase 3)', () => {
  it('carries a well-formed record through and fails closed on a malformed one', () => {
    const parsed = parseAgentResult(assignment('run_reviewer', 'kiro', ['observe', 'recommend']), resultOutcome({ status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'ready', reviewRecord: runRecord() }));
    expect(parsed.status).toBe('completed');
    expect(parsed.reviewRecord?.recordId).toBe('RR-20261228-orders-fixture');
    const bad = parseAgentResult(assignment('run_reviewer', 'kiro', ['observe', 'recommend']), resultOutcome({ status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'ready', reviewRecord: runRecord({ scope: 'branch' as never }) }));
    expect(bad.reviewRecord).toBeUndefined();
  });
});

class BuilderAdapter extends FakeAdapter {
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role === 'builder') {
      const full = join(request.cwd, 'schema/orders.json');
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, '{ "version": 2 }\n');
      return outcome(this, request, { status: 'completed', changes: ['schema/orders.json'], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review' });
    }
    return super.execute(request);
  }
}

class MapperAdapter extends FakeAdapter {
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role === 'mapper') {
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: request.cwd, encoding: 'utf8' }).trim();
      return outcome(this, request, {
        status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review',
        repoMap: {
          version: 1, mapId: 'RM-20261228-orders-fixture', mapVersion: 1,
          scope: 'The orders schema and the code that reads it',
          createdAt: new Date().toISOString(),
          sourceState: { commit, clean: true },
          entries: [{ id: 'orders-schema', kind: 'file', path: 'schema/orders.json', summary: 'The orders schema', confidence: 'verified' }],
          challenges: [],
        },
      });
    }
    return super.execute(request);
  }
}

class RunReviewerAdapter extends FakeAdapter {
  constructor(private readonly withRecord: boolean) { super('kiro', 'aws', 'fake-kiro', 'acp'); }
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role === 'run_reviewer') {
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: request.cwd, encoding: 'utf8' }).trim();
      return outcome(this, request, {
        status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'ready',
        ...(this.withRecord ? { reviewRecord: runRecord({ changeSet: { commit } }) } : {}),
      });
    }
    return super.execute(request);
  }
}

describe('recording the run review (#351 phase 3)', () => {
  it('stores and binds the reserved seat\'s run-scoped record', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-run-reviewer-'));
    try {
      const worktrees = new SandboxWorktrees(temp);
      const store = new RunStore(join(temp, 'runs'));
      const task = { ...createTask('Change the orders schema and keep its readers consistent', 'R1', resolve('.')), id: 'T-RUN-REVIEW' };
      const outcomeRun = await executeTask(resolve('.'), task, {
        execute: true,
        adapters: new Map([['codex', new BuilderAdapter('codex', 'openai')], ['claude', new MapperAdapter('claude', 'anthropic')], ['kiro', new RunReviewerAdapter(true)]]),
        store, worktrees,
        mapping: { files: FILES },
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }),
        isHarnessTrusted: () => true,
        approver: { decide: async () => ({ approved: true, approver: 'test' }) },
      });
      expect(outcomeRun.plan.planReview.runReview?.state).toBe('reserved');
      expect(outcomeRun.manifest.reviewRecords).toHaveLength(1);
      expect(outcomeRun.manifest.reviewRecords?.[0]?.scope).toBe('run');
      const seatResult = outcomeRun.manifest.results.find((result) => result.role === 'run_reviewer');
      expect(seatResult?.status).toBe('completed');
      const stored = store.readReviewRecord('RR-20261228-orders-fixture', { sha256: outcomeRun.manifest.reviewRecords?.[0]?.sha256 });
      expect(stored.scope).toBe('run');
      expect(stored.runId).toBe(outcomeRun.plan.runId);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('blocks the reserved seat when it returns no record', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-run-reviewer-'));
    try {
      const worktrees = new SandboxWorktrees(temp);
      const store = new RunStore(join(temp, 'runs'));
      const task = { ...createTask('Change the orders schema and keep its readers consistent', 'R1', resolve('.')), id: 'T-RUN-REVIEW-MISSING' };
      const outcomeRun = await executeTask(resolve('.'), task, {
        execute: true,
        adapters: new Map([['codex', new BuilderAdapter('codex', 'openai')], ['claude', new MapperAdapter('claude', 'anthropic')], ['kiro', new RunReviewerAdapter(false)]]),
        store, worktrees,
        mapping: { files: FILES },
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }),
        isHarnessTrusted: () => true,
        approver: { decide: async () => ({ approved: true, approver: 'test' }) },
      });
      const seatResult = outcomeRun.manifest.results.find((result) => result.role === 'run_reviewer');
      expect(seatResult?.status).toBe('blocked');
      expect(seatResult?.blockers.join(' ')).toMatch(/output contract/);
      expect(outcomeRun.manifest.reviewRecords ?? []).toHaveLength(0);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
