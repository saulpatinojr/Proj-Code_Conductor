import { constants as cryptoConstants, createHash, createHmac, generateKeyPairSync, sign as rsaSign, timingSafeEqual, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProtectedApprovalGate, type ProtectedLedgerIntegrity } from '../../packages/policy/src/index.js';
import type { Approver } from '../../packages/policy/src/approvals.js';
import {
  launchApprovalContext, launchProtectedRun, PROTECTED_OPERATIONS, qualificationProblems, qualificationSha256, runnerProfileFor,
  stageCommittedSnapshot, type GuestLaunchRequest, type ProtectedLaunchBinding, type SealedSnapshot,
} from '../../packages/runtime/src/protected-launch.js';
import {
  checkSandboxConfig, crc32, GUEST_LOGON_COMMAND, helloChallenge, nodeWindowsSandboxHost, ownerPresenceBindingSha256, renderSandboxConfig, rsaPublicKeyFromBcryptBlob, sealedSnapshotArchive,
  WINDOWS_SANDBOX_BACKEND_ID, WINDOWS_SANDBOX_FINDINGS, windowsSandboxBackend, windowsSandboxPinsFromHarness,
  type OwnerPresenceRequest, type WindowsHelloOwnerPresence, type WindowsSandboxHostOps,
} from '../../packages/runtime/src/windows-sandbox-backend.js';

// The Windows Sandbox host and guest here are MOCKED test doubles, except in the Windows-only
// read-only qualification test. These tests prove staging, ordering, the kill rule and
// fail-closed results; they are not evidence of guest isolation. No test starts a real sandbox.
// The owner's Windows Hello key is replaced by a test RSA key; no Hello prompt is ever shown.

const HARNESS = resolve('tests/r3-harness');
const { pins, workload } = windowsSandboxPinsFromHarness(HARNESS);
const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** A BCRYPT RSAPUBLICBLOB, the format the harness enrolls from Windows Hello. */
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

type HelloMode = 'sign' | 'cancel' | 'throw' | 'stranger' | 'other-binding' | 'late' | 'wait-for-abort';
/** Test double for the owner's Hello key; `sign` stands in for the owner completing the prompt. */
function helloOwner(events: string[] = [], mode: HelloMode = 'sign', clock?: { offset: number }) {
  const requests: OwnerPresenceRequest[] = [];
  const presence: WindowsHelloOwnerPresence = {
    publicKey: () => OWNER_BLOB,
    async sign(request, signal) {
      events.push('hello');
      requests.push(request);
      const signWith = (key: KeyObject, bytes: Buffer): Buffer => rsaSign('sha256', bytes, { key, padding: cryptoConstants.RSA_PKCS1_PADDING });
      switch (mode) {
        case 'cancel': return undefined;
        case 'throw': throw new Error('Hello unavailable');
        case 'stranger': return signWith(STRANGER.privateKey, request.challenge);
        case 'other-binding': return signWith(OWNER.privateKey, Buffer.from(request.challenge.toString('ascii').replace(request.bindingSha256, 'f'.repeat(64)), 'ascii'));
        case 'late': clock!.offset += 10 * 60_000; return signWith(OWNER.privateKey, request.challenge);
        case 'wait-for-abort': await new Promise((done) => signal.addEventListener('abort', done, { once: true })); return undefined;
        default: return signWith(OWNER.privateKey, request.challenge);
      }
    },
  };
  return { presence, requests };
}

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* staged files are read-only on some hosts */ }
  }
});
function scratch(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(root);
  return root;
}

interface GuestScript {
  /** Bytes the guest appends to output.bin. */
  emit?: number;
  writeResult?: boolean;
  observedSha256?: string;
  probes?: Partial<Record<'network' | 'hostShare' | 'credentials', { attempted: number; blocked: boolean; detail: string }>>;
  exitCode?: number;
  /** Sandbox processes that ignore termination, so disposal is never confirmed. */
  stuck?: boolean;
  /** The WindowsSandbox.exe launcher exits at once, leaving only the guest's other processes. */
  launcherExits?: boolean;
}

const BLOCKED_NETWORK = ['tcp4/80', 'tcp4/443', 'tcp4/22', 'tcp4/445', 'tcp4/3389', 'tcp6/443', 'udp-dns']
  .map((key) => `${key}=blocked:NetworkUnreachable`).concat('proxy=blocked:not-configured').join('; ');

