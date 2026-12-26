import { lstat, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { CATALOG_PACK_NAME, CatalogError, fetchPackPresetSource, PackPresetDocumentError, type CatalogOptions } from './catalog.js';

const MAX_ENTRIES = 10_000;
const MAX_DEPTH = 12;
const MAX_EXAMPLES = 3;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

interface Preset { id: string; packs: string[]; reason: string; files: string[] }
export interface PackSuggestion { pack: string; presetId: string; reason: string; matchedPaths: string[] }
export interface PackSuggestions { catalogCommit: string; suggestions: PackSuggestion[]; diagnostics: string[] }

function fields(value: unknown, ...keys: string[]): value is ReadonlyMap<string, unknown> {
  return value instanceof Map && value.size === keys.length && keys.every((key) => value.has(key));
}
function plain(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 && !INVISIBLE.test(value);
}
function glob(value: unknown): value is string {
  return plain(value, 100) && !value.includes('..') && !/^[a-z]:/i.test(value) && !/[\\{}[\]?!]/.test(value)
    && value.split('/').every((segment) => segment && segment !== '.' && (segment === '**' || !segment.includes('**')));
}
function presets(value: unknown): Preset[] {
  if (!fields(value, 'version', 'presets') || value.get('version') !== 1) throw new PackPresetDocumentError();
  const entries = value.get('presets');
  if (!Array.isArray(entries) || entries.length > 100) throw new PackPresetDocumentError();
  const seen = new Set<string>();
  const result: Preset[] = [];
  for (const entry of entries) {
    if (!fields(entry, 'id', 'packs', 'reason', 'signals')) throw new PackPresetDocumentError();
    const id = entry.get('id'), packs = entry.get('packs'), reason = entry.get('reason'), signals = entry.get('signals');
    if (!plain(id, 64) || !ID.test(id) || seen.has(id) || !plain(reason, 200) || !fields(signals, 'files')) throw new PackPresetDocumentError();
    if (!Array.isArray(packs) || packs.length < 1 || packs.length > 5
        || !packs.every((pack: unknown): pack is string => plain(pack, 105) && CATALOG_PACK_NAME.test(pack))
        || new Set(packs).size !== packs.length) throw new PackPresetDocumentError();
    const files = signals.get('files');
    if (!Array.isArray(files) || files.length < 1 || files.length > 10 || !files.every(glob)) throw new PackPresetDocumentError();
    seen.add(id);
    result.push({ id, packs, reason, files });
  }
  return result;
}

type Segment = '**' | ((name: string) => boolean);
function compileSegment(segment: string): Segment {
  if (segment === '**') return segment;
  const [prefix = '', ...between] = segment.split('*');
  const suffix = between.pop();
  if (suffix === undefined) return (name) => name === prefix;
  // Search literal pieces in order; never turn publisher-supplied wildcards into a backtracking regex.
  return (name) => {
    const end = name.length - suffix.length;
    if (prefix.length > end || !name.startsWith(prefix) || !name.endsWith(suffix)) return false;
    let start = prefix.length;
    for (const literal of between) {
      const found = name.indexOf(literal, start);
      if (found < 0 || found + literal.length > end) return false;
      start = found + literal.length;
    }
    return true;
  };
}
function matches(path: readonly string[], pattern: readonly Segment[]): boolean {
  let entry = 0, part = 0, star = -1, resume = 0;
  while (entry < path.length) {
    const segment = pattern[part];
    const name = path[entry];
    if (segment === '**') { star = part++; resume = entry; }
    else if (name !== undefined && segment?.(name)) { entry++; part++; }
    else if (star >= 0) { entry = ++resume; part = star + 1; }
    else return false;
  }
  while (pattern[part] === '**') part++;
  return part === pattern.length;
}

function ensureActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new CatalogError('Pack suggestions were cancelled. No suggestions were used.');
}

async function workspacePaths(repository: string, signal: AbortSignal | undefined): Promise<{ paths: string[]; depthLimited: boolean }> {
  const paths: string[] = [];
  let entries = 0, depthLimited = false;
  const unsafe = () => new CatalogError('Pack suggestions require a readable local directory and will not traverse symbolic links. No suggestions were used.');

  async function walk(directory: string, prefix: string, depth: number): Promise<void> {
    ensureActive(signal);
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) throw unsafe();
    for await (const entry of await opendir(directory, { bufferSize: 16 })) {
      ensureActive(signal);
      if (++entries > MAX_ENTRIES) throw new CatalogError('Pack suggestion scan reached its 10,000-entry limit. No suggestions were used.');
      if (entry.isSymbolicLink()) continue;
      const path = prefix + entry.name;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || (entry.name.startsWith('.') && entry.name !== '.github')) continue;
        if (depth === MAX_DEPTH) { depthLimited = true; continue; }
        await walk(join(directory, entry.name), `${path}/`, depth + 1);
      } else if (entry.isFile()) paths.push(path);
    }
  }

  try {
    ensureActive(signal);
    if (!isAbsolute(repository)) throw unsafe();
    const root = resolve(repository);
    if (!(await lstat(root)).isDirectory()) throw unsafe();
    await walk(await realpath(root), '', 0);
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    throw new CatalogError('The workspace could not be scanned for pack suggestions. No suggestions were used.');
  }
  return { paths: paths.sort(), depthLimited };
}

/** Explicit, read-only catalog suggestions. Matches are local evidence, not install authority. */
export async function fetchPackSuggestions(repository: string, options: CatalogOptions = {}): Promise<PackSuggestions> {
  const { catalog, document } = await fetchPackPresetSource(options);
  const result: PackSuggestions = { catalogCommit: catalog.catalogCommit, suggestions: [], diagnostics: [] };
  if (document === undefined) return result;
  const rules = presets(document);
  if (rules.length === 0) return result;
  const { paths, depthLimited } = await workspacePaths(repository, options.signal);
  ensureActive(options.signal);
  if (depthLimited) result.diagnostics.push('Pack suggestions skipped folders deeper than 12 levels.');
  const known = new Set(catalog.versions.map((version) => version.path));
  const files = paths.map((path) => ({ path, segments: path.split('/') }));
  for (const rule of rules) {
    await setImmediate();
    ensureActive(options.signal);
    const patterns = rule.files.map((file) => file.split('/').map(compileSegment));
    const matchedPaths: string[] = [];
    for (const file of files) {
      if (patterns.some((pattern) => matches(file.segments, pattern))) matchedPaths.push(file.path);
      if (matchedPaths.length === MAX_EXAMPLES) break;
    }
    if (matchedPaths.length === 0) continue;
    for (const pack of rule.packs) {
      if (known.has(pack)) result.suggestions.push({ pack, presetId: rule.id, reason: rule.reason, matchedPaths });
      else result.diagnostics.push(`Preset ${rule.id}: ${pack} has no version in the discovered catalog and was not suggested.`);
    }
  }
  return result;
}
