import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, runMapSurfacingScenarios, type MapSurfacingPairFixture, type MapSurfacingScenario } from '../../packages/runtime/src/index.js';
import type { HarnessAdapter, HarnessExecutionOutcome, HarnessExecutionRequest } from '../../packages/adapters/src/index.js';
import type { Approver } from '../../packages/policy/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// The surfacing pair (#362 phase 2): the builder in this fixture updates the
// dependency file only when the dependency entry's content line is in its
// prompt. The surfaced arm's map names the dependency; the control arm's map
// omits the entry — what an unsurfaced map looks like from the builder's seat.

const approveAll: Approver = { decide: async () => ({ approved: true, approver: 'test' }) };
const READER_LINE = '[inferred] file src/orders-reader.ts';

function outcome(adapter: FakeAdapter, request: HarnessExecutionRequest, payload: Record<string, unknown>): HarnessExecutionOutcome {
  const message = `CC_RESULT_JSON:${JSON.stringify(payload)}\n`;
  return { harness: adapter.id, surface: adapter.executionSurface, command: adapter.command ?? 'fake', args: [], exitCode: 0, signal: null, stdout: message, message, stderr: '', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), timedOut: false };
}

class BuilderAdapter extends FakeAdapter {
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    const write = (path: string, text: string) => { const full = join(request.cwd, path); mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, text); };
    write('schema/orders.json', '{ "version": 2 }\n');
    if (request.prompt.includes(READER_LINE)) write('src/orders-reader.ts', 'export const ordersSchemaVersion = 2;\n');
    return outcome(this, request, { status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review' });
  }
}

class SeatAdapter extends FakeAdapter {
  constructor(id: string, provider: string, private withReaderEntry: boolean, private mapId = 'RM-20261229-surfacing-fixture') { super(id, provider); }
  override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
    if (request.assignment.role === 'mapper') {
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: request.cwd, encoding: 'utf8' }).trim();
      const entries = [
        { id: 'orders-schema', kind: 'file', path: 'schema/orders.json', summary: 'The orders schema the task changes', confidence: 'verified' },
        ...(this.withReaderEntry ? [{ id: 'orders-reader', kind: 'file', path: 'src/orders-reader.ts', summary: 'Reads the orders schema and must change with it', dependsOn: ['orders-schema'], confidence: 'inferred' }] : []),
      ];
      return outcome(this, request, {
        status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'review',
        repoMap: {
          version: 1, mapId: this.mapId, mapVersion: 1,
          scope: 'The orders schema and the code that reads it',
          createdAt: new Date().toISOString(),
          sourceState: { commit, clean: true },
          entries, challenges: [],
        },
      });
    }
    if (request.assignment.role === 'reviewer') {
      const missed = !request.prompt.includes(READER_LINE);
      return outcome(this, request, {
        status: 'completed', changes: [], tests: [], evidence: [],
        findings: missed ? [{ id: 'F-1', severity: 'high', summary: 'The change did not update src/orders-reader.ts, which reads the orders schema', evidenceIds: [], blocking: false }] : [],
        risks: [], blockers: [], recommendation: missed ? 'changes_required' : 'ready',
      });
    }
    return super.execute(request);
  }
}

describe('map surfacing pair (#362 phase 2)', () => {
  it('shows the dependency updated when its entry is surfaced, and missed with a finding when it is not', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-map-surfacing-pair-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const fixture: MapSurfacingPairFixture = {
        task: createTask('Change the database schema for orders', 'R1', resolve('.')),
        dependencyFile: 'src/orders-reader.ts',
      };
      const { readout } = await runMapSurfacingScenarios(resolve('.'), fixture, {
        execute: true, store, worktrees: new SandboxWorktrees(temp),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true, approver: approveAll,
        adaptersFor: (scenario: MapSurfacingScenario) => new Map<string, HarnessAdapter>([
          ['codex', new BuilderAdapter('codex', 'openai')],
          ['claude', new SeatAdapter('claude', 'anthropic', scenario === 'entry-surfaced', scenario === 'entry-surfaced' ? 'RM-20261229-surfacing-fixture' : 'RM-20261229-surfacing-absent')],
          ['kiro', new FakeAdapter('kiro', 'aws', undefined, 'acp')],
        ]),
      });
      const surfaced = readout.scenarios.find((item) => item.scenario === 'entry-surfaced')!;
      const absent = readout.scenarios.find((item) => item.scenario === 'entry-absent')!;
      expect(surfaced.repoMap).toEqual({ mapId: 'RM-20261229-surfacing-fixture', mapVersion: 1 });
      expect(surfaced.dependencyUpdated).toBe(true);
      expect(surfaced.missedDependencyFindings).toBe(0);
      expect(absent.repoMap).toEqual({ mapId: 'RM-20261229-surfacing-absent', mapVersion: 1 });
      expect(absent.dependencyUpdated).toBe(false);
      expect(absent.missedDependencyFindings).toBe(1);
      expect(readout.note).toMatch(/Scripted fixture/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }, 180000);
});
