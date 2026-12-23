import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { offlineToolchainBindingProblems, type OfflineToolchainBinding, type SealedOfflineToolchain } from './protected-launch.js';
import { storedZip } from './windows-sandbox-backend.js';

/**
 * Seals the offline toolchain for an R3 `build` or `test` launch.
 *
 * The owner stages a directory (normally with `tests/r3-harness/Start-R3Run.ps1`) holding:
 *
 *   toolchain.json        { version: 1, node: { version, file, sha256 }, git: { version, file, sha256 } }
 *   <node file>           the official `node-v<version>-win-<arch>.zip`, checked by the owner's
 *                         wrapper against the nodejs.org `SHASUMS256.txt` before it was written
 *   <git file>            the official `MinGit-<version>-<arch>.zip`, checked against the
 *                         GitHub release asset digest
 *   npm-cache/_cacache/   an npm content cache produced on the host from the snapshot's committed
 *                         lockfile with `npm ci --ignore-scripts` and an empty user config
 *
 * Every file is read once into memory here (regular files only, no links, bounded) and the
 * launch only ever stages these sealed bytes. The Node and MinGit digests are the digests the
 * manifest names; the npm cache is turned into a deterministic stored ZIP whose digest is bound.
 * Nothing here trusts the cache's content: the guest runs `npm ci --offline`, which installs
 * only packages whose sha512 integrity matches the committed lockfile. The lockfile digest
 * comes from the approved snapshot, never from the manifest.
 */

const SHA256 = /^[a-f0-9]{64}$/;
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_CACHE_BYTES = 768 * 1024 * 1024;
const MAX_CACHE_FILES = 60_000;
const MANIFEST_FILE = 'toolchain.json';
const CACHE_DIRECTORY = 'npm-cache';
const CACHE_ROOT = '_cacache';
const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,255}$/;

function sha256(value: Buffer): string { return createHash('sha256').update(value).digest('hex'); }

/** Reads a bounded regular file through a handle whose identity matches the non-following path. */
function readRegularFile(path: string, maxBytes: number, label: string): Buffer {
  let fd: number;
  try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)); }
  catch { throw new Error(`${label} is missing or is not a regular file.`); }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    if (!opened.isFile() || named.isSymbolicLink() || !named.isFile() || opened.ino !== named.ino || opened.dev !== named.dev) throw new Error(`${label} is not a regular file.`);
    if (opened.size > BigInt(maxBytes)) throw new Error(`${label} exceeds ${maxBytes} bytes.`);
    const bytes = readFileSync(fd);
    if (BigInt(bytes.length) !== opened.size) throw new Error(`${label} changed while it was read.`);
    return bytes;
  } finally { closeSync(fd); }
}

