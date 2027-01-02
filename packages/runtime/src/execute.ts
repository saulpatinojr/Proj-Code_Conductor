import { providerReadinessProblem } from './provider-readiness.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AgentAssignment, AgentResult, ApprovalRecord, ApprovalRequest, HandoffPacket, MergeDecision, ReviewGateDecision, RunManifest, TaskEnvelope } from '@code-conductor/schemas';
import { buildHandoffPacket, describeHandoff, handoffExpired, renderHandoff, validHandoffTtl } from './handoff.js';
import type { HarnessAdapter, HarnessExecutionOutcome, HarnessExecutionRequest } from '@code-conductor/adapters';
import { createBuiltinAdapters, parseTokenUsage, processEnding, processSucceeded, type AcpUsageReport } from '@code-conductor/adapters';
import { buildUsageLedger, ledgerBillingFor, probeLedgerBilling, TOKENS_NOT_REPORTED, type UsageLedgerCallInput, type UsageLedgerRecordInput } from './usage-ledger.js';
import { recordRepoMaps } from './repo-map.js';
import { recordReviewRecords } from './review-record.js';
import { recordAssignmentFailures, recordGateFailures, runSecondOpinions } from './second-opinion.js';
import { RunStore, buildRunCostReport, decideReviewGate, repoMapStaleness } from '@code-conductor/evidence';
import { blockingGateFailure, detectGateProfiles, executeGatePlan, planGates, type CommandExecutor, type GateExecution, type PlannedGate } from '@code-conductor/gates';
import { assertAgentWorktree, assertSafeChangedPaths, commitAgentChanges, commitsSince, controlStateChanges, gitControlState, headTree, isAncestor, isSensitiveRepositoryPath, MAX_SCAN_BYTES, newGitlinks, readRepositoryIdentity, redactSecrets, removeCleanAgentWorktree, scanForNewSecrets, scanHistoryForNewSecrets, treeChangedFiles, workingTreeState, WorktreeManager, worktreeTips, type GitControlState, type WorktreeHandle, type WorktreeTips } from '@code-conductor/git';
import { ApprovalGate, approvalBlocker, type Approver } from '@code-conductor/policy';
import { externalAwaitingResult, parseAgentResult } from './result.js';
import { planTask, roleInstructions, type MappingPlanOptions, type TaskPlan } from './planner.js';
import { boundariesForChangedPaths, evaluateMappingTrigger } from './mapping-trigger.js';
import { manualSpecialistProblem } from './blueprint-runtime.js';
import { GIT_CONTROL_CHANGED } from './next-actions.js';
import { shortList, summarizeFiles } from './change-summary.js';
import { gateOutputRenderer, type ToolOutputMode } from './tool-output.js';

export interface ExecuteOptions {
  execute?: boolean;
  adapters?: Map<string, HarnessAdapter>;
  store?: RunStore;
  worktrees?: WorktreeManager;
  gateExecutor?: CommandExecutor;
  timeoutMs?: number;
  keepWorktrees?: boolean;
  /** Workstation trust for this harness, mode and surface, bound to the installed client version when given. */
  isHarnessTrusted?: (harness: string, mode: 'read' | 'modify', surface?: string, clientVersion?: string) => boolean;
  /**
   * Asked immediately before each consequential action: starting a provider
   * process, disclosing context to it, running gate commands and committing.
   * Without one, every such action fails closed. Workstation trust is not approval.
   */
  approver?: Approver;
  /** Gate profiles a person chose for this run; otherwise profiles are detected. */
  gateProfiles?: string[];
  /** Mapping facts for this run's plan (#342 phase 4): declared boundaries or expected files, a stored Repo Map the plan is written against, or a recorded waiver of the mapping step. */
  mapping?: MappingPlanOptions;
  /**
   * How gate output appears in evidence: `bounded` (default, the first 8,000 characters)
   * or the opt-in `summary` (verbatim-line summary). The full output is stored with the
   * run either way, and every record ends with its recovery pointer (#94).
   */
  toolOutput?: ToolOutputMode;
  approvalTtlMs?: number;
  /** How long a handoff packet stays valid (default 24 hours). */
  handoffTtlMs?: number;
  now?: () => number;
}
export interface ExecuteOutcome { plan: TaskPlan; manifest: RunManifest; manifestPath: string; pendingExternal: AgentAssignment[]; worktrees: WorktreeHandle[] }

/**
 * The exact prompt an assignment receives; also used for a person-driven manual handoff.
 * `rules` are the role's configured instructions (`roleInstructions`), rendered after the
 * role line so every client gets the same role text whatever agents it has installed.
 */
export function assignmentPrompt(task: TaskEnvelope, assignment: AgentAssignment, handoff?: { packet: HandoffPacket; sha256?: string }, rules: readonly string[] = [], retry?: { attempt: number; rejection: string }, mappingNote?: string): string {
  const specialist = assignment.manualSpecialist;
  return [
    `Code Conductor task ${task.id}.`, `Objective: ${task.objective}`, `Role: ${assignment.role}. Stance: ${assignment.stance}.`,
    ...(rules.length ? ['Role rules:', ...rules.map((rule) => `- ${rule}`)] : []),
    ...(mappingNote ? [mappingNote] : []),
    `Harness: ${assignment.harness}. Surface: ${assignment.surface ?? 'unspecified'}.`,
    ...(specialist ? [
      `Manual referral only: ${specialist.id} from pack ${specialist.pack} (source SHA-256 ${specialist.sourceDigest}). No named specialist was invoked.`,
      `Reviewed handoff template SHA-256 ${specialist.templateDigest}. Follow the per-run task, authority and dependency evidence below; this referral grants no authority.`,
    ] : ['Generic role execution; no named specialist is asserted.']),
    `Authority: ${assignment.authority.join(', ') || 'observe'}.`,
    `Acceptance criteria: ${task.acceptanceCriteria.length ? task.acceptanceCriteria.join(' | ') : 'Use repository task definition and policy.'}`,
    `Constraints: ${task.constraints.length ? task.constraints.join(' | ') : 'None specified.'}`,
    `Specializations: ${task.specializations?.length ? task.specializations.join(', ') : 'Use approved routing/configuration.'}`,
    'Read AGENTS.md and applicable repository instructions before acting.',
    'Do not reveal private chain-of-thought. Return conclusions, evidence, changes, tests, findings, risks, blockers, and recommendation only.',
    ...(handoff ? [renderHandoff(handoff.packet, handoff.sha256)] : []),
    // The contract's enumerations and shapes, so a client that cannot read the schema still
    // reports in it: the first R1 dogfood's reviewer did a full review and was rejected twice
    // for "success", "approve" and "suggestion" (#4).
    ...(retry ? [`Attempt ${retry.attempt}: your previous reply was rejected because ${retry.rejection} Do the same work again and end with a result line that follows the contract below exactly.`] : []),
    ...RESULT_CONTRACT,
    ...(assignment.role === 'mapper' ? ['For this mapping assignment the result object MUST also carry repoMap: a Repo Map object with exactly these keys — version (the number 1), mapId (of the form RM-<yyyymmdd>-<short-slug>), mapVersion (the number 1 for a new map), scope (one sentence naming what the map was made for), createdAt (an ISO timestamp), sourceState, entries and challenges. sourceState is an object with exactly two keys: commit (the full hash of the commit you read) and clean (true or false: whether the working tree was clean). Each entry is an object with id (a short unique slug), kind (exactly one of package, module, file, entry-point, test, config, doc), path, summary, confidence (exactly one of verified, inferred, unknown, unexamined) and optionally dependsOn (an array of the ids of other entries this one depends on). challenges is an empty array unless the task named challenges; each challenge is an object with entryId, challenger, at, outcome (exactly one of upheld, corrected, unresolved) and note. Use no keys beyond these anywhere in the map: a map with missing or extra keys fails validation and is discarded. Input filtering for this seat: the objective above and the repository are your only inputs; do not open .env files, credential or key material, or content unrelated to the mapping question, and never copy a secret value into the map.'] : []),
    ...(assignment.role === 'run_reviewer' ? ['For this run-review assignment the result object MUST also carry reviewRecord: a Review Record object at run scope with exactly these keys — version (the number 1), recordId (of the form RR-<yyyymmdd>-<short-slug>), recordVersion (the number 1 for a new record), scope (the word run), runId (the id of this run), round (the number 1), changeSet, reviewer, independence, checkInputs, findings and createdAt (an ISO timestamp). changeSet is an object with commit (the hash of the final integrated change set you reviewed) and optionally tree. reviewer is an object with agentId, role, harness and provider. independence is an object with statement (what you did not touch in this run) and optionally couldNotVerify (an array of strings naming anything you contributed or could not independently verify). checkInputs is an array of objects with kind and summary: the automated checks you relied on. Each finding is an object with id (a short unique slug), class (exactly one of blocking, non-blocking, informational), summary, raisedBy (your agent id) and disposition (exactly one of open, fixed, waived, accepted; a waived finding also carries waiver, an object with reason and by). Use no keys beyond these anywhere in the record: a record with missing or extra keys fails validation and is discarded. Review only the integration seams; do not re-review every line.'] : []),
    ...(assignment.role === 'second_opinion' ? ['For this second-opinion assignment the result object MUST also carry secondOpinion: an object with diagnosis (why the same error happened twice, in your own terms) and recommendation (the one next move you recommend). Work only from the error slice in this prompt; do not implement anything.'] : []),
    `Your FINAL line MUST be CC_RESULT_JSON:<single-line JSON object> with exactly the keys status, changes, tests, evidence, findings, risks, blockers, recommendation, and optionally notVerified (a list of checks you did not perform or could not verify)${assignment.role === 'mapper' ? ' and repoMap (the Repo Map, for this mapping assignment)' : ''}${assignment.role === 'run_reviewer' ? ' and reviewRecord (the Review Record, for this run-review assignment)' : ''}${assignment.role === 'second_opinion' ? ' and secondOpinion (your diagnosis and recommendation, for this second-opinion assignment)' : ''}.`,
  ].join('\n');
}

/**
/** What an assignment is told about the run's mapping state (#342 phase 4): the map the plan cites, the mapper staffed ahead of it, or the recorded waiver. */
function mappingNoteFor(plan: TaskPlan, assignment: AgentAssignment): string | undefined {
  const mapping = plan.planReview.mapping;
  if (!mapping) return undefined;
  if (mapping.citedMap) return `Plan mapping: this plan was written against Repo Map ${mapping.citedMap.mapId} version ${mapping.citedMap.mapVersion}. Treat the map as the plan's picture of the repository; if the code disagrees with it, record the disagreement in your result instead of smoothing it over.`;
  if (mapping.state === 'required' && assignment.role !== 'mapper') return 'Plan mapping: a mapper seat is mapping this repository in this run, before implementation; implementation starts from that map.';
  if (mapping.state === 'waived' && mapping.waiver) return `Plan mapping: the mapping step was waived for this run (${mapping.waiver.reason}; waived by ${mapping.waiver.by}). The waiver is recorded in the plan.`;
  return undefined;
}

