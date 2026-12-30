export type Stance = 'constructive' | 'critical' | 'neutral';
export type RiskClass = 'R0' | 'R1' | 'R2' | 'R3' | 'R4';
export type BillingChannel = 'subscription' | 'api' | 'manual' | 'local';

export interface TaskEnvelope { id: string; objective: string; repository?: string; acceptanceCriteria: string[]; risk: RiskClass; constraints: string[]; specializations?: string[]; createdAt: string }
export interface ManualSpecialist { id: string; pack: string; sourceDigest: string; templateDigest: string }
export interface AgentAssignment { id: string; taskId: string; agentId: string; role: string; stance: Stance; provider: string; harness: string; surface?: string; billingChannel: BillingChannel; authority: string[]; dependsOn: string[]; manualSpecialist?: ManualSpecialist }
export interface Evidence { id: string; kind: 'repository' | 'test' | 'documentation' | 'tool' | 'human' | 'agent_output' | 'other'; source: string; summary: string; uri?: string; sha256?: string }
export interface Finding { id: string; severity: 'info' | 'low' | 'medium' | 'high' | 'critical'; summary: string; evidenceIds: string[]; blocking: boolean }
export interface GateResult { blocking?: boolean; gate: string; status: 'passed' | 'failed' | 'skipped'; evidenceIds: string[]; summary?: string }
/** Runtime observation, not proof of isolation or authority for a later action. */
export interface ContainmentRecord { status: 'not_verified'; decision: 'risk_accepted' | 'not_accepted'; missingControls: string[]; approvalDigest?: string; repository?: string; revision?: string; tree?: string; taskDigest?: string; assignmentDigest?: string; approver?: string; decidedAt?: string }
/**
 * What the runtime observed about one Perplexity research run (#323). Written by the runtime
 * only. `surface` on the result says which lane ran. A credit figure that could not be read
 * is null, never zero; `stop` never means that spending ended.
 */
export interface ResearchRecord {
  started: 'no' | 'yes' | 'unknown';
  fallbackReason?: string;
  client?: { version: string; sha256: string };
  sessionId?: string; sessionUrl?: string; target?: 'cloud' | 'here' | 'machine' | 'unknown';
  stop?: 'not_needed' | 'requested' | 'turn_stopped' | 'unknown';
  quarantined?: string; exitCode?: number | null; errorCode?: string; privacyState?: string; timeLimitSeconds?: number;
  credits?: { session: number | null; turn: number | null; estimated: boolean; stable: boolean; observedAt: string };
}
export interface AgentResult { taskId: string; assignmentId: string; agentId: string; role: string; stance: Stance; provider: string; harness: string; surface?: string; billingChannel: BillingChannel; status: 'completed' | 'awaiting_external' | 'blocked' | 'failed' | 'cancelled'; changes: string[]; tests: GateResult[]; evidence: Evidence[]; findings: Finding[]; risks: string[]; blockers: string[]; recommendation: 'continue' | 'review' | 'changes_required' | 'ready' | 'human_required'; notVerified?: string[];
  containment?: ContainmentRecord;
  /** Recorded by the runtime, never by the agent: when Code Conductor started and finished the assignment. Absent in older runs. */
  startedAt?: string; endedAt?: string;
  /** Recorded by the runtime: the assignment needs a person (its recommendation is `human_required` or it awaits an external step). Absent in older runs. */
  humanRequired?: boolean;
  /** Recorded by the runtime for a research run; absent everywhere else. */
  research?: ResearchRecord;
  /** A second-opinion seat's report (#357 phase 3): its diagnosis of the repeated error and the next move it recommends. The runtime stores it as a Second Opinion Note. */
  secondOpinion?: SecondOpinionReport;
  /** The implementer's decision on a Second Opinion Note, carried by the result of the opinion-driven re-run (#365 phase 1); the runtime records it on the note. Absent everywhere else. */
  secondOpinionDecision?: SecondOpinionDecision;
  /** The Repo Map a mapper seat returned in its structured result (#342 phase 3); the runtime stores it and binds it to the manifest. Absent for every other role. */
  repoMap?: RepoMap;
  /** The Review Record a reviewer seat returned in its structured result (#351 phase 3); the runtime stores it and binds it to the manifest. Absent for roles that do not review. */
  reviewRecord?: ReviewRecord }
