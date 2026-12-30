import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertContract, type FailureLogEntry, type FailureSignature, type HandoffPacket, type PlanRunReview, type RepoMap, type RepoMapChallenge, type RepoMapSourceState, type ReviewFindingClass, type ReviewGateDecision, type ReviewRecord, type RiskClass, type RunCostProviderLine, type RunCostReport, type RunCostSeatLine, type RunManifest, type SecondOpinionNote, type UsageLedger } from '@code-conductor/schemas';

/** What a staleness judgement found: `current`, or `stale` with the parts of the source state that differ. */
export interface RepoMapStaleness { state: 'current' | 'stale'; differs: Array<'commit' | 'clean'> }

/**
 * Judge a Repo Map against the repository state in front of the reader (#342 phase 2):
 * the map is current only for the exact state it recorded — the same commit, with the
 * same cleanliness. Anything else is stale, and the judgement names which part moved.
 */
export function repoMapStaleness(map: RepoMap, current: RepoMapSourceState): RepoMapStaleness {
  const differs: Array<'commit' | 'clean'> = [];
  if (map.sourceState.commit !== current.commit) differs.push('commit');
  if (map.sourceState.clean !== current.clean) differs.push('clean');
  return { state: differs.length ? 'stale' : 'current', differs };
}

/** What a staleness judgement found for a Review Record: `current`, or `stale` with the parts of the change set that differ. */
export interface ReviewRecordStaleness { state: 'current' | 'stale'; differs: Array<'commit' | 'tree'> }

/**
 * Judge a Review Record against the change set in front of the reader (#351 phase 1):
 * a review covers an exact change set, so it is current only for that set — the same
 * commit, and the same tree when both sides recorded one. Anything else is stale, and
 * the judgement names which part moved.
 */
export function reviewRecordStaleness(record: ReviewRecord, current: { commit: string; tree?: string }): ReviewRecordStaleness {
  const differs: Array<'commit' | 'tree'> = [];
  if (record.changeSet.commit !== current.commit) differs.push('commit');
  if (record.changeSet.tree !== undefined && current.tree !== undefined && record.changeSet.tree !== current.tree) differs.push('tree');
  return { state: differs.length ? 'stale' : 'current', differs };
}

/** Review rounds are counted per scope; a scope's review gets at most this many rounds (#351 phase 2). */
export const REVIEW_ROUND_CAP = 2;

/** One proposed change to one finding of a Review Record (#351 phase 2). The actor is who makes it; a class change or a waiver is recorded under the actor's name. */
export interface ReviewFindingUpdate {
  findingId: string;
  actor: string;
  disposition?: 'fixed' | 'waived' | 'accepted';
  classChange?: { to: ReviewFindingClass; reason: string };
  waiver?: { reason: string };
}

/** Who holds which authority over a record's findings (#351 phase 2). */
export interface ReviewAuthorityContext {
  /** Agent ids that implemented the reviewed change set. Implementers never write finding updates: they fix code, reviewers record outcomes. */
  implementerAgentIds: string[];
  risk: RiskClass;
  /** At R3 a waiver (and a down-classification, which needs one) is the human approver's act. */
  humanApprover?: string;
}

/**
 * Why a Review Record cannot support closing its scope, or undefined when it can
 * (#351 phase 2): a blocking finding still open blocks closure outright, and a
 * non-blocking finding still open would be silently open — it must end fixed,
 * waived, or accepted onto the record. Informational findings are notes by class
 * and never block.
 */
export function reviewClosureProblem(record: ReviewRecord): string | undefined {
  for (const finding of record.findings) {
    if (finding.disposition !== 'open') continue;
    if (finding.class === 'blocking') return `Review Record ${record.recordId} cannot close its ${record.scope} scope: blocking finding ${finding.id} is still open.`;
    if (finding.class === 'non-blocking') return `Review Record ${record.recordId} cannot close its ${record.scope} scope: non-blocking finding ${finding.id} is still open; it must be fixed, waived, or accepted onto the record, never silently open.`;
  }
  return undefined;
}

/**
 * Why opening round `nextRound` in a scope is refused, or undefined when it may open
 * (#351 phase 2). Past the cap, a finding does not get a fresh round in its scope —
 * it escalates to run level as an escalation for the human.
 */
export function reviewRoundProblem(nextRound: number): string | undefined {
  if (nextRound > REVIEW_ROUND_CAP) return `Round ${nextRound} exceeds the ${REVIEW_ROUND_CAP}-round cap for a review scope; escalate the finding to run level for a human decision instead of opening another round.`;
  return undefined;
}

/**
 * The records a change has made stale (#351 phase 2), each judged against the current
 * change set for its own scope. This is what makes the propagation rule work: a fix
 * confined to one task changes only that task's change set, so only that task's
 * record goes stale; a fix to shared or integrated code changes the integration and
 * run change sets, so those records go stale. Scopes with no current change set
 * given are not judged.
 */
export function staleReviewRecords(records: ReviewRecord[], currentByScope: Partial<Record<ReviewRecord['scope'], { commit: string; tree?: string }>>): Array<{ record: ReviewRecord; staleness: ReviewRecordStaleness }> {
  const stale: Array<{ record: ReviewRecord; staleness: ReviewRecordStaleness }> = [];
  for (const record of records) {
    const current = currentByScope[record.scope];
    if (!current) continue;
    const staleness = reviewRecordStaleness(record, current);
    if (staleness.state === 'stale') stale.push({ record, staleness });
  }
  return stale;
}

/**
 * The per-run cost report (Mechanic 5; #368 phase 1): a pure build over the run's
 * stored records — its usage ledger, its Review Records, and the Second Opinion
 * Notes its manifest binds — so the same report can be regenerated for any past
 * run. The design's honesty rules are structural here: subscription and local
 * seats never carry a money figure (no share of a subscription price is allocated,
 * ruling 5a); a charge appears only where a metered client's own protocol
 * reported one, labelled with its basis; billing classes are totalled apart,
 * never blended; and usage a seat ran without a ledger entry is named in
 * `seatsMissingUsage` with the totals marked partial — a gap is shown, never
 * silently estimated over. The report informs decisions; it never gates a run.
 */
