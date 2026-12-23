import { constants as cryptoConstants, createHash, createPublicKey, randomBytes, verify as verifySignature, type KeyObject } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { arch, hostname, release } from 'node:os';
import { join, resolve } from 'node:path';
import { conductorHome } from '@code-conductor/core/home';
import { redactSecrets } from '@code-conductor/git';
import {
  isOfflineToolchainOperation, PROTECTED_OPERATIONS, sealedOfflineToolchainProblems,
  type BackendQualification, type GuestLaunchOutcome, type GuestLaunchRequest, type IsolatedBackend, type OfflineToolchainBinding, type SealedSnapshot,
} from './protected-launch.js';

/**
 * Windows Sandbox isolated backend for `launchProtectedRun` (D-SBX).
 *
 * It reuses the reviewed synthetic harness mechanics in `tests/r3-harness` unchanged: the
 * pinned `r3-sandbox.wsb.template` (networking, clipboard, printer, audio, video and vGPU off;
 * a per-run read-only input folder and a per-run writable output folder only), the pinned
 * `R3GuestRunner.ps1` with its in-guest hash check, negative probes and void-on-probe kill
 * rule, a host-side timeout and output cap, and disposal of every `WindowsSandbox*` process.
 * The offline build and test operations use the pinned `r3-sandbox-offline.wsb.template`,
 * which has the same isolation settings and more guest memory, and stage a sealed offline
 * toolchain (official Node and MinGit zips and an npm cache) that the guest hashes again
 * before it extracts anything.
 *
 * Qualification comes from what this host shows: the platform, the Windows Sandbox
 * executable bytes, the pinned template and runner bytes, the rendered configuration checked
 * element by element, no other sandbox running, and the launcher's Windows SID. Per launch,
 * the guest's own probe evidence must show every probe blocked and the imported archive hash
 * must match, or the result is not attributed to the approved snapshot. The backend never
 * approves anything; the one-use `ProtectedApprovalGate` grant and the independent
 * runner-profile trust authority stay with `launchProtectedRun` and its caller. In addition,
 * no guest starts without a fresh owner Windows Hello signature over that launch's exact
 * binding, verified here against the enrolled Hello public key whose independently recorded
 * fingerprint is part of the runner profile. The backend can only verify; it cannot sign.
 *
 * It is reached only through the reviewed-assignment R3 path (`runProtectedR3Assignment`,
 * `ccon r3-run`); `executeTask` and `ccon run` never start it, and R4 stays blocked.
 */

export const WINDOWS_SANDBOX_BACKEND_ID = 'windows-sandbox-dsbx';
export const GUEST_LOGON_COMMAND = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\\r3\\in\\R3GuestRunner.ps1';
const GUEST_INPUT = 'C:\\r3\\in';
const GUEST_OUTPUT = 'C:\\r3\\out';
const TEMPLATE_FILE = 'r3-sandbox.wsb.template';
/** Same isolation as TEMPLATE_FILE with more guest memory for the offline build and test operations. */
const OFFLINE_TEMPLATE_FILE = 'r3-sandbox-offline.wsb.template';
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
/** Longest the owner has to complete the Windows Hello prompt; it also comes out of the runtime limit. */
const HELLO_WINDOW_MS = 120_000;
const MAX_HELLO_KEY_BYTES = 16 * 1024;
const MAX_HELLO_SIGNATURE_BYTES = 4096;
const HELLO_ENROLLMENT_FILE = 'r3-hello-public-key.blob';
const HELLO_MODULE_FILE = 'R3HelloApproval.psm1';
const LAUNCH_ID = /^[A-Za-z0-9._:-]{1,128}$/;
export const OWNER_PRESENCE_SCHEME = 'windows-hello-rsa-pkcs1-sha256-v1';
/** The offline toolchain contract recorded in qualification; part of the runner profile digest. */
export const OFFLINE_TOOLCHAIN_SCHEME = 'official-node-win-zip+official-mingit-zip+npm-cacache-from-committed-lockfile-ignore-scripts-v1';
/** Guest staging names of the offline toolchain inputs; must match R3GuestRunner.ps1. */
const NODE_INPUT = 'node.zip';
const GIT_INPUT = 'git.zip';
const NPM_CACHE_INPUT = 'npm-cache.zip';
/** Time the guest budget leaves for the guest to boot before its own step deadline starts. */
const GUEST_BOOT_ALLOWANCE_MS = 120_000;
const NODE_ZIP_ARCH = /-win-(x64|arm64)\.zip$/;