export interface ReviewResult { reviewerAgentId: string; verdict: 'approve' | 'changes_requested' | 'comment'; findingIds: string[]; evidenceIds: string[] }
export interface MergeDecision { decision: 'ready' | 'changes_required' | 'human_required' | 'blocked'; rationale: string; evidenceIds: string[] }
export type ApprovalAction = 'local_execution' | 'context_disclosure' | 'commit' | 'deployment';
export type ApprovalStatus = 'approved' | 'denied' | 'missing' | 'expired' | 'changed';
/** A consequential action presented for human approval. Every field except `summary` is bound by the approval digest. */
export interface ApprovalRequest { action: ApprovalAction; runId: string; taskId: string; assignmentId?: string; repository: string; revision: string; recipient?: string; bindings: Record<string, string>; summary: string }
/** Non-secret evidence of one pre-action approval decision. Records are evidence only and never authorize a later action. */
export interface ApprovalRecord { requestDigest: string; action: ApprovalAction; runId: string; taskId: string; assignmentId?: string; recipient?: string; revision: string; status: ApprovalStatus; approver: string; requestedAt: string; decidedAt?: string; expiresAt?: string; summary: string }
/** One side of a handoff: who produced prior work, or who receives the packet. */
export interface HandoffParty { assignmentId: string; agentId: string; role: string; provider: string; harness: string; surface?: string }
/** Positions that conflict and are not yet resolved by evidence or arbitration. */
export interface Disagreement { topic: string; status: 'unresolved'; positions: Array<{ agentId: string; role: string; stance: Stance; recommendation: AgentResult['recommendation']; evidenceIds: string[] }> }
/**
 * Versioned context handed to one recipient assignment: what it is authorised to see,
 * prior claims to verify, unresolved disagreements and where they came from. Packets
 * are local, owner-private run evidence with an expiry; they are claims, not proof.
 */
export interface HandoffPacket {
  version: 1; id: string; runId: string; taskId: string;
  from: HandoffParty[]; to: HandoffParty;
  createdAt: string; expiresAt: string;
  context: { objective: string; acceptanceCriteria: string[]; constraints: string[]; reportedChanges: string[]; notVerified: string[]; risks: string[]; containment?: ContainmentRecord[] };
  priorFindings: Finding[];
  disagreements: Disagreement[];
  provenance: { repository: string; revision: string; tree: string; evidenceIds: string[] };
}
/** A manifest's reference to a stored packet. */
export interface HandoffReference { id: string; to: string; sha256: string; expiresAt: string }
/** An isolated agent worktree created for a run, so native Source Control review can find it. */
export interface WorktreeRecord { assignmentId: string; path: string; branch: string; baseSha: string;
  /** The tip of `branch` when the runtime last checked its history. Absent in older runs and before the check. */
  headSha?: string }
/**
 * The billing class a usage ledger entry is charged to (#342 phase 1). The classes are never
 * blended into one money figure: `subscription` covers tokens and time only (never an allocated
 * plan-price share), `api` covers actual charges where the client reports them (only where the
 * install opted into a separately billed API), `local` is time and tokens with no charge, and
 * `unknown` means neither the client-status probe nor the assignment established a class — it
 * is never counted as subscription.
 */
