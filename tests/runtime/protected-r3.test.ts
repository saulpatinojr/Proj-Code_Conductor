import { constants as cryptoConstants, createHash, generateKeyPairSync, sign as rsaSign, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Approver } from '../../packages/policy/src/approvals.js';
import { prepareExecutionAssignment } from '../../packages/runtime/src/assignment-intake.js';
import { sealOfflineToolchain } from '../../packages/runtime/src/offline-toolchain.js';
import { qualifyProtectedR3, runProtectedR3Assignment, type ProtectedR3Options } from '../../packages/runtime/src/protected-r3.js';
import { checkSandboxConfig, nodeWindowsSandboxHost, storedZip, WINDOWS_SANDBOX_BACKEND_ID, type WindowsHelloOwnerPresence, type WindowsSandboxHostOps } from '../../packages/runtime/src/windows-sandbox-backend.js';

// Integration and contract tests for the R3 protected path. The Windows Sandbox host, guest and
// the owner's Windows Hello key are MOCKED test doubles; no sandbox starts and no Hello prompt
// appears. They prove dispatch, binding, ordering and fail-closed behaviour, not guest isolation.

const HARNESS = resolve('tests/r3-harness');
const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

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

const BLOCKED_NETWORK = ['tcp4/80', 'tcp4/443', 'tcp4/22', 'tcp4/445', 'tcp4/3389', 'tcp6/443', 'udp-dns']
  .map((key) => `${key}=blocked:NetworkUnreachable`).concat('proxy=blocked:not-configured').join('; ');

interface World {
  events: string[];
  configs: string[];
  helloRequests: Array<{ snapshotSha256: string; bindingSha256: string; operation: string; offlineToolchainSha256?: string }>;
  approvals: Array<Record<string, string>>;
  runFiles: Array<Record<string, unknown>>;
  stagedToolchains: Array<Record<string, Buffer>>;
  started: number;
}

type HelloMode = 'sign' | 'cancel' | 'stranger';
interface GuestScript {
  writeResult?: boolean;
  stuck?: boolean;
  startThrows?: boolean;
  fastTimeout?: boolean;
  emit?: number;
  offlineToolchainVerified?: boolean;
  packageLockVerified?: boolean;
  offlineExitCode?: number;
}

