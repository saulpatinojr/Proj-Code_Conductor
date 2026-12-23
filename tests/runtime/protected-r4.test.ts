import { createHash, generateKeyPairSync, sign as rsaSign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '../../packages/schemas/src/index.js';
import type { Approver } from '../../packages/policy/src/approvals.js';
import {
  localMarkerR4Adapter, r4PlanSha256, R4GrantLedger, refusedCloudR4Adapter, runProtectedR4Action,
  type ProtectedR4Options, type R4ActionDeclaration, type R4Adapter, type R4OwnerPresence, type R4Plan,
} from '../../packages/runtime/src/protected-r4.js';

// Contract tests for the R4 protected action path. The adapter, the approver and the owner's
// Windows Hello key are MOCKED test doubles (except the local marker adapter tests, which use a
// real temporary directory). No Hello prompt appears, no cloud is reached, no network is used.

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
function scratch(prefix: string): string { const root = mkdtempSync(join(tmpdir(), prefix)); temporary.push(root); return root; }

function bcryptBlob(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: 'jwk' });
  const e = Buffer.from(jwk.e!, 'base64url');
  const n = Buffer.from(jwk.n!, 'base64url');
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0x31415352, 0); header.writeUInt32LE(n.length * 8, 4); header.writeUInt32LE(e.length, 8); header.writeUInt32LE(n.length, 12);
  return Buffer.concat([header, e, n]);
}
const OWNER = generateKeyPairSync('rsa', { modulusLength: 2048 });
const OWNER_BLOB = bcryptBlob(OWNER.publicKey);
const OWNER_SHA = sha256(OWNER_BLOB);
const STRANGER = generateKeyPairSync('rsa', { modulusLength: 2048 });

type Events = string[];

function presence(events: Events, mode: 'sign' | 'cancel' | 'stranger' = 'sign', during?: () => void): R4OwnerPresence & { requests: Parameters<R4OwnerPresence['sign']>[0][] } {
  const requests: Parameters<R4OwnerPresence['sign']>[0][] = [];
  return {
    requests,
    publicKey: () => OWNER_BLOB,
    async sign(request) {
      events.push('hello');
      requests.push(request);
      during?.();
      if (mode === 'cancel') return undefined;
      return rsaSign('sha256', request.challenge, mode === 'stranger' ? STRANGER.privateKey : OWNER.privateKey);
    },
  };
}

function approver(events: Events, decision: 'approve' | 'deny' | 'none' = 'approve', during?: () => void): Approver & { seen: ApprovalRequest[] } {
  const seen: ApprovalRequest[] = [];
  return {
    seen,
    async decide(requests) {
      events.push('approval');
      seen.push(...requests);
      during?.();
      if (decision === 'none') return undefined;
      return { approved: decision === 'approve', approver: 'test-owner' };
    },
  };
}

interface MockState { identity: string; planVersion: number; execute: 'succeeded' | 'failed' | 'ambiguous' | 'throws'; verify: 'verified' | 'failed'; recover: 'recovered' | 'failed' }

function mockAdapter(events: Events, state: MockState): R4Adapter {
  return {
    id: 'mock', scope: 'local',
    declarationProblems: () => [],
    async checkIdentity(declaration) { events.push('identity'); return { verified: state.identity === declaration.identity.principal, observed: state.identity, detail: 'mock identity' }; },
    async plan(): Promise<R4Plan> { events.push('plan'); return { adapter: 'mock', summary: 'Change one mock thing.', diff: ['+ mock'], preconditions: { version: String(state.planVersion) } }; },
    async execute() {
      events.push('execute');
      if (state.execute === 'throws') throw new Error('mock adapter crashed');
      return { status: state.execute, detail: `mock ${state.execute}`, evidence: {} };
    },
    async verify() { events.push('verify'); return { status: state.verify, detail: `mock ${state.verify}`, evidence: {} }; },
    async recover() { events.push('recover'); return { status: state.recover, detail: `mock ${state.recover}`, evidence: {} }; },
  };
}

function declaration(overrides: Partial<R4ActionDeclaration> = {}): R4ActionDeclaration {
  return {
    version: 1, actionId: 'mock-action', adapter: 'mock',
    target: { kind: 'mock-target', identifier: 'mock://one' },
    identity: { provider: 'mock-provider', principal: 'owner@example.invalid' },
    operation: { name: 'set-value', parameters: { value: '42' } },
    blastRadius: 'Only the mock target.',
    recovery: { plan: 'Reset the mock value.', trigger: 'on-failure' },
    ...overrides,
  };
}

