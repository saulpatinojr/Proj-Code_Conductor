import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { exactCommitTree, readCommittedTreeBlobs, redactSecrets, type CommittedBlob } from '@code-conductor/git';
import type { ProtectedApprovalGate, ProtectedRunApprovalContext, ProtectedRunnerProfile } from '@code-conductor/policy';

/**
 * Fail-closed protected R3 launch boundary.
 *
 * This module binds a one-use protected approval to the exact committed bytes staged for a
 * guest, the reviewed assignment, a fixed operation, policy, image, toolchain and the
 * effective runner profile, and rechecks all of them immediately before an isolated
 * backend may start. It does not establish isolation itself: a backend must present
 * observed qualification evidence that the independent runner-profile trust authority
 * vouches for. Only `windowsSandboxBackend` (./windows-sandbox-backend.ts) can report
 * observed evidence. `executeTask` still blocks every R3 provider assignment; the only caller
 * is the reviewed-assignment R3 path (`runProtectedR3Assignment`, `ccon r3-run`).
 */

const SHA256 = /^[a-f0-9]{64}$/;
const GIT_OBJECT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 20_000;

/** The only operations a protected launch may run, each with fixed arguments. */
export const PROTECTED_OPERATIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'synthetic-canary': Object.freeze(['synthetic-canary', '--inert']),
});

/** Every control a backend must have observed on the host before it can qualify. */
export const REQUIRED_ISOLATION_CONTROLS = [
  'noGuestNetwork', 'noSharedMounts', 'noCredentials', 'noHostControlInterfaces',
  'disposableGuest', 'boundedRuntime', 'boundedOutput', 'descendantTermination',
] as const;
export type IsolationControl = typeof REQUIRED_ISOLATION_CONTROLS[number];

export interface BackendQualification {
  backendId: string;
  /** Only `observed` host/backend evidence can qualify; `mocked` and `unavailable` never do. */
  evidence: 'observed' | 'mocked' | 'unavailable';
  /** SHA-256 of the identity the backend's launcher runs as; must equal the approved runner identity. */
  identitySha256?: string;
  imageSha256?: string;
  toolchainSha256?: string;
  controls: Partial<Record<IsolationControl, boolean>>;
  findings: string[];
}

export interface GuestLaunchRequest {
  launchId: string;
  /** Sealed bytes read during the final recheck; the backend imports these, never a host path. */
  snapshot: SealedSnapshot;
  argv: readonly string[];
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
}

export interface GuestLaunchOutcome {
  exitCode: number | null;
  output: Buffer | string;
  descendantsStopped: boolean;
  guestDisposed: boolean;
  /** Digest of the snapshot the guest actually imported, computed by the backend. */
  importedSnapshotSha256: string;
}

export interface IsolatedBackend {
  readonly id: string;
  qualify(): BackendQualification | Promise<BackendQualification>;
  launch(request: GuestLaunchRequest): Promise<GuestLaunchOutcome>;
}

export interface ProtectedLaunchBinding {
  version: 1;
  runId: string;
  taskId: string;
  assignmentId: string;
  repository: string;
  base: string;
  baseTree: string;
  source: string;
  sourceTree: string;
  reviewedAssignmentSha256: string;
  /** Digest of the exact committed bytes staged for the guest (see `stageCommittedSnapshot`). */
  snapshotSha256: string;
  operation: { id: string; argv: string[] };
  policySha256: string;
  imageSha256: string;
  toolchainSha256: string;
  runnerProfile: ProtectedRunnerProfile;
  limits: { timeoutMs: number; maxOutputBytes: number };
}

export interface StagedSnapshot {
  root: string;
  tree: string;
  files: Array<{ path: string; mode: string; object: string; size: number; sha256: string }>;
  sha256: string;
}

/** Inputs re-derived from their authoritative sources at launch time, never copied from the binding. */
export interface ProtectedLaunchCurrentState {
  reviewedAssignmentSha256: string;
  policySha256: string;
  baseTree: string;
  sourceTree: string;
}

