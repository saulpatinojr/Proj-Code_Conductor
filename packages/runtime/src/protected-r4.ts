import { constants as cryptoConstants, createHash, randomBytes, randomUUID, verify as verifySignature, type KeyObject } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { conductorHome } from '@code-conductor/core/home';
import { redactSecrets } from '@code-conductor/git';
import { ApprovalGate, approvalBlocker, type Approver } from '@code-conductor/policy';
import type { ApprovalRecord, ApprovalRequest } from '@code-conductor/schemas';
import { printable } from './next-actions.js';
import { enrolledHelloPublicKey, helloChallenge, invokeWindowsHelloSignature, rsaPublicKeyFromBcryptBlob } from './windows-sandbox-backend.js';

/**
 * The R4 protected action path: destructive or production work with explicit human approval
 * before the external side effect (AGENTS.md section 5, docs/AUTHENTICATION.md).
 *
 * An R4 action is a typed, pre-declared operation against ONE explicit target. The declaration
 * names the target, the identity that will act, the exact operation and parameters, the blast
 * radius and the recovery plan; anything missing is refused. The path is plan-first:
 *
 *   1. validate the declaration and the adapter (cloud adapters are refused outright);
 *   2. check the acting identity read-only;
 *   3. build the plan with no side effect and persist it as an evidence artifact;
 *   4. in execute mode only: require that plan to equal the digest the owner reviewed, bind
 *      plan + target + identity + operation + recovery + expiry into one binding digest, ask
 *      the owner in an interactive terminal, issue a one-use grant, and require a fresh owner
 *      Windows Hello signature over that binding;
 *   5. re-check the declaration, identity, plan and expiry; any drift refuses before the grant
 *      is spent;
 *   6. spend the grant, execute only the approved action through the adapter, verify it, run
 *      recovery when it failed, was ambiguous or the declaration asks for it, and record
 *      everything in a run manifest.
 *
 * Agents can verify but never approve: the approver must be an interactive terminal and the
 * Windows Hello signature must verify against the owner's independently fingerprinted key.
 * No adapter that changes live cloud resources is reachable from here.
 */

const SHA256 = /^[a-f0-9]{64}$/;
const ACTION_ID = /^[a-z0-9][a-z0-9-]{2,63}$/;
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PARAMETER = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MAX_DECLARATION_BYTES = 64 * 1024;
const MAX_TEXT = 1024;
const MAX_PROSE = 2000;
const MAX_PARAMETERS = 16;
const DEFAULT_GRANT_TTL_MS = 5 * 60 * 1000;
const MAX_GRANT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_HELLO_WINDOW_MS = 120_000;
const BINDING_SCHEME = 'r4-protected-action-v1';
const PRESENCE_SCHEME = 'r4-owner-presence-v1';
const DECLARATION_KEYS = ['version', 'actionId', 'adapter', 'target', 'identity', 'operation', 'blastRadius', 'recovery'] as const;

// ---- Declaration ---------------------------------------------------------------------------

export interface R4ActionDeclaration {
  version: 1;
  /** Stable name for this action, for example `local-marker-canary`. */
  actionId: string;
  /** The adapter that plans and executes it. */
  adapter: string;
  /** The ONE explicit target. */
  target: { kind: string; identifier: string };
  /** The provider and principal that will act; checked read-only before approval. */
  identity: { provider: string; principal: string };
  /** The exact operation and its parameters. */
  operation: { name: string; parameters: Record<string, string> };
  /** Plain-language statement of everything the action can affect. */
  blastRadius: string;
  /** Plain-language recovery plan and when the runtime runs it. */
  recovery: { plan: string; trigger: 'on-failure' | 'always' };
}

function controlFree(value: string): boolean { return !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value); }

function textProblem(value: unknown, label: string, limit = MAX_TEXT): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return `${label} is missing.`;
  if (value.length > limit || !controlFree(value)) return `${label} must be one line of at most ${limit} characters without control characters.`;
  return undefined;
}

function exactKeys(value: unknown, keys: readonly string[], label: string): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return `${label} is missing.`;
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  return extra.length ? `${label} has unexpected field(s): ${extra.slice(0, 4).map((key) => JSON.stringify(key.slice(0, 32))).join(', ')}.` : undefined;
}

