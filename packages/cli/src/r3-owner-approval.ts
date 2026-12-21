import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { conductorTempDirectory } from '@code-conductor/core/home';
import type { Approver } from '@code-conductor/policy';
import { ProtectedApprovalGate, type ProtectedLedgerIntegrity, type ProtectedRunApprovalContext, type ProtectedRunnerProfile } from '@code-conductor/policy/protected-approval';

/**
 * Owner-mediated approval broker for the standalone R3 synthetic harness (tests/r3-harness).
 *
 * The approval authority is the owner answering an interactive terminal prompt. The broker
 * shows the exact snapshot, operation, limits and runner profile, then issues and claims a
 * one-use ProtectedApprovalGate grant inside this one process. The ledger is authenticated
 * with a key generated here, held only in memory and discarded on exit, so no file, approval
 * id or hash written by anyone else can authenticate. A non-interactive process, a denial, an
 * expired decision, a mismatched runner profile or a second claim all refuse.
 *
 * This starts nothing. It does not enable R3 execution in executeTask.
 */

export const R3_OPERATION = 'r3-synthetic-canary';
export const R3_APPROVAL_KIND = 'r3-owner-approval';
const SHA256 = /^[a-f0-9]{64}$/;
const UUID4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_CONFIG_BYTES = 16 * 1024;
const DEFAULT_TTL_MS = 5 * 60 * 1000;

export interface R3GrantBinding {
  snapshotSha256: string;
  operation: string;
  timeoutSeconds: number;
  maxOutputBytes: number;
  runnerProfileSha256: string;
}

export interface R3OwnerApprovalInput extends R3GrantBinding { requestId: string }

export interface R3OwnerApprovalResult {
  kind: typeof R3_APPROVAL_KIND;
  version: 1;
  approved: boolean;
  consumed: boolean;
  requestId: string | null;
  bindingSha256: string | null;
  binding?: R3GrantBinding;
  approver?: string;
  approvalId?: string;
  requestedAt?: string;
  decidedAt?: string;
  expiresAt?: string;
  blocker?: string;
}

export interface R3OwnerApprovalOptions {
  harnessRoot: string;
  approver?: Approver;
  now?: () => number;
  ttlMs?: number;
  /** Test seam only: a pre-created ledger directory. Defaults to a private temporary one. */
  ledgerRoot?: string;
}

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** Must match Get-BindingSha256 in Invoke-R3SyntheticTest.ps1. */
export function r3BindingSha256(binding: R3GrantBinding): string {
  const fields = (['snapshotSha256', 'operation', 'timeoutSeconds', 'maxOutputBytes', 'runnerProfileSha256'] as const).map((name) => `${name}=${binding[name]}`);
  return sha256(Buffer.from(`r3-grant-binding-v1|${fields.join('|')}`, 'utf8'));
}

function readConfig(harnessRoot: string): Record<string, unknown> {
  const path = join(harnessRoot, 'r3-harness.config.json');
  // Check and read through one descriptor so the file cannot be swapped in between.
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error('Harness config is not a bounded regular file.');
    const text = readFileSync(fd, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > MAX_CONFIG_BYTES) throw new Error('Harness config is not a bounded regular file.');
    return JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  } finally {
    closeSync(fd);
  }
}

const field = (value: unknown, name: string): unknown => (value && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined);

/**
 * The runner profile computed independently from the harness config pins and, for Windows
 * Sandbox, from the pinned files themselves. Must match Get-RunnerProfileSha256 in the harness.
 */
