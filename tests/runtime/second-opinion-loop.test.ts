import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, executeTask } from '../../packages/runtime/src/index.js';
import type { HarnessAdapter, HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// Closing the loop (#365 phase 1): when the stuck trigger fires, the failed
// assignment is re-run once with the opinion in its prompt, and the note is
// completed from the re-run's record — the implementer's stated decision and
// whether the error cleared. These fixture runs script the builder's re-run
// three ways: follows and clears; declines and the error recurs (escalation);
// and states no decision (the note records the outcome only).

const BLOCKER = 'orders reader: expected 2 to be 3';
const RERUN_MARKER = 'A second opinion was sought on the error that stopped this assignment';

function outcome(adapter: FakeAdapter, request: HarnessExecutionRequest, payload: Record<string, unknown>): HarnessExecutionOutcome {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: adapter.id, surface: adapter.executionSurface, command: adapter.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
}

type RerunBehaviour = 'followed' | 'declined' | 'silent';

class LoopBuilder extends FakeAdapter {
  constructor(private behaviour: RerunBehaviour) { super('codex', 'openai'); }
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role !== 'builder') return super.execute(request);
    if (!request.prompt.includes(RERUN_MARKER)) {
      return outcome(this, request, { status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [BLOCKER], recommendation: 'changes_required' });
    }
    const noteId = /Second Opinion Note (SO-[A-Za-z0-9-]+)/.exec(request.prompt)?.[1] ?? 'SO-unknown';
    if (this.behaviour === 'followed') {
      return outcome(this, request, { status: 'completed', changes: ['src/orders-reader.ts'], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review', secondOpinionDecision: { noteId, followed: true } });
    }
    if (this.behaviour === 'declined') {
      return outcome(this, request, { status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [BLOCKER], recommendation: 'changes_required', secondOpinionDecision: { noteId, followed: false, reason: 'The coercion is load-bearing for two other readers; fixing the schema type instead.' } });
    }
    return outcome(this, request, { status: 'completed', changes: ['src/orders-reader.ts'], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review' });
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

async function runLoop(behaviour: RerunBehaviour) {
  const temp = mkdtempSync(join(tmpdir(), 'cc-so-loop-'));
  const store = new RunStore(join(temp, 'runs'));
  const adapters = new Map<string, HarnessAdapter>([
    ['codex', new LoopBuilder(behaviour)],
    ['claude', new FakeAdapter('claude', 'anthropic')],
    ['kiro', new OpinionAdapter()],
  ]);
  const outcomeRun = await executeTask(resolve('.'), createTask('Fix the failing orders reader test', 'R1', resolve('.')), {
    execute: true, store, adapters, worktrees: new SandboxWorktrees(temp),
    gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true,
    approver: { decide: async () => ({ approved: true, approver: 'test' }) },
  });
  return { temp, store, outcomeRun };
}

describe('the second opinion, acted on (#365 phase 1)', () => {
  it('ledgers the opinion seat and the re-run once the trigger has run (#368 phase 1)', async () => {
    const { temp, store, outcomeRun } = await runLoop('followed');
    try {
      const reference = outcomeRun.manifest.usageLedger;
      expect(reference).toBeDefined();
      const ledger = store.readUsageLedger(outcomeRun.manifest.runId, reference!.sha256);
      const seat = ledger.entries.find((entry) => entry.role === 'second_opinion');
      expect(seat?.calls).toBe(1);
      const builder = ledger.entries.find((entry) => entry.role === 'builder');
      // Two failed attempts plus the opinion-driven re-run, in the one entry.
      expect(builder?.calls).toBe(3);
      expect(builder?.callRecords.map((call) => call.attempt)).toEqual([1, 2, 3]);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);

  it('completes the note with followed + cleared when the re-run follows the opinion and the error clears', async () => {
    const { temp, store, outcomeRun } = await runLoop('followed');
    try {
      const reference = outcomeRun.manifest.secondOpinions?.[0];
      expect(reference?.noteVersion).toBe(2);
      const note = store.readSecondOpinionNote(reference!.noteId, { noteVersion: 2, sha256: reference!.sha256 });
      expect(note.decision).toEqual({ followed: true });
      expect(note.outcome?.cleared).toBe(true);
      const builderResult = outcomeRun.manifest.results.find((result) => result.role === 'builder');
      expect(builderResult?.status).toBe('completed');
      expect(events(store, outcomeRun.manifest.runId)).toContain('second_opinion.acted');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);

  it('records the decline with its reason, and escalates when the error recurs anyway', async () => {
    const { temp, store, outcomeRun } = await runLoop('declined');
    try {
      const reference = outcomeRun.manifest.secondOpinions?.[0];
      expect(reference?.noteVersion).toBe(2);
      const note = store.readSecondOpinionNote(reference!.noteId, { noteVersion: 2, sha256: reference!.sha256 });
      expect(note.decision?.followed).toBe(false);
      expect(note.decision?.reason).toMatch(/load-bearing/);
      expect(note.outcome?.cleared).toBe(false);
      expect(events(store, outcomeRun.manifest.runId)).toContain('second_opinion.escalated');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);

  it('records the outcome alone when the re-run states no decision', async () => {
    const { temp, store, outcomeRun } = await runLoop('silent');
    try {
      const reference = outcomeRun.manifest.secondOpinions?.[0];
      expect(reference?.noteVersion).toBe(2);
      const note = store.readSecondOpinionNote(reference!.noteId, { noteVersion: 2, sha256: reference!.sha256 });
      expect(note.decision).toBeUndefined();
      expect(note.outcome?.cleared).toBe(true);
      expect(events(store, outcomeRun.manifest.runId)).toContain('second_opinion.decision_missing');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);
});