export type LedgerBillingType = 'subscription' | 'api' | 'local' | 'unknown';
/** How a ledger entry's billing class was established: the official client's own status probe (D-065), or the assignment's configured channel. */
export type LedgerBillingSource = 'client_status_probe' | 'assignment';
/** Input/output tokens as the client emitted them in parseable form. `source` names where they were read from; a figure the client labels an estimate stays labelled. */
export interface UsageTokens { input: number; output: number; source: string; estimated?: boolean }
/** A credit reading from a lane that reports credits instead of tokens (the Perplexity `turn.usage` event). Never converted into tokens or money. */
export interface UsageCredits { session: number | null; turn: number | null; estimated: boolean; stable: boolean; observedAt?: string }
/** Protocol-reported usage that is neither tokens nor credits (the ACP `usage_update` session update), recorded exactly as reported. */
export interface UsageProtocolReport { contextUsed?: number; contextSize?: number; cost?: { amount: number; currency: string } }
/** One provider call: a retry is a separate call. Wall-clock time comes from the execution outcome's startedAt/finishedAt. */
export interface UsageCallRecord { attempt: number; startedAt: string; finishedAt: string; durationMs: number; tokens?: UsageTokens; tokensUnavailable?: string }
/** One seat's provider calls in one run. */
export interface UsageLedgerEntry {
  assignmentId: string; agentId: string; role: string; stance: Stance;
  provider: string; harness: string; surface?: string;
  billing: LedgerBillingType; billingSource: LedgerBillingSource;
  /** Provider calls recorded for this seat in this run. */
  calls: number; startedAt: string; finishedAt: string;
  /** The sum of the calls' wall-clock durations in milliseconds. */
  wallClockMs: number;
  callRecords: UsageCallRecord[];
  /** Tokens reported by the client across the calls; absent when no call reported parseable tokens (a time-only entry). */
  tokens?: UsageTokens;
  /** The lane's credit reading, when it reports credits instead of tokens. */
  credits?: UsageCredits;
  /** Protocol-reported usage as received, when the protocol reports any. */
  protocolUsage?: UsageProtocolReport;
  note?: string;
}
/** A run's usage ledger: one entry per seat that called a provider, stored with the run evidence. */
export interface UsageLedger { version: 1; runId: string; calls: number; entries: UsageLedgerEntry[] }
/** A manifest's reference to its stored usage ledger; the digest binds the stored file to this manifest. */
export interface UsageLedgerReference { sha256: string; entries: number; calls: number }
/** A money figure with its basis stated, never a bare number (#368 phase 1). */
export interface RunCostEstimate { amount: number; currency: string; basis: string }
/**
 * One seat's line in a run cost report (#368 phase 1): calls, wall-clock time, and
 * tokens where the client reported them. `reportedCharge` is set only for a seat on a
 * metered (api) billing class whose client protocol itself reported a charge; it is
 * never computed by the report, and subscription or local seats never carry one —
 * no share of a subscription price is ever allocated to a run (ruling 5a).
 */
export interface RunCostSeatLine {
  assignmentId: string; agentId: string; role: string; provider: string; harness: string;
  billing: LedgerBillingType;
  calls: number; wallClockMs: number;
  tokens?: UsageTokens;
  credits?: UsageCredits;
  /** True when tokens were reported for only some of this seat's calls, or for none. */
  tokensPartial: boolean;
  reportedCharge?: RunCostEstimate;
}
/**
 * The expensive patterns a run's own records show (#368 phase 2): second-round
 * reviews, waived findings, stuck-trigger firings and the escalations they ended
 * in, review records left stale against the final change set, and whether the
 * totals are partial. Flags inform decisions; they never gate a run.
 */
export interface RunCostFlags {
  round2Reviews: number;
  waivedFindings: number;
  stuckTriggerFirings: number;
  opinionEscalations: number;
  staleReviewRecords: number;
  partialTotals: boolean;
}
/** One provider's lines in a run cost report, kept apart per billing class: billing types are never blended. */
export interface RunCostProviderLine {
  provider: string; billing: LedgerBillingType; calls: number; wallClockMs: number;
  tokensIn: number; tokensOut: number; tokensPartial: boolean;
  reportedCharges: RunCostEstimate[];
}
/**
 * The per-run cost report (Mechanic 5; #368 phase 1): a pure build over the run's
 * stored records — usage ledger, Review Records, Second Opinion Notes — so it can be
 * regenerated for any past run. Missing usage is shown as a gap: a total with a known
 * hole is marked partial and names the seats whose usage is missing. The report
 * informs decisions; it never gates a run.
 */
export interface RunCostReport {
  version: 1; runId: string; taskId: string; risk: RiskClass;
  /** The run's staffing tier, when the plan recorded one. */
  tier?: string;
  generatedAt: string;
  seats: RunCostSeatLine[];
  providers: RunCostProviderLine[];
  totals: { calls: number; wallClockMs: number; tokensIn: number; tokensOut: number; partial: boolean; seatsMissingUsage: string[] };
  /** The highest review round recorded for the run (0 when no review record exists). */
  reviewRounds: number;
  /** The expensive-pattern flags computed from the run's own records (#368 phase 2). */
  flags: RunCostFlags;
  /** Second Opinion Notes stored for the run. */
  secondOpinions: number;
  note: string;
}
/** A manifest's reference to its stored run cost report; the digest binds the stored file to this manifest. */
export interface RunCostReportReference { sha256: string }
/**
 * How much a Repo Map entry may be trusted (#342 phase 2). `verified` means the claim was
 * checked against the source it describes; `inferred` is reasoned but not directly checked;
 * `unknown` is a known gap; `unexamined` was not looked at. A map is a hypothesis with its
 * confidence showing, never a claim that everything in it was verified.
 */