export interface ProtectedLaunchOptions {
  gate: ProtectedApprovalGate;
  backend: IsolatedBackend;
  approvalId: string;
  binding: ProtectedLaunchBinding;
  snapshotRoot: string;
  recheck: () => ProtectedLaunchCurrentState | Promise<ProtectedLaunchCurrentState>;
  now?: () => Date;
}

export interface ProtectedLaunchAudit {
  launchId: string;
  bindingSha256?: string;
  backendId: string;
  operation?: string;
  startedAt: string;
  endedAt: string;
  exitCode?: number | null;
  output?: { untrusted: true; text: string; bytes: number; truncated: boolean; redactions: number };
  guestDisposed?: boolean;
  descendantsStopped?: boolean;
  retry: string;
}

export interface ProtectedLaunchResult {
  status: 'blocked' | 'completed' | 'failed' | 'ambiguous';
  launched: boolean;
  grantConsumed: boolean;
  blocker?: string;
  audit: ProtectedLaunchAudit;
}

function sha256(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** Git's own object id for blob bytes; SHA-1 or SHA-256 by the repository's object format. */
function gitBlobId(bytes: Buffer, objectFormatLength: number): string {
  const header = Buffer.from(`blob ${bytes.length}\0`, 'latin1');
  return createHash(objectFormatLength === 64 ? 'sha256' : 'sha1').update(header).update(bytes).digest('hex');
}

function safeRelativePath(path: string): boolean {
  return !!path && !path.startsWith('/') && !path.includes('\\') && !/[\u0000-\u001f\u007f:]/.test(path)
    && path.split('/').every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

function snapshotDigest(tree: string, files: StagedSnapshot['files']): string {
  return sha256(canonical({ version: 1, tree, files: [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) }));
}

/** SHA-256 of a backend's qualification record; this is the effective runner profile digest. */
export function qualificationSha256(qualification: BackendQualification): string { return sha256(canonical(qualification)); }

/** The effective runner profile a trust authority must vouch for before a grant can be issued or consumed. */
export function runnerProfileFor(qualification: BackendQualification): ProtectedRunnerProfile {
  return { id: qualification.backendId, sha256: qualificationSha256(qualification), identitySha256: qualification.identitySha256 ?? '' };
}

/** Reasons a qualification cannot be used; empty only for complete observed evidence. */
export function qualificationProblems(qualification: BackendQualification | undefined): string[] {
  if (!qualification || typeof qualification !== 'object') return ['backend returned no qualification'];
  const problems: string[] = [];
  if (qualification.evidence !== 'observed') problems.push(`backend evidence is ${String(qualification.evidence)}, not observed host evidence`);
  for (const control of REQUIRED_ISOLATION_CONTROLS) if (qualification.controls?.[control] !== true) problems.push(`${control} was not observed`);
  if (!SHA256.test(qualification.identitySha256 ?? '')) problems.push('launcher identity digest is missing');
  if (!SHA256.test(qualification.imageSha256 ?? '')) problems.push('guest image digest is missing');
  if (!SHA256.test(qualification.toolchainSha256 ?? '')) problems.push('guest toolchain digest is missing');
  return problems;
}

/** A backend that never qualifies, recording why. Launch always refuses. */
export function unavailableIsolatedBackend(id: string, findings: string[]): IsolatedBackend {
  return {
    id,
    qualify: () => ({ backendId: id, evidence: 'unavailable', controls: {}, findings: [...findings] }),
    launch: () => Promise.reject(new Error(`Isolated backend ${id} is unavailable.`)),
  };
}

/**
 * Write the exact committed blob bytes of `commit` to a new private directory under
 * `stagingParent`. Bytes come from the object store, not a checkout, so no clean/smudge
 * filter, attribute or line-ending conversion can change them. Each written file is
 * hashed back to its Git object id before the snapshot digest is returned.
 */
export function stageCommittedSnapshot(repository: string, commit: string, expectedTree: string, stagingParent: string): StagedSnapshot {
  const tree = exactCommitTree(repository, commit);
  if (tree !== expectedTree) throw new Error('Source commit does not have the reviewed tree.');
  const blobs = readCommittedTreeBlobs(repository, tree, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_FILES);
  const root = join(resolve(stagingParent), `snapshot-${randomUUID()}`);
  mkdirSync(root, { recursive: false, mode: 0o700 });
  const files: StagedSnapshot['files'] = [];
  for (const blob of blobs) {
    if (!safeRelativePath(blob.path)) throw new Error('Source tree contains an unsafe path.');
    if (gitBlobId(blob.bytes, blob.object.length) !== blob.object) throw new Error('A committed blob did not match its object id.');
    const target = join(root, ...blob.path.split('/'));
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, blob.bytes, { flag: 'wx', mode: blob.mode === '100755' ? 0o500 : 0o400 });
    chmodSync(target, blob.mode === '100755' ? 0o500 : 0o400);
    const written = readFileSync(target);
    if (gitBlobId(written, blob.object.length) !== blob.object) throw new Error('Staged bytes differ from the committed blob.');
    files.push({ path: blob.path, mode: blob.mode, object: blob.object, size: written.length, sha256: sha256(written) });
  }
  return { root, tree, files, sha256: snapshotDigest(tree, files) };
}

interface StagedEntry { bytes: Buffer; executable: boolean }

function stagedFiles(root: string): { files: Map<string, StagedEntry>; directories: Set<string> } {
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() ) throw new Error('Staged snapshot root is not a plain directory.');
  const files = new Map<string, StagedEntry>();
  const directories = new Set<string>();
  let total = 0;
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = entry.name;
      const path = join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      if (entry.isSymbolicLink()) throw new Error(`Staged snapshot contains a link: ${relative}`);
      if (entry.isDirectory()) { directories.add(relative); walk(path, relative); continue; }
      if (!entry.isFile()) throw new Error(`Staged snapshot contains a special file: ${relative}`);
      // Every decision below uses the opened descriptor, so a swapped path cannot change what is read.
      // O_NONBLOCK keeps a file swapped for a FIFO from hanging the open; fstat then refuses it.
      const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile()) throw new Error(`Staged snapshot file changed while it was read: ${relative}`);
        if (files.size >= MAX_SNAPSHOT_FILES || (total += opened.size) > MAX_SNAPSHOT_BYTES) throw new Error('Staged snapshot exceeds its bounds.');
        const bytes = readFileSync(fd);
        if (bytes.length !== opened.size) throw new Error(`Staged snapshot file changed while it was read: ${relative}`);
        files.set(relative, { bytes, executable: (opened.mode & 0o111) !== 0 });
      } finally {
        closeSync(fd);
      }
    }
  };
  walk(root, '');
  return { files, directories };
}

