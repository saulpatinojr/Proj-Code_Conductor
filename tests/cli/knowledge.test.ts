import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as shared from '@code-conductor/knowledge';
import * as sharedReview from '@code-conductor/knowledge/review';
import * as extensionIndex from '../../apps/vscode/src/knowledge.js';
import * as extensionReview from '../../apps/vscode/src/knowledge-review.js';

// `ccon knowledge` (ADR 0028): the built CLI against a fixture vault. The conductor home is a fresh
// empty folder so a write anywhere under it would show.
const ROOT = mkdtempSync(join(tmpdir(), 'cc-knowledge-cli-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const HOME = join(ROOT, 'home');
mkdirSync(HOME);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const cli = (...args: string[]) => spawnSync(process.execPath, [resolve('packages/cli/dist/index.js'), 'knowledge', ...args], { encoding: 'utf8', env: { ...process.env, CODE_CONDUCTOR_HOME: HOME } });

function fixture(name: string) {
  const root = join(ROOT, name);
  const repository = join(root, 'repo'); const vault = join(root, 'vault');
  mkdirSync(join(repository, 'docs'), { recursive: true }); mkdirSync(join(vault, 'project'), { recursive: true });
  writeFileSync(join(repository, 'docs/storage.md'), 'Use private endpoints for storage.\n');
  const note = (file: string, data: Record<string, unknown>, body = 'Human prose.') => writeFileSync(join(vault, 'project', file), `---\n${JSON.stringify({ code_conductor: { repository, sources: [], edges: [], ...data } })}\n---\n${body}`);
  const storage = { kind: 'file', path: 'docs/storage.md', sha256: hash('Use private endpoints for storage.\n') };
  note('Storage.md', { version: 2, id: 'storage', kind: 'decision', sources: [storage], receipt: { status: 'active', checked: '2026-12-20', topic: 'storage-endpoints' }, decision: { date: '2026-12-20', reason: 'Private endpoints are required', revisit: 'When the baseline changes' } }, 'Decision.\n\n- [ ] Confirm DNS zones\n');
  note('Network.md', { version: 1, id: 'network', kind: 'lesson', sources: [storage], edges: [{ kind: 'related_to', target: 'storage', source: 0 }, { kind: 'depends_on', target: 'absent', source: 0 }] });
  writeFileSync(join(vault, 'project', 'Plain.md'), 'A note without Code Conductor metadata is not indexed.\n');
  return { root, repository, vault };
}
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { files[`${relative(root, path)}/`] = ''; walk(path); continue; }
      const fd = openSync(path, 'r');
      try { files[relative(root, path)] = `${fstatSync(fd).mtimeMs}:${hash(readFileSync(fd, 'utf8'))}`; } finally { closeSync(fd); }
    }
  };
  walk(root);
  return files;
}

describe('ccon knowledge shares the extension\'s index', () => {
  it('is the same implementation and the same limits the extension uses', () => {
    expect(extensionIndex.indexVault).toBe(shared.indexVault);
    expect(extensionIndex.validateConnection).toBe(shared.validateConnection);
    expect(extensionIndex.KNOWLEDGE_INDEX_LIMITS).toBe(shared.KNOWLEDGE_INDEX_LIMITS);
    expect(extensionReview.reviewKnowledge).toBe(sharedReview.reviewKnowledge);
  });

  it('refuses incomplete or unknown options without scanning', () => {
    expect(cli('--folder', 'project').status).toBe(2);
    expect(cli('--vault', ROOT).status).toBe(2);
    expect(cli('--vault', ROOT, '--folder', 'project', '--write').status).toBe(2);
    expect(cli('--vault', ROOT, '--folder', 'project', '--date', '2026-12-26').status).toBe(2);
    expect(cli('--vault', ROOT, '--folder', 'project', '--review', '--date', '2026-02-30').status).toBe(2);
  });
});