/** Every problem that makes `value` not a complete R4 action declaration. Empty means valid. */
export function r4DeclarationProblems(value: unknown): string[] {
  const problems: string[] = [];
  const add = (problem: string | undefined): void => { if (problem) problems.push(problem); };
  const top = exactKeys(value, DECLARATION_KEYS, 'The R4 action declaration');
  if (top) return [top];
  const record = value as Record<string, unknown>;
  for (const key of DECLARATION_KEYS) if (!(key in record)) problems.push(`${key} is missing.`);
  if (problems.length) return problems;
  if (record.version !== 1) add('version must be 1.');
  if (typeof record.actionId !== 'string' || !ACTION_ID.test(record.actionId)) add('actionId must be 3 to 64 lowercase letters, digits or hyphens.');
  if (typeof record.adapter !== 'string' || !NAME.test(record.adapter)) add('adapter must name a known adapter.');
  const target = record.target as Record<string, unknown>;
  add(exactKeys(target, ['kind', 'identifier'], 'target'));
  if (!exactKeys(target, ['kind', 'identifier'], 'target')) {
    if (typeof target.kind !== 'string' || !NAME.test(target.kind)) add('target.kind is missing or invalid.');
    add(textProblem(target.identifier, 'target.identifier'));
  }
  const identity = record.identity as Record<string, unknown>;
  add(exactKeys(identity, ['provider', 'principal'], 'identity'));
  if (!exactKeys(identity, ['provider', 'principal'], 'identity')) {
    if (typeof identity.provider !== 'string' || !NAME.test(identity.provider)) add('identity.provider is missing or invalid.');
    add(textProblem(identity.principal, 'identity.principal'));
  }
  const operation = record.operation as Record<string, unknown>;
  add(exactKeys(operation, ['name', 'parameters'], 'operation'));
  if (!exactKeys(operation, ['name', 'parameters'], 'operation')) {
    if (typeof operation.name !== 'string' || !NAME.test(operation.name)) add('operation.name is missing or invalid.');
    const parameters = operation.parameters;
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) add('operation.parameters is missing.');
    else {
      const entries = Object.entries(parameters);
      if (entries.length > MAX_PARAMETERS) add(`operation.parameters may name at most ${MAX_PARAMETERS} values.`);
      for (const [name, parameter] of entries.slice(0, MAX_PARAMETERS)) {
        if (!PARAMETER.test(name)) add('operation.parameters has an invalid name.');
        else add(textProblem(parameter, `operation.parameters.${name}`));
      }
    }
  }
  add(textProblem(record.blastRadius, 'blastRadius', MAX_PROSE));
  const recovery = record.recovery as Record<string, unknown>;
  add(exactKeys(recovery, ['plan', 'trigger'], 'recovery'));
  if (!exactKeys(recovery, ['plan', 'trigger'], 'recovery')) {
    add(textProblem(recovery.plan, 'recovery.plan', MAX_PROSE));
    if (recovery.trigger !== 'on-failure' && recovery.trigger !== 'always') add('recovery.trigger must be "on-failure" or "always".');
  }
  return problems;
}

// ---- Adapters ------------------------------------------------------------------------------

export interface R4IdentityCheck {
  verified: boolean;
  /** What the read-only check observed (never a credential). */
  observed: string;
  detail: string;
}

/** The prepared plan. It must be computed with no side effect and be deterministic for unchanged state. */
export interface R4Plan {
  adapter: string;
  summary: string;
  diff: string[];
  /** Observed state the plan depends on; any change is drift. */
  preconditions: Record<string, string>;
}

export interface R4StepResult<S extends string> { status: S; detail: string; evidence: Record<string, string> }
export type R4ExecutionResult = R4StepResult<'succeeded' | 'failed' | 'ambiguous'>;
export type R4VerificationResult = R4StepResult<'verified' | 'failed'>;
export type R4RecoveryResult = R4StepResult<'recovered' | 'failed'>;

/**
 * A narrow R4 adapter. Only `execute` and `recover` may cause a side effect; `checkIdentity`
 * and `plan` must be read-only. `scope: 'cloud'` adapters are refused by the runtime.
 */
export interface R4Adapter {
  readonly id: string;
  readonly scope: 'local' | 'cloud';
  /** Adapter-specific declaration problems (target kind, operation, parameters). */
  declarationProblems(declaration: R4ActionDeclaration): string[];
  checkIdentity(declaration: R4ActionDeclaration): Promise<R4IdentityCheck>;
  plan(declaration: R4ActionDeclaration): Promise<R4Plan>;
  execute(declaration: R4ActionDeclaration, plan: R4Plan, signal: AbortSignal): Promise<R4ExecutionResult>;
  verify(declaration: R4ActionDeclaration, plan: R4Plan): Promise<R4VerificationResult>;
  recover(declaration: R4ActionDeclaration, plan: R4Plan): Promise<R4RecoveryResult>;
}

/**
 * A cloud adapter placeholder. Live cloud R4 work needs a separate owner authorization of a
 * named target, identity, operation and recovery; until then every call is refused and the
 * runtime never reaches it. It uses no credential and makes no network call.
 */
export function refusedCloudR4Adapter(id: string): R4Adapter {
  const refuse = (): never => { throw new Error(`The ${id} R4 adapter is plan-only and refused: live cloud R4 actions are not authorized.`); };
  return { id, scope: 'cloud', declarationProblems: () => [], checkIdentity: refuse, plan: refuse, execute: refuse, verify: refuse, recover: refuse };
}

// ---- One-use grants ------------------------------------------------------------------------

/**
 * In-process one-use R4 grants. A grant is bound to one binding digest and expiry; consuming
 * it with a different binding, after expiry or a second time throws. Nothing is persisted, so
 * a grant cannot outlive the process that asked the owner for it.
 */