function fakeHost(script: GuestScript = {}, overrides: Partial<WindowsSandboxHostOps> = {}) {
  const exeDir = scratch('cc-wsb-exe-');
  const executable = join(exeDir, 'WindowsSandbox.exe');
  writeFileSync(executable, 'mock windows sandbox executable');
  const events: string[] = [];
  const state = { running: [] as number[], terminated: [] as number[], started: 0, configs: [] as string[] };
  const real = nodeWindowsSandboxHost();
  const host: WindowsSandboxHostOps = {
    ...real,
    platform: () => 'win32',
    sandboxExecutable: () => executable,
    launcherSid: () => 'S-1-5-21-1000-2000-3000-1001',
    osRelease: () => '10.0.26100',
    architecture: () => 'arm64',
    hostName: () => 'MOCKHOST',
    sandboxProcessIds: () => [...state.running],
    terminate: (pids) => { state.terminated.push(...pids); if (!script.stuck) state.running = []; },
    delay: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 2))),
    startSandbox(exe, configPath) {
      events.push('start');
      state.started += 1;
      expect(exe).toBe(executable);
      const config = readFileSync(configPath, 'utf8');
      state.configs.push(config);
      const [input, output] = [...config.matchAll(/<HostFolder>([^<]+)<\/HostFolder>/g)].map((match) => match[1]!);
      const run = JSON.parse(readFileSync(join(input!, 'r3-run.json'), 'utf8')) as Record<string, unknown>;
      const archive = readFileSync(join(input!, 'snapshot.zip'));
      writeFileSync(join(output!, 'output.bin'), Buffer.alloc(script.emit ?? 32, 'R'));
      if (script.writeResult !== false) {
        const blocked = { attempted: 3, blocked: true, detail: 'blocked' };
        writeFileSync(join(output!, 'result.json'), JSON.stringify({
          label: 'SYNTHETIC', runId: run.runId, hashVerified: true, observedSha256: script.observedSha256 ?? sha256(archive),
          startedAt: '2026-12-21T00:00:00.000Z', endedAt: '2026-12-21T00:00:01.000Z',
          probeMode: run.probeMode, networkClaim: run.networkClaim,
          probes: { network: { attempted: 8, blocked: true, detail: BLOCKED_NETWORK }, hostShare: blocked, credentials: blocked, ...script.probes },
          workloadRan: true, exitCode: script.exitCode ?? 0, error: null,
        }));
      }
      state.running = script.launcherExits ? [4243] : [4242, 4243];
      return 4242;
    },
    ...overrides,
  };
  return { host, events, state, executable };
}

const backendFor = (host: WindowsSandboxHostOps, presence: WindowsHelloOwnerPresence = helloOwner().presence) => windowsSandboxBackend({
  harnessRoot: HARNESS, pins, workload, workRoot: scratch('cc-wsb-work-'), host, pollMs: 1, startupGraceMs: 200, disposalTimeoutMs: 50,
  ownerHelloPublicKeySha256: OWNER_SHA, ownerPresence: presence,
});

const approve: Approver = { decide: async () => ({ approved: true, approver: 'test-principal' }) };
const ledgerIntegrity: ProtectedLedgerIntegrity = {
  authenticate: (payload) => createHmac('sha256', 'inert-test-principal').update(payload).digest('hex'),
  verify: (payload, authentication) => {
    const expected = Buffer.from(createHmac('sha256', 'inert-test-principal').update(payload).digest('hex'));
    const supplied = Buffer.from(authentication);
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
  },
};

