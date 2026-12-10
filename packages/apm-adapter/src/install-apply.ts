import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ApprovalGate, type Approver, type ApprovalOutcome } from '@code-conductor/policy';
import { conductorHome } from '@code-conductor/core/home';
import { resolveExecutable } from '@code-conductor/core/processes';
import { requireDescriptorLocation } from '@code-conductor/context-optimizer/checked-read';
import { INSTALL_ACTIONS, localSourceFiles, planPackInstall, readLocalSource, type InstallAction, type InstallPlan } from './install-plan.js';
import { auditRepositoryReadOnly, canonicalRoot, read, type PreviewPack } from './projection-preview.js';

/**
 * Apply a staged install plan (issue #142, slice C; ADR 0018 §5, §8, §9). The plan is recomputed and
 * must match the digest the person reviewed; a fresh approval bound to that digest, the current bytes
 * and modes of every planned path and the APM executable is required immediately before any write;
 * exactly the planned bytes are written, lock last; every written file is re-hashed; and the native
 * audit of the repository must pass. On failure, only files still holding this attempt's bytes are
 * restored, so a later human edit is never overwritten; anything else is reported for inspection.
 */
export class PlanRefusal extends Error {}

export interface AppliedFile { path: string; operation: 'add' | 'replace' | 'remove'; sha256?: string }
export interface InstallApplication {
  status: 'applied' | 'not-approved';
  repository: string;
  action: InstallAction;
  pack: string;
  planDigest: string;
  approvals: ApprovalOutcome['records'];
  written: AppliedFile[];
  /** Directories left empty by removed files and then removed, after the audit passed. */
  removedDirectories?: string[];
  audit?: { status: 0; outputSha256: string };
  /** Owner-private record of the before-state and each phase; present once anything may be written. */
  evidence?: string;
}
export interface ApplyOptions {
  /** What the reviewed plan does to the pack; defaults to `add`. */
  action?: InstallAction;
  approver?: Approver;
  ttlMs?: number;
  now?: () => number;
  /** Where the private evidence record is kept; defaults to `<conductor home>/apm-install`. */
  evidenceDirectory?: string;
  /** Injection points for tests; production uses the staged native planner, the resolved APM executable and the read-only native audit. */
  plan?: (repository: string, pack: PreviewPack, action: InstallAction) => Promise<InstallPlan>;
  audit?: (repository: string) => Promise<{ passed: boolean; status: number | null; outputSha256: string }>;
  apmIdentity?: () => string;
}

const LIMIT = 1024 * 1024;
const NEW_FILE_MODE = 0o600; // ADR 0018 §7: new artifacts default owner-private.
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
interface Step { path: string; operation: 'add' | 'replace' | 'remove'; beforeSha256?: string; after?: string; afterSha256?: string }

/** Projections first; `.gitignore`, then `apm.yml`, then `apm.lock.yaml` last, so the lock is never ahead of its files. */
function steps(plan: InstallPlan): Step[] {
  const projections = plan.projections.filter((change) => change.operation === 'add' || change.operation === 'replace' || change.operation === 'remove')
    .map((change): Step => ({ path: change.path, operation: change.operation as Step['operation'], ...(change.beforeSha256 ? { beforeSha256: change.beforeSha256 } : {}), ...(change.after !== undefined ? { after: change.after, afterSha256: change.afterSha256! } : {}) }));
  const order = ['.gitignore', 'apm.yml', 'apm.lock.yaml'];
  const metadata = plan.metadata.filter((change) => change.operation !== 'unchanged').sort((a, b) => order.indexOf(a.path) - order.indexOf(b.path))
    .map((change): Step => ({ path: change.path, operation: change.operation as Step['operation'], ...(change.beforeSha256 ? { beforeSha256: change.beforeSha256 } : {}), ...(change.after !== undefined ? { after: change.after, afterSha256: change.afterSha256! } : {}) }));
  return [...projections, ...metadata];
}
const plannedPaths = (plan: InstallPlan) => [...new Set([...plan.metadata.map((change) => change.path), ...plan.projections.map((change) => change.path)])].sort();

