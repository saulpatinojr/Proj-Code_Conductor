import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { isMap, isSeq, parseDocument, stringify } from 'yaml';
import { requireDescriptorLocation } from '@code-conductor/context-optimizer/checked-read';
import { canonicalRoot, lock, PREVIEW_PACKS, read, reference, stagedNativeInstall, type PreviewPack, type ProjectionChange, type StagedInstall } from './projection-preview.js';
import { SUPPORTED_APM_VERSION } from './pins.js';

/**
 * Staged install plan (issue #142, slice B): the exact native metadata and Codex projection bytes that
 * adding one reviewed pack would produce, computed by APM in private staging. Planning never writes to
 * the selected repository and is not an approval; applying a plan is a separate, approval-bound step.
 */
export const METADATA_FILES = ['apm.yml', 'apm.lock.yaml', '.gitignore'] as const;
export type MetadataFile = typeof METADATA_FILES[number];
const MANIFEST_KEYS = new Set(['name', 'version', 'description', 'author', 'license', 'targets', 'dependencies', 'compilation']);
const LIMIT = 1024 * 1024;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export interface MetadataChange {
  path: MetadataFile;
  operation: 'add' | 'replace' | 'unchanged';
  beforeSha256?: string;
  afterSha256: string;
  after: string;
}
export interface InstallPlan {
  repository: string;
  target: 'codex';
  apmVersion: string;
  /** The one reviewed pack this plan adds (pinned reference). */
  pack: string;
  /** Every reviewed pack the planned manifest declares. */
  packs: string[];
  metadata: MetadataChange[];
  projections: ProjectionChange[];
  /** Non-empty means the plan cannot be applied as computed; each entry names the cause. */
  blocked: string[];
  audit: { status: 0; outputSha256: string };
  digest: string;
  scope: 'staged-install-plan';
}

export class ManifestRefusal extends Error {}

/**
 * The manifest a native install should see: the repository's own `apm.yml` with the pack appended
 * (comments and key order kept), or a minimal Codex-only manifest for a repository without one.
 * Refuses manifests this slice cannot plan exactly rather than guessing their effects.
 */
