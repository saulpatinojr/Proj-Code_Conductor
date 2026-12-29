import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore, decideReviewGate } from '../../packages/evidence/src/index.js';
import { createTask, executeTask } from '../../packages/runtime/src/index.js';
import { importRunManifest } from '../../packages/runtime/src/import.js';
import type { HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import type { PlanRunReview, ReviewGateDecision, ReviewRecord } from '../../packages/schemas/src/index.js';
import { FakeAdapter, SandboxWorktrees, WritingAdapter } from './fixtures.js';
import { writeFileSync } from 'node:fs';

// The done gate (#351 phase 4): a run is reported done only when fresh review
// evidence exists for its final integrated change set. The gate judges the stored
// Review Records — presence, scope coverage, freshness, closure, round count —
// inside the runtime, records its decision as a run artifact, and the readiness
// path consults it. It fails closed.

const COMMIT = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const AT = '2026-12-28T15:00:00.000Z';

function record(overrides: Partial<ReviewRecord> = {}): ReviewRecord {
  return {
    version: 1, recordId: 'RR-20261228-gate-fixture', recordVersion: 1,
    scope: 'run', runId: 'CC-TEST', round: 1,
    changeSet: { commit: COMMIT },
    reviewer: { agentId: 'run_reviewer-kiro', role: 'run_reviewer', harness: 'kiro', provider: 'aws' },
    independence: { statement: 'Reserved at planning; held no other seat.' },
    checkInputs: [], findings: [],
    createdAt: AT,
    ...overrides,
  };
}
function entry(r: ReviewRecord) {
  return { record: r, reference: { recordId: r.recordId, recordVersion: r.recordVersion, scope: r.scope, sha256: 'c'.repeat(64) } };
}
function gate(overrides: Partial<Parameters<typeof decideReviewGate>[0]> = {}): ReviewGateDecision {
  return decideReviewGate({ runId: 'CC-TEST', risk: 'R1', runReview: { state: 'reserved', reasons: [] } as PlanRunReview, records: [], currentCommits: [COMMIT], decidedAt: AT, ...overrides });
}

describe('decideReviewGate (#351 phase 4)', () => {
  it('takes no gate at R0 and leaves R4 to the human', () => {
    expect(gate({ risk: 'R0' }).decision).toBe('not_required');
    expect(gate({ risk: 'R4' }).decision).toBe('human');
  });

  it('blocks a reserved run with no run-scoped record, and with only a task-scoped one', () => {
    expect(gate().decision).toBe('block');
    expect(gate().reasons.join(' ')).toMatch(/No run-scoped Review Record/);
    const taskOnly = gate({ records: [entry(record({ scope: 'task', taskId: 'T-1' }))] });
    expect(taskOnly.decision).toBe('block');
  });

  it('passes a reserved run whose run record is current and closed', () => {
    const decision = gate({ records: [entry(record())] });
    expect(decision.decision).toBe('pass');
    expect(decision.records).toHaveLength(1);
    expect(decision.records[0]?.recordId).toBe('RR-20261228-gate-fixture');
  });

  it('blocks when the covering record is stale, unclosed, or past the round cap', () => {
    expect(gate({ records: [entry(record({ changeSet: { commit: OTHER } }))] }).reasons.join(' ')).toMatch(/stale/);
    const open = gate({ records: [entry(record({ findings: [{ id: 'F-1', class: 'blocking', summary: 'Seam broken', raisedBy: 'run_reviewer-kiro', disposition: 'open' }] }))] });
    expect(open.decision).toBe('block');
    expect(open.reasons.join(' ')).toMatch(/blocking finding F-1 is still open/);
    expect(gate({ records: [entry(record({ round: 3 }))] }).reasons.join(' ')).toMatch(/exceeds the 2-round cap/);
  });

  it('blocks when the final change set cannot be established', () => {
    const decision = gate({ records: [entry(record())], currentCommits: [] });
    expect(decision.decision).toBe('block');
    expect(decision.reasons.join(' ')).toMatch(/could not be established/);
  });

  it('lets a doubled run be covered by the task review record at any scope', () => {
    const doubled: PlanRunReview = { state: 'doubled', reasons: [] };
    const decision = gate({ runReview: doubled, records: [entry(record({ scope: 'task', taskId: 'T-1' }))] });
    expect(decision.decision).toBe('pass');
    expect(gate({ runReview: doubled }).decision).toBe('block');
  });
});

describe('the stored gate decision (#351 phase 4)', () => {
  it('round-trips with its digest and is never overwritten', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-gate-store-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const decision = gate({ records: [entry(record())] });
      const stored = store.saveReviewGateDecision(decision);
      expect(store.readReviewGateDecision('CC-TEST', { sha256: stored.sha256 }).decision).toBe('pass');
      expect(() => store.readReviewGateDecision('CC-TEST', { sha256: 'd'.repeat(64) })).toThrow(/does not match the digest/);
      expect(() => store.saveReviewGateDecision(decision)).toThrow(/never overwritten/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses an imported manifest carrying a gate reference', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-gate-import-'));
    try {
      const file = join(temp, 'run-manifest.json');
      writeFileSync(file, JSON.stringify({
        runId: 'wf-gate', task: { id: 'wf-gate', objective: 'Imported', acceptanceCriteria: [], risk: 'R1', constraints: [], createdAt: '2026-10-08T06:00:00Z' },
        assignments: [{ id: 'wf-gate:a', taskId: 'wf-gate', agentId: 'specialist-claude', role: 'specialist', stance: 'neutral', provider: 'anthropic', harness: 'claude', billingChannel: 'subscription', authority: ['recommend'], dependsOn: [] }],
        results: [{ taskId: 'wf-gate', assignmentId: 'wf-gate:a', agentId: 'specialist-claude', role: 'specialist', stance: 'neutral', provider: 'anthropic', harness: 'claude', billingChannel: 'subscription', status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review' }],
        gates: [],
        reviewGate: { decision: 'pass', sha256: 'e'.repeat(64) },
      }));
      expect(() => importRunManifest(file, { store: new RunStore(join(temp, 'runs')), source: 'test' })).toThrow(/review gate/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});

class ReviewerAdapter extends FakeAdapter {
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role === 'reviewer') {
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: request.cwd, encoding: 'utf8' }).trim();
      const message = `CC_RESULT_JSON:${JSON.stringify({
        status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'ready',
        reviewRecord: {
          version: 1, recordId: 'RR-20261228-gate-fixture', recordVersion: 1,
          scope: 'task', taskId: request.task?.id ?? 'T-1', round: 1,
          changeSet: { commit },
          reviewer: { agentId: request.assignment.agentId, role: 'reviewer', harness: 'claude', provider: 'anthropic' },
          independence: { statement: 'The reviewer did not implement the change.' },
          checkInputs: [], findings: [], createdAt: new Date().toISOString(),
        },
      })}\n`;
      return { harness: this.id, surface: this.executionSurface, command: this.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
    }
    return super.execute(request);
  }
}

describe('the gate in a run (#351 phase 4)', () => {
  async function runFixture(withRecord: boolean) {
    const temp = mkdtempSync(join(tmpdir(), 'cc-gate-run-'));
    const worktrees = new SandboxWorktrees(temp);
    const store = new RunStore(join(temp, 'runs'));
    const task = { ...createTask('Fix a typo in the readme', 'R1', resolve('.')), id: withRecord ? 'T-GATE-PASS' : 'T-GATE-BLOCK' };
    const outcomeRun = await executeTask(resolve('.'), task, {
      execute: true,
      adapters: new Map([['codex', new WritingAdapter('codex', 'openai')], ['claude', withRecord ? new ReviewerAdapter('claude', 'anthropic') : new FakeAdapter('claude', 'anthropic')]]),
      store, worktrees,
      gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }),
      isHarnessTrusted: () => true,
      approver: { decide: async () => ({ approved: true, approver: 'test' }) },
    });
    return { temp, store, outcomeRun };
  }

  it('passes a doubled run whose task review record is current and closed', async () => {
    const { temp, store, outcomeRun } = await runFixture(true);
    try {
      expect(outcomeRun.plan.planReview.runReview?.state).toBe('doubled');
      expect(outcomeRun.manifest.reviewGate?.decision).toBe('pass');
      const stored = store.readReviewGateDecision(outcomeRun.plan.runId, { sha256: outcomeRun.manifest.reviewGate?.sha256 });
      expect(stored.decision).toBe('pass');
      expect(stored.records[0]?.recordId).toBe('RR-20261228-gate-fixture');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('blocks a doubled run with no review record, and the run does not report ready', async () => {
    const { temp, outcomeRun } = await runFixture(false);
    try {
      expect(outcomeRun.manifest.reviewGate?.decision).toBe('block');
      expect(outcomeRun.manifest.mergeDecision?.decision).toBe('changes_required');
      expect(outcomeRun.manifest.mergeDecision?.rationale).toMatch(/review gate blocks this run/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
