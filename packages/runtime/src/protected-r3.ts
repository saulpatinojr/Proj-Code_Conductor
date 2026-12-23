import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { conductorTempDirectory } from '@code-conductor/core/home';
import { redactSecrets } from '@code-conductor/git';
import { ProtectedApprovalGate, type Approver, type ProtectedLedgerIntegrity, type ProtectedRunnerProfile } from '@code-conductor/policy';
import { verifyExecutionAssignment, type ReviewedExecutionAssignment } from './assignment-intake.js';
import { sealOfflineToolchain } from './offline-toolchain.js';
import {
  isOfflineToolchainOperation, launchApprovalContext, launchBindingSha256, launchProtectedRun, PROTECTED_OPERATIONS, protectedOperationMaxTimeoutMs, qualificationProblems, runnerProfileFor, stageCommittedSnapshot,
  type BackendQualification, type ProtectedLaunchBinding, type ProtectedLaunchResult, type SealedOfflineToolchain,
} from './protected-launch.js';
import { windowsSandboxBackend, windowsSandboxPinsFromHarness, type WindowsSandboxBackend, type WindowsSandboxBackendOptions, type WindowsSandboxLaunchReport } from './windows-sandbox-backend.js';

/**
 * The R3 protected execution path (D-SBX wiring).
 *
 * A reviewed R3 assignment (`prepareExecutionAssignment`, re-verified here by its review
 * digest) is run as one offline check of its exact committed snapshot inside a disposable
 * Windows Sandbox guest with networking disabled. The orchestrator and every agent stay on the
 * host and outside the guest; no provider, gate command, credential or cloud target is
 * involved. Windows Sandbox is the only backend this path can dispatch to.
 *
 * The fixed operations are `synthetic-canary` (the inert canary) and `build` and `test`, which
 * install the snapshot's committed lockfile from an owner-staged offline npm cache and run the
 * repository's own `npm run build` or `npm test` with an official Node runtime and MinGit, all
 * sealed by digest into the launch binding (see ./offline-toolchain.ts).
 *
 * Before anything starts: the operation must be a fixed protected operation, the review digest
 * must still match, the backend must report observed qualification whose runner profile equals
 * the owner's independently recorded profile digest, and the owner must approve a one-use
 * grant bound to the full launch binding in an interactive prompt. `launchProtectedRun` then
 * rechecks and consumes that grant, and the backend still refuses to stage or start a guest
 * without a fresh owner Windows Hello signature over that exact launch. Agents can verify but
 * never approve. R4 is not reachable from here.
 */

const SHA256 = /^[a-f0-9]{64}$/;
const DEFAULT_GRANT_TTL_MS = 5 * 60 * 1000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export interface ProtectedR3WindowsSandbox {
  /** Directory holding the pinned template, guest runner and Hello module (normally `tests/r3-harness`). */
  harnessRoot: string;
  /** The owner's independently recorded SHA-256 of their enrolled Windows Hello public key. */
  ownerHelloPublicKeySha256: string;
  /** Test seams; production uses the real host and the Windows Hello prompt. */
  host?: WindowsSandboxBackendOptions['host'];
  ownerPresence?: WindowsSandboxBackendOptions['ownerPresence'];
  pollMs?: number;
  startupGraceMs?: number;
  disposalTimeoutMs?: number;
}

export interface ProtectedR3Options {
  /** The reviewed assignment file and the review digest the owner recorded for it. */
  assignmentFile: string;
  reviewSha256: string;
  /** Must be one of `PROTECTED_OPERATIONS`; anything else is refused before qualification. */
  operation: string;
  /**
   * The owner-staged offline toolchain directory; required for `build` and `test` and refused for
   * `synthetic-canary`. Its bytes are sealed in memory once and only those bytes are staged.
   */
  offlineToolchainDir?: string;
  limits: { timeoutMs: number; maxOutputBytes: number };
  /** The runner profile digest the owner recorded from a read-only qualification; the independent trust authority. */
  trustedRunnerProfileSha256: string;
  windowsSandbox: ProtectedR3WindowsSandbox;
  /** Interactive approver for the one-use grant. Without one the grant is denied and nothing starts. */
  approver?: Approver;
  grantTtlMs?: number;
  now?: () => number;
  /** Test seams: private directories that are otherwise created and removed here. */
  ledgerRoot?: string;
  stagingParent?: string;
  workRoot?: string;
  ledgerIntegrity?: ProtectedLedgerIntegrity;
}

