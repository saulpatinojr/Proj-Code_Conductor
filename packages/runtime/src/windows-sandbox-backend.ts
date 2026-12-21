import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { arch, hostname, release } from 'node:os';
import { join, resolve } from 'node:path';
import { redactSecrets } from '@code-conductor/git';
import { PROTECTED_OPERATIONS, type BackendQualification, type GuestLaunchOutcome, type GuestLaunchRequest, type IsolatedBackend, type SealedSnapshot } from './protected-launch.js';

/**
 * Windows Sandbox isolated backend for `launchProtectedRun` (D-SBX).
 *
 * It reuses the reviewed synthetic harness mechanics in `tests/r3-harness` unchanged: the
 * pinned `r3-sandbox.wsb.template` (networking, clipboard, printer, audio, video and vGPU off;
 * a per-run read-only input folder and a per-run writable output folder only), the pinned
 * `R3GuestRunner.ps1` with its in-guest hash check, negative probes and void-on-probe kill
 * rule, a host-side timeout and output cap, and disposal of every `WindowsSandbox*` process.
 *
 * Qualification comes from what this host shows: the platform, the Windows Sandbox
 * executable bytes, the pinned template and runner bytes, the rendered configuration checked
 * element by element, no other sandbox running, and the launcher's Windows SID. Per launch,
 * the guest's own probe evidence must show every probe blocked and the imported archive hash
 * must match, or the result is not attributed to the approved snapshot. The backend never
 * approves anything; the one-use `ProtectedApprovalGate` grant and the independent
 * runner-profile trust authority stay with `launchProtectedRun` and its caller.
 *
 * Nothing here is wired to `executeTask` or `ccon run`, and R3 and R4 stay blocked.
 */

export const WINDOWS_SANDBOX_BACKEND_ID = 'windows-sandbox-dsbx';
export const GUEST_LOGON_COMMAND = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\\r3\\in\\R3GuestRunner.ps1';
const GUEST_INPUT = 'C:\\r3\\in';
const GUEST_OUTPUT = 'C:\\r3\\out';
const TEMPLATE_FILE = 'r3-sandbox.wsb.template';
const RUNNER_FILE = 'R3GuestRunner.ps1';
const CONFIG_FILE = 'r3-harness.config.json';
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_TEMPLATE_BYTES = 64 * 1024;
const MAX_RUNNER_BYTES = 1024 * 1024;
const MAX_EXECUTABLE_BYTES = 64 * 1024 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_CANARY_BYTES = 16 * 1024;
const NO_PEER_IPV4 = '192.0.2.1';
const NO_PEER_IPV6 = '2001:db8::1';
const NETWORK_CLAIM = 'no-network-path-from-guest';
/** Time reserved after the backend's own deadline for stopping the guest and reading its result. */
const STOP_MARGIN_MS = 5_000;

/** Stable statements recorded in every qualification; they are part of the runner profile digest. */
export const WINDOWS_SANDBOX_FINDINGS: readonly string[] = Object.freeze([
  'D-SBX: a disposable Windows Sandbox guest, not dedicated-host isolation.',
  'Only two mapped folders exist: a per-run read-only input folder and a per-run writable output folder.',
  'Network, host-share and credential absence are proven per launch by the pinned in-guest probes; a launch whose probes are not all blocked is never attributed (kill rule).',
  'Probe results are self-reported by the pinned guest runner; the host cannot re-run them.',
  'Runtime, output and disposal limits are enforced by this host monitor; disposal is confirmed only when no WindowsSandbox process remains.',
  'Only the synthetic-canary operation exists; no live, gate-run or R4 operation is available.',
]);

/** Host operations, injectable so ordering and fail-closed behaviour can be tested without a guest. */
export interface WindowsSandboxHostOps {
  platform(): string;
  sandboxExecutable(): string;
  /** Bytes of a regular file, or undefined when it does not exist. Refuses links and oversize files. */
  readFile(path: string, maxBytes: number): Buffer | undefined;
  /** At most the first `maxBytes` bytes of a regular file, or undefined when it does not exist. */
  readHead(path: string, maxBytes: number): Buffer | undefined;
  fileSize(path: string): number | undefined;
  /** The Windows SID the launcher runs as, or undefined when it cannot be observed. */
  launcherSid(): string | undefined;
  osRelease(): string;
  architecture(): string;
  hostName(): string;
  /** Process ids of every running `WindowsSandbox*` process. Throws when they cannot be listed. */
  sandboxProcessIds(): number[];
  /** A new private directory under `parent`. */
  createRunDirectory(parent: string): string;
  makeDirectory(path: string): void;
  writeNewFile(path: string, bytes: Buffer): void;
  startSandbox(executable: string, configPath: string): number;
  terminate(pids: readonly number[]): void;
  removeTree(path: string): boolean;
  delay(ms: number): Promise<void>;
  now(): number;
}

