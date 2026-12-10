import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Approver } from '@code-conductor/policy';
import { applyPackInstall, PlanRefusal, type ApplyOptions } from '../../packages/apm-adapter/src/install-apply.js';
import type { InstallPlan } from '../../packages/apm-adapter/src/install-plan.js';
import { reference } from '../../packages/apm-adapter/src/projection-preview.js';
import { SUPPORTED_APM_VERSION } from '../../packages/apm-adapter/src/pins.js';

const pack = 'github-expert-engineer-pack' as const;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const skill = '.agents/skills/testing/SKILL.md';
const license = '.agents/skills/testing/LICENSE';
const DIGEST = 'a'.repeat(64);
const APM = '/opt/apm/apm sha256:' + '1'.repeat(64);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const temporary = (prefix: string) => { const path = mkdtempSync(join(tmpdir(), prefix)); roots.push(path); return path; };

const approve: Approver = { decide: async () => ({ approved: true, approver: 'test' }) };
const deny: Approver = { decide: async () => ({ approved: false, approver: 'test' }) };
const passing = async () => ({ passed: true, status: 0, outputSha256: 'b'.repeat(64) });

function setup() {
  const repo = temporary('cc-apply-');
  const evidence = join(temporary('cc-apply-home-'), 'apm-install');
  const ignore = 'dist/\n';
  writeFileSync(join(repo, '.gitignore'), ignore); chmodSync(join(repo, '.gitignore'), 0o644);
  const files = { 'apm.yml': 'name: repo\n', 'apm.lock.yaml': "lockfile_version: '4'\n", '.gitignore': `${ignore}\n# APM dependencies\napm_modules/\n` };
  const plan: InstallPlan = {
    repository: repo, targets: ['codex'], apmVersion: SUPPORTED_APM_VERSION, action: 'add', name: pack, pack: reference(pack), packs: [reference(pack)],
    metadata: [
      { path: 'apm.yml', operation: 'add', afterSha256: sha(files['apm.yml']), after: files['apm.yml'] },
      { path: 'apm.lock.yaml', operation: 'add', afterSha256: sha(files['apm.lock.yaml']), after: files['apm.lock.yaml'] },
      { path: '.gitignore', operation: 'replace', beforeSha256: sha(ignore), afterSha256: sha(files['.gitignore']), after: files['.gitignore'] },
    ],
    projections: [
      { path: license, operation: 'add', afterSha256: sha('MIT\n'), after: 'MIT\n' },
      { path: skill, operation: 'add', afterSha256: sha('# Skill\r\n'), after: '# Skill\r\n' },
    ],
    blocked: [], audit: { status: 0, outputSha256: 'c'.repeat(64) }, digest: DIGEST, scope: 'staged-install-plan',
  };
  const planner = vi.fn(async () => plan);
  const options = (extra: ApplyOptions = {}): ApplyOptions => ({ plan: planner, audit: passing, apmIdentity: () => APM, evidenceDirectory: evidence, ...extra });
  return { repo, plan, ignore, files, planner, options, evidence };
}
const untouched = (repo: string, ignore: string) => {
  expect(readdirSync(repo).sort()).toEqual(['.gitignore']);
  expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe(ignore);
};
const record = (directory: string) => {
  const [name, ...rest] = readdirSync(directory); expect(rest).toEqual([]);
  return { path: join(directory, name!), value: JSON.parse(readFileSync(join(directory, name!), 'utf8')) as Record<string, unknown> };
};