/** Bytes read during the final recheck. The backend imports these, never the staging path. */
export interface SealedSnapshot {
  readonly sha256: string;
  readonly files: ReadonlyArray<Readonly<{ path: string; mode: '100644' | '100755'; bytes: Buffer }>>;
}

function inspectStagedSnapshot(repository: string, commit: string, snapshotRoot: string, expectedSha256: string): { problems: string[]; sealed?: SealedSnapshot } {
  try {
    const tree = exactCommitTree(repository, commit);
    const blobs: CommittedBlob[] = readCommittedTreeBlobs(repository, tree, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_FILES);
    const disk = stagedFiles(resolve(snapshotRoot));
    const problems: string[] = [];
    const files: StagedSnapshot['files'] = [];
    const sealed: Array<{ path: string; mode: '100644' | '100755'; bytes: Buffer }> = [];
    const needed = new Set<string>();
    for (const blob of blobs) {
      const parts = blob.path.split('/');
      for (let index = 1; index < parts.length; index += 1) needed.add(parts.slice(0, index).join('/'));
      const entry = disk.files.get(blob.path);
      disk.files.delete(blob.path);
      if (!entry) { problems.push(`missing ${blob.path}`); continue; }
      if (gitBlobId(entry.bytes, blob.object.length) !== blob.object) problems.push(`altered ${blob.path}`);
      // Windows has no executable bit; there the committed mode is carried by the sealed snapshot.
      if (process.platform !== 'win32' && entry.executable !== (blob.mode === '100755')) problems.push(`mode changed ${blob.path}`);
      files.push({ path: blob.path, mode: blob.mode, object: blob.object, size: entry.bytes.length, sha256: sha256(entry.bytes) });
      sealed.push(Object.freeze({ path: blob.path, mode: blob.mode, bytes: Buffer.from(entry.bytes) }));
    }
    for (const extra of disk.files.keys()) problems.push(`unexpected ${extra}`);
    for (const directory of disk.directories) if (!needed.has(directory)) problems.push(`unexpected directory ${directory}`);
    const digest = snapshotDigest(tree, files);
    if (!problems.length && digest !== expectedSha256) problems.push('snapshot digest differs from the approved binding');
    const redacted = problems.map((problem) => redactSecrets(problem).text);
    return redacted.length ? { problems: redacted } : { problems: [], sealed: Object.freeze({ sha256: digest, files: Object.freeze(sealed) }) };
  } catch (error) {
    return { problems: [`staged snapshot could not be verified: ${redactSecrets(error instanceof Error ? error.message : String(error)).text}`] };
  }
}

