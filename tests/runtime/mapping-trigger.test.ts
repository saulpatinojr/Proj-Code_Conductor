import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessAdapter, HarnessExecutionRequest, HarnessExecutionOutcome } from '../../packages/adapters/src/index.js';
import { RunStore } from '../../packages/evidence/src/index.js';
import { boundariesForChangedPaths, createTask, evaluateMappingTrigger, executeTask, mappingWaiverProblem, planTask } from '../../packages/runtime/src/index.js';
import type { Approver } from '../../packages/policy/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// The mapping trigger (#342 phase 4): boundary-first with a 3-file backstop, scaled by
// risk, citable and waivable within its rules, and fired mid-run when a change grows
// past it with no map in place.

const approveAll: Approver = { decide: async () => ({ approved: true, approver: 'test' }) };

describe('the mapping trigger decision (#342 phase 4)', () => {
  it('fires on a declared or signalled boundary at R1, R2 and R3', () => {
    for (const risk of ['R1', 'R2', 'R3'] as const) {
      const decision = evaluateMappingTrigger({ risk, boundaries: ['schema'] });
      expect(decision.required).toBe(true);
      expect(decision.reasons.join(' ')).toMatch(/Crosses a boundary: schema/);
    }
  });

  it('fires on the 3-file backstop and not below it', () => {
    expect(evaluateMappingTrigger({ risk: 'R1', changedFiles: ['a.ts', 'b.ts'] }).required).toBe(false);
    const decision = evaluateMappingTrigger({ risk: 'R2', changedFiles: ['a.ts', 'b.ts', 'c.ts'] });
    expect(decision.required).toBe(true);
    expect(decision.reasons.join(' ')).toMatch(/backstop is 3/);
  });

  it('never requires a map at R0, and is advisory only at R4', () => {
    expect(evaluateMappingTrigger({ risk: 'R0', boundaries: ['schema'], changedFiles: ['a', 'b', 'c'] }).state).toBe('not_required');
    const r4 = evaluateMappingTrigger({ risk: 'R4', boundaries: ['second_repo'] });
    expect(r4.state).toBe('advisory');
    expect(r4.required).toBe(false);
  });

  it('ignores unknown boundary names and stays quiet with no signals', () => {
    const decision = evaluateMappingTrigger({ risk: 'R1', boundaries: ['nonsense'], changedFiles: [] });
    expect(decision).toEqual({ state: 'not_required', required: false, reasons: [] });
  });

  it('reads config and schema boundaries out of changed paths, and nothing else', () => {
    expect(boundariesForChangedPaths(['config/roles.yaml'])).toEqual(['config_policy']);
    expect(boundariesForChangedPaths(['packages/schemas/src/index.ts'])).toEqual(['schema']);
    expect(boundariesForChangedPaths(['docs/contracts.schema.json'])).toEqual(['schema']);
    expect(boundariesForChangedPaths(['src/app.ts', 'README.md'])).toEqual([]);
  });

  it('accepts a reasoned waiver at R1 and R2 and refuses it at R3, R0 and R4', () => {
    expect(mappingWaiverProblem('R1', { reason: 'Tiny, well-understood area', by: 'Saul' })).toBeUndefined();
    expect(mappingWaiverProblem('R2', { reason: 'Tiny, well-understood area', by: 'Saul' })).toBeUndefined();
    expect(mappingWaiverProblem('R3', { reason: 'Skip it', by: 'Saul' })).toMatch(/not waivable at R3/);
    expect(mappingWaiverProblem('R1', { reason: ' ', by: 'Saul' })).toMatch(/must record a reason/);
    expect(mappingWaiverProblem('R4', { reason: 'Skip it', by: 'Saul' })).toMatch(/advisory only/);
  });
});

