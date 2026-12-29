import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, runReviewScenarios, type ReviewScenario } from '../../packages/runtime/src/index.js';
import type { HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// The review system's paired fixture (#351 phase 5): scripted seats, one scenario
// per record state. The readout must show the gate holding on an open blocking
// finding, passing after the fix is recorded, passing on a waiver, and refusing a
// stale review — and it must say, in its own note, that these are fixtures.

const FILES = ['schema/orders.json', 'src/orders-reader.ts', 'src/orders-writer.ts'];
const STALE_COMMIT = 'f'.repeat(40);

function outcome(adapter: FakeAdapter, request: HarnessExecutionRequest, payload: Record<string, unknown>): HarnessExecutionOutcome {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: adapter.id, surface: adapter.executionSurface, command: adapter.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
}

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

class ScenarioReviewerAdapter extends FakeAdapter {
  constructor(private readonly scenario: ReviewScenario) { super('kiro', 'aws', 'fake-kiro', 'acp'); }
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role === 'run_reviewer') {
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: request.cwd, encoding: 'utf8' }).trim();
      const finding = { id: 'F-1', class: 'blocking', summary: 'The orders reader still parses the old schema shape at the seam', raisedBy: 'run_reviewer-kiro' };
      const findings = this.scenario === 'open-blocking' ? [{ ...finding, disposition: 'open' }]
        : this.scenario === 'fixed' ? [{ ...finding, disposition: 'fixed' }]
        : this.scenario === 'waived' ? [{ ...finding, disposition: 'waived', waiver: { reason: 'The old reader is retired in this same change; the seam is dead code.', by: 'run_reviewer-kiro' } }]
        : [{ ...finding, disposition: 'fixed' }];
      return outcome(this, request, {
        status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'ready',
        reviewRecord: {
          version: 1, recordId: `RR-20261228-scenario-${this.scenario}`, recordVersion: 1,
          scope: 'run', round: 1,
          changeSet: { commit: this.scenario === 'stale' ? STALE_COMMIT : commit },
          reviewer: { agentId: 'run_reviewer-kiro', role: 'run_reviewer', harness: 'kiro', provider: 'aws' },
          independence: { statement: 'Reserved at planning; held no other seat in this run.' },
          checkInputs: [{ kind: 'tests', summary: 'Fixture gates passed' }],
          findings, createdAt: new Date().toISOString(),
        },
      });
    }
    return super.execute(request);
  }
}

describe('review pair fixture (#351 phase 5)', () => {
  it('shows the gate holding, closing after a fix and on a waiver, and refusing a stale review', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-pair-'));
    try {
      const worktrees = new SandboxWorktrees(temp);
      const store = new RunStore(join(temp, 'runs'));
      const task = { ...createTask('Change the orders schema and keep its readers consistent', 'R1', resolve('.')), id: 'T-REVIEW-PAIR' };
      const { readout } = await runReviewScenarios(resolve('.'), { task, files: FILES }, {
        execute: true,
        store, worktrees,
        adaptersFor: (scenario) => new Map([
          ['codex', new BuilderAdapter('codex', 'openai')],
          ['claude', new MapperAdapter('claude', 'anthropic')],
          ['kiro', new ScenarioReviewerAdapter(scenario)],
        ]),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }),
        isHarnessTrusted: () => true,
        approver: { decide: async () => ({ approved: true, approver: 'test' }) },
      });
      const byScenario = new Map(readout.scenarios.map((scenario) => [scenario.scenario, scenario]));
      const open = byScenario.get('open-blocking');
      expect(open?.gateDecision).toBe('block');
      expect(open?.gateReasons.join(' ')).toMatch(/blocking finding F-1 is still open/);
      expect(open?.mergeDecision).toBe('changes_required');
      expect(open?.findings).toMatchObject({ raised: 1, open: 1 });
      // The fix path: the finding recorded fixed on the record's next version, and
      // the same gate judgement then passes.
      expect(open?.afterFix).toEqual({ recordVersion: 2, gateDecision: 'pass' });
      const fixed = byScenario.get('fixed');
      expect(fixed?.gateDecision).toBe('pass');
      expect(fixed?.findings).toMatchObject({ raised: 1, fixed: 1 });
      const waived = byScenario.get('waived');
      expect(waived?.gateDecision).toBe('pass');
      expect(waived?.findings).toMatchObject({ raised: 1, waived: 1 });
      const stale = byScenario.get('stale');
      expect(stale?.gateDecision).toBe('block');
      expect(stale?.gateReasons.join(' ')).toMatch(/stale/);
      expect(stale?.mergeDecision).toBe('changes_required');
      expect(readout.note).toMatch(/Scripted fixture runs/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180_000);
});