function canaryRepository() {
  const root = scratch('cc-wsb-repo-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = (message: string) => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  git('init', '-q');
  writeFileSync(join(root, 'readme.txt'), 'base\n');
  git('add', '.'); commit('base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'canary.json'), JSON.stringify({ kind: 'synthetic-canary', emitBytes: 32, sleepMilliseconds: 0, exitCode: 0 }));
  git('add', '.'); commit('canary');
  const source = git('rev-parse', 'HEAD');
  return { root, base, baseTree: git('rev-parse', `${base}^{tree}`), source, sourceTree: git('rev-parse', `${source}^{tree}`) };
}

async function protectedLaunch(script: GuestScript = {}, limits = { timeoutMs: 20_000, maxOutputBytes: 4096 }, hello: HelloMode = 'sign') {
  const fake = fakeHost(script);
  const owner = helloOwner(fake.events, hello);
  const backend = backendFor(fake.host, owner.presence);
  const qualifyOnce = backend.qualify.bind(backend);
  backend.qualify = () => { fake.events.push('qualify'); return qualifyOnce(); };
  const qualification = await qualifyOnce();
  const repo = canaryRepository();
  const snapshot = stageCommittedSnapshot(repo.root, repo.source, repo.sourceTree, scratch('cc-wsb-stage-'));
  const profile = runnerProfileFor(qualification);
  const binding: ProtectedLaunchBinding = {
    version: 1, runId: 'RUN-1', taskId: 'TASK-1', assignmentId: 'A-1', repository: repo.root,
    base: repo.base, baseTree: repo.baseTree, source: repo.source, sourceTree: repo.sourceTree,
    reviewedAssignmentSha256: 'd'.repeat(64), snapshotSha256: snapshot.sha256,
    operation: { id: 'synthetic-canary', argv: [...PROTECTED_OPERATIONS['synthetic-canary']!] },
    policySha256: 'c'.repeat(64), imageSha256: qualification.imageSha256!, toolchainSha256: qualification.toolchainSha256!,
    runnerProfile: profile, limits,
  };
  const gate = new ProtectedApprovalGate({
    ledgerRoot: scratch('cc-wsb-ledger-'), approver: approve, ledgerIntegrity,
    isRunnerProfileTrusted: (candidate) => candidate.id === profile.id && candidate.sha256 === profile.sha256 && candidate.identitySha256 === profile.identitySha256,
  });
  const issued = await gate.issue(launchApprovalContext(binding));
  const consume = gate.consume.bind(gate);
  gate.consume = (...args: Parameters<typeof gate.consume>) => { fake.events.push('consume'); return consume(...args); };
  const current = { reviewedAssignmentSha256: binding.reviewedAssignmentSha256, policySha256: binding.policySha256, baseTree: repo.baseTree, sourceTree: repo.sourceTree };
  const run = () => launchProtectedRun({ gate, backend, approvalId: issued.approvalId ?? '', binding, snapshotRoot: snapshot.root, recheck: () => current });
  return { ...fake, backend, binding, owner, run };
}

describe('Windows Sandbox backend qualification (mocked host observations)', () => {
  it('reports observed host evidence for every control with a stable runner profile digest', async () => {
    const backend = backendFor(fakeHost().host);
    const first = await backend.qualify();
    const second = await backend.qualify();
    expect(first.backendId).toBe(WINDOWS_SANDBOX_BACKEND_ID);
    expect(first.evidence).toBe('observed');
    expect(qualificationProblems(first)).toEqual([]);
    expect(qualificationSha256(second)).toBe(qualificationSha256(first));
    expect(first.identitySha256).toBe(sha256('windows-sid:S-1-5-21-1000-2000-3000-1001'));
    expect(first.findings.join(' ')).toMatch(/not dedicated-host isolation/);
  });

  it.each([
    ['a non-Windows host', { platform: () => 'linux' }, /needs a Windows host/],
    ['a missing WindowsSandbox.exe', { sandboxExecutable: () => join(tmpdir(), 'cc-no-such-dir', 'WindowsSandbox.exe') }, /not installed/],
    ['another running sandbox', { sandboxProcessIds: () => [77] }, /already running/],
    ['an unobservable launcher identity', { launcherSid: () => undefined }, /identity/],
    ['a failing process listing', { sandboxProcessIds: () => { throw new Error('tasklist denied'); } }, /tasklist denied/],
  ] as const)('never qualifies on %s', async (_name, override, finding) => {
    const qualification = await backendFor(fakeHost({}, override as Partial<WindowsSandboxHostOps>).host).qualify();
    expect(qualification.evidence).toBe('unavailable');
    expect(qualificationProblems(qualification).length).toBeGreaterThan(0);
    expect(qualification.findings.join(' ')).toMatch(finding);
  });

  it('never qualifies when the template or guest runner differs from its pin', async () => {
    const host = fakeHost().host;
    const template = windowsSandboxBackend({ harnessRoot: HARNESS, pins: { ...pins, templateSha256: '0'.repeat(64) }, workRoot: scratch('cc-wsb-work-'), host, ownerHelloPublicKeySha256: OWNER_SHA, ownerPresence: helloOwner().presence });
    const runner = windowsSandboxBackend({ harnessRoot: HARNESS, pins: { ...pins, runnerSha256: '0'.repeat(64) }, workRoot: scratch('cc-wsb-work-'), host, ownerHelloPublicKeySha256: OWNER_SHA, ownerPresence: helloOwner().presence });
    expect((await template.qualify()).findings.join(' ')).toMatch(/r3-sandbox\.wsb\.template differs from its pin/);
    expect((await runner.qualify()).findings.join(' ')).toMatch(/R3GuestRunner\.ps1 differs from its pin/);
    expect((await template.qualify()).evidence).toBe('unavailable');
  });

  it.each([
    ['no enrolled owner Hello key', { publicKey: () => undefined }, /No owner Windows Hello key is enrolled/],
    ['an enrolled key that differs from the recorded fingerprint', { publicKey: () => bcryptBlob(STRANGER.publicKey) }, /does not match the independently recorded fingerprint/],
  ] as const)('never qualifies with %s', async (_name, override, finding) => {
    const qualification = await backendFor(fakeHost().host, { ...helloOwner().presence, ...override }).qualify();
    expect(qualification.evidence).toBe('unavailable');
    expect(qualification.findings.join(' ')).toMatch(finding);
  });

  it('binds the owner Hello key fingerprint into the runner profile', async () => {
    const host = fakeHost().host;
    const stranger = bcryptBlob(STRANGER.publicKey);
    const other = windowsSandboxBackend({ harnessRoot: HARNESS, pins, workRoot: scratch('cc-wsb-work-'), host, ownerHelloPublicKeySha256: sha256(stranger), ownerPresence: { ...helloOwner().presence, publicKey: () => stranger } });
    const mine = await backendFor(host).qualify();
    const theirs = await other.qualify();
    expect(theirs.evidence).toBe('observed');
    expect(theirs.toolchainSha256).not.toBe(mine.toolchainSha256);
    expect(qualificationSha256(theirs)).not.toBe(qualificationSha256(mine));
  });

  it('refuses to build without a recorded owner Hello fingerprint', () => {
    expect(() => windowsSandboxBackend({ harnessRoot: HARNESS, pins, workRoot: scratch('cc-wsb-work-'), host: fakeHost().host, ownerHelloPublicKeySha256: '' })).toThrow(/Hello key fingerprint/);
  });
});

describe('owner Windows Hello key handling', () => {
  it('reads host files from one opened handle: missing is undefined, a directory refuses', () => {
    const files = nodeWindowsSandboxHost();
    const dir = scratch('cc-wsb-read-');
    writeFileSync(join(dir, 'a.bin'), 'abcdef');
    expect(files.readFile(join(dir, 'missing.bin'), 16)).toBeUndefined();
    expect(files.readFile(join(dir, 'a.bin'), 16)?.toString()).toBe('abcdef');
    expect(files.readHead(join(dir, 'a.bin'), 3)?.toString()).toBe('abc');
    expect(() => files.readFile(join(dir, 'a.bin'), 3)).toThrow(/bounded regular file/);
    expect(() => files.readFile(dir, 16)).toThrow(/regular file/);
  });
  it('uses the harness challenge format', () => {
    expect(helloChallenge('a'.repeat(64), 'b'.repeat(64), 1_800_000_000).toString('ascii')).toBe(`r3-windows-hello-approval-v1|${'a'.repeat(64)}|${'b'.repeat(64)}|1800000000`);
    expect(() => helloChallenge('A'.repeat(64), 'b'.repeat(64), 1)).toThrow(/Invalid Hello approval challenge/);
  });

  it('reads the enrolled RSAPUBLICBLOB and refuses short or malformed keys', () => {
    expect(rsaPublicKeyFromBcryptBlob(OWNER_BLOB).asymmetricKeyDetails?.modulusLength).toBe(2048);
    const short = Buffer.alloc(24 + 3 + 128);
    short.writeUInt32LE(0x31415352, 0); short.writeUInt32LE(1024, 4); short.writeUInt32LE(3, 8); short.writeUInt32LE(128, 12);
    expect(() => rsaPublicKeyFromBcryptBlob(short)).toThrow(/at least 2048 bits/);
    expect(() => rsaPublicKeyFromBcryptBlob(OWNER_BLOB.subarray(0, OWNER_BLOB.length - 1))).toThrow(/malformed/);
    expect(() => rsaPublicKeyFromBcryptBlob(Buffer.alloc(64))).toThrow(/not an RSA public key blob/);
  });
});

describe('rendered Windows Sandbox configuration check', () => {
  const folders = { input: 'C:\\work\\run & 1\\in', output: 'C:\\work\\run & 1\\out' };
  const template = readFileSync(join(HARNESS, 'r3-sandbox.wsb.template'), 'utf8');

  it('accepts the pinned template rendered with the per-run folders', () => {
    const rendered = renderSandboxConfig(template, folders);
    expect(rendered).toContain('run &amp; 1');
    expect(checkSandboxConfig(rendered, folders)).toEqual({ noNetwork: true, onlyApprovedFolders: true, noHostControl: true, problems: [] });
  });

  it.each([
    ['networking enabled', (text: string) => text.replace('<Networking>Disable</Networking>', '<Networking>Enable</Networking>'), 'noNetwork'],
    ['a writable input folder', (text: string) => text.replace('<ReadOnly>true</ReadOnly>', '<ReadOnly>false</ReadOnly>'), 'onlyApprovedFolders'],
    ['an extra mapped folder', (text: string) => text.replace('</MappedFolders>', '<MappedFolder><HostFolder>C:\\Users</HostFolder><SandboxFolder>C:\\u</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder></MappedFolders>'), 'onlyApprovedFolders'],
    ['clipboard redirection', (text: string) => text.replace('<ClipboardRedirection>Disable</ClipboardRedirection>', '<ClipboardRedirection>Enable</ClipboardRedirection>'), 'noHostControl'],
    ['an unknown setting', (text: string) => text.replace('</Configuration>', '<Extra>1</Extra></Configuration>'), 'noHostControl'],
    ['a different logon command', (text: string) => text.replace(GUEST_LOGON_COMMAND, 'cmd.exe'), 'noHostControl'],
  ] as const)('fails closed on %s', (_name, mutate, control) => {
    const check = checkSandboxConfig(mutate(renderSandboxConfig(template, folders)), folders);
    expect(check[control]).toBe(false);
    expect(check.problems.length).toBeGreaterThan(0);
  });

  it.each([
    ['a comment', '<!-- x -->'],
    ['an attribute', '<Networking a="1">Disable</Networking>'],
    ['an unknown entity', '&ext;'],
  ])('refuses %s anywhere in the document', (_name, fragment) => {
    const check = checkSandboxConfig(renderSandboxConfig(template, folders).replace('<vGPU>', `${fragment}<vGPU>`), folders);
    expect(check).toMatchObject({ noNetwork: false, onlyApprovedFolders: false, noHostControl: false });
  });

  it('requires each placeholder exactly once', () => {
    expect(() => renderSandboxConfig(template.replace('__R3_OUTPUT__', '__R3_INPUT__'), folders)).toThrow(/exactly once/);
  });
});

describe('sealed snapshot archive', () => {
  const snapshot: SealedSnapshot = { sha256: 'e'.repeat(64), files: [
    { path: 'z/last.txt', mode: '100644', bytes: Buffer.from('last') },
    { path: 'canary.json', mode: '100644', bytes: Buffer.from('{"kind":"synthetic-canary"}') },
  ] };

  it('is a deterministic stored ZIP sorted by path with correct CRCs', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    const archive = sealedSnapshotArchive(snapshot);
    expect(sha256(sealedSnapshotArchive({ ...snapshot, files: [...snapshot.files].reverse() }))).toBe(sha256(archive));
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);
    expect(archive.subarray(30, 30 + 'canary.json'.length).toString()).toBe('canary.json');
    const end = archive.length - 22;
    expect(archive.readUInt32LE(end)).toBe(0x06054b50);
    expect(archive.readUInt16LE(end + 10)).toBe(2);
    expect(archive.readUInt32LE(14)).toBe(crc32(Buffer.from('{"kind":"synthetic-canary"}')));
  });
});