export interface WindowsSandboxPins { templateSha256: string; runnerSha256: string }

export interface WindowsSandboxBackendOptions {
  /** Directory holding the pinned template and guest runner (normally `tests/r3-harness`). */
  harnessRoot: string;
  pins: WindowsSandboxPins;
  /** Parent of the private per-launch staging directories. */
  workRoot: string;
  workload?: { maxEmitBytes: number; maxSleepMilliseconds: number };
  host?: WindowsSandboxHostOps;
  pollMs?: number;
  /** How long the host waits for the guest to start or to exit after writing its result. */
  startupGraceMs?: number;
  disposalTimeoutMs?: number;
}

export type WindowsSandboxStopReason = 'refused' | 'completed' | 'output-cap' | 'timeout' | 'aborted' | 'guest-exited' | 'host-error';

/** Host-side record of the last launch. Guest-reported fields are untrusted. */
export interface WindowsSandboxLaunchReport {
  launchId: string;
  stopReason: WindowsSandboxStopReason;
  detail: string;
  archiveSha256?: string;
  renderedConfigSha256?: string;
  guestStarted: boolean;
  guestDisposed: boolean;
  stagingRemoved: boolean;
  outputBytes: number;
  attributed: boolean;
  guest?: {
    untrusted: true;
    hashVerified: boolean;
    workloadRan: boolean;
    exitCode: number | null;
    probes: Record<'network' | 'hostShare' | 'credentials', { attempted: number; blocked: boolean; detail: string }>;
  };
  problems: string[];
}

export interface WindowsSandboxBackend extends IsolatedBackend {
  lastReport(): WindowsSandboxLaunchReport | undefined;
}