/**
 * Problems between the staged directory and the exact committed tree, re-read from the
 * repository now. Extra, missing, linked or altered files, changed executable bits (not on
 * Windows), unexpected directories, a linked root, a moved commit, or a digest other than
 * `expectedSha256` are all drift.
 */
export function stagedSnapshotProblems(repository: string, commit: string, snapshotRoot: string, expectedSha256: string): string[] {
  return inspectStagedSnapshot(repository, commit, snapshotRoot, expectedSha256).problems;
}

function bindingProblems(binding: ProtectedLaunchBinding): string[] {
  const problems: string[] = [];
  if (binding?.version !== 1) return ['launch binding version is unsupported'];
  for (const key of ['runId', 'taskId', 'assignmentId', 'repository'] as const) {
    const value = binding[key];
    if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) problems.push(`${key} is invalid`);
  }
  for (const key of ['base', 'baseTree', 'source', 'sourceTree'] as const) if (!GIT_OBJECT.test(binding[key] ?? '')) problems.push(`${key} is not a full Git object id`);
  for (const key of ['reviewedAssignmentSha256', 'snapshotSha256', 'policySha256', 'imageSha256', 'toolchainSha256'] as const) if (!SHA256.test(binding[key] ?? '')) problems.push(`${key} is not a full SHA-256`);
  const fixed = PROTECTED_OPERATIONS[binding.operation?.id ?? ''];
  if (!fixed || !Array.isArray(binding.operation.argv) || canonical(binding.operation.argv) !== canonical(fixed)) problems.push('operation is not an allowed fixed operation with its fixed arguments');
  const { timeoutMs, maxOutputBytes } = binding.limits ?? {} as ProtectedLaunchBinding['limits'];
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) problems.push('runtime limit is invalid');
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > MAX_OUTPUT_BYTES) problems.push('output limit is invalid');
  return problems;
}

/** SHA-256 of the full launch binding, carried in the protected approval request. */
export function launchBindingSha256(binding: ProtectedLaunchBinding): string { return sha256(canonical(binding)); }