function world(script: GuestScript = {}, hello: HelloMode = 'sign') {
  const w: World = { events: [], configs: [], helloRequests: [], approvals: [], runFiles: [], stagedToolchains: [], started: 0 };
  const executable = join(scratch('cc-r3-exe-'), 'WindowsSandbox.exe');
  writeFileSync(executable, 'mock windows sandbox executable');
  let running: number[] = [];
  let mockNow = Date.now();
  const host: WindowsSandboxHostOps = {
    ...nodeWindowsSandboxHost(),
    platform: () => 'win32',
    sandboxExecutable: () => executable,
    launcherSid: () => 'S-1-5-21-1000-2000-3000-1001',
    osRelease: () => '10.0.26100',
    architecture: () => 'arm64',
    hostName: () => 'MOCKHOST',
    sandboxProcessIds: () => [...running],
    terminate: () => { if (!script.stuck) running = []; },
    delay: (ms) => script.fastTimeout
      ? (mockNow += Math.max(ms, 10_000), Promise.resolve())
      : new Promise((done) => setTimeout(done, Math.min(ms, 2))),
    now: () => script.fastTimeout ? mockNow : Date.now(),
    startSandbox(_exe, configPath) {
      w.events.push('start');
      w.started += 1;
      if (script.startThrows) throw new Error('Windows Sandbox did not start.');
      const config = readFileSync(configPath, 'utf8');
      w.configs.push(config);
      const [input, output] = [...config.matchAll(/<HostFolder>([^<]+)<\/HostFolder>/g)].map((match) => match[1]!);
      const run = JSON.parse(readFileSync(join(input!, 'r3-run.json'), 'utf8')) as Record<string, unknown>;
      w.runFiles.push(run);
      writeFileSync(join(output!, 'output.bin'), Buffer.alloc(script.emit ?? 16, 'R'));
      if (script.writeResult !== false) {
        const blocked = { attempted: 3, blocked: true, detail: 'blocked' };
        const common = {
          runId: run.runId, hashVerified: true, observedSha256: sha256(readFileSync(join(input!, 'snapshot.zip'))),
          startedAt: '2026-12-21T00:00:00.000Z', endedAt: '2026-12-21T00:00:01.000Z', probeMode: run.probeMode, networkClaim: run.networkClaim,
          probes: { network: { attempted: 8, blocked: true, detail: BLOCKED_NETWORK }, hostShare: blocked, credentials: blocked },
          workloadRan: true, exitCode: 0, error: null,
        };
        if (run.label === 'R3-OFFLINE') {
          const toolchain = run.toolchain as Record<string, unknown>;
          const observedToolchain = {
            node: sha256(readFileSync(join(input!, 'node.zip'))),
            git: sha256(readFileSync(join(input!, 'git.zip'))),
            npmCache: sha256(readFileSync(join(input!, 'npm-cache.zip'))),
            packageLock: toolchain.packageLockSha256,
          };
          w.stagedToolchains.push({
            node: readFileSync(join(input!, 'node.zip')),
            git: readFileSync(join(input!, 'git.zip')),
            npmCache: readFileSync(join(input!, 'npm-cache.zip')),
          });
          writeFileSync(join(output!, 'result.json'), JSON.stringify({
            ...common, label: 'R3-OFFLINE', operation: run.operation, observedToolchain,
            toolchainVerified: script.offlineToolchainVerified !== false,
            packageLockVerified: script.packageLockVerified !== false,
            steps: [
              { name: 'npm-ci-offline', exitCode: 0, timedOut: false, milliseconds: 25 },
              { name: run.operation === 'build' ? 'npm-run-build' : 'npm-test', exitCode: script.offlineExitCode ?? 0, timedOut: false, milliseconds: 50 },
            ],
            logBytes: 128, logTruncated: false, exitCode: script.offlineExitCode ?? 0,
          }));
        } else {
          writeFileSync(join(output!, 'result.json'), JSON.stringify({ ...common, label: 'SYNTHETIC' }));
        }
      }
      running = [4242, 4243];
      return 4242;
    },
  };
  const ownerPresence: WindowsHelloOwnerPresence = {
    publicKey: () => OWNER_BLOB,
    async sign(request) {
      w.events.push('hello');
      w.helloRequests.push({
        snapshotSha256: request.snapshotSha256, bindingSha256: request.bindingSha256, operation: request.operation,
        ...(request.offlineToolchain ? { offlineToolchainSha256: sha256(JSON.stringify(request.offlineToolchain)) } : {}),
      });
      if (hello === 'cancel') return undefined;
      return rsaSign('sha256', request.challenge, { key: hello === 'stranger' ? STRANGER.privateKey : OWNER.privateKey, padding: cryptoConstants.RSA_PKCS1_PADDING });
    },
  };
  const approver = (approved = true, during?: () => void): Approver => ({
    decide: async (requests) => {
      w.events.push('approve');
      for (const request of requests) w.approvals.push({ ...request.bindings });
      during?.();
      return { approved, approver: 'test-owner' };
    },
  });
  return { w, host, ownerPresence, approver };
}

