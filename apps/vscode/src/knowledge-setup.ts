import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stringify } from 'yaml';
import { readCheckedFile, requireDescriptorLocation } from '@code-conductor/context-optimizer/checked-read';
import { KNOWLEDGE_SOURCE_BYTES, connectionLocationProblem, eligibleSourceText, noteMetadataAccepted } from './knowledge.js';

/**
 * Optional knowledge layer setup (ADR 0023). Off unless the person turns on the
 * `codeConductor.knowledge.enabled` user setting. With it on, a person chooses an empty Obsidian vault and
 * approves an exact preview; the notes are then created through the Obsidian CLI with a fixed command set.
 */
export const KNOWLEDGE_SETTING_SECTION = 'codeConductor';
export const KNOWLEDGE_SETTING_KEY = 'knowledge.enabled';
/** The only folder a vault may already hold: Obsidian creates it when the folder is opened as a vault. */
const OBSIDIAN_CONFIG = '.obsidian';
const NOTE_BYTES = 64 * 1024;
/** The CLI binary Obsidian registers is hashed before every call; anything larger is refused. */
const EXECUTABLE_BYTES = 256 * 1024 * 1024;
export const MINIMUM_OBSIDIAN = [1, 12, 0] as const;

export interface LayerNote { path: string; content: string; sha256: string }
/** The Obsidian CLI executable approved with the plan, by canonical path, file identity, mode and content. */
export interface ObsidianCli { path: string; dev: number; ino: number; size: number; mtimeMs: number; mode: number; uid: number; sha256: string }
export interface KnowledgeLayerPlan {
  vault: string; vaultName: string;
  /** Device and inode of the vault folder: a different folder put at the same path is a different plan. */
  vaultId: string;
  folder: string; repository: string; notes: LayerNote[];
  cli: ObsidianCli;
  /** Folders the executable may not live in, besides the repository and the vault (the open workspace folders). */
  refused: string[];
  digest: string;
}
export interface CliOutcome { status: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }
/** Runs `executable` without a shell, in `cwd`, with bounded time and output. */
export type ObsidianRunner = (executable: string, args: readonly string[], cwd: string) => Promise<CliOutcome>;

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
/** True when `path` is `root` or below it. A child named like `..tools` is below it; only `..` itself, or `../…`, is not. */
const within = (root: string, path: string) => { const rel = relative(root, path); return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };
/** The canonical path, resolving symlinks in the deepest existing ancestor when the path itself does not exist yet. */
function canonical(path: string): string {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try { return join(realpathSync(current), ...rest.reverse()); } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.push(basename(current)); current = parent;
    }
  }
}
const directoryId = (path: string) => { const stat = lstatSync(path); return `${stat.dev}:${stat.ino}`; };

/** Shared write boundary: never store vault notes in the repository or Code Conductor state. */
export function assertSeparateKnowledgeVault(vault: string, repository: string): void {
  if (within(repository, vault) || within(vault, repository)) throw new Error('Choose a vault outside the repository, so its notes are not committed with the code.');
  const home = resolve(process.env.CODE_CONDUCTOR_HOME || join(homedir(), '.code-conductor'));
  if ([home, canonical(home)].some((root) => within(root, vault) || within(vault, root))) throw new Error('Code Conductor\'s private state is not a vault.');
}

/** The vault, canonical, when it is a real local directory holding nothing but Obsidian's own `.obsidian` folder. */
export function emptyVault(path: string, repository: string): string {
  if (!isAbsolute(path)) throw new Error('Choose a local folder.');
  const link = lstatSync(path, { throwIfNoEntry: false });
  if (!link || link.isSymbolicLink() || !link.isDirectory()) throw new Error('Choose an existing folder that is not a symlink.');
  const vault = realpathSync(path); const repo = realpathSync(repository);
  if (vault.split(sep).some((part) => part.startsWith('.') && part.length > 1)) throw new Error('Choose a vault outside hidden folders.');
  if (/[\u0000-\u001f\u007f=]/.test(basename(vault))) throw new Error('The vault folder\'s name contains `=` or a control character, which the Obsidian CLI cannot take as a vault name.');
  assertSeparateKnowledgeVault(vault, repo);
  for (const entry of readdirSync(vault, { withFileTypes: true })) {
    if (entry.name === OBSIDIAN_CONFIG && entry.isDirectory()) continue;
    throw new Error('The vault is not empty. Choose an empty folder you have opened as a vault in Obsidian.');
  }
  return vault;
}