export function buildRunCostReport(input: { manifest: RunManifest; ledger?: UsageLedger; reviewRecords?: readonly ReviewRecord[]; secondOpinionNotes?: readonly SecondOpinionNote[]; currentCommits?: ReadonlySet<string>; generatedAt: string }): RunCostReport {
  const { manifest } = input;
  const seats: RunCostSeatLine[] = (input.ledger?.entries ?? []).map((entry) => {
    const tokensPartial = entry.tokens === undefined || /Tokens reported for \d+ of \d+ calls/.test(entry.note ?? '');
    return {
      assignmentId: entry.assignmentId, agentId: entry.agentId, role: entry.role, provider: entry.provider, harness: entry.harness,
      billing: entry.billing, calls: entry.calls, wallClockMs: entry.wallClockMs,
      ...(entry.tokens ? { tokens: entry.tokens } : {}),
      ...(entry.credits ? { credits: entry.credits } : {}),
      tokensPartial,
      ...(entry.billing === 'api' && entry.protocolUsage?.cost ? { reportedCharge: { amount: entry.protocolUsage.cost.amount, currency: entry.protocolUsage.cost.currency, basis: 'reported by the client protocol for this seat\'s calls' } } : {}),
    };
  });
  const providers = new Map<string, RunCostProviderLine>();
  for (const seat of seats) {
    const key = `${seat.provider}/${seat.billing}`;
    const line = providers.get(key) ?? { provider: seat.provider, billing: seat.billing, calls: 0, wallClockMs: 0, tokensIn: 0, tokensOut: 0, tokensPartial: false, reportedCharges: [] };
    line.calls += seat.calls;
    line.wallClockMs += seat.wallClockMs;
    line.tokensIn += seat.tokens?.input ?? 0;
    line.tokensOut += seat.tokens?.output ?? 0;
    line.tokensPartial = line.tokensPartial || seat.tokensPartial;
    if (seat.reportedCharge) line.reportedCharges.push(seat.reportedCharge);
    providers.set(key, line);
  }
  const ledgered = new Set(seats.map((seat) => seat.assignmentId));
  const harnessByAssignment = new Map(manifest.assignments.map((assignment) => [assignment.id, assignment.harness]));
  const seatsMissingUsage = manifest.results
    // The internal validator runs inside the runtime and never calls a provider;
    // it is not a seat with missing usage.
    .filter((result) => result.status !== 'blocked' && !ledgered.has(result.assignmentId) && harnessByAssignment.get(result.assignmentId) !== 'internal-validator')
    .map((result) => result.agentId);
  const report: RunCostReport = {
    version: 1,
    runId: manifest.runId,
    taskId: manifest.task.id,
    risk: manifest.task.risk,
    generatedAt: input.generatedAt,
    seats,
    providers: [...providers.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.billing.localeCompare(b.billing)),
    totals: {
      calls: seats.reduce((sum, seat) => sum + seat.calls, 0),
      wallClockMs: seats.reduce((sum, seat) => sum + seat.wallClockMs, 0),
      tokensIn: seats.reduce((sum, seat) => sum + (seat.tokens?.input ?? 0), 0),
      tokensOut: seats.reduce((sum, seat) => sum + (seat.tokens?.output ?? 0), 0),
      partial: seatsMissingUsage.length > 0 || seats.some((seat) => seat.tokensPartial),
      seatsMissingUsage: [...new Set(seatsMissingUsage)],
    },
    reviewRounds: (input.reviewRecords ?? []).reduce((max, record) => Math.max(max, record.round), 0),
    flags: {
      round2Reviews: (input.reviewRecords ?? []).filter((record) => record.round >= 2).length,
      waivedFindings: (input.reviewRecords ?? []).reduce((sum, record) => sum + record.findings.filter((finding) => finding.disposition === 'waived').length, 0),
      stuckTriggerFirings: input.secondOpinionNotes?.length ?? manifest.secondOpinions?.length ?? 0,
      opinionEscalations: (input.secondOpinionNotes ?? []).filter((note) => note.outcome !== undefined && !note.outcome.cleared).length,
      staleReviewRecords: input.currentCommits ? (input.reviewRecords ?? []).filter((record) => !input.currentCommits!.has(record.changeSet.commit)).length : 0,
      partialTotals: seatsMissingUsage.length > 0 || seats.some((seat) => seat.tokensPartial),
    },
    secondOpinions: manifest.secondOpinions?.length ?? 0,
    note: 'Built from the run\'s stored usage ledger, Review Records and Second Opinion Notes. Subscription and local seats show tokens and time only — no share of a subscription price is allocated to a run. A charge appears only where a metered client\'s own protocol reported one, with its basis stated. Totals with missing usage are marked partial and name the seats.',
  };
  assertContract('RunCostReport', report);
  return report;
}

/**
 * The done gate's judgement (#351 phase 4): whether a run may be reported done,
 * from its stored Review Records. The gate is internal to the runtime — never a
 * shipped repository hook — and it fails closed: no covering record, a covering
 * record that is stale against the final integrated change set, an unclosed
 * covering record, or a covering record past the round cap all block. Which scope
 * must cover comes from the plan's run-review record: a reserved or fallback seat
 * owes a run-scoped record; a doubled run is covered by the task review's record
 * at any scope. R0 takes no gate; R4 is the human's.
 *
 * The final integrated change set is named by commit: the repository HEAD the
 * seats shared plus the tips of the run's modifying worktrees. A record is
 * current when it names one of those commits — what a seat can actually observe —
 * and stale when it names anything else, such as an earlier state of the work.
 */
export function decideReviewGate(input: { runId: string; risk: RiskClass; runReview?: PlanRunReview; records: ReadonlyArray<{ record: ReviewRecord; reference: { recordId: string; recordVersion: number; scope: ReviewRecord['scope']; sha256: string } }>; currentCommits: readonly string[]; decidedAt: string }): ReviewGateDecision {
  const base = { version: 1 as const, runId: input.runId, decidedAt: input.decidedAt };
  if (input.risk === 'R0') return { ...base, decision: 'not_required', reasons: ['R0 runs take no review gate.'], records: [] };
  if (input.risk === 'R4' || input.runReview?.state === 'human') return { ...base, decision: 'human', reasons: ['R4 is human-authorised; no automated review gate reports this run done.'], records: [] };
  const requiredScope: 'run' | 'any' = input.runReview?.state === 'reserved' || input.runReview?.state === 'fallback' ? 'run' : input.runReview ? 'any' : input.risk === 'R3' ? 'run' : 'any';
  const candidates = input.records.filter(({ record }) => requiredScope === 'any' || record.scope === 'run');
  if (!candidates.length) return { ...base, decision: 'block', reasons: [`No ${requiredScope === 'run' ? 'run-scoped ' : ''}Review Record is stored for this run; a run is not done without review evidence for its final integrated change set.`], records: [] };
  if (!input.currentCommits.length) return { ...base, decision: 'block', reasons: ['The run\'s final integrated change set could not be established, so the freshness of its review evidence cannot be verified.'], records: [] };
  const current = candidates.filter(({ record }) => input.currentCommits.includes(record.changeSet.commit));
  if (!current.length) return { ...base, decision: 'block', reasons: [`Every stored Review Record for this run is stale against the final integrated change set: ${candidates.map(({ record }) => `${record.recordId} names commit ${record.changeSet.commit.slice(0, 12)}`).join('; ')}; the final change set is ${input.currentCommits.map((commit) => commit.slice(0, 12)).join(', ')}.`], records: [] };
  const problems: string[] = [];
  for (const { record, reference } of current) {
    const roundProblem = reviewRoundProblem(record.round);
    if (roundProblem) { problems.push(roundProblem); continue; }
    const closure = reviewClosureProblem(record);
    if (closure) { problems.push(closure); continue; }
    return { ...base, decision: 'pass', reasons: [`Review Record ${record.recordId} version ${record.recordVersion} (${record.scope} scope) covers the final integrated change set and is closed.`], records: [reference] };
  }
  return { ...base, decision: 'block', reasons: problems, records: [] };
}

export interface RunEvent {
  at: string;
  runId: string;
  type: string;
  assignmentId?: string;
  message: string;
  data?: Record<string, unknown>;
}

export function conductorHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODE_CONDUCTOR_HOME || join(homedir(), '.code-conductor');
}

/** Stored handoff packets are bounded on write and read. */
const MAX_HANDOFF_BYTES = 4 * 1024 * 1024;
/** Stored usage ledgers are bounded on write and read; a run's ledger is one small JSON document (#342 phase 1). */
export const MAX_USAGE_LEDGER_BYTES = 1024 * 1024;
/** Stored Repo Maps are bounded on write and read; one map version is one small JSON document (#342 phase 2). */
export const MAX_REPO_MAP_BYTES = 1024 * 1024;
/** Stored Review Records are bounded on write and read; one record version is one small JSON document (#351 phase 1). */
/** The bound on one normalised failure message: long enough to identify the failure, short enough to stay matchable. */
export const MAX_FAILURE_MESSAGE_CHARS = 500;
/** The bound on a run's whole failure log, on read. */
export const MAX_FAILURE_LOG_BYTES = 4 * 1024 * 1024;

function normalizeFailureText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/**
 * Build a normalised failure signature (#357 phase 1, ruling 4a): the identity of
 * "the same error" for the stuck trigger. Fields are whitespace-normalised and
 * the message is bounded, so a genuine repeat — the same failing operation, the
 * same error class, the same relevant message — matches even when the raw text
 * around it moved, while different operations, classes or causes never collide.
 */
export function failureSignature(input: { operation: string; errorClass: string; message: string; cause?: string }): FailureSignature {
  const signature: FailureSignature = {
    version: 1,
    operation: normalizeFailureText(input.operation),
    errorClass: normalizeFailureText(input.errorClass),
    message: normalizeFailureText(input.message).slice(0, MAX_FAILURE_MESSAGE_CHARS),
    ...(input.cause ? { cause: normalizeFailureText(input.cause) } : {}),
  };
  assertContract('FailureSignature', signature);
  return signature;
}

/** The digest a failure log entry carries for its signature; recomputed and checked on write and read. */
export function failureSignatureKey(signature: FailureSignature): string {
  return createHash('sha256').update(JSON.stringify([signature.operation, signature.errorClass, signature.message, signature.cause ?? ''])).digest('hex');
}