describe.skipIf(process.platform !== 'linux')('applyPackInstall', () => {
  it('writes exactly the planned bytes after a digest-bound approval, audits the written tree and keeps private evidence', async () => {
    const { repo, plan, files, options, evidence } = setup();
    const decide = vi.fn(approve.decide);
    const audit = vi.fn(async (root: string) => {
      // The audit observes the complete deployment, lock included.
      expect(readFileSync(join(root, 'apm.lock.yaml'), 'utf8')).toBe(files['apm.lock.yaml']);
      expect(readFileSync(join(root, skill), 'utf8')).toBe('# Skill\r\n');
      return passing();
    });
    const result = await applyPackInstall(repo, pack, DIGEST, options({ approver: { decide }, audit }));
    expect(result.status).toBe('applied');
    expect(result.written.map((file) => [file.path, file.operation])).toEqual([[license, 'add'], [skill, 'add'], ['.gitignore', 'replace'], ['apm.yml', 'add'], ['apm.lock.yaml', 'add']]);
    for (const [path, text] of Object.entries(files)) expect(readFileSync(join(repo, path), 'utf8')).toBe(text);
    expect(result.audit).toEqual({ status: 0, outputSha256: 'b'.repeat(64) });
    expect(result.approvals[0]).toMatchObject({ action: 'deployment', status: 'approved', revision: DIGEST, recipient: `repository ${plan.repository}` });
    const [request] = decide.mock.calls[0]![0];
    expect(request!.bindings).toMatchObject({ planDigest: DIGEST, pack: reference(pack), apm: APM });
    expect(request!.bindings.files).toBe(`add ${license}\nadd ${skill}\nreplace .gitignore\nadd apm.yml\nadd apm.lock.yaml`);
    // ADR 0018 §7: new artifacts are owner-private; an existing file keeps its mode.
    expect(statSync(join(repo, skill)).mode & 0o777).toBe(0o600);
    expect(statSync(join(repo, '.gitignore')).mode & 0o777).toBe(0o644);
    const { path, value } = record(evidence);
    expect(result.evidence).toBe(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(evidence).mode & 0o777).toBe(0o700);
    expect(value).toMatchObject({ phase: 'installed', planDigest: DIGEST, apm: APM, audit: { status: 0 } });
    expect((value.before as { path: string; before?: string }[]).find((entry) => entry.path === '.gitignore')?.before).toBe('dist/\n');
  });
  it('refuses a changed or blocked plan before asking anyone', async () => {
    const { repo, ignore, plan, options, evidence } = setup();
    const decide = vi.fn(approve.decide);
    await expect(applyPackInstall(repo, pack, 'b'.repeat(64), options({ approver: { decide } }))).rejects.toThrow(/plan changed/);
    await expect(applyPackInstall(repo, pack, 'short', options({ approver: { decide } }))).rejects.toThrow(PlanRefusal);
    plan.blocked = ['x: conflict'];
    await expect(applyPackInstall(repo, pack, DIGEST, options({ approver: { decide } }))).rejects.toThrow(/blocked/);
    expect(decide).not.toHaveBeenCalled();
    untouched(repo, ignore);
    expect(existsSync(evidence)).toBe(false);
  });
  it('applies nothing and asks nothing for a plan with no changes', async () => {
    const { repo, plan, options } = setup();
    plan.metadata = plan.metadata.map((change) => ({ ...change, operation: 'unchanged' as const }));
    plan.projections = plan.projections.map((change) => ({ ...change, operation: 'unchanged' as const }));
    const decide = vi.fn(approve.decide);
    expect(await applyPackInstall(repo, pack, DIGEST, options({ approver: { decide } }))).toMatchObject({ status: 'applied', written: [], approvals: [] });
    expect(decide).not.toHaveBeenCalled();
  });
  it.each([['no interactive approver', undefined, 'missing'], ['a denial', deny, 'denied']])('writes nothing after %s', async (_name, approver, status) => {
    const { repo, ignore, options, evidence } = setup();
    const result = await applyPackInstall(repo, pack, DIGEST, options(approver ? { approver } : {}));
    expect(result).toMatchObject({ status: 'not-approved', written: [] });
    expect(result.approvals[0]?.status).toBe(status);
    untouched(repo, ignore);
    expect(existsSync(evidence)).toBe(false);
  });
  it.each([
    ['content', (repo: string) => writeFileSync(join(repo, '.gitignore'), 'edited\n')],
    ['permission bits', (repo: string) => chmodSync(join(repo, '.gitignore'), 0o600)],
  ])('rejects the approval when a planned file\'s %s change while the person decides', async (_name, change) => {
    const { repo, options } = setup();
    const approver: Approver = { decide: async () => { change(repo); return { approved: true, approver: 'test' }; } };
    const result = await applyPackInstall(repo, pack, DIGEST, options({ approver }));
    expect(result.status).toBe('not-approved');
    expect(result.approvals[0]?.status).toBe('changed');
    expect(readdirSync(repo)).toEqual(['.gitignore']);
  });
  describe('local source', () => {
    const notes = '.apm/skills/notes/SKILL.md';
    function withLocalSource() {
      const context = setup();
      mkdirSync(join(context.repo, '.apm/skills/notes'), { recursive: true }); writeFileSync(join(context.repo, notes), '# Notes\n', { mode: 0o644 });
      context.plan.localSource = [{ path: notes, sha256: sha('# Notes\n') }];
      return context;
    }
    it('binds the staged local source into the approval and applies while it is unchanged', async () => {
      const { repo, options } = withLocalSource();
      const decide = vi.fn(approve.decide);
      expect((await applyPackInstall(repo, pack, DIGEST, options({ approver: { decide } }))).status).toBe('applied');
      const [request] = decide.mock.calls[0]![0];
      expect(request!.bindings.localSource).toBe(sha(JSON.stringify([{ path: notes, sha256: sha('# Notes\n') }])));
    });
    it.each([
      ['edited', (repo: string) => writeFileSync(join(repo, notes), '# Edited\n')],
      ['gains a file', (repo: string) => writeFileSync(join(repo, '.apm/skills/notes/more.md'), 'More\n', { mode: 0o644 })],
      ['becomes unsupported', (repo: string) => chmodSync(join(repo, notes), 0o755)],
    ])('rejects the approval and writes nothing when the local source is %s while the person decides', async (_name, change) => {
      const { repo, options } = withLocalSource();
      const approver: Approver = { decide: async () => { change(repo); return { approved: true, approver: 'test' }; } };
      const result = await applyPackInstall(repo, pack, DIGEST, options({ approver }));
      expect(result.status).toBe('not-approved');
      expect(result.approvals[0]?.status).toBe('changed');
      expect(readdirSync(repo).sort()).toEqual(['.apm', '.gitignore']);
    });
    it('refuses after approval when the local source no longer matches the plan', async () => {
      const { repo, plan, options } = withLocalSource();
      plan.localSource = [{ path: notes, sha256: sha('# Planned\n') }];
      await expect(applyPackInstall(repo, pack, DIGEST, options({ approver: approve }))).rejects.toThrow(/Local source under \.apm changed since the plan was computed/);
      expect(readdirSync(repo).sort()).toEqual(['.apm', '.gitignore']);
    });
  });
  it('rejects the approval when the APM executable changes while the person decides', async () => {
    const { repo, ignore, options } = setup();
    let identity = APM;
    const approver: Approver = { decide: async () => { identity = '/opt/apm/apm sha256:' + '2'.repeat(64); return { approved: true, approver: 'test' }; } };
    const result = await applyPackInstall(repo, pack, DIGEST, options({ approver, apmIdentity: () => identity }));
    expect(result.status).toBe('not-approved');
    expect(result.approvals[0]?.status).toBe('changed');
    untouched(repo, ignore);
  });
  it('refuses when the repository no longer matches the before-state the plan was computed from', async () => {
    const { repo, options, evidence } = setup();
    writeFileSync(join(repo, '.gitignore'), 'diverged\n');
    await expect(applyPackInstall(repo, pack, DIGEST, options({ approver: approve }))).rejects.toThrow(/changed since the plan/);
    untouched(repo, 'diverged\n');
    expect(existsSync(evidence)).toBe(false);
  });
  it('restores every file and removes created folders when the native audit fails or cannot run', async () => {
    const { repo, ignore, options, evidence } = setup();
    const failing = async () => ({ passed: false, status: 1, outputSha256: 'd'.repeat(64) });
    await expect(applyPackInstall(repo, pack, DIGEST, options({ approver: approve, audit: failing }))).rejects.toThrow(/audit of the written files failed[\s\S]*Not installed: every file this attempt wrote was restored/);
    untouched(repo, ignore);
    expect(record(evidence).value).toMatchObject({ phase: 'restored' });
    rmSync(evidence, { recursive: true });
    await expect(applyPackInstall(repo, pack, DIGEST, options({ approver: approve, audit: async () => { throw new Error('bwrap missing'); } }))).rejects.toThrow(/could not run \(bwrap missing\)[\s\S]*restored/);
    untouched(repo, ignore);
  });
  it('never overwrites a human edit made after the write when restoring (ADR 0018 §9)', async () => {
    const { repo, ignore, options, evidence } = setup();
    const audit = async (root: string) => { writeFileSync(join(root, skill), 'my own notes\n'); return { passed: false, status: 1, outputSha256: 'd'.repeat(64) }; };
    await expect(applyPackInstall(repo, pack, DIGEST, options({ approver: approve, audit }))).rejects.toThrow(`left as they are: ${skill}.`);
    expect(readFileSync(join(repo, skill), 'utf8')).toBe('my own notes\n');
    expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe(ignore);
    expect(existsSync(join(repo, 'apm.lock.yaml'))).toBe(false);
    expect(existsSync(join(repo, license))).toBe(false);
    expect(record(evidence).value).toMatchObject({ phase: 'needs-inspection', inspect: [skill] });
  });
  it('does not report installed when files change while a passing audit runs', async () => {
    const { repo, options, evidence } = setup();
    const audit = async (root: string) => { writeFileSync(join(root, license), 'changed\n'); return passing(); };
    await expect(applyPackInstall(repo, pack, DIGEST, options({ approver: approve, audit }))).rejects.toThrow(/changed while the audit ran[\s\S]*Not reported as installed/);
    expect(readFileSync(join(repo, license), 'utf8')).toBe('changed\n');
    expect(record(evidence).value).toMatchObject({ phase: 'needs-inspection', inspect: [license] });
  });
  it('never writes through a symlinked ancestor', async () => {
    const { repo, ignore, options } = setup();
    const outside = temporary('cc-apply-outside-');
    symlinkSync(outside, join(repo, '.agents'));
    await expect(applyPackInstall(repo, pack, DIGEST, options({ approver: approve }))).rejects.toThrow();
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe(ignore);
    expect(existsSync(join(repo, 'apm.lock.yaml'))).toBe(false);
  });

  describe('removal plans', () => {
    const agent = '.codex/agents/github-expert-engineer.toml';
    function removal() {
      const repo = temporary('cc-remove-');
      const evidence = join(temporary('cc-remove-home-'), 'apm-install');
      const manifest = 'name: repo\ndependencies:\n  apm:\n    - x\n';
      const after = 'name: repo\ndependencies:\n  apm: []\n';
      const lock = "lockfile_version: '4'\n";
      const deployed: Record<string, string> = { [skill]: '# Skill\n', [license]: 'MIT\n', [agent]: 'name = "x"\n' };
      for (const [path, text] of Object.entries({ ...deployed, 'apm.yml': manifest, 'apm.lock.yaml': lock, '.gitignore': 'apm_modules/\n' })) { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); }
      // The client's own folder and anything else in it are never removed.
      writeFileSync(join(repo, '.codex', 'config.toml'), 'model = "x"\n');
      const plan: InstallPlan = {
        repository: repo, targets: ['codex'], apmVersion: SUPPORTED_APM_VERSION, action: 'remove', name: pack, pack: reference(pack), packs: [],
        metadata: [
          { path: 'apm.yml', operation: 'replace', beforeSha256: sha(manifest), afterSha256: sha(after), after },
          { path: 'apm.lock.yaml', operation: 'remove', beforeSha256: sha(lock) },
          { path: '.gitignore', operation: 'unchanged', beforeSha256: sha('apm_modules/\n'), afterSha256: sha('apm_modules/\n'), after: 'apm_modules/\n' },
        ],
        projections: Object.entries(deployed).map(([path, text]) => ({ path, operation: 'remove' as const, beforeSha256: sha(text), before: text })),
        blocked: [], audit: { status: 0, outputSha256: 'c'.repeat(64) }, digest: DIGEST, scope: 'staged-install-plan',
      };
      const planner = vi.fn(async () => plan);
      const options = (extra: ApplyOptions = {}): ApplyOptions => ({ action: 'remove', plan: planner, audit: passing, apmIdentity: () => APM, evidenceDirectory: evidence, ...extra });
      return { repo, plan, deployed, manifest, lock, after, options, planner, evidence };
    }
    it('removes exactly the planned files and the lock last, then only the directories they left empty', async () => {
      const { repo, options, planner, after } = removal();
      const decide = vi.fn(approve.decide);
      const audit = vi.fn(async (root: string) => { expect(existsSync(join(root, 'apm.lock.yaml'))).toBe(false); return passing(); });
      const result = await applyPackInstall(repo, pack, DIGEST, options({ approver: { decide }, audit }));
      expect(planner).toHaveBeenCalledWith(repo, pack, 'remove');
      expect(result).toMatchObject({ status: 'applied', action: 'remove' });
      expect(result.written.map((file) => `${file.operation} ${file.path}`)).toEqual([`remove ${skill}`, `remove ${license}`, `remove ${agent}`, 'replace apm.yml', 'remove apm.lock.yaml']);
      const [request] = decide.mock.calls[0]![0];
      expect(request!.bindings).toMatchObject({ action: 'remove', planDigest: DIGEST });
      expect(request!.summary).toMatch(/^Remove /);
      expect(readFileSync(join(repo, 'apm.yml'), 'utf8')).toBe(after);
      expect(readdirSync(repo).sort()).toEqual(['.codex', '.gitignore', 'apm.yml']);
      expect(readdirSync(join(repo, '.codex'))).toEqual(['config.toml']);
      expect(result.removedDirectories).toEqual(['.agents/skills/testing', '.codex/agents', '.agents/skills', '.agents']);
    });
    it('keeps the emptied client folders native APM keeps (.claude, .github, .kiro, .codex) but removes .agents', async () => {
      const { repo, plan, options } = removal();
      rmSync(join(repo, '.codex', 'config.toml'));
      const others: Record<string, string> = { '.claude/agents/x.md': 'c\n', '.github/prompts/x.prompt.md': 'g\n', '.kiro/steering/x.md': 'k\n', '.claude/skills/testing/SKILL.md': 's\n' };
      for (const [path, text] of Object.entries(others)) { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text); }
      plan.targets = ['codex', 'claude', 'copilot', 'kiro'];
      plan.projections = [...plan.projections, ...Object.entries(others).map(([path, text]) => ({ path, operation: 'remove' as const, beforeSha256: sha(text), before: text }))];
      const result = await applyPackInstall(repo, pack, DIGEST, options({ approver: approve }));
      expect(readdirSync(repo).sort()).toEqual(['.claude', '.codex', '.github', '.gitignore', '.kiro', 'apm.yml']);
      for (const folder of ['.claude', '.codex', '.github', '.kiro']) expect(readdirSync(join(repo, folder))).toEqual([]);
      expect(result.removedDirectories).toEqual(expect.arrayContaining(['.agents', '.claude/agents', '.claude/skills', '.github/prompts', '.kiro/steering']));
      for (const folder of ['.claude', '.codex', '.github', '.kiro']) expect(result.removedDirectories).not.toContain(folder);
    });
    it('keeps a directory that still holds anything else', async () => {
      const { repo, options } = removal();
      writeFileSync(join(repo, '.agents', 'skills', 'testing', 'notes.md'), 'mine\n');
      const result = await applyPackInstall(repo, pack, DIGEST, options({ approver: approve }));
      expect(readdirSync(join(repo, '.agents', 'skills', 'testing'))).toEqual(['notes.md']);
      expect(result.removedDirectories).toEqual(['.codex/agents']);
    });
    it('restores every removed file and the lock when the audit fails, and removes no directory', async () => {
      const { repo, options, deployed, manifest, lock, evidence } = removal();
      chmodSync(join(repo, skill), 0o640);
      await expect(applyPackInstall(repo, pack, DIGEST, options({ approver: approve, audit: async () => ({ passed: false, status: 1, outputSha256: 'd'.repeat(64) }) }))).rejects.toThrow(/every file this attempt wrote was restored/);
      for (const [path, text] of Object.entries({ ...deployed, 'apm.yml': manifest, 'apm.lock.yaml': lock })) expect(readFileSync(join(repo, path), 'utf8')).toBe(text);
      expect(statSync(join(repo, skill)).mode & 0o777).toBe(0o640);
      expect(record(evidence).value).toMatchObject({ phase: 'restored', action: 'remove' });
    });
    it('refuses a recomputed plan for another action or pack before asking anyone', async () => {
      const { repo, options } = removal();
      const decide = vi.fn(approve.decide);
      await expect(applyPackInstall(repo, pack, DIGEST, options({ action: 'add', approver: { decide } }))).rejects.toThrow(/not a plan to add github-expert-engineer-pack/);
      await expect(applyPackInstall(repo, pack, DIGEST, options({ action: 'delete' as never, approver: { decide } }))).rejects.toThrow(PlanRefusal);
      expect(decide).not.toHaveBeenCalled();
      expect(existsSync(join(repo, 'apm.lock.yaml'))).toBe(true);
    });
  });
});