function sha256(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function errorText(error: unknown): string { return redactSecrets(error instanceof Error ? error.message : String(error)).text.slice(0, 512); }

// ---- Pinned configuration ------------------------------------------------------------------

/** Reads the Windows Sandbox pins and workload bounds from the tracked harness config. */
export function windowsSandboxPinsFromHarness(harnessRoot: string): { pins: WindowsSandboxPins; workload: { maxEmitBytes: number; maxSleepMilliseconds: number } } {
  const config = JSON.parse(readFileSync(join(resolve(harnessRoot), CONFIG_FILE), 'utf8')) as {
    label?: unknown; realMode?: { backend?: unknown; windowsSandbox?: { templateSha256?: unknown; runnerSha256?: unknown } };
    workload?: { id?: unknown; maxEmitBytes?: unknown; maxSleepMilliseconds?: unknown };
  };
  if (config.label !== 'SYNTHETIC') throw new Error('Harness config is not labelled SYNTHETIC.');
  if (config.realMode?.backend !== 'windows-sandbox') throw new Error('Harness config does not select the windows-sandbox backend.');
  const template = config.realMode?.windowsSandbox?.templateSha256;
  const runner = config.realMode?.windowsSandbox?.runnerSha256;
  if (typeof template !== 'string' || !SHA256.test(template) || typeof runner !== 'string' || !SHA256.test(runner)) throw new Error('Windows Sandbox pins are missing.');
  const emit = config.workload?.maxEmitBytes;
  const sleep = config.workload?.maxSleepMilliseconds;
  if (config.workload?.id !== 'synthetic-canary' || !Number.isSafeInteger(emit) || !Number.isSafeInteger(sleep)) throw new Error('Synthetic workload bounds are missing.');
  return { pins: { templateSha256: template, runnerSha256: runner }, workload: { maxEmitBytes: emit as number, maxSleepMilliseconds: sleep as number } };
}

// ---- Rendered configuration check ----------------------------------------------------------

interface XmlElement { name: string; children: XmlElement[]; text: string }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeText(raw: string): string {
  return raw.replace(/&([a-z]+);|&/g, (match, name: string | undefined) => {
    const value = name ? ENTITIES[name] : undefined;
    if (value === undefined) throw new Error('Sandbox configuration contains an unsupported entity.');
    return value;
  });
}

/**
 * A deliberately tiny XML reader for the pinned `.wsb` shape: elements without attributes and
 * text only. Declarations, comments, CDATA, DTDs, attributes and self-closing tags are refused,
 * so nothing the Windows Sandbox parser could read differently gets through.
 */
function parseSandboxXml(text: string): XmlElement {
  const body = text.replace(/^\uFEFF/, '');
  if (/<[!?]/.test(body)) throw new Error('Sandbox configuration contains a declaration, comment or DTD.');
  const token = /<(\/?)([A-Za-z][A-Za-z0-9]*)>|([^<]+)|(<)/g;
  const root: XmlElement = { name: '#document', children: [], text: '' };
  const stack: XmlElement[] = [root];
  let match: RegExpExecArray | null;
  while ((match = token.exec(body))) {
    const top = stack[stack.length - 1]!;
    if (match[4]) throw new Error('Sandbox configuration contains an unsupported tag.');
    if (match[3] !== undefined) { top.text += decodeText(match[3]); continue; }
    const name = match[2]!;
    if (match[1]) {
      if (top.name !== name || stack.length === 1) throw new Error('Sandbox configuration has mismatched tags.');
      stack.pop();
    } else {
      const element: XmlElement = { name, children: [], text: '' };
      top.children.push(element);
      stack.push(element);
    }
  }
  if (stack.length !== 1 || root.text.trim() || root.children.length !== 1) throw new Error('Sandbox configuration is not one well-formed document.');
  const check = (element: XmlElement): void => {
    if (element.children.length && element.text.trim()) throw new Error('Sandbox configuration mixes text and elements.');
    element.children.forEach(check);
  };
  check(root.children[0]!);
  return root.children[0]!;
}

export interface SandboxConfigCheck {
  noNetwork: boolean;
  onlyApprovedFolders: boolean;
  noHostControl: boolean;
  problems: string[];
}

const KNOWN_SETTINGS = ['vGPU', 'Networking', 'AudioInput', 'VideoInput', 'PrinterRedirection', 'ClipboardRedirection', 'ProtectedClient', 'MemoryInMB', 'MappedFolders', 'LogonCommand'];
const REDIRECTIONS = ['vGPU', 'AudioInput', 'VideoInput', 'PrinterRedirection', 'ClipboardRedirection'];

/**
 * Checks a rendered `.wsb` the same way `Test-R3GuestIsolation.ps1 -SandboxConfigPath` does, and
 * a little more strictly: networking off; exactly the two approved folders, input read-only;
 * every redirection off; protected client on; no unknown or repeated setting; and the logon
 * command is the pinned guest runner.
 */
export function checkSandboxConfig(text: string, expected: { input: string; output: string }): SandboxConfigCheck {
  const problems: string[] = [];
  let root: XmlElement;
  try { root = parseSandboxXml(text); }
  catch (error) { return { noNetwork: false, onlyApprovedFolders: false, noHostControl: false, problems: [errorText(error)] }; }
  if (root.name !== 'Configuration') problems.push('root element is not Configuration');
  const settings = new Map<string, XmlElement>();
  for (const child of root.children) {
    if (!KNOWN_SETTINGS.includes(child.name)) problems.push(`unknown setting ${child.name}`);
    else if (settings.has(child.name)) problems.push(`repeated setting ${child.name}`);
    else settings.set(child.name, child);
  }
  const value = (name: string): string | undefined => {
    const element = settings.get(name);
    return element && !element.children.length ? element.text.trim() : undefined;
  };
  const noNetwork = root.name === 'Configuration' && value('Networking') === 'Disable';
  if (!noNetwork) problems.push(`Networking is ${String(value('Networking'))}, not Disable`);

  const folders = settings.get('MappedFolders')?.children ?? [];
  const approved = [
    { host: expected.input, guest: GUEST_INPUT, readOnly: 'true' },
    { host: expected.output, guest: GUEST_OUTPUT, readOnly: 'false' },
  ];
  let onlyApprovedFolders = folders.length === 2 && folders.every((folder) => folder.name === 'MappedFolder');
  for (let index = 0; onlyApprovedFolders && index < 2; index += 1) {
    const folder = folders[index]!;
    const fields = new Map(folder.children.map((child): [string, XmlElement] => [child.name, child]));
    const field = (name: string): string | undefined => { const element = fields.get(name); return element && !element.children.length ? element.text.trim() : undefined; };
    const want = approved[index]!;
    onlyApprovedFolders = folder.children.length === 3 && fields.size === 3
      && field('HostFolder')?.toLowerCase() === want.host.toLowerCase()
      && field('SandboxFolder')?.toLowerCase() === want.guest.toLowerCase()
      && field('ReadOnly')?.toLowerCase() === want.readOnly;
  }
  if (!onlyApprovedFolders) problems.push(`mapped folders differ from the approved input/output pair (${folders.length} mapped)`);

  const command = settings.get('LogonCommand');
  const commandText = command?.children.length === 1 && command.children[0]!.name === 'Command' && !command.children[0]!.children.length ? command.children[0]!.text.trim() : undefined;
  const enabled = REDIRECTIONS.filter((name) => value(name) !== 'Disable');
  if (enabled.length) problems.push(`not disabled: ${enabled.join(',')}`);
  if (value('ProtectedClient') !== 'Enable') problems.push('ProtectedClient is not enabled');
  if (commandText !== GUEST_LOGON_COMMAND) problems.push('logon command is not the pinned guest runner');
  const noHostControl = !enabled.length && value('ProtectedClient') === 'Enable' && commandText === GUEST_LOGON_COMMAND
    && !problems.some((problem) => problem.startsWith('unknown') || problem.startsWith('repeated') || problem.startsWith('root'));
  return { noNetwork, onlyApprovedFolders, noHostControl, problems };
}

const escapeXml = (value: string): string => value.replace(/[&<>"']/g, (char) => `&${({ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' } as Record<string, string>)[char]};`);

/** Renders the pinned template with the two per-run folders; each placeholder must appear exactly once. */
export function renderSandboxConfig(template: string, folders: { input: string; output: string }): string {
  for (const placeholder of ['__R3_INPUT__', '__R3_OUTPUT__']) {
    if (template.split(placeholder).length !== 2) throw new Error(`Template must contain ${placeholder} exactly once.`);
  }
  return template.replace('__R3_INPUT__', escapeXml(folders.input)).replace('__R3_OUTPUT__', escapeXml(folders.output));
}

// ---- Deterministic archive -----------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * A stored (uncompressed) ZIP of the sealed snapshot, sorted by path with fixed timestamps, so
 * the same sealed bytes always give the same archive digest. The guest runner hashes this
 * archive before it reads anything from it.
 */
export function sealedSnapshotArchive(snapshot: SealedSnapshot): Buffer {
  const files = [...snapshot.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length > 0xfffe) throw new Error('Snapshot has too many files for the guest archive.');
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.path, 'utf8');
    const crc = crc32(file.bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0x0021, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.bytes.length, 18); local.writeUInt32LE(file.bytes.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12); central.writeUInt16LE(0x0021, 14); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(file.bytes.length, 20); central.writeUInt32LE(file.bytes.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, file.bytes);
    centrals.push(central, name);
    offset += local.length + name.length + file.bytes.length;
    if (offset > 0xffffffff) throw new Error('Snapshot is too large for the guest archive.');
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// ---- Node host operations ------------------------------------------------------------------

/** Real host operations. Listing processes, reading files and the SID are read-only. */
export function nodeWindowsSandboxHost(): WindowsSandboxHostOps {
  return {
    platform: () => process.platform,
    sandboxExecutable: () => join(process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsSandbox.exe'),
    readFile(path, maxBytes) {
      let stat;
      try { stat = lstatSync(path); } catch { return undefined; }
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Expected a regular file.');
      const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.size > maxBytes) throw new Error('File is not a bounded regular file.');
        const bytes = readFileSync(fd);
        if (bytes.length > maxBytes) throw new Error('File grew past its bound.');
        return bytes;
      } finally { closeSync(fd); }
    },
    readHead(path, maxBytes) {
      let stat;
      try { stat = lstatSync(path); } catch { return undefined; }
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Expected a regular file.');
      const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        if (!fstatSync(fd).isFile()) throw new Error('Expected a regular file.');
        const buffer = Buffer.alloc(maxBytes);
        let filled = 0;
        while (filled < maxBytes) {
          const count = readSync(fd, buffer, filled, maxBytes - filled, filled);
          if (count <= 0) break;
          filled += count;
        }
        return buffer.subarray(0, filled);
      } finally { closeSync(fd); }
    },
    fileSize(path) { try { const stat = lstatSync(path); return stat.isFile() ? stat.size : undefined; } catch { return undefined; } },
    launcherSid() {
      try {
        const output = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
        return /"(S-1-[0-9-]+)"/.exec(output)?.[1];
      } catch { return undefined; }
    },
    osRelease: () => release(),
    architecture: () => arch(),
    hostName: () => hostname(),
    sandboxProcessIds() {
      const output = execFileSync('tasklist.exe', ['/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      const pids: number[] = [];
      for (const line of output.split(/\r?\n/)) {
        const match = /^"([^"]+)","(\d+)"/.exec(line);
        // Wider than the harness's `WindowsSandbox*`: a remaining VM worker such as a
        // `vmmemWindowsSandbox` process also means the guest is not yet disposed.
        if (match && /windowssandbox/i.test(match[1]!)) pids.push(Number(match[2]));
      }
      return pids;
    },
    createRunDirectory(parent) {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      return mkdtempSync(join(resolve(parent), 'wsb-'));
    },
    makeDirectory(path) { mkdirSync(path, { recursive: false, mode: 0o700 }); },
    writeNewFile(path, bytes) { writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 }); },
    startSandbox(executable, configPath) {
      const child = spawn(executable, [configPath], { stdio: 'ignore', windowsHide: false, detached: false });
      child.on('error', () => { /* disposal is confirmed from the process list, not this handle */ });
      if (typeof child.pid !== 'number') throw new Error('Windows Sandbox did not start.');
      return child.pid;
    },
    terminate(pids) {
      for (const pid of pids) {
        try { execFileSync('taskkill.exe', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 15_000 }); } catch { /* confirmed from the process list */ }
      }
    },
    removeTree(path) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try { rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* retried */ }
        try { lstatSync(path); } catch { return true; }
      }
      return false;
    },
    delay: (ms) => new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, ms); }),
    now: () => Date.now(),
  };
}