function reviewedAssignment() {
  const root = scratch('cc-r3-repo-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = (message: string) => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  git('init', '-q');
  writeFileSync(join(root, 'readme.txt'), 'base\n');
  git('add', '.'); commit('base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'canary.json'), JSON.stringify({ kind: 'synthetic-canary', emitBytes: 16, sleepMilliseconds: 0, exitCode: 0 }));
  git('add', '.'); commit('canary');
  const source = git('rev-parse', 'HEAD');
  const evidence = scratch('cc-r3-evidence-');
  const manifest = join(evidence, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({
    runId: 'old', task: { id: 'old', objective: 'Earlier run', acceptanceCriteria: [], constraints: [], risk: 'R3', createdAt: '2026-01-01T00:00:00Z' },
    assignments: [], results: [], gates: [],
  }));
  const input = {
    objective: 'Run the offline synthetic canary on the reviewed snapshot', acceptanceCriteria: ['The guest imports the exact snapshot'],
    constraints: ['No network, credentials or cloud targets'], risk: 'R3', provenance: { manifest }, source: { repository: root, base, commit: source },
  };
  const file = join(evidence, 'assignment.json');
  writeFileSync(file, JSON.stringify(input));
  return { root, file, input, review: prepareExecutionAssignment(file).sha256 };
}

/** A copy of the harness whose template and pin are changed by `mutate`, so only that difference matters. */
function harnessWithTemplate(mutate: (template: string) => string): string {
  const root = scratch('cc-r3-harness-');
  for (const name of ['R3GuestRunner.ps1', 'R3HelloApproval.psm1', 'r3-harness.config.json', 'r3-sandbox.wsb.template']) copyFileSync(join(HARNESS, name), join(root, name));
  const template = mutate(readFileSync(join(root, 'r3-sandbox.wsb.template'), 'utf8'));
  writeFileSync(join(root, 'r3-sandbox.wsb.template'), template);
  const config = JSON.parse(readFileSync(join(root, 'r3-harness.config.json'), 'utf8')) as { realMode: { windowsSandbox: { templateSha256: string } } };
  config.realMode.windowsSandbox.templateSha256 = sha256(template);
  writeFileSync(join(root, 'r3-harness.config.json'), JSON.stringify(config));
  return root;
}

function reviewedOfflineAssignment() {
  const root = scratch('cc-r3-offline-repo-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = (message: string) => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
  git('init', '-q');
  writeFileSync(join(root, 'readme.txt'), 'base\n');
  git('add', '.'); commit('base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'r3-offline-fixture', version: '1.0.0', scripts: { build: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' } }));
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ name: 'r3-offline-fixture', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'r3-offline-fixture', version: '1.0.0' } } }));
  git('add', '.'); commit('offline fixture');
  const source = git('rev-parse', 'HEAD');
  const evidence = scratch('cc-r3-offline-evidence-');
  const manifest = join(evidence, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({
    runId: 'old', task: { id: 'old', objective: 'Earlier run', acceptanceCriteria: [], constraints: [], risk: 'R3', createdAt: '2026-01-01T00:00:00Z' },
    assignments: [], results: [], gates: [],
  }));
  const input = {
    objective: 'Run the fixed offline build or test on the reviewed snapshot',
    acceptanceCriteria: ['The guest verifies the committed lockfile and runs only the approved npm script'],
    constraints: ['No guest network, credentials or cloud targets'], risk: 'R3', provenance: { manifest },
    source: { repository: root, base, commit: source },
  };
  const file = join(evidence, 'assignment.json');
  writeFileSync(file, JSON.stringify(input));
  return { root, file, input, review: prepareExecutionAssignment(file).sha256 };
}

function offlineToolchainDirectory(): string {
  const root = scratch('cc-r3-toolchain-');
  const nodeFile = 'node-v22.16.0-win-arm64.zip';
  const gitFile = 'MinGit-2.48.1-arm64.zip';
  const nodeZip = storedZip([{ path: 'node-v22.16.0-win-arm64/node.exe', bytes: Buffer.from('mock node') }]);
  const gitZip = storedZip([{ path: 'cmd/git.exe', bytes: Buffer.from('mock git') }]);
  writeFileSync(join(root, nodeFile), nodeZip);
  writeFileSync(join(root, gitFile), gitZip);
  const cache = join(root, 'npm-cache', '_cacache', 'index-v5');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'fixture'), 'lockfile-derived package cache');
  writeFileSync(join(root, 'toolchain.json'), JSON.stringify({
    version: 1,
    node: { version: '22.16.0', file: nodeFile, sha256: sha256(nodeZip) },
    git: { version: '2.48.1', file: gitFile, sha256: sha256(gitZip) },
  }));
  return root;
}

async function setup(options: { script?: GuestScript; hello?: HelloMode; harnessRoot?: string; operation?: string; assignment?: ReturnType<typeof reviewedAssignment> | ReturnType<typeof reviewedOfflineAssignment>; offlineToolchainDir?: string } = {}) {
  const env = world(options.script, options.hello);
  const windowsSandbox = { harnessRoot: options.harnessRoot ?? HARNESS, ownerHelloPublicKeySha256: OWNER_SHA, host: env.host, ownerPresence: env.ownerPresence, pollMs: 1, startupGraceMs: 200, disposalTimeoutMs: 50 };
  const qualified = await qualifyProtectedR3(windowsSandbox);
  const assignment = options.assignment ?? reviewedAssignment();
  const run = (overrides: Partial<ProtectedR3Options> = {}) => runProtectedR3Assignment({
    assignmentFile: assignment.file, reviewSha256: assignment.review, operation: options.operation ?? 'synthetic-canary',
    limits: { timeoutMs: options.operation === 'build' || options.operation === 'test' ? 180_000 : 20_000, maxOutputBytes: 4096 }, trustedRunnerProfileSha256: qualified.runnerProfile.sha256,
    windowsSandbox, approver: env.approver(), ...(options.offlineToolchainDir ? { offlineToolchainDir: options.offlineToolchainDir } : {}), ...overrides,
  });
  return { ...env, assignment, qualified, run };
}