export function r3RunnerProfile(harnessRoot: string): ProtectedRunnerProfile {
  const root = resolve(harnessRoot);
  const config = readConfig(root);
  const realMode = field(config, 'realMode');
  const backend = field(realMode, 'backend');
  let parts: string[];
  if (backend === 'windows-sandbox') {
    const pins = field(realMode, 'windowsSandbox');
    const template = field(pins, 'templateSha256');
    const runner = field(pins, 'runnerSha256');
    if (typeof template !== 'string' || !SHA256.test(template) || typeof runner !== 'string' || !SHA256.test(runner)) throw new Error('Windows Sandbox pins are missing.');
    if (sha256(readFileSync(join(root, 'r3-sandbox.wsb.template'))) !== template) throw new Error('r3-sandbox.wsb.template differs from its pin.');
    if (sha256(readFileSync(join(root, 'R3GuestRunner.ps1'))) !== runner) throw new Error('R3GuestRunner.ps1 differs from its pin.');
    parts = ['windows-sandbox', template, runner];
  } else if (backend === 'hyper-v') {
    const image = field(realMode, 'baseImageSha256');
    if (typeof image !== 'string' || !SHA256.test(image)) throw new Error('Hyper-V base image pin is missing.');
    parts = ['hyper-v', image];
  } else throw new Error('realMode.backend must be windows-sandbox or hyper-v.');
  return {
    id: `r3-${parts[0]}`,
    sha256: sha256(Buffer.from(`r3-runner-profile-v1|${parts.join('|')}`, 'utf8')),
    identitySha256: sha256(readFileSync(join(root, 'r3-harness.config.json'))),
  };
}

/** HMAC ledger authentication with a per-process random key that is never written or exported. */
export function ephemeralLedgerIntegrity(): ProtectedLedgerIntegrity {
  const key = randomBytes(32);
  const mac = (payload: string): Buffer => createHmac('sha256', key).update(payload, 'utf8').digest();
  return {
    authenticate: (payload) => mac(payload).toString('hex'),
    verify: (payload, authentication) => {
      if (!/^[a-f0-9]{64}$/.test(authentication)) return false;
      return timingSafeEqual(mac(payload), Buffer.from(authentication, 'hex'));
    },
  };
}

export function validateR3OwnerApprovalInput(input: R3OwnerApprovalInput): string | undefined {
  if (!UUID4.test(input.requestId)) return 'Request id must be a lowercase UUID v4.';
  if (!SHA256.test(input.snapshotSha256)) return 'Snapshot digest must be 64 lowercase hex characters.';
  if (input.operation !== R3_OPERATION) return `Operation must be ${R3_OPERATION}.`;
  if (!Number.isSafeInteger(input.timeoutSeconds) || input.timeoutSeconds < 1 || input.timeoutSeconds > 600) return 'Timeout must be 1 to 600 seconds.';
  if (!Number.isSafeInteger(input.maxOutputBytes) || input.maxOutputBytes < 1 || input.maxOutputBytes > 1_048_576) return 'Max output must be 1 to 1048576 bytes.';
  if (!SHA256.test(input.runnerProfileSha256)) return 'Runner profile digest must be 64 lowercase hex characters.';
  return undefined;
}

export function r3ApprovalContext(input: R3OwnerApprovalInput, profile: ProtectedRunnerProfile, repository: string): ProtectedRunApprovalContext {
  const binding = bindingOf(input);
  const digest = r3BindingSha256(binding);
  // The harness snapshot is an archive, not a Git commit: its digest stands for base and source.
  return {
    action: R3_OPERATION, runId: input.requestId, taskId: R3_OPERATION, repository,
    base: input.snapshotSha256, baseTree: input.snapshotSha256, source: input.snapshotSha256, sourceTree: input.snapshotSha256,
    reviewedAssignmentSha256: digest, launchBindingSha256: digest, runnerProfile: profile,
    launchParameters: {
      snapshotSha256: binding.snapshotSha256, operation: binding.operation,
      timeoutSeconds: String(binding.timeoutSeconds), maxOutputBytes: String(binding.maxOutputBytes),
      runnerProfileSha256: binding.runnerProfileSha256,
    },
  };
}

const bindingOf = (input: R3GrantBinding): R3GrantBinding => ({
  snapshotSha256: input.snapshotSha256, operation: input.operation, timeoutSeconds: input.timeoutSeconds,
  maxOutputBytes: input.maxOutputBytes, runnerProfileSha256: input.runnerProfileSha256,
});