export type RepoMapConfidence = 'verified' | 'inferred' | 'unknown' | 'unexamined';
/** What a Repo Map entry describes. */
export type RepoMapEntryKind = 'package' | 'module' | 'file' | 'entry-point' | 'test' | 'config' | 'doc';
/** The repository state a Repo Map describes, recorded at creation so staleness can be judged against a later state. */
export interface RepoMapSourceState { commit: string; clean: boolean }
/** One mapped thing: where it is, what the map claims about it, and how far that claim may be trusted. */
export interface RepoMapEntry {
  id: string; kind: RepoMapEntryKind; path: string; summary: string;
  confidence: RepoMapConfidence;
  /** Ids of entries this one depends on, within the same map. */
  dependsOn?: string[];
}
/** The outcome of a challenge to one map entry, as recorded on the map version that answered it. */
export type RepoMapChallengeOutcome = 'upheld' | 'corrected' | 'unresolved';
/**
 * A challenge to a map entry, recorded on the map itself. Challenges are history: a later
 * version may answer one, but no version erases an earlier challenge.
 */
export interface RepoMapChallenge { entryId: string; challenger: string; at: string; outcome: RepoMapChallengeOutcome; note: string }
/**
 * A Repo Map (#342 phase 2): one version of a repository map, stored cross-run and
 * versioned — saving a new version never overwrites an older one, so a plan can cite the
 * exact map (id + version) it was made against and a reader can judge whether that map is
 * stale for the repository state in front of them.
 */
export interface RepoMap {
  version: 1; mapId: string; mapVersion: number;
  /** What the map was made for (a task or run objective); plans cite it with the map id and version. */
  scope: string;
  /** The run that produced this map, when it was produced inside one. */
  runId?: string;
  createdAt: string;
  sourceState: RepoMapSourceState;
  entries: RepoMapEntry[];
  challenges: RepoMapChallenge[];
}
/** A manifest's reference to a stored Repo Map version; the digest binds the stored file to this manifest. */
export interface RepoMapReference { mapId: string; mapVersion: number; sha256: string }
/** The scope a Review Record covers: one task, one integration point, or the whole run (#351 phase 1). */
export type ReviewScope = 'task' | 'integration' | 'run';
/** A finding's class, set by the reviewer who raised it. Only blocking findings gate closure. */
export type ReviewFindingClass = 'blocking' | 'non-blocking' | 'informational';
export interface ReviewFindingWaiver { reason: string; by: string }
/** One recorded change of a finding's class. Down-classifying out of blocking requires the finding to carry a waiver. */
export interface ReviewFindingClassChange { from: ReviewFindingClass; to: ReviewFindingClass; by: string; reason: string }
export interface ReviewFinding {
  id: string;
  class: ReviewFindingClass;
  summary: string;
  /** The seat that raised the finding (agent id). The implementer can never set or change a class; changes happen only through classHistory. */
  raisedBy: string;
  disposition: 'open' | 'fixed' | 'waived' | 'accepted';
  waiver?: ReviewFindingWaiver;
  classHistory?: ReviewFindingClassChange[];
}
/**
 * A stored review of an exact change set at a stated scope (#351 phase 1) — the
 * fix-or-waive artifact of the council mechanics, distinct from the per-result
 * ReviewResult verdict. The record names its reviewer and states their independence:
 * what they did not touch in this run, and, on the disclosed-fallback path, what they
 * could not independently verify. Versions are immutable once stored; a re-review or
 * a disposition change is a new version.
 */