describe('R3 protected path dispatches to Windows Sandbox (mocked host and guest)', () => {
  it('runs the reviewed snapshot in a network-disabled guest only after owner approval and a fresh Hello signature', async () => {
    const s = await setup();
    expect(s.qualified.problems).toEqual([]);
    const outcome = await s.run();
    expect(outcome).toMatchObject({ status: 'completed', launched: true, grantConsumed: true, backendId: WINDOWS_SANDBOX_BACKEND_ID, operation: 'synthetic-canary' });
    expect(outcome.cleanup).toEqual({ snapshotRemoved: true, ledgerRemoved: true, workRootRemoved: true });
    expect(s.w.events).toEqual(['approve', 'hello', 'start']);

    // The grant binds the exact launch, and the Hello signature binds the same approved snapshot.
    expect(s.w.approvals[0]).toMatchObject({
      launchBinding: outcome.bindingSha256, reviewedAssignment: s.assignment.review, runnerProfileSha256: s.qualified.runnerProfile.sha256,
      'launch.operation': 'synthetic-canary', 'launch.snapshotSha256': outcome.snapshotSha256, 'launch.timeoutMs': '20000', 'launch.maxOutputBytes': '4096',
    });
    expect(s.w.helloRequests).toEqual([expect.objectContaining({ snapshotSha256: outcome.snapshotSha256, operation: 'synthetic-canary' })]);
    expect(outcome.sandbox).toMatchObject({ attributed: true, guestDisposed: true, stagingRemoved: true, ownerPresence: { verified: true, helloPublicKeySha256: OWNER_SHA } });

    // The guest gets networking disabled and only the per-run read-only input and writable output folders.
    const config = s.w.configs[0]!;
    const folders = [...config.matchAll(/<HostFolder>([^<]+)<\/HostFolder>/g)].map((match) => match[1]!);
    expect(folders).toHaveLength(2);
    expect(checkSandboxConfig(config, { input: folders[0]!, output: folders[1]! })).toEqual({ noNetwork: true, onlyApprovedFolders: true, noHostControl: true, problems: [] });
    expect(config).toMatch(/<Networking>Disable<\/Networking>/);
    expect(folders.every((folder) => !existsSync(folder))).toBe(true);
  });

  it.each(['gate-run', 'terraform-apply', 'r4-production', 'live-cloud', '', '__proto__', 'constructor', 'toString'])('refuses operation %j before qualification, approval or launch', async (operation) => {
    const s = await setup();
    const outcome = await s.run({ operation });
    expect(outcome).toMatchObject({ status: 'refused', launched: false, grantConsumed: false });
    expect(outcome.blocker).toMatch(/not available on the R3 protected path/);
    expect(s.w.events).toEqual([]);
  });
});