/** Build one failure log entry with its signature key computed; occurrences must say what was attempted, resolutions what confirmed the fix. */
export function failureLogEntry(input: { kind: FailureLogEntry['kind']; signature: FailureSignature; at: string; attempt?: string; changedSincePrevious?: string; note?: string }): FailureLogEntry {
  if (input.kind === 'occurrence' && !input.attempt) throw new Error('A failure occurrence must record what was attempted.');
  if (input.kind === 'resolution' && !input.note) throw new Error('A failure resolution must record the note that confirmed the fix.');
  const entry: FailureLogEntry = {
    version: 1, kind: input.kind, signature: input.signature, signatureKey: failureSignatureKey(input.signature), at: input.at,
    ...(input.attempt ? { attempt: input.attempt } : {}),
    ...(input.changedSincePrevious ? { changedSincePrevious: input.changedSincePrevious } : {}),
    ...(input.note ? { note: input.note } : {}),
  };
  assertContract('FailureLogEntry', entry);
  return entry;
}

/** A signature built from an assignment's blocker text: the operation is the seat or step that reported it. */
export function signatureFromBlocker(operation: string, blocker: string, cause?: string): FailureSignature {
  return failureSignature({ operation, errorClass: 'blocker', message: blocker, ...(cause ? { cause } : {}) });
}

/** A signature built from a deterministic gate's failure: the operation is the gate itself. */
export function signatureFromGateFailure(gate: string, summary: string): FailureSignature {
  return failureSignature({ operation: gate, errorClass: 'gate', message: summary });
}

/** One signature's standing in a run's failure log (#357 phase 1). */
export interface FailureTriggerState {
  signature: FailureSignature;
  signatureKey: string;
  occurrences: FailureLogEntry[];
  resolutions: FailureLogEntry[];
  /** Set once a signature has occurred twice: `regressed` when a recorded resolution sits between the first and latest occurrence, else `uninterrupted`. */
  kind?: 'uninterrupted' | 'regressed';
  /** The stuck trigger is due on the second occurrence of a signature (ruling 4b: the occurrences need not be consecutive). */
  triggerDue: boolean;
}

/**
 * Classify a run's failure log per signature (#357 phase 1): how often each
 * distinct error occurred, whether a twice-seen failure ran uninterrupted or
 * regressed after a confirmed fix, and whether the stuck trigger is due on it.
 */
export function failureTriggerStates(entries: readonly FailureLogEntry[]): FailureTriggerState[] {
  const byKey = new Map<string, FailureTriggerState>();
  for (const entry of entries) {
    let state = byKey.get(entry.signatureKey);
    if (!state) {
      state = { signature: entry.signature, signatureKey: entry.signatureKey, occurrences: [], resolutions: [], triggerDue: false };
      byKey.set(entry.signatureKey, state);
    }
    (entry.kind === 'occurrence' ? state.occurrences : state.resolutions).push(entry);
  }
  for (const state of byKey.values()) {
    state.triggerDue = state.occurrences.length >= 2;
    if (state.triggerDue) {
      const first = state.occurrences[0]!;
      const latest = state.occurrences[state.occurrences.length - 1]!;
      state.kind = state.resolutions.some((resolution) => resolution.at > first.at && resolution.at < latest.at) ? 'regressed' : 'uninterrupted';
    }
  }
  return [...byKey.values()];
}

export const MAX_REVIEW_RECORD_BYTES = 1024 * 1024;
/** Repo Map ids, in the same shape as the other stored-artifact ids (HP-…, E-…). */
const REPO_MAP_ID = /^RM-[A-Za-z0-9-]{8,80}$/;
const REVIEW_RECORD_ID = /^RR-[A-Za-z0-9-]{8,80}$/;
const SECOND_OPINION_ID = /^SO-[A-Za-z0-9-]{8,80}$/;
/** Each stored tool-output stream is bounded on write and read (the gates' capture bound). */
export const MAX_TOOL_OUTPUT_BYTES = 4 * 1024 * 1024;
const EVIDENCE_ID = /^E-[A-Za-z0-9-]{8,80}$/;

/** The full output of one deterministic tool run, stored next to its evidence record (#94). */
export interface ToolOutputRecord {
  evidenceId: string;
  /** The command line and executable, as the evidence's `source`. */
  source: string;
  status: number | null;
  timedOut: boolean;
  /** Output beyond the capture bound was discarded before it reached the store; `sha256` still covers it. */
  truncated: boolean;
  stdout: string;
  stderr: string;
  /** The digest recorded in the evidence. */
  sha256: string;
  /**
   * How `sha256` was computed: `streams` is SHA-256 over the digests of all stdout bytes
   * then all stderr bytes (the gate runner); `combined` is SHA-256 over the trimmed,
   * joined text (an injected executor without its own digest).
   */
  digestMethod: 'streams' | 'combined';
}

export interface StoredToolOutput {
  /** Path of the JSON record; the streams sit next to it as `<id>.stdout` and `<id>.stderr`. */
  path: string;
  /** SHA-256 of the stored stdout and stderr text, as written. */
  stdoutSha256: string;
  stderrSha256: string;
}

/** What a read-back established about a stored output. */
export interface ToolOutputVerification {
  /** The stored streams match the digests written with them. */
  storedIntact: boolean;
  /** The stored streams reproduce the evidence digest; undefined when truncation makes that impossible. */
  matchesEvidence: boolean | undefined;
}

function combinedDigest(stdout: string, stderr: string): string {
  return createHash('sha256').update([stdout.trim(), stderr.trim()].filter(Boolean).join('\n')).digest('hex');
}

function streamsDigest(stdout: string, stderr: string): string {
  return createHash('sha256').update(createHash('sha256').update(stdout).digest()).update(createHash('sha256').update(stderr).digest()).digest('hex');
}

function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

// Trims leading and trailing '-'/'_' in linear time; an anchored regex such as
// /[-_]+$/ backtracks quadratically on long runs of separators in untrusted run IDs.
function trimSeparators(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === '-' || value[start] === '_')) start += 1;
  while (end > start && (value[end - 1] === '-' || value[end - 1] === '_')) end -= 1;
  return value.slice(start, end);
}

/**
 * Read a file from the run store through one descriptor, so it cannot be swapped between
 * the checks and the read: no symlink following, non-blocking open (a FIFO cannot hang
 * the read), a regular file no larger than maxBytes, and at most its fstat size + 1 bytes.
 */
function readStoredText(target: string, maxBytes: number, label: string): string {
  let descriptor: number;
  try { descriptor = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${label} is not stored.`);
    throw new Error(`${label} cannot be opened: ${(error as NodeJS.ErrnoException).code ?? String(error)}.`);
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`${label} is not a regular file.`);
    if (stat.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes.`);
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length;) {
      read = readSync(descriptor, buffer, length, buffer.length - length, null);
      length += read;
    }
    if (length > stat.size) throw new Error(`${label} changed while it was read.`);
    return buffer.subarray(0, length).toString('utf8');
  } finally { closeSync(descriptor); }
}

export function safeRunDirectoryName(runId: string): string {
  if (/^[A-Za-z0-9_-]{1,120}$/.test(runId)) return runId;
  const digest = createHash('sha256').update(runId).digest('hex').slice(0, 12);
  const prefix = trimSeparators(trimSeparators(runId.replace(/[^A-Za-z0-9_-]+/g, '-')).slice(0, 96));
  return prefix ? `${prefix}-${digest}` : `run-${digest}`;
}

/**
 * Written before a research question is sent, so a crash cannot hide a session that may
 * still be running and spending (#323). `about_to_send` and `unresolved` need a person.
 */
export interface ResearchSubmission {
  version: 1; runId: string; at: string; promptSha256: string; approvalDigest: string;
  state: 'about_to_send' | 'unresolved' | 'finished';
  sessionId?: string; sessionUrl?: string;
  /** Earlier submissions the person was shown, by run, before approving this one. */
  acknowledges: string[];
}
const SUBMISSION_FILE = 'research-submission.json';

export class RunStore {
  readonly root: string;

  constructor(root = join(conductorHome(), 'runs'), options: { initializeRoot?: boolean } = {}) {
    this.root = root;
    if (options.initializeRoot !== false) ensurePrivateDirectory(root);
  }

  runDirectory(runId: string): string {
    const dir = join(this.root, safeRunDirectoryName(runId));
    ensurePrivateDirectory(dir);
    return dir;
  }

  saveManifest(manifest: RunManifest): string {
    const target = join(this.runDirectory(manifest.runId), 'manifest.json');
    const temp = `${target}.tmp`;
    writeFileSync(temp, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, target);
    chmodSync(target, 0o600);
    return target;
  }