// ---- Guest result import -------------------------------------------------------------------

const PROBE_NAMES = ['network', 'hostShare', 'credentials'] as const;
const NETWORK_KEYS = ['tcp4/80', 'tcp4/443', 'tcp4/22', 'tcp4/445', 'tcp4/3389', 'tcp6/443', 'udp-dns'];

interface ImportedGuest { report: NonNullable<WindowsSandboxLaunchReport['guest']>; problems: string[] }

function importGuestResult(bytes: Buffer | undefined, launchId: string, archiveSha256: string): ImportedGuest | { report?: undefined; problems: string[] } {
  if (!bytes) return { problems: ['the guest left no result with in-guest probe evidence'] };
  let result: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    result = parsed as Record<string, unknown>;
  } catch { return { problems: ['the guest result could not be read'] }; }
  const problems: string[] = [];
  if (result.label !== 'SYNTHETIC' || result.runId !== launchId) problems.push('the guest result does not belong to this SYNTHETIC launch');
  const hashVerified = result.hashVerified === true && result.observedSha256 === archiveSha256;
  if (!hashVerified) problems.push('the in-guest hash check did not match the archive the host staged');
  if (result.probeMode !== 'live' || result.networkClaim !== NETWORK_CLAIM) problems.push('the guest did not run live no-peer probes');
  const started = typeof result.startedAt === 'string' ? Date.parse(result.startedAt) : NaN;
  const ended = typeof result.endedAt === 'string' ? Date.parse(result.endedAt) : NaN;
  if (!Number.isFinite(started) || !Number.isFinite(ended) || started > ended) problems.push('the guest timing record is missing or invalid');
  const rawProbes = result.probes && typeof result.probes === 'object' ? result.probes as Record<string, unknown> : {};
  const probes = {} as NonNullable<WindowsSandboxLaunchReport['guest']>['probes'];
  for (const name of PROBE_NAMES) {
    const probe = rawProbes[name] && typeof rawProbes[name] === 'object' ? rawProbes[name] as Record<string, unknown> : {};
    const attempted = Number.isSafeInteger(probe.attempted) && (probe.attempted as number) >= 0 && (probe.attempted as number) <= 100 ? probe.attempted as number : 0;
    const blocked = probe.blocked === true && attempted > 0;
    probes[name] = { attempted, blocked, detail: redactSecrets(typeof probe.detail === 'string' ? probe.detail : '').text.slice(0, 512) };
    if (!blocked) problems.push(`in-guest ${name} probe was not blocked`);
  }
  // The host re-reads each no-peer socket code rather than trusting the guest's summary.
  const codes = new Map(probes.network.detail.split('; ').map((pair) => pair.split('=') as [string, string | undefined]));
  const socketOpen = NETWORK_KEYS.filter((key) => !['blocked:NetworkUnreachable', 'blocked:HostUnreachable'].includes(codes.get(key) ?? ''));
  if (socketOpen.length) problems.push(`network probe codes are not unreachable: ${socketOpen.join(',')}`);
  if (codes.get('proxy') !== 'blocked:not-configured') problems.push('a proxy is configured in the guest');
  const workloadRan = result.workloadRan === true;
  if (!workloadRan) problems.push('the guest did not run the synthetic workload');
  const exitCode = Number.isSafeInteger(result.exitCode) && Math.abs(result.exitCode as number) <= 0x7fffffff ? result.exitCode as number : null;
  if (exitCode === null) problems.push('the guest exit code is missing');
  return { report: { untrusted: true, hashVerified, workloadRan, exitCode, probes }, problems };
}

