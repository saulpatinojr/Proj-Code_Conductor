import { createHash } from 'node:crypto';
import { lstatSync, opendirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isMap, isScalar, isSeq, parseDocument, stringify, type Document } from 'yaml';
import { requireDescriptorLocation } from '@code-conductor/context-optimizer/checked-read';
import { canonicalRoot, LOCAL_SOURCE, lock, PLAN_TARGETS, planTargets, PREVIEW_PACKS, read, reference, stagedNativeInstall, type PlanTarget, type PreviewPack, type ProjectionChange, type StagedInstall } from './projection-preview.js';
import { SUPPORTED_APM_VERSION } from './pins.js';

/**
 * Staged install plan (issue #142): the exact native metadata and projection bytes, for every target
 * `apm.yml` declares (Codex for a new manifest), that adding,
 * updating or removing one reviewed pack would produce, computed by APM in private staging. Planning
 * never writes to the selected repository and is not an approval; applying a plan is a separate,
 * approval-bound step.
 *
 * - add: declare the pack at its reviewed pin.
 * - update: move a pack declared at another full commit to its reviewed pin. The old commit is never
 *   fetched; its recorded lock hashes only decide which files are still exactly what it deployed.
 * - remove: drop the pack from apm.yml. Files it deployed are removed only while they still hold the
 *   recorded bytes and no retained package owns them. Removing the last pack keeps an empty lock when the
 *   repository has no `apm_modules/` (see `keepsEmptyLock`) and otherwise removes the lock, as `apm prune`
 *   does with that cache present. A project with local source keeps its lock, which then records only the
 *   local deployments.
 *
 * Local source (ADR 0018 §2) is limited to regular, non-executable Markdown skills under
 * `.apm/skills/<name>/`; anything else under `.apm` refuses the plan. The validated bytes are copied
 * into staging so native APM reproduces the local deployments and their lock entries, and the plan
 * binds them: applying refuses once they change.
 */
export type InstallAction = 'add' | 'update' | 'remove';
export const INSTALL_ACTIONS: readonly InstallAction[] = ['add', 'update', 'remove'];
export const METADATA_FILES = ['apm.yml', 'apm.lock.yaml', '.gitignore'] as const;
export type MetadataFile = typeof METADATA_FILES[number];
const MANIFEST_KEYS = new Set(['name', 'version', 'description', 'author', 'license', 'targets', 'dependencies', 'compilation']);
const LIMIT = 1024 * 1024;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export interface MetadataChange {
  path: MetadataFile;
  operation: 'add' | 'replace' | 'remove' | 'unchanged';
  beforeSha256?: string;
  /** Absent only for `remove`. */
  afterSha256?: string;
  after?: string;
}
export interface InstallPlan {
  repository: string;
  /** The targets `apm.yml` declares; APM deploys to, and the plan compares, exactly these. */
  targets: PlanTarget[];
  apmVersion: string;
  action: InstallAction;
  /** Catalog name of the one pack this plan acts on. */
  name: PreviewPack;
  /** Pinned reference the plan adds or updates to, or (remove) the reference it removes. */
  pack: string;
  /** Update only: the reference declared before the plan. */
  from?: string;
  /** Every reviewed pack the planned manifest declares (empty once the last pack is removed). */
  packs: string[];
  metadata: MetadataChange[];
  projections: ProjectionChange[];
  /** Local source files staged with the plan, sorted by path; absent when the project has none. */
  localSource?: LocalSourceFile[];
  /** Non-empty means the plan cannot be applied as computed; each entry names the cause. */
  blocked: string[];
  audit: { status: 0; outputSha256: string };
  digest: string;
  scope: 'staged-install-plan';
}

export class ManifestRefusal extends Error {}

export interface LocalSourceFile { path: string; sha256: string }
const LOCAL_REMEDIATION = 'Local source may hold only regular, non-executable Markdown (.md) files in skill folders under .apm/skills/<name>/, each with a SKILL.md; move anything else out of .apm first.';
const LOCAL_ENTRIES = 200;
/**
 * The project's supported local source, path → exact text, sorted by path; empty when `.apm` is absent.
 * Throws `ManifestRefusal` for anything outside it. Never follows symlinks.
 */