describe('Windows Sandbox backend through launchProtectedRun (mocked guest)', () => {
  it('starts the guest only after the grant is consumed and every recheck passed, then attributes the result', async () => {
    const h = await protectedLaunch();
    const result = await h.run();
    expect(result).toMatchObject({ status: 'completed', launched: true, grantConsumed: true });
    expect(h.events).toEqual(['qualify', 'consume', 'qualify', 'hello', 'start']);
    const report = h.backend.lastReport()!;
    expect(report).toMatchObject({ stopReason: 'completed', attributed: true, guestDisposed: true, stagingRemoved: true, problems: [] });
    expect(report.guest?.probes.network.blocked).toBe(true);
    expect(h.state.terminated).toContain(4242);
    const config = h.state.configs[0]!;
    expect(checkSandboxConfig(config, { input: /<HostFolder>([^<]+)/.exec(config)![1]!, output: [...config.matchAll(/<HostFolder>([^<]+)/g)][1]![1]! }).problems).toEqual([]);
    expect(sha256(config)).toBe(report.renderedConfigSha256);
    expect(result.audit.output?.text).toBe('R'.repeat(32));

    const replay = await h.run();
    expect(replay).toMatchObject({ status: 'blocked', launched: false });
    expect(h.state.started).toBe(1);
  });

  it('voids the run when any in-guest probe was not blocked (kill rule)', async () => {
    const h = await protectedLaunch({ probes: { hostShare: { attempted: 4, blocked: false, detail: 'reachable' } } });
    const result = await h.run();
    expect(result).toMatchObject({ status: 'ambiguous', grantConsumed: true });
    expect(result.blocker).toMatch(/did not confirm importing the approved snapshot/);
    expect(h.backend.lastReport()).toMatchObject({ attributed: false, guestDisposed: true });
    expect(h.backend.lastReport()!.problems.join(' ')).toMatch(/hostShare probe was not blocked/);
  });

  it('voids the run when a network socket code is not unreachable even if the guest says blocked', async () => {
    const h = await protectedLaunch({ probes: { network: { attempted: 8, blocked: true, detail: BLOCKED_NETWORK.replace('tcp4/443=blocked:NetworkUnreachable', 'tcp4/443=inconclusive:timeout') } } });
    expect((await h.run()).status).toBe('ambiguous');
    expect(h.backend.lastReport()!.problems.join(' ')).toMatch(/not unreachable: tcp4\/443/);
  });

  it('does not attribute a result whose in-guest hash differs from the staged archive', async () => {
    const h = await protectedLaunch({ observedSha256: 'f'.repeat(64) });
    expect((await h.run()).status).toBe('ambiguous');
    expect(h.backend.lastReport()!.problems.join(' ')).toMatch(/hash check did not match/);
  });

  it('stops the guest at the output cap and does not attribute the result', async () => {
    const h = await protectedLaunch({ emit: 5000, writeResult: false }, { timeoutMs: 20_000, maxOutputBytes: 4096 });
    const result = await h.run();
    expect(result.status).toBe('ambiguous');
    expect(h.backend.lastReport()).toMatchObject({ stopReason: 'output-cap', guestDisposed: true, attributed: false, outputBytes: 5000 });
    expect(h.state.terminated.length).toBeGreaterThan(0);
    expect(result.audit.output?.bytes).toBe(4097);
  });

  it('stops a guest at its own deadline and confirms disposal before the launch boundary times out', async () => {
    const h = await protectedLaunch({ writeResult: false }, { timeoutMs: 5_600, maxOutputBytes: 4096 });
    const result = await h.run();
    expect(result.status).toBe('ambiguous');
    expect(result.blocker).toMatch(/did not confirm importing the approved snapshot/);
    expect(result.audit).toMatchObject({ guestDisposed: true, descendantsStopped: true });
    expect(h.backend.lastReport()).toMatchObject({ stopReason: 'timeout', guestDisposed: true, stagingRemoved: true });
  });

  it('never targets the launcher process id after the launcher has exited', async () => {
    const h = await protectedLaunch({ launcherExits: true });
    expect((await h.run()).status).toBe('completed');
    expect(h.state.terminated).toEqual([4243]);
  });

  it('reports ambiguous and leaves output unread when disposal cannot be confirmed', async () => {
    const h = await protectedLaunch({ stuck: true });
    const result = await h.run();
    expect(result).toMatchObject({ status: 'ambiguous', grantConsumed: true, audit: { guestDisposed: false, descendantsStopped: false } });
    expect(result.blocker).toMatch(/disposal or descendant termination was not confirmed/);
    expect(h.backend.lastReport()!.problems.join(' ')).toMatch(/disposal was not confirmed/);
  });
});

