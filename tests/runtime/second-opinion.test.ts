import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { loadConfiguration } from '../../packages/policy/src/index.js';
import { chooseSecondOpinionProvider, createTask, executeTask } from '../../packages/runtime/src/index.js';
import type { HarnessAdapter, HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// The stuck trigger (#357 phase 3): the same error twice pulls in an outside
// second opinion. These fixture runs script the failure, the retry, and the
// outside seat, and assert what the runtime records — a stored note from an
// unused provider, an escalation when no provider is unused, silence when the
// error happened only once, and no firing at R0.

const BLOCKER = 'orders reader: expected 2 to be 3';

function outcome(adapter: FakeAdapter, request: HarnessExecutionRequest, payload: Record<string, unknown>): HarnessExecutionOutcome {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: adapter.id, surface: adapter.executionSurface, command: adapter.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
}

class FailingBuilder extends FakeAdapter {
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role === 'builder') return outcome(this, request, { status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [BLOCKER], recommendation: 'changes_required' });
    return super.execute(request);
  }
}

class FlakyBuilder extends FakeAdapter {
  private calls = 0;
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role === 'builder') {
      this.calls += 1;
      if (this.calls === 1) return outcome(this, request, { status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [BLOCKER], recommendation: 'changes_required' });
      return outcome(this, request, { status: 'completed', changes: ['fake.txt'], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review' });
    }
    return super.execute(request);
  }
}

class OpinionAdapter extends FakeAdapter {
  constructor(id = 'kiro', provider = 'aws') { super(id, provider, `fake-${id}`, id === 'kiro' ? 'acp' : 'cli'); }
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

const baseOptions = {
  execute: true,
  gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }),
  isHarnessTrusted: () => true,
  approver: { decide: async () => ({ approved: true, approver: 'test' }) },
};

describe('second opinion seat and stuck trigger (#357 phase 3)', () => {
  it('defines the second_opinion role as read-only and review-capable', () => {
    const roles = loadConfiguration<{ roles: Record<string, { stance?: string; may_modify_code?: boolean; may_review?: boolean; may_approve?: boolean; instructions?: string[] }> }>(resolve('.'), 'roles').document;
    const role = roles.roles['second_opinion'];
    expect(role).toBeDefined();
    expect(role?.may_modify_code).toBe(false);
    expect(role?.may_review).toBe(true);
    expect(role?.may_approve).toBe(false);
    expect(role?.instructions?.join(' ')).toMatch(/error slice/);
  });

  it('chooses a provider that held no seat in the run, and none when every provider was used', () => {
    const task = createTask('provider choice fixture', 'R1', resolve('.'));
    const plan = {
      planReview: { state: 'approved' }, runId: 'run-choice', task,
      assignments: [
        { id: 'A-1', taskId: task.id, agentId: 'builder-codex', role: 'builder', stance: 'constructive', provider: 'openai', harness: 'codex', billingChannel: 'subscription', authority: ['modify_worktree'], dependsOn: [] },
        { id: 'A-2', taskId: task.id, agentId: 'reviewer-claude', role: 'reviewer', stance: 'critical', provider: 'anthropic', harness: 'claude', billingChannel: 'subscription', authority: ['observe', 'review'], dependsOn: ['A-1'] },
      ],
    } as never;
    const adapters = new Map<string, HarnessAdapter>([['codex', new FakeAdapter('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')], ['kiro', new OpinionAdapter()]]);
    expect(chooseSecondOpinionProvider(plan, adapters)?.provider).toBe('aws');
    const exhausted = new Map<string, HarnessAdapter>([['codex', new FakeAdapter('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')]]);
    expect(chooseSecondOpinionProvider(plan, exhausted)).toBeUndefined();
  });

  it('fires on the second occurrence and stores the outside provider\'s note', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-second-opinion-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const outcome = await executeTask(resolve('.'), createTask('Change the orders schema', 'R1', resolve('.')), {
        ...baseOptions, store, worktrees: new SandboxWorktrees(temp),
        // Kiro is staffed in this run (the plan reserves it as run-level reviewer),
        // so the outside seat falls to the next unused provider: Copilot.
        adapters: new Map<string, HarnessAdapter>([['codex', new FailingBuilder('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')], ['kiro', new OpinionAdapter()], ['copilot', new OpinionAdapter('copilot', 'github')]]),
      });
      expect(outcome.manifest.secondOpinions).toHaveLength(1);
      const reference = outcome.manifest.secondOpinions![0]!;
      const note = store.readSecondOpinionNote(reference.noteId, { noteVersion: reference.noteVersion, sha256: reference.sha256 });
      expect(note.provider.provider).toBe('github');
      expect(note.occurrences).toHaveLength(2);
      expect(note.kind).toBe('uninterrupted');
      expect(note.diagnosis).toMatch(/string in schema v2/);
      expect(note.decision).toBeUndefined();
      expect(outcome.manifest.results.some((result) => result.role === 'second_opinion')).toBe(true);
      expect(events(store, outcome.plan.runId)).toContain('second_opinion.recorded');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('does not fire when the error happened only once', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-second-opinion-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const outcome = await executeTask(resolve('.'), createTask('Change the orders schema', 'R1', resolve('.')), {
        ...baseOptions, store, worktrees: new SandboxWorktrees(temp),
        adapters: new Map<string, HarnessAdapter>([['codex', new FlakyBuilder('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')], ['kiro', new OpinionAdapter()]]),
      });
      expect(outcome.manifest.secondOpinions).toBeUndefined();
      expect(outcome.manifest.results.some((result) => result.role === 'second_opinion')).toBe(false);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('escalates instead of reusing an involved provider when no unused provider is available', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-second-opinion-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const outcome = await executeTask(resolve('.'), createTask('Change the orders schema', 'R1', resolve('.')), {
        ...baseOptions, store, worktrees: new SandboxWorktrees(temp),
        adapters: new Map<string, HarnessAdapter>([['codex', new FailingBuilder('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')]]),
      });
      expect(outcome.manifest.secondOpinions).toBeUndefined();
      expect(events(store, outcome.plan.runId)).toContain('second_opinion.escalated');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('does not fire at R0', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-second-opinion-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const outcome = await executeTask(resolve('.'), createTask('Trivial change', 'R0', resolve('.')), {
        ...baseOptions, store, worktrees: new SandboxWorktrees(temp),
        adapters: new Map<string, HarnessAdapter>([['codex', new FailingBuilder('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')], ['kiro', new OpinionAdapter()]]),
      });
      expect(outcome.manifest.secondOpinions).toBeUndefined();
      expect(events(store, outcome.plan.runId)).toContain('second_opinion.skipped');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
