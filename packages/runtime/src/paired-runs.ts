import type { RunStore } from '@code-conductor/evidence';
import type { LedgerBillingType, RiskClass, TaskEnvelope } from '@code-conductor/schemas';
import { executeTask, type ExecuteOptions, type ExecuteOutcome } from './execute.js';

/**
 * Paired mapped vs unmapped runs (#342 phase 5). The same fixture task runs twice:
 * once with the mapping trigger live (the mapped arm), and once with the mapping step
 * waived (the unmapped arm — the waiver is the product's own way to run without a map,
 * and it is recorded in that arm's plan, so the comparison is labelled honestly).
 * The readout compares the arms on the measures the owner asked for: missed
 * dependencies, unexpected files changed, rework, review findings, and ledger cost
 * per billing type (never blended across types). The readout reports numbers only:
 * the success bar is the owner's to set once this data exists, and until then the
 * mapper seat is on probation. Nothing here expands or removes the seat.
 */
export interface MappingPairFixture {
  task: TaskEnvelope;
  /** Every file a complete change is expected to touch, dependencies included. */
  expectedFiles: string[];
  /** The expected files that are dependencies of the primary change — the ones an unmapped run is liable to miss. */
  dependencyFiles: string[];
}

export interface MappingPairCost {
  billing: LedgerBillingType;
  calls: number;
  wallClockMs: number;
  /** Token sums, present only when every entry of this billing type reported tokens. */
  tokens?: { input: number; output: number };
}

export interface MappingPairArm {
  runId: string;
  /** The arm's plan mapping state: 'required' or 'satisfied' when mapped, 'waived' when not. */
  mappingState: string;
  /** The stored map the run produced or cited, when one is bound to its manifest. */
  repoMap?: { mapId: string; mapVersion: number };
  changedFiles: string[];
  missedDependencies: string[];
  unexpectedFiles: string[];
  rework: {
    /** Provider calls the builder seat made; more than one means the work was re-attempted. */
    builderCalls: number;
    extraBuilderCalls: number;
    blockedResults: number;
    changesRequiredResults: number;
  };
  reviewFindings: { total: number; bySeverity: Record<string, number> };
  cost: MappingPairCost[];
}

export interface MappingPairReadout {
  version: 1;
  fixture: { taskId: string; objective: string; risk: RiskClass; expectedFiles: string[]; dependencyFiles: string[] };
  mapped: MappingPairArm;
  unmapped: MappingPairArm;
  /** The mapper seat's standing until the owner sets a success bar on data like this. */
  seatStatus: 'probation';
  note: string;
}

const REVIEW_ROLES = new Set(['reviewer', 'challenger', 'security_reviewer']);

function summarizeArm(store: RunStore, fixture: MappingPairFixture, outcome: ExecuteOutcome): MappingPairArm {
  const { manifest } = outcome;
  const changedFiles = [...new Set(manifest.results.flatMap((result) => result.changes))].sort();
  const findings = manifest.results.filter((result) => REVIEW_ROLES.has(result.role)).flatMap((result) => result.findings);
  const bySeverity: Record<string, number> = {};
  for (const finding of findings) bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1;

  let builderCalls = 0;
  const costByBilling = new Map<LedgerBillingType, { calls: number; wallClockMs: number; tokens: { input: number; output: number }; tokensComplete: boolean }>();
  if (manifest.usageLedger) {
    const ledger = store.readUsageLedger(manifest.runId, manifest.usageLedger.sha256);
    for (const entry of ledger.entries) {
      if (entry.role === 'builder') builderCalls += entry.calls;
      const bucket = costByBilling.get(entry.billing) ?? { calls: 0, wallClockMs: 0, tokens: { input: 0, output: 0 }, tokensComplete: true };
      bucket.calls += entry.calls;
      bucket.wallClockMs += entry.wallClockMs;
      if (entry.tokens) {
        bucket.tokens.input += entry.tokens.input;
        bucket.tokens.output += entry.tokens.output;
      } else bucket.tokensComplete = false;
      costByBilling.set(entry.billing, bucket);
    }
  }
  const cost: MappingPairCost[] = [...costByBilling.entries()].map(([billing, bucket]) => ({
    billing,
    calls: bucket.calls,
    wallClockMs: bucket.wallClockMs,
    ...(bucket.tokensComplete && bucket.calls > 0 ? { tokens: bucket.tokens } : {}),
  }));

  return {
    runId: manifest.runId,
    mappingState: manifest.planReview?.mapping?.state ?? 'not_required',
    ...(manifest.repoMap ? { repoMap: { mapId: manifest.repoMap.mapId, mapVersion: manifest.repoMap.mapVersion } } : {}),
    changedFiles,
    missedDependencies: fixture.dependencyFiles.filter((file) => !changedFiles.includes(file)),
    unexpectedFiles: changedFiles.filter((file) => !fixture.expectedFiles.includes(file)),
    rework: {
      builderCalls,
      extraBuilderCalls: Math.max(0, builderCalls - 1),
      blockedResults: manifest.results.filter((result) => result.status === 'blocked').length,
      changesRequiredResults: manifest.results.filter((result) => result.recommendation === 'changes_required').length,
    },
    reviewFindings: { total: findings.length, bySeverity },
    cost,
  };
}

/**
 * Run the pair and build the readout. Both arms share the caller's store and options;
 * the unmapped arm adds only the recorded waiver, so the arms differ in mapping alone.
 * The waiver names this harness as its grantor — it is a fixture control, not a
 * person's judgement call, and the readout's note says so. The unmapped arm runs
 * under a suffixed task id (`<id>-unmapped`): two runs of one task in one repository
 * would otherwise collide on the worktree branch names, which are keyed by task id.
 * The task's objective, risk, and criteria are identical in both arms.
 */
export async function runMappingPair(
  root: string,
  fixture: MappingPairFixture,
  options: ExecuteOptions & { store: RunStore },
): Promise<{ readout: MappingPairReadout; mapped: ExecuteOutcome; unmapped: ExecuteOutcome }> {
  const mapped = await executeTask(root, fixture.task, options);
  const unmapped = await executeTask(root, { ...fixture.task, id: `${fixture.task.id}-unmapped` }, {
    ...options,
    mapping: {
      ...(options.mapping ?? {}),
      waiver: { reason: 'Paired-run control: the unmapped arm of a mapping pair runs without a map so the readout can price the difference.', by: 'mapping-pair harness' },
    },
  });
  const readout: MappingPairReadout = {
    version: 1,
    fixture: {
      taskId: fixture.task.id,
      objective: fixture.task.objective,
      risk: fixture.task.risk,
      expectedFiles: [...fixture.expectedFiles],
      dependencyFiles: [...fixture.dependencyFiles],
    },
    mapped: summarizeArm(options.store, fixture, mapped),
    unmapped: summarizeArm(options.store, fixture, unmapped),
    seatStatus: 'probation',
    note: 'Numbers only: the success bar is the owner\'s to set once data like this exists. Until then the mapper seat is on probation — this readout neither expands nor removes it. The unmapped arm ran under a recorded waiver granted by the pair harness as a fixture control.',
  };
  return { readout, mapped, unmapped };
}
