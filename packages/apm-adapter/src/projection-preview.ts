import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, opendirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { parseDocument, stringify } from 'yaml';
import { conductorHome, conductorTempDirectory } from '@code-conductor/core/home';
import { absolutePathEnvironment, resolveExecutable, runIsolated, type BoundedRunOutcome } from '@code-conductor/core/processes';
import { readCheckedFile, requireDescriptorLocation } from '@code-conductor/context-optimizer/checked-read';
import { REVIEWED_PACK_PINS, SUPPORTED_APM_VERSION, readableLockFormat, reportsSupportedApm, type ReviewedPack } from './pins.js';

/** Reviewed catalog, not an arbitrary URL or floating-ref input. */
export const PREVIEW_PACKS = Object.keys(REVIEWED_PACK_PINS) as ReviewedPack[];
export type PreviewPack = ReviewedPack;
export const reference = (name: PreviewPack) => `hybridcloudworks/Proj-AgentPacks/${name}#${REVIEWED_PACK_PINS[name]}`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const LIMIT = 1024 * 1024;
const TOTAL = 16 * LIMIT;
const FILES = 1000;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/**
 * Supported local source (ADR 0018 §2): Markdown files of one skill under `.apm/skills/<name>/`.
 * APM 0.40.0 deploys each such skill folder whole to each target's skills folder (`.agents/skills/<name>/` for Codex).
 */
export const LOCAL_SOURCE = /^\.apm\/skills\/[a-zA-Z0-9_-]+\/(?:[a-zA-Z0-9_-]+\/){0,4}[a-zA-Z0-9_-]+\.md$/;
/** Native targets validated for staged plans (ADR 0018 six-target evidence), in APM's names. */
export const PLAN_TARGETS = ['copilot', 'claude', 'codex', 'kiro', 'antigravity', 'agent-skills'] as const;
export type PlanTarget = typeof PLAN_TARGETS[number];
/** A target list a plan can stage: non-empty, without duplicates, validated targets only. */
export const planTargets = (targets: readonly unknown[]): targets is readonly PlanTarget[] =>
  targets.length > 0 && targets.length <= PLAN_TARGETS.length && new Set(targets).size === targets.length && targets.every((target) => PLAN_TARGETS.includes(target as PlanTarget));
// A skill folder's Markdown and (APM 0.40.0, lock `carried_licenses`) its carried LICENSE.
const skills = (root: string) => new RegExp(`^${root}\\/skills\\/[a-zA-Z0-9_/-]+(?:\\.md|\\/LICENSE)$`);
const AGENT_SKILLS = skills('\\.agents');
/**
 * Exact projection paths APM 0.40.0 writes for each target (observed 2026-12-10 with both reviewed packs
 * and a local skill). Anything else a staged install writes is refused; another target's paths are
 * never compared, so their removal is never inferred.
 */
const PROJECTIONS: Record<PlanTarget, readonly RegExp[]> = {
  codex: [/^\.codex\/agents\/[a-zA-Z0-9_-]+\.toml$/, AGENT_SKILLS],
  copilot: [/^\.github\/agents\/[a-zA-Z0-9_-]+\.agent\.md$/, /^\.github\/instructions\/[a-zA-Z0-9_-]+\.instructions\.md$/, /^\.github\/prompts\/[a-zA-Z0-9_-]+\.prompt\.md$/, AGENT_SKILLS],
  claude: [/^\.claude\/(?:agents|commands|rules)\/[a-zA-Z0-9_-]+\.md$/, skills('\\.claude')],
  kiro: [/^\.kiro\/(?:agents|prompts|steering)\/[a-zA-Z0-9_-]+\.md$/, skills('\\.kiro')],
  antigravity: [AGENT_SKILLS],
  'agent-skills': [AGENT_SKILLS],
};