/** Content (and, for approval, permission bits) of every planned path; absence is recorded. Never follows symlinks. */
function state(root: string, plan: InstallPlan, modes: boolean): string {
  const budget = { bytes: 64 * LIMIT };
  return sha(JSON.stringify(plannedPaths(plan).map((path) => {
    const text = read(root, path, budget);
    if (text === undefined) return [path, null];
    return modes ? [path, sha(text), (lstatSync(join(root, path)).mode & 0o7777).toString(8)] : [path, sha(text)];
  })));
}
/** Paths and hashes of the project's current local source; the plan records the ones it staged. */
function localState(root: string): string {
  try { return sha(JSON.stringify(localSourceFiles(readLocalSource(root)))); } catch (error) {
    throw new PlanRefusal(`Local source under .apm can no longer be read as planned; nothing was written. ${error instanceof Error ? error.message : ''}`.trim());
  }
}
const plannedLocalState = (plan: InstallPlan) => sha(JSON.stringify(plan.localSource ?? []));
function plannedState(plan: InstallPlan): string {
  const before = new Map<string, string | undefined>([...plan.metadata, ...plan.projections].map((change) => [change.path, change.beforeSha256]));
  return sha(JSON.stringify(plannedPaths(plan).map((path) => before.get(path) === undefined ? [path, null] : [path, before.get(path)])));
}

/** `<absolute path> sha256:<hex>` of the APM executable that planning and audit resolve. */
function apmExecutableIdentity(): string {
  const path = resolveExecutable('apm').path;
  if (!path) throw new PlanRefusal('APM is not on an absolute PATH entry; nothing was written.');
  const hash = createHash('sha256'); const buffer = Buffer.alloc(LIMIT);
  const descriptor = openSync(path, 'r');
  try {
    let total = 0;
    for (let size = readSync(descriptor, buffer); size > 0; size = readSync(descriptor, buffer)) {
      total += size; if (total > 1024 * LIMIT) throw new PlanRefusal('The APM executable is unexpectedly large; nothing was written.');
      hash.update(buffer.subarray(0, size));
    }
  } finally { closeSync(descriptor); }
  return `${path} sha256:${hash.digest('hex')}`;
}

