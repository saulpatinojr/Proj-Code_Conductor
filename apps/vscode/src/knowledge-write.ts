import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readlinkSync, renameSync,
  unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import { readCheckedFile } from '@code-conductor/context-optimizer/checked-read';
import {
  connectionLocationProblem, declarablePath, eligibleSourceText, KNOWLEDGE_SOURCE_BYTES, validateConnection,
  type KnowledgeNote, type VaultConnection,
} from './knowledge.js';
import { assertSeparateKnowledgeVault } from './knowledge-setup.js';

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const APPROVAL_MS = 15 * 60_000;
const START = /^<!-- code-conductor:managed sha256=([a-f0-9]{64}) -->$/;
const END = '<!-- code-conductor:managed-end -->';
const MARKER = /<!--\s*code-conductor\s*:\s*managed/i;

function checkText(text: string): void {
  if (typeof text !== 'string' || !eligibleSourceText(text) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/.test(text)
    || Buffer.from(text).toString('utf8') !== text) {
    throw new Error('Managed note text must be bounded, nonsensitive, lossless UTF-8 Markdown.');
  }
}

/** Changes only the owned opening marker and block body. All other bytes are copied verbatim. */
export function planManagedBlock(text: string, replacement: string): { after: string; diff: string } {
  checkText(text);
  checkText(replacement);
  if (MARKER.test(replacement) || (replacement !== '' && !replacement.endsWith('\n'))) {
    throw new Error('Replacement must have no managed markers and must be empty or end in a newline.');
  }
  const markers = [...text.matchAll(new RegExp(`${MARKER.source}[^\\n]*(?:\\n|$)`, 'gi'))];
  const [start, end] = markers;
  const startLine = start?.[0].replace(/\r?\n$/, '');
  const digest = startLine && START.exec(startLine)?.[1];
  if (markers.length !== 2 || start?.index === undefined || end?.index === undefined || !digest
    || (start.index !== 0 && text[start.index - 1] !== '\n') || text[end.index - 1] !== '\n'
    || end[0].replace(/\r?\n$/, '') !== END) {
    throw new Error('Expected exactly one well-formed managed block.');
  }
  if (/^\uFEFF?---\r?\n/.test(text)) {
    const frontmatter = /^\uFEFF?---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/.exec(text);
    if (!frontmatter || start.index < frontmatter[0].length) throw new Error('A managed block cannot be in frontmatter.');
  }
  const body = text.slice(start.index + start[0].length, end.index);
  if (sha256(body) !== digest) throw new Error('The managed block was edited outside this workflow. It will not be overwritten.');
  const before = start[0] + body;
  const updated = start[0].replace(digest, sha256(replacement)) + replacement;
  const after = text.slice(0, start.index) + updated + text.slice(end.index);
  checkText(after);
  // Quote literal lines so tabs, spaces and LF/CRLF changes are visible in a plain-text preview.
  const line = text.slice(0, start.index).split('\n').length;
  const diff = (value: string, prefix: string) => [...value.matchAll(/[^\n]*\n/g)]
    .map(([entry]) => `${prefix} ${JSON.stringify(entry)}`).join('\n');
  return { after, diff: before === updated ? '' : `Managed block, line ${line} (quoted literal lines)\n${diff(before, '-')}\n${diff(updated, '+')}` };
}

export interface ManagedKnowledgePreview {
  readonly path: string;
  readonly absolutePath: string;
  readonly diff: string;
  readonly digest: string;
}

export interface ManagedKnowledgeWriteHost {
  /** Return the selected repository's saved connection only while owner activation, local trust and user opt-in hold. */
  currentConnection(): VaultConnection | undefined;
  /** Present the exact diff as inert text and return its digest only after a fresh, explicit human confirmation. */
  previewAndConfirm(preview: ManagedKnowledgePreview): Promise<string | undefined>;
  /** Exclude all note/path writers until commit returns; refuse unless filesystem metadata can be preserved. */
  withExclusiveWriter?(absolutePath: string, commit: () => void): void;
}

export function managedKnowledgeWriter(): ManagedKnowledgeWriteHost['withExclusiveWriter'] {
  // The VS Code host cannot exclude Obsidian and sync clients or verify metadata preservation.
  return undefined;
}

