import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@code-conductor/git', async (original) => ({ ...await original<typeof import('@code-conductor/git')>(), githubOriginRepository: () => 'owner/repo', gitTopLevel: (path: string) => path }));
import { indexVault, searchKnowledgeText, type VaultConnection } from '../../apps/vscode/src/knowledge.js';
import { NOT_ESTABLISHED, citedResults, knowledgeReviewReport, reviewKnowledge } from '../../apps/vscode/src/knowledge-review.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const TODAY = '2026-12-24';

/** A small fixture vault: source-backed notes with receipts, a reversed decision, a stale source, an unsourced note and two competing active decisions. */
function fixtureVault() {
  const root = mkdtempSync(join(tmpdir(), 'cc-receipts-')); roots.push(root);
  const repository = join(root, 'repo'); const vault = join(root, 'vault');
  mkdirSync(join(repository, 'docs'), { recursive: true }); mkdirSync(join(vault, 'project'), { recursive: true });
  const connection: VaultConnection = { repository, vault, folder: 'project' };
  writeFileSync(join(repository, 'docs/storage.md'), 'Use private endpoints for storage.\n');
  writeFileSync(join(repository, 'docs/network.md'), 'Hub and spoke.\n');
  const write = (name: string, data: Record<string, unknown>, body = 'Human prose.') => {
    writeFileSync(join(vault, 'project', name), '---\n' + JSON.stringify({ code_conductor: { version: 2, kind: 'decision', repository, sources: [], edges: [], ...data } }) + '\n---\n' + body);
  };
  const storage = { kind: 'file', path: 'docs/storage.md', sha256: hash('Use private endpoints for storage.\n') };
  write('Storage v1.md', { id: 'storage-v1', sources: [storage], receipt: { status: 'superseded', checked: '2026-06-01', superseded_by: 'storage-v2', topic: 'storage', url: 'https://learn.microsoft.com/azure/storage/v1' }, decision: { date: '2026-06-01', reason: 'Public endpoints were simpler', revisit: 'When a private network exists' } }, 'Storage history.');
  write('Storage v2.md', { id: 'storage-v2', sources: [storage], receipt: { status: 'active', checked: '2026-12-20', supersedes: 'storage-v1', topic: 'storage', url: 'https://learn.microsoft.com/azure/storage/private-endpoints', recheck: 'When the service adds a new endpoint type' }, decision: { date: '2026-12-20', reason: 'Private endpoints are required', revisit: 'When the security baseline changes' } }, 'Storage endpoints: private only.\n\n- [ ] Confirm DNS zones\n');
  // The network note was checked against an older digest of its file: its source is now stale.
  write('Network.md', { id: 'network', kind: 'lesson', sources: [{ kind: 'file', path: 'docs/network.md', sha256: hash('Older text.\n') }], receipt: { status: 'active', checked: '2026-12-01' } }, 'Network layout.');
  write('Unsourced.md', { id: 'unsourced', kind: 'lesson', receipt: { status: 'unchecked' } }, 'An unsupported claim about regions.');
  write('Region east.md', { id: 'region-east', receipt: { status: 'active', checked: '2026-11-01', topic: 'region', url: 'https://example.com/east' }, decision: { date: '2026-11-01', reason: 'Latency', revisit: 'When users move' } }, 'Primary region decision.');
  write('Region west.md', { id: 'region-west', receipt: { status: 'active', checked: '2026-12-10', topic: 'region', url: 'https://example.com/west' }, decision: { date: '2026-12-10', reason: 'Cost', revisit: 'When prices change' } }, 'Primary region decision.');
  return { root, repository, vault, connection };
}
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      // One descriptor for both the metadata and the bytes, so they describe the same file.
      const fd = openSync(path, 'r');
      try { files[relative(root, path)] = `${fstatSync(fd).mtimeMs}:${hash(readFileSync(fd, 'utf8'))}`; } finally { closeSync(fd); }
    }
  };
  walk(root);
  return files;
}