class Evidence {
  readonly path: string;
  readonly #record: Record<string, unknown>;
  constructor(directory: string, plan: InstallPlan, base: Record<string, unknown>) {
    mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(directory, 0o700);
    this.path = join(directory, `${new Date().toISOString().replace(/[:.]/g, '-')}-${plan.digest.slice(0, 12)}.json`);
    this.#record = { version: 1, planDigest: plan.digest, action: plan.action, pack: plan.pack, ...base };
  }
  write(update: Record<string, unknown>): void {
    Object.assign(this.#record, update, { updatedAt: new Date().toISOString() });
    writeFileSync(this.path, `${JSON.stringify(this.#record, null, 2)}\n`, { mode: 0o600 });
  }
}

/** Writes and removals inside the repository only: real-directory ancestry, no symlink targets, atomic rename. */
class Writer {
  readonly #created: string[] = [];
  readonly #undo: { path: string; before?: string; written?: string; mode?: number }[] = [];
  constructor(private readonly root: string) {}
  #ancestry(path: string): void {
    let current = this.root;
    for (const part of path.split('/').slice(0, -1)) {
      current = join(current, part);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat) { mkdirSync(current, { mode: 0o755 }); this.#created.push(current); continue; }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`refusing to write through ${path}: an ancestor is not a real directory`);
    }
  }
  apply(step: Step, before: string | undefined): void {
    const target = join(this.root, step.path);
    this.#ancestry(step.path);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new Error(`refusing to replace ${step.path}: it is not a regular file`);
    // Recorded before acting, so a failure inside this very step is also considered for restoration.
    this.#undo.push({ path: step.path, ...(before !== undefined ? { before } : {}), ...(step.afterSha256 ? { written: step.afterSha256 } : {}), ...(stat ? { mode: stat.mode & 0o777 } : {}) });
    if (step.operation === 'remove') { if (stat) unlinkSync(target); return; }
    const temporary = join(dirname(target), `.${basename(target)}.cc-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, step.after!, { flag: 'wx', mode: stat ? stat.mode & 0o777 : NEW_FILE_MODE });
      renameSync(temporary, target);
    } catch (error) { try { unlinkSync(temporary); } catch { /* not created */ } throw error; }
  }
  /**
   * Newest first. A path is restored only while it still holds exactly what this attempt left there
   * (the written bytes, or absence after a removal); anything else is a later edit and is left alone.
   */
  restore(): { restored: string[]; inspect: string[] } {
    const restored: string[] = []; const inspect: string[] = [];
    for (const entry of [...this.#undo].reverse()) {
      const target = join(this.root, entry.path);
      try {
        const stat = lstatSync(target, { throwIfNoEntry: false });
        let current: string | undefined;
        if (stat) { if (stat.isSymbolicLink() || !stat.isFile()) { inspect.push(entry.path); continue; } current = read(this.root, entry.path, { bytes: 2 * LIMIT }); }
        const currentSha = current === undefined ? undefined : sha(current);
        const beforeSha = entry.before === undefined ? undefined : sha(entry.before);
        if (currentSha === beforeSha) { restored.push(entry.path); continue; }
        if (currentSha !== entry.written) { inspect.push(entry.path); continue; }
        if (entry.before === undefined) unlinkSync(target);
        else {
          const temporary = join(dirname(target), `.${basename(target)}.cc-${randomUUID()}.tmp`);
          // A removed file is gone, so its mode comes from the record taken before it was removed.
          writeFileSync(temporary, entry.before, { flag: 'wx', mode: stat ? stat.mode & 0o777 : entry.mode ?? NEW_FILE_MODE }); renameSync(temporary, target);
        }
        restored.push(entry.path);
      } catch { inspect.push(entry.path); }
    }
    for (const directory of [...this.#created].reverse()) { try { rmdirSync(directory); } catch { /* not empty: something else lives there */ } }
    return { restored, inspect };
  }
}

/**
 * Client folders APM 0.40.0 keeps once a removal empties them (observed 2026-12-10 for all six plan
 * targets); `.agents` and every folder below a client folder are removed as native APM removes them.
 */
const KEPT_CLIENT_FOLDERS = new Set(['.claude', '.codex', '.github', '.kiro']);
/**
 * After a verified removal: remove directories its removed files left empty, deepest first, up to but
 * not including the repository root and the client folders APM keeps (`KEPT_CLIENT_FOLDERS`).
 * A directory that still holds anything is left alone; nothing is ever removed recursively.
 */
function removeEmptiedDirectories(root: string, removed: readonly string[]): string[] {
  const candidates = new Set<string>();
  for (const path of removed) {
    const parts = path.split('/').slice(0, -1);
    for (let depth = parts.length; depth > 0; depth -= 1) {
      const directory = parts.slice(0, depth).join('/');
      if (!KEPT_CLIENT_FOLDERS.has(directory)) candidates.add(directory);
    }
  }
  const removedDirectories: string[] = [];
  for (const directory of [...candidates].sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a))) {
    const target = join(root, directory);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    try { rmdirSync(target); removedDirectories.push(directory); } catch { /* not empty, or not ours to remove */ }
  }
  return removedDirectories;
}

function failed(cause: string, writer: Writer, evidence: Evidence): Error {
  const { restored, inspect } = writer.restore();
  evidence.write({ phase: inspect.length ? 'needs-inspection' : 'restored', error: cause, restored, inspect });
  return new Error(inspect.length
    ? `${cause} Not installed. These paths no longer hold what this attempt wrote, or could not be restored, and were left as they are: ${inspect.join(', ')}. Inspect them with the before-state in ${evidence.path} before planning again.`
    : `${cause} Not installed: every file this attempt wrote was restored, and the repository is as it was. Evidence: ${evidence.path}`);
}

export async function applyPackInstall(repository: string, pack: PreviewPack, planDigest: string, options: ApplyOptions = {}): Promise<InstallApplication> {
  requireDescriptorLocation('APM install apply');
  if (!/^[a-f0-9]{64}$/.test(planDigest)) throw new PlanRefusal('Pass the full 64-character plan digest from `ccon apm-install --plan`.');
  const action = options.action ?? 'add';
  if (!INSTALL_ACTIONS.includes(action)) throw new PlanRefusal('Choose add, update or remove.');
  const root = canonicalRoot(repository);
  const plan = await (options.plan ?? planPackInstall)(root, pack, action);
  // The digest covers the action too; this only turns a mismatched flag into a readable refusal.
  if (plan.action !== action || plan.name !== pack) throw new PlanRefusal(`The recomputed plan is not a plan to ${action} ${pack}; nothing was written.`);
  if (plan.digest !== planDigest) throw new PlanRefusal(`The plan changed since it was reviewed (now ${plan.digest}). Review the new plan; nothing was written.`);
  if (plan.blocked.length) throw new PlanRefusal(`The plan is blocked; nothing was written: ${plan.blocked.join('; ')}`);
  const work = steps(plan);
  if (!work.length) return { repository: root, action, pack: plan.pack, planDigest: plan.digest, approvals: [], status: 'applied', written: [] };
  const identity = options.apmIdentity ?? apmExecutableIdentity;
  // Resolved inside the approval context, so the gate's rebuild re-hashes it: a swapped binary is a changed context.
  let apm = '';
  const counts = (operation: Step['operation']) => work.filter((step) => step.operation === operation).length;
  const gate = new ApprovalGate({ ...(options.approver ? { approver: options.approver } : {}), ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}), ...(options.now ? { now: options.now } : {}) });
  const outcome = await gate.authorize(() => [{
    action: 'deployment',
    runId: `apm-install-${plan.digest.slice(0, 12)}`,
    taskId: 'apm-install',
    repository: root,
    revision: plan.digest,
    recipient: `repository ${root}`,
    bindings: { planDigest: plan.digest, action, pack: plan.pack, ...(plan.from ? { from: plan.from } : {}), apm: (apm = identity()), repositoryState: state(root, plan, true), localSource: localState(root), files: work.map((step) => `${step.operation} ${step.path}`).join('\n') },
    summary: `${action === 'add' ? 'Add' : action === 'update' ? `Update ${plan.from ?? 'the declared commit'} to` : 'Remove'} ${plan.pack}: write ${work.length} file change(s) (${counts('add')} add, ${counts('replace')} replace, ${counts('remove')} remove), exactly as planned by APM ${plan.apmVersion} in staging, then audit the repository natively. Nothing outside these paths is written.`,
  }]);
  const result = { repository: root, action, pack: plan.pack, planDigest: plan.digest, approvals: outcome.records };
  if (!outcome.approved) return { ...result, status: 'not-approved', written: [] };

  // The approval bound the state it saw; that state must still be the one the plan was computed from.
  if (state(root, plan, false) !== plannedState(plan)) throw new PlanRefusal('Repository files changed since the plan was computed; nothing was written. Plan again.');
  if (localState(root) !== plannedLocalState(plan)) throw new PlanRefusal('Local source under .apm changed since the plan was computed; nothing was written. Plan again.');
  const budget = { bytes: 64 * LIMIT };
  const before = new Map(work.map((step) => [step.path, read(root, step.path, budget)]));
  const evidence = new Evidence(options.evidenceDirectory ?? join(conductorHome(), 'apm-install'), plan, { repository: root, apm, approvals: outcome.records });
  // Before-state first: if anything after this point is interrupted, the owner can see and recover it.
  evidence.write({ phase: 'writing', before: work.map((step) => ({ path: step.path, operation: step.operation, beforeSha256: step.beforeSha256 ?? null, ...(before.get(step.path) !== undefined ? { before: before.get(step.path) } : {}), afterSha256: step.afterSha256 ?? null })) });
  const writer = new Writer(root);
  try {
    for (const step of work) {
      const current = read(root, step.path, budget);
      if ((current === undefined ? undefined : sha(current)) !== step.beforeSha256) throw new Error(`${step.path} changed while applying`);
      writer.apply(step, current);
    }
  } catch (error) { throw failed(`Applying the plan failed (${error instanceof Error ? error.message : 'unknown error'}).`, writer, evidence); }
  const verify = { bytes: 64 * LIMIT };
  const mismatched = work.filter((step) => { const text = read(root, step.path, verify); return (text === undefined ? undefined : sha(text)) !== step.afterSha256; });
  if (mismatched.length) throw failed(`Written files do not match the plan: ${mismatched.map((step) => step.path).join(', ')}.`, writer, evidence);
  evidence.write({ phase: 'auditing' });
  let audit: Awaited<ReturnType<NonNullable<ApplyOptions['audit']>>>;
  try { audit = await (options.audit ?? auditRepositoryReadOnly)(root); }
  catch (error) { throw failed(`The native audit could not run (${error instanceof Error ? error.message : 'unknown error'}).`, writer, evidence); }
  if (!audit.passed) throw failed(`The native audit of the written files failed (exit ${audit.status ?? 'unknown'}, output SHA-256 ${audit.outputSha256}).`, writer, evidence);
  // ADR 0018 §8: the audit is bound to the deployed hashes, rechecked after it ran.
  const after = { bytes: 64 * LIMIT };
  const drifted = work.filter((step) => { const text = read(root, step.path, after); return (text === undefined ? undefined : sha(text)) !== step.afterSha256; });
  if (drifted.length) {
    evidence.write({ phase: 'needs-inspection', error: 'Files changed during the audit.', inspect: drifted.map((step) => step.path) });
    throw new Error(`Files changed while the audit ran, so the audit does not describe them: ${drifted.map((step) => step.path).join(', ')}. Not reported as installed; nothing was restored. Evidence: ${evidence.path}`);
  }
  const written = work.map((step) => ({ path: step.path, operation: step.operation, ...(step.afterSha256 ? { sha256: step.afterSha256 } : {}) }));
  const removedDirectories = removeEmptiedDirectories(root, work.filter((step) => step.operation === 'remove').map((step) => step.path));
  evidence.write({ phase: 'installed', written, ...(removedDirectories.length ? { removedDirectories } : {}), audit: { status: 0, outputSha256: audit.outputSha256 } });
  return { ...result, status: 'applied', written, ...(removedDirectories.length ? { removedDirectories } : {}), audit: { status: 0, outputSha256: audit.outputSha256 }, evidence: evidence.path };
}