/** The exact protected-approval context for a launch binding; issue and consume must use it unchanged. */
export function launchApprovalContext(binding: ProtectedLaunchBinding): ProtectedRunApprovalContext {
  return {
    action: `protected-launch:${binding.operation.id}`,
    runId: binding.runId, taskId: binding.taskId, assignmentId: binding.assignmentId,
    repository: binding.repository, base: binding.base, baseTree: binding.baseTree,
    source: binding.source, sourceTree: binding.sourceTree,
    reviewedAssignmentSha256: binding.reviewedAssignmentSha256,
    runnerProfile: { ...binding.runnerProfile },
    launchBindingSha256: launchBindingSha256(binding),
    // Shown to the owner in the approval prompt; also bound by the launch binding digest.
    launchParameters: {
      operation: binding.operation.id, snapshotSha256: binding.snapshotSha256,
      timeoutMs: String(binding.limits?.timeoutMs), maxOutputBytes: String(binding.limits?.maxOutputBytes),
    },
  };
}

function message(error: unknown): string { return redactSecrets(error instanceof Error ? error.message : String(error)).text; }

/**
 * Qualify the backend and recheck every binding, atomically consume the one-use grant
 * outside the guest, then requalify and recheck the staged bytes again before starting
 * exactly one bounded launch with the sealed bytes from that last check (never a path).
 * Any missing, denied, expired, forged or replayed grant, policy or ledger error, drift or
 * unqualified backend blocks before launch. Once the grant is consumed it is never reused:
 * drift or a changed backend after consumption, a backend error, a timeout, an unconfirmed
 * snapshot import or unconfirmed disposal ends the attempt, and any retry requires a fresh
 * grant. Guest output is untrusted, bounded and redacted.
 */