describe('planning with the mapping trigger (#342 phase 4)', () => {
  const available = new Set(['codex', 'claude', 'kiro']);

  it('staffs a mapper ahead of the builder when the objective crosses a boundary', () => {
    const plan = planTask(resolve('.'), createTask('Change the database schema for orders', 'R1', resolve('.')), { availableHarnesses: available });
    const roles = plan.assignments.map((assignment) => assignment.role);
    expect(roles).toContain('mapper');
    expect(roles.indexOf('mapper')).toBeLessThan(roles.indexOf('builder'));
    const mapper = plan.assignments.find((assignment) => assignment.role === 'mapper')!;
    const builder = plan.assignments.find((assignment) => assignment.role === 'builder')!;
    expect(builder.dependsOn).toContain(mapper.id);
    expect(mapper.provider).not.toBe(builder.provider);
    expect(plan.planReview.mapping?.state).toBe('required');
    expect(plan.planReview.mapping?.reasons.join(' ')).toMatch(/schema/);
  });

  it('staffs no mapper for untriggered work, at R0, or when the backstop is only declared for later', () => {
    const plain = planTask(resolve('.'), createTask('Fix a typo in the readme', 'R1', resolve('.')), { availableHarnesses: available });
    expect(plain.assignments.some((assignment) => assignment.role === 'mapper')).toBe(false);
    expect(plain.planReview.mapping?.state).toBe('not_required');
    const r0 = planTask(resolve('.'), createTask('Change the database schema for orders', 'R0', resolve('.')), { availableHarnesses: available });
    expect(r0.assignments.some((assignment) => assignment.role === 'mapper')).toBe(false);
    expect(r0.planReview.mapping?.state).toBe('not_required');
  });

  it('fires on declared files through the backstop', () => {
    const plan = planTask(resolve('.'), createTask('Tidy the helpers', 'R2', resolve('.')), { availableHarnesses: available, mapping: { files: ['a.ts', 'b.ts', 'c.ts'] } });
    expect(plan.planReview.mapping?.state).toBe('required');
    expect(plan.assignments.some((assignment) => assignment.role === 'mapper')).toBe(true);
  });

  it('cites a stored map instead of staffing a mapper', () => {
    const plan = planTask(resolve('.'), createTask('Change the database schema for orders', 'R1', resolve('.')), { availableHarnesses: available, mapping: { existingMap: { mapId: 'RM-20261201-orders', mapVersion: 2 } } });
    expect(plan.assignments.some((assignment) => assignment.role === 'mapper')).toBe(false);
    expect(plan.planReview.mapping?.state).toBe('satisfied');
    expect(plan.planReview.mapping?.citedMap).toEqual({ mapId: 'RM-20261201-orders', mapVersion: 2 });
  });

  it('records a waiver instead of staffing a mapper, and refuses a waiver at R3', () => {
    const plan = planTask(resolve('.'), createTask('Change the database schema for orders', 'R1', resolve('.')), { availableHarnesses: available, mapping: { waiver: { reason: 'Area is small and well understood', by: 'Saul' } } });
    expect(plan.assignments.some((assignment) => assignment.role === 'mapper')).toBe(false);
    expect(plan.planReview.mapping?.state).toBe('waived');
    expect(plan.planReview.mapping?.waiver).toEqual({ reason: 'Area is small and well understood', by: 'Saul' });
    expect(() => planTask(resolve('.'), createTask('Change the database schema for orders', 'R3', resolve('.')), { availableHarnesses: available, mapping: { waiver: { reason: 'Skip it', by: 'Saul' } } })).toThrow(/not waivable at R3/);
  });

  it('refuses a triggered plan when only the builder\'s provider is available, naming the outs', () => {
    expect(() => planTask(resolve('.'), createTask('Change the database schema for orders', 'R1', resolve('.')), { availableHarnesses: new Set(['claude']) })).toThrow(/no eligible harness can staff the mapper/);
  });

  it('records R4 mapping as advisory and staffs nothing', () => {
    const plan = planTask(resolve('.'), createTask('Change the database schema for orders', 'R4', resolve('.')), { availableHarnesses: available });
    expect(plan.planReview.mapping?.state).toBe('advisory');
    expect(plan.assignments.some((assignment) => assignment.role === 'mapper')).toBe(false);
  });
});

describe('runs and the mapping trigger (#342 phase 4)', () => {
  it('records a disagreement when the cited map is not in the run store', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-mapping-cite-'));
    try {
      const store = new RunStore(temp);
      const outcome = await executeTask(resolve('.'), createTask('Change the database schema for orders', 'R1', resolve('.')), {
        execute: false, store, mapping: { existingMap: { mapId: 'RM-20260101-missing', mapVersion: 1 } },
      });
      expect(outcome.manifest.planReview?.mapping?.state).toBe('satisfied');
      expect(outcome.manifest.planReview?.mapping?.disagreement).toMatch(/not in this run store/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('fires mid-run when a change grows past the backstop with no map in place', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-mapping-midrun-'));
    try {
      class ThreeFileAdapter extends FakeAdapter {
        override async execute(request: HarnessExecutionRequest): Promise<HarnessExecutionOutcome> {
          if (request.assignment.role === 'builder') {
            writeFileSync(join(request.cwd, 'one.txt'), '1\n');
            writeFileSync(join(request.cwd, 'two.txt'), '2\n');
            writeFileSync(join(request.cwd, 'three.txt'), '3\n');
          }
          return super.execute(request);
        }
      }
      const adapters = new Map<string, HarnessAdapter>([['codex', new ThreeFileAdapter('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')]]);
      const store = new RunStore(temp);
      const outcome = await executeTask(resolve('.'), createTask('Implement the demo change', 'R1', resolve('.')), {
        execute: true, adapters, store, worktrees: new SandboxWorktrees(temp),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true, approver: approveAll,
      });
      // The plan staffed no mapper (nothing fired at plan time); the run's mapping
      // record — the same snapshot the manifest carries — was rewritten mid-run.
      expect(outcome.plan.assignments.some((assignment) => assignment.role === 'mapper')).toBe(false);
      expect(outcome.manifest.planReview?.mapping?.state).toBe('required');
      expect(outcome.manifest.planReview?.mapping?.triggeredMidRun).toBe(true);
      const journal = readFileSync(join(temp, outcome.plan.runId, 'events.jsonl'), 'utf8');
      expect(journal).toContain('mapping.triggered_mid_run');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