export class R4GrantLedger {
  readonly #grants = new Map<string, { bindingSha256: string; expiresAtMs: number; consumed: boolean }>();

  issue(bindingSha256: string, expiresAtMs: number): string {
    if (!SHA256.test(bindingSha256) || !Number.isSafeInteger(expiresAtMs)) throw new Error('An R4 grant needs a binding digest and an expiry.');
    const approvalId = randomUUID();
    this.#grants.set(approvalId, { bindingSha256, expiresAtMs, consumed: false });
    return approvalId;
  }

  consume(approvalId: string, bindingSha256: string, nowMs: number): void {
    const grant = this.#grants.get(approvalId);
    if (!grant) throw new Error('The R4 grant is not present.');
    if (grant.consumed) throw new Error('The R4 grant has already been used; a new approval is required.');
    if (grant.bindingSha256 !== bindingSha256) throw new Error('The R4 grant does not match this exact action.');
    if (grant.expiresAtMs <= nowMs) throw new Error('The R4 grant has expired.');
    grant.consumed = true;
  }

  isConsumed(approvalId: string): boolean { return this.#grants.get(approvalId)?.consumed === true; }
}

// ---- Owner presence ------------------------------------------------------------------------

/** What the owner confirms with Windows Hello for exactly one R4 action. */
export interface R4OwnerPresenceRequest {
  runId: string;
  approvalId: string;
  target: string;
  identity: string;
  operation: string;
  blastRadius: string;
  recovery: string;
  planSha256: string;
  bindingSha256: string;
  /** sha256 over the scheme, approval id, binding and owner key fingerprint; what the challenge carries. */
  presenceBindingSha256: string;
  expiresUnixSeconds: number;
  challenge: Buffer;
}

export interface R4OwnerPresence {
  /** The enrolled RSA public key as a BCRYPT RSAPUBLICBLOB, or undefined when none is enrolled. */
  publicKey(): Buffer | undefined;
  /** A fresh signature over `request.challenge`; undefined when cancelled, failed or timed out. */
  sign(request: R4OwnerPresenceRequest, signal: AbortSignal): Promise<Buffer | undefined>;
}

const show = (value: string, limit = 400): string => printable(value, limit, true);

/** The plain-language lines shown before the R4 Windows Hello prompt. */
export function describeR4OwnerPresence(request: R4OwnerPresenceRequest): string {
  return [
    '\nArchitect Code Conductor: Windows Hello approval for ONE R4 action with an external side effect.',
    `  target: ${show(request.target)}`,
    `  acting identity: ${show(request.identity)}`,
    `  operation: ${show(request.operation)}`,
    `  blast radius: ${show(request.blastRadius)}`,
    `  recovery: ${show(request.recovery)}`,
    `  reviewed plan: ${request.planSha256}`,
    `  action binding: ${request.bindingSha256}`,
    'Complete the Windows Hello prompt only if you started this exact action. Cancel it otherwise.\n',
  ].join('\n');
}

/** The owner's Windows Hello key through the harness module, as for R3; every signature is verified by the runtime. */
export function windowsHelloR4OwnerPresence(options: { harnessRoot: string; env?: NodeJS.ProcessEnv; describe?: (text: string) => void }): R4OwnerPresence {
  const env = options.env ?? process.env;
  const describe = options.describe ?? ((text: string) => { process.stderr.write(text); });
  return {
    publicKey: () => enrolledHelloPublicKey(env),
    sign: (request, signal) => {
      describe(describeR4OwnerPresence(request));
      return invokeWindowsHelloSignature({ harnessRoot: options.harnessRoot, env }, request.challenge, request.expiresUnixSeconds, signal);
    },
  };
}

// ---- Runtime -------------------------------------------------------------------------------

export interface ProtectedR4Options {
  /** The declaration file. Re-read before execution; a change is drift. */
  declarationFile: string;
  adapters: readonly R4Adapter[];
  /** `plan` prepares and records the plan with no side effect; `execute` also asks for approval and runs it. */
  mode: 'plan' | 'execute';
  /** Execute mode: the plan digest the owner reviewed from a prior `plan` run. */
  expectedPlanSha256?: string;
  /** Execute mode: the owner's independently recorded SHA-256 of their enrolled Windows Hello public key. */
  ownerHelloPublicKeySha256?: string;
  /** Execute mode: the owner's Windows Hello key. Without one nothing runs. */
  ownerPresence?: R4OwnerPresence;
  /** Execute mode: interactive approver. Without one (or when it cannot ask) nothing runs. */
  approver?: Approver;
  grantTtlMs?: number;
  helloWindowMs?: number;
  now?: () => number;
  /** Parent of the per-run evidence directories; defaults to `<Code Conductor home>/r4-runs`. */
  evidenceRoot?: string;
  /** Test seam: observe the grant ledger. */
  ledger?: R4GrantLedger;
}

export interface ProtectedR4Outcome {
  status: 'planned' | 'refused' | 'completed' | 'failed' | 'ambiguous';
  runId: string;
  mode: 'plan' | 'execute';
  /** True once the adapter's execute step was called; the target may have changed. */
  sideEffectStarted: boolean;
  grantConsumed: boolean;
  blocker?: string;
  declarationSha256?: string;
  declaration?: R4ActionDeclaration;
  identity?: R4IdentityCheck;
  plan?: R4Plan;
  planSha256?: string;
  planPath?: string;
  bindingSha256?: string;
  expiresAt?: string;
  approval?: ApprovalRecord;
  /** The one-use grant issued after approval (spent once execution starts). */
  approvalId?: string;
  ownerPresence?: { presenceBindingSha256: string; helloPublicKeySha256: string; verified: boolean };
  execution?: R4ExecutionResult;
  verification?: R4VerificationResult;
  recovery?: R4RecoveryResult;
  manifestPath?: string;
}

function sha256(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function errorText(error: unknown): string { return redactSecrets(error instanceof Error ? error.message : String(error)).text.slice(0, 1024); }

/** Digest of a plan and the exact declaration bytes it was prepared from: what the owner reviews and what approval binds. */
export function r4PlanSha256(plan: R4Plan, declarationSha256: string): string { return sha256(`r4-plan-v1|${canonical({ declarationSha256, plan })}`); }

export interface R4Binding {
  scheme: typeof BINDING_SCHEME;
  runId: string;
  declarationSha256: string;
  actionId: string;
  adapter: string;
  target: R4ActionDeclaration['target'];
  identity: R4ActionDeclaration['identity'] & { observed: string };
  operation: R4ActionDeclaration['operation'];
  blastRadius: string;
  recovery: R4ActionDeclaration['recovery'];
  planSha256: string;
  helloPublicKeySha256: string;
  expiresAt: string;
}

export function r4BindingSha256(binding: R4Binding): string { return sha256(`${BINDING_SCHEME}|${canonical(binding)}`); }

export function r4PresenceBindingSha256(approvalId: string, bindingSha256: string, helloPublicKeySha256: string): string {
  return sha256(`${PRESENCE_SCHEME}|approvalId=${approvalId}|binding=${bindingSha256}|helloPublicKeySha256=${helloPublicKeySha256}`);
}

/** Reads a bounded regular declaration file and returns its exact bytes. */
function readDeclarationBytes(path: string): Buffer {
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_DECLARATION_BYTES) throw new Error(`The declaration must be a regular file of at most ${MAX_DECLARATION_BYTES} bytes.`);
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length;) { read = readSync(fd, bytes, length, bytes.length - length, null); length += read; }
    if (length !== stat.size) throw new Error('The declaration changed while it was read.');
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

function parseDeclaration(bytes: Buffer): R4ActionDeclaration | string {
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { return 'The declaration is not valid JSON.'; }
  const problems = r4DeclarationProblems(value);
  return problems.length ? `The R4 action declaration is incomplete or invalid: ${problems.slice(0, 6).join(' ')}` : value as R4ActionDeclaration;
}

function approvalRequest(binding: R4Binding, bindingSha256: string, plan: R4Plan): ApprovalRequest {
  const target = `${binding.target.kind}:${binding.target.identifier}`;
  const identity = `${binding.identity.provider}:${binding.identity.principal}`;
  const operation = `${binding.operation.name} ${canonical(binding.operation.parameters)}`;
  return {
    action: 'deployment',
    runId: binding.runId,
    taskId: `r4-${binding.actionId}`,
    repository: `r4-target:${binding.target.kind}`,
    revision: binding.planSha256,
    recipient: target,
    bindings: {
      target, identity, identityObserved: binding.identity.observed, operation,
      blastRadius: binding.blastRadius, recovery: binding.recovery.plan, recoveryRuns: binding.recovery.trigger,
      plan: plan.summary, planSha256: binding.planSha256, adapter: binding.adapter,
      helloKeySha256: binding.helloPublicKeySha256, expiresAt: binding.expiresAt, actionBinding: bindingSha256,
    },
    summary: `R4 ACTION WITH AN EXTERNAL SIDE EFFECT. Run ${operation} against ${target} as ${identity}, once, before ${binding.expiresAt}. Blast radius: ${binding.blastRadius} Recovery (${binding.recovery.trigger}): ${binding.recovery.plan} Plan: ${plan.summary} A fresh owner Windows Hello signature is still required after this approval.`,
  };
}

/**
 * Runs one R4 action declaration. Plan mode never asks for approval and never executes.
 * Execute mode executes only after every gate in the module description passes.
 */
export async function runProtectedR4Action(options: ProtectedR4Options): Promise<ProtectedR4Outcome> {
  const now = options.now ?? Date.now;
  const runId = randomUUID();
  const mode = options.mode === 'execute' ? 'execute' : 'plan';
  const outcome: ProtectedR4Outcome = { status: 'refused', runId, mode, sideEffectStarted: false, grantConsumed: false };
  const evidenceRoot = resolve(options.evidenceRoot ?? join(conductorHome(), 'r4-runs'));
  const runDirectory = join(evidenceRoot, runId);
  const ensureRunDirectory = (): void => { mkdirSync(runDirectory, { recursive: true, mode: 0o700 }); };
  const refuse = (blocker: string): ProtectedR4Outcome => { outcome.status = 'refused'; outcome.blocker = redactSecrets(blocker).text; return outcome; };

  try {
    if (options.mode !== 'plan' && options.mode !== 'execute') return refuse('Mode must be "plan" or "execute". Nothing was planned or executed.');
    // Execute-mode inputs are checked before anything else so a missing owner input never reaches an adapter.
    if (mode === 'execute') {
      if (!SHA256.test(options.expectedPlanSha256 ?? '')) return refuse('Execute mode needs the full SHA-256 of the plan you reviewed. Nothing was executed.');
      if (!SHA256.test(options.ownerHelloPublicKeySha256 ?? '')) return refuse('Execute mode needs your independently recorded Windows Hello key fingerprint. Nothing was executed.');
      if (!options.ownerPresence) return refuse('No owner Windows Hello key is available. Nothing was executed.');
      if (!options.approver) return refuse('No interactive approver is available; R4 cannot run unattended. Nothing was executed.');
    }
    const ttl = options.grantTtlMs ?? DEFAULT_GRANT_TTL_MS;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > MAX_GRANT_TTL_MS) return refuse(`The grant lifetime must be 1 to ${MAX_GRANT_TTL_MS} ms. Nothing was executed.`);
    const helloWindowMs = options.helloWindowMs ?? DEFAULT_HELLO_WINDOW_MS;

    // 1. Declaration and adapter.
    const declarationFile = resolve(options.declarationFile);
    let bytes: Buffer;
    try { bytes = readDeclarationBytes(declarationFile); }
    catch (error) { return refuse(`The R4 action declaration could not be read: ${errorText(error)} Nothing was planned or executed.`); }
    const parsed = parseDeclaration(bytes);
    if (typeof parsed === 'string') return refuse(`${parsed} Nothing was planned or executed.`);
    const declaration = parsed;
    const declarationSha256 = sha256(bytes);
    outcome.declaration = declaration;
    outcome.declarationSha256 = declarationSha256;
    const matches = options.adapters.filter((candidate) => candidate.id === declaration.adapter);
    if (matches.length !== 1) return refuse(`No single R4 adapter named ${JSON.stringify(declaration.adapter)} is available. Nothing was planned or executed.`);
    const adapter = matches[0]!;
    if (adapter.scope !== 'local') {
      return refuse(`The ${adapter.id} adapter would act on live cloud resources. Cloud R4 adapters are plan-only and refused until the owner separately authorizes a named target, identity, operation and recovery; no credential was used and no network call was made. Nothing was planned or executed.`);
    }
    let adapterProblems: string[];
    try { adapterProblems = adapter.declarationProblems(declaration); } catch (error) { adapterProblems = [errorText(error)]; }
    if (adapterProblems.length) return refuse(`The ${adapter.id} adapter refuses this declaration: ${adapterProblems.slice(0, 6).join(' ')} Nothing was planned or executed.`);

    // 2. Identity, read-only.
    let identity: R4IdentityCheck;
    try { identity = await adapter.checkIdentity(declaration); }
    catch (error) { return refuse(`The acting identity could not be checked: ${errorText(error)} Nothing was planned or executed.`); }
    outcome.identity = identity;
    if (identity.verified !== true || typeof identity.observed !== 'string' || !identity.observed) return refuse(`The acting identity does not match the declaration: ${identity.detail} Nothing was planned or executed.`);

    // 3. Plan, no side effect, persisted.
    let plan: R4Plan;
    try { plan = await adapter.plan(declaration); }
    catch (error) { return refuse(`The plan could not be prepared: ${errorText(error)} Nothing was executed.`); }
    const planSha256 = r4PlanSha256(plan, declarationSha256);
    outcome.plan = plan;
    outcome.planSha256 = planSha256;
    ensureRunDirectory();
    const planPath = join(runDirectory, 'plan.json');
    writeFileSync(planPath, `${JSON.stringify({ runId, declarationSha256, declaration, identity, plan, planSha256 }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    outcome.planPath = planPath;
    if (mode === 'plan') { outcome.status = 'planned'; return outcome; }

    // 4. Reviewed plan, binding, interactive approval, one-use grant, Windows Hello.
    if (planSha256 !== options.expectedPlanSha256) return refuse('The plan differs from the plan you reviewed (the declaration or the target state changed). Review the new plan; nothing was approved or executed.');
    const helloPublicKeySha256 = options.ownerHelloPublicKeySha256!;
    let ownerKey: { key: KeyObject; modulusBytes: number };
    try {
      const blob = options.ownerPresence!.publicKey();
      if (!blob) throw new Error('No owner Windows Hello key is enrolled on this host.');
      if (sha256(blob) !== helloPublicKeySha256) throw new Error('The enrolled Windows Hello key does not match the fingerprint you recorded.');
      ownerKey = { key: rsaPublicKeyFromBcryptBlob(blob), modulusBytes: blob.readUInt32LE(12) };
    } catch (error) { return refuse(`${errorText(error)} Nothing was approved or executed.`); }

    const expiresAtMs = now() + ttl;
    const binding: R4Binding = {
      scheme: BINDING_SCHEME, runId, declarationSha256, actionId: declaration.actionId, adapter: adapter.id,
      target: declaration.target, identity: { ...declaration.identity, observed: identity.observed },
      operation: declaration.operation, blastRadius: declaration.blastRadius, recovery: declaration.recovery,
      planSha256, helloPublicKeySha256, expiresAt: new Date(expiresAtMs).toISOString(),
    };
    const bindingSha256 = r4BindingSha256(binding);
    outcome.bindingSha256 = bindingSha256;
    outcome.expiresAt = binding.expiresAt;

    const gate = new ApprovalGate({ approver: options.approver!, ttlMs: ttl, now });
    let approved;
    try { approved = await gate.authorize(() => [approvalRequest(binding, bindingSha256, plan)]); }
    catch (error) { return refuse(`The R4 approval could not be requested: ${errorText(error)} Nothing was executed.`); }
    outcome.approval = approved.records[0];
    if (!approved.approved) return refuse(`${approvalBlocker(approved.records)} No R4 grant was issued.`);
    const ledger = options.ledger ?? new R4GrantLedger();
    const approvalId = ledger.issue(bindingSha256, expiresAtMs);
    outcome.approvalId = approvalId;

    const presenceBindingSha256 = r4PresenceBindingSha256(approvalId, bindingSha256, helloPublicKeySha256);
    const presence = { presenceBindingSha256, helloPublicKeySha256, verified: false };
    outcome.ownerPresence = presence;
    const started = now();
    const windowMs = Math.min(helloWindowMs, expiresAtMs - started);
    if (windowMs <= 0) return refuse('The R4 approval expired before the Windows Hello check. The grant was not used; nothing was executed.');
    const closesAt = started + windowMs;
    const expiresUnixSeconds = Math.ceil(closesAt / 1000);
    const challenge = helloChallenge(randomBytes(32).toString('hex'), presenceBindingSha256, expiresUnixSeconds);
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let signature: Buffer | undefined;
    try {
      signature = await Promise.race([
        options.ownerPresence!.sign({
          runId, approvalId, target: `${declaration.target.kind}:${declaration.target.identifier}`,
          identity: `${declaration.identity.provider}:${declaration.identity.principal} (observed ${identity.observed})`,
          operation: `${declaration.operation.name} ${canonical(declaration.operation.parameters)}`,
          blastRadius: declaration.blastRadius, recovery: `${declaration.recovery.plan} (runs ${declaration.recovery.trigger})`,
          planSha256, bindingSha256, presenceBindingSha256, expiresUnixSeconds, challenge,
        }, stop.signal),
        new Promise<undefined>((done) => { timer = setTimeout(() => { stop.abort(); done(undefined); }, windowMs); }),
      ]);
    } catch { signature = undefined; } finally { if (timer) clearTimeout(timer); stop.abort(); }
    if (!Buffer.isBuffer(signature) || !signature.length) return refuse('The owner Windows Hello approval was cancelled, failed or timed out. The grant was not used; nothing was executed.');
    if (now() >= closesAt) return refuse('The owner Windows Hello approval expired. The grant was not used; nothing was executed.');
    let valid = false;
    try { valid = signature.length === ownerKey.modulusBytes && verifySignature('sha256', challenge, { key: ownerKey.key, padding: cryptoConstants.RSA_PKCS1_PADDING }, signature); } catch { valid = false; }
    if (!valid) return refuse('The Windows Hello signature does not verify against your enrolled key for this exact action. The grant was not used; nothing was executed.');
    presence.verified = true;

    // 5. Drift checks; refusing here leaves the grant unspent.
    let drift: string | undefined;
    try {
      if (sha256(readDeclarationBytes(declarationFile)) !== declarationSha256) drift = 'the declaration file changed';
      else {
        const current = await adapter.checkIdentity(declaration);
        if (current.verified !== true || current.observed !== identity.observed) drift = 'the acting identity changed';
        else if (r4PlanSha256(await adapter.plan(declaration), declarationSha256) !== planSha256) drift = 'the target state no longer matches the approved plan';
      }
    } catch (error) { drift = `the approved state could not be re-checked (${errorText(error)})`; }
    if (!drift && now() >= expiresAtMs) drift = 'the approval expired';
    if (drift) return refuse(`Drift between approval and execution: ${drift}. The grant was not used; nothing was executed. A new plan and approval are required.`);

    // 6. Spend the grant, execute exactly once, verify, recover.
    try { ledger.consume(approvalId, bindingSha256, now()); }
    catch (error) { return refuse(`${errorText(error)} Nothing was executed.`); }
    outcome.grantConsumed = true;
    outcome.sideEffectStarted = true;
    let execution: R4ExecutionResult;
    try { execution = await adapter.execute(declaration, plan, new AbortController().signal); }
    catch (error) { execution = { status: 'ambiguous', detail: `The adapter failed during execution: ${errorText(error)}`, evidence: {} }; }
    if (!execution || !['succeeded', 'failed', 'ambiguous'].includes(execution.status)) execution = { status: 'ambiguous', detail: 'The adapter returned no recognisable result.', evidence: {} };
    outcome.execution = execution;
    let verification: R4VerificationResult | undefined;
    if (execution.status === 'succeeded') {
      try { verification = await adapter.verify(declaration, plan); }
      catch (error) { verification = { status: 'failed', detail: `Verification failed: ${errorText(error)}`, evidence: {} }; }
      outcome.verification = verification;
    }
    const succeeded = execution.status === 'succeeded' && verification?.status === 'verified';
    if (!succeeded || declaration.recovery.trigger === 'always') {
      let recovery: R4RecoveryResult;
      try { recovery = await adapter.recover(declaration, plan); }
      catch (error) { recovery = { status: 'failed', detail: `Recovery failed: ${errorText(error)}`, evidence: {} }; }
      outcome.recovery = recovery;
    }
    const recovered = !outcome.recovery || outcome.recovery.status === 'recovered';
    if (succeeded && recovered) outcome.status = 'completed';
    else {
      outcome.status = execution.status === 'ambiguous' ? 'ambiguous' : 'failed';
      const why = !succeeded ? (execution.status === 'succeeded' ? `verification failed (${verification?.detail ?? 'no result'})` : `execution ${execution.status} (${execution.detail})`) : 'the action succeeded';
      outcome.blocker = redactSecrets(`R4 action did not complete: ${why}. Recovery ${outcome.recovery ? `${outcome.recovery.status}: ${outcome.recovery.detail}` : 'was not run'}.${recovered ? '' : ` Manual recovery is required: ${declaration.recovery.plan}`} The grant is spent; any retry needs a new plan and approval.`).text;
    }
    return outcome;
  } finally {
    try {
      ensureRunDirectory();
      const manifestPath = join(runDirectory, 'r4-run.json');
      outcome.manifestPath = manifestPath;
      writeFileSync(manifestPath, `${JSON.stringify({ kind: 'r4-run-manifest-v1', recordedAt: new Date(now()).toISOString(), ...outcome }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch { delete outcome.manifestPath; }
  }
}

// ---- Local marker adapter ------------------------------------------------------------------

export const LOCAL_MARKER_ADAPTER_ID = 'local-marker';
const MARKER = /^ccon-r4-canary-[a-z0-9-]{1,48}\.txt$/;
const MAX_MARKER_BYTES = 4096;

export interface LocalMarkerAdapterOptions {
  /** Directories the target must not be inside (normally the checkout and Code Conductor home). */
  protectedRoots: readonly string[];
  /** Test seam for the current OS account name. */
  currentUser?: () => string;
  platform?: NodeJS.Platform;
}

/**
 * A real but harmless R4 adapter for the owner canary. The "external side effect" is creating
 * one marker file, `ccon-r4-canary-*.txt`, in an existing owner-chosen local directory outside
 * the checkout. It never overwrites (exclusive create), removes only a marker whose content
 * still has the planned SHA-256, uses no credential and makes no network call.
 */
export function localMarkerR4Adapter(options: LocalMarkerAdapterOptions): R4Adapter {
  const platform = options.platform ?? process.platform;
  const fold = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value);
  const currentUser = options.currentUser ?? (() => userInfo().username);
  const roots = options.protectedRoots.flatMap((root) => {
    const full = resolve(root);
    try { const real = realpathSync.native(full); return real === full ? [full] : [full, real]; } catch { return [full]; }
  });
  const inside = (child: string, parent: string): boolean => {
    const path = relative(fold(parent), fold(child));
    return path === '' || !(path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path));
  };
  const markerPath = (declaration: R4ActionDeclaration): string => join(resolve(declaration.target.identifier), declaration.operation.parameters.marker ?? '');
  const content = (declaration: R4ActionDeclaration): Buffer => Buffer.from(`Architect Code Conductor R4 local canary marker\nactionId=${declaration.actionId}\ntarget=${resolve(declaration.target.identifier)}\n`, 'utf8');
  const readMarker = (path: string): Buffer | undefined => {
    let fd: number;
    try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    try {
      const stat = fstatSync(fd);
      const named = lstatSync(path);
      if (!stat.isFile() || named.isSymbolicLink() || stat.size > MAX_MARKER_BYTES) throw new Error('The marker path is not a small regular file.');
      const bytes = Buffer.alloc(stat.size);
      let length = 0;
      for (let read = -1; read !== 0 && length < bytes.length;) { read = readSync(fd, bytes, length, bytes.length - length, null); length += read; }
      return bytes.subarray(0, length);
    } finally { closeSync(fd); }
  };
  const directoryState = (declaration: R4ActionDeclaration): { directory: string; identity: string } => {
    const directory = resolve(declaration.target.identifier);
    const named = lstatSync(directory, { bigint: true });
    if (!named.isDirectory() || named.isSymbolicLink()) throw new Error('The target must be an existing directory, not a link.');
    if (fold(realpathSync.native(directory)) !== fold(directory)) throw new Error('The target path must not pass through a link or junction.');
    return { directory, identity: `${named.dev}:${named.ino}` };
  };

  return {
    id: LOCAL_MARKER_ADAPTER_ID,
    scope: 'local',
    declarationProblems(declaration) {
      const problems: string[] = [];
      if (declaration.target.kind !== 'local-directory') problems.push('target.kind must be "local-directory".');
      const directory = declaration.target.identifier;
      if (!isAbsolute(directory) || resolve(directory) !== directory) problems.push('target.identifier must be a normalized absolute directory path.');
      else if (parse(resolve(directory)).root === resolve(directory)) problems.push('target.identifier must not be a filesystem root.');
      else if (roots.some((root) => inside(resolve(directory), root))) problems.push('target.identifier must be outside the checkout and Code Conductor home.');
      if (declaration.identity.provider !== 'local-os') problems.push('identity.provider must be "local-os".');
      if (declaration.operation.name !== 'create-marker') problems.push('operation.name must be "create-marker".');
      const names = Object.keys(declaration.operation.parameters);
      if (names.length !== 1 || names[0] !== 'marker' || !MARKER.test(declaration.operation.parameters.marker ?? '')) problems.push('operation.parameters must be exactly { "marker": "ccon-r4-canary-<lowercase letters, digits or hyphens>.txt" }.');
      return problems;
    },
    async checkIdentity(declaration) {
      const observed = currentUser();
      const verified = !!observed && fold(observed) === fold(declaration.identity.principal);
      return { verified, observed, detail: verified ? 'The declared principal is the current OS account; no credential was used.' : 'The declared principal is not the current OS account.' };
    },
    async plan(declaration) {
      const { directory, identity } = directoryState(declaration);
      const path = markerPath(declaration);
      if (readMarker(path) !== undefined) throw new Error('The marker already exists; nothing would be overwritten.');
      const bytes = content(declaration);
      const digest = sha256(bytes);
      return {
        adapter: LOCAL_MARKER_ADAPTER_ID,
        summary: `Create one new file ${path} (${bytes.length} bytes, SHA-256 ${digest}); nothing else is written.`,
        diff: [`+ ${path}`, `  ${bytes.length} bytes, SHA-256 ${digest}`],
        preconditions: { directory, directoryIdentity: identity, marker: path, markerAbsent: 'true', contentSha256: digest },
      };
    },
    async execute(declaration, plan): Promise<R4ExecutionResult> {
      const path = markerPath(declaration);
      const bytes = content(declaration);
      if (path !== plan.preconditions.marker || sha256(bytes) !== plan.preconditions.contentSha256) return { status: 'failed', detail: 'The marker does not match the approved plan; nothing was written.', evidence: {} };
      let fd: number;
      try { fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600); }
      catch (error) { return { status: 'failed', detail: `The marker could not be created (${(error as NodeJS.ErrnoException).code ?? 'error'}); nothing was written.`, evidence: {} }; }
      try {
        let written = 0;
        while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
      } catch (error) {
        return { status: 'ambiguous', detail: `The marker was created but writing it failed (${(error as NodeJS.ErrnoException).code ?? 'error'}).`, evidence: { marker: path } };
      } finally { closeSync(fd); }
      return { status: 'succeeded', detail: 'Created the marker.', evidence: { marker: path, sha256: sha256(bytes) } };
    },
    async verify(declaration, plan): Promise<R4VerificationResult> {
      const bytes = readMarker(markerPath(declaration));
      const digest = bytes ? sha256(bytes) : '';
      return digest === plan.preconditions.contentSha256
        ? { status: 'verified', detail: 'The marker exists with the planned content.', evidence: { sha256: digest } }
        : { status: 'failed', detail: bytes ? 'The marker content differs from the plan.' : 'The marker is missing.', evidence: digest ? { sha256: digest } : {} };
    },
    async recover(declaration, plan): Promise<R4RecoveryResult> {
      const path = markerPath(declaration);
      const bytes = readMarker(path);
      if (bytes === undefined) return { status: 'recovered', detail: 'The marker is absent; nothing to remove.', evidence: { markerAbsent: 'true' } };
      if (sha256(bytes) !== plan.preconditions.contentSha256) return { status: 'failed', detail: 'A file with unexpected content is at the marker path; it was left in place.', evidence: { sha256: sha256(bytes) } };
      unlinkSync(path);
      const gone = readMarker(path) === undefined;
      return gone
        ? { status: 'recovered', detail: 'Removed the marker and confirmed it is absent.', evidence: { markerAbsent: 'true' } }
        : { status: 'failed', detail: 'The marker is still present after removal.', evidence: {} };
    },
  };
}