export interface ReviewRecord {
  version: 1;
  recordId: string;
  recordVersion: number;
  scope: ReviewScope;
  runId?: string;
  taskId?: string;
  /** The review round within this record's scope; rounds are counted per scope. */
  round: number;
  /** The exact change set this review covers. */
  changeSet: { commit: string; tree?: string };
  reviewer: { agentId: string; role: string; harness: string; provider: string };
  independence: { statement: string; couldNotVerify?: string[] };
  /** Automated checks (tests, CI, contract checks) whose results this review relied on; inputs, not substitutes. */
  checkInputs: Array<{ kind: string; summary: string }>;
  findings: ReviewFinding[];
  createdAt: string;
}
/** A manifest's reference to a stored Review Record version; the digest binds the stored file to this manifest. */
export interface ReviewRecordReference { recordId: string; recordVersion: number; scope: ReviewScope; sha256: string }
/**
 * The done gate's decision for a run (#351 phase 4): whether the run may be
 * reported done, judged inside the runtime from the stored Review Records — their
 * presence, scope coverage, freshness against the final integrated change set,
 * closure state, and round count. `not_required` at R0; `human` at R4, where no
 * automated gate reports a run done.
 */
export interface ReviewGateDecision {
  version: 1;
  runId: string;
  decision: 'pass' | 'block' | 'not_required' | 'human';
  reasons: string[];
  /** The stored records the decision rests on; empty unless evidence was judged. */
  records: ReviewRecordReference[];
  decidedAt: string;
}
/** A run manifest's binding to its stored gate decision (#351 phase 4); the digest binds the stored decision to the manifest. */
export interface ReviewGateReference { decision: ReviewGateDecision['decision']; sha256: string }
/** A second-opinion seat's report, as it arrives in its result (#357 phase 3): the diagnosis and the recommended next move, in the provider's own terms. */
export interface SecondOpinionReport { diagnosis: string; recommendation: string }
/** An implementer's decision on a Second Opinion Note, stated in the result of the opinion-driven re-run (#365 phase 1): whether it followed the recommendation, and — when it did not — the reason the design requires be written down. */
export interface SecondOpinionDecision { noteId: string; followed: boolean; reason?: string }
export type SecondOpinionScope = 'task' | 'run';
/** One occurrence of the repeated error, as the Second Opinion Note records it (#357 phase 2). */
export interface SecondOpinionOccurrence { at: string; attempt: string; changedSincePrevious?: string }
/**
 * A Second Opinion Note (#357 phase 2): the record of the stuck trigger firing —
 * the same error twice, an outside provider's diagnosis, and what the implementer
 * did with it. The opinion lands first (version 1); the implementer's decision
 * (followed, or not followed with the written reason — silence is not an option)
 * and the outcome are recorded on later versions, the earlier ones untouched.
 */
export interface SecondOpinionNote {
  version: 1;
  noteId: string;
  noteVersion: number;
  scope: SecondOpinionScope;
  runId: string;
  taskId?: string;
  signature: FailureSignature;
  signatureKey: string;
  /** The occurrences that fired the trigger; at least two. */
  occurrences: SecondOpinionOccurrence[];
  kind: 'uninterrupted' | 'regressed';
  /** How the could-change-the-next-action condition was met for this firing. */
  condition: string;
  provider: { agentId: string; role: string; harness: string; provider: string };
  independence: { statement: string; couldNotVerify?: string[] };
  contextGiven: { scope: 'slice' | 'slice+history'; summary: string };
  diagnosis: string;
  recommendation: string;
  decision?: { followed: boolean; reason?: string };
  outcome?: { cleared: boolean; note: string };
  createdAt: string;
}
/** A run manifest's binding to one stored Second Opinion Note version; the digest binds the stored note to this manifest. */
export interface SecondOpinionReference { noteId: string; noteVersion: number; scope: SecondOpinionScope; sha256: string }
/**
 * A normalised failure signature (#357 phase 1, design ruling 4a): what makes two
 * failures "the same error" for the stuck trigger — the failing test/operation's
 * identity, the error class, the relevant failure message, and the apparent cause
 * where one is established. Never the raw error text alone: the fields are
 * normalised (whitespace-collapsed, message bounded) so genuine repeats match
 * while the matching evidence stays inspectable.
 */
