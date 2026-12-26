import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planManagedBlock, reviewManagedKnowledgeUpdate, type ManagedKnowledgeWriteHost } from '../../apps/vscode/src/knowledge-write.js';

vi.mock('node:fs', { spy: true });

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const closeMarker = '<!-- code-conductor:managed-end -->';
const block = (body: string, newline = '\n') => `<!-- code-conductor:managed sha256=${sha(body)} -->${newline}${body}${closeMarker}`;
const body = 'Original generated text.\r\n';
const replacement = 'New generated text.\r\n';
const before = `---\r\ntitle: Mine\r\n---\r\nMy annotation.\r\n\r\n${block(body, '\r\n')}\r\n\r\nAnother annotation.`;
const after = before.replace(block(body, '\r\n'), block(replacement, '\r\n'));

describe('managed knowledge block', () => {
  it('binds exact line endings in the diff and preserves the human bytes, including frontmatter', () => {
    const plan = planManagedBlock(before, replacement);
    expect(plan.after).toBe(after);
    expect(plan.diff).toContain('- "Original generated text.\\r\\n"');
    expect(plan.diff).toContain('+ "New generated text.\\r\\n"');
    expect(plan.diff).toContain(sha(replacement));
    expect(plan.diff).not.toContain('My annotation.');
    expect(planManagedBlock(after, replacement)).toEqual({ after, diff: '' });
  });

  it.each([
    'No markers.',
    before.replace(closeMarker, '<!-- code-conductor:managed-end  -->'),
    `${before}\n${block(body)}`,
    `${before}\ninline ${closeMarker}`,
    `${before}\n<!--\ncode-conductor:managed-end -->`,
    `---\n${block(body)}\n---\n`,
    `\uFEFF---\r\n${block(body)}\r\n---\r\n`,
  ])('refuses missing, malformed, duplicate or frontmatter markers (%#)', (text) => {
    expect(() => planManagedBlock(text, replacement)).toThrow(/well-formed|frontmatter/);
  });

  it('refuses an edited block, marker injection, and credential-shaped content', () => {
    expect(() => planManagedBlock(before.replace(body, 'Human change.\r\n'), replacement)).toThrow(/edited outside/);
    expect(() => planManagedBlock(before, `${closeMarker}\n`)).toThrow(/managed markers/);
    expect(() => planManagedBlock(before, 'api_key: fixture-value\n')).toThrow(/nonsensitive/);
    expect(() => planManagedBlock(`password: fixture-value\n${before}`, replacement)).toThrow(/nonsensitive/);
  });

  it('refuses before preview if knowledge is off, disconnected, or no exclusive writer is available', async () => {
    const previewAndConfirm = vi.fn();
    const scope = { vault: 'not read', folder: 'notes', repository: 'not read' };
    const selected = { path: 'notes/example.md', sha256: sha(before) };
    await expect(reviewManagedKnowledgeUpdate({ currentConnection: () => undefined, previewAndConfirm }, selected, replacement)).rejects.toThrow(/enabled connection/);
    await expect(reviewManagedKnowledgeUpdate({ currentConnection: () => scope, previewAndConfirm }, selected, replacement)).rejects.toThrow(/exclusive local writer/);
    expect(previewAndConfirm).not.toHaveBeenCalled();
  });
});

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function emptyFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'ccon-managed-note-')));
  roots.push(root);
  const repository = join(root, 'repo');
  const vault = join(root, 'vault');
  const folder = join(vault, 'notes');
  const note = join(folder, 'example.md');
  fs.mkdirSync(repository);
  fs.mkdirSync(folder, { recursive: true });
  const connection = { vault, folder: 'notes', repository };
  const selected = { path: 'notes/example.md', sha256: sha(before) };
  // All fixture writers are controlled by the test; this is not an Obsidian lock.
  const withExclusiveWriter = vi.fn<NonNullable<ManagedKnowledgeWriteHost['withExclusiveWriter']>>((_path, write) => write());
  const run = (previewAndConfirm: ManagedKnowledgeWriteHost['previewAndConfirm'], currentConnection: ManagedKnowledgeWriteHost['currentConnection'] = () => connection) =>
    reviewManagedKnowledgeUpdate({ currentConnection, previewAndConfirm, withExclusiveWriter }, selected, replacement);
  return { note, folder, connection, run, withExclusiveWriter };
}