export interface ProjectionChange {
  path: string;
  operation: 'add' | 'replace' | 'remove' | 'unchanged' | 'blocked';
  beforeSha256?: string;
  afterSha256?: string;
  before?: string;
  after?: string;
  conflict?: string;
}
export interface ProjectionPreview {
  repository: string;
  targets: PlanTarget[];
  packs: string[];
  /** Absent only when no package is selected: APM 0.40.0 then writes no lock. */
  stagedLockSha256?: string;
  previousLockSha256?: string;
  changes: ProjectionChange[];
  digest: string;
  /** Present only after this adapter actually ran a successful staged native audit. */
  audit?: { status: 0; outputSha256: string };
  /** Deliberately not install approval: metadata merging and deployment are separate. */
  scope: 'selected-pack-projections-only';
}

function yaml(text: string): Record<string, unknown> {
  const parsed = parseDocument(text, { logLevel: 'silent' });
  if (parsed.errors.length || parsed.warnings.length) throw new Error('Unsupported APM metadata.');
  const value: unknown = parsed.toJS({ maxAliasCount: 10 });
  if (!object(value)) throw new Error('Unsupported APM metadata.');
  return value;
}
function safePath(path: string, targets: readonly PlanTarget[]): boolean {
  return path.length < 500 && !path.includes('\\') && !/[\u0000-\u001f\u007f]/.test(path)
    && !path.split('/').some((part) => !part || part === '.' || part === '..')
    && targets.some((target) => PROJECTIONS[target].some((pattern) => pattern.test(path)));
}
export function canonicalRoot(root: string): string {
  if (!isAbsolute(root) || !lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error('Select an existing local directory.');
  return realpathSync(root);
}
/** No symlink traversal, including intermediate path components. */
export function read(root: string, path: string, budget: { bytes: number }): string | undefined {
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (stat.isSymbolicLink() || (current !== join(root, path) && !stat.isDirectory())) throw new Error('Unsafe projection location.');
  }
  if (budget.bytes < LIMIT) throw new Error('Projection read budget exceeded.');
  budget.bytes -= LIMIT;
  const text = readCheckedFile(join(root, path), path, LIMIT);
  // Charge failures at the reservation; refund successful reads to their actual size.
  if (text.includes('\ufffd')) throw new Error('Unsupported projection encoding.');
  budget.bytes += LIMIT - Buffer.byteLength(text);
  return text;
}
/** `local`: compared projections the project's own local source deployed (only filled with `local`). */
interface Lock { text?: string; selected: Map<string, string>; other: Set<string>; local: Set<string> }
/**
 * `local`: the project's own (local source) projections are compared with the selected packs'
 * rather than treated as another owner's.
 */
