import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { conductorHome } from '@code-conductor/core/home';
import { readBoundedFile } from '@code-conductor/policy/bounded-read';
import { SUPPORTED_APM_VERSION, readableLockFormat } from './pins.js';
import { parsePackReference } from './pack-reference.js';

export interface PackRecord { reference: string; name: string; commit?: string; version?: string; state: 'declared' | 'locked' | 'mismatch' | 'unsupported'; projections: string[]; fileHashes?: Record<string, string> }
export interface PackInventory { manifestSha256?: string; lockSha256?: string; apmVersion?: string; targets: string[]; packs: PackRecord[]; diagnostics: string[] }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function strings(value: unknown): string[] { return Array.isArray(value) && value.length <= 1000 && value.every((item) => typeof item === 'string' && item.length <= 1000) ? value : []; }
function document(root: string, name: string): { value: Record<string, unknown>; sha256: string } | undefined {
  const path = join(root, name);
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const bytes = readBoundedFile(path, 1048576);
  const parsed = parseDocument(bytes.toString('utf8'), { logLevel: 'silent' });
  if (parsed.errors.length || parsed.warnings.length) throw new Error('Unsupported YAML metadata.');
  const value: unknown = parsed.toJS({ maxAliasCount: 20 });
  if (!object(value)) throw new Error(`${name} must contain an object.`);
  return { value, sha256: createHash('sha256').update(bytes).digest('hex') };
}
/** Bounded local metadata only. A lock or matching pin is never an integrity audit. */
export function packInventory(root: string): PackInventory {
  const result: PackInventory = { targets: [], packs: [], diagnostics: [] };
  try {
    const manifest = document(root, 'apm.yml'); const lock = document(root, 'apm.lock.yaml');
    result.manifestSha256 = manifest?.sha256; result.lockSha256 = lock?.sha256;
    const targets = manifest?.value.targets;
    if (targets !== undefined && (!Array.isArray(targets) || strings(targets).length !== targets.length)) throw new Error('Unsupported target list.');
    result.targets = strings(targets);
    if (result.targets.some((target) => !['copilot', 'claude', 'codex', 'kiro', 'antigravity', 'agent-skills'].includes(target))) throw new Error('Unsupported target.');
    result.apmVersion = typeof lock?.value.apm_version === 'string' && /^\d+\.\d+\.\d+$/.test(lock.value.apm_version) && lock.value.apm_version.length < 40 ? lock.value.apm_version : undefined;
    if (lock && !readableLockFormat(lock.value)) throw new Error('Unsupported lock format.');
    const dependencies = manifest?.value.dependencies;
    if (dependencies !== undefined && !object(dependencies)) throw new Error('Unsupported dependencies.');
    const declared = object(dependencies) ? dependencies.apm : undefined;
    if (declared !== undefined && (!Array.isArray(declared) || strings(declared).length !== declared.length)) throw new Error('Unsupported manifest dependency list.');
    const locked = lock?.value.dependencies;
    if (locked !== undefined && (!Array.isArray(locked) || locked.length > 1000 || !locked.every(object))) throw new Error('Unsupported lock dependency list.');
    for (const reference of strings(declared)) {
      const parsed = parsePackReference(reference);
      const match = parsed ? [reference, parsed.name, parsed.commit] as const : undefined;
      if (!match) { result.packs.push({ reference: 'Unsupported reference (inspect apm.yml)', name: 'Unsupported package reference', state: 'unsupported', projections: [] }); continue; }
      const candidates = (locked as Record<string, unknown>[] | undefined)?.filter((item) => item.virtual_path === match[1]) ?? [];
      if (candidates.length > 1) throw new Error('Ambiguous lock association.');
      const entry = candidates[0];
      const mirror = entry?.host === 'github.com' && typeof entry.repo_url === 'string' && entry.repo_url.toLowerCase() === 'hybridcloudworks/proj-agentpacks' && typeof entry.materialization_repo_url === 'string' && entry.materialization_repo_url.toLowerCase() === 'hybridcloudworks/proj-agentpacks';
      const commit = typeof entry?.resolved_commit === 'string' && /^[a-f0-9]{40}$/.test(entry.resolved_commit) ? entry.resolved_commit : undefined;
      const projections = strings(entry?.deployed_files);
      if (entry?.deployed_files !== undefined && (!Array.isArray(entry.deployed_files) || projections.length !== entry.deployed_files.length)) throw new Error('Unsupported projection list.');
      if (projections.some((path) => path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => !part || part === '.' || part === '..') || /[\u0000-\u001f\u007f]/.test(path))) throw new Error('Unsafe projection path.');
      const hashes = entry?.deployed_file_hashes;
      if (hashes !== undefined && (!object(hashes) || Object.keys(hashes).length > 1000 || Object.entries(hashes).some(([path, hash]) => !projections.includes(path) || typeof hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(hash)))) throw new Error('Unsupported recorded file hashes.');
      result.packs.push({ reference, name: match[1]!, ...(commit ? { commit } : {}), ...(typeof entry?.version === 'string' ? { version: entry.version } : {}), state: !entry ? 'declared' : mirror && commit === match[2]!.toLowerCase() ? 'locked' : 'mismatch', projections, ...(object(hashes) ? { fileHashes: hashes as Record<string, string> } : {}) });
    }
    if (lock && !manifest) result.diagnostics.push('Lock exists without apm.yml. No pack association inferred.');
    if (lock && result.apmVersion !== SUPPORTED_APM_VERSION) result.diagnostics.push(`Lock was not produced by the supported APM ${SUPPORTED_APM_VERSION}.`);
    if (result.packs.some((item) => item.state === 'unsupported')) result.diagnostics.push('Only reviewed Agent Packs mirror references pinned to a full commit are supported by this view.');
  } catch { result.diagnostics.push('APM metadata could not be read safely. Check syntax, symlinks and the 1 MiB file limit.'); }
  return result;
}

