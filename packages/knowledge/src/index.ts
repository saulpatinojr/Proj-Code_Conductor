import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, opendirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { isSensitiveRepositoryPath, redactSecrets, githubOriginRepository, gitTopLevel } from '@code-conductor/git';
import { DESCRIPTOR_LOCATION_SUPPORTED, readCheckedFile, requireDescriptorLocation } from '@code-conductor/context-optimizer/checked-read';
import { knowledgeDate, openTaskLines } from './review.js';
import { parsePackReference } from '@code-conductor/apm-adapter/pack-reference';

const KINDS = ['project', 'repository', 'decision', 'issue', 'pr', 'agent', 'skill', 'pack', 'task', 'run', 'evidence', 'lesson'];
const EDGES = ['depends_on', 'uses', 'implements', 'decided_by', 'validated_by', 'related_to'];
export interface VaultConnection { vault: string; folder: string; repository: string }
export interface KnowledgeSource { kind: 'file' | 'issue' | 'pr' | 'run' | 'pack'; path?: string; sha256?: string; id?: string; state: 'locally_matched' | 'stale' | 'broken' | 'unverified' }
/** A note's own receipt (ADR 0025). Every field is the note's claim; `checked` is human-attested, never a check Code Conductor made. */
export interface KnowledgeReceipt { status: 'active' | 'superseded' | 'unchecked'; checked?: string; url?: string; recheck?: string; topic?: string; supersedes?: string; superseded_by?: string }
/** A human-recorded decision (ADR 0025): when it was made, why, and when to revisit it. */
export interface KnowledgeDecisionRecord { date: string; reason: string; revisit: string }
export interface KnowledgeNote {
  id: string; kind: string; title: string; path: string; sha256: string; observedAt: string; sources: KnowledgeSource[];
  edges: { kind: string; target: string; source: number; state: KnowledgeSource['state'] }[];
  receipt?: KnowledgeReceipt; decision?: KnowledgeDecisionRecord;
  /** One-based line numbers of unchecked Markdown tasks outside frontmatter and fenced code, at most 32. */
  openActions?: number[];
}
export interface KnowledgeIndex { notes: KnowledgeNote[]; diagnostics: string[]; limited: boolean }
export interface KnowledgeRelation {
  anchor: KnowledgeNote;
  source: KnowledgeNote;
  target: KnowledgeNote;
  direction: 'outgoing' | 'backlink';
  kind: string;
  sourceIndex: number;
  sourceState: KnowledgeSource['state'];
}

type KnowledgeSourceReference = Omit<KnowledgeSource, 'state'>;
type KnowledgeEdgeReference = Omit<KnowledgeNote['edges'][number], 'state'>;
interface ParsedKnowledgeMetadata { id: string; kind: string; repository: string; sources: KnowledgeSourceReference[]; edges: KnowledgeEdgeReference[]; receipt?: KnowledgeReceipt; decision?: KnowledgeDecisionRecord }
interface MetadataCacheState {
  maximumEntries: number; maximumBytes: number; scope?: string;
  entries: Map<string, { metadata: ParsedKnowledgeMetadata | undefined; bytes: number }>;
  seen: Set<string>; bytes: number; parsed: number; reused: number;
}
const MAXIMUM_CACHE_ENTRIES = 200;
const MAXIMUM_CACHE_BYTES = 2 * 1024 * 1024;
const metadataCaches = new WeakMap<KnowledgeIndexCache, MetadataCacheState>();