export interface FailureSignature {
  version: 1;
  operation: string;
  errorClass: string;
  message: string;
  cause?: string;
}
/**
 * One entry in a run's failure log (#357 phase 1): an occurrence of a signature,
 * or the recorded resolution of one. Occurrences carry what was attempted and,
 * from the second on, what changed since the previous occurrence; resolutions
 * carry the note that confirmed the fix, which is what later separates an
 * uninterrupted failure from a regression. `signatureKey` is the digest of the
 * normalised signature, recomputed and checked on write and read.
 */
export interface FailureLogEntry {
  version: 1;
  kind: 'occurrence' | 'resolution';
  signature: FailureSignature;
  signatureKey: string;
  at: string;
  attempt?: string;
  changedSincePrevious?: string;
  note?: string;
}
/** Historical read-only planning observations; never execution or approval authority. */
export interface BlueprintStatus { state: 'pending' | 'validated'; reason: string; action?: string }
/**
 * The plan's mapping record (#342 phase 4): whether the mapping trigger fired for this
 * plan, why, the Repo Map the plan was written against when one is cited, any recorded
 * disagreement between plan and map, and any recorded waiver of the mapping step.
 */
export interface PlanMappingRecord {
  state: 'not_required' | 'required' | 'satisfied' | 'waived' | 'advisory';
  reasons: string[];
  citedMap?: { mapId: string; mapVersion: number };
  disagreement?: string;
  waiver?: { reason: string; by: string };
  triggeredMidRun?: boolean;
}
/**
 * The plan's run-level review record (#351 phase 3, ruling A + E): whether a reviewer
 * lab was reserved at planning (it then does nothing else in the run), the task
 * review doubles (single-implementer runs), every lab contributed and the least
 * contributor holds the review as a disclosed fallback, the human approver holds it
 * (R4), or no run-level review applies (R0).
 */
export interface PlanRunReview {
  state: 'not_required' | 'reserved' | 'doubled' | 'fallback' | 'human';
  reasons: string[];
  reservedProvider?: string;
  fallbackProvider?: string;
  /** What the fallback provider contributed to this run, disclosed so the record can name what it could not independently verify. */
  fallbackContribution?: string;
}
export interface PlanReviewSnapshot {
  version: 1; capturedAt: string;
  blueprint?: BlueprintStatus;
  mapping?: PlanMappingRecord;
  runReview?: PlanRunReview;
  specializations: { source: 'requested' | 'objective_signals' | 'none'; values: string[] };
  providers: Array<{ harness: string; provider: string; surface: string; localClientRequired: boolean; inventory: 'present' | 'absent' | 'not_checked' }>;
  checks: { state: 'recorded' | 'unavailable'; selection: 'explicit' | 'detected'; gates: Array<{ profile: string; id: string; command: string; args: string[]; configuredBlocking: boolean; timeoutMs: number; missing: string[]; executable?: string; prefixArgs?: string[] }> };
}
export interface RepositoryIdentity { rootCommits: string[]; origin?: string }
export interface RunManifest { planReview?: PlanReviewSnapshot; runId: string; task: TaskEnvelope; repositoryIdentity?: RepositoryIdentity; assignments: AgentAssignment[]; results: AgentResult[]; gates: GateResult[]; approvals?: ApprovalRecord[]; worktrees?: WorktreeRecord[]; handoffs?: HandoffReference[]; /** The run's stored usage ledger (#342 phase 1); the digest binds the stored file to this manifest. Absent when no provider was called or no ledger could be stored. */ usageLedger?: UsageLedgerReference; /** The Repo Map version this run's plan was made against (#342 phase 2); the digest binds the stored map to this manifest. */ repoMap?: RepoMapReference; /** Review Records stored for this run (#351 phase 1); each digest binds the stored record to this manifest. */ reviewRecords?: ReviewRecordReference[]; /** The run's stored review gate decision (#351 phase 4); the digest binds the stored decision to this manifest. */ reviewGate?: ReviewGateReference; /** Second Opinion Notes stored for this run (#357 phase 2); each digest binds the stored note to this manifest. */ secondOpinions?: SecondOpinionReference[]; /** The run's stored cost report (#368 phase 1); the digest binds the stored file to this manifest. */ costReport?: RunCostReportReference; mergeDecision?: MergeDecision }

export { validateContract, assertContract, type ContractName, type ContractValidationResult } from './validate.js';