/** The largest Repo Map content note surfaced into a dependent seat's prompt (#362). */
export const MAX_SURFACED_MAP_CHARS = 12_000;

/**
 * What a dependent seat is told OF the map, not just about it (#362 phase 1): when
 * this assignment's dependency chain includes the run's mapper and the mapper's
 * result carries a Repo Map, the map's content is surfaced into the seat's prompt —
 * entries with their confidence markings, challenges, and the scope citation — so
 * the seat works from the map instead of only knowing one exists. The run store
 * remains the source of truth; this note is a bounded rendering of the stored map,
 * and truncation, when it happens, is stated on the note rather than silent.
 */
export function repoMapContentNoteFor(plan: TaskPlan, assignment: AgentAssignment, results: readonly AgentResult[]): string | undefined {
  const byId = new Map(plan.assignments.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const queue = [...assignment.dependsOn];
  let mapperId: string | undefined;
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const dependency = byId.get(id);
    if (!dependency) continue;
    if (dependency.role === 'mapper') { mapperId = dependency.id; break; }
    queue.push(...dependency.dependsOn);
  }
  if (!mapperId) return undefined;
  const map = results.find((result) => result.assignmentId === mapperId)?.repoMap;
  if (!map) return undefined;
  const header = `Repo Map content: this run's mapper seat produced Repo Map ${map.mapId} version ${map.mapVersion} (scope: ${map.scope}; recorded at commit ${map.sourceState.commit.slice(0, 12)}, ${map.sourceState.clean ? 'clean' : 'dirty'} tree). Its entries are claims with confidence marks — verified was checked, inferred was reasoned, unknown and unexamined were not established. If the code disagrees with the map, record the disagreement in your result instead of smoothing it over.`;
  const lines = map.entries.map((entry) => `- [${entry.confidence}] ${entry.kind} ${entry.path} — ${entry.summary}${entry.dependsOn?.length ? ` (depends on: ${entry.dependsOn.join(', ')})` : ''}`);
  for (const challenge of map.challenges) lines.push(`- challenge on entry ${challenge.entryId} by ${challenge.challenger}: ${challenge.outcome} — ${challenge.note}`);
  const full = [header, ...lines].join('\n');
  if (full.length <= MAX_SURFACED_MAP_CHARS) return full;
  const kept = [header];
  let used = header.length;
  let shown = 0;
  for (const line of lines) {
    if (used + line.length + 1 > MAX_SURFACED_MAP_CHARS - 200) break;
    kept.push(line); used += line.length + 1; shown += 1;
  }
  kept.push(`- … map content truncated: ${shown} of ${lines.length} lines shown. The full map is in the run store as ${map.mapId} version ${map.mapVersion}.`);
  return kept.join('\n');
}

/** What an assignment is told about the run-level review reservation (#351 phase 3). */
function runReviewNoteFor(plan: TaskPlan, assignment: AgentAssignment): string | undefined {
  const runReview = plan.planReview.runReview;
  if (!runReview) return undefined;
  if (assignment.role === 'run_reviewer' && runReview.state === 'reserved') return `Run review: you hold this run's reserved run-level review seat (${runReview.reservedProvider} was reserved at planning and held no other seat in this run). Review the final integrated change set at its seams and return the Review Record at run scope.`;
  if (assignment.role === 'run_reviewer' && runReview.state === 'fallback') return `Run review: every lab contributed to this run, so you hold the run-level review as the disclosed fallback (${runReview.fallbackContribution}). State in the record's independence what you contributed and what you therefore could not independently verify.`;
  if (runReview.state === 'reserved' || runReview.state === 'fallback') return 'Run review: a run-level reviewer seat is held in this run and reviews the final integrated change set at its seams when implementation is done.';
  if (runReview.state === 'doubled') return 'Run review: no separate run-level seat is held in this run; the task review doubles as the run-level review when it covers the identical final change set.';
  return undefined;
}

/**
 * The workstation smoke test's prompt. It states the same result contract as a run: with
 * only empty lists to copy, a client that reports what it did has to guess their shapes.
 */
export function smokePrompt(objective: string): string {
  return [
    objective,
    ...RESULT_CONTRACT,
    'Final line: CC_RESULT_JSON:{"status":"completed","changes":[],"tests":[],"evidence":[],"findings":[],"risks":[],"blockers":[],"recommendation":"ready"}',
  ].join('\n');
}

/** The AgentResult fields an agent controls, with their allowed values, and one valid example. */
const RESULT_CONTRACT = [
  'Result contract: status is one of completed, awaiting_external, blocked, failed, cancelled. recommendation is one of continue, review, changes_required, ready, human_required (a reviewer that approves says ready; a builder says review). changes, risks, blockers and notVerified are lists of strings. tests is a list of {"gate": string, "status": "passed"|"failed"|"skipped", "evidenceIds": [string], "summary"?: string}. evidence is a list of {"id": string, "kind": "repository"|"test"|"documentation"|"tool"|"human"|"agent_output"|"other", "source": string, "summary": string}. findings is a list of {"id": string, "severity": "info"|"low"|"medium"|"high"|"critical", "summary": string, "evidenceIds": [string], "blocking": boolean}. No other keys anywhere; ids are strings you choose (E-1, F-1). A finding is a defect in the change, with evidence, and blocking is true only when that defect must be fixed before merge; a check you could not run is not a finding, name it in notVerified.',
  'Valid example: {"status":"completed","changes":[],"tests":[{"gate":"unit-tests","status":"passed","evidenceIds":["E-1"],"summary":"3 passed"}],"evidence":[{"id":"E-1","kind":"test","source":"vitest","summary":"tests/runtime/change-summary.test.ts: 3 passed"}],"findings":[{"id":"F-1","severity":"low","summary":"No empty-list case","evidenceIds":["E-1"],"blocking":false}],"risks":[],"blockers":[],"recommendation":"ready","notVerified":["npm run typecheck"]}',
];

function sha256(text: string): string { return createHash('sha256').update(text).digest('hex'); }

// Location and kind only, never the matched value.
function describeSecrets(secrets: ReadonlyArray<{ path: string; line: number; kind: string }>): string {
  return `${secrets.slice(0, 10).map((item) => `${item.path}:${item.line} ${item.kind}`).join('; ')}${secrets.length > 10 ? `; and ${secrets.length - 10} more` : ''}`;
}
// Content Code Conductor did not scan is never committed by it.
function describeUnscanned(files: readonly string[]): string {
  return `${files.length} file(s) past the ${MAX_SCAN_BYTES / (1024 * 1024)} MiB credential-scan budget were not scanned: ${files.slice(0, 10).join(', ')}${files.length > 10 ? `, … (${files.length - 10} more)` : ''}`;
}