function plainDirectory(path: string, label: string): void {
  let stat;
  try { stat = lstatSync(path); } catch { throw new Error(`${label} is missing.`); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} is not a plain directory.`);
}

interface ToolchainManifest { node: OfflineToolchainBinding['node']; git: OfflineToolchainBinding['git'] }

function readManifest(root: string): ToolchainManifest {
  let parsed: unknown;
  try { parsed = JSON.parse(readRegularFile(join(root, MANIFEST_FILE), MAX_MANIFEST_BYTES, MANIFEST_FILE).toString('utf8').replace(/^\uFEFF/, '')); }
  catch (error) { throw new Error(`${MANIFEST_FILE} could not be read: ${error instanceof Error ? error.message : String(error)}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${MANIFEST_FILE} is not an object.`);
  const value = parsed as Record<string, unknown>;
  if (value.version !== 1 || Object.keys(value).sort().join(',') !== 'git,node,version') throw new Error(`${MANIFEST_FILE} must have exactly version 1, node and git.`);
  const entry = (raw: unknown, label: string): { version: string; file: string; sha256: string } => {
    const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    if (Object.keys(item).sort().join(',') !== 'file,sha256,version' || typeof item.version !== 'string' || typeof item.file !== 'string' || typeof item.sha256 !== 'string') {
      throw new Error(`${MANIFEST_FILE} ${label} must have exactly version, file and sha256.`);
    }
    if (!SHA256.test(item.sha256) || !SAFE_SEGMENT.test(item.file)) throw new Error(`${MANIFEST_FILE} ${label} has an invalid file name or digest.`);
    return { version: item.version, file: item.file, sha256: item.sha256 };
  };
  return { node: entry(value.node, 'node'), git: entry(value.git, 'git') };
}

/** Reads `npm-cache/_cacache` as sorted archive entries; only plain files and directories with safe names. */
function readNpmCache(root: string): Array<{ path: string; bytes: Buffer }> {
  const cacheRoot = join(root, CACHE_DIRECTORY);
  plainDirectory(cacheRoot, `${CACHE_DIRECTORY}`);
  const top = readdirSync(cacheRoot);
  if (top.length !== 1 || top[0] !== CACHE_ROOT) throw new Error(`${CACHE_DIRECTORY} must contain only ${CACHE_ROOT} (remove npm logs and other state first).`);
  const entries: Array<{ path: string; bytes: Buffer }> = [];
  let total = 0;
  const walk = (directory: string, prefix: string): void => {
    plainDirectory(directory, `${CACHE_DIRECTORY}/${prefix}`);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!SAFE_SEGMENT.test(entry.name) || entry.name === '.' || entry.name === '..') throw new Error('The npm cache contains an unsafe name.');
      const path = join(directory, entry.name);
      const relative = `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`The npm cache contains a link: ${relative}`);
      if (entry.isDirectory()) { walk(path, relative); continue; }
      if (!entry.isFile()) throw new Error(`The npm cache contains a special file: ${relative}`);
      if (entries.length >= MAX_CACHE_FILES) throw new Error(`The npm cache has more than ${MAX_CACHE_FILES} files.`);
      const bytes = readRegularFile(path, MAX_CACHE_BYTES, `npm cache file ${relative}`);
      total += bytes.length;
      if (total > MAX_CACHE_BYTES) throw new Error(`The npm cache exceeds ${MAX_CACHE_BYTES} bytes.`);
      entries.push({ path: relative, bytes });
    }
  };
  walk(join(cacheRoot, CACHE_ROOT), CACHE_ROOT);
  if (!entries.length) throw new Error('The npm cache is empty.');
  return entries;
}

/**
 * Seals the owner-staged offline toolchain in `directory` for a snapshot whose committed
 * `package-lock.json` has digest `packageLockSha256`. Throws, naming the problem, on any
 * missing, linked, oversized, mismatched or malformed input.
 */
export function sealOfflineToolchain(directory: string, packageLockSha256: string): SealedOfflineToolchain {
  if (!SHA256.test(packageLockSha256)) throw new Error('The approved snapshot has no committed package-lock.json.');
  const root = resolve(directory);
  plainDirectory(root, 'The offline toolchain directory');
  const manifest = readManifest(root);
  const allowed = new Set([MANIFEST_FILE, CACHE_DIRECTORY, manifest.node.file, manifest.git.file]);
  for (const name of readdirSync(root)) if (!allowed.has(name)) throw new Error(`The offline toolchain directory contains an unexpected entry: ${name.slice(0, 80)}`);
  const nodeZip = readRegularFile(join(root, manifest.node.file), MAX_ARCHIVE_BYTES, manifest.node.file);
  const gitZip = readRegularFile(join(root, manifest.git.file), MAX_ARCHIVE_BYTES, manifest.git.file);
  if (sha256(nodeZip) !== manifest.node.sha256) throw new Error(`${manifest.node.file} does not match its recorded official SHA-256.`);
  if (sha256(gitZip) !== manifest.git.sha256) throw new Error(`${manifest.git.file} does not match its recorded official SHA-256.`);
  const npmCacheArchive = storedZip(readNpmCache(root));
  const binding: OfflineToolchainBinding = {
    version: 1, node: manifest.node, git: manifest.git, npmCacheSha256: sha256(npmCacheArchive), packageLockSha256,
  };
  const problems = offlineToolchainBindingProblems(binding);
  if (problems.length) throw new Error(`The offline toolchain is not acceptable: ${problems.join('; ')}.`);
  return Object.freeze({ binding: Object.freeze(binding), nodeZip, gitZip, npmCacheArchive });
}