function setup(decl: unknown = declaration(), stateOverrides: Partial<MockState> = {}) {
  const root = scratch('cc-r4-');
  const file = join(root, 'action.json');
  writeFileSync(file, JSON.stringify(decl));
  const events: Events = [];
  const state: MockState = { identity: 'owner@example.invalid', planVersion: 1, execute: 'succeeded', verify: 'verified', recover: 'recovered', ...stateOverrides };
  const adapter = mockAdapter(events, state);
  const base: ProtectedR4Options = { declarationFile: file, adapters: [adapter], mode: 'plan', evidenceRoot: join(root, 'evidence') };
  return { root, file, events, state, adapter, base };
}

async function plannedSha(base: ProtectedR4Options): Promise<string> {
  const planned = await runProtectedR4Action({ ...base, mode: 'plan' });
  expect(planned.status).toBe('planned');
  return planned.planSha256!;
}

describe('R4 declaration completeness', () => {
  it.each(['target', 'identity', 'operation', 'blastRadius', 'recovery', 'adapter', 'actionId'] as const)('refuses a declaration without %s before any adapter call', async (field) => {
    const decl = declaration() as unknown as Record<string, unknown>;
    delete decl[field];
    const { base, events } = setup(decl);
    const outcome = await runProtectedR4Action({ ...base, mode: 'plan' });
    expect(outcome.status).toBe('refused');
    expect(outcome.blocker).toContain(`${field} is missing`);
    expect(events).toEqual([]);
  });

  it('refuses empty nested fields, unknown fields and a missing recovery trigger', async () => {
    for (const decl of [
      declaration({ target: { kind: 'mock-target', identifier: ' ' } }),
      { ...declaration(), extra: 'hidden' },
      declaration({ recovery: { plan: 'x' } as unknown as R4ActionDeclaration['recovery'] }),
      declaration({ identity: { provider: 'mock-provider', principal: '' } }),
    ]) {
      const { base, events } = setup(decl);
      const outcome = await runProtectedR4Action({ ...base, mode: 'plan' });
      expect(outcome.status).toBe('refused');
      expect(events).toEqual([]);
    }
  });

  it('refuses an identity that does not match before planning', async () => {
    const { base, events } = setup(declaration(), { identity: 'someone-else' });
    const outcome = await runProtectedR4Action({ ...base, mode: 'plan' });
    expect(outcome.status).toBe('refused');
    expect(outcome.blocker).toContain('acting identity does not match');
    expect(events).toEqual(['identity']);
  });

  it('refuses a cloud adapter without calling it', async () => {
    const { base } = setup(declaration({ adapter: 'azure' }));
    const outcome = await runProtectedR4Action({ ...base, adapters: [refusedCloudR4Adapter('azure')], mode: 'plan' });
    expect(outcome.status).toBe('refused');
    expect(outcome.blocker).toContain('Cloud R4 adapters are plan-only and refused');
    expect(outcome.planPath).toBeUndefined();
  });
});

describe('R4 plan mode', () => {
  it('records the plan with no approval, Hello or execution', async () => {
    const { base, events } = setup();
    const outcome = await runProtectedR4Action({ ...base, mode: 'plan', approver: approver(events), ownerPresence: presence(events) });
    expect(outcome.status).toBe('planned');
    expect(events).toEqual(['identity', 'plan']);
    const recorded = JSON.parse(readFileSync(outcome.planPath!, 'utf8')) as { planSha256: string; plan: R4Plan; declarationSha256: string };
    expect(recorded.planSha256).toBe(r4PlanSha256(recorded.plan, recorded.declarationSha256));
    expect(recorded.planSha256).toBe(outcome.planSha256);
    expect(existsSync(outcome.manifestPath!)).toBe(true);
  });
});

