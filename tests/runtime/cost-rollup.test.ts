import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, executeTask, summarizeRunCosts } from '../../packages/runtime/src/index.js';
import type { HarnessAdapter, HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// The cost roll-up (#368 phase 3): three scripted runs in one store — an
// ordinary R1 run, an R1 run that fires the stuck trigger, and an R0 run
// (totals only, no report) — aggregated as recorded.

const BLOCKER = 'orders reader: expected 2 to be 3';
const RERUN_MARKER = 'A second opinion was sought on the error that stopped this assignment';

function outcome(adapter: FakeAdapter, request: HarnessExecutionRequest, payload: Record<string, unknown>): HarnessExecutionOutcome {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: adapter.id, surface: adapter.executionSurface, command: adapter.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
}

class LoopBuilder extends FakeAdapter {
  constructor() { super('codex', 'openai'); }
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role !== 'builder') return super.execute(request);
    if (!request.prompt.includes(RERUN_MARKER)) {
      return outcome(this, request, { status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [BLOCKER], recommendation: 'changes_required' });
    }
    const noteId = /Second Opinion Note (SO-[A-Za-z0-9-]+)/.exec(request.prompt)?.[1] ?? 'SO-unknown';
    return outcome(this, request, { status: 'completed', changes: ['src/orders-reader.ts'], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review', secondOpinionDecision: { noteId, followed: true } });
  }
}

class OpinionAdapter extends FakeAdapter {
  constructor() { super('kiro', 'aws', 'fake-kiro', 'acp'); }
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role === 'second_opinion') {
      return outcome(this, request, {
        status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review',
        secondOpinion: { diagnosis: 'The field is a string in schema v2; the reader still coerces it to a number.', recommendation: 'Read the field as a string and drop the coercion.' },
      });
    }
    return super.execute(request);
  }
}

describe('cost roll-up (#368 phase 3)', () => {
  it('reports an empty store as zeros', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-cost-rollup-empty-'));
    try {
      const rollup = summarizeRunCosts(new RunStore(join(temp, 'runs')));
      expect(rollup.runs).toBe(0);
      expect(rollup.runsWithoutReports).toBe(0);
      expect(rollup.totals.calls).toBe(0);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('aggregates stored reports by provider, risk, and role, counting report-less runs apart', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-cost-rollup-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const base = { execute: true, store, gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true, approver: { decide: async () => ({ approved: true, approver: 'test' }) } };
      // Ordinary R1 run: builder + reviewer call providers (the validator is internal).
      const plain = createTask('Rename the orders export', 'R1', resolve('.'));
      await executeTask(resolve('.'), { ...plain, id: `${plain.id}-plain` }, {
        ...base, worktrees: new SandboxWorktrees(join(temp, 'plain')),
        adapters: new Map<string, HarnessAdapter>([['codex', new FakeAdapter('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')]]),
      });
      // Trigger R1 run: builder x3 (two attempts + re-run) + the opinion seat.
      const loop = createTask('Fix the failing orders reader test', 'R1', resolve('.'));
      await executeTask(resolve('.'), { ...loop, id: `${loop.id}-loop` }, {
        ...base, worktrees: new SandboxWorktrees(join(temp, 'loop')),
        adapters: new Map<string, HarnessAdapter>([['codex', new LoopBuilder()], ['claude', new FakeAdapter('claude', 'anthropic')], ['kiro', new OpinionAdapter()]]),
      });
      // R0 run: totals line only, no stored report.
      const tiny = createTask('Tidy the readme wording', 'R0', resolve('.'));
      await executeTask(resolve('.'), { ...tiny, id: `${tiny.id}-tiny` }, {
        ...base, worktrees: new SandboxWorktrees(join(temp, 'tiny')),
        adapters: new Map<string, HarnessAdapter>([['codex', new FakeAdapter('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')]]),
      });
      const rollup = summarizeRunCosts(store);
      expect(rollup.runs).toBe(2);
      expect(rollup.runsWithoutReports).toBe(1);
      // Plain run 2 calls + trigger run 4 calls.
      expect(rollup.totals.calls).toBe(6);
      expect(rollup.totals.partialRuns).toBe(2);
      expect(rollup.byRisk).toEqual([{ risk: 'R1', runs: 2, calls: 6, wallClockMs: expect.any(Number), tokensIn: 0, tokensOut: 0, partialRuns: 2 }]);
      const builder = rollup.byRole.find((line) => line.role === 'builder');
      expect(builder?.calls).toBe(4);
      expect(rollup.secondOpinions).toMatchObject({ firings: 1, escalations: 0, calls: 1 });
      expect(rollup.mapping.calls).toBe(0);
      // Billing classes stay apart: no line blends providers or billing types.
      for (const line of rollup.byProvider) expect(line.provider).not.toMatch(/\//);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);
});