/**
 * How a set of deployed files compares with the hashes recorded for them. Content comparison only, never an
 * audit, and for display: a concurrent swap of a folder between the checks and the read is not excluded.
 * `unhashed` counts deployed paths the lock lists without a hash; `limited` means the check stopped early.
 */
export interface ProjectionDrift { checked: number; changed: string[]; missing: string[]; unreadable: string[]; unhashed: number; limited: boolean }
/** One allowance shared by every comparison in a refresh, so many packs cannot multiply the work. */
export interface DriftBudget { files: number; bytes: number }
export const driftBudget = (): DriftBudget => ({ files: 1000, bytes: 64 * 1048576 });
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const HEX64 = /^[a-f0-9]{64}$/;

/**
 * Compare `expected` (path to SHA-256 hex, or null for a path that must be absent) with the repository.
 * Never follows a symlink; a path that cannot be checked safely is reported, never an error.
 */
export function compareFiles(root: string, expected: Readonly<Record<string, string | null>>, budget: DriftBudget = driftBudget()): ProjectionDrift {
  const result: ProjectionDrift = { checked: 0, changed: [], missing: [], unreadable: [], unhashed: 0, limited: false };
  const entries = Object.entries(expected);
  let base: string;
  try { base = realpathSync(root); } catch { result.unreadable.push(...entries.map(([path]) => path)); return result; }
  for (const [path, recorded] of entries) {
    if (budget.files <= 0 || budget.bytes <= 0) { result.limited = true; break; }
    budget.files -= 1;
    if (path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => !part || part === '.' || part === '..')) { result.unreadable.push(path); continue; }
    try {
      let current = base; let state: 'file' | 'missing' | 'unsafe' = 'file'; let size = 0;
      const target = join(base, path);
      for (const part of path.split('/')) {
        current = join(current, part);
        const stat = lstatSync(current, { throwIfNoEntry: false });
        if (!stat) { state = 'missing'; break; }
        if (stat.isSymbolicLink() || (current === target ? !stat.isFile() : !stat.isDirectory())) { state = 'unsafe'; break; }
        if (current === target) size = stat.size;
      }
      // A path removed by an apply must still be absent; anything there now is a change.
      if (recorded === null) { result.checked += 1; if (state !== 'missing') result.changed.push(path); continue; }
      if (state === 'missing') { result.missing.push(path); continue; }
      if (state === 'unsafe') { result.unreadable.push(path); continue; }
      // The read is held to what is left of the shared allowance; a file larger than that ends the check.
      if (size > budget.bytes) { result.limited = true; break; }
      const data = readBoundedFile(target, Math.max(1, Math.min(1048576, budget.bytes)));
      budget.bytes -= data.length;
      result.checked += 1;
      if (sha256(data) !== recorded) result.changed.push(path);
    } catch { result.unreadable.push(path); }
  }
  return result;
}