/** Stable statements recorded in every qualification; they are part of the runner profile digest. */
export const WINDOWS_SANDBOX_FINDINGS: readonly string[] = Object.freeze([
  'D-SBX: a disposable Windows Sandbox guest, not dedicated-host isolation.',
  'Only two mapped folders exist: a per-run read-only input folder and a per-run writable output folder.',
  'Network, host-share and credential absence are proven per launch by the pinned in-guest probes; a launch whose probes are not all blocked is never attributed (kill rule).',
  'Probe results are self-reported by the pinned guest runner; the host cannot re-run them.',
  'Runtime, output and disposal limits are enforced by this host monitor; disposal is confirmed only when no WindowsSandbox process remains.',
  'Only the fixed synthetic-canary, build and test operations exist; build and test run fixed npm steps offline (npm ci --offline --ignore-scripts, then npm run build or npm test) on the approved snapshot with a hash-bound Node, MinGit and npm cache. No live, gate-run or R4 operation is available.',
  'Every launch needs a fresh owner Windows Hello signature over its exact binding, verified against the enrolled key whose fingerprint is in this profile; the backend only verifies and cannot sign.',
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

export interface WindowsSandboxPins { templateSha256: string; runnerSha256: string; offlineTemplateSha256: string }

/** What the owner confirms with Windows Hello for exactly one launch. */
export interface OwnerPresenceRequest {
  launchId: string;
  snapshotSha256: string;
  archiveSha256: string;
  operation: string;
  timeoutMs: number;
  maxOutputBytes: number;
  /** For build and test launches: the exact offline toolchain this launch stages. */
  offlineToolchain?: OfflineToolchainBinding;
  bindingSha256: string;
  expiresUnixSeconds: number;
  /** Exact bytes to sign; the harness challenge format `r3-windows-hello-approval-v1|nonce|binding|expiry`. */
  challenge: Buffer;
}

/**
 * The owner's Windows Hello key. Producing a signature requires the owner's Hello gesture
 * (PIN or biometric) on this host; the backend only verifies what this returns.
 */
export interface WindowsHelloOwnerPresence {
  /** The enrolled RSA public key as a BCRYPT RSAPUBLICBLOB, or undefined when none is enrolled. */
  publicKey(): Buffer | undefined;
  /** Asks the owner for a fresh signature over `request.challenge`; undefined when cancelled, failed or timed out. */
  sign(request: OwnerPresenceRequest, signal: AbortSignal): Promise<Buffer | undefined>;
}

export interface WindowsSandboxBackendOptions {
  /** Directory holding the pinned template and guest runner (normally `tests/r3-harness`). */
  harnessRoot: string;
  pins: WindowsSandboxPins;
  /**
   * Independently recorded SHA-256 of the owner's enrolled Windows Hello public key (as for the
   * canary's `R3_CANARY_HELLO_SHA256`). It is part of the runner profile, so the independent
   * trust authority vouches for the owner key together with the rest of the backend.
   */
  ownerHelloPublicKeySha256: string;
  /** Defaults to `windowsHelloOwnerPresence` using the harness's Hello module and enrollment. */
  ownerPresence?: WindowsHelloOwnerPresence;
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
  /** The owner Windows Hello check for this launch; `verified` is true only for a valid fresh signature. */
  ownerPresence?: { bindingSha256: string; helloPublicKeySha256: string; verified: boolean };
  guest?: {
    untrusted: true;
    hashVerified: boolean;
    workloadRan: boolean;
    exitCode: number | null;
    probes: Record<'network' | 'hostShare' | 'credentials', { attempted: number; blocked: boolean; detail: string }>;
    /** Build and test launches only: what the guest reports about its offline steps. */
    offline?: {
      operation: string;
      toolchainVerified: boolean;
      packageLockVerified: boolean;
      steps: Array<{ name: string; exitCode: number | null; timedOut: boolean; outputCapped: boolean; milliseconds: number | null }>;
      logBytes: number | null;
      logTruncated: boolean;
    };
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
    label?: unknown; realMode?: { backend?: unknown; windowsSandbox?: { templateSha256?: unknown; runnerSha256?: unknown; offlineTemplateSha256?: unknown } };
    workload?: { id?: unknown; maxEmitBytes?: unknown; maxSleepMilliseconds?: unknown };
  };
  if (config.label !== 'SYNTHETIC') throw new Error('Harness config is not labelled SYNTHETIC.');
  if (config.realMode?.backend !== 'windows-sandbox') throw new Error('Harness config does not select the windows-sandbox backend.');
  const template = config.realMode?.windowsSandbox?.templateSha256;
  const runner = config.realMode?.windowsSandbox?.runnerSha256;
  const offline = config.realMode?.windowsSandbox?.offlineTemplateSha256;
  if (typeof template !== 'string' || !SHA256.test(template) || typeof runner !== 'string' || !SHA256.test(runner) || typeof offline !== 'string' || !SHA256.test(offline)) throw new Error('Windows Sandbox pins are missing.');
  const emit = config.workload?.maxEmitBytes;
  const sleep = config.workload?.maxSleepMilliseconds;
  if (config.workload?.id !== 'synthetic-canary' || !Number.isSafeInteger(emit) || !Number.isSafeInteger(sleep)) throw new Error('Synthetic workload bounds are missing.');
  return { pins: { templateSha256: template, runnerSha256: runner, offlineTemplateSha256: offline }, workload: { maxEmitBytes: emit as number, maxSleepMilliseconds: sleep as number } };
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
export function sealedSnapshotArchive(snapshot: SealedSnapshot): Buffer { return storedZip(snapshot.files); }

/** A deterministic stored ZIP of `files` (sorted by path, fixed timestamps, UTF-8 names, no ZIP64). */
export function storedZip(entries: ReadonlyArray<Readonly<{ path: string; bytes: Buffer }>>): Buffer {
  const files = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length > 0xfffe) throw new Error('Too many files for the guest archive.');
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
    if (offset > 0xffffffff) throw new Error('Too much data for the guest archive.');
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// ---- Owner presence (Windows Hello) --------------------------------------------------------

/** Must match New-R3HelloChallenge in tests/r3-harness/R3HelloApproval.psm1. */
export function helloChallenge(nonce: string, bindingSha256: string, expiresUnixSeconds: number): Buffer {
  if (!SHA256.test(nonce) || !SHA256.test(bindingSha256) || !Number.isSafeInteger(expiresUnixSeconds) || expiresUnixSeconds <= 0) throw new Error('Invalid Hello approval challenge.');
  return Buffer.from(`r3-windows-hello-approval-v1|${nonce}|${bindingSha256}|${expiresUnixSeconds}`, 'ascii');
}

/**
 * The exact launch the owner's Hello signature covers. `offlineToolchainSha256` is included only
 * for build and test launches, so a synthetic-canary binding keeps its existing form.
 */
export function ownerPresenceBindingSha256(fields: Omit<OwnerPresenceRequest, 'bindingSha256' | 'expiresUnixSeconds' | 'challenge' | 'offlineToolchain'> & { templateSha256: string; runnerSha256: string; helloPublicKeySha256: string; offlineToolchainSha256?: string }): string {
  const names = ['launchId', 'snapshotSha256', 'archiveSha256', 'operation', 'timeoutMs', 'maxOutputBytes', 'templateSha256', 'runnerSha256', 'helloPublicKeySha256'] as const;
  const toolchain = fields.offlineToolchainSha256 === undefined ? '' : `|offlineToolchainSha256=${fields.offlineToolchainSha256}`;
  return sha256(`r3-windows-sandbox-launch-v1|${names.map((name) => `${name}=${fields[name]}`).join('|')}${toolchain}`);
}

/** SHA-256 of an offline toolchain binding, as bound into the owner's Hello signature. */
export function offlineToolchainSha256(toolchain: OfflineToolchainBinding): string { return sha256(canonical(toolchain)); }

/** Parses a BCRYPT RSAPUBLICBLOB (what the harness enrolls) into an RSA public key of at least 2048 bits. */
export function rsaPublicKeyFromBcryptBlob(blob: Buffer): KeyObject {
  if (blob.length < 24 || blob.readUInt32LE(0) !== 0x31415352) throw new Error('The Hello enrollment is not an RSA public key blob.');
  const bits = blob.readUInt32LE(4);
  const exponentBytes = blob.readUInt32LE(8);
  const modulusBytes = blob.readUInt32LE(12);
  if (blob.readUInt32LE(16) !== 0 || blob.readUInt32LE(20) !== 0 || exponentBytes < 1 || exponentBytes > 8 || modulusBytes !== Math.ceil(bits / 8) || blob.length !== 24 + exponentBytes + modulusBytes) {
    throw new Error('The Hello enrollment RSA public key blob is malformed.');
  }
  if (bits < 2048) throw new Error('The Hello enrollment must contain an RSA public key of at least 2048 bits.');
  const base64url = (bytes: Buffer): string => bytes.toString('base64url');
  return createPublicKey({ key: { kty: 'RSA', e: base64url(blob.subarray(24, 24 + exponentBytes)), n: base64url(blob.subarray(24 + exponentBytes)) }, format: 'jwk' });
}

/**
 * The owner's Windows Hello key through the harness's `R3HelloApproval.psm1`: the enrolled public
 * key from `<Code Conductor home>/r3-hello-public-key.blob` and a Windows PowerShell 5.1
 * `Invoke-R3HelloSignature` call, which shows the Windows Hello prompt. The module is not
 * trusted: every signature is verified by the backend against the fingerprinted enrolled key.
 */
/** Reads the owner's enrolled Windows Hello public key blob from `<Code Conductor home>`; undefined when none is enrolled. */
export function enrolledHelloPublicKey(env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  return nodeWindowsSandboxHost().readFile(join(conductorHome(env), HELLO_ENROLLMENT_FILE), MAX_HELLO_KEY_BYTES);
}

/**
 * Asks the owner's enrolled Windows Hello key to sign `challenge` through the harness's
 * `R3HelloApproval.psm1` in Windows PowerShell 5.1, which shows the Windows Hello prompt.
 * Resolves undefined when cancelled, failed, aborted or malformed. The result is untrusted:
 * every caller verifies it against the fingerprinted enrolled key.
 */
export function invokeWindowsHelloSignature(options: { harnessRoot: string; env?: NodeJS.ProcessEnv }, challenge: Buffer, expiresUnixSeconds: number, signal: AbortSignal): Promise<Buffer | undefined> {
  const env = options.env ?? process.env;
  return new Promise<Buffer | undefined>((resolveSignature) => {
    const shell = join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = "$ErrorActionPreference = 'Stop'; Import-Module -Name $env:R3_HELLO_MODULE -Scope Local; "
      + '$s = Invoke-R3HelloSignature ([Convert]::FromBase64String($env:R3_HELLO_CHALLENGE)) ([long]$env:R3_HELLO_EXPIRES); '
      + 'if ($s) { [Convert]::ToBase64String($s) }';
    let settled = false;
    const finish = (value: Buffer | undefined): void => { if (!settled) { settled = true; resolveSignature(value); } };
    if (signal.aborted) { finish(undefined); return; }
    let child: ChildProcess;
    try {
      child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...env, R3_HELLO_MODULE: join(resolve(options.harnessRoot), HELLO_MODULE_FILE), R3_HELLO_CHALLENGE: challenge.toString('base64'), R3_HELLO_EXPIRES: String(expiresUnixSeconds) },
      });
    } catch { finish(undefined); return; }
    let stdout = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; if (stdout.length > MAX_HELLO_SIGNATURE_BYTES * 2) child.kill(); });
    const abort = (): void => { child.kill(); finish(undefined); };
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => finish(undefined));
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort);
      const text = stdout.trim();
      finish(code === 0 && /^[A-Za-z0-9+/]{16,}={0,2}$/.test(text) ? Buffer.from(text, 'base64') : undefined);
    });
  });
}