// The ends of an agent worktree's history, each labelled as a person would look for it: the
// branch, or HEAD with the branch it is on or "detached".
function historyEnds(found: WorktreeTips, branch: string): Map<string, string> {
  const ends = new Map<string, string>();
  if (found.branch) ends.set(found.branch, branch);
  if (found.head && found.head !== found.branch) ends.set(found.head, `HEAD (${found.headRef ? `on ${found.headRef.replace(/^refs\/heads\//, '')}` : 'detached'} at ${found.head.slice(0, 12)})`);
  return ends;
}

// The commits between `from` and each end, the paths they touched, and the ends that carry them.
function historySince(path: string, from: string, ends: ReadonlyMap<string, string>): { commits: string[]; files: string[]; where: string } {
  const histories = [...ends].map(([tip, label]) => ({ label, ...commitsSince(path, from, tip) }));
  return {
    commits: [...new Set(histories.flatMap((item) => item.commits))],
    files: [...new Set(histories.flatMap((item) => item.files))].sort(),
    where: histories.filter((item) => item.commits.length).map((item) => item.label).join(' and '),
  };
}

// Every file version those commits introduced is scanned, so a credential added and removed
// again is still found; history past the scan budget fails closed.
function assertHistoryClean(path: string, from: string, ends: ReadonlyMap<string, string>, subject: (label: string) => string, then: (label: string) => string): void {
  for (const [tip, label] of ends) {
    const scan = scanHistoryForNewSecrets(path, from, tip);
    if (scan.findings.length) throw new Error(`${subject(label)} add credential-looking strings (${describeSecrets(scan.findings)}). Even if later removed, their content stays in history. ${then(label)}`);
    if (scan.unscanned.length) throw new Error(`${subject(label)} could not be fully scanned for credentials: ${describeUnscanned(scan.unscanned)}. ${then(label)}`);
  }
}

/**
 * The run's merge decision, which fails closed: `ready` needs every result completed with
 * a positive recommendation, no unresolved blocking finding, every approval granted and
 * at least one blocking deterministic gate that ran and passed. A reviewer's
 * `changes_required`, a cancelled assignment, a run with no results and a run in which no
 * gate ran were each `ready` before the 2026-10-19 dogfood review found them (#4).
 */
export function mergeDecision(task: TaskEnvelope, results: readonly AgentResult[], gates: readonly GateExecution[], approvals: readonly ApprovalRecord[], reviewGate?: ReviewGateDecision): MergeDecision {
  const evidenceIds = [...new Set([...results.flatMap((r) => r.evidence.map((e) => e.id)), ...gates.flatMap((g) => g.result.evidenceIds)])];
  if (!results.length) return { decision: 'human_required', rationale: 'No assignment produced a result, so nothing was built, reviewed or validated.', evidenceIds };
  if (results.some((r) => r.status === 'awaiting_external')) return { decision: 'human_required', rationale: 'One or more assignments require an external/manual platform step.', evidenceIds };
  if (approvals.some((record) => record.status !== 'approved')) return { decision: 'human_required', rationale: 'A required pre-action approval was missing, denied, expired or invalidated by a context change; those actions were not performed.', evidenceIds };
  if (results.some((r) => r.recommendation === 'human_required')) return { decision: 'human_required', rationale: 'An assignment needs a person to review it before merge, for example commits the agent made itself, which Code Conductor did not approve, or Git configuration changed during the run.', evidenceIds };
  if (results.some((r) => r.status === 'failed' || r.status === 'blocked' || r.status === 'cancelled')) return { decision: 'changes_required', rationale: 'One or more agent assignments failed, were blocked or were cancelled.', evidenceIds };
  if (blockingGateFailure(gates)) return { decision: 'changes_required', rationale: 'A blocking deterministic gate failed.', evidenceIds };
  if (results.some((r) => r.findings.some((f) => f.blocking))) return { decision: 'blocked', rationale: 'An unresolved blocking finding remains.', evidenceIds };
  if (results.some((r) => r.recommendation === 'changes_required')) return { decision: 'changes_required', rationale: 'An assignment recommends changes before merge.', evidenceIds };
  if (!gates.some((g) => g.blocking && g.result.status === 'passed')) return { decision: 'changes_required', rationale: 'No blocking deterministic gate ran and passed; readiness requires at least one (AGENTS.md section 5).', evidenceIds };
  if (task.risk === 'R3' || task.risk === 'R4') return { decision: 'human_required', rationale: `${task.risk} policy requires explicit human approval.`, evidenceIds };
  // The review gate is the last check before ready: it can hold a run open, but
  // it never masks a stronger outcome above (a person required, a block, a failure).
  if (reviewGate?.decision === 'block') return { decision: 'changes_required', rationale: `The review gate blocks this run: ${reviewGate.reasons.join(' ')}`, evidenceIds };
  return { decision: 'ready', rationale: 'Required assignments completed and blocking deterministic gates passed.', evidenceIds };
}

export async function executeTask(root: string, task: TaskEnvelope, options: ExecuteOptions = {}): Promise<ExecuteOutcome> {
  const adapters = options.adapters ?? createBuiltinAdapters();
  const store = options.store ?? new RunStore();
  const available = new Set([...adapters.entries()].filter(([, adapter]) => adapter.available()).map(([id]) => id));
  const plan = planTask(root, task, { availableHarnesses: available.size ? available : undefined, inventoryHarnesses: available, ...(options.gateProfiles ? { gateProfiles: options.gateProfiles } : {}), ...(options.mapping ? { mapping: options.mapping } : {}) });
  const manifest: RunManifest = { planReview: plan.planReview, runId: plan.runId, task, repositoryIdentity: readRepositoryIdentity(root), assignments: plan.assignments, results: [], gates: [] };
  if (options.handoffTtlMs !== undefined && !validHandoffTtl(options.handoffTtlMs)) throw new Error('Handoff TTL must be a positive number of milliseconds, at most 7 days.');
  const clock = options.now ?? Date.now;
  const approvals = new ApprovalGate({ ...(options.approver ? { approver: options.approver } : {}), ...(options.approvalTtlMs !== undefined ? { ttlMs: options.approvalTtlMs } : {}), ...(options.now ? { now: options.now } : {}) });
  // Every consequential action goes through here. A request that cannot even be
  // built (for example Git failing to report the working tree) fails closed.
  const authorize = async (build: () => ApprovalRequest[]): Promise<{ approved: boolean; blocker: string }> => {
    try {
      const outcome = await approvals.authorize(build);
      manifest.approvals = [...approvals.records];
      for (const record of outcome.records) store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'approval.decided', ...(record.assignmentId ? { assignmentId: record.assignmentId } : {}), message: `${record.action}: ${record.status}`, data: { requestDigest: record.requestDigest, approver: record.approver } });
      return { approved: outcome.approved, blocker: approvalBlocker(outcome.records) };
    } catch (error) {
      return { approved: false, blocker: `Pre-action approval could not be established (${error instanceof Error ? error.message : String(error)}); the action was not performed.` };
    }
  };
  const blockedResult = (assignment: AgentAssignment, blocker: string): AgentResult => ({ ...externalAwaitingResult(assignment, blocker), status: 'blocked', recommendation: 'human_required' });
  // Versioned handoff from the completed work an assignment depends on: explicit
  // recipient, expiry, prior findings, unresolved disagreements and provenance. Only
  // called after the Git-control check for `cwd` passed, because its provenance hashes
  // the working tree with `git add`, which runs filters the configuration defines.
  const prepareHandoff = (assignment: AgentAssignment, cwd: string): { handoff?: { packet: HandoffPacket; sha256: string }; blocker?: string } => {
    if (!assignment.dependsOn.length) return {};
    try {
      const state = workingTreeState(cwd);
      const packet = buildHandoffPacket(manifest, assignment, { repository: cwd, revision: state.revision, tree: state.tree }, { ...(options.handoffTtlMs !== undefined ? { ttlMs: options.handoffTtlMs } : {}), now: clock() });
      if (!packet) return {};
      const digest = store.saveHandoff(packet);
      manifest.handoffs = [...(manifest.handoffs ?? []), { id: packet.id, to: assignment.id, sha256: digest, expiresAt: packet.expiresAt }];
      return { handoff: { packet, sha256: digest } };
    } catch (error) {
      return { blocker: `The handoff packet for ${assignment.id} could not be prepared (${error instanceof Error ? error.message : String(error)}).` };
    }
  };
  const pendingExternal: AgentAssignment[] = [];
  // Every provider call in this run, per seat, for the run's usage ledger (#342 phase 1).
  const ledgerRecords: UsageLedgerRecordInput[] = [];
  // Provider calls made after the ledger's first save — the second-opinion seat
  // and the opinion-driven re-run (#368 phase 1): the ledger is saved before the
  // stuck trigger runs, so those calls are collected here and the ledger is
  // rebuilt and re-stored with them once the trigger has run.
  const postLoopLedger = new Map<string, { assignment: AgentAssignment; adapter: HarnessAdapter; calls: UsageLedgerCallInput[]; protocolUsage?: UsageLedgerRecordInput['protocolUsage'] }>();
  const recordPostLoopCall = (assignment: AgentAssignment, adapter: HarnessAdapter, outcome: HarnessExecutionOutcome): void => {
    const tokens = parseTokenUsage(assignment.harness, outcome.stdout);
    const entry = postLoopLedger.get(assignment.id) ?? { assignment, adapter, calls: [] };
    entry.calls.push({ attempt: entry.calls.length + 1, startedAt: outcome.startedAt, finishedAt: outcome.finishedAt, ...(tokens ? { tokens } : { tokensUnavailable: TOKENS_NOT_REPORTED }) });
    if (outcome.acpUsage) entry.protocolUsage = outcome.acpUsage;
    postLoopLedger.set(assignment.id, entry);
  };
  // Mid-run mapping trigger state (#342 phase 4): the files implementation has changed
  // so far in this run, and the block message once the change has grown past the
  // trigger with no map in place. A plan that already staffed a mapper, cited a map,
  // or recorded a waiver never blocks here.
  const midRunChanges = new Set<string>();
  let midRunMappingBlock: string | undefined;
  const mappingSettledAtPlan = plan.assignments.some((assignment) => assignment.role === 'mapper')
    || ['satisfied', 'waived', 'advisory'].includes(plan.planReview.mapping?.state ?? 'not_required');
  // Where each agent worktree's history ended once its own commits were checked, and the steps
  // that ran in it afterwards (reviewers and gate commands use the builder's worktree).
  const checked = new Map<string, { handle: WorktreeHandle; assignmentId: string; tips: WorktreeTips }>();
  const laterSteps = new Map<string, string[]>();
  const ranIn = (path: string, step: string): void => { if (checked.has(path)) laterSteps.set(path, [...(laterSteps.get(path) ?? []), step]); };
  const createdWorktrees: WorktreeHandle[] = [];
  const executedGates: GateExecution[] = [];
  let primaryBuilderWorktree: WorktreeHandle | undefined;
  // Git configuration defines programs Code Conductor's own `git add` runs (clean and
  // process filters), and grafts or a shallow file change which history it sees. A
  // provider that changed them could get its programs run outside its own sandbox. Each
  // directory's state is read once per run and every later check compares against that
  // first reading, so a change between assignments is caught too. Git reports configuration
  // as seen from where it runs, so a directory is only ever compared with itself; the
  // directory that first read a repository (its root, in practice) is read again whenever
  // another of its worktrees is checked, so what an earlier assignment changed there is
  // caught before Git runs in a new agent worktree. Once anything changed (or cannot be
  // read), nothing that would run Git under it happens for the rest of the run.
  let stopped: string | undefined;
  const baselines = new Map<string, GitControlState>();
  const firstReaders = new Map<string, string>();
  const controlChange = (cwd: string, when: string): string | undefined => {
    let changed: string | undefined;
    try {
      const directory = resolve(cwd);
      const current = gitControlState(directory);
      const first = baselines.get(directory);
      // Outside Git from the start there is nothing to guard. A directory that stopped being a
      // work tree after its first reading (a rewritten .git file or core.worktree) has changed.
      if (!current && !first) return undefined;
      const commonDir = (current ?? first!).commonDir;
      const reader = firstReaders.get(commonDir) ?? directory;
      firstReaders.set(commonDir, reader);
      const found = new Set<string>();
      const compare = (path: string, state: GitControlState | undefined): void => {
        const baseline = baselines.get(path);
        if (!state) found.add(`${path} is no longer a Git work tree`);
        else if (!baseline) baselines.set(path, state);
        else {
          for (const change of controlStateChanges(baseline, state)) {
            if (path === directory) found.add(change);
            // A shared change is named once. Repositories nested in the reader matter only to
            // Git run there, and a check of the reader itself compares them.
            else if (!found.has(change) && !change.startsWith('nested repository ')) found.add(`${change} (read in ${path})`);
          }
        }
      };
      compare(directory, current);
      if (reader !== directory) compare(reader, gitControlState(reader));
      // Names are paths, some chosen by the agent; a credential-shaped one is not repeated.
      const list = [...found];
      if (list.length) changed = `changed since Code Conductor first read them in this run (checked ${when}): ${redactSecrets(list.slice(0, 5).join('; ')).text}${list.length > 5 ? `; and ${list.length - 5} more` : ''}`;
    } catch { changed = `could not be read (checked ${when})`; }
    return changed && `${GIT_CONTROL_CHANGED} (config of any scope, info/attributes, info/grafts, shallow, objects/info/alternates, repositories nested in the work tree) for ${cwd} ${changed}. Code Conductor ran no further Git operations under configuration it had not seen and stopped the run; check \`git -C ${cwd} config --list --show-origin\`, the repository's .git directory and any repository nested in the work tree before running again. Agent changes are preserved uncommitted.`;
  };
  // Times and the needs-a-person flag are the runtime's record, set on every save; an agent's own values are never kept.
  const started = new Map<string, string>(); const ended = new Map<string, string>();
  const save = (): string => {
    for (const result of manifest.results) {
      if (!ended.has(result.assignmentId)) ended.set(result.assignmentId, new Date().toISOString());
      const start = started.get(result.assignmentId);
      if (start) result.startedAt = start; else delete result.startedAt;
      result.endedAt = ended.get(result.assignmentId)!;
      result.humanRequired = result.recommendation === 'human_required' || result.status === 'awaiting_external';
    }
    return store.saveManifest(manifest);
  };
  /** The tip of an agent branch where its history was last checked. */
  const recordHead = (path: string, sha: string | undefined): void => {
    const record = manifest.worktrees?.find((item) => item.path === path);
    if (record && sha && /^[a-f0-9]{40,64}$/.test(sha)) record.headSha = sha;
  };
  store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'run.planned', message: `Planned ${plan.assignments.length} assignment(s).` });
  let manifestPath = save();
  // A plan that cites a Repo Map is checked against the store and the repository as
  // they are now (#342 phase 4): a cited map that is missing, or that was recorded
  // against a different repository state, is a disagreement — recorded on the plan,
  // never smoothed over, and never by itself a reason to stop the run.
  if (manifest.planReview?.mapping?.citedMap) {
    const cited = manifest.planReview.mapping.citedMap;
    let disagreement: string | undefined;
    try {
      const map = store.readRepoMap(cited.mapId, { mapVersion: cited.mapVersion });
      try {
        const state = workingTreeState(root);
        const staleness = repoMapStaleness(map, { commit: state.revision, clean: state.tree === headTree(root) });
        if (staleness.state === 'stale') disagreement = `The plan cites Repo Map ${cited.mapId} version ${cited.mapVersion}, recorded at commit ${map.sourceState.commit.slice(0, 12)} (${map.sourceState.clean ? 'clean' : 'dirty'} tree); the repository now differs (${staleness.differs}). The plan may rest on a stale map.`;
      } catch { /* The repository state cannot be read here; no disagreement is claimed. */ }
    } catch {
      disagreement = `The plan cites Repo Map ${cited.mapId} version ${cited.mapVersion}, which is not in this run store; the plan's picture of the repository cannot be checked against it.`;
    }
    if (disagreement) {
      manifest.planReview.mapping.disagreement = disagreement;
      store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'mapping.disagreement', message: disagreement });
      manifestPath = save();
    }
  }
  if (!options.execute) return { plan, manifest, manifestPath, pendingExternal, worktrees: createdWorktrees };
  // Created only to execute: its constructor makes the private worktree folder, and planning creates nothing.
  const worktrees = options.worktrees ?? new WorktreeManager();

  try {
    for (const assignment of plan.assignments) {
      started.set(assignment.id, new Date().toISOString());
      if (stopped) {
        manifest.results.push(blockedResult(assignment, stopped));
        save();
        continue;
      }
      // R4 production policy is a pre-execution boundary, not merely a merge decision.
      if (task.risk === 'R4') {
        manifest.results.push(blockedResult(assignment, 'R4 production execution is blocked. A human must review the plan and use an explicit, separately authorized production workflow; no provider or gate command was started. The only R4 route is `ccon r4-run`: one pre-declared action against one target, planned with no side effect, then executed only after an owner terminal approval and a fresh owner Windows Hello signature over that exact plan.'));
        save();
        continue;
      }
      if (task.risk === 'R3') {
        manifest.results.push(blockedResult(assignment, 'R3 provider and gate execution on the host is blocked because no verified native execution boundary is available for agents. A review-only source intake or workstation smoke result does not establish local-only process, filesystem, network and credential isolation. No provider or gate command was started; use the recorded manual handoff instead. The only R3 execution route is `ccon r3-run`: one fixed offline operation on a reviewed assignment\'s exact committed snapshot in a network-disabled Windows Sandbox guest, after an owner grant and a fresh owner Windows Hello signature.'));
        save();
        continue;
      }
      // Mid-run mapping trigger (#342 phase 4): once the change has grown past the
      // trigger with no map in place, no further implementation runs in this run.
      if (midRunMappingBlock && assignment.authority.includes('modify_worktree')) {
        manifest.results.push(blockedResult(assignment, midRunMappingBlock));
        save();
        continue;
      }
      const unmet = assignment.dependsOn.filter((id) => !manifest.results.some((result) => result.assignmentId === id && result.status === 'completed'));
      if (unmet.length) {
        const waiting = externalAwaitingResult(assignment, `Dependencies not completed: ${unmet.join(', ')}`);
        manifest.results.push({ ...waiting, status: 'blocked', recommendation: 'changes_required' });
        save();
        continue;
      }

      if (assignment.harness === 'internal-validator') {
        const validationRoot = primaryBuilderWorktree?.path ?? root;
        let gatePlan: PlannedGate[];
        let dropped: string[] = [];
        try {
          gatePlan = planGates(validationRoot, options.gateProfiles);
          // An explicit choice replaces detection; say what that leaves out.
          const chosen = new Set(gatePlan.map((item) => item.profile));
          if (gatePlan.some((item) => item.explicit)) dropped = detectGateProfiles(validationRoot).filter((name) => !chosen.has(name));
        }
        catch (error) {
          manifest.results.push({ ...externalAwaitingResult(assignment, `Gate selection failed: ${error instanceof Error ? error.message : String(error)}`), status: 'failed', recommendation: 'changes_required' });
          save();
          continue;
        }
        stopped = controlChange(validationRoot, 'before running gate commands');
        if (stopped) {
          manifest.results.push(blockedResult(assignment, stopped));
          save();
          continue;
        }
        // Read-only assignments ran in the builder's worktree after its commit (#111). Gate
        // evidence is bound to the working tree, while `ccon pr` pushes the committed branch,
        // so the two must still be the same content before any gate runs. An edit left there
        // by a read-only agent, or by something it started, is named and needs a person.
        if (primaryBuilderWorktree && validationRoot === primaryBuilderWorktree.path) {
          let drift: string | undefined;
          try {
            const state = workingTreeState(validationRoot);
            if (state.tree !== headTree(validationRoot)) {
              const steps = laterSteps.get(validationRoot);
              drift = `The working tree of ${validationRoot} no longer matches its HEAD commit${steps ? ` after ${steps.join(', ')} ran there` : ''}: ${summarizeFiles(treeChangedFiles(validationRoot, state.revision, state.tree))}. Gate evidence would describe content that \`ccon pr\` never pushes, so the gate commands did not run. Review the worktree, then commit or discard the edits yourself.`;
            }
          } catch (error) {
            drift = `The working tree of ${validationRoot} could not be compared with its HEAD commit before the gate commands (${error instanceof Error ? error.message : String(error)}); they did not run.`;
          }
          if (drift) {
            manifest.results.push(blockedResult(assignment, drift));
            save();
            continue;
          }
        }
        const runnable = gatePlan.filter((item) => !item.missing.length);
        if (runnable.length) {
          // Gate profiles run the target repository's own scripts, so they are local execution.
          const commands = runnable.map((item) => `${[item.gate.command, ...(item.gate.args ?? [])].join(' ')} [${[item.executable ?? item.gate.command, ...(item.prefixArgs ?? [])].join(' ')}]${item.gate.blocking === false ? ' (advisory)' : ''}`);
          const disclosures = [...new Set(runnable.flatMap((item) => (item.gate.disclosure ? [item.gate.disclosure] : [])))];
          // In an agent worktree, dependencies, .terraform and build output exist only because
          // something in this run created them, possibly the agent; they are ignored by Git.
          const skipped = dropped.length ? ` Detected profile(s) not run because you chose others: ${dropped.join(', ')}.` : '';
          const untrusted = validationRoot === primaryBuilderWorktree?.path ? ' Prerequisites such as installed dependencies, .terraform or build output in this agent worktree were created during the run, possibly by the agent, and are not bound by this approval.' : '';
          const approval = await authorize(() => {
            // Built again after the person decides: Git configuration may have changed meanwhile.
            stopped = controlChange(validationRoot, 'while gate commands were being approved');
            if (stopped) throw new Error(stopped);
            const state = workingTreeState(validationRoot);
            return [{
              action: 'local_execution', runId: plan.runId, taskId: task.id, assignmentId: assignment.id, repository: validationRoot, revision: state.revision, recipient: 'local:deterministic-gates',
              bindings: { tree: state.tree, commands: sha256(JSON.stringify(gatePlan.map((item) => [item.profile, item.gate.id, item.gate.command, item.executable ?? null, item.prefixArgs ?? [], item.gate.args ?? [], item.timeoutMs, item.missing]))), selection: gatePlan.some((item) => item.explicit) ? 'explicit' : 'detected' },
              summary: `Run ${runnable.length} deterministic gate command(s) from the target repository in ${validationRoot}, with your environment: ${commands.join('; ')}${runnable.length < gatePlan.length ? ` (${gatePlan.length - runnable.length} gate(s) with missing prerequisites will not run and count as blocking failures)` : ''}.${skipped}${disclosures.map((text) => ` ${text}`).join('')}${untrusted}`,
            }];
          });
          if (!approval.approved) {
            manifest.results.push(blockedResult(assignment, stopped ? `${stopped} The gate commands did not run.` : approval.blocker));
            save();
            continue;
          }
        }
        const render = gateOutputRenderer(store, plan.runId, options.toolOutput ?? 'bounded', (telemetry) => store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'gate.output.recorded', assignmentId: assignment.id, message: `${telemetry.evidenceId}: ${telemetry.mode}`, data: { ...telemetry } }));
        store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'assignment.started', assignmentId: assignment.id, message: 'Deterministic validation started.', data: { version: 1 } });
        const gateExecutions = await executeGatePlan(validationRoot, gatePlan, options.gateExecutor, { render });
        ranIn(validationRoot, `gate commands (${assignment.id})`);
        executedGates.push(...gateExecutions);
        manifest.gates.push(...gateExecutions.map((item) => item.result));
        const failed = blockingGateFailure(gateExecutions);
        // Gate commands run the repository's own scripts, which can change Git configuration too.
        stopped = controlChange(validationRoot, 'after running gate commands');
        manifest.results.push({
          taskId: task.id, assignmentId: assignment.id, agentId: assignment.agentId, role: assignment.role, stance: assignment.stance,
          provider: assignment.provider, harness: assignment.harness, ...(assignment.surface ? { surface: assignment.surface } : {}), billingChannel: 'local', status: stopped ? 'blocked' : failed ? 'failed' : 'completed', changes: [],
          tests: gateExecutions.map((item) => item.result), evidence: gateExecutions.map((item) => item.evidence), findings: [], risks: [],
          blockers: [...(failed ? ['Blocking deterministic gate failed.'] : []), ...(stopped ? [stopped] : [])], recommendation: stopped ? 'human_required' : failed ? 'changes_required' : 'continue',
        });
        store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'validation.completed', assignmentId: assignment.id, message: failed ? 'failed' : 'completed' });
        save();
        continue;
      }

      const adapter = adapters.get(assignment.harness);
      if (assignment.manualSpecialist || !adapter || !adapter.available()) {
        const problem = manualSpecialistProblem(root, assignment);
        if (problem) { manifest.results.push(blockedResult(assignment, problem)); save(); continue; }
        // A person completes it with `ccon handoff`, which prints the same packet.
        const manualCwd = primaryBuilderWorktree?.path ?? root;
        stopped = assignment.dependsOn.length ? controlChange(manualCwd, 'before preparing a manual handoff') : undefined;
        if (stopped) { manifest.results.push(blockedResult(assignment, stopped)); save(); continue; }
        const prepared = prepareHandoff(assignment, manualCwd);
        const reason = assignment.manualSpecialist
          ? 'The reviewed specialist is a manual referral; no named native binding was used.'
          : `Harness ${assignment.harness} surface ${assignment.surface ?? 'unknown'} requires manual/platform integration or is unavailable on this workstation.`;
        const result = externalAwaitingResult(assignment, `${reason}${prepared.blocker ? ` ${prepared.blocker}` : ''}`);
        manifest.results.push(result); pendingExternal.push(assignment); save(); continue;
      }
      if (adapter.id !== assignment.harness || adapter.provider !== assignment.provider) {
        manifest.results.push(blockedResult(assignment, `Configured assignment ${assignment.harness}/${assignment.provider} does not match the installed adapter ${adapter.id}/${adapter.provider}. The provider was not started or probed.`));
        save(); continue;
      }

      const readinessProblem = await providerReadinessProblem(root, assignment, adapter, options.isHarnessTrusted);
      if (readinessProblem) {
        manifest.results.push({ ...externalAwaitingResult(assignment, readinessProblem), status: 'blocked', recommendation: 'changes_required' });
        save(); continue;
      }
      let cwd = root;
      let assignmentWorktree: WorktreeHandle | undefined;
      if (assignment.authority.includes('modify_worktree')) {
        // `git worktree add` checks files out, which runs smudge filters.
        stopped = controlChange(root, 'before creating an agent worktree');
        if (stopped) { manifest.results.push(blockedResult(assignment, `${stopped} The provider was not started.`)); save(); continue; }
        assignmentWorktree = worktrees.create(root, task.id, assignment.agentId);
        createdWorktrees.push(assignmentWorktree); cwd = assignmentWorktree.path;
        manifest.worktrees = [...(manifest.worktrees ?? []), { assignmentId: assignment.id, path: assignmentWorktree.path, branch: assignmentWorktree.branch, baseSha: assignmentWorktree.baseSha }];
      } else if (primaryBuilderWorktree) cwd = primaryBuilderWorktree.path;

      const surface = assignment.surface ?? adapter.executionSurface;
      const recipient = `${assignment.provider}/${assignment.harness}@${surface}`;
      stopped = controlChange(cwd, `before starting ${recipient}`);
      const prepared = stopped ? {} : prepareHandoff(assignment, cwd);
      const handoff = prepared.handoff;
      const rules = roleInstructions(root, assignment.role);
      let request: HarnessExecutionRequest = { task, assignment, cwd, timeoutMs: options.timeoutMs ?? 1800000, prompt: assignmentPrompt(task, assignment, handoff, rules, undefined, [mappingNoteFor(plan, assignment), repoMapContentNoteFor(plan, assignment, manifest.results), runReviewNoteFor(plan, assignment)].filter((note): note is string => note !== undefined).join('\n') || undefined) };
      // Starting the client and disclosing the prompt plus repository access are
      // approved together but recorded separately, each bound to this recipient.
      // Every start, including a retry, is a new process and a new disclosure, so
      // each attempt needs its own approval of the then-current working tree.
      let promptBytes = Buffer.byteLength(request.prompt, 'utf8');
      let invocation = adapter.invocation?.(request) ?? { command: adapter.command ?? 'platform', args: [] };
      // The prompt is bound by digest; redact it wherever an adapter embeds it.
      let argv = [invocation.command, ...invocation.args.map((arg) => (request.prompt && arg.includes(request.prompt) ? arg.replaceAll(request.prompt, '<prompt>') : arg))];
      // A retry after a rejected result line carries the rejection, so the second attempt can
      // correct its report instead of repeating the same mistake; the new prompt is what the
      // retry's disclosure approval binds.
      const setPrompt = (prompt: string): void => {
        request = { ...request, prompt };
        promptBytes = Buffer.byteLength(prompt, 'utf8');
        invocation = adapter.invocation?.(request) ?? { command: adapter.command ?? 'platform', args: [] };
        argv = [invocation.command, ...invocation.args.map((arg) => (prompt && arg.includes(prompt) ? arg.replaceAll(prompt, '<prompt>') : arg))];
      };
      const authorizeStart = (attempt: number) => authorize((): ApprovalRequest[] => {
        // Also checked when the request is rebuilt after the decision: a packet that expired
        // while the person was deciding is never disclosed.
        if (handoff && handoffExpired(handoff.packet, clock())) throw new Error(`handoff packet ${handoff.packet.id} expired at ${handoff.packet.expiresAt}`);
        // Git configuration may have changed while the person was deciding; hashing the tree
        // under changed configuration would run its filters.
        stopped = controlChange(cwd, `while ${recipient}'s start was being approved`);
        if (stopped) throw new Error(stopped);
        const state = workingTreeState(cwd);
        const bound = { runId: plan.runId, taskId: task.id, assignmentId: assignment.id, repository: cwd, revision: state.revision, recipient };
        const prefix = attempt ? `Retry attempt ${attempt + 1}: ` : '';
        return [
          { ...bound, action: 'local_execution', bindings: { attempt: String(attempt + 1), tree: state.tree, argv: sha256(JSON.stringify(argv)), surface, authority: assignment.authority.join(','), billingChannel: assignment.billingChannel }, summary: `${prefix}Start \`${argv.join(' ')}\` (${surface}, ${assignment.billingChannel}) as ${assignment.role} with authority ${assignment.authority.join(', ')} in ${cwd}.` },
          { ...bound, action: 'context_disclosure', bindings: { attempt: String(attempt + 1), tree: state.tree, prompt: sha256(request.prompt), promptBytes: String(promptBytes) }, summary: `${prefix}Disclose the ${promptBytes}-byte task prompt${handoff ? `, including ${describeHandoff(handoff.packet, handoff.sha256)},` : ''} to ${recipient}, running in ${cwd} at ${state.revision.slice(0, 12)}. What else it can read is set by that client's own sandbox and permissions, not by Code Conductor.` },
        ];
      });
      const approval = stopped ? { approved: false, blocker: `${stopped} The provider was not started.` }
        : prepared.blocker ? { approved: false, blocker: `${prepared.blocker} The provider was not started.` }
          : await authorizeStart(0);
      if (!approval.approved) {
        // A configuration change found while the approval was rebuilt is recorded as such, so
        // `ccon next` and `ccon worktrees` run no Git for this run either.
        let blocker = stopped && !approval.blocker.includes(GIT_CONTROL_CHANGED) ? `${stopped} The provider was not started.` : approval.blocker;
        if (assignmentWorktree) {
          // Nothing ran in the fresh worktree; remove it and its branch rather than leave them
          // behind, unless Git configuration changed: removal would run Git under it.
          const unused = assignmentWorktree;
          if (stopped) blocker += ` The unused worktree ${unused.path} and its branch ${unused.branch} were kept, because removing them would run Git under the changed configuration; remove them after checking it.`;
          else {
            try { worktrees.remove(unused, true, false); }
            catch (error) { blocker += ` Cleanup of the unused worktree/branch ${unused.branch} was incomplete: ${error instanceof Error ? error.message : String(error)}`; }
          }
          if (!existsSync(unused.path)) {
            createdWorktrees.splice(createdWorktrees.indexOf(unused), 1);
            manifest.worktrees = (manifest.worktrees ?? []).filter((record) => record.path !== unused.path);
          }
        }
        manifest.results.push(blockedResult(assignment, blocker));
        save();
        continue;
      }
      if (assignmentWorktree) primaryBuilderWorktree ??= assignmentWorktree;
      const controlChanged = (): string | undefined => controlChange(cwd, `after ${recipient} was started`);
      let result: AgentResult | undefined;
      let lastFailure: AgentResult | undefined;
      let lastError: unknown;
      // Every provider call this assignment made, for the run's usage ledger (#342 phase 1).
      const providerCalls: UsageLedgerCallInput[] = [];
      let acpUsage: AcpUsageReport | undefined;
      for (let attempt = 0; attempt < 2 && !result; attempt += 1) {
        if (attempt > 0) {
          stopped = controlChanged();
          if (stopped) { result = lastFailure; break; }
          const rejection = lastFailure?.blockers.find((blocker) => blocker.includes('CC_RESULT_JSON'));
          if (rejection) setPrompt(assignmentPrompt(task, assignment, handoff, rules, { attempt: attempt + 1, rejection: rejection.endsWith('.') ? rejection : `${rejection}.` }));
          const retry = await authorizeStart(attempt);
          if (!retry.approved) {
            result = lastFailure ?? { taskId: task.id, assignmentId: assignment.id, agentId: assignment.agentId, role: assignment.role, stance: assignment.stance, provider: assignment.provider, harness: assignment.harness, ...(assignment.surface ? { surface: assignment.surface } : {}), billingChannel: assignment.billingChannel, status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [lastError instanceof Error ? lastError.message : 'Harness execution failed.'], recommendation: 'changes_required' };
            result.blockers = [...result.blockers, `${retry.blocker} The automatic retry was not started.`];
            break;
          }
        }
        try {
          store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'assignment.started', assignmentId: assignment.id, message: 'Approved provider execution started.', data: { version: 1, attempt: attempt + 1 } });
          const callStartedAt = new Date().toISOString();
          let outcome: HarnessExecutionOutcome;
          try {
            outcome = await adapter.execute(request);
          } catch (error) {
            // The call may have started and ended without reporting anything; record what is known.
            providerCalls.push({ attempt: attempt + 1, startedAt: callStartedAt, finishedAt: new Date().toISOString(), tokensUnavailable: TOKENS_NOT_REPORTED });
            throw error;
          }
          if (outcome.acpUsage) acpUsage = outcome.acpUsage;
          const tokens = parseTokenUsage(assignment.harness, outcome.stdout);
          providerCalls.push({ attempt: attempt + 1, startedAt: outcome.startedAt, finishedAt: outcome.finishedAt, ...(tokens ? { tokens } : { tokensUnavailable: TOKENS_NOT_REPORTED }) });
          const parsed = parseAgentResult(assignment, outcome);
          // A completion claim from a client that did not end cleanly is not trusted: whatever
          // it reported, it crashed, was ended by a signal or exited with an error afterwards.
          if (!outcome.timedOut && parsed.status === 'completed' && !processSucceeded(outcome)) {
            parsed.status = 'failed';
            parsed.recommendation = 'changes_required';
            parsed.blockers = [...new Set([...parsed.blockers, `The ${assignment.harness} client ${processEnding(assignment.harness, outcome)} after reporting completion; a report from a client that did not end cleanly is not trusted.`])];
          }
          if (outcome.timedOut) {
            parsed.status = 'failed';
            parsed.recommendation = 'changes_required';
            parsed.blockers = [...new Set([...parsed.blockers, `Harness ${assignment.harness} surface ${assignment.surface ?? adapter.executionSurface} timed out; automatic retry was suppressed to avoid repeating potentially paid or side-effecting work.`])];
            result = parsed;
            break;
          }
          if (parsed.status !== 'failed' || attempt === 1) result = parsed;
          else lastFailure = parsed;
        } catch (error) { lastError = error; }
      }
      result ??= { taskId: task.id, assignmentId: assignment.id, agentId: assignment.agentId, role: assignment.role, stance: assignment.stance, provider: assignment.provider, harness: assignment.harness, ...(assignment.surface ? { surface: assignment.surface } : {}), billingChannel: assignment.billingChannel, status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [lastError instanceof Error ? lastError.message : 'Harness execution failed after bounded retry.'], recommendation: 'changes_required' };
      // The stuck trigger's raw material (#357 phase 3): this assignment's failed
      // attempts, recorded as failure occurrences while the run executes, so the
      // trigger can judge whether the same error has now happened twice.
      try { recordAssignmentFailures(store, plan.runId, assignment, [lastFailure, result].filter((entry): entry is AgentResult => entry !== undefined), new Date().toISOString()); } catch { /* Occurrence recording never breaks the run. */ }
      // This seat's ledger entry (#342 phase 1): the official client's own status probe
      // establishes the billing class where it recognises one (D-065), the assignment's
      // configured channel otherwise.
      ledgerRecords.push({ assignment, calls: providerCalls, billing: ledgerBillingFor(assignment, await probeLedgerBilling(adapter)), ...(acpUsage ? { protocolUsage: acpUsage } : {}) });
      if (!assignmentWorktree) ranIn(cwd, `${assignment.role} ${assignment.id}`);
      stopped ??= controlChanged();
      if (stopped) {
        result.status = 'blocked';
        result.recommendation = 'human_required';
        result.blockers = [...result.blockers, stopped];
      }

      if (assignmentWorktree && !stopped) {
        const handle = assignmentWorktree;
        try {
          // Commits the agent made itself, whatever its result, happened under its own
          // sandbox rather than through a Code Conductor approval. Name them, check every
          // path they ever touched (a secret committed and then deleted is still in
          // history), and leave the merge decision to a person. Its history ends at HEAD and at
          // its branch, which is what a person merges: an agent can move HEAD off the branch
          // (git checkout --detach) and leave commits on the branch, or the other way round.
          // Every end that names a commit is named and scanned before anything is refused.
          const found = worktreeTips(handle.path, handle.branch);
          const tips = historyEnds(found, handle.branch);
          const paths = (files: readonly string[]): string => redactSecrets(files.join(', ')).text;
          if (found.head && found.branch && found.head !== found.branch) {
            result.recommendation = 'human_required';
            result.risks = [...result.risks, `${tips.get(found.head)} in ${handle.path} is not the tip of ${handle.branch} (${found.branch.slice(0, 12)}); the agent moved one off the other. Review both before merging.`];
          }
          const history = historySince(handle.path, handle.baseSha, tips);
          const { where } = history;
          let ownCommits = '';
          if (history.commits.length) {
            ownCommits = ` The branch already carries ${history.commits.length} commit(s) the agent made itself (${shortList(history.commits)}), which this approval does not cover; the file list is the net change since base.`;
            result.recommendation = 'human_required';
            result.risks = [...result.risks, `The agent made ${history.commits.length} commit(s) itself on ${where} (${shortList(history.commits)}) that Code Conductor did not approve; review them before merging.`];
            result.evidence.push({ id: `E-${randomUUID()}`, kind: 'repository', source: `git:${history.commits[0]}`, summary: `Agent-authored commits on ${where} since ${handle.baseSha.slice(0, 12)}: ${shortList(history.commits)}. Paths touched: ${paths(history.files)}` });
            const sensitive = history.files.filter(isSensitiveRepositoryPath);
            if (sensitive.length) throw new Error(`The agent's own commits on ${where} touch sensitive repository paths: ${paths(sensitive)}. Even if later removed, their content stays in history. Code Conductor committed nothing; review ${where} before using it.`);
            assertHistoryClean(handle.path, handle.baseSha, tips, (label) => `The agent's own commits on ${label}`, (label) => `Code Conductor committed nothing; review ${label} before using it.`);
          }
          // An agent can also move its branch or HEAD away from the base (for example reset to
          // an older commit); the net file list then includes undoing the base's own changes.
          const strays = [...tips].filter(([tip]) => !isAncestor(handle.path, handle.baseSha, tip)).map(([, label]) => label);
          if (strays.length) {
            const moved = `${strays.join(' and ')} no longer descend${strays.length === 1 ? 's' : ''} from its base ${handle.baseSha.slice(0, 12)}`;
            ownCommits += ` ${moved}, so the file list also undoes changes the base had.`;
            result.recommendation = 'human_required';
            result.risks = [...result.risks, `${moved}; the agent rewrote or reset ${strays.length === 1 ? 'it' : 'them'}.`];
          }
          if (!found.branch) {
            // A detached HEAD, or one still on the missing branch, means the agent removed it.
            if (!found.headRef || found.headRef === `refs/heads/${handle.branch}`) result.recommendation = 'human_required';
            // A worktree that is not an agent worktree at all (#48) is refused as such.
            assertAgentWorktree(handle);
            throw new Error(`${handle.branch} names no commit: the agent deleted it, or it is unreadable. Code Conductor committed nothing; check ${handle.path} and its reflog before using it.`);
          }
          if (!found.head) {
            result.recommendation = 'human_required';
            throw new Error(`HEAD in ${handle.path} names no commit (an unborn or orphan branch${found.headRef ? `, ${found.headRef}` : ''}). Code Conductor committed nothing; check it before using it.`);
          }
          if (result.status === 'completed') {
            let expectedTree: string | undefined;
            let expectedHead: string | undefined;
            let commitAllowed = true;
            // Content-exact comparison (not git status), so an edit hidden from the stat
            // cache still requires an approved commit instead of silently staying out of it.
            const before = workingTreeState(handle.path);
            if (before.tree !== headTree(handle.path)) {
              // Refuse unsafe targets before asking a person to approve a commit that cannot happen.
              assertAgentWorktree(handle);
              const approval = await authorize(() => {
                // Built again after the person decides, so this also covers the wait.
                stopped = controlChanged();
                if (stopped) throw new Error(stopped);
                const state = workingTreeState(handle.path);
                // The approval covers the history checked above; a commit added since is not in it.
                if (state.revision !== found.head) throw new Error(`HEAD moved to ${state.revision.slice(0, 12)} after the agent's own commits were checked at ${found.head!.slice(0, 12)}`);
                // Shown files, the sensitive-path check and the bound tree come from one snapshot.
                const files = treeChangedFiles(handle.path, handle.baseSha, state.tree);
                assertSafeChangedPaths(files);
                // A nested repository Git did not report as one (for example under paths the
                // agent staged) would be recorded as a gitlink, which Git then enters.
                const links = newGitlinks(handle.path, handle.baseSha, state.tree);
                if (links.length) throw new Error(`the change adds nested Git repositories (${links.join(', ')}), which Code Conductor never commits. Inspect them yourself`);
                const scan = scanForNewSecrets(handle.path, handle.baseSha, state.tree);
                if (scan.findings.length) throw new Error(`possible credentials in changed files (${describeSecrets(scan.findings)}). Remove them, or commit yourself after review if they are not secrets`);
                if (scan.unscanned.length) throw new Error(`${describeUnscanned(scan.unscanned)}. Review them and commit yourself`);
                expectedTree = state.tree;
                expectedHead = state.revision;
                return [{
                  action: 'commit', runId: plan.runId, taskId: task.id, assignmentId: assignment.id, repository: handle.path, revision: state.revision, recipient: `git:${handle.branch}`,
                  bindings: { tree: state.tree, branch: handle.branch, baseSha: handle.baseSha, files: sha256(files.join('\n')) },
                  summary: `Commit on ${handle.branch} (base ${handle.baseSha.slice(0, 12)}).${ownCommits} ${summarizeFiles(files)}. Review the full diff first in native Source Control or with \`git -C ${handle.path} diff ${handle.baseSha}\` and \`git -C ${handle.path} status\`.`,
                }];
              });
              if (!approval.approved) {
                commitAllowed = false;
                result.status = 'blocked';
                result.recommendation = 'human_required';
                result.blockers.push(`${approval.blocker} Changes are preserved uncommitted in ${handle.path} for review in native Source Control.`);
              }
            }
            // Re-check right before Code Conductor's own commit re-hashes the worktree.
            if (commitAllowed) {
              stopped = controlChanged();
              if (stopped) {
                result.recommendation = 'human_required';
                throw new Error(stopped);
              }
            }
            // Bound to the HEAD whose history was checked above, also when nothing needed approval.
            const commit = commitAllowed ? commitAgentChanges(handle, `feat(agent): ${assignment.agentId} for ${task.id}`, { expectedTree: expectedTree ?? before.tree, expectedHead: expectedHead ?? found.head }) : undefined;
            result.changes = commit?.files ?? [];
            if (commit) {
              result.evidence.push({ id: `E-${randomUUID()}`, kind: 'repository', source: `git:${commit.sha}`, summary: `${commit.created ? 'Committed' : 'Preserved existing commits for'} ${commit.files.length} changed file(s) on ${handle.branch}: ${commit.files.join(', ')}` });
              store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'worktree.committed', assignmentId: assignment.id, message: `${handle.branch}@${commit.sha}` });
            }
          }
          const checkedTips = worktreeTips(handle.path, handle.branch);
          checked.set(handle.path, { handle, assignmentId: assignment.id, tips: checkedTips });
          recordHead(handle.path, checkedTips.branch);
        } catch (error) {
          result.status = 'blocked';
          if (result.recommendation !== 'human_required') result.recommendation = 'changes_required';
          result.blockers.push(error instanceof Error ? error.message : String(error));
        }
      }

      manifest.results.push(result);
      store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'assignment.completed', assignmentId: assignment.id, message: result.status });
      save();
      // Mid-run mapping trigger (#342 phase 4): a completed change that grows past the
      // trigger — a boundary visible in its paths, or the file-count backstop — with no
      // map in place fires the mapping requirement now, before further implementation.
      if (!midRunMappingBlock && !mappingSettledAtPlan && assignment.authority.includes('modify_worktree') && result.status === 'completed') {
        for (const file of result.changes) midRunChanges.add(file);
        const decision = evaluateMappingTrigger({ risk: task.risk, boundaries: boundariesForChangedPaths([...midRunChanges]), changedFiles: [...midRunChanges] });
        if (decision.required) {
          midRunMappingBlock = `The change grew past the mapping trigger mid-run (${decision.reasons.join(' ')}) and this run has no Repo Map. Mapping is required before further implementation: re-plan the remaining work with a mapper, or record a mapping waiver with a reason.`;
          if (manifest.planReview) manifest.planReview.mapping = { state: 'required', reasons: decision.reasons, triggeredMidRun: true };
          store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'mapping.triggered_mid_run', message: midRunMappingBlock });
          save();
        }
      }
    }

    // Later steps run in the builder's worktree after its own commits were checked, and anything
    // they left running can still write there. Before the decision, its history must still end
    // where that check left it; commits added since are named and scanned the same way.
    for (const [path, { handle, assignmentId, tips }] of checked) {
      const result = manifest.results.find((item) => item.assignmentId === assignmentId);
      if (!result) continue;
      if (stopped) {
        // No Git runs under changed configuration, so say where the history was last checked.
        result.recommendation = 'human_required';
        result.risks = [...result.risks, `${handle.branch} was checked at ${tips.branch!.slice(0, 12)}; nothing after that was re-checked, because the run stopped for a Git configuration change. Compare ${handle.branch} with ${tips.branch!.slice(0, 12)} before using it.`];
        continue;
      }
      try {
        stopped = controlChange(path, 'before the merge decision');
        if (stopped) throw new Error(stopped);
        const now = worktreeTips(path, handle.branch);
        recordHead(path, now.branch);
        if (now.head === tips.head && now.branch === tips.branch) continue;
        result.recommendation = 'human_required';
        const steps = laterSteps.get(path);
        const when = `after the agent's own commits were checked${steps ? `, while ${steps.join(', ')} ran in ${path}` : ` (${path})`}`;
        const ends = historyEnds(now, handle.branch);
        const from = tips.branch!;
        const added = historySince(path, from, ends);
        if (added.commits.length) {
          result.risks = [...result.risks, `${added.commits.length} commit(s) were added on ${added.where} ${when}: ${shortList(added.commits)}. Code Conductor did not approve them; review them before merging.`];
          result.evidence.push({ id: `E-${randomUUID()}`, kind: 'repository', source: `git:${added.commits[0]}`, summary: `Commits added on ${added.where} ${when}: ${shortList(added.commits)}. Paths touched: ${redactSecrets(added.files.join(', ')).text}` });
          const sensitive = added.files.filter(isSensitiveRepositoryPath);
          if (sensitive.length) throw new Error(`The commits added on ${added.where} ${when} touch sensitive repository paths: ${redactSecrets(sensitive.join(', ')).text}. Review ${added.where} before using it.`);
          assertHistoryClean(path, from, ends, (label) => `The commits added on ${label} ${when}`, (label) => `Review ${label} before using it.`);
        }
        if (!now.branch || !now.head) throw new Error(`${now.branch ? 'HEAD' : handle.branch} in ${path} names no commit ${when}. Check it and its reflog before using it.`);
        if (now.head !== now.branch) result.risks = [...result.risks, `${ends.get(now.head)} in ${path} is not the tip of ${handle.branch} (${now.branch.slice(0, 12)}) ${when}. Review both before merging.`];
        const strays = [...ends].filter(([tip]) => !isAncestor(path, from, tip)).map(([, label]) => label);
        if (strays.length) result.risks = [...result.risks, `${strays.join(' and ')} no longer contain${strays.length === 1 ? 's' : ''} ${from.slice(0, 12)}, where the check left ${handle.branch}, ${when}; it was rewritten or reset.`];
      } catch (error) {
        result.status = 'blocked';
        result.recommendation = 'human_required';
        result.blockers = [...result.blockers, error instanceof Error ? error.message : String(error)];
      }
    }
    // The run's usage ledger (#342 phase 1): one entry per seat that called a provider, stored
    // with the run evidence and bound to this manifest by digest. A ledger that cannot be stored
    // is recorded as such; it never changes the run outcome.
    if (ledgerRecords.length) {
      try {
        const ledger = buildUsageLedger(plan.runId, ledgerRecords);
        const stored = store.saveUsageLedger(ledger);
        manifest.usageLedger = { sha256: stored.sha256, entries: ledger.entries.length, calls: ledger.calls };
        store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'usage_ledger.recorded', message: `Recorded ${ledger.entries.length} seat(s) and ${ledger.calls} provider call(s) in the usage ledger.`, data: { sha256: stored.sha256 } });
      } catch (error) {
        try { store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'usage_ledger.failed', message: `The usage ledger could not be stored (${error instanceof Error ? error.message : String(error)}); the run outcome is unchanged.` }); } catch { /* Nothing more can be recorded. */ }
      }
    }
    // The run's Repo Map (#342 phase 3): store what the mapper seats returned and bind
    // the first stored map to this manifest, before the merge decision reads the results.
    recordRepoMaps(store, plan.runId, manifest.results, manifest);
    // The run's Review Records (#351 phase 3): store what the reviewing seats
    // returned and bind them to this manifest, before the merge decision reads the
    // results; a reserved run-level reviewer that produced no run-scoped record is
    // blocked there, not silently accepted.
    recordReviewRecords(store, plan.runId, manifest.results, manifest, manifest.planReview?.runReview?.state);
    // The stuck trigger (#357 phase 3): failed gates join the failure log, then
    // every signature the trigger is due on is judged — an outside provider that
    // held no seat in this run gives a read-only second opinion from the error
    // slice, stored as a Second Opinion Note. The seat starts through the same
    // approval-bound path as any other start in this run.
    try { recordGateFailures(store, plan.runId, manifest.gates, new Date().toISOString()); } catch { /* Occurrence recording never breaks the run. */ }
    await runSecondOpinions({
      task, plan, manifest, store, adapters,
      startSeat: async (seat, slice) => {
        const seatAdapter = adapters.get(seat.harness);
        const blocked = (blocker: string): AgentResult => ({ taskId: task.id, assignmentId: seat.id, agentId: seat.agentId, role: seat.role, stance: seat.stance, provider: seat.provider, harness: seat.harness, ...(seat.surface ? { surface: seat.surface } : {}), billingChannel: seat.billingChannel, status: 'blocked', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [blocker], recommendation: 'human_required' });
        if (!seatAdapter) return blocked(`No adapter is installed for harness ${seat.harness}; the second-opinion seat was not started.`);
        const prompt = assignmentPrompt(task, seat, undefined, roleInstructions(root, seat.role), undefined, slice);
        const recipient = `${seat.provider}/${seat.harness}@${seat.surface ?? seatAdapter.executionSurface}`;
        const seatApproval = await authorize((): ApprovalRequest[] => {
          const state = workingTreeState(root);
          const bound = { runId: plan.runId, taskId: task.id, assignmentId: seat.id, repository: root, revision: state.revision, recipient };
          return [
            { ...bound, action: 'local_execution', bindings: { attempt: '1', tree: state.tree, argv: sha256(JSON.stringify([seatAdapter.command ?? 'platform'])), surface: seat.surface ?? seatAdapter.executionSurface, authority: seat.authority.join(','), billingChannel: seat.billingChannel }, summary: `Start \`${seatAdapter.command ?? 'platform'}\` (${seat.surface ?? seatAdapter.executionSurface}, ${seat.billingChannel}) as second_opinion with authority ${seat.authority.join(', ')} in ${root}.` },
            { ...bound, action: 'context_disclosure', bindings: { attempt: '1', tree: state.tree, prompt: sha256(prompt), promptBytes: String(Buffer.byteLength(prompt, 'utf8')) }, summary: `Disclose the ${Buffer.byteLength(prompt, 'utf8')}-byte error-slice prompt to ${recipient}, running in ${root} at ${state.revision.slice(0, 12)}. The slice carries the repeated error and its occurrences only, not the run history.` },
          ];
        });
        if (!seatApproval.approved) return blocked(`${seatApproval.blocker} The second-opinion seat was not started.`);
        const outcome = await seatAdapter.execute({ task, assignment: seat, cwd: root, timeoutMs: options.timeoutMs ?? 1800000, prompt });
        recordPostLoopCall(seat, seatAdapter, outcome);
        const parsed = parseAgentResult(seat, outcome);
        if (!outcome.timedOut && parsed.status === 'completed' && !processSucceeded(outcome)) {
          parsed.status = 'failed';
          parsed.recommendation = 'changes_required';
          parsed.blockers = [...parsed.blockers, `The ${seat.harness} client ${processEnding(seat.harness, outcome)} after reporting completion; its opinion is not trusted.`];
        }
        return parsed;
      },
      // Closing the loop (#365 phase 1): the failed assignment is re-run once
      // with the opinion in its prompt, through the same approval-bound start
      // as the opinion seat itself. The re-run runs in the assignment's own
      // worktree when it had one — they are still standing at this point in
      // the pass — and its prompt instructs it to state its decision on the
      // opinion in its result, so the note can be completed from the record.
      actOnOpinion: async (assignment, note) => {
        const rerunAdapter = adapters.get(assignment.harness);
        const blocked = (blocker: string): AgentResult => ({ taskId: task.id, assignmentId: assignment.id, agentId: assignment.agentId, role: assignment.role, stance: assignment.stance, provider: assignment.provider, harness: assignment.harness, ...(assignment.surface ? { surface: assignment.surface } : {}), billingChannel: assignment.billingChannel, status: 'blocked', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [blocker], recommendation: 'human_required' });
        if (!rerunAdapter) return blocked(`No adapter is installed for harness ${assignment.harness}; the opinion-driven re-run was not started.`);
        const cwd = manifest.worktrees?.find((worktree) => worktree.assignmentId === assignment.id)?.path ?? root;
        const opinionNote = [
          `A second opinion was sought on the error that stopped this assignment, and this re-run exists to act on it. Second Opinion Note ${note.noteId}:`,
          `Diagnosis: ${note.diagnosis}`,
          `Recommended next move: ${note.recommendation}`,
          `Either follow the recommendation, or continue your own approach. Your result MUST carry secondOpinionDecision: an object with noteId ("${note.noteId}"), followed (true or false), and reason (required when followed is false — the reason is written on the run).`,
        ].join('\n');
        const prompt = assignmentPrompt(task, assignment, undefined, roleInstructions(root, assignment.role), undefined, opinionNote);
        const recipient = `${assignment.provider}/${assignment.harness}@${assignment.surface ?? rerunAdapter.executionSurface}`;
        const rerunApproval = await authorize((): ApprovalRequest[] => {
          const state = workingTreeState(root);
          const bound = { runId: plan.runId, taskId: task.id, assignmentId: assignment.id, repository: root, revision: state.revision, recipient };
          return [
            { ...bound, action: 'local_execution', bindings: { attempt: 'opinion-rerun', tree: state.tree, argv: sha256(JSON.stringify([rerunAdapter.command ?? 'platform'])), surface: assignment.surface ?? rerunAdapter.executionSurface, authority: assignment.authority.join(','), billingChannel: assignment.billingChannel }, summary: `Re-run \`${rerunAdapter.command ?? 'platform'}\` (${assignment.surface ?? rerunAdapter.executionSurface}, ${assignment.billingChannel}) as ${assignment.role} with authority ${assignment.authority.join(', ')} in ${cwd}, acting on Second Opinion Note ${note.noteId}.` },
            { ...bound, action: 'context_disclosure', bindings: { attempt: 'opinion-rerun', tree: state.tree, prompt: sha256(prompt), promptBytes: String(Buffer.byteLength(prompt, 'utf8')) }, summary: `Disclose the ${Buffer.byteLength(prompt, 'utf8')}-byte re-run prompt (the assignment prompt plus the second opinion's diagnosis and recommendation) to ${recipient}, running in ${cwd} at ${state.revision.slice(0, 12)}.` },
          ];
        });
        if (!rerunApproval.approved) return blocked(`${rerunApproval.blocker} The opinion-driven re-run was not started.`);
        const outcome = await rerunAdapter.execute({ task, assignment, cwd, timeoutMs: options.timeoutMs ?? 1800000, prompt });
        recordPostLoopCall(assignment, rerunAdapter, outcome);
        const parsed = parseAgentResult(assignment, outcome);
        if (!outcome.timedOut && parsed.status === 'completed' && !processSucceeded(outcome)) {
          parsed.status = 'failed';
          parsed.recommendation = 'changes_required';
          parsed.blockers = [...parsed.blockers, `The ${assignment.harness} client ${processEnding(assignment.harness, outcome)} after reporting completion; a report from a client that did not end cleanly is not trusted.`];
        }
        if (outcome.timedOut) {
          parsed.status = 'failed';
          parsed.recommendation = 'changes_required';
          parsed.blockers = [...parsed.blockers, `Harness ${assignment.harness} timed out during the opinion-driven re-run.`];
        }
        return parsed;
      },
    });
    // The usage ledger, completed (#368 phase 1): the second-opinion seat's call
    // and the opinion-driven re-run happened after the ledger's first save, so
    // when either ran, the ledger is rebuilt with their calls included — a
    // re-run's calls join its own seat's entry as further attempts, the seat
    // gets its own entry — and stored again under the new digest.
    if (postLoopLedger.size) {
      try {
        const merged: UsageLedgerRecordInput[] = [...ledgerRecords];
        for (const post of postLoopLedger.values()) {
          const existingIndex = merged.findIndex((record) => record.assignment.id === post.assignment.id);
          if (existingIndex >= 0) {
            const existing = merged[existingIndex]!;
            merged[existingIndex] = { ...existing, calls: [...existing.calls, ...post.calls.map((call, index) => ({ ...call, attempt: existing.calls.length + index + 1 }))] };
          } else {
            merged.push({ assignment: post.assignment, calls: post.calls, billing: ledgerBillingFor(post.assignment, await probeLedgerBilling(post.adapter)), ...(post.protocolUsage ? { protocolUsage: post.protocolUsage } : {}) });
          }
        }
        const ledger = buildUsageLedger(plan.runId, merged);
        const stored = store.saveUsageLedger(ledger);
        manifest.usageLedger = { sha256: stored.sha256, entries: ledger.entries.length, calls: ledger.calls };
        store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'usage_ledger.recorded', message: `Recorded ${ledger.entries.length} seat(s) and ${ledger.calls} provider call(s) in the usage ledger, now including the second-opinion seat and any opinion-driven re-run.`, data: { sha256: stored.sha256 } });
      } catch (error) {
        try { store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'usage_ledger.failed', message: `The completed usage ledger could not be stored (${error instanceof Error ? error.message : String(error)}); the run outcome is unchanged.` }); } catch { /* Nothing more can be recorded. */ }
      }
    }
    // The done gate (#351 phase 4): judge the stored records against the final
    // integrated change set — the shared repository HEAD plus the tips of the
    // run's modifying worktrees — and store the decision as this run's artifact.
    // The gate lives here, inside the runtime, never as a shipped repository hook.
    const boundRecords = (manifest.reviewRecords ?? []).flatMap((reference) => {
      try { return [{ record: store.readReviewRecord(reference.recordId, { recordVersion: reference.recordVersion, sha256: reference.sha256 }), reference }]; } catch { return []; }
    });
    const currentCommits = new Set<string>();
    const rootTips = worktreeTips(root, '');
    if (rootTips.head) currentCommits.add(rootTips.head);
    for (const worktree of manifest.worktrees ?? []) {
      if (worktree.headSha) currentCommits.add(worktree.headSha);
      const tips = worktreeTips(worktree.path, worktree.branch);
      if (tips.head) currentCommits.add(tips.head);
      if (tips.branch) currentCommits.add(tips.branch);
    }
    const reviewGate = decideReviewGate({ runId: plan.runId, risk: task.risk, runReview: manifest.planReview?.runReview, records: boundRecords, currentCommits: [...currentCommits], decidedAt: new Date().toISOString() });
    try {
      const storedGate = store.saveReviewGateDecision(reviewGate);
      manifest.reviewGate = { decision: reviewGate.decision, sha256: storedGate.sha256 };
    } catch (error) {
      try { store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'review_gate.failed', message: `The review gate decision could not be stored (${error instanceof Error ? error.message : String(error)}); the decision still governs this run's readiness.` }); } catch { /* Nothing more can be recorded. */ }
    }
    store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'review_gate.decided', message: `Review gate ${reviewGate.decision}: ${reviewGate.reasons.join(' ')}`, data: { decision: reviewGate.decision } });
    // The run's cost report (#368 phase 2): produced at close from the run's own
    // stored records — the completed ledger, the bound Review Records, the
    // Second Opinion Notes — with the expensive-pattern flags computed from the
    // same records. At R1 and above the report is stored with the run evidence
    // and bound to this manifest, so at R3 it stands in the human approver's
    // evidence alongside the review records and the notes. An R0 run records
    // its totals line in the run record only. A report that cannot be produced
    // is journalled; it never changes the run outcome — cost informs decisions,
    // it does not block work.
    try {
      const ledger = manifest.usageLedger ? store.readUsageLedger(plan.runId, manifest.usageLedger.sha256) : undefined;
      const opinionNotes = (manifest.secondOpinions ?? []).flatMap((reference) => {
        try { return [store.readSecondOpinionNote(reference.noteId, { noteVersion: reference.noteVersion, sha256: reference.sha256 })]; } catch { return []; }
      });
      const report = buildRunCostReport({ manifest, ledger, reviewRecords: boundRecords.map((entry) => entry.record), secondOpinionNotes: opinionNotes, currentCommits, generatedAt: new Date().toISOString() });
      if (task.risk === 'R0') {
        store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'cost_report.totals', message: `Cost totals for this R0 run: ${report.totals.calls} provider call(s), ${report.totals.wallClockMs} ms of seat time${report.totals.partial ? ' (partial — some usage is missing)' : ''}. R0 runs record totals only; no cost report is stored.`, data: { totals: report.totals } });
      } else {
        const storedReport = store.saveCostReport(report);
        manifest.costReport = { sha256: storedReport.sha256 };
        store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'cost_report.recorded', message: `Recorded the run cost report: ${report.totals.calls} provider call(s) across ${report.seats.length} seat(s)${report.totals.partial ? ', totals partial (some usage is missing)' : ''}.`, data: { sha256: storedReport.sha256 } });
      }
    } catch (error) {
      try { store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'cost_report.failed', message: `The cost report could not be produced (${error instanceof Error ? error.message : String(error)}); the run outcome is unchanged.` }); } catch { /* Nothing more can be recorded. */ }
    }
    manifest.mergeDecision = mergeDecision(task, manifest.results, executedGates, approvals.records, reviewGate);
    manifestPath = save();
    store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type: 'run.completed', message: manifest.mergeDecision.decision });
    return { plan, manifest, manifestPath, pendingExternal, worktrees: createdWorktrees };
  } finally {
    // Keep modifying worktrees by default so agent changes and commits cannot be
    // silently discarded. Cleanup is an explicit caller choice and applies the same rule
    // as `ccon worktrees --remove-clean`: only a content-clean worktree on its own agent
    // branch is removed (branches and their commits stay). Removal runs Git in the
    // worktree, so nothing is removed once Git configuration changed. It never hides or
    // changes the run outcome.
    if (options.keepWorktrees === false) {
      const note = (type: 'worktree.removed' | 'worktree.retained', message: string): void => {
        try { store.appendEvent({ at: new Date().toISOString(), runId: plan.runId, type, message }); } catch { /* The outcome is still returned to the caller. */ }
      };
      for (const handle of [...createdWorktrees]) {
        const changed = stopped ?? controlChange(handle.path, 'before removing agent worktrees');
        let kept = changed ? 'Git configuration or history files changed during the run; check them before removing it' : undefined;
        if (!kept) {
          try { removeCleanAgentWorktree(handle.path, worktrees.root, handle.branch); }
          catch (error) { kept = error instanceof Error ? error.message : String(error); }
        }
        if (existsSync(handle.path)) { note('worktree.retained', `${handle.path}: ${kept ?? 'still present after removal'}`); continue; }
        createdWorktrees.splice(createdWorktrees.indexOf(handle), 1);
        manifest.worktrees = (manifest.worktrees ?? []).filter((record) => record.path !== handle.path);
        note('worktree.removed', kept ? `${handle.path} was already gone (branch ${handle.branch} kept)` : `${handle.path} (branch ${handle.branch} kept)`);
      }
      try { store.saveManifest(manifest); } catch { /* The outcome is still returned to the caller. */ }
    }
  }
}