export function lock(root: string, selected: readonly string[], budget: { bytes: number }, required: boolean, local = false, targets: readonly PlanTarget[] = ['codex']): Lock {
  const safe = (path: string) => safePath(path, targets);
  const text = read(root, 'apm.lock.yaml', budget);
  const result: Lock = { text, selected: new Map(), other: new Set(), local: new Set() };
  if (!text) { if (required) throw new Error('APM did not produce a lock.'); return result; }
  const value = yaml(text);
  if (!readableLockFormat(value) || value.apm_version !== SUPPORTED_APM_VERSION || !Array.isArray(value.dependencies) || value.dependencies.length > FILES) throw new Error('Unsupported APM lock.');
  const seen = new Set<string>();
  for (const entry of value.dependencies) {
    if (!object(entry) || typeof entry.virtual_path !== 'string' || seen.has(entry.virtual_path)) throw new Error('Ambiguous APM lock.');
    seen.add(entry.virtual_path);
    const chosen = selected.includes(entry.virtual_path);
    if (chosen && (entry.host !== 'github.com' || typeof entry.repo_url !== 'string' || entry.repo_url.toLowerCase() !== 'hybridcloudworks/proj-agentpacks' || typeof entry.materialization_repo_url !== 'string' || entry.materialization_repo_url.toLowerCase() !== 'hybridcloudworks/proj-agentpacks' || typeof entry.resolved_commit !== 'string' || !/^[a-f0-9]{40}$/.test(entry.resolved_commit) || (required && entry.resolved_commit !== REVIEWED_PACK_PINS[entry.virtual_path as PreviewPack]))) throw new Error('Unreviewed APM source.');
    hashes(entry.deployed_file_hashes, chosen ? result.selected : result.other, safe, required);
    if (chosen) {
      // APM 0.40.0 records no projections for a pack that declares none of the active targets.
      if (entry.deployed_files === undefined && entry.deployed_file_hashes === undefined) continue;
      if (!Array.isArray(entry.deployed_files) || entry.deployed_files.length > FILES || entry.deployed_files.some((path: unknown) => typeof path !== 'string')) throw new Error('Unsupported recorded projections.');
      for (const path of entry.deployed_files as string[]) if (safe(path) && !result.selected.has(path)) throw new Error('Recorded projection lacks a content hash.');
    } else recordedPaths(entry.deployed_files, result.other, safe);
  }
  if (local) {
    const owned = new Map<string, string>();
    hashes(value.local_deployed_file_hashes, owned, safe, required);
    for (const [path, hash] of owned) {
      if (result.selected.has(path) && result.selected.get(path) !== hash) throw new Error('Conflicting projection owners.');
      result.selected.set(path, hash); result.local.add(path);
    }
    const recorded = new Set<string>();
    recordedPaths(value.local_deployed_files, recorded, safe);
    for (const path of recorded) if (!owned.has(path)) throw new Error('Recorded projection lacks a content hash.');
  } else {
    hashes(value.local_deployed_file_hashes, result.other, safe);
    recordedPaths(value.local_deployed_files, result.other, safe);
  }
  if (value.deployments !== undefined) {
    if (!Array.isArray(value.deployments) || value.deployments.length > FILES) throw new Error('Unsupported deployment ownership.');
    // APM records the project's own package as owner `.`.
    const identities = [...selected.map((pack) => `hybridcloudworks/proj-agentpacks/${pack}`), ...(local ? ['.'] : [])];
    for (const deployment of value.deployments) {
      if (!object(deployment)) throw new Error('Unsupported deployment ownership.');
      if (deployment.kind !== 'project-relative' || typeof deployment.value !== 'string' || !safe(deployment.value)) continue;
      if (!Array.isArray(deployment.owners) || !deployment.owners.length || deployment.owners.some((owner: unknown) => typeof owner !== 'string' || !identities.includes(owner.toLowerCase()))) result.other.add(deployment.value);
    }
  }
  if (required && (seen.size !== selected.length || selected.some((pack) => !seen.has(pack)))) throw new Error('Unexpected staged dependencies.');
  if (result.selected.size + result.other.size > FILES) throw new Error('Projection count exceeded.');
  return result;
}
function recordedPaths(value: unknown, output: Set<string>, safe: (path: string) => boolean): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > FILES || value.some((path: unknown) => typeof path !== 'string')) throw new Error('Unsupported recorded ownership.');
  for (const path of value as string[]) if (safe(path)) output.add(path);
}
function hashes(value: unknown, output: Map<string, string> | Set<string>, safe: (path: string) => boolean, strict = false): void {
  if (value === undefined) return;
  if (!object(value) || Object.keys(value).length > FILES) throw new Error('Unsupported projection hashes.');
  for (const [path, hash] of Object.entries(value)) {
    // Other targets are outside this comparison; never infer their removal.
    if (!safe(path)) { if (strict) throw new Error('Unsupported selected projection path.'); continue; }
    if (typeof hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(hash)) throw new Error('Unsupported projection hash.');
    if (output instanceof Map) {
      if (output.has(path) && output.get(path) !== hash.slice(7)) throw new Error('Conflicting projection owners.');
      output.set(path, hash.slice(7));
    } else output.add(path);
  }
}
/**
 * Compare only reviewed pack projections of `targets` (default Codex). Neither directory is written. `previous` names the
 * packs whose recorded repository files the comparison owns (default: `selected`); a pack in
 * `previous` but not `selected` is being removed, so its unshared, unmodified files become removals.
 * With `local`, the project's own local-source projections are compared too (the stage holds the same local source).
 */