export function windowsHelloOwnerPresence(options: { harnessRoot: string; env?: NodeJS.ProcessEnv; describe?: (text: string) => void }): WindowsHelloOwnerPresence {
  const env = options.env ?? process.env;
  const describe = options.describe ?? ((text: string) => { process.stderr.write(text); });
  return {
    publicKey: () => enrolledHelloPublicKey(env),
    sign: (request, signal) => {
      describe([
        '\nArchitect Code Conductor: Windows Hello approval for ONE Windows Sandbox launch.',
        `  launch: ${request.launchId}`,
        `  approved snapshot: ${request.snapshotSha256}`,
        `  operation: ${request.operation}  timeout: ${request.timeoutMs} ms  max output: ${request.maxOutputBytes} bytes`,
        ...(request.offlineToolchain ? [
          `  offline Node: ${request.offlineToolchain.node.file} ${request.offlineToolchain.node.sha256}`,
          `  offline Git: ${request.offlineToolchain.git.file} ${request.offlineToolchain.git.sha256}`,
          `  offline npm cache: ${request.offlineToolchain.npmCacheSha256}  package-lock.json: ${request.offlineToolchain.packageLockSha256}`,
        ] : []),
        `  launch binding: ${request.bindingSha256}`,
        'Complete the Windows Hello prompt only if you started this launch. Cancel it otherwise.\n',
      ].join('\n'));
      return invokeWindowsHelloSignature({ harnessRoot: options.harnessRoot, env }, request.challenge, request.expiresUnixSeconds, signal);
    },
  };
}

