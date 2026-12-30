import type { RunStore } from '@code-conductor/evidence';
import type { AgentResult, PlanRunReview, ReviewRecord, RunManifest } from '@code-conductor/schemas';

/**
 * Record a run's Review Records (#351 phase 3): a reviewer seat returns its record
 * in its structured result, and the runtime stores it and binds it to the manifest
 * by digest. Any reviewing seat may return one — a task reviewer's record is how
 * the doubled path leaves its evidence — but the run_reviewer seat's output
 * contract is its run-scoped record: when the plan reserved that seat (or it holds
 * the disclosed fallback) and its completed result carries no stored run-scoped
 * record, the result is blocked rather than silently accepted. A record that
 * cannot be stored is recorded on its result and as a run event; the manifest then
 * carries no reference to it, and no other result is changed.
 */
export function recordReviewRecords(store: RunStore, runId: string, results: readonly AgentResult[], manifest: RunManifest, runReviewState?: PlanRunReview['state']): void {
  const stored = new Map<string, ReviewRecord>();
  for (const result of results) {
    if (!result.reviewRecord) continue;
    try {
      const record: ReviewRecord = { ...result.reviewRecord, runId };
      const saved = store.saveReviewRecord(record);
      manifest.reviewRecords = [...(manifest.reviewRecords ?? []), { recordId: record.recordId, recordVersion: record.recordVersion, scope: record.scope, sha256: saved.sha256 }];
      stored.set(result.assignmentId, record);
      store.appendEvent({ at: new Date().toISOString(), runId, type: 'review_record.recorded', message: `Stored Review Record ${record.recordId} version ${record.recordVersion} (${record.scope} scope, ${record.findings.length} findings) from assignment ${result.assignmentId}.`, data: { recordId: record.recordId, recordVersion: record.recordVersion, scope: record.scope, sha256: saved.sha256 } });
    } catch (error) {
      result.blockers = [...result.blockers, `The Review Record from assignment ${result.assignmentId} could not be stored (${error instanceof Error ? error.message : String(error)}); it is not recorded as evidence for this run.`];
      try { store.appendEvent({ at: new Date().toISOString(), runId, type: 'review_record.failed', message: `The Review Record from assignment ${result.assignmentId} could not be stored (${error instanceof Error ? error.message : String(error)}).` }); } catch { /* Nothing more can be recorded. */ }
    }
  }
  if (runReviewState === 'reserved' || runReviewState === 'fallback') {
    for (const result of results.filter((item) => item.role === 'run_reviewer')) {
      if (result.status !== 'completed') continue;
      const record = stored.get(result.assignmentId);
      if (record && record.scope === 'run') continue;
      result.status = 'blocked';
      result.recommendation = 'changes_required';
      result.blockers = [...result.blockers, record
        ? `The run-level reviewer returned a ${record.scope}-scoped Review Record; the reservation's output contract is a run-scoped record of the final integrated change set.`
        : result.reviewRecord
          ? 'The run-level reviewer returned a Review Record that could not be stored, so no run-level review is recorded for this run.'
          : 'The run-level reviewer returned no Review Record in its structured result; the record, not free text, is the reserved seat\'s output contract.'];
      try { store.appendEvent({ at: new Date().toISOString(), runId, type: 'review_record.missing', message: `The run-level review seat (assignment ${result.assignmentId}) completed without a stored run-scoped Review Record; its result is blocked.` }); } catch { /* Nothing more can be recorded. */ }
    }
  }
}
