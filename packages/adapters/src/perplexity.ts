import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { conductorTempDirectory } from '@code-conductor/core/home';
import { KILL_GRACE_MS, onFirstInterruption, runIsolated, spawnIsolated, terminateGroup } from '@code-conductor/core/processes';
import { redactSecrets } from '@code-conductor/git';
import { providerEnvironment } from './index.js';

/**
 * The Perplexity CLI research lane (#323, ADR 0027 Proposed).
 *
 * Nothing here looks for a `perplexity` program: the caller hands over an executable, and
 * `ccon research` does so only after the person has set the lane up. The status answers
 * below were seen on a real client (2026.12.25, Windows, Pro plan, 2026-12-26). The event
 * stream is known from the documentation only (perplexityai/perplexity at 5957a8f).
 */

export const MAX_RESEARCH_MINUTES = 60;
export const DEFAULT_RESEARCH_MINUTES = 20;
/** Smoke tests and the owner's account confirmation stop counting after this long. */
export const RESEARCH_VALIDITY_MS = 30 * 24 * 60 * 60 * 1000;
const PROBE = { timeoutMs: 15_000, maxBytes: 256 * 1024 } as const;
const LIMITS = { lineBytes: 1024 * 1024, totalBytes: 32 * 1024 * 1024, events: 50_000, sources: 200 } as const;

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const plain = (text: string, limit = 300): string => {
  const safe = redactSecrets(text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()).text;
  return safe.length > limit ? `${safe.slice(0, limit)}…` : safe;
};
/** A short line of a session's own words: no control characters, credentials or live-looking address details. */
export function sessionText(text: string): string {
  return plain(text.slice(0, 4000).replace(/https?:\/\/[^\s<>"']+/g, (address) => cleanSourceAddress(address)?.url ?? '[address removed]'));
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
function parseJson(text: string): unknown { try { return JSON.parse(text) as unknown; } catch { return undefined; } }

// ---------------------------------------------------------------------------------------
// The fixed command
// ---------------------------------------------------------------------------------------

/** Every argument is fixed except the time limit. The question goes to standard input (`-`), never here. */
export function researchArguments(minutes: number): string[] {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_RESEARCH_MINUTES) throw new Error(`The research time limit must be a whole number of minutes from 1 to ${MAX_RESEARCH_MINUTES}.`);
  return ['computer', 'exec', '--json', '--usage', '--device', 'cloud', '--incognito', '--no-project', '--no-save-assets', '--on-interaction', 'fail', '--timeout', `${minutes}m`, '-'];
}

/** The client settings for one run. The owner's own settings file is neither read nor changed. */
export const RESEARCH_SETTINGS = `version = 1

[defaults]
device = "cloud"

[projects]
auto_repo = false

[transcripts]
save = false

[assets]
save = "ask"

[tui]
history = false

[telemetry]
enabled = false

[updates]
check = false
`;

/**
 * The nearest folder above `path` that holds a `.git` entry, symbolic links and junctions
 * resolved, or undefined. The home folder itself does not count: a dotfiles repository
 * there is the person's own configuration. A path that cannot be examined counts as inside.
 */
export function repositoryAbove(path: string): string | undefined {
  let current = resolve(path);
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  try { current = realpathSync(current); } catch { return current; }
  let home = homedir();
  try { home = realpathSync(home); } catch { /* compare as given */ }
  for (;; current = dirname(current)) {
    if (current !== home && existsSync(join(current, '.git'))) return current;
    if (dirname(current) === current) return undefined;
  }
}

/** Why the sign-in profile this environment selects may not be used, or undefined. */
export function profileProblem(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.PPLX_HOME;
  if (home === undefined) return undefined;
  if (!home || !isAbsolute(home)) return 'PPLX_HOME is not an absolute path.';
  return repositoryAbove(home) ? 'PPLX_HOME is inside a Git repository, which could then supply the client\'s sign-in and settings.' : undefined;
}

function researchEnvironment(settings: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = providerEnvironment(env);
  // Inherited overrides could change what the client logs, reads or shows. Where the
  // client keeps its sign-in is the owner's choice and stays.
  for (const name of Object.keys(result)) if (name.toUpperCase().startsWith('PERPLEXITY_') && name !== 'PERPLEXITY_CLI_CREDENTIAL_STORE') delete result[name];
  return { ...result, PERPLEXITY_CLI_CONFIG: settings, PERPLEXITY_CLI_DISABLE: 'update-check,telemetry,projects', DO_NOT_TRACK: '1' };
}

export interface ResearchWorkspace { root: string; cwd: string; settings: string; env: NodeJS.ProcessEnv; dispose(): void }

/** A private folder for one run: an empty working folder, and the settings file beside it. */
export function researchWorkspace(env: NodeJS.ProcessEnv = process.env): ResearchWorkspace {
  const root = conductorTempDirectory('cc-research-', env);
  // Cleanup never changes an outcome: on Windows a folder can stay locked for a moment. It
  // holds only the fixed settings, so one left behind discloses nothing.
  const dispose = (): void => { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* left under Code Conductor's own tmp folder */ } };
  try {
    if (repositoryAbove(root)) throw new Error('Code Conductor\'s own folder is inside a Git repository, so research has no neutral place to start.');
    const cwd = join(root, 'work');
    mkdirSync(cwd, { mode: 0o700 });
    const settings = join(root, 'config.toml');
    writeFileSync(settings, RESEARCH_SETTINGS, { encoding: 'utf8', mode: 0o600 });
    return { root, cwd, settings, env: researchEnvironment(settings, env), dispose };
  } catch (error) { dispose(); throw error; }
}

// ---------------------------------------------------------------------------------------
// Checks before a start. None of them sends a question.
// ---------------------------------------------------------------------------------------

/** What `ccon research --setup` established. It holds no email address or credential. */
export interface ResearchReadiness {
  smoke?: { sha256: string; version: string; accountDigest: string; salt: string; at: string };
  /** The owner's statement about other devices and purchases. A statement, not proof. */
  confirmation?: { at: string };
}

export interface ResearchChecks {
  client: { path: string; version: string; sha256: string };
  /** Covers every checked value, so a difference before the start is noticed. */
  digest: string;
}

/** A failed check. `reason` is safe to show and never names an account. */
export class ResearchNotReady extends Error {}

export const accountDigest = (identity: string, salt: string): string => sha256(`${salt}\n${identity}`);
const fresh = (at: string, now: number): boolean => { const time = Date.parse(at); return Number.isFinite(time) && time <= now && now - time <= RESEARCH_VALIDITY_MS; };

const STATUS_REASONS: Record<number, string> = {
  3: 'The Perplexity CLI is not signed in. Run `perplexity login --account-only`.',
  4: 'The Perplexity sign-in was rejected or has expired. Run `perplexity logout --account-only`, then `perplexity login --account-only`.',
  6: 'This Perplexity account does not have access to the CLI. It needs a Pro, Max or Enterprise plan with Computer.',
  7: 'Perplexity could not be reached. Try again later.',
  8: 'The Perplexity CLI is too old. Run `perplexity update`, then repeat its smoke test.',
};

/** The signed-in account, or why it cannot be used, from `perplexity account status --json`. */
function accountFrom(value: unknown): { email: string } | { problem: string } {
  if (!isRecord(value)) return { problem: 'The Perplexity account status was not understood.' };
  if (value.signed_in === false) return { problem: STATUS_REASONS[3]! };
  const capabilities = value.capabilities;
  if (value.signed_in !== true || typeof value.email !== 'string' || value.email.length < 3 || value.email.length > 320 || !isRecord(capabilities) || !isRecord(capabilities.computer)) return { problem: 'The Perplexity account status was not understood.' };
  if (capabilities.last_known === true || capabilities.unknown_reason) return { problem: 'Perplexity could not confirm the account right now. Try again later.' };
  const { computer } = capabilities;
  if (computer.allowed !== true) return { problem: STATUS_REASONS[6]! };
  // A Pro plan reports `out_of_credits` while its weekly allowance is still there; only an
  // account without an allowance is stopped by it.
  if (computer.out_of_budget === true || (computer.out_of_credits === true && computer.budget_type !== 'quota')) return { problem: 'The Perplexity account has no Computer usage left. Check usage on perplexity.ai.' };
  return { email: value.email };
}
function listFrom(value: unknown, key: string): unknown[] | undefined {
  if (Array.isArray(value)) return value as unknown[];
  if (!isRecord(value) || !Array.isArray(value[key])) return undefined;
  // Another page means this list is not the whole answer.
  if (value.next_cursor || value.cursor || value.has_more || value.truncated) return undefined;
  return value[key] as unknown[];
}

export interface ResearchClient { path: string; version: string; sha256: string; email: string }

/** Everything about the program, account and this computer that can be checked for free. */
export async function inspectResearchClient(executable: string, workspace: ResearchWorkspace, expectedSha256?: string): Promise<ResearchClient> {
  const fail = (reason: string): never => { throw new ResearchNotReady(reason); };
  const profile = profileProblem(workspace.env);
  if (profile) fail(profile);
  if (!isAbsolute(executable)) fail('The Perplexity CLI was not found.');
  let path = '';
  let bytes: Buffer = Buffer.alloc(0);
  try { path = realpathSync(executable); bytes = readFileSync(path); } catch { fail('The Perplexity CLI was not found.'); }
  if (repositoryAbove(path)) fail('The Perplexity program is inside a Git repository, so it is not used.');
  const digest = sha256(bytes);
  // Before it is run at all, not after.
  if (expectedSha256 !== undefined && digest !== expectedSha256) fail('The Perplexity program changed since it was set up. Run `ccon research --setup` again.');

  const run = async (args: string[]) => {
    const outcome = await runIsolated(path, args, { cwd: workspace.cwd, env: workspace.env, ...PROBE });
    if (outcome.timedOut || outcome.truncated || outcome.status === null) fail(`\`perplexity ${args.join(' ')}\` did not finish or answered too much.`);
    return outcome;
  };
  const json = async (args: string[]): Promise<unknown> => {
    const outcome = await run([...args, '--json']);
    if (outcome.status !== 0) fail(STATUS_REASONS[outcome.status ?? -1] ?? `\`perplexity ${args.join(' ')}\` failed.`);
    return parseJson(outcome.stdout);
  };

  const versionRun = await run(['--version']);
  const version = versionRun.stdout.trim().split(/\r?\n/)[0] ?? '';
  if (versionRun.status !== 0 || !/^[\x20-\x7e]{1,120}$/.test(version)) fail('The Perplexity CLI did not report its version.');

  const account = accountFrom(await json(['account', 'status']));
  if ('problem' in account) return fail(account.problem);
  const computer = await json(['computer', 'status']);
  if (!isRecord(computer) || computer.account !== account.email) fail('The Perplexity Computer status was not understood.');
  // Read with this run's own settings: where a new session would start without `--device`.
  if ((computer as Record<string, unknown>).target !== 'cloud') fail('The Perplexity program did not take Code Conductor\'s cloud-only settings.');

  // Reports the DEVICE sign-in only, and this lane wants none: exit 3 with this state is the pass.
  const device = await run(['login', '--status']);
  const deviceState = parseJson(device.stdout.trim());
  if (device.status === 0) fail('This computer is signed in as a Perplexity device, so a session could use it. Run `perplexity logout --device-only`.');
  if (device.status !== 3 || !isRecord(deviceState) || deviceState.state !== 'sign_in_required') fail('Whether this computer is a Perplexity device could not be established.');
  const devices = listFrom(await json(['device', 'list']), 'devices');
  if (!devices) return fail('The list of Perplexity device connections was not understood.');
  if (devices.length) fail('This computer has a saved Perplexity device connection. Run `perplexity device forget`.');

  return { path, version, sha256: digest, email: account.email };
}

/** The free checks, and whether the person's earlier setup still covers this program and account. */
export async function checkResearchReadiness(executable: string, workspace: ResearchWorkspace, readiness: ResearchReadiness, now = Date.now()): Promise<ResearchChecks> {
  const smoke = readiness.smoke;
  if (!smoke || !readiness.confirmation) throw new ResearchNotReady('Perplexity research is not set up on this computer. Run `ccon research --setup`.');
  const again = (what: string): never => { throw new ResearchNotReady(`${what} Run \`ccon research --setup\` again.`); };
  if (!fresh(smoke.at, now) || !fresh(readiness.confirmation.at, now)) again('The Perplexity setup is older than 30 days.');
  const client = await inspectResearchClient(executable, workspace, smoke.sha256);
  if (smoke.version !== client.version) again('The Perplexity program changed since it was set up.');
  if (accountDigest(client.email, smoke.salt) !== smoke.accountDigest) again('A different Perplexity account is signed in than at setup.');
  return {
    client: { path: client.path, version: client.version, sha256: client.sha256 },
    digest: sha256(JSON.stringify([client.path, client.version, client.sha256, smoke.accountDigest, workspace.env.PPLX_HOME ?? '', sha256(readFileSync(workspace.settings)), readiness.confirmation.at])),
  };
}

// ---------------------------------------------------------------------------------------
// Reading the event stream
// ---------------------------------------------------------------------------------------

export interface ResearchSource { title: string; url: string; privateAddress: boolean }
export interface ResearchCredits { session: number | null; turn: number | null; estimated: boolean; stable: boolean; observedAt: string }
export type ResearchTarget = 'cloud' | 'here' | 'machine' | 'unknown';

const SENSITIVE_PARAMETER = /token|key|sig|secret|pass|auth|session|code|credential/i;
function isPrivateHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (name.includes(':')) return name === '::1' || name === '::' || /^(?:f[cd]|fe[89ab])/.test(name) || name.startsWith('::ffff:');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) {
    const [a = 0, b = 0] = name.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return !name.includes('.') || /\.(?:local|localhost|internal|lan|home|corp|intranet)$/.test(name);
}

/** An address kept as inert text: https only, no sign-in details, sensitive query values removed. Never opened. */
export function cleanSourceAddress(value: unknown): { url: string; privateAddress: boolean } | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined;
  for (const name of [...url.searchParams.keys()]) if (SENSITIVE_PARAMETER.test(name)) url.searchParams.set(name, 'removed');
  url.hash = '';
  return { url: redactSecrets(url.href).text, privateAddress: isPrivateHost(url.hostname) };
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,79}$/;
const ERROR_CODE = /^[a-z][a-z0-9_]{1,63}$/;
function sessionLink(value: unknown): string | undefined {
  const cleaned = cleanSourceAddress(value);
  return cleaned && /^https:\/\/(?:[a-z0-9-]+\.)?perplexity\.ai\//.test(cleaned.url) ? cleaned.url : undefined;
}
const amount = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * Reads `computer exec --json` events as they arrive, within limits. `containment` is set
 * when something happened that this lane never allows: the run is stopped and its answer
 * quarantined. `ambiguous` is set when the stream contradicts itself: the result is kept
 * but never counts as completed.
 */
export class ResearchEvents {
  sessionId?: string; sessionUrl?: string; target: ResearchTarget = 'unknown';
  answer?: string; sources: ResearchSource[] = [];
  terminal?: 'completed' | 'failed' | 'cancelled'; exhausted = false; awaitingReply = false;
  errorCode?: string; privacyState?: string; credits?: ResearchCredits;
  containment?: string; ambiguous?: string;
  #started = false; #sequence = -1; #events = 0; #bytes = 0; #line = ''; #finished = false;
  readonly #decoder = new StringDecoder('utf8');
  readonly #now: () => number;

  constructor(now: () => number = Date.now) { this.#now = now; }

  push(chunk: Buffer): void {
    if (this.#finished || this.#bytes > LIMITS.totalBytes) return;
    this.#bytes += chunk.length;
    if (this.#bytes > LIMITS.totalBytes) { this.#contain('the client sent more output than allowed'); this.#line = ''; return; }
    const parts = (this.#line + this.#decoder.write(chunk)).split('\n');
    this.#line = parts.pop() ?? '';
    for (const line of parts) this.#read(line);
    if (Buffer.byteLength(this.#line) > LIMITS.lineBytes) { this.#contain('one event was larger than allowed'); this.#line = ''; }
  }

  end(): void {
    if (this.#finished) return;
    const rest = this.#line + this.#decoder.end();
    this.#finished = true;
    this.#line = '';
    if (rest.trim()) this.#read(rest);
  }

  /** For a reason outside the stream itself. */
  quarantine(reason: string): void { this.#contain(reason); }
  #contain(reason: string): void { this.containment ??= reason; }
  #doubt(reason: string): void { this.ambiguous ??= reason; }

  #read(line: string): void {
    if (!line.trim()) return;
    if (Buffer.byteLength(line) > LIMITS.lineBytes) return this.#contain('one event was larger than allowed');
    this.#events += 1;
    if (this.#events > LIMITS.events) return this.#contain('the client sent more events than allowed');
    const event = parseJson(line);
    if (!isRecord(event) || typeof event.type !== 'string') {
      // The update notice is one JSON object without a type; it is not an event.
      if (isRecord(event) && typeof event.notice === 'string') return;
      return this.#doubt('part of the event stream was not readable');
    }
    // What this lane never allows is noticed first, even in an event that is then doubted.
    this.#watch(event);
    if (event.schema_version !== 1) return this.#doubt('the event format is not the one this version understands');
    if (typeof event.seq !== 'number' || event.seq <= this.#sequence) return this.#doubt('events were repeated or out of order');
    this.#sequence = event.seq;
    switch (event.type) {
      case 'item.completed': return this.#item(event.item);
      case 'turn.completed': return this.#end('completed', event);
      case 'turn.failed': this.exhausted ||= event.status === 'exhausted'; this.#code(isRecord(event.error) ? event.error.code : undefined); return this.#end('failed', event);
      case 'turn.cancelled': return this.#end('cancelled', event);
      case 'turn.awaiting_reply': this.awaitingReply = true; return;
      case 'turn.usage':
        // The newest reading replaces the last one; readings of one session are never added.
        this.credits = { session: event.error ? null : amount(event.credits), turn: event.error ? null : amount(event.turn_credits), estimated: event.estimated !== false, stable: event.stable === true, observedAt: new Date(this.#now()).toISOString() };
        return;
      case 'error': return this.#code(event.code);
      default: // An event type this version does not know changes nothing.
    }
  }

  #code(value: unknown): void { if (typeof value === 'string' && ERROR_CODE.test(value)) this.errorCode = this.errorCode === 'credits_exhausted' ? this.errorCode : value; }

  /** The first identity is the only one a stop request may ever name. */
  #identify(id: string, url: unknown): void {
    if (!SESSION_ID.test(id)) return this.#doubt('the session identity was not readable');
    if (this.sessionId && this.sessionId !== id) return this.#contain('the session identity changed during the run');
    this.sessionId = id;
    const link = sessionLink(url);
    if (link) this.sessionUrl ??= link;
  }

  #session(event: Record<string, unknown>): void {
    if (this.#started) this.#doubt('the session was reported as started more than once');
    this.#started = true;
    if (typeof event.thread_id === 'string') this.#identify(event.thread_id, event.web_url);
    else this.#doubt('the session identity was missing');
    const target: ResearchTarget = event.target === 'cloud' || event.target === 'here' || event.target === 'machine' ? event.target : 'unknown';
    if (this.target === 'unknown' || target !== 'cloud') this.target = target;
    if (target !== 'cloud' || (event.working_directory !== undefined && event.working_directory !== null)) this.#contain('the session did not start in Perplexity\'s cloud');
    if (event.resumed === true) this.#contain('the client continued an earlier session');
  }

  #watch(event: Record<string, unknown>): void {
    if (event.type === 'session.started') return this.#session(event);
    if (typeof event.thread_id === 'string') this.#identify(event.thread_id, event.web_url);
    // An error may come before any session exists; work may not.
    if (!this.#started && /^(?:item|turn|interaction|assets)\./.test(String(event.type))) this.#contain('the client reported work before it said where the session runs');
    if (event.type === 'interaction.requested' && event.kind === 'external_action') this.#contain('the session asked for an action to be finished on the web');
    if (event.type === 'assets.saved') this.#contain('the client saved files although it was told not to');
    const item = String(event.type).startsWith('item.') ? event.item : undefined;
    if (!isRecord(item)) return;
    if (item.kind === 'diff') this.#contain('the session edited a file');
    if (item.kind === 'artifact' && isRecord(item.link) && item.link.to === 'automation') this.#contain('the session created an automation');
  }

  #item(item: unknown): void {
    if (!isRecord(item)) return this.#doubt('part of the event stream was not readable');
    if (item.kind === 'answer_markdown' && typeof item.markdown === 'string') {
      if (this.terminal) return this.#doubt('an answer arrived after the run had ended');
      this.answer = item.markdown;
    } else if (item.kind === 'sources' && Array.isArray(item.sources)) {
      for (const source of item.sources as unknown[]) {
        if (this.sources.length >= LIMITS.sources || !isRecord(source)) continue;
        const address = cleanSourceAddress(source.url);
        if (address && !this.sources.some((known) => known.url === address.url)) this.sources.push({ title: plain(typeof source.title === 'string' ? source.title : ''), ...address });
      }
    }
  }

  #end(state: 'completed' | 'failed' | 'cancelled', event: Record<string, unknown>): void {
    if (this.terminal) return this.#doubt('the run reported more than one ending');
    this.terminal = state;
    if (typeof event.privacy_state === 'string') this.privacyState = plain(event.privacy_state, 60);
  }
}

// ---------------------------------------------------------------------------------------
// What an ending means: the only place that decides
// ---------------------------------------------------------------------------------------

export type ResearchStop = 'not_needed' | 'requested' | 'turn_stopped' | 'unknown';
export interface ResearchEnding {
  status: 'completed' | 'awaiting_external' | 'blocked' | 'failed' | 'cancelled';
  message: string;
}
export const CREDITS_MESSAGE = 'Perplexity stopped this research because the account is out of Computer credits or over a spending limit. Nothing was retried. Check billing on perplexity.ai, or run the question again with `--lane manual`.';

type EndingFacts = Pick<ResearchEvents, 'terminal' | 'exhausted' | 'awaitingReply' | 'errorCode' | 'containment' | 'ambiguous' | 'answer' | 'sessionId' | 'target'> & { exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; launched: boolean };

export function classifyResearchEnding(facts: EndingFacts): ResearchEnding {
  const check = facts.sessionId ? 'Open the session before trying again.' : 'It may have started: look for the session before trying again.';
  const kept = facts.answer ? ' The answer so far is kept.' : '';
  if (!facts.launched) return { status: 'failed', message: 'The Perplexity program could not be launched, or it changed just before the start, so nothing was sent.' };
  const billing = facts.exitCode === 9 || facts.errorCode === 'credits_exhausted';
  if (facts.containment) return { status: billing ? 'blocked' : 'awaiting_external', message: `Code Conductor asked for this research to be stopped because ${facts.containment}. Its answer is quarantined: do not use it before a person has reviewed the session.${billing ? ' Perplexity also reported that the account is out of Computer credits or over a spending limit.' : ''}` };
  if (billing) return { status: 'blocked', message: `${CREDITS_MESSAGE}${kept}` };
  if (facts.exhausted) return { status: 'blocked', message: `Perplexity ended the run as "exhausted" without saying why. ${check}${kept}` };
  if (facts.timedOut || facts.exitCode === 124) return { status: 'failed', message: `The research reached its time limit. ${check}${kept}` };
  if (facts.signal || [129, 130, 131, 143].includes(facts.exitCode ?? -1)) return { status: 'cancelled', message: `The research was interrupted. ${check}${kept}` };
  if (facts.exitCode === 5 || facts.awaitingReply || facts.errorCode === 'interaction_required') return { status: 'awaiting_external', message: `Perplexity needs an answer or approval that this lane never gives. ${check}${kept}` };
  if (facts.exitCode === 2) return { status: 'failed', message: `Perplexity refused the command's arguments. This is a defect in Code Conductor. ${check}` };
  if (facts.exitCode === 7 || facts.errorCode === 'status_unavailable') return { status: 'blocked', message: `Perplexity could not be reached or could not report the session's status. ${check}${kept}` };
  const known = STATUS_REASONS[facts.exitCode ?? -1];
  if (known) return { status: 'blocked', message: `${known} ${check}` };
  if (facts.exitCode !== 0) return { status: 'failed', message: `The Perplexity program ended unexpectedly (exit ${facts.exitCode ?? 'unknown'}). ${check}${kept}` };
  // From here the exit status claims success; the events must agree.
  if (facts.ambiguous) return { status: 'awaiting_external', message: `The research finished, but ${facts.ambiguous}. Read the answer and decide.` };
  if (facts.terminal !== 'completed' || facts.errorCode || !facts.sessionId || facts.target !== 'cloud') return { status: 'awaiting_external', message: `The program reported success but its events do not show a completed run. ${check}${kept}` };
  if (!facts.answer) return { status: 'awaiting_external', message: `The research finished without an answer. ${check}` };
  return { status: 'completed', message: 'The research finished.' };
}

// ---------------------------------------------------------------------------------------
// One submission
// ---------------------------------------------------------------------------------------

export interface ResearchExecution {
  events: ResearchEvents;
  ending: ResearchEnding;
  started: 'no' | 'yes' | 'unknown';
  stop: ResearchStop;
  exitCode: number | null;
}
export interface ResearchExecutionRequest {
  executable: string; workspace: ResearchWorkspace; prompt: string; minutes: number;
  /** The approved program's digest, compared once more immediately before the launch. */
  sha256: string;
  /** Called as soon as the session is known, so its identity survives a crash. */
  onSession?: (session: { id: string; url?: string }) => void;
  /** The backstop, for tests. By default one minute after the client's own limit. */
  backstopMs?: number;
}

/** Sends one question once. There is no retry here or in any caller. */
export async function executeResearch(request: ResearchExecutionRequest): Promise<ResearchExecution> {
  const { workspace } = request;
  const args = researchArguments(request.minutes);
  const events = new ResearchEvents();
  let unchanged = false;
  try { unchanged = sha256(readFileSync(request.executable)) === request.sha256; } catch { /* gone: treated as changed */ }
  const interruption: { stop?: () => void } = {};
  const withdraw = onFirstInterruption(() => interruption.stop?.());
  try {
    const process_ = !unchanged ? { launched: false, exitCode: null, signal: null, timedOut: false } : await new Promise<{ launched: boolean; exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean }>((done) => {
      const child = spawnIsolated(request.executable, args, { cwd: workspace.cwd, env: workspace.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
      let launched = false; let timedOut = false; let stopping = false; let settled = false; let announced = false;
      let escalation: NodeJS.Timeout | undefined; let release: NodeJS.Timeout | undefined;
      // SIGINT is the documented way to make the client ask the server to stop. Windows has
      // no such signal for a child: the program ends at once and the stop request follows.
      const interrupt = (): void => {
        if (stopping) return;
        stopping = true;
        terminateGroup(child, 'SIGINT');
        escalation = setTimeout(() => terminateGroup(child, 'SIGKILL'), KILL_GRACE_MS);
      };
      interruption.stop = interrupt;
      const timer = setTimeout(() => { timedOut = true; interrupt(); }, request.backstopMs ?? (request.minutes + 1) * 60_000);
      const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); clearTimeout(escalation); clearTimeout(release);
        terminateGroup(child, 'SIGKILL');
        events.end();
        announce();
        done({ launched, exitCode, signal, timedOut });
      };
      const announce = (): void => {
        if (announced || !events.sessionId) return;
        announced = true;
        // A session whose identity could not be recorded is stopped while it is still known.
        try { request.onSession?.({ id: events.sessionId, ...(events.sessionUrl ? { url: events.sessionUrl } : {}) }); }
        catch { events.quarantine('its record could not be written'); }
      };
      child.once('spawn', () => { launched = true; });
      child.once('error', () => { if (!launched) finish(null, null); });
      child.stdout!.on('data', (chunk: Buffer) => { events.push(chunk); announce(); if (events.containment) interrupt(); });
      // Diagnostics can repeat private text; they are drained and not kept.
      child.stderr!.resume();
      // The client may exit before it has read everything; its exit status says why.
      child.stdin!.on('error', () => undefined);
      child.stdin!.end(request.prompt, 'utf8');
      child.on('close', finish);
      child.on('exit', (exitCode, signal) => {
        clearTimeout(timer);
        release = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(exitCode, signal); }, KILL_GRACE_MS);
      });
    });

    // Ending the local program does not end the session, so ask once, and only for the
    // session this run started. A stopped turn is not proof that spending has ended.
    let stop: ResearchStop = 'not_needed';
    if (process_.launched && events.terminal === 'cancelled' && !events.containment) stop = 'turn_stopped';
    else if (process_.launched && (events.containment || !events.terminal)) {
      stop = 'unknown';
      if (events.sessionId) {
        const outcome = await runIsolated(request.executable, ['computer', 'session', 'stop', events.sessionId, '-y'], { cwd: workspace.cwd, env: workspace.env, timeoutMs: 30_000, maxBytes: 64 * 1024 });
        stop = outcome.status === 0 && !outcome.timedOut ? 'turn_stopped' : 'requested';
      }
    }
    return {
      events, stop, exitCode: process_.exitCode,
      started: !process_.launched ? 'no' : events.sessionId ? 'yes' : 'unknown',
      ending: classifyResearchEnding({ ...process_, terminal: events.terminal, exhausted: events.exhausted, awaitingReply: events.awaitingReply, errorCode: events.errorCode, containment: events.containment, ambiguous: events.ambiguous, answer: events.answer, sessionId: events.sessionId, target: events.target }),
    };
  } finally { withdraw(); }
}