describe('R4 execute mode', () => {
  const execute = (base: ProtectedR4Options, planSha256: string, events: Events, extra: Partial<ProtectedR4Options> = {}) => runProtectedR4Action({
    ...base, mode: 'execute', expectedPlanSha256: planSha256, ownerHelloPublicKeySha256: OWNER_SHA,
    approver: approver(events), ownerPresence: presence(events), ...extra,
  });

  it('executes only after approval and Hello, then verifies, and shows the owner every R4 field', async () => {
    const { base, events } = setup();
    const planSha256 = await plannedSha(base);
    events.length = 0;
    const owner = approver(events);
    const hello = presence(events);
    const outcome = await execute(base, planSha256, events, { approver: owner, ownerPresence: hello });
    expect(outcome.status).toBe('completed');
    expect(events).toEqual(['identity', 'plan', 'approval', 'hello', 'identity', 'plan', 'execute', 'verify']);
    expect(outcome.grantConsumed).toBe(true);
    const request = owner.seen[0]!;
    expect(request.action).toBe('deployment');
    expect(request.recipient).toBe('mock-target:mock://one');
    for (const text of ['mock-target:mock://one', 'mock-provider:owner@example.invalid', 'set-value', 'Only the mock target.', 'Reset the mock value.']) expect(request.summary).toContain(text);
    expect(request.bindings).toMatchObject({ planSha256, actionBinding: outcome.bindingSha256, blastRadius: 'Only the mock target.', recovery: 'Reset the mock value.' });
    expect(hello.requests[0]).toMatchObject({ target: 'mock-target:mock://one', blastRadius: 'Only the mock target.', bindingSha256: outcome.bindingSha256, planSha256 });
    const manifest = JSON.parse(readFileSync(outcome.manifestPath!, 'utf8')) as { status: string; execution: { status: string } };
    expect(manifest).toMatchObject({ status: 'completed', execution: { status: 'succeeded' } });
  });

  it('runs recovery after success when the declaration asks for it', async () => {
    const { base, events } = setup(declaration({ recovery: { plan: 'Reset the mock value.', trigger: 'always' } }));
    const outcome = await execute(base, await plannedSha(base), events);
    expect(outcome.status).toBe('completed');
    expect(events.slice(-3)).toEqual(['execute', 'verify', 'recover']);
    expect(outcome.recovery?.status).toBe('recovered');
  });

  it('refuses a plan that differs from the reviewed digest before asking anyone', async () => {
    const { base, events, state } = setup();
    const planSha256 = await plannedSha(base);
    state.planVersion = 2;
    events.length = 0;
    const outcome = await execute(base, planSha256, events);
    expect(outcome.status).toBe('refused');
    expect(outcome.blocker).toContain('differs from the plan you reviewed');
    expect(events).not.toContain('approval');
    expect(events).not.toContain('execute');
  });

  it('refuses a declaration edited after review even when the adapter plan is unchanged', async () => {
    const { base, events, file } = setup();
    const planSha256 = await plannedSha(base);
    writeFileSync(file, JSON.stringify(declaration({ recovery: { plan: 'Reset the mock value.', trigger: 'always' }, blastRadius: 'Only the mock target, honestly.' })));
    events.length = 0;
    const outcome = await execute(base, planSha256, events);
    expect(outcome.blocker).toContain('differs from the plan you reviewed');
    expect(events).not.toContain('approval');
  });

  it('refuses drift in the target state during approval without spending the grant', async () => {
    const { base, events, state } = setup();
    const planSha256 = await plannedSha(base);
    const ledger = new R4GrantLedger();
    const outcome = await execute(base, planSha256, events, { ledger, approver: approver(events, 'approve', () => { state.planVersion = 3; }) });
    expect(outcome.status).toBe('refused');
    expect(outcome.blocker).toContain('target state no longer matches');
    expect(outcome.grantConsumed).toBe(false);
    expect(ledger.isConsumed(outcome.approvalId!)).toBe(false);
    expect(events).not.toContain('execute');
  });

  it('refuses drift in the acting identity and in the declaration file', async () => {
    {
      const { base, events, state } = setup();
      const outcome = await execute(base, await plannedSha(base), events, { ownerPresence: presence(events, 'sign', () => { state.identity = 'owner@example.invalid '; }) });
      expect(outcome.blocker).toContain('acting identity changed');
      expect(events).not.toContain('execute');
    }
    {
      const { base, events, file } = setup();
      const outcome = await execute(base, await plannedSha(base), events, { approver: approver(events, 'approve', () => { writeFileSync(file, JSON.stringify(declaration({ blastRadius: 'Everything.' }))); }) });
      expect(outcome.blocker).toContain('declaration file changed');
      expect(events).not.toContain('execute');
    }
  });

  it('refuses when the approval expires before execution', async () => {
    const { base, events } = setup();
    const planSha256 = await plannedSha(base);
    let clock = 1_000_000;
    const outcome = await execute(base, planSha256, events, {
      now: () => clock, grantTtlMs: 60_000,
      ownerPresence: presence(events, 'sign', () => { clock += 61_000; }),
    });
    expect(outcome.status).toBe('refused');
    expect(outcome.blocker).toMatch(/expired/);
    expect(outcome.grantConsumed).toBe(false);
    expect(events).not.toContain('execute');
  });

  it('spends the grant once: replaying it is refused', async () => {
    const { base, events } = setup();
    const ledger = new R4GrantLedger();
    const outcome = await execute(base, await plannedSha(base), events, { ledger });
    expect(outcome.status).toBe('completed');
    expect(() => ledger.consume(outcome.approvalId!, outcome.bindingSha256!, Date.now())).toThrow(/already been used/);
  });

  it('rejects a grant used for another binding or after its expiry', () => {
    const ledger = new R4GrantLedger();
    const binding = 'a'.repeat(64);
    const id = ledger.issue(binding, 2_000);
    expect(() => ledger.consume(id, 'b'.repeat(64), 1_000)).toThrow(/does not match/);
    expect(() => ledger.consume(id, binding, 2_000)).toThrow(/expired/);
    expect(() => ledger.consume('unknown', binding, 1_000)).toThrow(/not present/);
  });

  it('refuses a Hello signature from another key, a cancelled Hello and an unrecorded enrolled key', async () => {
    for (const mode of ['stranger', 'cancel'] as const) {
      const { base, events } = setup();
      const outcome = await execute(base, await plannedSha(base), events, { ownerPresence: presence(events, mode) });
      expect(outcome.status).toBe('refused');
      expect(outcome.blocker).toMatch(mode === 'stranger' ? /does not verify/ : /cancelled, failed or timed out/);
      expect(outcome.grantConsumed).toBe(false);
      expect(events).not.toContain('execute');
    }
    const { base, events } = setup();
    const outcome = await execute(base, await plannedSha(base), events, { ownerHelloPublicKeySha256: sha256('another key') });
    expect(outcome.blocker).toContain('does not match the fingerprint you recorded');
    expect(events).not.toContain('approval');
  });

  it('refuses without an interactive approver, and when the approver cannot ask', async () => {
    const { base, events } = setup();
    const planSha256 = await plannedSha(base);
    const noApprover = await runProtectedR4Action({ ...base, mode: 'execute', expectedPlanSha256: planSha256, ownerHelloPublicKeySha256: OWNER_SHA, ownerPresence: presence(events) });
    expect(noApprover.blocker).toContain('R4 cannot run unattended');
    const nonInteractive = await execute(base, planSha256, events, { approver: approver(events, 'none') });
    expect(nonInteractive.status).toBe('refused');
    expect(nonInteractive.blocker).toContain('no interactive approver was available');
    const denied = await execute(base, planSha256, events, { approver: approver(events, 'deny') });
    expect(denied.blocker).toContain('was denied');
    expect(events).not.toContain('hello');
    expect(events).not.toContain('execute');
  });

  it.each([
    ['failed', 'failed'],
    ['ambiguous', 'ambiguous'],
    ['throws', 'ambiguous'],
  ] as const)('reports recovery when execution is %s', async (result, status) => {
    const { base, events } = setup(declaration(), { execute: result });
    const outcome = await execute(base, await plannedSha(base), events);
    expect(outcome.status).toBe(status);
    expect(outcome.grantConsumed).toBe(true);
    expect(events.slice(-2)).toEqual(['execute', 'recover']);
    expect(outcome.recovery?.status).toBe('recovered');
    expect(outcome.blocker).toContain('Recovery recovered');
    expect(outcome.blocker).toContain('needs a new plan and approval');
  });

  it('reports failed verification and failed recovery as needing manual recovery', async () => {
    const { base, events } = setup(declaration(), { verify: 'failed', recover: 'failed' });
    const outcome = await execute(base, await plannedSha(base), events);
    expect(outcome.status).toBe('failed');
    expect(outcome.blocker).toContain('verification failed');
    expect(outcome.blocker).toContain('Manual recovery is required: Reset the mock value.');
  });
});