  /**
   * Claim the one submission a research run may make. Fails when the run already has one,
   * whichever process made it, and returns only once the record is on disk.
   */
  claimResearchSubmission(submission: ResearchSubmission): void {
    const descriptor = openSync(join(this.runDirectory(submission.runId), SUBMISSION_FILE), 'wx', 0o600);
    try { writeFileSync(descriptor, `${JSON.stringify(submission, null, 2)}\n`, 'utf8'); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
  }

  /** Replace a claimed submission's record. The claim itself never goes away. */
  updateResearchSubmission(submission: ResearchSubmission): void {
    const target = join(this.runDirectory(submission.runId), SUBMISSION_FILE);
    writeFileSync(`${target}.tmp`, `${JSON.stringify(submission, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(`${target}.tmp`, target);
  }

  /**
   * Submissions whose outcome nobody has established and no later approval named, oldest
   * first. A record that cannot be read counts as one: it may hide a running session.
   * Being named in an approval settles nothing, so cleanup asks for those as well.
   */
  unresolvedResearchSubmissions(includeAcknowledged = false): Array<Pick<ResearchSubmission, 'runId'> & Partial<ResearchSubmission>> {
    const found: Array<Pick<ResearchSubmission, 'runId'> & Partial<ResearchSubmission>> = [];
    const acknowledged = new Set<string>();
    let entries;
    try { entries = readdirSync(this.root, { withFileTypes: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(this.root, entry.name, SUBMISSION_FILE);
      if (lstatSync(path, { throwIfNoEntry: false }) === undefined) continue;
      let record: Partial<ResearchSubmission> | undefined;
      try { record = JSON.parse(readStoredText(path, 64 * 1024, 'Research submission')) as Partial<ResearchSubmission>; } catch { record = undefined; }
      if (!record || typeof record !== 'object' || record.version !== 1 || typeof record.state !== 'string') { found.push({ runId: entry.name }); continue; }
      if (Array.isArray(record.acknowledges)) for (const id of record.acknowledges) if (typeof id === 'string') acknowledged.add(id);
      if (record.state !== 'finished') found.push({ ...record, runId: entry.name });
    }
    return found.filter((item) => includeAcknowledged || !acknowledged.has(item.runId)).sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
  }

  /** Persist a handoff packet next to its run (owner-only); returns its sha256. */
  saveHandoff(packet: HandoffPacket): string {
    if (!/^HP-[A-Za-z0-9-]{8,80}$/.test(packet.id)) throw new Error(`Invalid handoff packet id: ${packet.id}`);
    const directory = join(this.runDirectory(packet.runId), 'handoffs');
    ensurePrivateDirectory(directory);
    const text = `${JSON.stringify(packet, null, 2)}\n`;
    // The same bound readHandoff enforces, so nothing is stored that could not be read back.
    if (Buffer.byteLength(text) > MAX_HANDOFF_BYTES) throw new Error(`Handoff packet ${packet.id} exceeds ${MAX_HANDOFF_BYTES} bytes.`);
    const target = join(directory, `${packet.id}.json`);
    writeFileSync(`${target}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(`${target}.tmp`, target);
    chmodSync(target, 0o600);
    return createHash('sha256').update(text).digest('hex');
  }

  /** Read a stored packet and verify it against the manifest's recorded digest. Callers validate the contract. */
  readHandoff(runId: string, id: string, sha256: string): unknown {
    if (!/^HP-[A-Za-z0-9-]{8,80}$/.test(id)) throw new Error(`Invalid handoff packet id: ${id}`);
    const text = readStoredText(join(this.root, safeRunDirectoryName(runId), 'handoffs', `${id}.json`), MAX_HANDOFF_BYTES, `Handoff packet ${id}`);
    if (createHash('sha256').update(text).digest('hex') !== sha256) throw new Error(`Handoff packet ${id} does not match the digest recorded in run ${runId}.`);
    return JSON.parse(text) as unknown;
  }

  /**
   * Persist a run's usage ledger next to its evidence (owner-only), like the other stored
   * artifacts (#342 phase 1). Returns the record path and the digest the manifest records;
   * `readUsageLedger` verifies a read against that digest.
   */
  saveUsageLedger(ledger: UsageLedger): { path: string; sha256: string } {
    if (ledger.version !== 1) throw new Error(`Unsupported usage ledger version: ${String(ledger.version)}.`);
    if (typeof ledger.runId !== 'string' || !ledger.runId || !Array.isArray(ledger.entries)) throw new Error('Invalid usage ledger.');
    const text = `${JSON.stringify(ledger, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_USAGE_LEDGER_BYTES) throw new Error(`Usage ledger for run ${ledger.runId} exceeds ${MAX_USAGE_LEDGER_BYTES} bytes.`);
    const target = join(this.runDirectory(ledger.runId), 'usage-ledger.json');
    writeFileSync(`${target}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(`${target}.tmp`, target);
    chmodSync(target, 0o600);
    return { path: target, sha256: createHash('sha256').update(text).digest('hex') };
  }

  /**
   * Read a stored usage ledger and verify it against the digest recorded in the manifest,
   * like `readHandoff`. The stored document must also be a version-1 ledger for this run.
   */
  readUsageLedger(runId: string, sha256: string): UsageLedger {
    const text = readStoredText(join(this.root, safeRunDirectoryName(runId), 'usage-ledger.json'), MAX_USAGE_LEDGER_BYTES, `Usage ledger for ${runId}`);
    if (createHash('sha256').update(text).digest('hex') !== sha256) throw new Error(`Usage ledger for ${runId} does not match the digest recorded in its manifest.`);
    const ledger = JSON.parse(text) as UsageLedger;
    if (!ledger || ledger.version !== 1 || ledger.runId !== runId) throw new Error(`The stored usage ledger for ${runId} is not a version-1 ledger for this run.`);
    return ledger;
  }

  /**
   * The directory holding every stored version of one Repo Map (#342 phase 2). Maps live
   * cross-run under a reserved name no run directory can take (run directory names never
   * start with a dot), so a map outlives the run that produced it.
   */
  private repoMapDirectory(mapId: string): string {
    if (!REPO_MAP_ID.test(mapId)) throw new Error(`Invalid Repo Map id: ${mapId}`);
    const directory = join(this.root, '.repo-maps', mapId);
    ensurePrivateDirectory(directory);
    return directory;
  }

  /** The versions of a map this store holds, oldest first; empty when the map is unknown. */
  listRepoMapVersions(mapId: string): number[] {
    if (!REPO_MAP_ID.test(mapId)) throw new Error(`Invalid Repo Map id: ${mapId}`);
    const directory = join(this.root, '.repo-maps', mapId);
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .map((name) => /^v(\d+)\.json$/.exec(name)?.[1])
      .filter((value): value is string => value !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  }

  /**
   * Persist one version of a Repo Map (owner-only), cross-run. A version, once stored, is
   * never overwritten: saving the same map id and version again is refused, so a citation
   * of (map id, version) always reads back the same map. Returns the record path and the
   * digest a manifest records; `readRepoMap` verifies a read against that digest.
   */
  saveRepoMap(map: RepoMap): { path: string; sha256: string } {
    assertContract('RepoMap', map);
    const entryIds = new Set<string>();
    for (const entry of map.entries) {
      if (entryIds.has(entry.id)) throw new Error(`Repo Map ${map.mapId} has two entries with id ${entry.id}.`);
      entryIds.add(entry.id);
    }
    for (const entry of map.entries) {
      for (const dependency of entry.dependsOn ?? []) {
        if (!entryIds.has(dependency)) throw new Error(`Repo Map ${map.mapId} entry ${entry.id} depends on unknown entry ${dependency}.`);
      }
    }
    for (const challenge of map.challenges) {
      if (!entryIds.has(challenge.entryId)) throw new Error(`Repo Map ${map.mapId} records a challenge for unknown entry ${challenge.entryId}.`);
    }
    const target = join(this.repoMapDirectory(map.mapId), `v${map.mapVersion}.json`);
    if (existsSync(target)) throw new Error(`Repo Map ${map.mapId} version ${map.mapVersion} is already stored; stored map versions are never overwritten.`);
    const text = `${JSON.stringify(map, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_REPO_MAP_BYTES) throw new Error(`Repo Map ${map.mapId} version ${map.mapVersion} exceeds ${MAX_REPO_MAP_BYTES} bytes.`);
    writeFileSync(`${target}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(`${target}.tmp`, target);
    chmodSync(target, 0o600);
    return { path: target, sha256: createHash('sha256').update(text).digest('hex') };
  }

  /**
   * Read a stored Repo Map version back (the latest when no version is named), verified
   * against the digest a manifest recorded when one is given, like `readUsageLedger`.
   * The stored document must also be a version-1 map for the id and version asked for.
   */
  readRepoMap(mapId: string, options: { mapVersion?: number; sha256?: string } = {}): RepoMap {
    const versions = this.listRepoMapVersions(mapId);
    const mapVersion = options.mapVersion ?? versions.at(-1);
    if (mapVersion === undefined) throw new Error(`No stored version of Repo Map ${mapId} exists in this store.`);
    if (!versions.includes(mapVersion)) throw new Error(`Repo Map ${mapId} version ${mapVersion} is not stored in this store.`);
    const text = readStoredText(join(this.root, '.repo-maps', mapId, `v${mapVersion}.json`), MAX_REPO_MAP_BYTES, `Repo Map ${mapId} version ${mapVersion}`);
    if (options.sha256 !== undefined && createHash('sha256').update(text).digest('hex') !== options.sha256) throw new Error(`Repo Map ${mapId} version ${mapVersion} does not match the digest recorded for it.`);
    const map = JSON.parse(text) as RepoMap;
    assertContract('RepoMap', map);
    if (map.mapId !== mapId || map.mapVersion !== mapVersion) throw new Error(`The stored Repo Map at ${mapId} version ${mapVersion} does not carry that identity.`);
    return map;
  }

  /** Judge a stored map version (the latest by default) against a current repository state. */
  repoMapStaleness(mapId: string, current: RepoMapSourceState, mapVersion?: number): RepoMapStaleness {
    return repoMapStaleness(this.readRepoMap(mapId, { mapVersion }), current);
  }

  /**
   * Record a challenge on a map as its next version (#342 phase 2). Stored versions are
   * immutable, so the challenge lands on a new version that carries every earlier entry
   * and challenge with it; the challenged version stays exactly as it was cited.
   */
  recordRepoMapChallenge(mapId: string, challenge: RepoMapChallenge): { path: string; sha256: string; mapVersion: number } {
    const latest = this.readRepoMap(mapId);
    if (!latest.entries.some((entry) => entry.id === challenge.entryId)) throw new Error(`Repo Map ${mapId} has no entry ${challenge.entryId} to challenge.`);
    const next: RepoMap = { ...latest, mapVersion: latest.mapVersion + 1, challenges: [...latest.challenges, challenge] };
    const stored = this.saveRepoMap(next);
    return { ...stored, mapVersion: next.mapVersion };
  }

  /**
   * The directory holding every stored version of one Review Record (#351 phase 1).
   * Records live cross-run under a reserved name no run directory can take, like maps.
   */
  private reviewRecordDirectory(recordId: string): string {
    if (!REVIEW_RECORD_ID.test(recordId)) throw new Error(`Invalid Review Record id: ${recordId}`);
    const directory = join(this.root, '.review-records', recordId);
    ensurePrivateDirectory(directory);
    return directory;
  }

  /**
   * The directory holding every stored version of one Second Opinion Note
   * (#357 phase 2). Notes live cross-run under a reserved name, like records.
   */
  private secondOpinionDirectory(noteId: string): string {
    if (!SECOND_OPINION_ID.test(noteId)) throw new Error(`Invalid Second Opinion Note id: ${noteId}`);
    const directory = join(this.root, '.second-opinions', noteId);
    ensurePrivateDirectory(directory);
    return directory;
  }

  /** The versions of a Second Opinion Note this store holds, oldest first; empty when the note is unknown. */
  listSecondOpinionVersions(noteId: string): number[] {
    if (!SECOND_OPINION_ID.test(noteId)) throw new Error(`Invalid Second Opinion Note id: ${noteId}`);
    const directory = join(this.root, '.second-opinions', noteId);
    if (!existsSync(directory)) return [];
    return readdirSync(directory).map((name) => /^v(\d+)\.json$/.exec(name)?.[1]).filter((version): version is string => version !== undefined).map(Number).sort((a, b) => a - b);
  }

  /**
   * Persist one version of a Second Opinion Note (owner-only), cross-run; a
   * stored version is never overwritten. Beyond the contract, the store enforces
   * the trigger's shape: the note's signature key must match its signature; the
   * firing rests on at least two occurrences; a task-scoped note names its task;
   * and a decision not to follow the opinion must carry its written reason.
   */
  saveSecondOpinionNote(note: SecondOpinionNote): { path: string; sha256: string } {
    assertContract('SecondOpinionNote', note);
    if (note.signatureKey !== failureSignatureKey(note.signature)) throw new Error(`Second Opinion Note ${note.noteId} carries a signature key that does not match its signature.`);
    if (note.occurrences.length < 2) throw new Error(`Second Opinion Note ${note.noteId} rests on ${note.occurrences.length} occurrence(s); the trigger fires on the second.`);
    if (note.scope === 'task' && !note.taskId) throw new Error(`Second Opinion Note ${note.noteId} is task-scoped but names no task.`);
    if (note.decision && !note.decision.followed && !note.decision.reason) throw new Error(`Second Opinion Note ${note.noteId} records a decision not to follow the opinion without the written reason; declining silently is not an option.`);
    const target = join(this.secondOpinionDirectory(note.noteId), `v${note.noteVersion}.json`);
    if (existsSync(target)) throw new Error(`Second Opinion Note ${note.noteId} version ${note.noteVersion} is already stored; stored note versions are never overwritten.`);
    const text = `${JSON.stringify(note, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_REVIEW_RECORD_BYTES) throw new Error(`Second Opinion Note ${note.noteId} version ${note.noteVersion} exceeds ${MAX_REVIEW_RECORD_BYTES} bytes.`);
    writeFileSync(`${target}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(`${target}.tmp`, target);
    chmodSync(target, 0o600);
    return { path: target, sha256: createHash('sha256').update(text).digest('hex') };
  }

  /** Read a stored Second Opinion Note version back (the latest by default), digest-verified when a digest is given. */
  readSecondOpinionNote(noteId: string, options: { noteVersion?: number; sha256?: string } = {}): SecondOpinionNote {
    const versions = this.listSecondOpinionVersions(noteId);
    const noteVersion = options.noteVersion ?? versions.at(-1);
    if (noteVersion === undefined) throw new Error(`No stored version of Second Opinion Note ${noteId} exists in this store.`);
    if (!versions.includes(noteVersion)) throw new Error(`Second Opinion Note ${noteId} version ${noteVersion} is not stored in this store.`);
    const text = readStoredText(join(this.root, '.second-opinions', noteId, `v${noteVersion}.json`), MAX_REVIEW_RECORD_BYTES, `Second Opinion Note ${noteId} version ${noteVersion}`);
    if (options.sha256 !== undefined && createHash('sha256').update(text).digest('hex') !== options.sha256) throw new Error(`Second Opinion Note ${noteId} version ${noteVersion} does not match the digest recorded for it.`);
    const note = JSON.parse(text) as SecondOpinionNote;
    assertContract('SecondOpinionNote', note);
    if (note.noteId !== noteId || note.noteVersion !== noteVersion) throw new Error(`The stored Second Opinion Note at ${noteId} version ${noteVersion} does not carry that identity.`);
    return note;
  }

  /**
   * Record the implementer's decision and/or the outcome on a note's next
   * version (#357 phase 2). Each field is written once: a note whose decision is
   * already recorded cannot be re-decided here, and the cited version stays
   * exactly as it was.
   */
  completeSecondOpinionNote(noteId: string, completion: { decision?: SecondOpinionNote['decision']; outcome?: SecondOpinionNote['outcome'] }): { note: SecondOpinionNote; sha256: string } {
    const latest = this.readSecondOpinionNote(noteId);
    if (completion.decision && latest.decision) throw new Error(`Second Opinion Note ${noteId} already records its implementer decision; it cannot be recorded twice.`);
    if (completion.outcome && latest.outcome) throw new Error(`Second Opinion Note ${noteId} already records its outcome; it cannot be recorded twice.`);
    if (!completion.decision && !completion.outcome) throw new Error(`Completing Second Opinion Note ${noteId} requires a decision, an outcome, or both.`);
    const next: SecondOpinionNote = { ...latest, noteVersion: latest.noteVersion + 1, ...(completion.decision ? { decision: completion.decision } : {}), ...(completion.outcome ? { outcome: completion.outcome } : {}) };
    const { sha256 } = this.saveSecondOpinionNote(next);
    return { note: next, sha256 };
  }

  /** The versions of a Review Record this store holds, oldest first; empty when the record is unknown. */
  listReviewRecordVersions(recordId: string): number[] {
    if (!REVIEW_RECORD_ID.test(recordId)) throw new Error(`Invalid Review Record id: ${recordId}`);
    const directory = join(this.root, '.review-records', recordId);
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .map((name) => /^v(\d+)\.json$/.exec(name)?.[1])
      .filter((value): value is string => value !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  }

  /**
   * Persist one version of a Review Record (owner-only), cross-run. A version, once
   * stored, is never overwritten. Beyond the contract, the store enforces the
   * classification guards: finding ids are unique; a waived finding carries its
   * waiver; a class history must chain and end at the finding's current class; and a
   * finding that was down-classified out of blocking carries a waiver, because
   * down-classifying a blocking finding requires waiver-level authority. (That the
   * person named in a history entry is not the implementer is a workflow rule,
   * enforced where records are produced, not here.)
   */
  saveReviewRecord(record: ReviewRecord): { path: string; sha256: string } {
    assertContract('ReviewRecord', record);
    if (record.scope === 'task' && !record.taskId) throw new Error(`Review Record ${record.recordId} is task-scoped but names no task.`);
    if (record.scope !== 'task' && !record.runId) throw new Error(`Review Record ${record.recordId} is ${record.scope}-scoped but names no run.`);
    const findingIds = new Set<string>();
    for (const finding of record.findings) {
      if (findingIds.has(finding.id)) throw new Error(`Review Record ${record.recordId} has two findings with id ${finding.id}.`);
      findingIds.add(finding.id);
      if (finding.disposition === 'waived' && !finding.waiver) throw new Error(`Review Record ${record.recordId} finding ${finding.id} is waived but carries no waiver.`);
      const history = finding.classHistory ?? [];
      for (let index = 0; index < history.length; index += 1) {
        const step = history[index]!;
        if (index > 0 && history[index - 1]!.to !== step.from) throw new Error(`Review Record ${record.recordId} finding ${finding.id} has a broken class history: ${history[index - 1]!.to} does not lead to ${step.from}.`);
        if (step.from === step.to) throw new Error(`Review Record ${record.recordId} finding ${finding.id} has a class history entry that changes nothing (${step.from} to ${step.to}).`);
      }
      if (history.length && history.at(-1)!.to !== finding.class) throw new Error(`Review Record ${record.recordId} finding ${finding.id} ends its class history at ${history.at(-1)!.to} but carries class ${finding.class}.`);
      if (history.some((step) => step.from === 'blocking' && step.to !== 'blocking') && !finding.waiver) throw new Error(`Review Record ${record.recordId} finding ${finding.id} was down-classified out of blocking without a waiver; down-classifying a blocking finding requires waiver-level authority, recorded as a waiver on the finding.`);
    }
    const target = join(this.reviewRecordDirectory(record.recordId), `v${record.recordVersion}.json`);
    if (existsSync(target)) throw new Error(`Review Record ${record.recordId} version ${record.recordVersion} is already stored; stored record versions are never overwritten.`);
    const text = `${JSON.stringify(record, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_REVIEW_RECORD_BYTES) throw new Error(`Review Record ${record.recordId} version ${record.recordVersion} exceeds ${MAX_REVIEW_RECORD_BYTES} bytes.`);
    writeFileSync(`${target}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(`${target}.tmp`, target);
    chmodSync(target, 0o600);
    return { path: target, sha256: createHash('sha256').update(text).digest('hex') };
  }

  /**
   * Read a stored Review Record version back (the latest when no version is named),
   * verified against the digest a manifest recorded when one is given. The stored
   * document must also be a version-1 record for the id and version asked for.
   */
  readReviewRecord(recordId: string, options: { recordVersion?: number; sha256?: string } = {}): ReviewRecord {
    const versions = this.listReviewRecordVersions(recordId);
    const recordVersion = options.recordVersion ?? versions.at(-1);
    if (recordVersion === undefined) throw new Error(`No stored version of Review Record ${recordId} exists in this store.`);
    if (!versions.includes(recordVersion)) throw new Error(`Review Record ${recordId} version ${recordVersion} is not stored in this store.`);
    const text = readStoredText(join(this.root, '.review-records', recordId, `v${recordVersion}.json`), MAX_REVIEW_RECORD_BYTES, `Review Record ${recordId} version ${recordVersion}`);
    if (options.sha256 !== undefined && createHash('sha256').update(text).digest('hex') !== options.sha256) throw new Error(`Review Record ${recordId} version ${recordVersion} does not match the digest recorded for it.`);
    const record = JSON.parse(text) as ReviewRecord;
    assertContract('ReviewRecord', record);
    if (record.recordId !== recordId || record.recordVersion !== recordVersion) throw new Error(`The stored Review Record at ${recordId} version ${recordVersion} does not carry that identity.`);
    return record;
  }

  /** Judge a stored Review Record version (the latest by default) against a current change set. */
  reviewRecordStaleness(recordId: string, current: { commit: string; tree?: string }, recordVersion?: number): ReviewRecordStaleness {
    return reviewRecordStaleness(this.readReviewRecord(recordId, { recordVersion }), current);
  }

  /**
   * Persist a run's review gate decision (owner-only), in the run's own directory
   * (#351 phase 4). A run is gated once, when it finishes; a stored decision is
   * never overwritten.
   */
  saveReviewGateDecision(decision: ReviewGateDecision): { path: string; sha256: string } {
    assertContract('ReviewGateDecision', decision);
    const target = join(this.root, safeRunDirectoryName(decision.runId), 'review-gate.json');
    if (existsSync(target)) throw new Error(`Review gate decision for run ${decision.runId} is already stored; stored decisions are never overwritten.`);
    const text = `${JSON.stringify(decision, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_REVIEW_RECORD_BYTES) throw new Error(`Review gate decision for run ${decision.runId} exceeds ${MAX_REVIEW_RECORD_BYTES} bytes.`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(`${target}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(`${target}.tmp`, target);
    chmodSync(target, 0o600);
    return { path: target, sha256: createHash('sha256').update(text).digest('hex') };
  }

  /**
   * Append one entry to a run's failure log (#357 phase 1): occurrences and
   * resolutions in the order they happened, owner-only, each entry's signature
   * key verified against its signature before anything is written.
   */
  appendFailureEntry(runId: string, entry: FailureLogEntry): string {
    assertContract('FailureLogEntry', entry);
    if (entry.signatureKey !== failureSignatureKey(entry.signature)) throw new Error(`Failure log entry for run ${runId} carries a signature key that does not match its signature.`);
    if (entry.kind === 'occurrence' && !entry.attempt) throw new Error('A failure occurrence must record what was attempted.');
    if (entry.kind === 'resolution' && !entry.note) throw new Error('A failure resolution must record the note that confirmed the fix.');
    const target = join(this.runDirectory(runId), 'failures.jsonl');
    appendFileSync(target, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(target, 0o600);
    return target;
  }

  /** Read a run's failure log back (empty when the run recorded no failures), every entry contract- and key-checked. */
  readFailureEntries(runId: string): FailureLogEntry[] {
    const target = join(this.root, safeRunDirectoryName(runId), 'failures.jsonl');
    if (!existsSync(target)) return [];
    const text = readStoredText(target, MAX_FAILURE_LOG_BYTES, `Failure log for run ${runId}`);
    return text.split('\n').filter((line) => line.trim()).map((line) => {
      const entry = JSON.parse(line) as FailureLogEntry;
      assertContract('FailureLogEntry', entry);
      if (entry.signatureKey !== failureSignatureKey(entry.signature)) throw new Error(`Failure log entry for run ${runId} carries a signature key that does not match its signature.`);
      return entry;
    });
  }

  /** Read a run's stored gate decision back, verified against the digest a manifest recorded when one is given. */
  readReviewGateDecision(runId: string, options: { sha256?: string } = {}): ReviewGateDecision {
    const text = readStoredText(join(this.root, safeRunDirectoryName(runId), 'review-gate.json'), MAX_REVIEW_RECORD_BYTES, `Review gate decision for run ${runId}`);
    if (options.sha256 !== undefined && createHash('sha256').update(text).digest('hex') !== options.sha256) throw new Error(`Review gate decision for run ${runId} does not match the digest recorded for it.`);
    const decision = JSON.parse(text) as ReviewGateDecision;
    assertContract('ReviewGateDecision', decision);
    if (decision.runId !== runId) throw new Error(`The stored review gate decision at run ${runId} does not carry that run id.`);
    return decision;
  }

  /**
   * Persist a run's cost report (owner-only), in the run's own directory
   * (#368 phase 1). A run's report is stored once, at its close; a stored
   * report is never overwritten — the figures can always be rebuilt from the
   * run's records, but the stored artifact stands as produced.
   */
  saveCostReport(report: RunCostReport): { path: string; sha256: string } {
    assertContract('RunCostReport', report);
    const target = join(this.root, safeRunDirectoryName(report.runId), 'cost-report.json');
    if (existsSync(target)) throw new Error(`Cost report for run ${report.runId} is already stored; stored reports are never overwritten.`);
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_REVIEW_RECORD_BYTES) throw new Error(`Cost report for run ${report.runId} exceeds ${MAX_REVIEW_RECORD_BYTES} bytes.`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(`${target}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(`${target}.tmp`, target);
    chmodSync(target, 0o600);
    return { path: target, sha256: createHash('sha256').update(text).digest('hex') };
  }

  /** Read a run's stored cost report back, verified against the digest a manifest recorded when one is given. */
  readCostReport(runId: string, options: { sha256?: string } = {}): RunCostReport {
    const text = readStoredText(join(this.root, safeRunDirectoryName(runId), 'cost-report.json'), MAX_REVIEW_RECORD_BYTES, `Cost report for run ${runId}`);
    if (options.sha256 !== undefined && createHash('sha256').update(text).digest('hex') !== options.sha256) throw new Error(`Cost report for run ${runId} does not match the digest recorded for it.`);
    const report = JSON.parse(text) as RunCostReport;
    assertContract('RunCostReport', report);
    if (report.runId !== runId) throw new Error(`The stored cost report at run ${runId} does not carry that run id.`);
    return report;
  }

  /**
   * Apply one finding update as the record's next version (#351 phase 2). Stored
   * versions are immutable, so the update lands on a new version carrying every
   * other finding unchanged; the cited version stays exactly as it was. The
   * authority rules are enforced before anything is written: an implementer of the
   * reviewed change set never writes a finding update; a finding is updated only
   * while open; 'accepted' is not a disposition a blocking finding can end in (it
   * must be fixed or waived); a waiver, and a down-classification out of blocking
   * (which requires one), are the waiver authority's act — at R3, the human
   * approver's alone.
   */
  updateReviewFinding(recordId: string, update: ReviewFindingUpdate, context: ReviewAuthorityContext): { path: string; sha256: string; recordVersion: number } {
    const latest = this.readReviewRecord(recordId);
    const finding = latest.findings.find((candidate) => candidate.id === update.findingId);
    if (!finding) throw new Error(`Review Record ${recordId} has no finding ${update.findingId} to update.`);
    if (context.implementerAgentIds.includes(update.actor)) throw new Error(`Review Record ${recordId} finding ${update.findingId}: ${update.actor} implemented the reviewed change set and cannot record finding outcomes, reclassify findings, or grant waivers on it.`);
    if (finding.disposition !== 'open') throw new Error(`Review Record ${recordId} finding ${update.findingId} is already ${finding.disposition}; finding updates apply only while a finding is open.`);
    const downClassifies = update.classChange !== undefined && finding.class === 'blocking' && update.classChange.to !== 'blocking';
    const grantsWaiver = update.waiver !== undefined || update.disposition === 'waived';
    if ((downClassifies || grantsWaiver) && context.risk === 'R3' && update.actor !== context.humanApprover) throw new Error(`Review Record ${recordId} finding ${update.findingId}: at R3 a waiver is the human approver's act; ${update.actor} cannot grant one.`);
    if (update.classChange && update.classChange.to === finding.class) throw new Error(`Review Record ${recordId} finding ${update.findingId} already carries class ${finding.class}; a class change must change the class.`);
    if (downClassifies && !update.waiver && !finding.waiver) throw new Error(`Review Record ${recordId} finding ${update.findingId}: down-classifying a blocking finding requires a waiver in the same update.`);
    if (update.disposition === 'waived' && !update.waiver && !finding.waiver) throw new Error(`Review Record ${recordId} finding ${update.findingId}: a finding is waived only with a recorded waiver.`);
    if (update.disposition === 'accepted' && finding.class === 'blocking' && !downClassifies) throw new Error(`Review Record ${recordId} finding ${update.findingId}: a blocking finding cannot be merely accepted; it must be fixed or waived.`);

    const updated: ReviewRecord['findings'][number] = { ...finding };
    if (update.classChange) {
      updated.class = update.classChange.to;
      updated.classHistory = [...(finding.classHistory ?? []), { from: finding.class, to: update.classChange.to, by: update.actor, reason: update.classChange.reason }];
    }
    if (update.waiver) updated.waiver = { reason: update.waiver.reason, by: update.actor };
    if (update.disposition) updated.disposition = update.disposition;
    const next: ReviewRecord = { ...latest, recordVersion: latest.recordVersion + 1, findings: latest.findings.map((candidate) => (candidate.id === update.findingId ? updated : candidate)) };
    const stored = this.saveReviewRecord(next);
    return { ...stored, recordVersion: next.recordVersion };
  }

  /**
   * Escalate one finding of a task-scoped record to run level (#351 phase 2), as a
   * new run-scoped record whose reviewer of record is the human the escalation is
   * for. This is where a finding goes when its scope's round cap is spent: it
   * arrives at run level as an escalation for a human decision, not as a fresh
   * round. The source record is untouched.
   */
  escalateReviewFinding(recordId: string, findingId: string, options: { escalationRecordId: string; runId: string; humanApprover: string; createdAt: string }): { path: string; sha256: string; recordVersion: number } {
    const source = this.readReviewRecord(recordId);
    if (source.scope !== 'task') throw new Error(`Review Record ${recordId} is ${source.scope}-scoped; only task-scoped findings escalate to run level.`);
    const finding = source.findings.find((candidate) => candidate.id === findingId);
    if (!finding) throw new Error(`Review Record ${recordId} has no finding ${findingId} to escalate.`);
    const escalation: ReviewRecord = {
      version: 1,
      recordId: options.escalationRecordId,
      recordVersion: 1,
      scope: 'run',
      runId: options.runId,
      round: 1,
      changeSet: source.changeSet,
      reviewer: { agentId: options.humanApprover, role: 'human_approver', harness: 'human', provider: 'human' },
      independence: { statement: `Escalated from task record ${source.recordId} version ${source.recordVersion} for a human decision; the escalation carries the finding as raised, for the named approver to rule on.` },
      checkInputs: [],
      findings: [{ ...finding, disposition: 'open' }],
      createdAt: options.createdAt,
    };
    const stored = this.saveReviewRecord(escalation);
    return { ...stored, recordVersion: 1 };
  }

  /**
   * Persist the full output of one gate command next to the run's evidence, owner-only,
   * so a bounded or summarised evidence record can always be traced back to it. Returns
   * the record path (the evidence `uri`) and the digests of what was written.
   */
  saveToolOutput(runId: string, record: ToolOutputRecord): StoredToolOutput {
    if (!EVIDENCE_ID.test(record.evidenceId)) throw new Error(`Invalid evidence id: ${record.evidenceId}`);
    if (Buffer.byteLength(record.stdout) > MAX_TOOL_OUTPUT_BYTES || Buffer.byteLength(record.stderr) > MAX_TOOL_OUTPUT_BYTES) throw new Error(`Tool output for ${record.evidenceId} exceeds ${MAX_TOOL_OUTPUT_BYTES} bytes per stream.`);
    const directory = join(this.runDirectory(runId), 'tool-output');
    ensurePrivateDirectory(directory);
    const write = (name: string, text: string): string => {
      const target = join(directory, name);
      writeFileSync(`${target}.tmp`, text, { encoding: 'utf8', mode: 0o600 });
      renameSync(`${target}.tmp`, target);
      chmodSync(target, 0o600);
      return createHash('sha256').update(text).digest('hex');
    };
    const stdoutSha256 = write(`${record.evidenceId}.stdout`, record.stdout);
    const stderrSha256 = write(`${record.evidenceId}.stderr`, record.stderr);
    const header = { evidenceId: record.evidenceId, runId, source: record.source, status: record.status, timedOut: record.timedOut, truncated: record.truncated, sha256: record.sha256, digestMethod: record.digestMethod, stdoutSha256, stderrSha256, stdoutBytes: Buffer.byteLength(record.stdout), stderrBytes: Buffer.byteLength(record.stderr) };
    const path = join(directory, `${record.evidenceId}.json`);
    write(`${record.evidenceId}.json`, `${JSON.stringify(header, null, 2)}\n`);
    return { path, stdoutSha256, stderrSha256 };
  }

  /**
   * Read a stored tool output back and say what the read established: whether the
   * streams still match the digests stored with them, and whether they reproduce the
   * capture header's claimed evidence digest (unknowable when truncated). This low-level
   * check does not bind the header to a manifest; use readManifestToolOutput for recovery.
   */
  readToolOutput(runId: string, evidenceId: string): { record: ToolOutputRecord; verification: ToolOutputVerification } {
    return readCapturedOutput(this.root, runId, evidenceId);
  }

  /** Age of a stored run (from its manifest) in milliseconds; undefined when it cannot be read. */
  runAgeMs(runId: string, now = Date.now()): number | undefined {
    try { return now - lstatSync(join(this.root, safeRunDirectoryName(runId), 'manifest.json')).mtimeMs; } catch { return undefined; }
  }

  /** Delete one stored run's local evidence (manifest, events, handoffs, tool output). Never touches worktrees. */
  deleteRun(runId: string): void {
    const name = safeRunDirectoryName(runId);
    const target = join(this.root, name);
    let stored = false;
    try { stored = lstatSync(join(target, 'manifest.json')).isFile(); } catch { stored = false; }
    if (name !== runId || !stored) throw new Error(`No stored run ${runId}.`);
    rmSync(target, { recursive: true, force: true });
  }

  /** Stored runs, most recently written first. Only a regular manifest file (not a symlink) counts. */
  listRunIds(): string[] {
    let entries;
    try { entries = readdirSync(this.root, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const runs: Array<{ name: string; mtime: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const stat = lstatSync(join(this.root, entry.name, 'manifest.json'));
        if (stat.isFile()) runs.push({ name: entry.name, mtime: stat.mtimeMs });
      } catch { /* not a stored run */ }
    }
    return runs.sort((a, b) => b.mtime - a.mtime).map((run) => run.name);
  }

  /** Most recently written run manifest, if any. */
  latestRunId(): string | undefined {
    return this.listRunIds()[0];
  }

  /**
   * Read a stored manifest without creating directories. Callers validate the contract.
   * One descriptor is checked and read, so the file cannot be swapped in between, and a
   * symlink or non-regular file (for example a FIFO that would block) is refused.
   */
  readManifest(runId: string, maxBytes = 16 * 1024 * 1024): unknown {
    const label = `Run manifest for ${runId}`;
    try { return JSON.parse(readStoredText(join(this.root, safeRunDirectoryName(runId), 'manifest.json'), maxBytes, label)) as unknown; }
    catch (error) {
      if (error instanceof Error && error.message === `${label} is not stored.`) throw new Error(`No stored run manifest for ${runId}.`);
      throw error;
    }
  }

  /**
   * Read a run's journal (`events.jsonl`) without creating directories: empty when none is
   * stored; refused when it is not a regular file or exceeds `maxBytes` (the Runs view's bound).
   */
  readJournal(runId: string, maxBytes = 1024 * 1024): string {
    const label = `Run journal for ${runId}`;
    try { return readStoredText(join(this.root, safeRunDirectoryName(runId), 'events.jsonl'), maxBytes, label); }
    catch (error) {
      if (error instanceof Error && error.message === `${label} is not stored.`) return '';
      throw error;
    }
  }

  appendEvent(event: RunEvent): string {
    const target = join(this.runDirectory(event.runId), 'events.jsonl');
    ensurePrivateDirectory(dirname(target));
    appendFileSync(target, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(target, 0o600);
    return target;
  }
}

/** Read-only low-level capture reader; its hashes alone are not manifest provenance. */
function readCapturedOutput(root: string, runId: string, evidenceId: string): { record: ToolOutputRecord; verification: ToolOutputVerification } {
  if (!EVIDENCE_ID.test(evidenceId)) throw new Error(`Invalid evidence id: ${evidenceId}`);
  const directory = join(root, safeRunDirectoryName(runId), 'tool-output');
  const header = JSON.parse(readStoredText(join(directory, `${evidenceId}.json`), 1024 * 1024, `Tool output record ${evidenceId}`)) as Partial<ToolOutputRecord> & { runId?: string; stdoutSha256?: string; stderrSha256?: string };
  if (header.evidenceId !== evidenceId || header.runId !== runId) throw new Error(`Tool output record ${evidenceId} does not belong to run ${runId}.`);
  const stdout = readStoredText(join(directory, `${evidenceId}.stdout`), MAX_TOOL_OUTPUT_BYTES, `Tool output ${evidenceId} stdout`);
  const stderr = readStoredText(join(directory, `${evidenceId}.stderr`), MAX_TOOL_OUTPUT_BYTES, `Tool output ${evidenceId} stderr`);
  const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
  const storedIntact = digest(stdout) === header.stdoutSha256 && digest(stderr) === header.stderrSha256;
  const record: ToolOutputRecord = {
    evidenceId, source: String(header.source ?? ''), status: typeof header.status === 'number' ? header.status : null, timedOut: header.timedOut === true, truncated: header.truncated === true,
    stdout, stderr, sha256: String(header.sha256 ?? ''), digestMethod: header.digestMethod === 'combined' ? 'combined' : 'streams',
  };
  const matchesEvidence = record.truncated ? undefined : (record.digestMethod === 'combined' ? combinedDigest(stdout, stderr) : streamsDigest(stdout, stderr)) === record.sha256;
  return { record, verification: { storedIntact, matchesEvidence } };
}

export class ToolOutputIntegrityError extends Error {}

/** Recover only a capture anchored to the selected validated manifest; no paths from evidence URIs are followed. */
export function readManifestToolOutput(root: string, manifest: RunManifest, evidenceId: string): { record: ToolOutputRecord; verification: ToolOutputVerification } {
  if (safeRunDirectoryName(manifest.runId) !== manifest.runId || !EVIDENCE_ID.test(evidenceId)) throw new Error('Invalid run or evidence identity.');
  const matches = manifest.results.flatMap((result) => result.evidence).filter((item) => item.id === evidenceId);
  const evidence = matches[0];
  if (matches.length !== 1 || !evidence || !['test', 'tool'].includes(evidence.kind) || !evidence.sha256 || !/^[a-f0-9]{64}$/.test(evidence.sha256)) throw new Error('No unique digest-bound tool evidence in this manifest.');
  for (const folder of [root, join(root, manifest.runId), join(root, manifest.runId, 'tool-output')]) {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe capture directory.');
  }
  for (const suffix of ['json', 'stdout', 'stderr']) {
    const stat = lstatSync(join(root, manifest.runId, 'tool-output', `${evidenceId}.${suffix}`));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) throw new Error('Unsafe capture file.');
  }
  let stored: ReturnType<typeof readCapturedOutput>;
  try { stored = readCapturedOutput(root, manifest.runId, evidenceId); }
  catch { throw new Error('Capture unavailable; check stored metadata, paths and file limits.'); }
  if (stored.record.sha256 !== evidence.sha256 || stored.record.source !== evidence.source) throw new ToolOutputIntegrityError('Capture metadata differs from the run manifest.');
  if (stored.record.digestMethod !== 'streams') throw new ToolOutputIntegrityError('Legacy combined digests cannot verify exact captured bytes and stream identity. Original stored evidence was preserved.');
  if (!stored.verification.storedIntact || stored.verification.matchesEvidence !== true) throw new ToolOutputIntegrityError('Capture cannot be verified against the manifest digest (changed or truncated output).');
  return stored;
}