export async function brokerR3OwnerApproval(input: R3OwnerApprovalInput, options: R3OwnerApprovalOptions): Promise<R3OwnerApprovalResult> {
  const refuse = (blocker: string, extra: Partial<R3OwnerApprovalResult> = {}): R3OwnerApprovalResult => ({
    kind: R3_APPROVAL_KIND, version: 1, approved: false, consumed: false,
    requestId: UUID4.test(String(input.requestId)) ? input.requestId : null, bindingSha256: null, ...extra, blocker,
  });
  const invalid = validateR3OwnerApprovalInput(input);
  if (invalid) return refuse(invalid);
  const harnessRoot = resolve(options.harnessRoot);
  let profile: ProtectedRunnerProfile;
  try { profile = r3RunnerProfile(harnessRoot); }
  catch (error) { return refuse(`Runner profile could not be established: ${error instanceof Error ? error.message : String(error)}`); }
  if (profile.sha256 !== input.runnerProfileSha256) return refuse('Requested runner profile does not match the pinned harness profile; nothing was shown for approval.');

  const binding = bindingOf(input);
  const bindingSha256 = r3BindingSha256(binding);
  const context = r3ApprovalContext(input, profile, harnessRoot);
  const ledgerRoot = options.ledgerRoot ?? conductorTempDirectory('cc-r3-approval-');
  try {
    const gate = new ProtectedApprovalGate({
      ledgerRoot,
      ...(options.approver ? { approver: options.approver } : {}),
      ttlMs: options.ttlMs ?? DEFAULT_TTL_MS,
      ...(options.now ? { now: options.now } : {}),
      isRunnerProfileTrusted: (candidate) => {
        const current = r3RunnerProfile(harnessRoot);
        return candidate.id === current.id && candidate.sha256 === current.sha256 && candidate.identitySha256 === current.identitySha256;
      },
      ledgerIntegrity: ephemeralLedgerIntegrity(),
    });
    const issued = await gate.issue(context);
    if (!issued.approved || !issued.approvalId) return refuse(issued.blocker || 'Owner approval was not obtained.', { bindingSha256, binding, ...(issued.record ? { approver: issued.record.approver } : {}) });
    let claimed;
    try { claimed = gate.consume(issued.approvalId, context); }
    catch (error) { return refuse(`Owner approval could not be claimed: ${error instanceof Error ? error.message : String(error)}`, { bindingSha256, binding }); }
    const record = claimed.record;
    return {
      kind: R3_APPROVAL_KIND, version: 1, approved: true, consumed: true, requestId: input.requestId,
      bindingSha256, binding, approver: record.approver, approvalId: claimed.approvalId,
      requestedAt: record.requestedAt, ...(record.decidedAt ? { decidedAt: record.decidedAt } : {}),
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    };
  } finally {
    if (!options.ledgerRoot) rmSync(ledgerRoot, { recursive: true, force: true });
  }
}

/** Parses `r3-approve` arguments. Unknown or repeated options refuse. */
export function parseR3ApproveArgs(args: readonly string[]): R3OwnerApprovalInput | string {
  const names: Record<string, keyof R3OwnerApprovalInput> = {
    '--request-id': 'requestId', '--snapshot': 'snapshotSha256', '--operation': 'operation',
    '--timeout': 'timeoutSeconds', '--max-output': 'maxOutputBytes', '--runner-profile': 'runnerProfileSha256',
  };
  const values: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = names[args[index]!];
    const value = args[index + 1];
    if (!key || value === undefined || key in values) return `Unexpected or repeated argument: ${String(args[index])}`;
    values[key] = value;
  }
  const integer = (value: string | undefined): number => (value !== undefined && /^\d{1,7}$/.test(value) ? Number(value) : Number.NaN);
  return {
    requestId: values.requestId ?? '', snapshotSha256: values.snapshotSha256 ?? '', operation: values.operation ?? '',
    timeoutSeconds: integer(values.timeoutSeconds), maxOutputBytes: integer(values.maxOutputBytes), runnerProfileSha256: values.runnerProfileSha256 ?? '',
  };
}
