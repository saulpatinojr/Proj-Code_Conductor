import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, runSecondOpinionScenarios, type SecondOpinionScenario } from '../../packages/runtime/src/index.js';
import type { HarnessAdapter, HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// The stuck trigger's paired fixture (#357 phase 4): four scripted scenarios
// through the real runtime, asserted as one readout — fired and followed,
// fired and declined with a written reason, silent on a single failure, and
// escalated when no provider is unused.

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

describe('stuck trigger paired fixture (#357 phase 4)', () => {
  it('shows the trigger firing, following, declining, staying silent, and escalating across four scripted runs', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-second-opinion-pair-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const task = createTask('Change the orders schema', 'R1', resolve('.'));
      const { readout } = await runSecondOpinionScenarios(resolve('.'), { task }, {
        execute: true,
        store,
        worktrees: new SandboxWorktrees(temp),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }),
        isHarnessTrusted: () => true,
        approver: { decide: async () => ({ approved: true, approver: 'test' }) },
        adaptersFor: (scenario: SecondOpinionScenario) => {
          const codex = scenario === 'single-failure' ? new FlakyBuilder('codex', 'openai') : new FailingBuilder('codex', 'openai');
          const adapters = new Map<string, HarnessAdapter>([['codex', codex], ['claude', new FakeAdapter('claude', 'anthropic')]]);
          if (scenario !== 'no-unused-provider') {
            adapters.set('kiro', new OpinionAdapter());
            adapters.set('copilot', new OpinionAdapter('copilot', 'github'));
          }
          return adapters;
        },
      });
      expect(readout.note).toMatch(/Scripted fixture runs/);
      const byScenario = new Map(readout.scenarios.map((entry) => [entry.scenario, entry]));
      const followed = byScenario.get('fired-followed');
      expect(followed?.fired).toBe(true);
      expect(followed?.provider).toBe('github');
      expect(followed?.occurrences).toBe(2);
      expect(followed?.afterCompletion).toEqual({ noteVersion: 2, followed: true, cleared: true });
      const declined = byScenario.get('fired-declined');
      expect(declined?.fired).toBe(true);
      expect(declined?.afterCompletion?.followed).toBe(false);
      expect(declined?.afterCompletion?.reason).toMatch(/load-bearing/);
      expect(declined?.afterCompletion?.cleared).toBe(true);
      const single = byScenario.get('single-failure');
      expect(single?.fired).toBe(false);
      expect(single?.escalated).toBe(false);
      const noProvider = byScenario.get('no-unused-provider');
      expect(noProvider?.fired).toBe(false);
      expect(noProvider?.escalated).toBe(true);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);
});
