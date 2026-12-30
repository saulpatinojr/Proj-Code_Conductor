import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, executeTask } from '../../packages/runtime/src/index.js';
import type { HarnessAdapter, HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// Cost report production at run close (#368 phase 2): an R1 run that fires the
// stuck trigger stores a report bound to its manifest, flags and all; an R0
// run records a totals line only.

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

function events(store: RunStore, runId: string): string {
  try { return readFileSync(join(store.runDirectory(runId), 'events.jsonl'), 'utf8'); } catch { return ''; }
}

describe('cost report production at run close (#368 phase 2)', () => {
  it('stores and binds a report for an R1 run, with the trigger firing flagged', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-cost-report-run-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const adapters = new Map<string, HarnessAdapter>([
        ['codex', new LoopBuilder()],
        ['claude', new FakeAdapter('claude', 'anthropic')],
        ['kiro', new OpinionAdapter()],
      ]);
      const outcomeRun = await executeTask(resolve('.'), createTask('Fix the failing orders reader test', 'R1', resolve('.')), {
        execute: true, store, adapters, worktrees: new SandboxWorktrees(temp),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true,
        approver: { decide: async () => ({ approved: true, approver: 'test' }) },
      });
      const reference = outcomeRun.manifest.costReport;
      expect(reference).toBeDefined();
      const report = store.readCostReport(outcomeRun.manifest.runId, { sha256: reference!.sha256 });
      expect(report.runId).toBe(outcomeRun.manifest.runId);
      // Builder (2 attempts + the re-run) + the opinion seat. The reviewer and
      // validator never ran in-loop — their dependency, the builder, had failed —
      // and the internal validator makes no provider call by design.
      expect(report.totals.calls).toBe(4);
      expect(report.seats.some((seat) => seat.role === 'second_opinion')).toBe(true);
      expect(report.secondOpinions).toBe(1);
      expect(report.flags.stuckTriggerFirings).toBe(1);
      expect(report.flags.opinionEscalations).toBe(0);
      // The fixture clients report no tokens, so the totals honestly say partial.
      expect(report.totals.partial).toBe(true);
      expect(report.flags.partialTotals).toBe(true);
      expect(events(store, outcomeRun.manifest.runId)).toContain('cost_report.recorded');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);

  it('records a totals line only for an R0 run', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-cost-report-r0-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const adapters = new Map<string, HarnessAdapter>([
        ['codex', new FakeAdapter('codex', 'openai')],
        ['claude', new FakeAdapter('claude', 'anthropic')],
      ]);
      const outcomeRun = await executeTask(resolve('.'), createTask('Tidy the readme wording', 'R0', resolve('.')), {
        execute: true, store, adapters, worktrees: new SandboxWorktrees(temp),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true,
        approver: { decide: async () => ({ approved: true, approver: 'test' }) },
      });
      expect(outcomeRun.manifest.costReport).toBeUndefined();
      expect(events(store, outcomeRun.manifest.runId)).toContain('cost_report.totals');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);
});