describe.skipIf(process.platform !== 'linux')('knowledge receipts against a fixture vault (ADR 0025)', () => {
  it('parses receipts and decisions, and refuses them in version 1 or on the wrong kind', () => {
    const { connection, repository } = fixtureVault();
    const index = indexVault(connection);
    const v2 = index.notes.find((note) => note.id === 'storage-v2')!;
    expect(v2.receipt).toEqual({ status: 'active', checked: '2026-12-20', supersedes: 'storage-v1', topic: 'storage', url: 'https://learn.microsoft.com/azure/storage/private-endpoints', recheck: 'When the service adds a new endpoint type' });
    expect(v2.decision).toEqual({ date: '2026-12-20', reason: 'Private endpoints are required', revisit: 'When the security baseline changes' });
    expect(v2.openActions).toEqual([6]);
    const bad = (name: string, data: Record<string, unknown>) => writeFileSync(join(connection.vault, 'project', name), '---\n' + JSON.stringify({ code_conductor: { version: 2, id: name.replace('.md', ''), kind: 'decision', repository, sources: [], edges: [], ...data } }) + '\n---\n');
    bad('v1-receipt.md', { version: 1, receipt: { status: 'active' } });
    bad('bad-date.md', { receipt: { status: 'active', checked: '2026-02-30' } });
    bad('bad-url.md', { receipt: { status: 'active', url: 'javascript:alert(1)' } });
    bad('superseded-without-successor.md', { receipt: { status: 'superseded' } });
    bad('lesson-decision.md', { kind: 'lesson', decision: { date: '2026-01-01', reason: 'r', revisit: 'v' } });
    const diagnostics = indexVault(connection).diagnostics.join('\n');
    expect(diagnostics).toContain('project/v1-receipt.md was excluded: code_conductor needs version 1 (or version 2 to add a receipt or decision)');
    for (const name of ['bad-date', 'bad-url', 'superseded-without-successor']) expect(diagnostics).toContain(`project/${name}.md was excluded: code_conductor.receipt needs a status`);
    expect(diagnostics).toContain('project/lesson-decision.md was excluded: code_conductor.decision is only for kind decision');
  });
  it('source tracing: search returns cited results naming the exact local note, its repository file and the original URL', () => {
    const { connection } = fixtureVault();
    const index = indexVault(connection);
    const search = searchKnowledgeText(connection, index, 'storage endpoints');
    const result = citedResults(index, search.matches.map((match) => match.note), 'storage endpoints', TODAY);
    expect(result.established).toBe(true);
    expect(result.provenance.map((note) => note.path)).toEqual(['project/Storage v2.md']);
    expect(result.markdown).toContain('`project/Storage v2.md`');
    expect(result.markdown).toContain('`docs/storage.md` (locally matched)');
    expect(result.markdown).toContain('`https://learn.microsoft.com/azure/storage/private-endpoints` (not fetched');
    // The older storage decision is on the same topic, so it is compared and listed, not dropped.
    expect(result.markdown).toContain('preferred by receipt: `project/Storage v2.md`');
    expect(result.markdown).toContain('`project/Storage v1.md`');
  });
  it('conflict: two disagreeing active notes show the newer check as preferred and the conflict visible', () => {
    const { connection } = fixtureVault();
    const index = indexVault(connection);
    const matches = searchKnowledgeText(connection, index, 'primary region').matches.map((match) => match.note);
    const result = citedResults(index, matches, 'primary region', TODAY);
    expect(result.topics[0]?.comparison.preferred?.path).toBe('project/Region west.md');
    expect(result.markdown).toContain('**Conflict:**');
    expect(result.markdown).toContain('`project/Region east.md`');
  });
  it('honest uncertainty: a question the vault does not cover is not established', () => {
    const { connection } = fixtureVault();
    const index = indexVault(connection);
    const result = citedResults(index, searchKnowledgeText(connection, index, 'quantum').matches.map((match) => match.note), 'quantum', TODAY);
    expect(result.established).toBe(false);
    expect(result.markdown).toContain(NOT_ESTABLISHED);
  });
  it('the review flags the stale source, the unsourced note and the competing active decisions by exact path, shows the reversal, and changes no file', () => {
    const { root, connection } = fixtureVault();
    const before = snapshot(root);
    const review = reviewKnowledge(indexVault(connection), TODAY);
    const found = review.findings.map((finding) => `${finding.priority} ${finding.rule} ${finding.path}`);
    expect(found).toEqual(expect.arrayContaining([
      'high changed-since-check project/Network.md',
      'medium no-source project/Unsourced.md',
      'high competing-active project/Region east.md',
      'high competing-active project/Region west.md',
      'low open-action project/Storage v2.md',
    ]));
    // The well-formed reversal raises no supersession finding.
    expect(found.filter((item) => item.includes('Storage') && item.includes('supersession'))).toEqual([]);
    const report = knowledgeReviewReport(review, TODAY);
    expect(report).toContain('`2026-06-01` · superseded · `project/Storage v1.md`');
    expect(report).toContain('Reason: `Public endpoints were simpler`');
    expect(report).toContain('Revisit when: `When a private network exists`');
    expect(report).toContain('`2026-12-20` · active · `project/Storage v2.md`');
    expect(snapshot(root)).toEqual(before);
  });
});