export interface ProtectedR3Outcome {
  status: 'refused' | ProtectedLaunchResult['status'];
  launched: boolean;
  grantConsumed: boolean;
  blocker?: string;
  backendId: string;
  operation: string;
  reviewSha256: string;
  runnerProfile?: ProtectedRunnerProfile;
  snapshotSha256?: string;
  /** Build and test only: the sealed offline toolchain digests bound into the launch. */
  offlineToolchain?: ProtectedLaunchBinding['offlineToolchain'];
  bindingSha256?: string;
  launch?: ProtectedLaunchResult;
  /** Host-side record of the Windows Sandbox launch; guest-reported fields are untrusted. */
  sandbox?: WindowsSandboxLaunchReport;
  cleanup: { snapshotRemoved: boolean; ledgerRemoved: boolean; workRootRemoved: boolean };
}

function sha256(value: string): string { return createHash('sha256').update(value).digest('hex'); }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function errorText(error: unknown): string { return redactSecrets(error instanceof Error ? error.message : String(error)).text.slice(0, 1024); }

/** Policy sources the reviewed assignment was prepared under. */
export function reviewedPolicySha256(assignment: ReviewedExecutionAssignment): string { return sha256(canonical(assignment.policySources)); }

/** HMAC ledger authentication with a per-process random key that is never written or exported. */
function ephemeralLedgerIntegrity(): ProtectedLedgerIntegrity {
  const key = randomBytes(32);
  const mac = (payload: string): Buffer => createHmac('sha256', key).update(payload, 'utf8').digest();
  return {
    authenticate: (payload) => mac(payload).toString('hex'),
    verify: (payload, authentication) => SHA256.test(authentication) && timingSafeEqual(mac(payload), Buffer.from(authentication, 'hex')),
  };
}

/** The Windows Sandbox backend for the R3 path, with pins and workload bounds read from the tracked harness config. */
export function windowsSandboxR3Backend(sandbox: ProtectedR3WindowsSandbox, workRoot: string): WindowsSandboxBackend {
  const { pins, workload } = windowsSandboxPinsFromHarness(sandbox.harnessRoot);
  return windowsSandboxBackend({
    harnessRoot: sandbox.harnessRoot, pins, workload, workRoot, ownerHelloPublicKeySha256: sandbox.ownerHelloPublicKeySha256,
    ...(sandbox.host ? { host: sandbox.host } : {}), ...(sandbox.ownerPresence ? { ownerPresence: sandbox.ownerPresence } : {}),
    ...(sandbox.pollMs !== undefined ? { pollMs: sandbox.pollMs } : {}), ...(sandbox.startupGraceMs !== undefined ? { startupGraceMs: sandbox.startupGraceMs } : {}),
    ...(sandbox.disposalTimeoutMs !== undefined ? { disposalTimeoutMs: sandbox.disposalTimeoutMs } : {}),
  });
}

/**
 * Read-only qualification of the R3 Windows Sandbox backend: what the owner inspects and records
 * as `trustedRunnerProfileSha256`. Starts no guest, asks for no approval and writes nothing.
 */
export async function qualifyProtectedR3(sandbox: ProtectedR3WindowsSandbox): Promise<{ qualification: BackendQualification; problems: string[]; runnerProfile: ProtectedRunnerProfile }> {
  const workRoot = conductorTempDirectory('cc-r3-qualify-');
  try {
    const qualification = await windowsSandboxR3Backend(sandbox, workRoot).qualify();
    return { qualification, problems: qualificationProblems(qualification), runnerProfile: runnerProfileFor(qualification) };
  } finally { rmSync(workRoot, { recursive: true, force: true }); }
}

function remove(path: string | undefined): boolean {
  if (!path) return true;
  try { rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* confirmed below */ }
  return !existsSync(path);
}

/**
 * Runs one reviewed R3 assignment's fixed protected operation in Windows Sandbox. Every refusal
 * before the grant is consumed leaves no guest started; after consumption the grant is spent
 * and any retry needs a fresh one (see `launchProtectedRun`).
 */