export function readLocalSource(repository: string): Record<string, string> {
  const root = canonicalRoot(repository);
  if (!lstatSync(join(root, '.apm'), { throwIfNoEntry: false })) return {};
  const refuse = (detail: string) => new ManifestRefusal(`${detail} ${LOCAL_REMEDIATION}`);
  const files: Record<string, string> = {};
  const skills = new Set<string>();
  const budget = { bytes: 8 * LIMIT };
  let count = 0;
  function walk(directory: string, depth: number): void {
    const stat = lstatSync(join(root, directory));
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw refuse(`${directory} is not a plain directory.`);
    const dir = opendirSync(join(root, directory), { bufferSize: 16 });
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++count > LOCAL_ENTRIES) throw refuse(`.apm holds more than ${LOCAL_ENTRIES} entries.`);
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory()) {
          // .apm/skills/<name>/ and at most four nested folders of Markdown.
          if ((depth === 0 && entry.name !== 'skills') || depth > 5 || !/^[a-zA-Z0-9_-]+$/.test(entry.name)) throw refuse(`${path} is not supported local source.`);
          if (depth === 1) skills.add(path);
          walk(path, depth + 1);
          continue;
        }
        if (!entry.isFile() || !LOCAL_SOURCE.test(path)) throw refuse(`${path} is not supported local source.`);
        if ((lstatSync(join(root, path)).mode & 0o7111) !== 0) throw refuse(`${path} is executable or carries special permission bits.`);
        let text: string | undefined;
        try { text = read(root, path, budget); } catch (error) { throw refuse(`${path} cannot be read safely (${error instanceof Error ? error.message : 'unknown error'}).`); }
        if (text === undefined) throw new Error('Local source changed while it was read; plan again.');
        files[path] = text;
      }
    } finally { dir.closeSync(); }
  }
  walk('.apm', 0);
  for (const skill of skills) if (files[`${skill}/SKILL.md`] === undefined) throw refuse(`${skill} has no SKILL.md.`);
  return Object.fromEntries(Object.keys(files).sort().map((path) => [path, files[path]!]));
}
/** Path and SHA-256 of each local source file, as a plan records them. */
export const localSourceFiles = (source: Readonly<Record<string, string>>): LocalSourceFile[] => Object.keys(source).sort().map((path) => ({ path, sha256: digest(source[path]!) }));

const PINNED = /^hybridcloudworks\/Proj-AgentPacks\/([a-z0-9-]+)#([a-f0-9]{40})$/;
/** One reviewed pack the manifest declares, and whether it is declared at its reviewed pin. */
export interface DeclaredPack { pack: PreviewPack; reference: string; reviewed: boolean }