export function comparePackProjections(repository: string, staged: string, selected: readonly PreviewPack[], previous: readonly PreviewPack[] = selected, local = false, targets: readonly PlanTarget[] = ['codex']): ProjectionPreview {
  if (!planTargets(targets)) throw new Error('Unsupported plan targets.');
  requireDescriptorLocation('APM projection preview');
  const root = canonicalRoot(repository); const stage = canonicalRoot(staged);
  const budget = { bytes: TOTAL };
  const before = lock(root, previous, budget, false, local, targets); const after = lock(stage, selected, budget, selected.length > 0, local, targets);
  // Refuse unrecorded/extra generated files, rather than silently omitting a side effect.
  let count = 0;
  function walk(directory: string, prefix = '', depth = 0): void {
    if (depth > 10) throw new Error('Staged projection depth exceeded.');
    const dir = opendirSync(directory, { bufferSize: 16 });
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++count > 2000) throw new Error('Staged entry count exceeded.');
        const path = prefix + entry.name;
        // Native working state, never deployed: the package cache and (APM 0.40.0) the self-ignored install record.
        // With `local`, `.apm` is the staged copy of the local source: input, never deployed.
        if (!prefix && (entry.name === 'apm_modules' || entry.name === '.apm-local' || (local && entry.name === '.apm')) && entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (entry.isSymbolicLink()) throw new Error('Staged symlinks are unsupported.');
        if (entry.isDirectory()) walk(join(directory, entry.name), path + '/', depth + 1);
        else if (!entry.isFile() || (!['apm.yml', 'apm.lock.yaml', 'apm-policy.yml', '.gitignore'].includes(path) && !after.selected.has(path))) throw new Error('Unexpected staged output.');
      }
    } finally { dir.closeSync(); }
  }
  walk(stage);
  const changes: ProjectionChange[] = [];
  const paths = [...new Set([...before.selected.keys(), ...after.selected.keys()])].sort();
  for (const path of paths) {
    // A retained package/local primitive still owns a removed selected-pack path.
    if (!after.selected.has(path) && before.other.has(path)) continue;
    let existing: string | undefined;
    try { existing = read(root, path, budget); } catch { changes.push({ path, operation: 'blocked', conflict: 'Local file cannot be compared safely.' }); continue; }
    const next = after.selected.has(path) ? read(stage, path, budget) : undefined;
    if (after.selected.has(path) && (next === undefined || digest(next) !== after.selected.get(path))) throw new Error('Staged projection does not match its native lock hash.');
    const beforeSha256 = existing === undefined ? undefined : digest(existing);
    const afterSha256 = next === undefined ? undefined : digest(next);
    const conflict = existing !== undefined && beforeSha256 !== afterSha256 && (!before.selected.has(path) || before.selected.get(path) !== beforeSha256 || before.other.has(path));
    // APM 0.40.0 redeploys or removes a local-source projection only with a deployment receipt from
    // its own earlier install in the user's home, which a staged plan never has; without one it keeps
    // the file and refuses. Plans are never more permissive: only adding a local projection is planned.
    const localChange = existing !== undefined && beforeSha256 !== afterSha256 && !conflict && (before.local.has(path) || after.local.has(path));
    const skill = /^\.agents\/skills\/([^/]+)\//.exec(path)?.[1];
    const reason = conflict ? 'Existing instructions are modified, unmanaged or shared with a retained owner.'
      : localChange ? `Local source changed since this projection was deployed, and APM ${SUPPORTED_APM_VERSION} redeploys or removes a local skill only with its own deployment record. Move .agents/skills/${skill ?? '<skill>'}/ aside (delete it if it holds no edits), then plan again.` : undefined;
    changes.push({ path, operation: beforeSha256 === afterSha256 ? 'unchanged' : reason ? 'blocked' : next === undefined ? 'remove' : existing === undefined ? 'add' : 'replace', ...(beforeSha256 ? { beforeSha256, before: existing } : {}), ...(afterSha256 ? { afterSha256, after: next } : {}), ...(reason ? { conflict: reason } : {}) });
  }
  const snapshot = { repository: root, targets: [...targets], packs: selected.map(reference), ...(after.text ? { stagedLockSha256: digest(after.text) } : {}), ...(before.text ? { previousLockSha256: digest(before.text) } : {}), changes, scope: 'selected-pack-projections-only' as const };
  return { ...snapshot, digest: digest(JSON.stringify(snapshot)) };
}