// ---- Node host operations ------------------------------------------------------------------

/**
 * Opens a file for reading and proves, from that open handle, that it is a regular file that is
 * not reached through a link: the path is opened first, then the handle's identity is compared
 * with the path's own (non-following) identity. Returns undefined only when nothing exists.
 */
function openRegularFile(path: string): number | undefined {
  let fd: number;
  try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('Expected a regular file.');
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    if (!opened.isFile() || named.isSymbolicLink() || !named.isFile() || opened.ino !== named.ino || opened.dev !== named.dev) throw new Error('Expected a regular file.');
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
/** Real host operations. Listing processes, reading files and the SID are read-only. */
export function nodeWindowsSandboxHost(): WindowsSandboxHostOps {
  return {
    platform: () => process.platform,
    sandboxExecutable: () => join(process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsSandbox.exe'),
    readFile(path, maxBytes) {
      const fd = openRegularFile(path);
      if (fd === undefined) return undefined;
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.size > maxBytes) throw new Error('File is not a bounded regular file.');
        const bytes = readFileSync(fd);
        if (bytes.length > maxBytes) throw new Error('File grew past its bound.');
        return bytes;
      } finally { closeSync(fd); }
    },
    readHead(path, maxBytes) {
      const fd = openRegularFile(path);
      if (fd === undefined) return undefined;
      try {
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

interface GuestExpectation {
  label: 'SYNTHETIC' | 'R3-OFFLINE';
  /** Build and test launches only. */
  offline?: { operation: string; toolchain: OfflineToolchainBinding };
}

const STEP_NAMES = new Set(['npm-ci-offline', 'npm-run-build', 'npm-test']);

function importOffline(result: Record<string, unknown>, expected: NonNullable<GuestExpectation['offline']>, problems: string[]): NonNullable<NonNullable<WindowsSandboxLaunchReport['guest']>['offline']> {
  const observed = result.observedToolchain && typeof result.observedToolchain === 'object' ? result.observedToolchain as Record<string, unknown> : {};
  const toolchainVerified = result.toolchainVerified === true && observed.node === expected.toolchain.node.sha256
    && observed.git === expected.toolchain.git.sha256 && observed.npmCache === expected.toolchain.npmCacheSha256;
  if (!toolchainVerified) problems.push('the in-guest toolchain hash checks did not match the toolchain the host staged');
  const packageLockVerified = result.packageLockVerified === true && observed.packageLock === expected.toolchain.packageLockSha256;
  if (!packageLockVerified) problems.push('the in-guest package-lock.json check did not match the approved lockfile');
  if (result.operation !== expected.operation) problems.push('the guest ran a different operation than the one approved');
  const rawSteps = Array.isArray(result.steps) ? result.steps.slice(0, 4) : [];
  const steps = rawSteps.map((raw): { name: string; exitCode: number | null; timedOut: boolean; outputCapped: boolean; milliseconds: number | null } => {
    const step = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const name = typeof step.name === 'string' && STEP_NAMES.has(step.name) ? step.name : 'unknown';
    const exitCode = Number.isSafeInteger(step.exitCode) && Math.abs(step.exitCode as number) <= 0x7fffffff ? step.exitCode as number : null;
    const milliseconds = Number.isSafeInteger(step.milliseconds) && (step.milliseconds as number) >= 0 ? step.milliseconds as number : null;
    return { name, exitCode, timedOut: step.timedOut === true, outputCapped: step.outputCapped === true, milliseconds };
  });
  const expectedSteps = ['npm-ci-offline', expected.operation === 'build' ? 'npm-run-build' : 'npm-test'];
  if (!steps.length || steps.some((step, index) => step.name !== expectedSteps[index]) || steps.length > expectedSteps.length) problems.push('the guest step record does not match the fixed offline steps');
  const logBytes = Number.isSafeInteger(result.logBytes) && (result.logBytes as number) >= 0 ? result.logBytes as number : null;
  return { operation: expected.operation, toolchainVerified, packageLockVerified, steps, logBytes, logTruncated: result.logTruncated === true };
}

function importGuestResult(bytes: Buffer | undefined, launchId: string, archiveSha256: string, expected: GuestExpectation): ImportedGuest | { report?: undefined; problems: string[] } {
  if (!bytes) return { problems: ['the guest left no result with in-guest probe evidence'] };
  let result: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    result = parsed as Record<string, unknown>;
  } catch { return { problems: ['the guest result could not be read'] }; }
  const problems: string[] = [];
  if (result.label !== expected.label || result.runId !== launchId) problems.push(`the guest result does not belong to this ${expected.label} launch`);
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
  if (!workloadRan) problems.push(expected.offline ? 'the guest did not run the offline steps' : 'the guest did not run the synthetic workload');
  const exitCode = Number.isSafeInteger(result.exitCode) && Math.abs(result.exitCode as number) <= 0x7fffffff ? result.exitCode as number : null;
  if (exitCode === null) problems.push('the guest exit code is missing');
  const offline = expected.offline ? importOffline(result, expected.offline, problems) : undefined;
  return { report: { untrusted: true, hashVerified, workloadRan, exitCode, probes, ...(offline ? { offline } : {}) }, problems };
}

// ---- Backend -------------------------------------------------------------------------------

interface PinnedFiles { template: Buffer; offlineTemplate: Buffer; runner: Buffer }

/**
 * Builds the Windows Sandbox backend. `qualify()` observes the host and the pinned files and
 * never starts a guest. `launch()` starts exactly one guest only for a fixed protected
 * operation (synthetic-canary, or build or test with a sealed offline toolchain), after the
 * caller has consumed its grant.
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
  if (!SHA256.test(options.ownerHelloPublicKeySha256 ?? '')) throw new Error('The independently recorded owner Windows Hello key fingerprint must be a full SHA-256 digest.');
  const helloPublicKeySha256 = options.ownerHelloPublicKeySha256;
  const presence = options.ownerPresence ?? windowsHelloOwnerPresence({ harnessRoot });

  /** The enrolled owner Hello key, only when it matches the independently recorded fingerprint. */
  const ownerKey = (): { key: KeyObject; modulusBytes: number } => {
    const blob = presence.publicKey();
    if (!blob || blob.length > MAX_HELLO_KEY_BYTES) throw new Error('No owner Windows Hello key is enrolled on this host.');
    if (sha256(blob) !== helloPublicKeySha256) throw new Error('The enrolled Windows Hello key does not match the independently recorded fingerprint.');
    const key = rsaPublicKeyFromBcryptBlob(blob);
    return { key, modulusBytes: blob.readUInt32LE(12) };
  };

  const pinnedFiles = (): PinnedFiles => {
    const template = host.readFile(join(harnessRoot, TEMPLATE_FILE), MAX_TEMPLATE_BYTES);
    const offlineTemplate = host.readFile(join(harnessRoot, OFFLINE_TEMPLATE_FILE), MAX_TEMPLATE_BYTES);
    const runner = host.readFile(join(harnessRoot, RUNNER_FILE), MAX_RUNNER_BYTES);
    if (!template || sha256(template) !== options.pins.templateSha256) throw new Error(`${TEMPLATE_FILE} differs from its pin.`);
    if (!offlineTemplate || sha256(offlineTemplate) !== options.pins.offlineTemplateSha256) throw new Error(`${OFFLINE_TEMPLATE_FILE} differs from its pin.`);
    if (!runner || sha256(runner) !== options.pins.runnerSha256) throw new Error(`${RUNNER_FILE} differs from its pin.`);
    return { template, offlineTemplate, runner };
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
      ownerKey();
      // Rendered with representative per-run folders; each launch renders and checks its own again.
      const sample = { input: join(workRoot, 'wsb-qualify', 'in'), output: join(workRoot, 'wsb-qualify', 'out') };
      const canaryCheck = checkSandboxConfig(renderSandboxConfig(pinned.template.toString('utf8'), sample), sample);
      const offlineCheck = checkSandboxConfig(renderSandboxConfig(pinned.offlineTemplate.toString('utf8'), sample), sample);
      const check = {
        noNetwork: canaryCheck.noNetwork && offlineCheck.noNetwork,
        onlyApprovedFolders: canaryCheck.onlyApprovedFolders && offlineCheck.onlyApprovedFolders,
        noHostControl: canaryCheck.noHostControl && offlineCheck.noHostControl,
        problems: [...canaryCheck.problems, ...offlineCheck.problems.map((problem) => `offline template: ${problem}`)],
      };
      return {
        backendId: id,
        evidence: 'observed',
        identitySha256: sha256(`windows-sid:${sid}`),
        imageSha256: sha256(canonical({ kind: 'windows-sandbox-host-image-v1', windowsSandboxExeSha256: sha256(executableBytes), osRelease: host.osRelease(), architecture: host.architecture() })),
        toolchainSha256: sha256(canonical({
          kind: 'r3-guest-toolchain-v2', templateSha256: options.pins.templateSha256, offlineTemplateSha256: options.pins.offlineTemplateSha256,
          runnerSha256: options.pins.runnerSha256, logonCommand: GUEST_LOGON_COMMAND, ownerPresence: OWNER_PRESENCE_SCHEME, ownerHelloPublicKeySha256: helloPublicKeySha256,
          operations: Object.keys(PROTECTED_OPERATIONS).sort(), offlineToolchain: OFFLINE_TOOLCHAIN_SCHEME,
        })),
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

    const operation = Object.keys(PROTECTED_OPERATIONS).find((name) => canonical([...request.argv]) === canonical(PROTECTED_OPERATIONS[name]));
    if (!operation) return notImported('refused', 'Only the fixed synthetic-canary, build and test operations can run in Windows Sandbox.');
    const offline = isOfflineToolchainOperation(operation);
    if (!LAUNCH_ID.test(request.launchId)) return notImported('refused', 'The launch id is not a bounded printable identifier.');
    let toolchain: OfflineToolchainBinding | undefined;
    if (offline) {
      const sealed = request.offlineToolchain;
      const problems = sealed ? sealedOfflineToolchainProblems(sealed, sealed.binding) : ['offline toolchain bytes are missing'];
      if (problems.length) return notImported('refused', `The ${operation} operation needs its sealed offline toolchain: ${problems.join('; ')}.`);
      toolchain = sealed!.binding;
      const arch = host.architecture();
      const nodeArch = NODE_ZIP_ARCH.exec(toolchain.node.file)?.[1];
      if ((arch === 'x64' && nodeArch !== 'x64') || (arch === 'arm64' && nodeArch !== 'arm64') || (arch !== 'x64' && arch !== 'arm64')) return notImported('refused', `The offline toolchain architecture does not match this ${arch} host.`);
      const lock = request.snapshot.files.find((file) => file.path === 'package-lock.json');
      if (!request.snapshot.files.some((file) => file.path === 'package.json') || !lock || sha256(lock.bytes) !== toolchain.packageLockSha256) {
        return notImported('refused', 'The approved snapshot has no package.json or its package-lock.json differs from the bound toolchain.');
      }
    } else {
      if (request.offlineToolchain) return notImported('refused', 'The synthetic-canary operation takes no offline toolchain.');
      const canary = request.snapshot.files.find((file) => file.path === 'canary.json');
      if (!canary || canary.bytes.length > MAX_CANARY_BYTES) return notImported('refused', 'The approved snapshot has no bounded canary.json.');
    }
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

    // Owner presence: a fresh Windows Hello signature over this exact launch, before anything is staged.
    const presenceRefusal = await (async (): Promise<string | undefined> => {
      let owner: { key: KeyObject; modulusBytes: number };
      try { owner = ownerKey(); } catch (error) { return errorText(error); }
      const fields = {
        launchId: request.launchId, snapshotSha256: request.snapshot.sha256, archiveSha256, operation,
        timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes,
      };
      const bindingSha256 = ownerPresenceBindingSha256({
        ...fields, templateSha256: offline ? options.pins.offlineTemplateSha256 : options.pins.templateSha256, runnerSha256: options.pins.runnerSha256, helloPublicKeySha256,
        ...(toolchain ? { offlineToolchainSha256: offlineToolchainSha256(toolchain) } : {}),
      });
      const record = { bindingSha256, helloPublicKeySha256, verified: false };
      report.ownerPresence = record;
      const started = host.now();
      // The real window is enforced below by the timer and the lateness check; the challenge expiry is that window rounded up to whole seconds.
      const windowMs = Math.min(HELLO_WINDOW_MS, deadline - started);
      if (windowMs <= 0) return 'The runtime limit leaves no time for the owner Windows Hello approval.';
      const closesAt = started + windowMs;
      const expiresUnixSeconds = Math.ceil(closesAt / 1000);
      const challenge = helloChallenge(randomBytes(32).toString('hex'), bindingSha256, expiresUnixSeconds);
      const stop = new AbortController();
      const forward = (): void => stop.abort();
      request.signal.addEventListener('abort', forward, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let signature: Buffer | undefined;
      try {
        signature = await Promise.race([
          presence.sign({ ...fields, ...(toolchain ? { offlineToolchain: toolchain } : {}), bindingSha256, expiresUnixSeconds, challenge }, stop.signal),
          new Promise<undefined>((done) => { timer = setTimeout(() => { stop.abort(); done(undefined); }, windowMs); }),
        ]);
      } catch { signature = undefined; } finally {
        if (timer) clearTimeout(timer);
        request.signal.removeEventListener('abort', forward);
        stop.abort();
      }
      if (request.signal.aborted) return 'The launch was cancelled during the owner Windows Hello approval.';
      if (!Buffer.isBuffer(signature) || !signature.length) return 'The owner Windows Hello approval was cancelled, failed or timed out; nothing was launched.';
      if (host.now() >= closesAt) return 'The owner Windows Hello approval expired; nothing was launched.';
      let valid = false;
      try { valid = signature.length === owner.modulusBytes && verifySignature('sha256', challenge, { key: owner.key, padding: cryptoConstants.RSA_PKCS1_PADDING }, signature); } catch { valid = false; }
      if (!valid) return 'The Windows Hello signature does not verify against the enrolled owner key for this exact launch; nothing was launched.';
      record.verified = true;
      if (deadline <= host.now()) return 'The owner Windows Hello approval used the whole runtime budget; nothing was launched.';
      return undefined;
    })();
    if (presenceRefusal) return notImported(request.signal.aborted ? 'aborted' : 'refused', presenceRefusal);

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
      const sealedToolchain = offline ? request.offlineToolchain! : undefined;
      if (sealedToolchain) {
        host.writeNewFile(join(input, NODE_INPUT), sealedToolchain.nodeZip);
        host.writeNewFile(join(input, GIT_INPUT), sealedToolchain.gitZip);
        host.writeNewFile(join(input, NPM_CACHE_INPUT), sealedToolchain.npmCacheArchive);
      }
      const probeFields = {
        hostName: host.hostName(), probeMode: 'live', mockProbes: null,
        networkClaim: NETWORK_CLAIM, probeIPv4: NO_PEER_IPV4, probeIPv6: NO_PEER_IPV6,
      };
      const runFile = toolchain ? {
        runId: request.launchId, label: 'R3-OFFLINE', operation, snapshotSha256: archiveSha256, maxOutputBytes: request.maxOutputBytes,
        // The guest's own step deadline, measured from when it starts; booting comes out of the host budget first.
        maxRunMilliseconds: Math.max(0, deadline - host.now() - GUEST_BOOT_ALLOWANCE_MS),
        toolchain: {
          nodeFile: toolchain.node.file, nodeZipSha256: toolchain.node.sha256, gitZipSha256: toolchain.git.sha256,
          npmCacheSha256: toolchain.npmCacheSha256, packageLockSha256: toolchain.packageLockSha256,
        },
        ...probeFields,
      } : {
        runId: request.launchId, label: 'SYNTHETIC', snapshotSha256: archiveSha256, maxOutputBytes: request.maxOutputBytes,
        maxEmitBytes: workload.maxEmitBytes, maxSleepMilliseconds: Math.max(0, Math.min(workload.maxSleepMilliseconds, deadline - host.now())),
        ...probeFields,
      };
      if ('maxRunMilliseconds' in runFile && runFile.maxRunMilliseconds === 0) throw new Error(`The runtime limit leaves no time for the offline steps after the ${GUEST_BOOT_ALLOWANCE_MS} ms guest boot allowance.`);
      host.writeNewFile(join(input, 'r3-run.json'), Buffer.from(JSON.stringify(runFile, null, 2), 'utf8'));
      host.writeNewFile(join(output, 'output.bin'), Buffer.alloc(0));
      if (sha256(host.readFile(join(input, 'snapshot.zip'), archive.length) ?? '') !== archiveSha256) throw new Error('Staged archive differs from the sealed snapshot archive.');
      if (sha256(host.readFile(join(input, RUNNER_FILE), MAX_RUNNER_BYTES) ?? '') !== options.pins.runnerSha256) throw new Error('Staged guest runner differs from its pin.');
      if (sealedToolchain && toolchain) {
        const staged: Array<[string, number, string]> = [
          [NODE_INPUT, sealedToolchain.nodeZip.length, toolchain.node.sha256],
          [GIT_INPUT, sealedToolchain.gitZip.length, toolchain.git.sha256],
          [NPM_CACHE_INPUT, sealedToolchain.npmCacheArchive.length, toolchain.npmCacheSha256],
        ];
        for (const [name, length, digest] of staged) {
          if (sha256(host.readFile(join(input, name), length) ?? '') !== digest) throw new Error(`Staged ${name} differs from the approved toolchain digest.`);
        }
      }
      const rendered = renderSandboxConfig((offline ? pinned.offlineTemplate : pinned.template).toString('utf8'), { input, output });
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
    let stopReason: WindowsSandboxStopReason;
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

    let captured: Buffer = Buffer.alloc(0);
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

    const imported = importGuestResult(resultBytes, request.launchId, archiveSha256, toolchain ? { label: 'R3-OFFLINE', offline: { operation, toolchain } } : { label: 'SYNTHETIC' });
    if (imported.report) report.guest = imported.report;
    report.problems.push(...imported.problems);
    report.stopReason = stopReason;
    report.attributed = stopReason === 'completed' && report.guestDisposed && !report.problems.length && imported.report?.hashVerified === true;
    report.detail = report.attributed
      ? (toolchain ? `The guest imported the approved archive and toolchain, every probe was blocked, it ran ${operation} offline and was disposed.` : 'The guest imported the approved archive, every probe was blocked and the guest was disposed.')
      : `The launch is not attributable: ${report.problems.join('; ') || stopReason}.`;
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