/**
 * The Obsidian CLI to approve: the `obsidian` found on an absolute PATH entry, by canonical path. It may not
 * live in the repository, the vault or another open workspace folder, where a checkout could supply it, and it
 * may not be writable by group or others.
 */
export function obsidianExecutable(found: string | undefined, refused: readonly string[]): ObsidianCli {
  if (!found || !isAbsolute(found)) throw new Error('The Obsidian CLI (`obsidian`) was not found on an absolute PATH entry. Install Obsidian 1.12.7 or later and turn on Settings → General → Command line interface.');
  const path = realpathSync(found);
  const entry = join(canonical(dirname(found)), basename(found));
  if (refused.some((root) => within(canonical(root), path) || within(canonical(root), entry) || within(resolve(root), resolve(found)))) throw new Error('The `obsidian` found on PATH is inside the repository, the vault or another workspace folder, so it is not trusted.');
  return { path, ...executableState(path) };
}
/**
 * Owned by root or the current user, never writable by everyone, and writable by its group only when that group
 * is the current user's own (the usual umask 002 setup, where each user has a private group).
 */
function ownedSafely(stat: { uid: number; gid: number; mode: number }): boolean {
  const uid = process.getuid?.(); const gid = process.getgid?.();
  if (stat.uid !== 0 && stat.uid !== uid) return false;
  if ((stat.mode & 0o002) !== 0) return false;
  return (stat.mode & 0o020) === 0 || (stat.uid === uid && stat.gid === gid);
}
/** The executable's identity, owner, mode and SHA-256, read through one descriptor that does not follow a symlink. */
function executableState(path: string): Omit<ObsidianCli, 'path'> {
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error('The `obsidian` found on PATH is not a file.');
    if (process.platform !== 'win32' && !ownedSafely(stat)) throw new Error('The `obsidian` found on PATH can be changed by other users, so it is not trusted.');
    if (stat.size > EXECUTABLE_BYTES) throw new Error('The `obsidian` found on PATH is unexpectedly large.');
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (let read = readSync(descriptor, buffer, 0, buffer.length, null); read > 0; read = readSync(descriptor, buffer, 0, buffer.length, null)) {
      total += read;
      if (total > EXECUTABLE_BYTES) throw new Error('The `obsidian` found on PATH is unexpectedly large.');
      hash.update(buffer.subarray(0, read));
    }
    return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode, uid: stat.uid, sha256: hash.digest('hex') };
  } finally { closeSync(descriptor); }
}
function sameExecutable(cli: ObsidianCli): boolean {
  try {
    const now = executableState(cli.path);
    return now.dev === cli.dev && now.ino === cli.ino && now.size === cli.size && now.mtimeMs === cli.mtimeMs && now.mode === cli.mode && now.uid === cli.uid && now.sha256 === cli.sha256;
  } catch { return false; }
}
/** True while the vault path is still the folder that was approved. */
export function vaultUnchanged(plan: KnowledgeLayerPlan): boolean {
  try { return directoryId(plan.vault) === plan.vaultId; } catch { return false; }
}
/**
 * True when the vault holds only Obsidian's `.obsidian` folder and the notes this setup created so far, with
 * their folders: anything else, such as another window's setup writing to the same vault, stops the setup.
 */
function holdsOnly(plan: KnowledgeLayerPlan, created: readonly string[]): boolean {
  const expected = new Set<string>();
  for (const path of created) { const parts = path.split('/'); for (let index = 1; index <= parts.length; index += 1) expected.add(parts.slice(0, index).join('/')); }
  let seen = 0;
  const walk = (folder: string): boolean => {
    for (const entry of readdirSync(join(plan.vault, folder), { withFileTypes: true })) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (path === OBSIDIAN_CONFIG && entry.isDirectory()) continue;
      if (!expected.has(path) || (seen += 1) > 32) return false;
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory() && !walk(path)) return false;
    }
    return true;
  };
  try { return walk(''); } catch { return false; }
}

/** Folder and file names Obsidian, YAML and the knowledge reader all accept: letters, digits, space, `_` and `-`. */
function plainName(text: string, fallback: string): string {
  const name = text.replace(/[^A-Za-z0-9 _-]+/g, '-').replace(/^[-_ ]+|[-_ ]+$/g, '').slice(0, 60);
  return name || fallback;
}
function slug(text: string): string { return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'repository'; }

