/**
 * Readers and writers for GitHub records a run keeps in its own journal (`events.jsonl`).
 * Pure functions with no I/O, so the CLI and the VS Code extension read them identically.
 * A record is navigation and historical evidence only: it never says a pull request is
 * open, merged or passing now, and it never authorizes an action (D-059, D-086).
 */

/**
 * The draft pull request a run opened, from the `pull_request.created` event `ccon pr --create` appends to
 * the run's journal. Navigation only: a recorded link never says the pull request is open, merged or green.
 */
export interface RecordedPullRequest { url: string; checksUrl: string; number: number; repository: string; head?: string; at: string }

/** Only github.com pull request URLs, exactly as `pullRequestUrl` in the runtime normalizes them. */
const PULL_REQUEST_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]{0,9})$/;
/** A GitHub owner or repository name; never `.` or `..`, which a browser would resolve to another path. */
const segment = (name: string) => /^[A-Za-z0-9_.-]{1,100}$/.test(name) && !/^\.+$/.test(name);
const SHA = /^[a-f0-9]{40}$/;

/** Complete journal lines, newest first; a trailing partial line (a write in progress) is ignored. */
function newestLines(journal: string): string[] {
  const lines = journal.split('\n');
  lines.pop();
  return lines.reverse();
}

/** The newest valid `pull_request.created` event for this run, or undefined. Malformed or foreign events are ignored. */
export function recordedPullRequest(journal: string, runId: string): RecordedPullRequest | undefined {
  // The journal is already bounded (1 MiB) by its reader; every line is searched, so later events never hide the record.
  for (const line of newestLines(journal)) {
    try {
      const event = JSON.parse(line) as { runId?: unknown; type?: unknown; at?: unknown; message?: unknown; data?: { repository?: unknown; head?: unknown } };
      if (event.runId !== runId || event.type !== 'pull_request.created' || typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at)) || typeof event.message !== 'string') continue;
      const match = PULL_REQUEST_URL.exec(event.message);
      if (!match || !segment(match[1]!) || !segment(match[2]!)) continue;
      const repository = `${match[1]}/${match[2]}`.toLowerCase();
      // The event's own repository must name the same pull request repository the URL does.
      const recorded = typeof event.data?.repository === 'string' ? event.data.repository.toLowerCase().replace(/^github\.com\//, '') : undefined;
      if (recorded !== repository) continue;
      const head = typeof event.data?.head === 'string' && SHA.test(event.data.head) ? event.data.head : undefined;
      // The link is rebuilt from the checked parts, never passed on as recorded.
      const url = `https://github.com/${match[1]}/${match[2]}/pull/${Number(match[3])}`;
      return { url, checksUrl: `${url}/checks`, number: Number(match[3]), repository, ...(head ? { head } : {}), at: event.at };
    } catch { /* a malformed journal line establishes nothing */ }
  }
  return undefined;
}

/** True only when the selected repository's GitHub `origin` is the pull request's repository. */
export function pullRequestInOrigin(pullRequest: RecordedPullRequest, origin: string | undefined): boolean {
  return typeof origin === 'string' && origin.toLowerCase() === pullRequest.repository;
}

/** Journal event type for a recorded Gatekeeper observation (D-086). */
export const GATEKEEPER_EVENT = 'gatekeeper.observed';
/** The only source a Gatekeeper observation is recorded from today: the official GitHub CLI, read-only. */
export const GATEKEEPER_SOURCE = 'gh pr view';

/**
 * What the Gatekeeper read about the run's own pull request, at one time, for one head commit.
 * Only enumerations, counts, booleans and validated identifiers are stored: no title, body,
 * branch, check or author name from GitHub, so recorded evidence carries no PR-chosen text.
 */
export interface GatekeeperObservation {
  source: typeof GATEKEEPER_SOURCE;
  /** `owner/repo`, lower case: always the repository of the run's recorded pull request. */
  repository: string;
  number: number;
  /** Rebuilt from `repository` and `number`. */
  url: string;
  /** The pull request head commit the signals apply to, as GitHub reported it. */
  head: string;
  /** The commit `ccon pr --create` pushed for this run, when it was recorded. */
  runHead?: string;
  /** Whether GitHub's head is the commit the run pushed; `unknown` when the run recorded none. */
  headMatchesRun: boolean | 'unknown';
  state: string; draft: boolean; reviewDecision: string; mergeState: string;
  checks: { passed: number; failed: number; pending: number; total: number };
  reviews: { approved: number; changesRequested: number; other: number; staleApprovals: number };
  /** Every native signal was green at `at`; merging remains a person's decision in GitHub. */
  ready: boolean;
  blockers: number;
}

/** A Gatekeeper observation as read back from the journal, with the time it was recorded. */
export interface RecordedGatekeeperEvidence extends GatekeeperObservation { at: string }

/** The structural part of `@code-conductor/github-gate`'s `PullRequestSummary` an observation is built from. */
export interface GatekeeperSummaryInput {
  number: number; url: string; state: string; draft: boolean; headSha: string; reviewDecision: string; mergeState: string;
  checks: { passed: number; failed: readonly unknown[]; pending: readonly unknown[]; total: number };
  reviews: ReadonlyArray<{ state: string; stale: boolean | 'unknown' }>;
  ready: boolean; blockers: readonly unknown[];
}