/** A pack's deployed files against the hashes its lock entry records; undefined when the lock records none. */
export function projectionDrift(root: string, pack: PackRecord, budget: DriftBudget = driftBudget()): ProjectionDrift | undefined {
  if (!pack.fileHashes || !Object.keys(pack.fileHashes).length) return undefined;
  const expected: Record<string, string> = {};
  for (const [path, hash] of Object.entries(pack.fileHashes)) expected[path] = typeof hash === 'string' ? hash.replace(/^sha256:/, '') : '';
  const drift = compareFiles(root, expected, budget);
  // APM lists a skill's folder as deployed and hashes the files in it; a folder whose files are hashed is covered.
  // Every folder above a hashed file, indexed once, so the cost grows with the paths, not their product.
  const covered = new Set<string>();
  for (const file of Object.keys(expected)) for (let at = file.lastIndexOf('/'); at > 0; at = file.lastIndexOf('/', at - 1)) covered.add(file.slice(0, at));
  const withoutTrailingSlash = (path: string) => { let end = path.length; while (end > 0 && path[end - 1] === '/') end -= 1; return path.slice(0, end); };
  drift.unhashed = pack.projections.filter((path) => !(path in expected) && !covered.has(withoutTrailingSlash(path))).length;
  return drift;
}
export const driftCount = (drift: ProjectionDrift) => drift.changed.length + drift.missing.length + drift.unreadable.length;

/**
 * The newest apply for this repository whose native audit passed, from the owner-private evidence records.
 * `files` holds the paths that apply changed: the SHA-256 it wrote, or null for a path it removed.
 */
export interface VerifiedInstall { at: string; planDigest: string; action: string; pack: string; auditSha256: string; files: Record<string, string | null> }
const EVIDENCE_FILES = 200;
const EVIDENCE_RECORD_BYTES = 32 * 1048576;
const EVIDENCE_TOTAL_BYTES = 64 * 1048576;
/** Owner-only, as the writer creates it: owned by this user and not open to group or others (POSIX only). */
const ownerOnly = (stat: { uid: number; mode: number }) => stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
/** One record through a descriptor that was not reached by a symlink, bounded, and checked after opening. */
function readEvidence(path: string, budget: { bytes: number }): string | undefined {
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || !ownerOnly(stat) || stat.size > EVIDENCE_RECORD_BYTES || stat.size > budget.bytes) return undefined;
    budget.bytes -= stat.size;
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length;) { read = readSync(descriptor, buffer, length, buffer.length - length, null); length += read; }
    return length > stat.size ? undefined : buffer.subarray(0, length).toString('utf8');
  } finally { closeSync(descriptor); }
}
export function lastVerifiedInstall(root: string, directory = join(conductorHome(), 'apm-install')): VerifiedInstall | undefined {
  // Ownership and a no-follow open cannot be established on Windows, where applies are refused anyway (ADR 0017).
  if (process.platform === 'win32') return undefined;
  let names: string[]; let canonical: string;
  try {
    const folder = lstatSync(directory);
    // A folder anyone else can write to, or one reached through a symlink, could hold a forged pass.
    if (!folder.isDirectory() || folder.isSymbolicLink() || !ownerOnly(folder)) return undefined;
    names = readdirSync(directory); canonical = realpathSync(root);
  } catch { return undefined; }
  const budget = { bytes: EVIDENCE_TOTAL_BYTES };
  // Records are named `<ISO time>-<digest12>.json`, so name order is time order.
  for (const name of names.filter((item) => /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9]{12}\.json$/.test(item)).sort().reverse().slice(0, EVIDENCE_FILES)) {
    try {
      const text = readEvidence(join(directory, name), budget);
      if (text === undefined) continue;
      const value: unknown = JSON.parse(text);
      if (!object(value) || value.repository !== canonical || value.phase === 'restored') continue;
      // A newer apply that was interrupted or left files to inspect voids any older pass, so none is reported.
      if (value.phase !== 'installed') return undefined;
      if (value.version !== 1 || !object(value.audit) || value.audit.status !== 0 || typeof value.audit.outputSha256 !== 'string' || !HEX64.test(value.audit.outputSha256)) continue;
      if (typeof value.planDigest !== 'string' || !HEX64.test(value.planDigest) || !name.endsWith(`-${value.planDigest.slice(0, 12)}.json`)) continue;
      if (typeof value.updatedAt !== 'string' || Number.isNaN(Date.parse(value.updatedAt)) || typeof value.pack !== 'string' || !['add', 'update', 'remove'].includes(value.action as string)) continue;
      if (!Array.isArray(value.written) || !value.written.length) continue;
      const files: Record<string, string | null> = {};
      let valid = true;
      for (const file of value.written) {
        if (!object(file) || typeof file.path !== 'string' || file.path in files) { valid = false; break; }
        if (file.operation === 'remove') files[file.path] = null;
        else if ((file.operation === 'add' || file.operation === 'replace') && typeof file.sha256 === 'string' && HEX64.test(file.sha256)) files[file.path] = file.sha256;
        else { valid = false; break; }
      }
      if (!valid) continue;
      return { at: value.updatedAt, planDigest: value.planDigest, action: value.action as string, pack: value.pack, auditSha256: value.audit.outputSha256, files };
    } catch { /* unreadable record: try an older one */ }
  }
  return undefined;
}