/**
 * SHA-256 of a public repository file, when the knowledge index would read it too: a regular file reached
 * without a symlink, within the index's size limit, and holding nothing that looks like a secret.
 */
function sourceDigest(repository: string, path: string): string | undefined {
  let current = repository;
  for (const part of path.split('/')) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return undefined;
  }
  try {
    const text = readCheckedFile(current, path, KNOWLEDGE_SOURCE_BYTES);
    return eligibleSourceText(text) ? sha256(text) : undefined;
  } catch { return undefined; }
}

function noteText(metadata: Record<string, unknown>, title: string, body: string[]): string {
  return `---\n${stringify({ code_conductor: metadata }, { lineWidth: 0 })}---\n# ${title}\n\n${body.join('\n\n')}\n`;
}

/**
 * The exact notes the layer adds for one repository: a project overview, a decisions note and a runs and
 * lessons note, under `Code Conductor/<repository>/`. They carry the versioned `code_conductor` metadata
 * the knowledge reader indexes, and only public repository facts: the repository path and the digests of
 * its README and decision log. No run content, prompt, credential or provider output is included.
 * `executable` is the `obsidian` found on PATH; `refused` lists the open workspace folders.
 */
export function planKnowledgeLayer(vaultPath: string, repositoryPath: string, executable: string | undefined, refused: readonly string[] = []): KnowledgeLayerPlan {
  requireDescriptorLocation('knowledge vault');
  const repository = realpathSync(repositoryPath);
  const vault = emptyVault(vaultPath, repository);
  const vaultId = directoryId(vault);
  const cli = obsidianExecutable(executable, [repository, vault, ...refused]);
  const name = plainName(basename(repository), 'Repository');
  const id = slug(basename(repository));
  const folder = `Code Conductor/${name}`;
  // Plan only what the knowledge index will accept, so setup never writes notes it then refuses to connect.
  const location = connectionLocationProblem(vault, folder, repository);
  if (location) throw new Error(location);
  const readme = sourceDigest(repository, 'README.md');
  const decisions = sourceDigest(repository, 'docs/DECISIONS.md');
  const unrecorded = (file: string) => `No ${file} source is recorded: the repository had none when this note was created, or it is larger than 64 KiB, unreadable, or holds text that looks like a secret.`;
  const base = { version: 1, repository };
  const drafts: { file: string; text: string }[] = [
    {
      file: 'Project overview.md',
      text: noteText({ ...base, id: `${id}-project`, kind: 'project', sources: readme ? [{ kind: 'file', path: 'README.md', sha256: readme }] : [], edges: [] }, `${name}: project overview`, [
        'Created by Architect Code Conductor when the optional knowledge layer was set up. The text below this line is yours: Code Conductor never rewrites it.',
        readme ? 'Source: the repository README, recorded by its SHA-256. Browse Knowledge shows it as stale when the README changes.' : unrecorded('README.md'),
        '## Notes',
      ]),
    },
    {
      file: 'Decisions.md',
      text: noteText({ ...base, id: `${id}-decisions`, kind: 'decision', sources: decisions ? [{ kind: 'file', path: 'docs/DECISIONS.md', sha256: decisions }] : [], edges: decisions ? [{ kind: 'related_to', target: `${id}-project`, source: 0 }] : [] }, `${name}: decisions`, [
        'Approved decisions live in the repository (docs/DECISIONS.md and its ADRs). This note links to them for navigation; it is never a decision itself.',
        decisions ? 'Source: docs/DECISIONS.md, recorded by its SHA-256.' : unrecorded('docs/DECISIONS.md'),
        '## Notes',
      ]),
    },
    {
      file: 'Runs and lessons.md',
      text: noteText({ ...base, id: `${id}-lessons`, kind: 'lesson', sources: [], edges: [] }, `${name}: runs and lessons`, [
        'Record lessons from runs here. Add a run by its identifier in this note\'s metadata; Code Conductor copies no prompt, output or other private run content into the vault.',
        '## Lessons',
      ]),
    },
  ];
  const notes = drafts.map(({ file, text }) => {
    // The CLI reads backslash sequences in content as escapes, so content with a backslash cannot be passed exactly.
    if (text.includes('\\')) throw new Error('The repository path contains a backslash, which the Obsidian CLI cannot pass exactly.');
    if (Buffer.byteLength(text) > NOTE_BYTES) throw new Error('A planned note is unexpectedly large.');
    // The index must accept the generated metadata (for example a repository path of at most 1,000 characters), or the notes would be invisible.
    if (!noteMetadataAccepted(text)) throw new Error('The knowledge index would not accept the planned notes, for example because the repository path is longer than 1,000 characters.');
    return { path: `${folder}/${file}`, content: text, sha256: sha256(text) };
  });
  const refusedRoots = [...refused];
  const digest = sha256(JSON.stringify({ vault, vaultId, folder, repository, notes, cli, refused: refusedRoots }));
  return { vault, vaultName: basename(vault), vaultId, folder, repository, notes, cli, refused: refusedRoots, digest };
}