/** Validate a manifest this plan can reproduce exactly and list the reviewed packs it declares. */
function inspectManifest(existing: string): { document: Document; declared: DeclaredPack[]; targets: PlanTarget[] } {
  const document = parseDocument(existing, { logLevel: 'silent' });
  if (document.errors.length || document.warnings.length || !isMap(document.contents)) throw new ManifestRefusal('apm.yml is not a YAML mapping.');
  let value: unknown;
  // Aliases could make one edited node change several values; refuse them with a readable cause.
  try { value = document.toJS({ maxAliasCount: 0 }); } catch { throw new ManifestRefusal('apm.yml uses YAML aliases; write the values out as a plain mapping.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ManifestRefusal('apm.yml is not a YAML mapping.');
  const manifest = value as Record<string, unknown>;
  const unsupported = Object.keys(manifest).filter((key) => !MANIFEST_KEYS.has(key));
  if (unsupported.length) throw new ManifestRefusal(`apm.yml uses keys this plan cannot reproduce exactly: ${unsupported.sort().join(', ')}.`);
  if (!Array.isArray(manifest.targets) || !planTargets(manifest.targets)) throw new ManifestRefusal(`apm.yml must declare a \`targets\` list of distinct targets from ${PLAN_TARGETS.join(', ')}; other targets are planned natively, outside Code Conductor.`);
  const targets = [...manifest.targets];
  // The staged audit enforces Code Conductor's pack policy; changing the repository's governance setting is the owner's edit, not the plan's.
  const compilation = manifest.compilation;
  if (!compilation || typeof compilation !== 'object' || (compilation as Record<string, unknown>).source_attribution !== true) throw new ManifestRefusal('apm.yml must set `compilation: { source_attribution: true }`, which the reviewed pack policy requires.');
  const dependencies = manifest.dependencies ?? {};
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) throw new ManifestRefusal('apm.yml dependencies must be a mapping.');
  const { apm = [], mcp = [], ...other } = dependencies as Record<string, unknown>;
  if (Object.keys(other).length) throw new ManifestRefusal('apm.yml declares dependency kinds other than apm and mcp.');
  if (!Array.isArray(mcp) || mcp.length) throw new ManifestRefusal('apm.yml declares MCP dependencies; plan them natively.');
  if (!Array.isArray(apm)) throw new ManifestRefusal('apm.yml dependencies.apm must be a list.');
  const declared: DeclaredPack[] = [];
  for (const entry of apm) {
    // A reviewed pack pinned to a full commit; any other commit can only be updated or removed, never installed.
    const match = typeof entry === 'string' ? PINNED.exec(entry) : null;
    const known = match ? PREVIEW_PACKS.find((candidate) => candidate === match[1]) : undefined;
    if (!known) throw new ManifestRefusal('apm.yml declares a dependency that is not a reviewed pack at its reviewed pin.');
    if (declared.some((item) => item.pack === known)) throw new ManifestRefusal('apm.yml declares a pack twice.');
    declared.push({ pack: known, reference: entry as string, reviewed: entry === reference(known) });
  }
  return { document, declared, targets };
}

/** The targets a plan for this `apm.yml` deploys to (Codex when there is none); throws `ManifestRefusal` as `declaredPacks` does. */
export function manifestTargets(existing: string | undefined): PlanTarget[] {
  return existing === undefined ? ['codex'] : inspectManifest(existing).targets;
}

/** The reviewed packs an existing `apm.yml` declares; throws `ManifestRefusal` for a manifest no plan can reproduce. */
export function declaredPacks(existing: string | undefined): DeclaredPack[] {
  return existing === undefined ? [] : inspectManifest(existing).declared;
}

/**
 * The manifest a native install should see: the repository's own `apm.yml` with one pack added,
 * moved to its reviewed pin or removed (comments and key order kept), or a minimal Codex-only manifest
 * for a repository without one. Refuses manifests and actions this plan cannot reproduce exactly
 * rather than guessing their effects.
 */
export function planManifest(existing: string | undefined, repositoryName: string, pack: PreviewPack, action: InstallAction = 'add'): { text: string; packs: PreviewPack[]; targets: PlanTarget[] } {
  const ref = reference(pack);
  if (existing === undefined && action !== 'add') throw new ManifestRefusal(`There is no apm.yml, so ${pack} is not installed; plan adding it instead.`);
  if (existing === undefined) {
    // Linear: bound the input, collapse every non-alphanumeric run once, then trim by index (no backtracking regex).
    const slug = repositoryName.slice(0, 256).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    let start = 0; let end = slug.length;
    while (start < end && slug[start] === '-') start += 1;
    while (end > start && slug[end - 1] === '-') end -= 1;
    const name = slug.slice(start, end).slice(0, 64).replace(/-$/, '') || 'project';
    return { text: stringify({ name, version: '0.1.0', targets: ['codex'], dependencies: { apm: [ref], mcp: [] }, compilation: { source_attribution: true } }), packs: [pack], targets: ['codex'] };
  }
  const { document, declared, targets } = inspectManifest(existing);
  // Serialize with whichever flow-collection spacing reproduces the owner's bytes, so `[codex]` is not rewritten as `[ codex ]`;
  // when neither reproduces them exactly, follow the spacing the file mostly uses.
  const padded = (existing.match(/[[{] /g) ?? []).length;
  const compact = (existing.match(/[[{][^\s\]}]/g) ?? []).length;
  const style = [{ flowCollectionPadding: false }, { flowCollectionPadding: true }].find((options) => document.toString(options) === existing) ?? { flowCollectionPadding: padded > compact };
  const target = declared.find((item) => item.pack === pack);
  // Staging installs every other declared pack, and only reviewed pins may be installed.
  const stale = declared.find((item) => item.pack !== pack && !item.reviewed);
  if (stale) throw new ManifestRefusal(`apm.yml declares ${stale.pack} at a commit other than its reviewed pin; plan updating or removing that pack first.`);
  const packs = declared.map((item) => item.pack);
  const list = document.getIn(['dependencies', 'apm']);
  const index = isSeq(list) ? list.items.findIndex((item) => isScalar(item) && item.value === target?.reference) : -1;
  if (action === 'add') {
    if (target?.reviewed) return { text: existing, packs, targets };
    if (target) throw new ManifestRefusal(`apm.yml declares ${pack} at a commit other than its reviewed pin; plan updating it instead.`);
    if (isSeq(list)) {
      // A pinned reference does not fit a one-line `[...]` list (APM-written `apm: []` included), so an added entry turns it into a block list.
      list.flow = false;
      list.add(document.createNode(ref));
    } else document.setIn(['dependencies', 'apm'], document.createNode([ref]));
    return { text: document.toString(style), packs: [...packs, pack], targets };
  }
  if (!target || !isSeq(list) || index < 0) throw new ManifestRefusal(`apm.yml does not declare ${pack}; plan adding it instead.`);
  if (action === 'update') {
    if (target.reviewed) throw new ManifestRefusal(`${pack} is already declared at its reviewed pin; there is nothing to update.`);
    // Edit the scalar in place so its comments and the list's layout stay as the owner wrote them.
    (list.items[index] as { value: unknown }).value = ref;
    return { text: document.toString(style), packs, targets };
  }
  list.delete(index);
  return { text: document.toString(style), packs: packs.filter((item) => item !== pack), targets };
}

function metadataChange(path: MetadataFile, before: string | undefined, after: string | undefined): MetadataChange | undefined {
  const beforeSha256 = before === undefined ? undefined : digest(before);
  if (after === undefined) return beforeSha256 ? { path, operation: 'remove', beforeSha256 } : undefined;
  const afterSha256 = digest(after);
  return { path, operation: before === undefined ? 'add' : beforeSha256 === afterSha256 ? 'unchanged' : 'replace', ...(beforeSha256 ? { beforeSha256 } : {}), afterSha256, after };
}

/** What the plan does to which pack; `add` of `pack` at its reviewed pin when omitted. */
export interface PlannedChange { action: InstallAction; reference?: string; from?: string }

/** Pure assembly from repository bytes read before staging and the staged native result. `local` is the local source staged with it. */
export function assemblePlan(repository: string, pack: PreviewPack, packs: readonly PreviewPack[], before: Readonly<Record<MetadataFile, string | undefined>>, staged: StagedInstall, change: PlannedChange = { action: 'add' }, local: Readonly<Record<string, string>> = {}): InstallPlan {
  const blocked: string[] = [];
  const metadata: MetadataChange[] = [];
  for (const path of METADATA_FILES) {
    const after = staged.captured[path];
    // APM 0.40.0 writes all three while any package is declared, and leaves the lock out when none is.
    if (after === undefined && (path === 'apm.yml' || packs.length > 0 || (path === '.gitignore' && before[path] !== undefined))) {
      blocked.push(`APM did not produce ${path} in staging.`);
      continue;
    }
    const entry = metadataChange(path, before[path], after);
    if (entry) metadata.push(entry);
  }
  const ignore = staged.captured['.gitignore'];
  // Native install may only append ignore rules; a rewrite would discard repository content.
  if (before['.gitignore'] !== undefined && ignore !== undefined && !ignore.startsWith(before['.gitignore'])) blocked.push('APM rewrote .gitignore instead of appending to it.');
  for (const change of staged.comparison.changes) if (change.operation === 'blocked') blocked.push(`${change.path}: ${change.conflict ?? 'conflict'}`);
  // Native APM installs, but skips deploying, a pack that declares none of the active targets; such a plan would deploy nothing.
  if (change.action !== 'remove' && staged.captured['apm.lock.yaml'] !== undefined) {
    const locked = parseDocument(staged.captured['apm.lock.yaml'], { logLevel: 'silent' }).toJS({ maxAliasCount: 10 }) as { dependencies?: Record<string, unknown>[] };
    const entry = locked.dependencies?.find((item) => item.virtual_path === pack);
    if (entry && !(Array.isArray(entry.deployed_files) && entry.deployed_files.length)) {
      const declared = Array.isArray(entry.package_targets) ? entry.package_targets.filter((item): item is string => typeof item === 'string' && /^[a-z0-9-]{1,40}$/.test(item)).slice(0, 20) : [];
      blocked.push(`${pack} deploys nothing for ${staged.comparison.targets.join(', ')}: it supports ${declared.join(', ') || 'no recorded target'}. Add one of those targets to apm.yml, or leave the pack out.`);
    }
  }
  const snapshot = { repository: staged.comparison.repository, targets: staged.comparison.targets, apmVersion: SUPPORTED_APM_VERSION, action: change.action, name: pack, pack: change.reference ?? reference(pack), ...(change.from ? { from: change.from } : {}), packs: packs.map(reference), metadata, projections: staged.comparison.changes, ...(Object.keys(local).length ? { localSource: localSourceFiles(local) } : {}), blocked, audit: staged.audit, scope: 'staged-install-plan' as const };
  if (snapshot.repository !== canonicalRoot(repository)) throw new Error('Staged comparison is for a different repository.');
  return { ...snapshot, digest: digest(JSON.stringify(snapshot)) };
}

/** Read the repository's native metadata without following symlinks; validates any existing lock. */
export function readMetadata(repository: string): Record<MetadataFile, string | undefined> {
  const root = canonicalRoot(repository);
  const budget = { bytes: 4 * LIMIT };
  return Object.fromEntries(METADATA_FILES.map((path) => [path, read(root, path, budget)])) as Record<MetadataFile, string | undefined>;
}

/**
 * Whether a plan that removes the last pack keeps an empty lock (owner decision, 2026-12-11). In place,
 * APM 0.40.0 `apm install` rewrites the existing lock with no dependencies, and `apm prune` deletes it
 * only while its `apm_modules/` cache still holds the removed package. Code Conductor never creates that
 * cache, so without `apm_modules/` native APM leaves the empty lock, and the plan stages the existing lock
 * for native APM to rewrite. A project with local source always keeps its lock, so it is not affected.
 */
export function keepsEmptyLock(repository: string, packs: readonly PreviewPack[], before: Readonly<Record<MetadataFile, string | undefined>>, local: Readonly<Record<string, string>>): boolean {
  return packs.length === 0 && Object.keys(local).length === 0 && before['apm.lock.yaml'] !== undefined
    && !lstatSync(join(canonicalRoot(repository), 'apm_modules'), { throwIfNoEntry: false });
}

/**
 * Plan adding, updating or removing one reviewed pack. Network and native APM run only inside the
 * private staging sandbox. Throws `ManifestRefusal` when the repository's manifest is outside what
 * this plan can reproduce, or the action does not fit what it declares.
 */
export async function planPackInstall(repository: string, pack: PreviewPack, action: InstallAction = 'add'): Promise<InstallPlan> {
  requireDescriptorLocation('APM install plan');
  if (!PREVIEW_PACKS.includes(pack)) throw new Error('Select one reviewed pack from the fixed catalog.');
  if (!INSTALL_ACTIONS.includes(action)) throw new Error('Choose add, update or remove.');
  const root = canonicalRoot(repository);
  const before = readMetadata(root);
  const current = declaredPacks(before['apm.yml']);
  const planned = planManifest(before['apm.yml'], basename(root), pack, action);
  const previous = current.map((item) => item.pack);
  // The lock entries of every pack declared now are validated as reviewed sources, including one being updated or removed.
  lock(root, previous, { bytes: 16 * LIMIT }, false, false, planned.targets);
  // An existing lock must not carry packs the manifest does not declare: their files would lose an owner silently.
  const declared = new Set([...previous, ...planned.packs]);
  if (before['apm.lock.yaml'] !== undefined) {
    const locked = parseDocument(before['apm.lock.yaml'], { logLevel: 'silent' }).toJS({ maxAliasCount: 10 }) as { dependencies?: { virtual_path?: unknown }[] };
    const orphans = (locked.dependencies ?? []).map((entry) => entry.virtual_path).filter((name) => typeof name !== 'string' || !declared.has(name as PreviewPack));
    if (orphans.length) throw new ManifestRefusal('apm.lock.yaml records packages that apm.yml does not declare; reconcile them natively first.');
  }
  // Local source is staged as validated bytes, so native APM reproduces its deployments and lock entries.
  const local = readLocalSource(root);
  const files: Record<string, string> = { 'apm.yml': planned.text, ...local };
  if (before['.gitignore'] !== undefined) files['.gitignore'] = before['.gitignore'];
  const keepLock = keepsEmptyLock(root, planned.packs, before, local);
  if (keepLock) files['apm.lock.yaml'] = before['apm.lock.yaml']!;
  const staged = await stagedNativeInstall(root, planned.packs, files, METADATA_FILES, previous, true, planned.targets);
  if (keepLock && staged.captured['apm.lock.yaml'] === undefined) throw new Error('APM did not keep the empty lock in staging; no repository files were changed.');
  // Refuse a plan computed against metadata that changed while APM ran.
  const after = readMetadata(root);
  if (METADATA_FILES.some((path) => after[path] !== before[path])) throw new Error('Repository APM metadata changed while planning; plan again.');
  if (JSON.stringify(readLocalSource(root)) !== JSON.stringify(local)) throw new Error('Local source under .apm changed while planning; plan again.');
  const existing = current.find((item) => item.pack === pack)?.reference;
  return assemblePlan(root, pack, planned.packs, before, staged, action === 'remove' ? { action, reference: existing! } : action === 'update' ? { action, from: existing! } : { action }, local);
}
