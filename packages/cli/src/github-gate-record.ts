import type { RunStore } from '@code-conductor/evidence';
import { pullRequestStatus, summarizePullRequest, type GhRunner, type PullRequestSummary } from '@code-conductor/github-gate';
import { GATEKEEPER_EVENT, gatekeeperMessage, gatekeeperObservation, recordedPullRequest, type GatekeeperObservation } from '@code-conductor/runtime/run-records';
import { assertContract } from '@code-conductor/schemas';

export interface GatekeeperRecordOutcome {
  status: 'recorded' | 'refused';
  summary?: PullRequestSummary;
  observation?: GatekeeperObservation;
  /** When it was recorded (the journal event's `at`). */
  at?: string;
  problem?: string;
}

/**
 * `ccon github-gate --run <id>`: read the run's own recorded pull request with `gh pr view`
 * (read-only) and append what was read to that run's journal as `gatekeeper.observed` (D-086).
 * Only the local run store is written. Nothing is pushed, merged, approved or commented, and
 * only identifiers, enumerations and counts from GitHub are stored, never PR-chosen text.
 */
export function recordGatekeeperEvidence(store: RunStore, runId: string, cwd: string, run: GhRunner, now: () => Date = () => new Date()): GatekeeperRecordOutcome {
  // The run must exist: appending to an unknown id would create a run directory.
  try { assertContract('RunManifest', store.readManifest(runId)); }
  catch (error) { return { status: 'refused', problem: `Run ${runId} is not a stored, valid run: ${error instanceof Error ? error.message : String(error)}` }; }
  let journal: string;
  try { journal = store.readJournal(runId); }
  catch (error) { return { status: 'refused', problem: `The run's journal could not be read, so its pull request is unknown: ${error instanceof Error ? error.message : String(error)}` }; }
  const pullRequest = recordedPullRequest(journal, runId);
  if (!pullRequest) return { status: 'refused', problem: `Run ${runId} recorded no pull request (\`ccon pr --create\` records one), so there is no Gatekeeper evidence to record for it.` };
  // The recorded URL is the selector, so gh reads that pull request whatever the working folder's checkout is.
  const status = pullRequestStatus(cwd, pullRequest.url, run);
  if (!status.ok) return { status: 'refused', problem: `gh could not read ${pullRequest.url}: ${status.stderr.trim() || `gh pr view exited ${String(status.status)}`}` };
  let summary: PullRequestSummary;
  try { summary = summarizePullRequest(JSON.parse(status.stdout)); }
  catch (error) { return { status: 'refused', problem: `gh returned unreadable JSON (${error instanceof Error ? error.message : String(error)}).` }; }
  const built = gatekeeperObservation(pullRequest, summary);
  if (!built.observation) return { status: 'refused', summary, problem: built.refusal ?? 'The observation could not be built.' };
  const at = now().toISOString();
  store.appendEvent({ at, runId, type: GATEKEEPER_EVENT, message: gatekeeperMessage(built.observation), data: { ...built.observation } });
  return { status: 'recorded', summary, observation: built.observation, at };
}