/** Plain-text preview of exactly what will be created, for review before approval. */
export function layerPreview(plan: KnowledgeLayerPlan): string {
  const fence = '````';
  return [
    '# Knowledge layer preview',
    '',
    `Vault: ${plan.vault} (Obsidian vault name "${plan.vaultName}")`,
    `Repository: ${plan.repository}`,
    `Obsidian CLI: ${plan.cli.path}`,
    `Plan digest: ${plan.digest}`,
    '',
    `Approving creates ${plan.notes.length} new notes through the Obsidian CLI, without its overwrite option. It edits no existing note, deletes nothing, installs nothing and sends nothing to a provider. Afterwards the vault is connected for this repository.`,
    '',
    ...plan.notes.flatMap((note) => [`## ${note.path}`, '', `SHA-256 ${note.sha256}`, '', `${fence}markdown`, note.content.replace(/\n$/, ''), fence, '']),
  ].join('\n');
}

/** A note path the layer may create: relative Markdown made of plain folder and file names, never `.`, `..` or a backslash. */
const NOTE_PATH = /^(?:[A-Za-z0-9 _-]+\/)+[A-Za-z0-9 _-]+\.md$/;
/**
 * The only commands this integration sends. `eval`, `dev:*`, plugin, theme, delete, move, `overwrite` and every
 * other command or option are refused.
 */
export function allowedObsidianArgs(args: readonly string[], vaultName: string): boolean {
  if (args.length === 1 && args[0] === 'version') return true;
  if (!vaultName || /[\u0000-\u001f\u007f=]/.test(vaultName) || args[0] !== `vault=${vaultName}`) return false;
  if (args.length === 3 && args[1] === 'vault' && args[2] === 'info=path') return true;
  return args.length === 4 && args[1] === 'create' && NOTE_PATH.test(args[2]!.slice('path='.length)) && args[2]!.startsWith('path=') && args[3]!.startsWith('content=');
}

function versionAtLeast(text: string, minimum: readonly number[]): boolean {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!match) return false;
  const found = match.slice(1, 4).map(Number);
  for (let index = 0; index < 3; index += 1) { if (found[index]! !== minimum[index]!) return found[index]! > minimum[index]!; }
  return true;
}

/** Each folder from the vault down to the note's parent is a real directory; the note itself is absent. */
function absentTarget(vault: string, path: string): boolean {
  let current = vault;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (index === parts.length - 1) return !stat;
    if (!stat) return true;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  }
  return false;
}

/** The note as written, read back through the descriptor-checked reader, matches the approved bytes. */
function createdAsPlanned(vault: string, note: LayerNote): boolean {
  let current = vault;
  for (const part of note.path.split('/')) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return false;
  }
  try {
    const text = readCheckedFile(current, note.path, NOTE_BYTES);
    // Obsidian may add or drop one final newline; any other difference is a mismatch.
    return [note.content, note.content.replace(/\n$/, ''), `${note.content}\n`].includes(text);
  } catch { return false; }
}

export interface LayerResult {
  /** Notes created and read back exactly as previewed. */
  created: string[];
  problem?: string;
  /** A note sent to Obsidian that now exists but was not verified as previewed: the person should inspect it. */
  unverified?: string;
}

/** A reason to stop that is shown as it is. */
class Stop extends Error {}

/**
 * Create the approved notes. Checks the CLI version and that the vault Obsidian knows by this name is the
 * chosen folder, plans again and compares, then for each note: rechecks the setting (`allowed`), the
 * executable, the vault folder's identity and Obsidian's vault, creates the note only while its path is
 * still free, and reads it back. Stops at the first problem; it never asks Obsidian to overwrite or delete.
 */