export async function launchProtectedRun(options: ProtectedLaunchOptions): Promise<ProtectedLaunchResult> {
  const now = options.now ?? (() => new Date());
  const launchId = randomUUID();
  const startedAt = now().toISOString();
  const retry = 'A retry requires a fresh protected grant; this grant is never reused.';
  const backendId = typeof options.backend?.id === 'string' ? redactSecrets(options.backend.id).text : 'unknown';
  const audit = (extra: Partial<ProtectedLaunchAudit> = {}): ProtectedLaunchAudit => ({ launchId, backendId, startedAt, endedAt: now().toISOString(), retry, ...extra });
  const blocked = (blocker: string, grantConsumed: boolean, extra: Partial<ProtectedLaunchAudit> = {}): ProtectedLaunchResult =>
    ({ status: 'blocked', launched: false, grantConsumed, blocker: redactSecrets(blocker).text, audit: audit(extra) });

  const { binding } = options;
  const shape = bindingProblems(binding);
  if (shape.length) return blocked(`Launch binding is invalid: ${shape.join('; ')}.`, false);
  const bindingSha256 = launchBindingSha256(binding);
  const known = { bindingSha256, operation: binding.operation.id };

  const qualify = async (): Promise<string[]> => {
    let qualification: BackendQualification;
    try { qualification = await options.backend.qualify(); }
    catch (error) { return [`qualification failed: ${message(error)}`]; }
    const problems = qualificationProblems(qualification);
    if (options.backend.id !== binding.runnerProfile.id || qualification?.backendId !== binding.runnerProfile.id) problems.push('backend is not the approved runner profile');
    else if (qualificationSha256(qualification) !== binding.runnerProfile.sha256) problems.push('backend qualification differs from the approved runner profile');
    if (qualification?.identitySha256 !== binding.runnerProfile.identitySha256) problems.push('launcher identity differs from the approved runner identity');
    if (qualification?.imageSha256 !== binding.imageSha256) problems.push('guest image differs from the approved image');
    if (qualification?.toolchainSha256 !== binding.toolchainSha256) problems.push('guest toolchain differs from the approved toolchain');
    return problems;
  };

  let sealed: SealedSnapshot | undefined;
  const recheck = async (): Promise<string[]> => {
    let current: ProtectedLaunchCurrentState;
    try { current = await options.recheck(); }
    catch (error) { return [`authoritative inputs could not be rechecked: ${message(error)}`]; }
    const drift: string[] = [];
    if (current?.reviewedAssignmentSha256 !== binding.reviewedAssignmentSha256) drift.push('reviewed assignment changed');
    if (current?.policySha256 !== binding.policySha256) drift.push('policy changed');
    if (current?.baseTree !== binding.baseTree) drift.push('base tree changed');
    if (current?.sourceTree !== binding.sourceTree) drift.push('source tree changed');
    const staged = inspectStagedSnapshot(binding.repository, binding.source, options.snapshotRoot, binding.snapshotSha256);
    sealed = staged.sealed;
    return [...drift, ...staged.problems];
  };

  const unqualified = await qualify();
  if (unqualified.length) return blocked(`Isolated backend is not qualified: ${unqualified.join('; ')}.`, false, known);
  const before = await recheck();
  if (before.length) return blocked(`Launch inputs drifted from the approved binding: ${before.join('; ')}.`, false, known);

  try { options.gate.consume(options.approvalId, launchApprovalContext(binding)); }
  catch (error) { return blocked(`Protected grant was refused: ${message(error)}.`, false, known); }

  const requalified = await qualify();
  if (requalified.length) return blocked(`Isolated backend changed after the grant was consumed: ${requalified.join('; ')}. ${retry}`, true, known);
  sealed = undefined;
  const after = await recheck();
  if (after.length || !sealed) return blocked(`Launch inputs drifted after the grant was consumed: ${after.join('; ') || 'no sealed snapshot'}. ${retry}`, true, known);
  const snapshot: SealedSnapshot = sealed;

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let outcome: GuestLaunchOutcome;
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('runtime limit reached')); }, binding.limits.timeoutMs); });
    outcome = await Promise.race([
      options.backend.launch({ launchId, snapshot, argv: [...binding.operation.argv], timeoutMs: binding.limits.timeoutMs, maxOutputBytes: binding.limits.maxOutputBytes, signal: controller.signal }),
      timeout,
    ]);
  } catch (error) {
    controller.abort();
    return { status: 'ambiguous', launched: true, grantConsumed: true, blocker: `Launch outcome is ambiguous: ${message(error)}. Guest disposal and descendant termination are unconfirmed. ${retry}`, audit: audit(known) };
  } finally { if (timer) clearTimeout(timer); }
  const raw = Buffer.isBuffer(outcome?.output) ? outcome.output : Buffer.from(typeof outcome?.output === 'string' ? outcome.output : '', 'utf8');
  const truncated = raw.length > binding.limits.maxOutputBytes;
  const redacted = redactSecrets(raw.subarray(0, binding.limits.maxOutputBytes).toString('utf8'));
  const output = { untrusted: true as const, text: redacted.text, bytes: raw.length, truncated, redactions: redacted.redacted };
  const exitCode = typeof outcome?.exitCode === 'number' && Number.isInteger(outcome.exitCode) ? outcome.exitCode : null;
  const details = { ...known, exitCode, output, guestDisposed: outcome?.guestDisposed === true, descendantsStopped: outcome?.descendantsStopped === true };
  if (!details.guestDisposed || !details.descendantsStopped) {
    return { status: 'ambiguous', launched: true, grantConsumed: true, blocker: `Guest disposal or descendant termination was not confirmed. ${retry}`, audit: audit(details) };
  }
  if (outcome?.importedSnapshotSha256 !== binding.snapshotSha256) {
    return { status: 'ambiguous', launched: true, grantConsumed: true, blocker: `The guest did not confirm importing the approved snapshot; its result is not attributable to the binding. ${retry}`, audit: audit(details) };
  }
  if (exitCode === 0 && !truncated) return { status: 'completed', launched: true, grantConsumed: true, audit: audit(details) };
  return { status: 'failed', launched: true, grantConsumed: true, blocker: truncated ? `Guest output exceeded its limit. ${retry}` : `Guest operation exited with ${String(exitCode)}. ${retry}`, audit: audit(details) };
}