describe('local marker adapter', () => {
  function local(decision: 'approve' | 'deny' = 'approve', trigger: 'always' | 'on-failure' = 'always') {
    const root = scratch('cc-r4-local-');
    const target = join(root, 'target');
    mkdirSync(target);
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const decl = declaration({
      actionId: 'local-marker-canary', adapter: 'local-marker',
      target: { kind: 'local-directory', identifier: resolve(target) },
      identity: { provider: 'local-os', principal: 'canary-owner' },
      operation: { name: 'create-marker', parameters: { marker: 'ccon-r4-canary-test.txt' } },
      blastRadius: 'One new file in the target directory.',
      recovery: { plan: 'Remove the marker file and confirm it is absent.', trigger },
    });
    const file = join(root, 'action.json');
    writeFileSync(file, JSON.stringify(decl));
    const events: Events = [];
    const adapter = localMarkerR4Adapter({ protectedRoots: [repo], currentUser: () => 'canary-owner' });
    const base: ProtectedR4Options = { declarationFile: file, adapters: [adapter], mode: 'plan', evidenceRoot: join(root, 'evidence') };
    return { root, target, repo, file, events, base, decision };
  }

  it('creates, verifies and removes the marker only after approval and Hello', async () => {
    const { target, events, base } = local();
    const planSha256 = await plannedSha(base);
    expect(readdirSync(target)).toEqual([]);
    let seenDuringApproval: string[] = [];
    const outcome = await runProtectedR4Action({
      ...base, mode: 'execute', expectedPlanSha256: planSha256, ownerHelloPublicKeySha256: OWNER_SHA,
      approver: approver(events, 'approve', () => { seenDuringApproval = readdirSync(target); }), ownerPresence: presence(events),
    });
    expect(seenDuringApproval).toEqual([]);
    expect(outcome.status).toBe('completed');
    expect(outcome.execution?.status).toBe('succeeded');
    expect(outcome.verification?.status).toBe('verified');
    expect(outcome.recovery).toMatchObject({ status: 'recovered', evidence: { markerAbsent: 'true' } });
    expect(readdirSync(target)).toEqual([]);
  });

  it('leaves the target untouched when approval is denied', async () => {
    const { target, events, base } = local('deny');
    const outcome = await runProtectedR4Action({ ...base, mode: 'execute', expectedPlanSha256: await plannedSha(base), ownerHelloPublicKeySha256: OWNER_SHA, approver: approver(events, 'deny'), ownerPresence: presence(events) });
    expect(outcome.status).toBe('refused');
    expect(readdirSync(target)).toEqual([]);
  });

  it('refuses a target inside a protected root, a relative path and a pre-existing marker', async () => {
    const { repo, base, target } = local();
    const inRepo = declaration({ adapter: 'local-marker', target: { kind: 'local-directory', identifier: resolve(repo) }, identity: { provider: 'local-os', principal: 'canary-owner' }, operation: { name: 'create-marker', parameters: { marker: 'ccon-r4-canary-test.txt' } } });
    writeFileSync(base.declarationFile, JSON.stringify(inRepo));
    expect((await runProtectedR4Action(base)).blocker).toContain('outside the checkout');
    const dotted = join(repo, '..canary');
    mkdirSync(dotted);
    writeFileSync(base.declarationFile, JSON.stringify({ ...inRepo, target: { kind: 'local-directory', identifier: resolve(dotted) } }));
    expect((await runProtectedR4Action(base)).blocker).toContain('outside the checkout');
    writeFileSync(base.declarationFile, JSON.stringify({ ...inRepo, target: { kind: 'local-directory', identifier: 'relative/dir' } }));
    expect((await runProtectedR4Action(base)).blocker).toContain('normalized absolute directory path');
    writeFileSync(base.declarationFile, JSON.stringify({ ...inRepo, target: { kind: 'local-directory', identifier: resolve(target) }, operation: { name: 'create-marker', parameters: { marker: '..\\escape.txt' } } }));
    expect((await runProtectedR4Action(base)).blocker).toContain('operation.parameters must be exactly');
    writeFileSync(join(target, 'ccon-r4-canary-test.txt'), 'someone else');
    writeFileSync(base.declarationFile, JSON.stringify({ ...inRepo, target: { kind: 'local-directory', identifier: resolve(target) } }));
    const existing = await runProtectedR4Action(base);
    expect(existing.blocker).toContain('already exists');
    expect(readFileSync(join(target, 'ccon-r4-canary-test.txt'), 'utf8')).toBe('someone else');
  });

  it('never removes a file whose content is not the planned marker', async () => {
    const { target, events, base } = local('approve', 'on-failure');
    const planSha256 = await plannedSha(base);
    const marker = join(target, 'ccon-r4-canary-test.txt');
    // Someone else creates the marker after approval: the drift check refuses and leaves it.
    const outcome = await runProtectedR4Action({
      ...base, mode: 'execute', expectedPlanSha256: planSha256, ownerHelloPublicKeySha256: OWNER_SHA,
      approver: approver(events), ownerPresence: presence(events, 'sign', () => { writeFileSync(marker, 'not ours'); }),
    });
    expect(outcome.status).toBe('refused');
    expect(outcome.grantConsumed).toBe(false);
    expect(readFileSync(marker, 'utf8')).toBe('not ours');
  });
});
