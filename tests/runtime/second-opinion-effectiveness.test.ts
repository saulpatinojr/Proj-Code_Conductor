import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, executeTask, summarizeSecondOpinionEffectiveness } from '../../packages/runtime/src/index.js';
import type { HarnessAdapter, HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// The effectiveness readout (#365 phase 2): over a store of completed runs,
// do second opinions actually unstick runs? Two scripted runs — one follows
// the opinion and clears, one declines and does not — plus the empty store.

const BLOCKER = 'orders reader: expected 2 to be 3';
const RERUN_MARKER = 'A second opinion was sought on the error that stopped this assignment';

function outcome(adapter: FakeAdapter, request: HarnessExecutionRequest, payload: Record<string, unknown>): HarnessExecutionOutcome {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: adapter.id, surface: adapter.executionSurface, command: adapter.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
}

class LoopBuilder extends FakeAdapter {
  constructor(private behaviour: 'followed' | 'declined') { super('codex', 'openai'); }
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role !== 'builder') return super.execute(request);
    if (!request.prompt.includes(RERUN_MARKER)) {
      return outcome(this, request, { status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [BLOCKER], recommendation: 'changes_required' });
    }
    const noteId = /Second Opinion Note (SO-[A-Za-z0-9-]+)/.exec(request.prompt)?.[1] ?? 'SO-unknown';
    if (this.behaviour === 'followed') {
      return outcome(this, request, { status: 'completed', changes: ['src/orders-reader.ts'], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review', secondOpinionDecision: { noteId, followed: true } });
    }
    return outcome(this, request, { status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [BLOCKER], recommendation: 'changes_required', secondOpinionDecision: { noteId, followed: false, reason: 'Fixing the schema type instead.' } });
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

describe('second-opinion effectiveness readout (#365 phase 2)', () => {
  it('reports an empty store as all zeros', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-so-effectiveness-empty-'));
    try {
      const readout = summarizeSecondOpinionEffectiveness(new RunStore(join(temp, 'runs')));
      expect(readout.notes).toEqual({ total: 0, open: 0, completed: 0 });
      expect(readout.runsWithNotes).toBe(0);
      expect(readout.byProvider).toEqual([]);
      expect(readout.byRisk).toEqual([]);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('aggregates decisions and outcomes across runs, by provider and by risk', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-so-effectiveness-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const base = { execute: true, store, gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true, approver: { decide: async () => ({ approved: true, approver: 'test' }) } };
      const run = async (behaviour: 'followed' | 'declined', suffix: string) => {
        const task = createTask('Fix the failing orders reader test', 'R1', resolve('.'));
        await executeTask(resolve('.'), { ...task, id: `${task.id}-${suffix}` }, {
          ...base,
          worktrees: new SandboxWorktrees(join(temp, suffix)),
          adapters: new Map<string, HarnessAdapter>([
            ['codex', new LoopBuilder(behaviour)],
            ['claude', new FakeAdapter('claude', 'anthropic')],
            ['kiro', new OpinionAdapter()],
          ]),
        });
      };
      await run('followed', 'followed');
      await run('declined', 'declined');
      const readout = summarizeSecondOpinionEffectiveness(store);
      expect(readout.runsWithNotes).toBe(2);
      expect(readout.notes).toEqual({ total: 2, open: 0, completed: 2 });
      expect(readout.decisions).toEqual({ followed: 1, declined: 1, unstated: 0 });
      expect(readout.outcomes).toEqual({ cleared: 1, notCleared: 1, unrecorded: 0 });
      expect(readout.matrix).toEqual({ followedCleared: 1, followedNotCleared: 0, declinedCleared: 0, declinedNotCleared: 1 });
      expect(readout.byProvider).toEqual([{ provider: 'aws', harness: 'kiro', notes: 2, followed: 1, declined: 1, cleared: 1, notCleared: 1 }]);
      expect(readout.byRisk).toEqual([{ risk: 'R1', notes: 2, cleared: 1, notCleared: 1 }]);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);
});