function fixture() {
  const state = emptyFixture();
  fs.writeFileSync(state.note, before, { mode: 0o640 });
  return state;
}

describe.skipIf(process.platform !== 'linux')('managed knowledge file transaction', () => {
  it('replaces only the approved bytes, atomically and without loosening the file mode', async () => {
    const { note, folder, run } = emptyFixture();
    const old = fs.openSync(note, 'wx', 0o640);
    try {
      fs.writeFileSync(old, before);
      await expect(run(async (preview) => {
        expect(preview.absolutePath).toBe(note);
        expect(preview.digest).toMatch(/^[a-f0-9]{64}$/);
        expect(fs.readFileSync(`/proc/self/fd/${old}`, 'utf8')).toBe(before);
        return preview.digest;
      })).resolves.toBe('updated');
      expect(fs.readFileSync(`/proc/self/fd/${old}`, 'utf8')).toBe(before);
      const entries = fs.readdirSync(folder);
      expect(entries).toEqual(['example.md']);
      const current = fs.openSync(join(folder, entries[0]!), 'r');
      try {
        expect(fs.readFileSync(current, 'utf8')).toBe(after);
        expect(fs.fstatSync(current).mode & 0o777).toBe(0o640);
      } finally { fs.closeSync(current); }
    } finally { fs.closeSync(old); }
  });

  it('declines or rejects a different digest without invoking the writer', async () => {
    const { note, run, withExclusiveWriter } = fixture();
    await expect(run(async () => undefined)).resolves.toBe('declined');
    await expect(run(async () => sha('another preview'))).rejects.toThrow(/did not match/);
    expect(withExclusiveWriter).not.toHaveBeenCalled();
    expect(fs.readFileSync(note, 'utf8')).toBe(before);
  });

  it('refuses after the setting is turned off during confirmation', async () => {
    const { note, folder, connection, run } = fixture();
    let enabled = true;
    await expect(run(async ({ digest }) => {
      enabled = false;
      return digest;
    }, () => enabled ? connection : undefined)).rejects.toThrow(/disabled/);
    expect(fs.readFileSync(note, 'utf8')).toBe(before);
    expect(fs.readdirSync(folder)).toEqual(['example.md']);
  });

  it('refuses a human annotation changed after preview', async () => {
    const { note, folder, run } = fixture();
    const changed = `${before}\nA later annotation.\n`;
    await expect(run(async ({ digest }) => {
      fs.writeFileSync(note, changed);
      return digest;
    })).rejects.toThrow(/changed after preview/);
    expect(fs.readFileSync(note, 'utf8')).toBe(changed);
    expect(fs.readdirSync(folder)).toEqual(['example.md']);
  });

  it('leaves the original and cleans up if the write is interrupted after staging bytes', async () => {
    const { note, folder, run } = fixture();
    vi.mocked(fs.fsyncSync).mockImplementationOnce((fd) => {
      // The staged descriptor is write-only; reopen its inode for reading without looking up the temporary name.
      expect(fs.readFileSync(`/proc/self/fd/${fd}`, 'utf8')).toBe(after);
      throw new Error('Simulated interruption before rename.');
    });
    await expect(run(async ({ digest }) => digest)).rejects.toThrow(/interruption/);
    expect(fs.readFileSync(note, 'utf8')).toBe(before);
    expect(fs.readdirSync(folder)).toEqual(['example.md']);
  });

  it('rechecks for human changes even after staging', async () => {
    const { note, folder, run } = fixture();
    const changed = `${before}\nSaved during staging.\n`;
    vi.mocked(fs.fsyncSync).mockImplementationOnce(() => fs.writeFileSync(note, changed));
    await expect(run(async ({ digest }) => digest)).rejects.toThrow(/changed after preview/);
    expect(fs.readFileSync(note, 'utf8')).toBe(changed);
    expect(fs.readdirSync(folder)).toEqual(['example.md']);
  });
});