export async function applyKnowledgeLayer(plan: KnowledgeLayerPlan, run: ObsidianRunner, allowed: () => boolean = () => true): Promise<LayerResult> {
  const created: string[] = [];
  let unverified: string | undefined;
  const call = async (args: readonly string[]) => {
    if (!allowed()) throw new Stop('Knowledge was turned off, or the workspace changed, so setup stopped.');
    if (!allowedObsidianArgs(args, plan.vaultName)) throw new Error('refused');
    if (!sameExecutable(plan.cli)) throw new Stop('The Obsidian CLI executable changed after the preview, so setup stopped.');
    // Run from the executable's own folder, never from the vault, so only `vault=<name>` selects the vault.
    return run(plan.cli.path, args, dirname(plan.cli.path));
  };
  const failed = (outcome: CliOutcome) => outcome.status !== 0 || outcome.timedOut || outcome.truncated;
  /** Obsidian resolves the vault by name on every call, so the name is checked again before every write. */
  const vaultIsChosen = async () => {
    if (!vaultUnchanged(plan)) return false;
    const info = await call([`vault=${plan.vaultName}`, 'vault', 'info=path']);
    // The folder is checked again after the answer: it may have been replaced while Obsidian answered.
    const reported = info.stdout.trim();
    try { return !failed(info) && isAbsolute(reported) && realpathSync(reported) === plan.vault && vaultUnchanged(plan); } catch { return false; }
  };
  const replaced = `The folder at ${plan.vault} is no longer the one that was approved, so setup stopped.`;
  const present = (note: LayerNote) => { try { return !!lstatSync(join(plan.vault, note.path), { throwIfNoEntry: false }); } catch { return true; } };
  try {
    // Plan again before running anything: a vault or executable changed during the approval stops here.
    let current: KnowledgeLayerPlan | undefined;
    try { current = planKnowledgeLayer(plan.vault, plan.repository, plan.cli.path, plan.refused); } catch { current = undefined; }
    if (current?.digest !== plan.digest) return { created, problem: 'The vault, the repository or the Obsidian CLI changed since the preview. Review the preview again.' };
    const version = await call(['version']);
    if (failed(version)) return { created, problem: version.timedOut ? 'The Obsidian CLI did not answer in time. Is the Obsidian app running?' : 'The Obsidian CLI did not report its version. Turn on Settings → General → Command line interface in Obsidian.' };
    if (!versionAtLeast(version.stdout, MINIMUM_OBSIDIAN)) return { created, problem: `The Obsidian CLI needs Obsidian ${MINIMUM_OBSIDIAN.join('.')} or later.` };
    if (!await vaultIsChosen()) return { created, problem: `Obsidian does not know the vault "${plan.vaultName}" at this folder. Open the folder as a vault in Obsidian first, keeping its folder name as the vault name.` };
    for (const [index, note] of plan.notes.entries()) {
      if (index > 0 && !await vaultIsChosen()) return { created, problem: `The vault Obsidian knows as "${plan.vaultName}" is no longer the chosen folder, so setup stopped.` };
      if (!absentTarget(plan.vault, note.path)) return { created, problem: `${note.path} is no longer free.` };
      if (!holdsOnly(plan, created)) return { created, problem: 'The vault now holds something this setup did not create, perhaps another window\'s setup, so setup stopped.' };
      if (!vaultUnchanged(plan)) return { created, problem: replaced };
      const outcome = await call([`vault=${plan.vaultName}`, 'create', `path=${note.path}`, `content=${note.content.replace(/\n/g, '\\n')}`]);
      if (failed(outcome)) {
        if (present(note)) unverified = note.path;
        return { created, ...(unverified ? { unverified } : {}), problem: `The Obsidian CLI ${outcome.timedOut ? 'did not answer in time while creating' : 'could not create'} ${note.path}.${outcome.timedOut ? ' Obsidian may still create it.' : ''}` };
      }
      // The read-back must be of the approved folder: a replacement would hold an equally valid note.
      if (!createdAsPlanned(plan.vault, note) || !vaultUnchanged(plan)) {
        if (present(note)) unverified = note.path;
        return { created, ...(unverified ? { unverified } : {}), problem: vaultUnchanged(plan) ? `${note.path} was not created exactly as previewed.` : replaced };
      }
      created.push(note.path);
    }
    return { created };
  } catch (error) {
    return { created, ...(unverified ? { unverified } : {}), problem: error instanceof Stop ? error.message : 'The knowledge layer could not be created.' };
  }
}