/** GitHub enumerations (`OPEN`, `APPROVED`, `CLEAN`…); anything else is recorded as `UNKNOWN`, never as text. */
const token = (value: unknown): string => (typeof value === 'string' && /^[A-Z_]{1,40}$/.test(value) ? value : 'UNKNOWN');
const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000 ? value : undefined);

/**
 * Build the observation to record for a run, or a reason it must not be recorded. The summary
 * must describe the run's own recorded pull request and report a head commit, so evidence is
 * never attributed to a pull request or commit the run did not open.
 */
export function gatekeeperObservation(pullRequest: RecordedPullRequest, summary: GatekeeperSummaryInput): { observation?: GatekeeperObservation; refusal?: string } {
  const match = PULL_REQUEST_URL.exec(summary.url);
  const read = match ? { repository: `${match[1]}/${match[2]}`.toLowerCase(), number: Number(match[3]) } : undefined;
  if (!read || read.repository !== pullRequest.repository || read.number !== pullRequest.number || summary.number !== pullRequest.number) {
    return { refusal: `GitHub answered for a different pull request than the run's recorded ${pullRequest.repository}#${pullRequest.number}; nothing was recorded.` };
  }
  if (!SHA.test(summary.headSha)) return { refusal: 'GitHub reported no head commit for the pull request, so the evidence could not be tied to a commit; nothing was recorded.' };
  const approved = summary.reviews.filter((review) => review.state === 'APPROVED');
  const changesRequested = summary.reviews.filter((review) => review.state === 'CHANGES_REQUESTED').length;
  return {
    observation: {
      source: GATEKEEPER_SOURCE, repository: pullRequest.repository, number: pullRequest.number, url: pullRequest.url,
      head: summary.headSha, ...(pullRequest.head ? { runHead: pullRequest.head } : {}), headMatchesRun: pullRequest.head ? pullRequest.head === summary.headSha : 'unknown',
      state: token(summary.state), draft: summary.draft !== false, reviewDecision: token(summary.reviewDecision), mergeState: token(summary.mergeState),
      checks: { passed: count(summary.checks.passed) ?? 0, failed: summary.checks.failed.length, pending: summary.checks.pending.length, total: count(summary.checks.total) ?? 0 },
      reviews: { approved: approved.length, changesRequested, other: summary.reviews.length - approved.length - changesRequested, staleApprovals: approved.filter((review) => review.stale === true).length },
      ready: summary.ready === true, blockers: summary.blockers.length,
    },
  };
}

/** The journal line's one-line message: identifiers only. */
export function gatekeeperMessage(observation: GatekeeperObservation): string {
  return `${observation.repository}#${observation.number}@${observation.head}`;
}

/**
 * The newest valid Gatekeeper observation for this run's recorded pull request, or undefined.
 * Events for another run, another repository or another pull request number, and any event
 * with a malformed field, are ignored: nothing is guessed or repaired.
 */
export function recordedGatekeeperEvidence(journal: string, runId: string, pullRequest: RecordedPullRequest | undefined): RecordedGatekeeperEvidence | undefined {
  if (!pullRequest) return undefined;
  for (const line of newestLines(journal)) {
    try {
      const event = JSON.parse(line) as { runId?: unknown; type?: unknown; at?: unknown; data?: Record<string, unknown> };
      if (event.runId !== runId || event.type !== GATEKEEPER_EVENT || typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at)) || !event.data || typeof event.data !== 'object') continue;
      const data = event.data;
      const { head: recordedHead, runHead: recordedRunHead, ready, draft } = data;
      if (data.source !== GATEKEEPER_SOURCE || data.repository !== pullRequest.repository || data.number !== pullRequest.number) continue;
      if (typeof recordedHead !== 'string' || !SHA.test(recordedHead)) continue;
      const runHead = typeof recordedRunHead === 'string' && SHA.test(recordedRunHead) ? recordedRunHead : undefined;
      if (recordedRunHead !== undefined && !runHead) continue;
      const checks = data.checks as Record<string, unknown> | undefined;
      const reviews = data.reviews as Record<string, unknown> | undefined;
      const numbers = [checks?.passed, checks?.failed, checks?.pending, checks?.total, reviews?.approved, reviews?.changesRequested, reviews?.other, reviews?.staleApprovals, data.blockers].map(count);
      if (numbers.some((value) => value === undefined) || typeof ready !== 'boolean' || typeof draft !== 'boolean') continue;
      const [passed, failed, pending, total, approved, changesRequested, other, staleApprovals, blockers] = numbers as number[];
      // A recorded match is recomputed from the recorded commits, never trusted as written.
      const headMatchesRun: boolean | 'unknown' = runHead ? runHead === recordedHead : 'unknown';
      return {
        at: event.at, source: GATEKEEPER_SOURCE, repository: pullRequest.repository, number: pullRequest.number, url: pullRequest.url,
        head: recordedHead, ...(runHead ? { runHead } : {}), headMatchesRun,
        state: token(data.state), draft, reviewDecision: token(data.reviewDecision), mergeState: token(data.mergeState),
        checks: { passed: passed!, failed: failed!, pending: pending!, total: total! },
        reviews: { approved: approved!, changesRequested: changesRequested!, other: other!, staleApprovals: staleApprovals! },
        ready, blockers: blockers!,
      };
    } catch { /* a malformed journal line establishes nothing */ }
  }
  return undefined;
}