describe('Windows Sandbox backend launch refusals (mocked host)', () => {
  const request = (overrides: Partial<GuestLaunchRequest> = {}): GuestLaunchRequest => ({
    launchId: 'launch-1', argv: [...PROTECTED_OPERATIONS['synthetic-canary']!], timeoutMs: 20_000, maxOutputBytes: 1024,
    signal: new AbortController().signal,
    snapshot: { sha256: 'e'.repeat(64), files: [{ path: 'canary.json', mode: '100644', bytes: Buffer.from('{}') }] },
    ...overrides,
  });

  it.each([
    ['an operation other than the fixed synthetic-canary, build and test', { argv: ['gate-run', 'npm', 'test'] }, /Only the fixed synthetic-canary, build and test operations can run/],
    ['a snapshot without canary.json', { snapshot: { sha256: 'e'.repeat(64), files: [] } }, /no bounded canary\.json/],
  ] as const)('refuses %s without starting a guest', async (_name, overrides, detail) => {
    const fake = fakeHost();
    const backend = backendFor(fake.host);
    const outcome = await backend.launch(request(overrides as Partial<GuestLaunchRequest>));
    expect(outcome.importedSnapshotSha256).toBe('');
    expect(fake.state.started).toBe(0);
    expect(backend.lastReport()).toMatchObject({ stopReason: 'refused', guestStarted: false });
    expect(backend.lastReport()!.detail).toMatch(detail);
  });

  it('refuses a runtime limit that leaves no time to dispose the guest', async () => {
    const fake = fakeHost();
    const backend = backendFor(fake.host);
    expect((await backend.launch(request({ timeoutMs: 5_000 }))).importedSnapshotSha256).toBe('');
    expect(fake.state.started).toBe(0);
    expect(backend.lastReport()!.detail).toMatch(/no time to stop and dispose/);
  });

  it('refuses without starting a guest when another sandbox appears before launch', async () => {
    const fake = fakeHost({}, { sandboxProcessIds: () => [99] });
    const backend = backendFor(fake.host);
    expect((await backend.launch(request())).importedSnapshotSha256).toBe('');
    expect(fake.state.started).toBe(0);
    expect(backend.lastReport()!.detail).toMatch(/already running/);
  });

  it('asks the owner to sign this exact launch and starts the guest only after the signature verifies', async () => {
    const fake = fakeHost();
    const owner = helloOwner(fake.events);
    const backend = backendFor(fake.host, owner.presence);
    const outcome = await backend.launch(request());
    expect(outcome.importedSnapshotSha256).toBe('e'.repeat(64));
    expect(fake.events).toEqual(['hello', 'start']);
    const asked = owner.requests[0]!;
    expect(asked).toMatchObject({ launchId: 'launch-1', snapshotSha256: 'e'.repeat(64), operation: 'synthetic-canary', timeoutMs: 20_000, maxOutputBytes: 1024 });
    expect(asked.bindingSha256).toBe(ownerPresenceBindingSha256({ ...asked, templateSha256: pins.templateSha256, runnerSha256: pins.runnerSha256, helloPublicKeySha256: OWNER_SHA }));
    expect(asked.challenge.toString('ascii')).toMatch(new RegExp(`^r3-windows-hello-approval-v1\\|[a-f0-9]{64}\\|${asked.bindingSha256}\\|${asked.expiresUnixSeconds}$`));
    expect(backend.lastReport()!.ownerPresence).toEqual({ bindingSha256: asked.bindingSha256, helloPublicKeySha256: OWNER_SHA, verified: true });
  });

  it('uses a fresh challenge for every launch', async () => {
    const fake = fakeHost();
    const owner = helloOwner(fake.events);
    const backend = backendFor(fake.host, owner.presence);
    await backend.launch(request());
    await backend.launch(request());
    expect(owner.requests).toHaveLength(2);
    expect(owner.requests[0]!.challenge.equals(owner.requests[1]!.challenge)).toBe(false);
  });

  it.each([
    ['the owner cancels the Hello prompt', 'cancel', /cancelled, failed or timed out/],
    ['Hello fails', 'throw', /cancelled, failed or timed out/],
    ['a key other than the enrolled owner key signs', 'stranger', /does not verify against the enrolled owner key/],
    ['the signature covers a different launch binding', 'other-binding', /does not verify against the enrolled owner key/],
    ['the signature arrives after the challenge expired', 'late', /expired/],
  ] as const)('starts nothing when %s', async (_name, mode, detail) => {
    const clock = { offset: 0 };
    const fake = fakeHost({}, { now: () => Date.now() + clock.offset });
    const owner = helloOwner(fake.events, mode, clock);
    const backend = backendFor(fake.host, owner.presence);
    const outcome = await backend.launch(request());
    expect(outcome).toMatchObject({ importedSnapshotSha256: '', guestDisposed: true });
    expect(fake.state.started).toBe(0);
    expect(fake.events).toEqual(['hello']);
    expect(backend.lastReport()).toMatchObject({ stopReason: 'refused', guestStarted: false, stagingRemoved: true, ownerPresence: { verified: false } });
    expect(backend.lastReport()!.detail).toMatch(detail);
  });

  it('starts nothing when the launch is cancelled while the owner is being asked', async () => {
    const fake = fakeHost();
    const backend = backendFor(fake.host, helloOwner(fake.events, 'wait-for-abort').presence);
    const controller = new AbortController();
    const pending = backend.launch(request({ signal: controller.signal }));
    await new Promise((done) => setTimeout(done, 10));
    controller.abort();
    expect((await pending).importedSnapshotSha256).toBe('');
    expect(fake.state.started).toBe(0);
    expect(backend.lastReport()).toMatchObject({ stopReason: 'aborted', guestStarted: false });
  });
});