export function planManifest(existing: string | undefined, repositoryName: string, pack: PreviewPack): { text: string; packs: PreviewPack[] } {
  const ref = reference(pack);
  if (existing === undefined) {
    // Linear: bound the input, collapse every non-alphanumeric run once, then trim by index (no backtracking regex).
    const slug = repositoryName.slice(0, 256).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    let start = 0; let end = slug.length;
    while (start < end && slug[start] === '-') start += 1;
    while (end > start && slug[end - 1] === '-') end -= 1;
    const name = slug.slice(start, end).slice(0, 64).replace(/-$/, '') || 'project';
    return { text: stringify({ name, version: '0.1.0', targets: ['codex'], dependencies: { apm: [ref], mcp: [] }, compilation: { source_attribution: true } }), packs: [pack] };
  }
  const document = parseDocument(existing, { logLevel: 'silent' });
  if (document.errors.length || document.warnings.length || !isMap(document.contents)) throw new ManifestRefusal('apm.yml is not a YAML mapping.');
  let value: unknown;
  // Aliases could make one edited node change several values; refuse them with a readable cause.
  try { value = document.toJS({ maxAliasCount: 0 }); } catch { throw new ManifestRefusal('apm.yml uses YAML aliases; write the values out as a plain mapping.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ManifestRefusal('apm.yml is not a YAML mapping.');
  const manifest = value as Record<string, unknown>;
  const unsupported = Object.keys(manifest).filter((key) => !MANIFEST_KEYS.has(key));
  if (unsupported.length) throw new ManifestRefusal(`apm.yml uses keys this plan cannot reproduce exactly: ${unsupported.sort().join(', ')}.`);
  if (!Array.isArray(manifest.targets) || manifest.targets.length !== 1 || manifest.targets[0] !== 'codex') throw new ManifestRefusal('apm.yml must declare exactly `targets: [codex]`; other targets are planned natively, outside Code Conductor.');
  // The staged audit enforces Code Conductor's pack policy; changing the repository's governance setting is the owner's edit, not the plan's.
  const compilation = manifest.compilation;
  if (!compilation || typeof compilation !== 'object' || (compilation as Record<string, unknown>).source_attribution !== true) throw new ManifestRefusal('apm.yml must set `compilation: { source_attribution: true }`, which the reviewed pack policy requires.');
  const dependencies = manifest.dependencies ?? {};
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) throw new ManifestRefusal('apm.yml dependencies must be a mapping.');
  const { apm = [], mcp = [], ...other } = dependencies as Record<string, unknown>;
  if (Object.keys(other).length) throw new ManifestRefusal('apm.yml declares dependency kinds other than apm and mcp.');
  if (!Array.isArray(mcp) || mcp.length) throw new ManifestRefusal('apm.yml declares MCP dependencies; plan them natively.');
  if (!Array.isArray(apm)) throw new ManifestRefusal('apm.yml dependencies.apm must be a list.');
  const packs: PreviewPack[] = [];
  for (const entry of apm) {
    const known = PREVIEW_PACKS.find((candidate) => reference(candidate) === entry);
    if (!known) throw new ManifestRefusal('apm.yml declares a dependency that is not a reviewed pack at its reviewed pin.');
    if (packs.includes(known)) throw new ManifestRefusal('apm.yml declares a pack twice.');
    packs.push(known);
  }
  if (packs.includes(pack)) return { text: existing, packs };
  const list = document.getIn(['dependencies', 'apm']);
  if (isSeq(list)) list.add(document.createNode(ref));
  else document.setIn(['dependencies', 'apm'], document.createNode([ref]));
  return { text: document.toString(), packs: [...packs, pack] };
}

function metadataChange(path: MetadataFile, before: string | undefined, after: string): MetadataChange {
  const beforeSha256 = before === undefined ? undefined : digest(before);
  const afterSha256 = digest(after);
  return { path, operation: before === undefined ? 'add' : beforeSha256 === afterSha256 ? 'unchanged' : 'replace', ...(beforeSha256 ? { beforeSha256 } : {}), afterSha256, after };
}

/** Pure assembly from repository bytes read before staging and the staged native result. */
export function assemblePlan(repository: string, pack: PreviewPack, packs: readonly PreviewPack[], before: Readonly<Record<MetadataFile, string | undefined>>, staged: StagedInstall): InstallPlan {
  const blocked: string[] = [];
  const metadata: MetadataChange[] = [];
  for (const path of METADATA_FILES) {
    const after = staged.captured[path];
    if (after === undefined) {
      // APM 0.40.0 always writes all three; a missing one means the staged result is not what was reviewed.
      blocked.push(`APM did not produce ${path} in staging.`);
      continue;
    }
    metadata.push(metadataChange(path, before[path], after));
  }
  const ignore = staged.captured['.gitignore'];
  // Native install may only append ignore rules; a rewrite would discard repository content.
  if (before['.gitignore'] !== undefined && ignore !== undefined && !ignore.startsWith(before['.gitignore'])) blocked.push('APM rewrote .gitignore instead of appending to it.');
  for (const change of staged.comparison.changes) if (change.operation === 'blocked') blocked.push(`${change.path}: ${change.conflict ?? 'conflict'}`);
  const snapshot = { repository: staged.comparison.repository, target: 'codex' as const, apmVersion: SUPPORTED_APM_VERSION, pack: reference(pack), packs: packs.map(reference), metadata, projections: staged.comparison.changes, blocked, audit: staged.audit, scope: 'staged-install-plan' as const };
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
 * Plan adding one reviewed pack. Network and native APM run only inside the private staging sandbox.
 * Throws `ManifestRefusal` when the repository's manifest is outside what this plan can reproduce.
 */
export async function planPackInstall(repository: string, pack: PreviewPack): Promise<InstallPlan> {
  requireDescriptorLocation('APM install plan');
  if (!PREVIEW_PACKS.includes(pack)) throw new Error('Select one reviewed pack from the fixed catalog.');
  const root = canonicalRoot(repository);
  const before = readMetadata(root);
  const planned = planManifest(before['apm.yml'], basename(root), pack);
  // An existing lock must not carry packs the manifest no longer declares: their files would lose an owner silently.
  lock(root, planned.packs, { bytes: 16 * LIMIT }, false);
  const declared = new Set(planned.packs);
  if (before['apm.lock.yaml'] !== undefined) {
    const locked = parseDocument(before['apm.lock.yaml'], { logLevel: 'silent' }).toJS({ maxAliasCount: 10 }) as { dependencies?: { virtual_path?: unknown }[] };
    const orphans = (locked.dependencies ?? []).map((entry) => entry.virtual_path).filter((name) => typeof name !== 'string' || !declared.has(name as PreviewPack));
    if (orphans.length) throw new ManifestRefusal('apm.lock.yaml records packages that apm.yml does not declare; reconcile them natively first.');
  }
  const files: Record<string, string> = { 'apm.yml': planned.text };
  if (before['.gitignore'] !== undefined) files['.gitignore'] = before['.gitignore'];
  const staged = await stagedNativeInstall(root, planned.packs, files, METADATA_FILES);
  // Refuse a plan computed against metadata that changed while APM ran.
  const after = readMetadata(root);
  if (METADATA_FILES.some((path) => after[path] !== before[path])) throw new Error('Repository APM metadata changed while planning; plan again.');
  return assemblePlan(root, pack, planned.packs, before, staged);
}