/** Minimal environment: no inherited provider, Git, lifecycle or loader credentials/config. */
function previewEnvironment(stage: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { PATH: absolutePathEnvironment().PATH, LANG: 'C.UTF-8', APM_NO_SCRIPTS: '1', APM_NON_INTERACTIVE: '1', APM_HOME: join(stage, 'apm-home'), APM_CACHE_DIR: join(stage, 'cache'), TMPDIR: join(stage, 'temp'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  // Preserve the caller's home selector so Python and Node resolve the same hidden home.
  if (process.env.HOME) environment.HOME = process.env.HOME;
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE']) if (process.env[name]) environment[name] = process.env[name];
  return environment;
}
function succeeded(result: BoundedRunOutcome): boolean { return result.status === 0 && !result.timedOut && !result.truncated; }
/** Fixed diagnostics derived from native stderr, never a partially redacted secret-bearing snippet. */
function previewFailure(phase: 'version' | 'install' | 'audit', result: BoundedRunOutcome): Error {
  const stderr = result.stderr.toLowerCase();
  const has = (...terms: string[]) => terms.some((term) => stderr.includes(term));
  const diagnostic = has('namespace', 'operation not permitted', 'bwrap:') ? 'Linux sandbox/namespace setup failed; check bubblewrap and host policy.'
    : has('proxy', 'certificate', 'tls', 'ssl', 'resolve host', 'network', 'connection') ? 'Native network/TLS/proxy operation failed; check configured connectivity and certificate trust.'
      : has('permission denied', 'no such file', 'not found') ? 'Native executable/path access failed; check absolute PATH and binaries outside the hidden home.'
        : phase === 'version' ? `Native version check did not establish APM ${SUPPORTED_APM_VERSION}.` : `Native command failed; inspect package/policy compatibility with APM ${SUPPORTED_APM_VERSION}.`;
  return new Error(`APM preview ${phase} failed (exit ${result.status ?? 'unknown'}${result.timedOut ? ', timeout' : ''}${result.truncated ? ', output limit' : ''}). ${diagnostic} Native output SHA-256: ${result.sha256}. No repository files were changed.`);
}
function inside(root: string, path: string): boolean {
  const offset = relative(root, path);
  return !isAbsolute(offset) && offset !== '..' && !offset.startsWith('..' + sep);
}
/** Resolve existing ancestry without creating the missing private directories. */
function prospectiveCanonical(path: string): string {
  const suffix: string[] = [];
  let ancestor = path;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) { suffix.unshift(basename(ancestor)); ancestor = dirname(ancestor); }
  return join(realpathSync(ancestor), ...suffix);
}

export interface StagedInstall {
  comparison: ProjectionPreview;
  audit: { status: 0; outputSha256: string };
  /** Exact staged bytes of the native metadata files named in `capture`, read before staging is removed. */
  captured: Record<string, string | undefined>;
}
const STAGING_ONLY = new Set(['apm-policy.yml']);
const POLICY = 'name: code-conductor-preview\nversion: "1"\nenforcement: block\nfetch_failure: block\ndependencies:\n  require_pinned_constraint: true\ncompilation:\n  source_attribution: true\nsecurity:\n  integrity:\n    require_hashes: true\n  audit:\n    fail_on_drift: true\n';

/**
 * Explicit network operation in a read-only filesystem sandbox; never touches the selected repository.
 * `files` are written into the private stage (an `apm.yml` is required); the strict staging policy is added here.
 * `selected` may be empty only when `previous` is not: the plan removes the last declared pack. Only then
 * may `files` hold the repository's `apm.lock.yaml`, for native APM to rewrite in place (`keepsEmptyLock`).
 * With `local`, `files` may also hold validated local source (`LOCAL_SOURCE` paths), and the
 * project's local-source projections are compared with the packs'. `targets` must be the targets the
 * staged `apm.yml` declares; APM deploys to exactly those.
 */
export async function stagedNativeInstall(repository: string, selected: readonly PreviewPack[], files: Readonly<Record<string, string>>, capture: readonly string[] = [], previous: readonly PreviewPack[] = selected, local = false, targets: readonly PlanTarget[] = ['codex']): Promise<StagedInstall> {
  requireDescriptorLocation('APM projection preview');
  const root = canonicalRoot(repository);
  const catalog = (packs: readonly PreviewPack[]) => packs.length <= PREVIEW_PACKS.length && new Set(packs).size === packs.length && packs.every((pack) => PREVIEW_PACKS.includes(pack));
  if (!catalog(selected) || !catalog(previous) || (!selected.length && !previous.length)) throw new Error('Select reviewed packs from the fixed catalog.');
  if (!planTargets(targets)) throw new Error('Unsupported plan targets.');
  if (typeof files['apm.yml'] !== 'string' || Object.keys(files).some((name) => !['apm.yml', '.gitignore'].includes(name) && !(local && LOCAL_SOURCE.test(name)) && !(name === 'apm.lock.yaml' && !selected.length))) throw new Error('Unsupported staged input.');
  const apm = resolveExecutable('apm').path; const bwrap = resolveExecutable('bwrap').path;
  if (!apm || !bwrap) throw new Error(`Preview requires APM ${SUPPORTED_APM_VERSION} and bubblewrap on absolute PATH entries.`);
  // Refuse unsupported local metadata before allocating staging or using the network.
  // Comparison re-reads it after native work, so this is never a freshness claim.
  lock(root, previous, { bytes: TOTAL }, false, local, targets);
  // Reject before conductorTempDirectory creates or chmods anything, including
  // existing symlink ancestry and child names beginning with two dots.
  if (inside(root, prospectiveCanonical(join(conductorHome(), 'tmp')))) throw new Error('Private staging must be outside the selected repository.');
  const scratch = realpathSync(conductorTempDirectory('cc-apm-preview-'));
  const stage = join(scratch, 'project');
  // Bubblewrap binds must not accidentally grant write access to a selected repository.
  if (inside(root, scratch)) { rmSync(scratch, { recursive: true, force: true }); throw new Error('Private staging must be outside the selected repository.'); }
  try {
    for (const name of ['project', 'apm-home', 'cache', 'temp']) mkdirSync(join(scratch, name), { mode: 0o700 });
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(stage, name)), { recursive: true, mode: 0o700 });
      writeFileSync(join(stage, name), text, { mode: 0o600, flag: 'wx' });
    }
    writeFileSync(join(stage, 'apm-policy.yml'), POLICY, { mode: 0o600 });
    const sandbox = ['--ro-bind', '/', '/', '--tmpfs', homedir(), '--bind', scratch, scratch, '--unshare-user', '--unshare-pid', '--die-with-parent', '--new-session', '--proc', '/proc', '--dev', '/dev', '--chdir', stage, '--', apm];
    const execute = (args: string[], timeoutMs: number) => runIsolated(bwrap, [...sandbox, ...args], { cwd: stage, env: previewEnvironment(scratch), timeoutMs, maxBytes: LIMIT });
    const version = await execute(['--version'], 5000);
    if (!succeeded(version) || !reportsSupportedApm(version.stdout)) throw previewFailure('version', version);
    const install = await execute(['install', '--only', 'apm', '--no-trust-bin', '--target', targets.join(',')], 600000);
    if (!succeeded(install)) throw previewFailure('install', install);
    const audit = await execute(['audit', '--ci', '--policy', './apm-policy.yml', '--no-fail-fast'], 120000);
    if (!succeeded(audit)) throw previewFailure('audit', audit);
    const comparison = comparePackProjections(root, stage, selected, previous, local, targets);
    const budget = { bytes: 4 * LIMIT };
    const captured = Object.fromEntries(capture.map((name) => {
      if (STAGING_ONLY.has(name) || !['apm.yml', 'apm.lock.yaml', '.gitignore'].includes(name)) throw new Error('Unsupported staged capture.');
      return [name, read(stage, name, budget)];
    }));
    return { comparison, audit: { status: 0 as const, outputSha256: audit.sha256 }, captured };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/**
 * Native `apm audit` of the repository itself, with the reviewed pack policy, in the same sandbox:
 * the repository is mounted read-only, so the audit can observe the deployment but never change it.
 */