/** Plain text by design: package-controlled values cannot inject editor Markdown links. */
export function packInventoryText(root: string, inventory = packInventory(root), verified = lastVerifiedInstall(root)): string {
  const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').slice(0, 1000);
  const budget = driftBudget();
  const driftLines = (pack: PackRecord): string[] => {
    const drift = projectionDrift(root, pack, budget);
    if (!drift) return ['Files against the lock: the lock records no hashes for this pack.'];
    const lines = [`Files against the lock: ${drift.checked} checked, ${drift.changed.length} changed, ${drift.missing.length} missing, ${drift.unreadable.length} unsafe or unreadable${drift.unhashed ? `, ${drift.unhashed} listed without a hash (not compared)` : ''}${drift.limited ? '; the check limit was reached, so files after it were not compared' : ''}. A content comparison, not an audit.`];
    for (const [label, paths] of [['Changed', drift.changed], ['Missing', drift.missing], ['Unsafe or unreadable', drift.unreadable]] as const) for (const path of paths.slice(0, 50)) lines.push(`  ${label}: ${clean(path)}`);
    if (driftCount(drift)) lines.push('Remediation: restore these files from version control, or plan Update or Remove for this pack. A plan blocks on modified files instead of overwriting them.');
    return lines;
  };
  const verifiedLine = verified
    ? (() => {
      const since = compareFiles(root, verified.files, budget); const total = Object.keys(verified.files).length;
      return `Last passing audit: ${clean(verified.at)}, after applying plan ${verified.planDigest.slice(0, 12)} (${clean(verified.action)} ${clean(verified.pack)}); ${driftCount(since) ? `${driftCount(since)} of the ${total} file(s) that apply changed differ since, so it no longer describes them` : since.limited ? `the check limit was reached before all ${total} file(s) that apply changed were compared` : `the ${total} file(s) that apply changed are unchanged since`}. Run Audit for a current result; it is shown in the terminal and not recorded here.`;
    })()
    : 'Last passing audit: none that still applies is recorded for this repository by Architect Code Conductor (an apply records one when its audit passes; a later apply left for inspection voids it).';
  return [
    'Code Conductor pack inventory (read-only)', `Repository: ${clean(root)}`,
    `Manifest SHA-256: ${inventory.manifestSha256 ?? 'absent'}`, `Lock SHA-256: ${inventory.lockSha256 ?? 'absent'}`,
    `Lock APM version: ${inventory.apmVersion ?? 'unknown'}`, `Targets: ${inventory.targets.map(clean).join(', ') || 'none'}`,
    verifiedLine,
    'Lock presence and matching pins do not establish integrity or execution authority.',
    ...inventory.packs.flatMap((pack) => ['', `Pack: ${clean(pack.name)} (${pack.state})`, `Declared: ${clean(pack.reference)}`, `Locked commit: ${pack.commit ?? 'none'}`, `Version: ${clean(pack.version ?? 'unknown')}`, ...driftLines(pack), 'Recorded projection paths (not a proposed install diff):', ...pack.projections.map((path) => `  ${clean(path)}`)]),
    ...inventory.diagnostics.map((message) => `Diagnostic: ${clean(message)}`),
    '', 'No install, audit, hook, provider or MCP process was started. No files were written.',
    'Installation/update/removal still requires an exact projection diff, conflict checks and action-specific approval in a supported workflow.',
  ].join('\n');
}
