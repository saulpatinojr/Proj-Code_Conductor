import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessAdapter, HarnessExecutionRequest, HarnessExecutionOutcome } from '../../packages/adapters/src/index.js';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, runMappingPair, type MappingPairFixture } from '../../packages/runtime/src/index.js';
import type { Approver } from '../../packages/policy/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// Paired mapped vs unmapped runs (#342 phase 5): the same fixture task runs with the
// mapper live and with the mapping step waived, and the readout prices the difference —
// missed dependencies, unexpected files, rework, review findings, and ledger cost per
// billing type. The seats are scripted: the builder updates the schema's reader only
// when its prompt says a mapper mapped the run, and the reviewer flags the miss only
// in the waived arm — the fixture models the failure the seat exists to prevent, and
// the readout must measure it.

const approveAll: Approver = { decide: async () => ({ approved: true, approver: 'test' }) };

function outcome(adapter: FakeAdapter, request: HarnessExecutionRequest, payload: Record<string, unknown>): HarnessExecutionOutcome {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: adapter.id, surface: adapter.executionSurface, command: adapter.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
}

class BuilderAdapter extends FakeAdapter {
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    const write = (path: string, text: string) => { const full = join(request.cwd, path); mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, text); };
    write('schema/orders.json', '{ "version": 2 }\n');
    if (request.prompt.includes('a mapper seat is mapping')) write('src/orders-reader.ts', 'export const ordersSchemaVersion = 2;\n');
    return outcome(this, request, { status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review' });
  }
}

class SeatAdapter extends FakeAdapter {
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
          entries: [
            { id: 'orders-schema', kind: 'file', path: 'schema/orders.json', summary: 'The orders schema the task changes', confidence: 'verified' },
            { id: 'orders-reader', kind: 'file', path: 'src/orders-reader.ts', summary: 'Reads the orders schema and must change with it', dependsOn: ['orders-schema'], confidence: 'verified' },
          ],
          challenges: [],
        },
      });
    }
    if (request.assignment.role === 'reviewer') {
      const waived = request.prompt.includes('the mapping step was waived');
      return outcome(this, request, {
        status: 'completed', changes: [], tests: [], evidence: [],
        findings: waived ? [{ id: 'F-1', severity: 'high', summary: 'The change did not update src/orders-reader.ts, which reads the orders schema', evidenceIds: [], blocking: false }] : [],
        risks: [], blockers: [], recommendation: waived ? 'changes_required' : 'ready',
      });
    }
    return super.execute(request);
  }
}

describe('paired mapped vs unmapped runs (#342 phase 5)', () => {
  it('prices the difference: the unmapped arm misses the dependency and draws the finding', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-mapping-pair-'));
    try {
      const adapters = new Map<string, HarnessAdapter>([['codex', new BuilderAdapter('codex', 'openai')], ['claude', new SeatAdapter('claude', 'anthropic')]]);
      const store = new RunStore(temp);
      const fixture: MappingPairFixture = {
        task: createTask('Change the orders schema and keep its readers consistent', 'R1', resolve('.')),
        expectedFiles: ['schema/orders.json', 'src/orders-reader.ts'],
        dependencyFiles: ['src/orders-reader.ts'],
      };
      const { readout } = await runMappingPair(resolve('.'), fixture, {
        execute: true, adapters, store, worktrees: new SandboxWorktrees(temp),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true, approver: approveAll,
      });

      expect(readout.seatStatus).toBe('probation');
      expect(readout.note).toMatch(/success bar is the owner's to set/);

      // The mapped arm: the trigger fired, a map was produced and bound, and the
      // builder's change covered the dependency.
      expect(readout.mapped.mappingState).toBe('required');
      expect(readout.mapped.repoMap).toEqual({ mapId: 'RM-20261228-orders-fixture', mapVersion: 1 });
      expect(readout.mapped.changedFiles).toEqual(['schema/orders.json', 'src/orders-reader.ts']);
      expect(readout.mapped.missedDependencies).toEqual([]);
      expect(readout.mapped.unexpectedFiles).toEqual([]);
      expect(readout.mapped.reviewFindings.total).toBe(0);

      // The unmapped arm: the waiver is on its plan, the dependency was missed, and
      // the reviewer found it — the rework the map exists to prevent.
      expect(readout.unmapped.mappingState).toBe('waived');
      expect(readout.unmapped.repoMap).toBeUndefined();
      expect(readout.unmapped.changedFiles).toEqual(['schema/orders.json']);
      expect(readout.unmapped.missedDependencies).toEqual(['src/orders-reader.ts']);
      expect(readout.unmapped.unexpectedFiles).toEqual([]);
      expect(readout.unmapped.reviewFindings.total).toBe(1);
      expect(readout.unmapped.reviewFindings.bySeverity).toEqual({ high: 1 });
      expect(readout.unmapped.rework.changesRequiredResults).toBeGreaterThanOrEqual(1);

      // Cost, per billing type and never blended: the mapped arm pays for the extra
      // seat; every entry names its billing type.
      const calls = (arm: typeof readout.mapped) => arm.cost.reduce((sum, entry) => sum + entry.calls, 0);
      expect(calls(readout.mapped)).toBeGreaterThan(calls(readout.unmapped));
      for (const arm of [readout.mapped, readout.unmapped]) {
        expect(arm.cost.length).toBeGreaterThanOrEqual(1);
        for (const entry of arm.cost) expect(['subscription', 'api', 'local', 'unknown']).toContain(entry.billing);
        expect(arm.rework.builderCalls).toBe(1);
        expect(arm.rework.extraBuilderCalls).toBe(0);
      }
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