// ---- Backend -------------------------------------------------------------------------------

interface PinnedFiles { template: Buffer; runner: Buffer }

/**
 * Builds the Windows Sandbox backend. `qualify()` observes the host and the pinned files and
 * never starts a guest. `launch()` starts exactly one guest only for the fixed
 * `synthetic-canary` operation, after the caller has consumed its grant.
 */
export function windowsSandboxBackend(options: WindowsSandboxBackendOptions): WindowsSandboxBackend {
  const host = options.host ?? nodeWindowsSandboxHost();
  const harnessRoot = resolve(options.harnessRoot);
  const workRoot = resolve(options.workRoot);
  const pollMs = options.pollMs ?? 250;
  const startupGraceMs = options.startupGraceMs ?? 60_000;
  const disposalTimeoutMs = options.disposalTimeoutMs ?? 30_000;
  const workload = options.workload ?? { maxEmitBytes: 10 * 1024 * 1024, maxSleepMilliseconds: 600_000 };
  const id = WINDOWS_SANDBOX_BACKEND_ID;
  let last: WindowsSandboxLaunchReport | undefined;

  if (!SHA256.test(options.pins?.templateSha256 ?? '') || !SHA256.test(options.pins?.runnerSha256 ?? '')) throw new Error('Windows Sandbox pins must be full SHA-256 digests.');

  const pinnedFiles = (): PinnedFiles => {
    const template = host.readFile(join(harnessRoot, TEMPLATE_FILE), MAX_TEMPLATE_BYTES);
    const runner = host.readFile(join(harnessRoot, RUNNER_FILE), MAX_RUNNER_BYTES);
    if (!template || sha256(template) !== options.pins.templateSha256) throw new Error(`${TEMPLATE_FILE} differs from its pin.`);
    if (!runner || sha256(runner) !== options.pins.runnerSha256) throw new Error(`${RUNNER_FILE} differs from its pin.`);
    return { template, runner };
  };

  const hostReady = (): { executable: string; executableBytes: Buffer } => {
    if (host.platform() !== 'win32') throw new Error('Windows Sandbox needs a Windows host.');
    const executable = host.sandboxExecutable();
    const executableBytes = host.readFile(executable, MAX_EXECUTABLE_BYTES);
    if (!executableBytes) throw new Error('WindowsSandbox.exe is not installed on this host.');
    if (host.sandboxProcessIds().length) throw new Error('A Windows Sandbox is already running; this backend will not start or stop another one.');
    return { executable, executableBytes };
  };

  const qualify = (): BackendQualification => {
    const unavailable = (finding: string): BackendQualification => ({ backendId: id, evidence: 'unavailable', controls: {}, findings: [...WINDOWS_SANDBOX_FINDINGS, redactSecrets(finding).text] });
    try {
      const { executableBytes } = hostReady();
      const pinned = pinnedFiles();
      const sid = host.launcherSid();
      if (!sid || !/^S-1-[0-9-]+$/.test(sid)) return unavailable('The launcher identity (Windows SID) could not be observed.');
      // Rendered with representative per-run folders; each launch renders and checks its own again.
      const sample = { input: join(workRoot, 'wsb-qualify', 'in'), output: join(workRoot, 'wsb-qualify', 'out') };
      const check = checkSandboxConfig(renderSandboxConfig(pinned.template.toString('utf8'), sample), sample);
      return {
        backendId: id,
        evidence: 'observed',
        identitySha256: sha256(`windows-sid:${sid}`),
        imageSha256: sha256(canonical({ kind: 'windows-sandbox-host-image-v1', windowsSandboxExeSha256: sha256(executableBytes), osRelease: host.osRelease(), architecture: host.architecture() })),
        toolchainSha256: sha256(canonical({ kind: 'r3-guest-toolchain-v1', templateSha256: options.pins.templateSha256, runnerSha256: options.pins.runnerSha256, logonCommand: GUEST_LOGON_COMMAND })),
        controls: {
          noGuestNetwork: check.noNetwork,
          noSharedMounts: check.onlyApprovedFolders,
          noCredentials: check.onlyApprovedFolders,
          noHostControlInterfaces: check.noHostControl,
          disposableGuest: true,
          boundedRuntime: true,
          boundedOutput: true,
          descendantTermination: true,
        },
        findings: [...WINDOWS_SANDBOX_FINDINGS, ...check.problems.map((problem) => `configuration: ${problem}`)],
      };
    } catch (error) {
      return unavailable(errorText(error));
    }
  };

  const launch = async (request: GuestLaunchRequest): Promise<GuestLaunchOutcome> => {
    // `launchProtectedRun` starts its own timer just before calling this. The guest budget leaves
    // room to stop and dispose the guest first, so a timeout ends with confirmed disposal.
    const deadline = host.now() + request.timeoutMs - disposalTimeoutMs - STOP_MARGIN_MS;
    const report: WindowsSandboxLaunchReport = {
      launchId: request.launchId, stopReason: 'refused', detail: '', guestStarted: false, guestDisposed: true,
      stagingRemoved: true, outputBytes: 0, attributed: false, problems: [],
    };
    last = report;
    const notImported = (reason: WindowsSandboxStopReason, detail: string): GuestLaunchOutcome => {
      report.stopReason = reason;
      report.detail = redactSecrets(detail).text.slice(0, 512);
      return { exitCode: null, output: Buffer.alloc(0), descendantsStopped: report.guestDisposed, guestDisposed: report.guestDisposed, importedSnapshotSha256: '' };
    };

    const fixed = PROTECTED_OPERATIONS['synthetic-canary']!;
    if (canonical([...request.argv]) !== canonical(fixed)) return notImported('refused', 'Only the synthetic-canary operation can run in Windows Sandbox.');
    const canary = request.snapshot.files.find((file) => file.path === 'canary.json');
    if (!canary || canary.bytes.length > MAX_CANARY_BYTES) return notImported('refused', 'The approved snapshot has no bounded canary.json.');
    if (request.signal.aborted) return notImported('aborted', 'The launch was cancelled before the guest started.');
    if (deadline <= host.now()) return notImported('refused', `The runtime limit leaves no time to stop and dispose the guest; it must exceed ${disposalTimeoutMs + STOP_MARGIN_MS} ms.`);

    const prepared = ((): { executable: string; pinned: PinnedFiles; archive: Buffer } | string => {
      try {
        const { executable } = hostReady();
        return { executable, pinned: pinnedFiles(), archive: sealedSnapshotArchive(request.snapshot) };
      } catch (error) { return errorText(error); }
    })();
    if (typeof prepared === 'string') return notImported('refused', prepared);
    const { executable, pinned, archive } = prepared;
    const archiveSha256 = sha256(archive);
    report.archiveSha256 = archiveSha256;

    let runRoot: string | undefined;
    const cleanup = (): void => { if (runRoot) report.stagingRemoved = host.removeTree(runRoot); };
    let input = '';
    let output = '';
    let configPath = '';
    try {
      runRoot = host.createRunDirectory(workRoot);
      report.stagingRemoved = false;
      input = join(runRoot, 'in');
      output = join(runRoot, 'out');
      host.makeDirectory(input);
      host.makeDirectory(output);
      host.writeNewFile(join(input, 'snapshot.zip'), archive);
      host.writeNewFile(join(input, RUNNER_FILE), pinned.runner);
      const runFile = {
        runId: request.launchId, label: 'SYNTHETIC', snapshotSha256: archiveSha256, maxOutputBytes: request.maxOutputBytes,
        maxEmitBytes: workload.maxEmitBytes, maxSleepMilliseconds: Math.max(0, Math.min(workload.maxSleepMilliseconds, deadline - host.now())),
        hostName: host.hostName(), probeMode: 'live', mockProbes: null,
        networkClaim: NETWORK_CLAIM, probeIPv4: NO_PEER_IPV4, probeIPv6: NO_PEER_IPV6,
      };
      host.writeNewFile(join(input, 'r3-run.json'), Buffer.from(JSON.stringify(runFile, null, 2), 'utf8'));
      host.writeNewFile(join(output, 'output.bin'), Buffer.alloc(0));
      if (sha256(host.readFile(join(input, 'snapshot.zip'), archive.length) ?? '') !== archiveSha256) throw new Error('Staged archive differs from the sealed snapshot archive.');
      if (sha256(host.readFile(join(input, RUNNER_FILE), MAX_RUNNER_BYTES) ?? '') !== options.pins.runnerSha256) throw new Error('Staged guest runner differs from its pin.');
      const rendered = renderSandboxConfig(pinned.template.toString('utf8'), { input, output });
      const check = checkSandboxConfig(rendered, { input, output });
      if (!check.noNetwork || !check.onlyApprovedFolders || !check.noHostControl) throw new Error(`Rendered configuration failed its isolation check: ${check.problems.join('; ')}`);
      configPath = join(runRoot, 'r3-sandbox.wsb');
      const renderedBytes = Buffer.from(rendered, 'utf8');
      host.writeNewFile(configPath, renderedBytes);
      report.renderedConfigSha256 = sha256(renderedBytes);
      if (sha256(host.readFile(configPath, MAX_TEMPLATE_BYTES * 2) ?? '') !== report.renderedConfigSha256) throw new Error('Staged configuration differs from the checked rendering.');
      if (host.sandboxProcessIds().length) throw new Error('A Windows Sandbox started while this launch was staging; nothing was launched.');
    } catch (error) {
      cleanup();
      return notImported('refused', errorText(error));
    }
    if (request.signal.aborted) { cleanup(); return notImported('aborted', 'The launch was cancelled before the guest started.'); }

    const outputPath = join(output, 'output.bin');
    const resultPath = join(output, 'result.json');
    let stopReason: WindowsSandboxStopReason = 'host-error';
    report.guestDisposed = false;
    try {
      host.startSandbox(executable, configPath);
      report.guestStarted = true;
      const graceUntil = host.now() + startupGraceMs;
      // Like the harness, a written result ends the run: the guest gets a short grace to shut down, then is stopped.
      const resultGraceMs = Math.min(5_000, startupGraceMs);
      let resultSeenAt: number | undefined;
      for (;;) {
        const now = host.now();
        if (request.signal.aborted) { stopReason = 'aborted'; break; }
        if ((host.fileSize(outputPath) ?? 0) > request.maxOutputBytes) { stopReason = 'output-cap'; break; }
        if (resultSeenAt === undefined && host.fileSize(resultPath) !== undefined) resultSeenAt = now;
        const running = host.sandboxProcessIds();
        if (resultSeenAt !== undefined && (!running.length || now - resultSeenAt >= resultGraceMs)) { stopReason = 'completed'; break; }
        if (resultSeenAt === undefined && !running.length && now >= graceUntil) { stopReason = 'guest-exited'; break; }
        if (now >= deadline) { stopReason = 'timeout'; break; }
        await host.delay(pollMs);
      }
    } catch (error) {
      report.problems.push(`host monitor error: ${errorText(error)}`);
      stopReason = 'host-error';
    }

    // Dispose: stop every WindowsSandbox process and confirm none remains.
    try {
      const disposeUntil = host.now() + disposalTimeoutMs;
      for (;;) {
        const remaining = [...new Set([...host.sandboxProcessIds()])];
        if (!remaining.length) { report.guestDisposed = true; break; }
        if (host.now() >= disposeUntil) break;
        // Only ids in the current name-filtered list are stopped, so a reused process id is never targeted.
        host.terminate(remaining);
        await host.delay(pollMs);
      }
    } catch (error) {
      report.problems.push(`disposal could not be confirmed: ${errorText(error)}`);
      report.guestDisposed = false;
    }

    let captured = Buffer.alloc(0);
    let resultBytes: Buffer | undefined;
    if (report.guestDisposed) {
      try {
        const size = host.fileSize(outputPath) ?? 0;
        report.outputBytes = size;
        // Keep one byte past the cap so the launch boundary can see truncation.
        captured = host.readHead(outputPath, request.maxOutputBytes + 1) ?? Buffer.alloc(0);
        resultBytes = host.readFile(resultPath, MAX_RESULT_BYTES);
      } catch (error) {
        report.problems.push(`guest output could not be read: ${errorText(error)}`);
      }
    } else {
      report.problems.push('guest output was not read because disposal was not confirmed');
    }
    cleanup();

    const imported = importGuestResult(resultBytes, request.launchId, archiveSha256);
    if (imported.report) report.guest = imported.report;
    report.problems.push(...imported.problems);
    report.stopReason = stopReason;
    report.attributed = stopReason === 'completed' && report.guestDisposed && !report.problems.length && imported.report?.hashVerified === true;
    report.detail = report.attributed ? 'The guest imported the approved archive, every probe was blocked and the guest was disposed.' : `The launch is not attributable: ${report.problems.join('; ') || stopReason}.`;
    report.detail = redactSecrets(report.detail).text.slice(0, 1024);
    return {
      exitCode: report.attributed ? imported.report?.exitCode ?? null : null,
      output: captured,
      descendantsStopped: report.guestDisposed,
      guestDisposed: report.guestDisposed,
      importedSnapshotSha256: report.attributed ? request.snapshot.sha256 : '',
    };
  };

  return { id, qualify, launch, lastReport: () => last };
}
