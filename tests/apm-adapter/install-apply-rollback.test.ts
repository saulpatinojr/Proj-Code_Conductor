import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Fail only the final rename onto apm.lock.yaml, after every earlier step has been written.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync: (from: string, to: string) => { if (String(to).endsWith('/apm.lock.yaml') && String(from).includes('.cc-')) throw new Error('disk full'); return actual.renameSync(from, to); } };
});
const { applyPackInstall } = await import('../../packages/apm-adapter/src/install-apply.js');
const { reference } = await import('../../packages/apm-adapter/src/projection-preview.js');
const { SUPPORTED_APM_VERSION } = await import('../../packages/apm-adapter/src/pins.js');

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe.skipIf(process.platform !== 'linux')('applyPackInstall rollback', () => {
  it('restores every earlier write, removes created folders and leaves no temporary file when a later step fails', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'cc-apply-rb-')); roots.push(repo);
    writeFileSync(join(repo, '.gitignore'), 'dist/\n');
    const pack = 'github-expert-engineer-pack' as const;
    const add = (path: string, after: string) => ({ path, operation: 'add' as const, afterSha256: sha(after), after });
    const plan = {
      repository: repo, targets: ['codex' as const], apmVersion: SUPPORTED_APM_VERSION, action: 'add' as const, name: pack, pack: reference(pack), packs: [reference(pack)],
      metadata: [add('apm.yml', 'name: x\n'), add('apm.lock.yaml', 'lock\n'), { path: '.gitignore' as const, operation: 'replace' as const, beforeSha256: sha('dist/\n'), afterSha256: sha('dist/\napm_modules/\n'), after: 'dist/\napm_modules/\n' }],
      projections: [add('.agents/skills/testing/SKILL.md', '# Skill\n')],
      blocked: [], audit: { status: 0 as const, outputSha256: '0'.repeat(64) }, digest: 'a'.repeat(64), scope: 'staged-install-plan' as const,
    };
    const audit = vi.fn(async () => ({ passed: true, status: 0, outputSha256: '0'.repeat(64) }));
    const home = mkdtempSync(join(tmpdir(), 'cc-apply-rb-home-')); roots.push(home);
    await expect(applyPackInstall(repo, pack, 'a'.repeat(64), { approver: { decide: async () => ({ approved: true, approver: 'test' }) }, plan: async () => plan, audit, apmIdentity: () => '/opt/apm/apm sha256:' + '1'.repeat(64), evidenceDirectory: join(home, 'apm-install') }))
      .rejects.toThrow(/disk full[\s\S]*Not installed: every file this attempt wrote was restored, and the repository is as it was/);
    expect(readdirSync(repo).sort()).toEqual(['.gitignore']);
    expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('dist/\n');
    expect(existsSync(join(repo, '.agents'))).toBe(false);
    expect(audit).not.toHaveBeenCalled();
    // No temporary file is left beside the lock.
    expect(readdirSync(repo).filter((name) => name.includes('.cc-'))).toEqual([]);
  });
});