const sameConnection = (a: VaultConnection, b: VaultConnection) =>
  a.vault === b.vault && a.folder === b.folder && a.repository === b.repository;
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;
const version = (stat: BigIntStats) =>
  `${identity(stat)}:${stat.nlink}:${stat.mode}:${stat.uid}:${stat.gid}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

function snapshot(connection: VaultConnection, path: string) {
  if (!declarablePath(path) || !path.startsWith(`${connection.folder}/`) || posix.extname(path) !== '.md') {
    throw new Error('Choose a Markdown note inside the connected folder.');
  }
  if (!sameConnection(connection, validateConnection(connection))) throw new Error('The saved vault or repository moved. Reconnect knowledge.');
  const pathProblem = connectionLocationProblem(connection.vault, path, connection.repository);
  if (pathProblem) throw new Error(pathProblem);
  const parentConnection = { ...connection, folder: posix.dirname(path) };
  if (!sameConnection(parentConnection, validateConnection(parentConnection))) {
    throw new Error('The note folder moved. Reconnect knowledge.');
  }
  assertSeparateKnowledgeVault(connection.vault, connection.repository);
  const absolute = join(connection.vault, path);
  const paths = [connection.repository, connection.vault, join(connection.vault, connection.folder), dirname(absolute)];
  const directories = () => paths.map((dir) => {
    const stat = lstatSync(dir, { bigint: true });
    if (!stat.isDirectory()) throw new Error('The vault scope changed.');
    return identity(stat);
  }).join('/');
  const scope = directories();
  const stat = lstatSync(absolute, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid?.() ?? -1)
    || (stat.mode & 0o7022n) !== 0n) throw new Error('Managed writes require a singly linked note owned by you and not writable by others.');
  const text = readCheckedFile(absolute, 'managed knowledge note', KNOWLEDGE_SOURCE_BYTES);
  if (version(stat) !== version(lstatSync(absolute, { bigint: true })) || scope !== directories()) {
    throw new Error('The note or vault scope changed while being read.');
  }
  return { absolute, text, stat, scope };
}

function replaceNote(before: ReturnType<typeof snapshot>, after: string, recheck: () => void): void {
  const directory = dirname(before.absolute);
  const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const anchor = `/proc/self/fd/${dir}`;
    const assertDirectory = () => {
      if (readlinkSync(anchor) !== directory
        || identity(fstatSync(dir, { bigint: true })) !== identity(lstatSync(directory, { bigint: true }))) {
        throw new Error('The note folder changed before the write.');
      }
    };
    assertDirectory();
    const temporary = join(anchor, `.ccon-note-${randomUUID()}.tmp`);
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let replaced = false;
    try {
      try {
        if (fstatSync(fd, { bigint: true }).gid !== before.stat.gid) throw new Error('The staged file would change the note group.');
        writeFileSync(fd, after, 'utf8');
        fchmodSync(fd, Number(before.stat.mode & 0o777n));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      recheck();
      assertDirectory();
      renameSync(temporary, join(anchor, basename(before.absolute)));
      replaced = true;
      fsyncSync(dir);
      if (readCheckedFile(before.absolute, 'managed knowledge note', KNOWLEDGE_SOURCE_BYTES) !== after) {
        throw new Error('The note did not read back as approved.');
      }
    } catch (error) {
      if (replaced) throw new Error('The note was replaced but durability or read-back failed. Inspect it before doing anything else.', { cause: error });
      try { unlinkSync(temporary); }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'The note was not replaced, but the staged file could not be removed.'); }
      throw error;
    }
  } finally { closeSync(dir); }
}

/** ADR 0030: preview and replace only one enrolled block, without using the Obsidian CLI. */
export async function reviewManagedKnowledgeUpdate(
  host: ManagedKnowledgeWriteHost, selected: Pick<KnowledgeNote, 'path' | 'sha256'>, replacement: string,
): Promise<'updated' | 'declined' | 'unchanged'> {
  const current = host.currentConnection();
  if (!current || !host.withExclusiveWriter) throw new Error('Managed writes require an enabled connection and an exclusive local writer.');
  const connection = { ...current };
  const path = selected.path;
  const before = snapshot(connection, path);
  if (sha256(before.text) !== selected.sha256) throw new Error('The note changed after it was selected. Refresh knowledge.');
  const { after, diff } = planManagedBlock(before.text, replacement);
  if (!diff) return 'unchanged';
  const preview = Object.freeze({
    path, absolutePath: before.absolute, diff,
    digest: sha256(JSON.stringify(['managed-knowledge-v1', connection, path, before.scope, version(before.stat), sha256(before.text), sha256(after)])),
  });
  const expires = performance.now() + APPROVAL_MS;
  const approved = await host.previewAndConfirm(preview);
  if (approved === undefined) return 'declined';
  if (approved !== preview.digest) throw new Error('Confirmation did not match the managed note preview.');
  const recheck = () => {
    const active = host.currentConnection();
    if (!active || !sameConnection(active, connection)) throw new Error('Knowledge was disabled or the vault connection changed.');
    if (performance.now() >= expires) throw new Error('The managed note preview expired. Request a new preview.');
    const now = snapshot(connection, path);
    if (now.scope !== before.scope || version(now.stat) !== version(before.stat) || now.text !== before.text) {
      throw new Error('The note or vault scope changed after preview. Nothing was replaced.');
    }
  };
  let attempted = false;
  let updated = false;
  let pending = true;
  try {
    host.withExclusiveWriter(before.absolute, () => {
      if (attempted || !pending) throw new Error('The managed note approval is no longer available.');
      attempted = true;
      recheck();
      replaceNote(before, after, recheck);
      updated = true;
    });
  } finally { pending = false; }
  if (!updated) throw new Error('The exclusive writer did not commit the managed note.');
  return 'updated';
}