describe('R3 protected path fails closed before any launch', () => {
  it('refuses a stale review: the assignment changed after review', async () => {
    const s = await setup();
    writeFileSync(s.assignment.file, JSON.stringify({ ...s.assignment.input, objective: 'Something else' }));
    const outcome = await s.run();
    expect(outcome).toMatchObject({ status: 'refused', launched: false });
    expect(outcome.blocker).toMatch(/changed since review/);
    expect(s.w.events).toEqual([]);
  });

  it('blocks without consuming the grant when the reviewed inputs change while the owner is deciding', async () => {
    const s = await setup();
    const outcome = await s.run({ approver: s.approver(true, () => writeFileSync(s.assignment.file, JSON.stringify({ ...s.assignment.input, constraints: ['changed'] }))) });
    expect(outcome).toMatchObject({ status: 'blocked', launched: false, grantConsumed: false });
    expect(outcome.blocker).toMatch(/drifted/);
    expect(s.w.events).toEqual(['approve']);
  });

  it('refuses an unknown runner profile that the owner did not record', async () => {
    const s = await setup();
    const outcome = await s.run({ trustedRunnerProfileSha256: 'f'.repeat(64) });
    expect(outcome).toMatchObject({ status: 'refused', launched: false });
    expect(outcome.blocker).toMatch(/unknown and not trusted/);
    expect(s.w.events).toEqual([]);
  });

  it('refuses a network-enabled template even when its pin matches', async () => {
    const s = await setup({ harnessRoot: harnessWithTemplate((template) => template.replace('<Networking>Disable</Networking>', '<Networking>Enable</Networking>')) });
    expect(s.qualified.problems).toContain('noGuestNetwork was not observed');
    const outcome = await s.run();
    expect(outcome).toMatchObject({ status: 'refused', launched: false });
    expect(outcome.blocker).toMatch(/not qualified.*noGuestNetwork/);
    expect(s.w.events).toEqual([]);
  });

  it('refuses an extra mapped folder in the template', async () => {
    const s = await setup({ harnessRoot: harnessWithTemplate((template) => template.replace('</MappedFolders>', '<MappedFolder><HostFolder>C:\\Users</HostFolder><SandboxFolder>C:\\host</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder></MappedFolders>')) });
    expect(s.qualified.problems).toContain('noSharedMounts was not observed');
    expect((await s.run()).status).toBe('refused');
    expect(s.w.events).toEqual([]);
  });

  it.each([
    ['denied', (s: Awaited<ReturnType<typeof setup>>) => s.approver(false)],
    ['missing', () => undefined],
  ] as const)('starts nothing when owner approval is %s', async (_name, approver) => {
    const s = await setup();
    const outcome = await s.run({ approver: approver(s) });
    expect(outcome).toMatchObject({ status: 'refused', launched: false, grantConsumed: false });
    expect(outcome.blocker).toMatch(/did not approve/);
    expect(s.w.events).not.toContain('hello');
    expect(s.w.started).toBe(0);
  });

  it('refuses invalid limits before approval', async () => {
    const s = await setup();
    for (const limits of [{ timeoutMs: 0, maxOutputBytes: 1 }, { timeoutMs: 600_001, maxOutputBytes: 1 }, { timeoutMs: 1000, maxOutputBytes: 1_048_577 }, { timeoutMs: Number.NaN, maxOutputBytes: 1 }]) {
      expect((await s.run({ limits })).status).toBe('refused');
    }
    expect(s.w.events).toEqual([]);
  });

  it.each(['cancel', 'stranger'] as const)('never starts the guest when the owner Hello step is %s, and the grant is spent', async (hello) => {
    const s = await setup({ hello });
    const outcome = await s.run();
    expect(outcome).toMatchObject({ status: 'ambiguous', grantConsumed: true });
    expect(s.w.events).toEqual(['approve', 'hello']);
    expect(outcome.sandbox).toMatchObject({ guestStarted: false, ownerPresence: { verified: false } });
    expect(outcome.cleanup.snapshotRemoved).toBe(true);
  });
});

describe('R3 protected path after launch stays fail-closed', () => {
  it('stops at the backend deadline, confirms disposal, removes staging and does not attribute the result', async () => {
    const s = await setup({ script: { writeResult: false } });
    const outcome = await s.run({ limits: { timeoutMs: 5_600, maxOutputBytes: 4096 } });
    expect(outcome).toMatchObject({ status: 'ambiguous', launched: true, grantConsumed: true });
    expect(outcome.sandbox).toMatchObject({ stopReason: 'timeout', guestDisposed: true, stagingRemoved: true, attributed: false });
    expect(outcome.cleanup).toEqual({ snapshotRemoved: true, ledgerRemoved: true, workRootRemoved: true });
  });

  it('treats a host start error as unattributed and still cleans up', async () => {
    const s = await setup({ script: { startThrows: true } });
    const outcome = await s.run();
    expect(outcome.status).toBe('ambiguous');
    expect(outcome.sandbox).toMatchObject({ stopReason: 'host-error', guestDisposed: true, stagingRemoved: true, attributed: false });
  });

  it('reports ambiguous and leaves output unread when disposal cannot be confirmed', async () => {
    const s = await setup({ script: { stuck: true } });
    const outcome = await s.run();
    expect(outcome).toMatchObject({ status: 'ambiguous', launch: { audit: { guestDisposed: false } } });
    expect(outcome.sandbox!.problems.join(' ')).toMatch(/disposal was not confirmed/);
  });

  it('never reuses a spent grant: a second run needs a fresh owner approval and Hello signature', async () => {
    const s = await setup();
    expect((await s.run()).status).toBe('completed');
    expect((await s.run()).status).toBe('completed');
    expect(s.w.events).toEqual(['approve', 'hello', 'start', 'approve', 'hello', 'start']);
  });
});