describe.skipIf(process.platform !== 'linux')('ccon knowledge on Linux', () => {
  it('reports a connected vault, its limits and diagnostics, and writes nothing', () => {
    const { root, repository, vault } = fixture('connected');
    const before = snapshot(root);
    const result = cli('--vault', vault, '--folder', 'project', '--repo', repository, '--json');
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(report).toMatchObject({
      readOnly: true, status: 'connected', platform: 'linux', connection: { vault, folder: 'project', repository },
      limits: { entries: 400, notes: 200, totalBytes: 4194304, fileBytes: 65536, depth: 8 },
      index: { notes: 2, limited: false, diagnostics: [], kinds: { decision: 1, lesson: 1 }, sourceStates: { locally_matched: 2, stale: 0, broken: 0, unverified: 0 }, edges: 2, brokenEdges: 1, receipts: { active: 1, none: 1 }, decisionRecords: 1, openActions: 1 },
    });
    expect(snapshot(root)).toEqual(before);
    expect(readdirSync(HOME)).toEqual([]);
  });

  it('adds the read-only review checklist on request', () => {
    const { repository, vault } = fixture('review');
    const result = cli('--vault', vault, '--folder', 'project', '--repo', repository, '--review', '--date', '2026-12-26');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Status: connected');
    expect(result.stdout).toContain('# Knowledge review');
    expect(result.stdout).toMatch(/- \[ \] \*\*medium\*\* \(no-receipt\) `project\/Network\.md`/);
    expect(result.stdout).toMatch(/\(open-action\) `project\/Storage\.md` line \d+/);
    const json = JSON.parse(cli('--vault', vault, '--folder', 'project', '--repo', repository, '--review', '--date', '2026-12-26', '--json').stdout) as { review: { date: string; findings: { rule: string }[] } };
    expect(json.review.date).toBe('2026-12-26');
    expect(json.review.findings.map((finding) => finding.rule)).toEqual(expect.arrayContaining(['no-receipt', 'open-action']));
  });

  it('reports a missing vault, repository or folder as not connected', () => {
    const { root, repository, vault } = fixture('missing');
    const missingVault = cli('--vault', join(root, 'no-vault'), '--folder', 'project', '--repo', repository, '--json');
    expect(missingVault.status).toBe(1);
    expect(JSON.parse(missingVault.stdout)).toMatchObject({ status: 'not_connected', problem: 'The vault does not exist.' });
    expect(JSON.parse(missingVault.stdout)).not.toHaveProperty('index');
    expect(JSON.parse(cli('--vault', vault, '--folder', 'project', '--repo', join(root, 'no-repo'), '--json').stdout)).toMatchObject({ status: 'not_connected', problem: 'The repository does not exist.' });
    expect(JSON.parse(cli('--vault', vault, '--folder', 'elsewhere', '--repo', repository, '--json').stdout)).toMatchObject({ status: 'not_connected', problem: 'The folder does not exist in the vault.' });
    const unsafe = cli('--vault', vault, '--folder', '../repo', '--repo', repository);
    expect(unsafe.status).toBe(1);
    expect(unsafe.stdout).toContain('Status: not_connected');
    expect(readdirSync(HOME)).toEqual([]);
  });

  it('lists malformed and excluded notes as diagnostics and still indexes the valid ones', () => {
    const { repository, vault } = fixture('malformed');
    const project = join(vault, 'project');
    writeFileSync(join(project, 'Bad version.md'), `---\n${JSON.stringify({ code_conductor: { version: 3, id: 'bad', kind: 'lesson', repository, sources: [], edges: [] } })}\n---\nBody.`);
    writeFileSync(join(project, 'Bad receipt.md'), `---\n${JSON.stringify({ code_conductor: { version: 2, id: 'receipt', kind: 'lesson', repository, sources: [], edges: [], receipt: { status: 'superseded' } } })}\n---\nBody.`);
    writeFileSync(join(project, 'Broken yaml.md'), '---\ncode_conductor: [unclosed\n---\nBody.');
    writeFileSync(join(project, 'Secret.md'), `---\n${JSON.stringify({ code_conductor: { version: 1, id: 'secret', kind: 'lesson', repository, sources: [], edges: [] } })}\n---\npassword: correct-horse-battery\n`);
    const result = cli('--vault', vault, '--folder', 'project', '--repo', repository, '--json');
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { status: string; index: { notes: number; diagnostics: string[] } };
    expect(report.status).toBe('connected');
    expect(report.index.notes).toBe(2);
    expect(report.index.diagnostics).toEqual(expect.arrayContaining([
      expect.stringMatching(/^project\/Bad version\.md was excluded: code_conductor needs version 1/),
      expect.stringMatching(/^project\/Bad receipt\.md was excluded: code_conductor\.receipt needs a status/),
      'A note or directory was excluded by scope, format, sensitivity or read limits.',
    ]));
    expect(report.index.diagnostics).toHaveLength(4);
    expect(result.stdout).not.toContain('correct-horse-battery');
    const text = cli('--vault', vault, '--folder', 'project', '--repo', repository).stdout;
    expect(text).toContain('Diagnostics: 4\n');
    expect(text).toContain('\n- project/Bad receipt.md was excluded: ');
  });
});

describe.skipIf(process.platform === 'linux')('ccon knowledge where an opened file\'s location cannot be verified', () => {
  it('reports the platform as unsupported without touching the paths', () => {
    const result = cli('--vault', join(ROOT, 'does-not-exist'), '--folder', 'project', '--repo', ROOT, '--json');
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ readOnly: true, status: 'unsupported_platform', platform: process.platform, limits: { notes: 200 } });
    expect(readdirSync(HOME)).toEqual([]);
  });
});