export async function runProtectedR3Assignment(options: ProtectedR3Options): Promise<ProtectedR3Outcome> {
  const operation = typeof options.operation === 'string' ? options.operation : '';
  const reviewSha256 = typeof options.reviewSha256 === 'string' ? options.reviewSha256 : '';
  const owned = { ledger: !options.ledgerRoot, staging: !options.stagingParent, work: !options.workRoot };
  let ledgerRoot: string | undefined;
  let stagingParent: string | undefined;
  let workRoot: string | undefined;
  const outcome: ProtectedR3Outcome = {
    status: 'refused', launched: false, grantConsumed: false, backendId: 'windows-sandbox-dsbx', operation, reviewSha256,
    cleanup: { snapshotRemoved: true, ledgerRemoved: true, workRootRemoved: true },
  };
  const refuse = (blocker: string): ProtectedR3Outcome => { outcome.blocker = redactSecrets(blocker).text; return outcome; };

  try {
    const fixed = PROTECTED_OPERATIONS[operation];
    if (!Object.prototype.hasOwnProperty.call(PROTECTED_OPERATIONS, operation) || !fixed) {
      return refuse(`Operation ${JSON.stringify(operation).slice(0, 80)} is not available on the R3 protected path; only ${Object.keys(PROTECTED_OPERATIONS).join(', ')} can run. Nothing was qualified, approved or started.`);
    }
    const offline = isOfflineToolchainOperation(operation);
    const toolchainDir = typeof options.offlineToolchainDir === 'string' ? options.offlineToolchainDir : undefined;
    if (offline && !toolchainDir) return refuse(`The ${operation} operation needs an owner-staged offline toolchain directory. Nothing was started.`);
    if (!offline && options.offlineToolchainDir !== undefined) return refuse('The synthetic-canary operation takes no offline toolchain. Nothing was started.');
    if (!SHA256.test(reviewSha256)) return refuse('The review digest must be a full lowercase SHA-256. Nothing was started.');
    if (!SHA256.test(options.trustedRunnerProfileSha256 ?? '')) return refuse('The owner-recorded runner profile digest must be a full lowercase SHA-256. Nothing was started.');
    const { timeoutMs, maxOutputBytes } = options.limits ?? {} as ProtectedR3Options['limits'];
    const maxTimeoutMs = protectedOperationMaxTimeoutMs(operation);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > MAX_OUTPUT_BYTES) {
      return refuse(`Limits must be a whole runtime of 1 to ${maxTimeoutMs} ms for ${operation} and an output cap of 1 to ${MAX_OUTPUT_BYTES} bytes. Nothing was started.`);
    }

    let reviewed: ReviewedExecutionAssignment;
    try { reviewed = verifyExecutionAssignment(resolve(options.assignmentFile), reviewSha256); }
    catch (error) { return refuse(`The reviewed assignment could not be verified: ${errorText(error)} Nothing was started.`); }

    workRoot = options.workRoot ?? conductorTempDirectory('cc-r3-wsb-');
    let backend: WindowsSandboxBackend;
    try { backend = windowsSandboxR3Backend(options.windowsSandbox, workRoot); }
    catch (error) { return refuse(`The Windows Sandbox backend could not be configured: ${errorText(error)} Nothing was started.`); }
    outcome.backendId = backend.id;

    let qualification: BackendQualification;
    try { qualification = await backend.qualify(); }
    catch (error) { return refuse(`Windows Sandbox qualification failed: ${errorText(error)} Nothing was started.`); }
    const problems = qualificationProblems(qualification);
    if (problems.length) return refuse(`Windows Sandbox is not qualified on this host: ${[...problems, ...qualification.findings.slice(-1)].join('; ')}. Nothing was started.`);
    const profile = runnerProfileFor(qualification);
    outcome.runnerProfile = profile;
    if (profile.sha256 !== options.trustedRunnerProfileSha256) return refuse('The observed runner profile differs from the profile the owner recorded; it is unknown and not trusted. Nothing was approved or started.');

    stagingParent = options.stagingParent ?? conductorTempDirectory('cc-r3-stage-');
    let snapshotRoot: string;
    let snapshotSha256: string;
    let packageLockSha256 = '';
    try {
      const staged = stageCommittedSnapshot(reviewed.source.repository, reviewed.source.commit, reviewed.source.tree, stagingParent);
      snapshotRoot = staged.root;
      snapshotSha256 = staged.sha256;
      packageLockSha256 = staged.files.find((file) => file.path === 'package-lock.json')?.sha256 ?? '';
    } catch (error) { return refuse(`The reviewed snapshot could not be staged: ${errorText(error)} Nothing was started.`); }
    outcome.snapshotSha256 = snapshotSha256;

    let sealedToolchain: SealedOfflineToolchain | undefined;
    if (offline) {
      try { sealedToolchain = sealOfflineToolchain(resolve(toolchainDir!), packageLockSha256); }
      catch (error) { return refuse(`The offline toolchain could not be sealed: ${errorText(error)} Nothing was approved or started.`); }
      outcome.offlineToolchain = sealedToolchain.binding;
    }

    const binding: ProtectedLaunchBinding = {
      version: 1, runId: randomUUID(), taskId: `r3-reviewed-${reviewSha256.slice(0, 16)}`, assignmentId: reviewSha256,
      repository: reviewed.source.repository, base: reviewed.source.base, baseTree: reviewed.source.baseTree,
      source: reviewed.source.commit, sourceTree: reviewed.source.tree,
      reviewedAssignmentSha256: reviewSha256, snapshotSha256,
      operation: { id: operation, argv: [...fixed] },
      ...(sealedToolchain ? { offlineToolchain: sealedToolchain.binding } : {}),
      policySha256: reviewedPolicySha256(reviewed),
      imageSha256: qualification.imageSha256!, toolchainSha256: qualification.toolchainSha256!,
      runnerProfile: profile,
      limits: { timeoutMs, maxOutputBytes },
    };
    outcome.bindingSha256 = launchBindingSha256(binding);

    ledgerRoot = options.ledgerRoot ?? conductorTempDirectory('cc-r3-ledger-');
    const trusted = options.trustedRunnerProfileSha256;
    const gate = new ProtectedApprovalGate({
      ledgerRoot,
      ...(options.approver ? { approver: options.approver } : {}),
      ttlMs: options.grantTtlMs ?? DEFAULT_GRANT_TTL_MS,
      ...(options.now ? { now: options.now } : {}),
      isRunnerProfileTrusted: (candidate) => candidate.id === profile.id && candidate.sha256 === trusted && candidate.identitySha256 === profile.identitySha256,
      ledgerIntegrity: options.ledgerIntegrity ?? ephemeralLedgerIntegrity(),
    });
    let approvalId: string;
    try {
      const issued = await gate.issue(launchApprovalContext(binding));
      if (!issued.approved || !issued.approvalId) return refuse(`The owner did not approve this launch: ${issued.blocker || 'no grant was issued'}. Nothing was started.`);
      approvalId = issued.approvalId;
    } catch (error) { return refuse(`The protected grant could not be issued: ${errorText(error)} Nothing was started.`); }

    const launch = await launchProtectedRun({
      gate, backend, approvalId, binding, snapshotRoot,
      ...(sealedToolchain ? { offlineToolchain: sealedToolchain } : {}),
      recheck: () => {
        const current = verifyExecutionAssignment(resolve(options.assignmentFile), reviewSha256);
        return { reviewedAssignmentSha256: reviewSha256, policySha256: reviewedPolicySha256(current), baseTree: current.source.baseTree, sourceTree: current.source.tree };
      },
    });
    outcome.launch = launch;
    outcome.status = launch.status;
    outcome.launched = launch.launched;
    outcome.grantConsumed = launch.grantConsumed;
    if (launch.blocker) outcome.blocker = launch.blocker;
    const report = backend.lastReport();
    if (report) outcome.sandbox = report;
    return outcome;
  } finally {
    if (owned.staging) outcome.cleanup.snapshotRemoved = remove(stagingParent);
    if (owned.ledger) outcome.cleanup.ledgerRemoved = remove(ledgerRoot);
    if (owned.work) outcome.cleanup.workRootRemoved = remove(workRoot);
  }
}