describe('owner Windows Hello through launchProtectedRun (mocked guest)', () => {
  it('spends the grant but launches nothing when the owner declines Hello', async () => {
    const h = await protectedLaunch({}, undefined, 'cancel');
    const result = await h.run();
    expect(result).toMatchObject({ status: 'ambiguous', grantConsumed: true });
    expect(h.events).toEqual(['qualify', 'consume', 'qualify', 'hello']);
    expect(h.state.started).toBe(0);
    expect((await h.run()).status).toBe('blocked');
    expect(h.owner.requests).toHaveLength(1);
  });
});

// Windows only: observes this host read-only (file hashes, tasklist, whoami). It never starts
// a sandbox. Elsewhere it is skipped, and the skip is reported by name.
describe.skipIf(process.platform !== 'win32')('Windows Sandbox backend on a real Windows host (read-only qualification; skipped on non-Windows)', () => {
  it('qualifies from observed host evidence or reports exactly why it cannot', async () => {
    // The owner's recorded fingerprint when set; otherwise qualification reports why it is unavailable.
    const recorded = /^[a-f0-9]{64}$/.test(process.env.R3_CANARY_HELLO_SHA256 ?? '') ? process.env.R3_CANARY_HELLO_SHA256! : '0'.repeat(64);
    const backend = windowsSandboxBackend({ harnessRoot: HARNESS, pins, workload, workRoot: scratch('cc-wsb-real-'), ownerHelloPublicKeySha256: recorded });
    const qualification = await backend.qualify();
    if (qualification.evidence === 'observed') {
      expect(qualificationProblems(qualification)).toEqual([]);
      expect(qualificationSha256(await backend.qualify())).toBe(qualificationSha256(qualification));
    } else {
      expect(qualification.evidence).toBe('unavailable');
      expect(qualification.findings.length).toBeGreaterThan(WINDOWS_SANDBOX_FINDINGS.length);
    }
    expect(backend.lastReport()).toBeUndefined();
  });
});