export async function auditRepositoryReadOnly(repository: string): Promise<{ status: number | null; passed: boolean; outputSha256: string }> {
  requireDescriptorLocation('APM deployment audit');
  const root = canonicalRoot(repository);
  const apm = resolveExecutable('apm').path; const bwrap = resolveExecutable('bwrap').path;
  if (!apm || !bwrap) throw new Error(`Audit requires APM ${SUPPORTED_APM_VERSION} and bubblewrap on absolute PATH entries.`);
  if (inside(root, prospectiveCanonical(join(conductorHome(), 'tmp')))) throw new Error('Private staging must be outside the selected repository.');
  const scratch = realpathSync(conductorTempDirectory('cc-apm-audit-'));
  if (inside(root, scratch)) { rmSync(scratch, { recursive: true, force: true }); throw new Error('Private staging must be outside the selected repository.'); }
  try {
    for (const name of ['apm-home', 'cache', 'temp']) mkdirSync(join(scratch, name), { mode: 0o700 });
    const policy = join(scratch, 'apm-policy.yml');
    writeFileSync(policy, POLICY, { mode: 0o600 });
    const sandbox = ['--ro-bind', '/', '/', '--tmpfs', homedir(), '--bind', scratch, scratch, '--unshare-user', '--unshare-pid', '--die-with-parent', '--new-session', '--proc', '/proc', '--dev', '/dev', '--chdir', root, '--', apm];
    const execute = (args: string[], timeoutMs: number) => runIsolated(bwrap, [...sandbox, ...args], { cwd: root, env: previewEnvironment(scratch), timeoutMs, maxBytes: LIMIT });
    const version = await execute(['--version'], 5000);
    if (!succeeded(version) || !reportsSupportedApm(version.stdout)) throw previewFailure('version', version);
    const audit = await execute(['audit', '--ci', '--policy', policy, '--no-fail-fast'], 120000);
    return { status: audit.status, passed: succeeded(audit), outputSha256: audit.sha256 };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/** Selected-pack projection comparison only; the synthetic manifest is never a proposed repository file. */
export async function previewPacks(repository: string, selected: readonly PreviewPack[]): Promise<ProjectionPreview> {
  const manifest = stringify({ name: 'code-conductor-pack-preview', version: '0.1.0', description: 'Isolated selected-pack projection comparison', author: 'Code Conductor', license: 'Apache-2.0', targets: ['codex'], dependencies: { apm: selected.map(reference), mcp: [] }, executables: { allow: {} }, compilation: { source_attribution: true } });
  const { comparison, audit } = await stagedNativeInstall(repository, selected, { 'apm.yml': manifest });
  const snapshot = { ...comparison, audit };
  return { ...snapshot, digest: digest(JSON.stringify({ ...snapshot, digest: undefined })) };
}
