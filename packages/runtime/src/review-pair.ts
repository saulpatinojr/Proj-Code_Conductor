import type { HarnessAdapter } from '@code-conductor/adapters';
import { decideReviewGate, type RunStore } from '@code-conductor/evidence';
import type { ReviewGateDecision, RiskClass, TaskEnvelope } from '@code-conductor/schemas';
import { worktreeTips } from '@code-conductor/git';
import { executeTask, type ExecuteOptions, type ExecuteOutcome } from './execute.js';

/**
 * The review system's paired fixture (#351 phase 5): the same scripted change run
 * through scripted seats, varying only the Review Record the run-level reviewer
 * returns, so the readout shows the done gate's judgement on each record state —
 * holding a run open on an open blocking finding, passing it once the finding is
 * recorded fixed, passing it on a recorded waiver, and refusing it on a stale
 * review. The open-blocking scenario also continues past the run: the finding is
 * recorded fixed on the record's next version through the fix-or-waive workflow,
 * and the same gate judgement is re-run on the updated record.
 *
 * These are scripted fixture runs with fake seats, labelled as such in the
 * readout. They demonstrate the gate's mechanics; they are not evidence about
 * live seats, and any success bar is the owner's to set.
 */
export type ReviewScenario = 'open-blocking' | 'fixed' | 'waived' | 'stale';

export interface ReviewPairFixture {
  task: TaskEnvelope;
  /** Files handed to the mapping trigger so each run reserves its reviewer seat. */
  files: string[];
}

export interface ReviewScenarioOutcome {
  scenario: ReviewScenario;
  runId: string;
  gateDecision: ReviewGateDecision['decision'] | 'not_recorded';
  gateReasons: string[];
  mergeDecision?: string;
  findings: { raised: number; open: number; fixed: number; waived: number; accepted: number };
  rounds: number[];
  /** The open-blocking scenario only: the gate re-judged after the finding was recorded fixed on the record's next version. */
  afterFix?: { recordVersion: number; gateDecision: ReviewGateDecision['decision'] };
}

export interface ReviewPairReadout {
  version: 1;
  fixture: { taskId: string; objective: string; risk: RiskClass };
  scenarios: ReviewScenarioOutcome[];
  note: string;
}

const SCENARIOS: ReviewScenario[] = ['open-blocking', 'fixed', 'waived', 'stale'];

function summarize(store: RunStore, outcome: ExecuteOutcome): Omit<ReviewScenarioOutcome, 'scenario'> {
  const { manifest } = outcome;
  const findings = { raised: 0, open: 0, fixed: 0, waived: 0, accepted: 0 };
  const rounds: number[] = [];
  for (const reference of manifest.reviewRecords ?? []) {
    const record = store.readReviewRecord(reference.recordId, { recordVersion: reference.recordVersion, sha256: reference.sha256 });
    rounds.push(record.round);
    for (const finding of record.findings) {
      findings.raised += 1;
      findings[finding.disposition] += 1;
    }
  }
  const gate = manifest.reviewGate ? store.readReviewGateDecision(manifest.runId, { sha256: manifest.reviewGate.sha256 }) : undefined;
  return {
    runId: manifest.runId,
    gateDecision: gate?.decision ?? 'not_recorded',
    gateReasons: gate?.reasons ?? [],
    ...(manifest.mergeDecision ? { mergeDecision: manifest.mergeDecision.decision } : {}),
    findings,
    rounds,
  };
}

/** The change set the gate judged, recomputed the way the runtime computed it: the shared HEAD plus the run's worktree tips. */
function currentCommits(root: string, outcome: ExecuteOutcome): string[] {
  const commits = new Set<string>();
  const rootTips = worktreeTips(root, '');
  if (rootTips.head) commits.add(rootTips.head);
  for (const worktree of outcome.manifest.worktrees ?? []) {
    if (worktree.headSha) commits.add(worktree.headSha);
    const tips = worktreeTips(worktree.path, worktree.branch);
    if (tips.head) commits.add(tips.head);
    if (tips.branch) commits.add(tips.branch);
  }
  return [...commits];
}

export async function runReviewScenarios(
  root: string,
  fixture: ReviewPairFixture,
  options: Omit<ExecuteOptions, 'adapters' | 'mapping'> & { store: RunStore; adaptersFor: (scenario: ReviewScenario) => Map<string, HarnessAdapter> },
): Promise<{ readout: ReviewPairReadout; outcomes: Record<ReviewScenario, ExecuteOutcome> }> {
  const outcomes = {} as Record<ReviewScenario, ExecuteOutcome>;
  const summaries: ReviewScenarioOutcome[] = [];
  for (const scenario of SCENARIOS) {
    const outcome = await executeTask(root, { ...fixture.task, id: `${fixture.task.id}-${scenario}` }, {
      ...options,
      adapters: options.adaptersFor(scenario),
      mapping: { files: fixture.files },
    });
    outcomes[scenario] = outcome;
    const summary: ReviewScenarioOutcome = { scenario, ...summarize(options.store, outcome) };
    if (scenario === 'open-blocking') {
      // Continue past the run: record the fix on the record's next version through
      // the fix-or-waive workflow, then re-run the gate's judgement on it.
      const reference = outcome.manifest.reviewRecords?.[0];
      const builder = outcome.plan.assignments.find((assignment) => assignment.role === 'builder');
      if (reference && builder) {
        const updated = options.store.updateReviewFinding(reference.recordId, {
          findingId: 'F-1',
          actor: 'run_reviewer-kiro',
          disposition: 'fixed',
        }, { implementerAgentIds: [builder.agentId], risk: fixture.task.risk });
        const record = options.store.readReviewRecord(reference.recordId, { recordVersion: updated.recordVersion, sha256: updated.sha256 });
        const rejudged = decideReviewGate({
          runId: outcome.plan.runId,
          risk: fixture.task.risk,
          runReview: outcome.plan.planReview.runReview,
          records: [{ record, reference: { recordId: record.recordId, recordVersion: record.recordVersion, scope: record.scope, sha256: updated.sha256 } }],
          currentCommits: currentCommits(root, outcome),
          decidedAt: new Date().toISOString(),
        });
        summary.afterFix = { recordVersion: updated.recordVersion, gateDecision: rejudged.decision };
      }
    }
    summaries.push(summary);
  }
  const readout: ReviewPairReadout = {
    version: 1,
    fixture: { taskId: fixture.task.id, objective: fixture.task.objective, risk: fixture.task.risk },
    scenarios: summaries,
    note: 'Scripted fixture runs with fake seats: these numbers demonstrate the done gate\'s mechanics on each record state, not the quality of any live seat. Any success bar for the review system is the owner\'s to set.',
  };
  return { readout, outcomes };
}