describe('R3 fixed offline build and test operations', () => {
  it.each(['build', 'test'] as const)('binds and dispatches only the fixed %s workload with verified offline inputs', async (operation) => {
    const assignment = reviewedOfflineAssignment();
    const toolchainDir = offlineToolchainDirectory();
    const expected = sealOfflineToolchain(toolchainDir, sha256(readFileSync(join(assignment.root, 'package-lock.json'))));
    const s = await setup({ operation, assignment, offlineToolchainDir: toolchainDir });
    const outcome = await s.run();

    expect(outcome, JSON.stringify({ blocker: outcome.blocker, sandbox: outcome.sandbox, launch: outcome.launch })).toMatchObject({
      status: 'completed', launched: true, grantConsumed: true, operation,
      offlineToolchain: expected.binding, cleanup: { snapshotRemoved: true, ledgerRemoved: true, workRootRemoved: true },
      sandbox: { attributed: true, guestDisposed: true, stagingRemoved: true, guest: { offline: { operation, toolchainVerified: true, packageLockVerified: true } } },
    });
    expect(s.w.events).toEqual(['approve', 'hello', 'start']);
    expect(s.w.runFiles[0]).toMatchObject({ label: 'R3-OFFLINE', operation, toolchain: { packageLockSha256: expected.binding.packageLockSha256 } });
    expect(s.w.approvals[0]).toMatchObject({
      'launch.operation': operation,
      'launch.nodeZip': `${expected.binding.node.file} ${expected.binding.node.sha256}`,
      'launch.gitZip': `${expected.binding.git.file} ${expected.binding.git.sha256}`,
      'launch.npmCacheSha256': expected.binding.npmCacheSha256,
      'launch.packageLockSha256': expected.binding.packageLockSha256,
    });
    expect(s.w.helloRequests[0]).toMatchObject({ operation, snapshotSha256: outcome.snapshotSha256, offlineToolchainSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(s.w.stagedToolchains[0]).toMatchObject({
      node: expected.nodeZip, git: expected.gitZip, npmCache: expected.npmCacheArchive,
    });
    expect(s.w.configs[0]).toContain('<Networking>Disable</Networking>');
    expect([...s.w.configs[0]!.matchAll(/<HostFolder>([^<]+)<\/HostFolder>/g)]).toHaveLength(2);
  });

  it('refuses an offline archive whose bytes do not match the owner manifest before approval', async () => {
    const assignment = reviewedOfflineAssignment();
    const toolchainDir = offlineToolchainDirectory();
    writeFileSync(join(toolchainDir, 'node-v22.16.0-win-arm64.zip'), 'tampered');
    const s = await setup({ operation: 'build', assignment, offlineToolchainDir: toolchainDir });
    const outcome = await s.run();
    expect(outcome).toMatchObject({ status: 'refused', launched: false, grantConsumed: false });
    expect(outcome.blocker).toMatch(/does not match its recorded official SHA-256/);
    expect(s.w.events).toEqual([]);
  });

  it('does not attribute guest output when the cache or committed-lock verification disagrees', async () => {
    for (const script of [{ offlineToolchainVerified: false }, { packageLockVerified: false }]) {
      const assignment = reviewedOfflineAssignment();
      const s = await setup({ operation: 'test', assignment, offlineToolchainDir: offlineToolchainDirectory(), script });
      const outcome = await s.run();
      expect(outcome.status).toBe('ambiguous');
      expect(outcome.grantConsumed).toBe(true);
      expect(outcome.sandbox?.attributed).toBe(false);
      expect(outcome.sandbox?.stagingRemoved).toBe(true);
    }
  });

  it('fails the launch when the guest exceeds the output cap and still cleans all staging', async () => {
    const assignment = reviewedOfflineAssignment();
    const s = await setup({ operation: 'build', assignment, offlineToolchainDir: offlineToolchainDirectory(), script: { emit: 4097 } });
    const outcome = await s.run();
    expect(outcome.status).toBe('ambiguous');
    expect(outcome.sandbox).toMatchObject({ stopReason: 'output-cap', guestDisposed: true, stagingRemoved: true, attributed: false });
    expect(outcome.cleanup).toEqual({ snapshotRemoved: true, ledgerRemoved: true, workRootRemoved: true });
  });

  it('times out a guest that never returns a result and confirms disposal before cleanup', async () => {
    const assignment = reviewedOfflineAssignment();
    const s = await setup({ operation: 'test', assignment, offlineToolchainDir: offlineToolchainDirectory(), script: { writeResult: false, fastTimeout: true } });
    const outcome = await s.run({ limits: { timeoutMs: 126_000, maxOutputBytes: 4096 } });
    expect(outcome.status).toBe('ambiguous');
    expect(outcome.sandbox).toMatchObject({ stopReason: 'timeout', guestDisposed: true, stagingRemoved: true, attributed: false });
    expect(outcome.cleanup).toEqual({ snapshotRemoved: true, ledgerRemoved: true, workRootRemoved: true });
  });
});