/** Volatile parsed metadata only: no note bodies, source bytes or verification results. */
export class KnowledgeIndexCache {
  constructor(options: { maximumEntries?: number; maximumBytes?: number } = {}) {
    const maximumEntries = options.maximumEntries ?? MAXIMUM_CACHE_ENTRIES;
    const maximumBytes = options.maximumBytes ?? MAXIMUM_CACHE_BYTES;
    if (!Number.isSafeInteger(maximumEntries) || maximumEntries < 1 || maximumEntries > MAXIMUM_CACHE_ENTRIES || !Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > MAXIMUM_CACHE_BYTES) throw new Error('Invalid knowledge cache limits.');
    metadataCaches.set(this, { maximumEntries, maximumBytes, entries: new Map(), seen: new Set(), bytes: 0, parsed: 0, reused: 0 });
  }
  clear(): void {
    const state = metadataCaches.get(this)!;
    state.entries.clear(); state.seen.clear(); state.bytes = 0; state.parsed = 0; state.reused = 0; state.scope = undefined;
  }
  get statistics(): Readonly<{ entries: number; bytes: number; parsed: number; reused: number }> {
    const state = metadataCaches.get(this)!;
    return Object.freeze({ entries: state.entries.size, bytes: state.bytes, parsed: state.parsed, reused: state.reused });
  }
}
function beginMetadataScan(cache: KnowledgeIndexCache | undefined, connection: VaultConnection): void {
  if (!cache) return;
  const scope = JSON.stringify([1, connection.vault, connection.folder, connection.repository]);
  const state = metadataCaches.get(cache)!;
  if (state.scope !== scope) cache.clear();
  state.scope = scope; state.seen.clear();
}
function endMetadataScan(cache: KnowledgeIndexCache | undefined): void {
  if (!cache) return;
  const state = metadataCaches.get(cache)!;
  for (const [key, entry] of state.entries) if (!state.seen.has(key)) { state.entries.delete(key); state.bytes -= entry.bytes; }
  state.seen.clear();
}
function discardMetadata(cache: KnowledgeIndexCache | undefined, sha256: string): void {
  const state = cache && metadataCaches.get(cache);
  const entry = state?.entries.get(sha256);
  if (state && entry) { state.entries.delete(sha256); state.bytes -= entry.bytes; }
}
function parsedMetadata(text: string, sha256: string, cache?: KnowledgeIndexCache): ParsedKnowledgeMetadata | undefined {
  if (!cache) return parseMetadata(text);
  const state = metadataCaches.get(cache)!;
  state.seen.add(sha256);
  const hit = state.entries.get(sha256);
  if (hit) {
    state.reused += 1;
    state.entries.delete(sha256); state.entries.set(sha256, hit);
    return structuredClone(hit.metadata);
  }
  state.parsed += 1;
  const metadata = parseMetadata(text);
  const bytes = Buffer.byteLength(JSON.stringify(metadata) ?? 'null');
  if (bytes <= state.maximumBytes) {
    while (state.entries.size >= state.maximumEntries || state.bytes + bytes > state.maximumBytes) {
      const oldest = state.entries.keys().next().value!;
      state.bytes -= state.entries.get(oldest)!.bytes; state.entries.delete(oldest);
    }
    state.entries.set(sha256, { metadata, bytes }); state.bytes += bytes;
  }
  return structuredClone(metadata);
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function plain(value: unknown, max = 200): value is string { return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value); }
/** True when a note could declare this repository-relative path as a `file` source (the same length and character rules). */
export function declarablePath(path: string): boolean { return plain(path, 500); }
function within(root: string, candidate: string): boolean { const offset = relative(root, candidate); return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)); }
function forbiddenLocation(path: string): boolean {
  const absolute = resolve(path);
  if (absolute.split(/[\\/]+/).some((part) => part.startsWith('.') || isSensitiveRepositoryPath(part))) return true;
  const home = process.env.CODE_CONDUCTOR_HOME || join(homedir(), '.code-conductor');
  let runRoot = resolve(home, 'runs');
  try { runRoot = realpathSync(runRoot); } catch { /* absent state is still excluded by its resolved path */ }
  return within(runRoot, absolute);
}
/** Largest source file the index reads; a larger one is shown as broken. */
export const KNOWLEDGE_SOURCE_BYTES = 65536;
/** Every bound the index applies to one scan. The extension and `ccon knowledge` use these same values. */
export const KNOWLEDGE_INDEX_LIMITS = Object.freeze({
  /** Directory entries looked at before the scan stops. */
  entries: 400,
  /** Markdown notes read before the scan stops. */
  notes: 200,
  /** Bytes read across notes and sources before the scan stops. */
  totalBytes: 4194304,
  /** Folder depth below the selected folder. */
  depth: 8,
  /** Largest note or source file read. */
  fileBytes: KNOWLEDGE_SOURCE_BYTES,
  /** Largest frontmatter block parsed. */
  frontmatterBytes: 8192,
  /** Most sources, and most edges, one note may declare. */
  sourcesPerNote: 32,
  edgesPerNote: 32,
  /** Text search results returned. */
  searchResults: 50,
});
const LIMIT = KNOWLEDGE_INDEX_LIMITS;
/** True when the index would read this source text: within the size limit, lossless UTF-8, nothing that looks like a secret. */
export function eligibleSourceText(text: string): boolean {
  return Buffer.byteLength(text) <= KNOWLEDGE_SOURCE_BYTES && !text.includes('�') && !sensitiveText(text);
}
/** Why a connection to this vault, folder and repository would be refused, checked before anything exists; undefined when it would not be. */
export function connectionLocationProblem(vault: string, folder: string, repository: string): string | undefined {
  if (forbiddenLocation(vault) || forbiddenLocation(repository)) return 'The vault or the repository is inside a hidden or private folder, so the knowledge index would refuse it.';
  if (!plain(folder, 500) || !safeRelative(folder)) return 'The planned vault folder is not one the knowledge index accepts.';
  return undefined;
}
/** True when the knowledge index would accept this note's `code_conductor` metadata. */
export function noteMetadataAccepted(text: string): boolean {
  try { return parseMetadata(text) !== undefined; } catch { return false; }
}
function sensitiveText(text: string): boolean {
  return !!redactSecrets(text).redacted || /\b(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s"'<>]+/i.test(text);
}
function safeRelative(path: string): boolean { return !isAbsolute(path) && !/^[A-Za-z]:/.test(path) && !path.includes('\\') && path.split('/').every((part) => !!part && !part.startsWith('.') && !isSensitiveRepositoryPath(part)); }
function safeCanonical(root: string, path: string): string {
  if (!safeRelative(path) || forbiddenLocation(resolve(root, path))) throw new Error('Unsafe knowledge path.');
  let candidate = root;
  for (const part of path.split('/')) {
    candidate = join(candidate, part);
    if (lstatSync(candidate).isSymbolicLink()) throw new Error('Symlinks are excluded.');
  }
  const canonical = realpathSync(candidate);
  if (!within(root, canonical) || canonical !== resolve(root, path)) throw new Error('Knowledge path escaped its scope.');
  return canonical;
}
/** A saved connection whose vault or repository now resolves somewhere else is refused: reconnect instead of following it. */
function storedConnection(input: VaultConnection): VaultConnection {
  const connection = validateConnection(input);
  if (connection.vault !== input.vault || connection.repository !== input.repository) throw new Error('The vault or repository moved since it was connected. Reconnect knowledge.');
  return connection;
}
export function validateConnection(connection: VaultConnection): VaultConnection {
  requireDescriptorLocation('knowledge vault');
  if (![connection.vault, connection.repository].every((path) => typeof path === 'string' && isAbsolute(path)) || !plain(connection.folder, 500)) throw new Error('Select a local vault, contained folder and repository.');
  if (lstatSync(connection.vault).isSymbolicLink()) throw new Error('Symlinked vaults are excluded.');
  const vault = realpathSync(connection.vault); const repository = realpathSync(connection.repository);
  if (forbiddenLocation(vault) || forbiddenLocation(repository)) throw new Error('Private state is not a knowledge vault.');
  const folder = safeCanonical(vault, connection.folder);
  if (!lstatSync(folder).isDirectory()) throw new Error('Choose a contained vault folder.');
  return { vault, repository, folder: relative(vault, folder).split('\\').join('/') };
}
function sourceReference(value: unknown): KnowledgeSourceReference {
  if (!record(value) || Object.keys(value).some((key) => !['kind', 'path', 'sha256', 'id'].includes(key))) throw new Error('Unsupported source.');
  if (value.kind === 'file' && plain(value.path, 500) && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)) {
    if (!safeRelative(value.path)) throw new Error('Unsafe source path.');
    return { kind: 'file', path: value.path, sha256: value.sha256 };
  }
  if (typeof value.kind === 'string' && ['issue', 'pr'].includes(value.kind) && plain(value.id) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]{0,9}$/.test(value.id)) return { kind: value.kind as 'issue' | 'pr', id: value.id };
  if (value.kind === 'run' && plain(value.id, 160) && /^[A-Za-z0-9_-]+$/.test(value.id)) return { kind: 'run', id: value.id };
  // A pack by its declared package reference (ADR 0029): navigation only, never install, audit or runtime state.
  if (value.kind === 'pack' && plain(value.id, 300) && parsePackReference(value.id)) return { kind: 'pack', id: value.id };
  throw new Error('Unsupported source.');
}
/** A note's metadata breaks a documented format rule. The message names the rule and holds no note content, so it is shown with the note's path. */
class KnowledgeFormatError extends Error {}
const NOTE_ID = /^[A-Za-z0-9_-]+$/;
const RECEIPT_RULE = 'code_conductor.receipt needs a status (active, superseded or unchecked) and may have checked (YYYY-MM-DD), url (https, at most 500 characters), recheck (at most 500 characters), topic, supersedes and superseded_by (note ids); superseded_by is required when, and only when, the status is superseded, and no other keys.';
function receiptMetadata(value: unknown, id: string): KnowledgeReceipt {
  if (!record(value) || Object.keys(value).some((key) => !['status', 'checked', 'url', 'recheck', 'topic', 'supersedes', 'superseded_by'].includes(key))) throw new KnowledgeFormatError(RECEIPT_RULE);
  const { status, checked, url, recheck, topic, supersedes, superseded_by: supersededBy } = value;
  const optionalId = (item: unknown) => item === undefined || (plain(item, 80) && NOTE_ID.test(item) && item !== id);
  if (typeof status !== 'string' || !['active', 'superseded', 'unchecked'].includes(status)
    || (checked !== undefined && !knowledgeDate(checked))
    || (url !== undefined && !(plain(url, 500) && /^https:\/\/[^\s<>"'`]+$/.test(url)))
    || (recheck !== undefined && !plain(recheck, 500))
    || !optionalId(topic) || !optionalId(supersedes) || !optionalId(supersededBy)
    || (status === 'superseded') !== (supersededBy !== undefined)) throw new KnowledgeFormatError(RECEIPT_RULE);
  const receipt: KnowledgeReceipt = { status: status as KnowledgeReceipt['status'] };
  if (checked !== undefined) receipt.checked = checked as string;
  if (url !== undefined) receipt.url = url as string;
  if (recheck !== undefined) receipt.recheck = recheck as string;
  if (topic !== undefined) receipt.topic = topic as string;
  if (supersedes !== undefined) receipt.supersedes = supersedes as string;
  if (supersededBy !== undefined) receipt.superseded_by = supersededBy as string;
  return receipt;
}
function decisionMetadata(value: unknown, kind: string): KnowledgeDecisionRecord {
  if (kind !== 'decision' || !record(value) || Object.keys(value).some((key) => !['date', 'reason', 'revisit'].includes(key))
    || !knowledgeDate(value.date) || !plain(value.reason, 500) || !plain(value.revisit, 500)) {
    throw new KnowledgeFormatError('code_conductor.decision is only for kind decision and needs a date (YYYY-MM-DD), a reason and a revisit condition (each at most 500 characters), and no other keys.');
  }
  return { date: value.date, reason: value.reason, revisit: value.revisit };
}
function parseMetadata(text: string): ParsedKnowledgeMetadata | undefined {
  // Screening precedes retention: cache entries never contain note bodies or credentials.
  if (sensitiveText(text)) throw new Error('Sensitive note excluded.');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  if (Buffer.byteLength(match[1]!) > LIMIT.frontmatterBytes) throw new Error('Frontmatter too large.');
  const parsed = parseDocument(match[1]!, { logLevel: 'silent' });
  if (parsed.errors.length || parsed.warnings.length) throw new Error('Unsupported frontmatter.');
  const metadata: unknown = parsed.toJS({ maxAliasCount: 10 });
  if (!record(metadata) || !record(metadata.code_conductor)) return undefined;
  const data = metadata.code_conductor;
  const keys = ['version', 'id', 'kind', 'repository', 'sources', 'edges', ...(data.version === 2 ? ['receipt', 'decision'] : [])];
  if (Object.keys(data).some((key) => !keys.includes(key)) || (data.version !== 1 && data.version !== 2) || !plain(data.id, 80) || !NOTE_ID.test(data.id) || (!plain(data.kind, 40) || !KINDS.includes(data.kind)) || !plain(data.repository, 1000) || !isAbsolute(data.repository)) throw new KnowledgeFormatError(`code_conductor needs version 1 (or version 2 to add a receipt or decision), an id of letters, digits, - or _, a kind (${KINDS.join(', ')}) and an absolute repository path, and no other keys.`);
  if (!Array.isArray(data.sources) || data.sources.length > LIMIT.sourcesPerNote) throw new KnowledgeFormatError('code_conductor.sources must be a list of at most 32 sources; write sources: [] when there are none.');
  if (!Array.isArray(data.edges) || data.edges.length > LIMIT.edgesPerNote) throw new KnowledgeFormatError('code_conductor.edges must be a list of at most 32 edges; write edges: [] when there are none.');
  const sources = data.sources.map(sourceReference);
  const edges = data.edges.map((edge) => {
    if (!record(edge) || Object.keys(edge).some((key) => !['kind', 'target', 'source'].includes(key)) || (!plain(edge.kind, 40) || !EDGES.includes(edge.kind)) || !plain(edge.target, 80) || !/^[A-Za-z0-9_-]+$/.test(edge.target) || !Number.isSafeInteger(edge.source) || Number(edge.source) < 0 || Number(edge.source) >= sources.length) throw new KnowledgeFormatError(`Each edge needs a kind (${EDGES.join(', ')}), a target note id and the index of one of its sources, and no other keys.`);
    return { kind: edge.kind, target: edge.target, source: Number(edge.source) };
  });
  const result: ParsedKnowledgeMetadata = { id: data.id, kind: data.kind, repository: data.repository, sources, edges };
  if (data.receipt !== undefined) result.receipt = receiptMetadata(data.receipt, data.id);
  if (data.decision !== undefined) result.decision = decisionMetadata(data.decision, data.kind);
  return result;
}
function note(metadata: ParsedKnowledgeMetadata | undefined, path: string, sha256: string, repository: string, readSource: (path: string, hash: string) => KnowledgeSource['state'], githubRepository: () => string | undefined): KnowledgeNote | undefined {
  if (!metadata || realpathSync(metadata.repository) !== repository) return undefined;
  const sources = metadata.sources.map((source): KnowledgeSource => {
    if (source.kind === 'file') return { ...source, state: readSource(source.path!, source.sha256!) };
    if ((source.kind === 'issue' || source.kind === 'pr') && source.id!.split('#')[0]!.toLowerCase() !== githubRepository()) throw new Error('Unsupported source.');
    return { ...source, state: 'unverified' };
  });
  const result: KnowledgeNote = { id: metadata.id, kind: metadata.kind, title: basename(path, '.md'), path, sha256, observedAt: new Date().toISOString(), sources, edges: metadata.edges.map((edge) => ({ ...edge, state: sources[edge.source]!.state })) };
  if (metadata.receipt) result.receipt = metadata.receipt;
  if (metadata.decision) result.decision = metadata.decision;
  return result;
}

/** On-demand metadata only. No writes, provider context, network or persistent index. */
export function indexVault(input: VaultConnection, cache?: KnowledgeIndexCache): KnowledgeIndex {
  let connection: VaultConnection; let root: string;
  try { connection = storedConnection(input); root = safeCanonical(connection.vault, connection.folder); }
  catch (error) { cache?.clear(); throw error; }
  beginMetadataScan(cache, connection);
  const result: KnowledgeIndex = { notes: [], diagnostics: [], limited: false };
  let entriesSeen = 0; let filesSeen = 0; let bytesSeen = 0;
  let identityLoaded = false; let identity: string | undefined;
  const githubRepository = (): string | undefined => {
    if (!identityLoaded) {
      identityLoaded = true;
      try {
        // Only the repository's own top level: a subfolder must not borrow an enclosing checkout's origin.
        const top = gitTopLevel(connection.repository);
        if (top !== undefined && realpathSync(top) === connection.repository) identity = githubOriginRepository(connection.repository);
      } catch { /* no selected-repository GitHub identity means no remote reference is accepted */ }
    }
    return identity;
  };
  const checkedText = (path: string, label: string): string => {
    const allowance = Math.min(LIMIT.fileBytes, LIMIT.totalBytes - bytesSeen);
    if (allowance <= 0) { result.limited = true; throw new Error('Read budget exhausted.'); }
    // Reserve before reading: rejected/changed/invalid UTF-8 reads still consume budget.
    bytesSeen += allowance;
    const text = readCheckedFile(path, label, allowance);
    if (text.includes('\uFFFD')) throw new Error('Non-lossless UTF-8 text excluded.');
    bytesSeen -= allowance - Buffer.byteLength(text);
    return text;
  };
  const sourceHashes = new Map<string, string | undefined>();
  const readSource = (path: string, hash: string): KnowledgeSource['state'] => {
    if (!sourceHashes.has(path)) {
      let observed: string | undefined;
      // With less than one full read allowance left, a refused read may only mean the budget was too small.
      const partial = LIMIT.totalBytes - bytesSeen < LIMIT.fileBytes;
      try {
        if (bytesSeen >= LIMIT.totalBytes) { result.limited = true; return 'unverified'; }
        const file = safeCanonical(connection.repository, path);
        const text = checkedText(file, 'knowledge source');
        if (sensitiveText(text)) throw new Error('Sensitive source excluded.');
        observed = digest(text);
      } catch {
        if (partial) { result.limited = true; return 'unverified'; }
        /* otherwise unavailable sources remain broken */
      }
      sourceHashes.set(path, observed);
    }
    const observed = sourceHashes.get(path);
    return observed === undefined ? 'broken' : observed === hash ? 'locally_matched' : 'stale';
  };
  const visit = (directory: string, depth: number): void => {
    if (depth > LIMIT.depth) { result.limited = true; return; }
    const handle = opendirSync(directory, { bufferSize: 16 });
    try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (++entriesSeen > LIMIT.entries || filesSeen >= LIMIT.notes || bytesSeen >= LIMIT.totalBytes) { result.limited = true; return; }
      if (!plain(entry.name, 200) || entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const path = relative(connection.vault, join(directory, entry.name)).split('\\').join('/');
      try {
        if (redactSecrets(path).redacted) throw new Error('Sensitive path excluded.');
        const canonical = safeCanonical(connection.vault, path);
        if (entry.isDirectory()) { visit(canonical, depth + 1); continue; }
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        filesSeen += 1;
        const text = checkedText(canonical, 'knowledge note');
        const sha256 = digest(text);
        const metadata = parsedMetadata(text, sha256, cache);
        try {
          const parsed = note(metadata, path, sha256, connection.repository, readSource, githubRepository);
          if (parsed) {
            // Found in the same descriptor-checked read that was hashed; the body itself is not retained.
            const openActions = openTaskLines(text);
            if (openActions.length) parsed.openActions = openActions;
            result.notes.push(parsed);
          }
          else if (metadata) discardMetadata(cache, sha256);
        } catch (error) { discardMetadata(cache, sha256); throw error; }
      } catch (error) { result.diagnostics.push(error instanceof KnowledgeFormatError ? `${path} was excluded: ${error.message}` : 'A note or directory was excluded by scope, format, sensitivity or read limits.'); }
    }
    } finally { handle.closeSync(); }
  };
  try { visit(root, 0); }
  catch (error) { cache?.clear(); throw error; }
  endMetadataScan(cache);
  const duplicates = new Set(result.notes.filter((item, index, all) => all.findIndex((other) => other.id === item.id) !== index).map((item) => item.id));
  if (duplicates.size) { result.notes = result.notes.filter((item) => !duplicates.has(item.id)); result.diagnostics.push('Duplicate note identities were excluded.'); }
  result.notes.sort((a, b) => a.path.localeCompare(b.path));
  const identities = new Set(result.notes.map((item) => item.id));
  for (const item of result.notes) for (const edge of item.edges) if (!identities.has(edge.target)) edge.state = 'broken';
  if (bytesSeen >= LIMIT.totalBytes) result.limited = true;
  if (result.limited) result.diagnostics.push('Knowledge scan limit reached; narrow the selected folder.');
  return result;
}
/** Resolve only links declared in the current index; missing targets are never navigable. */
export function relatedKnowledgeNotes(index: KnowledgeIndex, selected: KnowledgeNote): KnowledgeRelation[] {
  const notesById = new Map(index.notes.map((item) => [item.id, item]));
  const relations: KnowledgeRelation[] = [];
  for (const edge of selected.edges) {
    const note = notesById.get(edge.target);
    if (note && note.id !== selected.id) relations.push({
      anchor: selected, source: selected, target: note, direction: 'outgoing', kind: edge.kind,
      sourceIndex: edge.source, sourceState: edge.state,
    });
  }
  for (const note of index.notes) {
    if (note.id === selected.id) continue;
    for (const edge of note.edges) {
      if (edge.target === selected.id) relations.push({
        anchor: selected, source: note, target: selected, direction: 'backlink', kind: edge.kind,
        sourceIndex: edge.source, sourceState: edge.state,
      });
    }
  }
  return relations.sort((a, b) => {
    const aNote = a.direction === 'outgoing' ? a.target : a.source;
    const bNote = b.direction === 'outgoing' ? b.target : b.source;
    return aNote.title.localeCompare(bNote.title) || a.direction.localeCompare(b.direction) || a.kind.localeCompare(b.kind);
  });
}
function sameKnowledgeNote(current: KnowledgeNote | undefined, expected: KnowledgeNote): current is KnowledgeNote {
  return !!current && current.id === expected.id && current.path === expected.path && current.sha256 === expected.sha256
    && JSON.stringify(current.sources) === JSON.stringify(expected.sources)
    && JSON.stringify(current.edges) === JSON.stringify(expected.edges);
}
export function resolveKnowledgeNote(connection: VaultConnection, selected: KnowledgeNote, cache?: KnowledgeIndexCache): string {
  const current = indexVault(connection, cache).notes.find((item) => item.id === selected.id && item.path === selected.path);
  if (!sameKnowledgeNote(current, selected)) throw new Error('The note changed, moved or is no longer in scope. Refresh knowledge.');
  return safeCanonical(storedConnection(connection).vault, current.path);
}
export interface KnowledgeTextMatch { note: KnowledgeNote; excerpt: string }
const SEARCH_RESULTS = LIMIT.searchResults;
/**
 * Explicit, on-demand note-text search. Bodies are re-read through the same scoped, bounded,
 * descriptor-checked path, never retained, and a note whose bytes changed since it was indexed
 * is skipped rather than matched. Sensitive notes never reach the index, so they are not searched.
 */
export function searchKnowledgeText(connection: VaultConnection, index: KnowledgeIndex, query: string): { matches: KnowledgeTextMatch[]; skipped: number; limited: boolean } {
  const needle = query.trim();
  if (!plain(needle, 100) || needle.length < 2) throw new Error('Search text must be 2 to 100 printable characters.');
  const lower = needle.toLowerCase();
  const vault = storedConnection(connection).vault;
  const matches: KnowledgeTextMatch[] = [];
  let skipped = 0; let budget = LIMIT.totalBytes; let limited = false;
  for (const item of index.notes) {
    if (matches.length >= SEARCH_RESULTS || budget <= 0) { limited = true; break; }
    let text: string;
    try {
      const allowance = Math.min(LIMIT.fileBytes, budget);
      text = readCheckedFile(safeCanonical(vault, item.path), 'knowledge note', allowance);
      budget -= allowance;
      if (digest(text) !== item.sha256) { skipped += 1; continue; }
    } catch { skipped += 1; continue; }
    const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
    const at = body.toLowerCase().indexOf(lower);
    const inTitle = item.title.toLowerCase().includes(lower);
    if (at < 0 && !inTitle) continue;
    const excerpt = at < 0 ? '' : body.slice(Math.max(0, at - 40), at + needle.length + 60).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
    matches.push({ note: item, excerpt });
  }
  return { matches, skipped, limited };
}
/** Re-read both endpoints and the exact declared edge before following a picker result. */
export function resolveKnowledgeRelation(connection: VaultConnection, relation: KnowledgeRelation, cache?: KnowledgeIndexCache): string {
  const index = indexVault(connection, cache);
  const currentAnchor = index.notes.find((note) => note.id === relation.anchor.id && note.path === relation.anchor.path);
  const currentSource = index.notes.find((note) => note.id === relation.source.id && note.path === relation.source.path);
  const currentTarget = index.notes.find((note) => note.id === relation.target.id && note.path === relation.target.path);
  const directionMatchesAnchor = relation.direction === 'outgoing'
    ? relation.source.id === relation.anchor.id && relation.source.path === relation.anchor.path
    : relation.target.id === relation.anchor.id && relation.target.path === relation.anchor.path;
  const edgeStillExists = currentSource?.edges.some((edge) =>
    edge.kind === relation.kind && edge.target === relation.target.id && edge.source === relation.sourceIndex && edge.state === relation.sourceState,
  ) ?? false;
  if (!directionMatchesAnchor
    || !sameKnowledgeNote(currentAnchor, relation.anchor)
    || !sameKnowledgeNote(currentSource, relation.source)
    || !sameKnowledgeNote(currentTarget, relation.target)
    || !edgeStillExists) {
    throw new Error('The selected knowledge relationship changed or is no longer in scope. Refresh knowledge.');
  }
  const destination = relation.direction === 'outgoing' ? currentTarget : currentSource;
  return safeCanonical(storedConnection(connection).vault, destination.path);
}
/** A stable key for one declared source: `file:<path>`, `issue:<owner/repo#n>`, `pr:<owner/repo#n>`, `run:<id>` or `pack:<reference>`. */
export function knowledgeSourceKey(source: Pick<KnowledgeSource, 'kind' | 'path' | 'id'>): string {
  // GitHub owners, repository names and pack references ignore case; paths and run identifiers do not.
  return source.kind === 'file' ? `file:${source.path}` : source.kind === 'run' ? `run:${source.id}` : `${source.kind}:${source.id?.toLowerCase()}`;
}
export interface KnowledgeSourceEntry { key: string; source: Omit<KnowledgeSource, 'state' | 'sha256'>; states: KnowledgeSource['state'][]; notes: KnowledgeNote[] }
/** Every source the current index declares, with the notes that declare it and each state it was seen in. */
export function knowledgeSources(index: KnowledgeIndex): KnowledgeSourceEntry[] {
  const entries = new Map<string, KnowledgeSourceEntry>();
  for (const item of index.notes) for (const source of item.sources) {
    const key = knowledgeSourceKey(source);
    const entry = entries.get(key) ?? { key, source: source.kind === 'file' ? { kind: 'file', path: source.path } : { kind: source.kind, id: source.id }, states: [], notes: [] };
    if (!entry.states.includes(source.state)) entry.states.push(source.state);
    if (!entry.notes.includes(item)) entry.notes.push(item);
    entries.set(key, entry);
  }
  return [...entries.values()].sort((a, b) => a.key.localeCompare(b.key));
}
/** Notes in the current index that declare this source; a source no note declares finds nothing. */
export function notesForSource(index: KnowledgeIndex, key: string): KnowledgeNote[] {
  return index.notes.filter((item) => item.sources.some((source) => knowledgeSourceKey(source) === key));
}
export type KnowledgeSourceTarget =
  | { type: 'file'; path: string; state: KnowledgeSource['state']; sha256: string }
  | { type: 'github'; url: string; state: KnowledgeSource['state'] }
  | { type: 'run'; id: string; state: KnowledgeSource['state'] }
  | { type: 'pack'; reference: string; state: KnowledgeSource['state'] };
/**
 * Re-index, require the note unchanged, and resolve one of its declared sources to a fixed native destination:
 * a repository file (canonical, no symlinks, inside the repository), a GitHub issue or pull request URL built from
 * the validated identifier whose owner matches the repository's GitHub `origin`, or a run identifier. Nothing in
 * the note supplies a URL. A missing file is refused.
 */
export function resolveKnowledgeSource(connection: VaultConnection, selected: KnowledgeNote, sourceIndex: number, cache?: KnowledgeIndexCache): KnowledgeSourceTarget {
  const current = indexVault(connection, cache).notes.find((item) => item.id === selected.id && item.path === selected.path);
  if (!sameKnowledgeNote(current, selected) || !Number.isSafeInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= current.sources.length) throw new Error('The note changed, moved or is no longer in scope. Refresh knowledge.');
  const source = current.sources[sourceIndex]!;
  if (source.kind === 'file') {
    // The same bounded, descriptor-checked, single-link and credential-screened read the index uses.
    if (source.state === 'broken') throw new Error('The source is missing, blocked or unreadable.');
    const path = safeCanonical(storedConnection(connection).repository, source.path!);
    const text = readCheckedFile(path, 'knowledge source', KNOWLEDGE_SOURCE_BYTES);
    if (!eligibleSourceText(text)) throw new Error('The source is blocked.');
    const sha256 = digest(text);
    // A source listed as matched must still match; otherwise the state shown would be wrong.
    if (source.state === 'locally_matched' && sha256 !== source.sha256) throw new Error('The source changed since it was listed. Refresh knowledge.');
    return { type: 'file', path, state: source.state, sha256 };
  }
  if (source.kind === 'run') return { type: 'run', id: source.id!, state: source.state };
  if (source.kind === 'pack') return { type: 'pack', reference: source.id!, state: source.state };
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9][0-9]{0,9})$/.exec(source.id!);
  if (!match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') throw new Error('Unsupported source.');
  return { type: 'github', url: `https://github.com/${match[1]}/${match[2]}/${source.kind === 'pr' ? 'pull' : 'issues'}/${match[3]}`, state: source.state };
}
/**
 * After the editor opened a checked file: true when the file still holds the checked bytes and the editor's text is
 * those bytes, ignoring a byte-order mark and CRLF line ends, which the editor may normalize.
 */
export function openedTextMatches(path: string, expectedSha256: string, opened: string): boolean {
  try {
    const text = readCheckedFile(path, 'knowledge file', KNOWLEDGE_SOURCE_BYTES);
    const normal = (value: string) => value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    return digest(text) === expectedSha256 && normal(opened) === normal(text);
  } catch { return false; }
}
export function obsidianOpenUri(absolutePath: string): string {
  if (!plain(absolutePath, 4096)) throw new Error('Invalid note path.');
  if (!isAbsolute(absolutePath) && !/^[A-Za-z]:[\\/]/.test(absolutePath)) throw new Error('An absolute note path is required.');
  // VS Code's external opener decodes then re-encodes URIs. Reserved query
  // characters would become parameters or change meaning; use the editor instead.
  if (/[&#?%+=;]/.test(absolutePath)) throw new Error('Use the native editor for this note path.');
  return `obsidian://open?path=${encodeURIComponent(absolutePath)}`;
}

export type KnowledgeConnectionStatus = 'connected' | 'not_connected' | 'unsupported_platform';
export interface KnowledgeIndexSummary {
  notes: number; limited: boolean; diagnostics: string[];
  kinds: Record<string, number>;
  sourceStates: Record<KnowledgeSource['state'], number>;
  edges: number; brokenEdges: number;
  receipts: Record<KnowledgeReceipt['status'] | 'none', number>;
  decisionRecords: number; openActions: number;
}
/** What `ccon knowledge` reports: the requested and resolved connection, the index limits and the scan's own diagnostics. */
export interface KnowledgeDiagnostics {
  status: KnowledgeConnectionStatus;
  platform: string;
  requested: VaultConnection;
  connection?: VaultConnection;
  problem?: string;
  limits: typeof KNOWLEDGE_INDEX_LIMITS;
  index?: KnowledgeIndexSummary;
}
function missingPart(requested: VaultConnection): string {
  if (!existsSync(requested.vault)) return 'The vault does not exist.';
  if (!existsSync(requested.repository)) return 'The repository does not exist.';
  return 'The folder does not exist in the vault.';
}
/** Counts only: no note text, titles or source contents. */
export function summarizeKnowledgeIndex(index: KnowledgeIndex): KnowledgeIndexSummary {
  const summary: KnowledgeIndexSummary = {
    notes: index.notes.length, limited: index.limited, diagnostics: [...index.diagnostics], kinds: {},
    sourceStates: { locally_matched: 0, stale: 0, broken: 0, unverified: 0 }, edges: 0, brokenEdges: 0,
    receipts: { active: 0, superseded: 0, unchecked: 0, none: 0 }, decisionRecords: 0, openActions: 0,
  };
  for (const item of index.notes) {
    summary.kinds[item.kind] = (summary.kinds[item.kind] ?? 0) + 1;
    for (const source of item.sources) summary.sourceStates[source.state] += 1;
    summary.edges += item.edges.length;
    summary.brokenEdges += item.edges.filter((edge) => edge.state === 'broken').length;
    summary.receipts[item.receipt?.status ?? 'none'] += 1;
    if (item.decision) summary.decisionRecords += 1;
    summary.openActions += item.openActions?.length ?? 0;
  }
  return summary;
}
/**
 * One explicit, read-only diagnostic scan of a vault folder for a repository (ADR 0028). It runs the same connection
 * checks and the same bounded index as the extension, with no cache: nothing is written, saved or started, and no
 * Obsidian is needed. Where an opened file's location cannot be verified (anything but Linux), no path is touched.
 */
export function knowledgeDiagnostics(requested: VaultConnection): { report: KnowledgeDiagnostics; index?: KnowledgeIndex } {
  const base = { platform: process.platform, requested: { vault: requested.vault, folder: requested.folder, repository: requested.repository }, limits: KNOWLEDGE_INDEX_LIMITS };
  if (!DESCRIPTOR_LOCATION_SUPPORTED) {
    return { report: { ...base, status: 'unsupported_platform', problem: `Knowledge notes are read only on Linux (including WSL), where an opened file's location can be verified. On ${process.platform} nothing was read.` } };
  }
  let connection: VaultConnection;
  try { connection = validateConnection(requested); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // Only the index's own fixed messages are shown; a file system error could name paths outside the request.
    const problem = code === 'ENOENT' ? missingPart(requested) : code ? 'The vault, folder or repository could not be read.' : error instanceof Error ? error.message : 'The connection was refused.';
    return { report: { ...base, status: 'not_connected', problem } };
  }
  try {
    const index = indexVault(connection);
    return { report: { ...base, status: 'connected', connection, index: summarizeKnowledgeIndex(index) }, index };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { report: { ...base, status: 'not_connected', connection, problem: code ? 'The vault folder could not be read.' : error instanceof Error ? error.message : 'The scan was refused.' } };
  }
}
