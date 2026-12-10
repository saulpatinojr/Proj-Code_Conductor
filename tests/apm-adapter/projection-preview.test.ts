import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { comparePackProjections, PREVIEW_PACKS } from '../../packages/apm-adapter/src/projection-preview.js';
import { REVIEWED_PACK_PINS, SUPPORTED_APM_VERSION, type ReviewedPack } from '../../packages/apm-adapter/src/pins.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const path = '.codex/agents/reviewer.toml';
const skill = '.agents/skills/testing/SKILL.md';
const pack = PREVIEW_PACKS[0];
function write(root: string, path: string, text: string): void {
  const full = join(root, path); mkdirSync(join(full, '..'), { recursive: true }); writeFileSync(full, text);
}
function entry(name: string, files: Record<string, string>) {
  return { virtual_path: name, host: 'github.com', repo_url: 'hybridcloudworks/proj-agentpacks', materialization_repo_url: 'hybridcloudworks/Proj-AgentPacks', resolved_commit: REVIEWED_PACK_PINS[name as ReviewedPack] ?? '0'.repeat(40), deployed_files: Object.keys(files), deployed_file_hashes: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, 'sha256:' + sha(text)])) };
}
function lock(root: string, files: Record<string, string>, other: Record<string, string> = {}) {
  write(root, 'apm.lock.yaml', stringify({ lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: [entry(pack, files)], local_deployed_file_hashes: Object.fromEntries(Object.entries(other).map(([name, text]) => [name, 'sha256:' + sha(text)])) }));
}
function fixture(files: Record<string, string> = { [path]: 'new' }) {
  const root = mkdtempSync(join(tmpdir(), 'cc-preview-')); roots.push(root);
  const repo = join(root, 'repo'); const stage = join(root, 'stage'); mkdirSync(repo); mkdirSync(stage);
  for (const [path, text] of Object.entries(files)) write(stage, path, text);
  lock(stage, files);
  const compare = () => comparePackProjections(repo, stage, [pack]);
  return { root, repo, stage, compare };
}

describe.skipIf(process.platform !== 'linux')('exact selected-pack projection comparison', () => {
  it('records exact bytes/hashes and reproducible repository-bound digest without changing either root', () => {
    const { repo, stage, compare } = fixture({ [path]: 'name = "test"\r\n', [skill]: '# Instructions\n' });
    const originalLock = readFileSync(join(stage, 'apm.lock.yaml'), 'utf8');
    const result = compare();
    expect(result.changes.map((change) => [change.path, change.operation])).toEqual([[skill, 'add'], [path, 'add']]);
    expect(result.changes[1]).toMatchObject({ after: 'name = "test"\r\n', afterSha256: sha('name = "test"\r\n') });
    expect(compare().digest).toBe(result.digest);
    expect(result.audit).toBeUndefined();
    expect(result.scope).toBe('selected-pack-projections-only');
    expect(existsSync(join(repo, 'apm.lock.yaml'))).toBe(false);
    expect(existsSync(join(repo, path))).toBe(false);
    expect(readFileSync(join(stage, 'apm.lock.yaml'), 'utf8')).toBe(originalLock);
  });
  it('identifies unchanged, replace, removal and missing previously-managed files', () => {
    const { repo, compare } = fixture({ [path]: 'new', [skill]: 'same' });
    const removed = '.agents/skills/old/SKILL.md'; const missing = '.codex/agents/missing.toml';
    lock(repo, { [path]: 'old', [skill]: 'same', [removed]: 'remove', [missing]: 'missing' });
    write(repo, path, 'old'); write(repo, skill, 'same'); write(repo, removed, 'remove');
    const changes = compare().changes;
    expect(changes.find((change) => change.path === path)).toMatchObject({ operation: 'replace', before: 'old', after: 'new' });
    expect(changes.find((change) => change.path === skill)?.operation).toBe('unchanged');
    expect(changes.find((change) => change.path === removed)?.operation).toBe('remove');
    expect(changes.find((change) => change.path === missing)?.operation).toBe('unchanged');
  });
  it('blocks unmanaged and modified instructions, including modified removal candidates', () => {
    const { repo, compare } = fixture(); write(repo, path, 'Human instructions');
    expect(compare().changes[0]).toMatchObject({ operation: 'blocked', before: 'Human instructions', after: 'new' });
    const removed = '.agents/skills/old/SKILL.md';
    lock(repo, { [path]: 'old', [removed]: 'old' }); write(repo, removed, 'Human notes');
    expect(compare().changes.filter((change) => change.operation === 'blocked')).toHaveLength(2);
    expect(readFileSync(join(repo, removed), 'utf8')).toBe('Human notes');
  });
  it('preserves shared local ownership and blocks replacement of shared instructions', () => {
    const removed = '.agents/skills/shared/SKILL.md'; const { repo, compare } = fixture();
    lock(repo, { [path]: 'old', [removed]: 'shared' }, { [path]: 'old', [removed]: 'shared' });
    write(repo, path, 'old'); write(repo, removed, 'shared');
    const result = compare(); expect(result.changes).toHaveLength(1);
    expect(result.changes[0]?.operation).toBe('blocked');
  });
  it.each(['dependency', 'local', 'deployment'])('preserves retained %s ownership even without content hashes', (kind) => {
    const removed = '.agents/skills/shared/SKILL.md'; const { repo, compare } = fixture();
    const metadata: Record<string, unknown> = { lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: [entry(pack, { [path]: 'old', [removed]: 'shared' })] };
    if (kind === 'dependency') (metadata.dependencies as unknown[]).push({ virtual_path: 'retained-pack', deployed_files: [removed, path] });
    if (kind === 'local') metadata.local_deployed_files = [removed, path];
    if (kind === 'deployment') metadata.deployments = [removed, path].map((value) => ({ kind: 'project-relative', value, owners: ['some/retained-pack'] }));
    write(repo, 'apm.lock.yaml', stringify(metadata)); write(repo, removed, 'shared'); write(repo, path, 'old');
    expect(compare().changes).toHaveLength(1); expect(compare().changes[0]?.operation).toBe('blocked');
  });
  it('compares only Codex projections and never proposes removing another target', () => {
    const { repo, compare } = fixture(); lock(repo, { '.claude/agents/test.md': 'other target', [path]: 'old' });
    write(repo, path, 'old'); expect(compare().changes.map((change) => change.path)).toEqual([path]);
  });
  describe('targets beyond Codex', () => {
    const projections: Record<string, string> = {
      '.claude/agents/reviewer.md': 'c', '.claude/commands/review.md': 'c', '.claude/rules/style.md': 'c', '.claude/skills/testing/SKILL.md': 'c', '.claude/skills/testing/references/a.md': 'c', '.claude/skills/testing/LICENSE': 'c',
      '.github/agents/reviewer.agent.md': 'g', '.github/instructions/style.instructions.md': 'g', '.github/prompts/review.prompt.md': 'g',
      '.kiro/agents/reviewer.md': 'k', '.kiro/prompts/review.md': 'k', '.kiro/steering/style.md': 'k', '.kiro/skills/testing/SKILL.md': 'k',
      [skill]: 's', [path]: 'x',
    };
    const all = ['copilot', 'claude', 'codex', 'kiro', 'antigravity', 'agent-skills'] as const;
    it('compares every projection APM 0.40.0 writes for the declared targets', () => {
      const { repo, stage } = fixture(projections);
      const changes = comparePackProjections(repo, stage, [pack], [pack], false, all);
      expect(changes.targets).toEqual([...all]);
      expect(changes.changes.map((change) => change.path).sort()).toEqual(Object.keys(projections).sort());
      expect(changes.changes.every((change) => change.operation === 'add')).toBe(true);
    });
    it('refuses staged output of a target the manifest does not declare, and never compares its recorded files', () => {
      const { repo, stage } = fixture(projections);
      expect(() => comparePackProjections(repo, stage, [pack], [pack], false, ['claude', 'copilot'])).toThrow(/Unsupported selected projection path|Unexpected staged output/);
      const own = fixture({ '.claude/agents/reviewer.md': 'c' });
      lock(own.repo, { '.claude/agents/reviewer.md': 'old', '.kiro/agents/reviewer.md': 'kept' }); write(own.repo, '.kiro/agents/reviewer.md', 'kept');
      expect(comparePackProjections(own.repo, own.stage, [pack], [pack], false, ['claude']).changes.map((change) => change.path)).toEqual(['.claude/agents/reviewer.md']);
    });
    it.each([
      ['.claude/settings.json'], ['.claude/hooks/run.sh'], ['.github/workflows/ci.yml'], ['.github/copilot-instructions.md'], ['.kiro/settings/mcp.json'], ['.github/prompts/review.md'], ['.claude/agents/nested/x.md'],
    ])('refuses %s, which no validated target projects', (unexpected) => {
      expect(fixture({ [unexpected]: 'x' }).compare).toThrow(/Unsupported selected projection path/);
      const { repo, stage } = fixture({ [unexpected]: 'x' });
      expect(() => comparePackProjections(repo, stage, [pack], [pack], false, all)).toThrow(/Unsupported selected projection path/);
    });
    it('refuses unvalidated, repeated or empty target lists', () => {
      const { repo, stage } = fixture();
      for (const targets of [[], ['cursor'], ['codex', 'codex']]) expect(() => comparePackProjections(repo, stage, [pack], [pack], false, targets as never)).toThrow('Unsupported plan targets.');
    });
    it('reads a pack APM recorded without projections, as it does for a pack that declares none of the active targets', () => {
      const { repo, stage } = fixture({});
      write(stage, 'apm.lock.yaml', stringify({ lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: [{ ...entry(pack, {}), deployed_files: undefined, deployed_file_hashes: undefined, package_targets: ['codex'] }] }));
      expect(comparePackProjections(repo, stage, [pack], [pack], false, ['antigravity']).changes).toEqual([]);
    });
  });
  it('binds current local edits and lock changes into the digest', () => {
    const { repo, compare } = fixture(); const first = compare().digest;
    write(repo, path, 'local'); const second = compare().digest; expect(first).not.toBe(second);
    lock(repo, { [path]: 'local' }); expect(compare().digest).not.toBe(second);
  });
  it('accepts APM 0.40.0 carried skill licenses and ignores only its root .apm-local install record', () => {
    const license = '.agents/skills/testing/LICENSE';
    const { stage, compare } = fixture({ [skill]: '# Instructions\n', [license]: 'MIT\n' });
    write(stage, '.apm-local/.gitignore', '*\n'); write(stage, '.apm-local/installation', '0'.repeat(32));
    expect(compare().changes.map((change) => [change.path, change.operation])).toEqual([[license, 'add'], [skill, 'add']]);
    write(stage, '.agents/.apm-local/installation', 'x'); expect(compare).toThrow(/Unexpected/);
  });
  it('rejects non-license, non-markdown skill files and a symlinked .apm-local', () => {
    const notice = '.agents/skills/testing/NOTICE';
    expect(fixture({ [notice]: 'x' }).compare).toThrow(/Unsupported selected projection path/);
    const { root, stage, compare } = fixture(); mkdirSync(join(root, 'elsewhere'));
    symlinkSync(join(root, 'elsewhere'), join(stage, '.apm-local')); expect(compare).toThrow();
  });
  it('rejects missing, modified and unrecorded staged files', () => {
    const { stage, compare } = fixture(); write(stage, path, 'tampered'); expect(compare).toThrow(/hash/);
    rmSync(join(stage, path)); expect(compare).toThrow(/hash/);
    write(stage, path, 'new'); write(stage, '.codex/hooks.json', '{}'); expect(compare).toThrow(/Unexpected/);
  });
  it('rejects unreviewed source pins, unsupported YAML tags and ambiguous lock identities', () => {
    const { stage, compare } = fixture();
    const good = readFileSync(join(stage, 'apm.lock.yaml'), 'utf8');
    write(stage, 'apm.lock.yaml', good.replace(REVIEWED_PACK_PINS[pack], '0'.repeat(40))); expect(compare).toThrow(/source/);
    write(stage, 'apm.lock.yaml', good + '\nunknown: !unsupported a\n'); expect(compare).toThrow(/metadata/);
    write(stage, 'apm.lock.yaml', stringify({ lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: [entry(pack, { [path]: 'new' }), entry(pack, {})] })); expect(compare).toThrow(/Ambiguous/);
  });
  it('blocks local intermediate/final symlinks, hard links and directories without reading their target', () => {
    const { root, repo, compare } = fixture(); const outside = join(root, 'outside'); mkdirSync(outside); write(outside, 'agents/reviewer.toml', 'external');
    symlinkSync(outside, join(repo, '.codex'));
    expect(compare().changes[0]).toEqual({ path, operation: 'blocked', conflict: 'Local file cannot be compared safely.' });
    rmSync(join(repo, '.codex')); mkdirSync(join(repo, '.codex/agents'), { recursive: true }); symlinkSync(join(outside, 'agents/reviewer.toml'), join(repo, path));
    expect(compare().changes[0]?.operation).toBe('blocked'); rmSync(join(repo, path));
    linkSync(join(outside, 'agents/reviewer.toml'), join(repo, path)); expect(compare().changes[0]?.operation).toBe('blocked');
    rmSync(join(repo, path)); mkdirSync(join(repo, path)); expect(compare().changes[0]?.operation).toBe('blocked');
  });
  it('rejects staged symlinks, invalid UTF-8, oversized files and path traversal', () => {
    const { root, stage, compare } = fixture(); write(stage, path, 'x'.repeat(1048577)); expect(compare).toThrow();
    writeFileSync(join(stage, path), Buffer.from([0xff])); expect(compare).toThrow(/encoding/);
    rmSync(join(stage, path)); write(root, 'outside', 'new'); symlinkSync(join(root, 'outside'), join(stage, path)); expect(compare).toThrow(/symlinks/);
    rmSync(join(stage, path)); lock(stage, { '../outside': 'new' }); expect(compare).toThrow(/path/);
  });

  describe('local source (the project\'s own .apm skills)', () => {
    const notes = '.agents/skills/notes/SKILL.md';
    const localLock = (root: string, packFiles: Record<string, string>, local: Record<string, string>) => write(root, 'apm.lock.yaml', stringify({
      lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: [entry(pack, packFiles)],
      deployments: Object.keys(local).map((value) => ({ kind: 'project-relative', target: 'codex', value, owners: ['.'], active_owner: '.' })),
      local_deployed_files: [...Object.keys(local).map((name) => name.replace(/\/[^/]+$/, '')), ...Object.keys(local)],
      local_deployed_file_hashes: Object.fromEntries(Object.entries(local).map(([name, text]) => [name, 'sha256:' + sha(text)])),
    }));
    function localFixture(stageLocal: Record<string, string>) {
      const { root, repo, stage } = fixture({ [path]: 'pack' });
      for (const [name, text] of Object.entries(stageLocal)) write(stage, name, text);
      localLock(stage, { [path]: 'pack' }, stageLocal);
      // The staged copy of the local source is input, never a projection.
      write(stage, '.apm/skills/notes/SKILL.md', Object.values(stageLocal)[0] ?? 'source');
      return { root, repo, stage, compare: () => comparePackProjections(repo, stage, [pack], [pack], true) };
    }
    it('compares local projections with the pack\'s: adds a new one and keeps a deployed one unchanged', () => {
      const fresh = localFixture({ [notes]: '# Notes\n' });
      expect(fresh.compare().changes.map((change) => [change.path, change.operation])).toEqual([[notes, 'add'], [path, 'add']]);
      const deployed = localFixture({ [notes]: '# Notes\n' });
      localLock(deployed.repo, {}, { [notes]: '# Notes\n' }); write(deployed.repo, notes, '# Notes\n');
      expect(deployed.compare().changes.find((change) => change.path === notes)?.operation).toBe('unchanged');
    });
    it('without local mode leaves local projections to their own owner, as the selected-pack preview does', () => {
      const { repo, stage } = localFixture({ [notes]: '# Notes\n' });
      expect(() => comparePackProjections(repo, stage, [pack])).toThrow('Unexpected staged output.');
    });
    it('blocks refreshing or removing a deployed local projection, which native APM refuses without its own receipt', () => {
      const edited = localFixture({ [notes]: '# Notes, edited\n' });
      localLock(edited.repo, {}, { [notes]: '# Notes\n' }); write(edited.repo, notes, '# Notes\n');
      const change = edited.compare().changes.find((item) => item.path === notes);
      expect(change).toMatchObject({ operation: 'blocked' });
      expect(change?.conflict).toContain('Move .agents/skills/notes/ aside');
      const removed = localFixture({});
      localLock(removed.repo, {}, { [notes]: '# Notes\n' }); write(removed.repo, notes, '# Notes\n');
      expect(removed.compare().changes.find((item) => item.path === notes)?.operation).toBe('blocked');
      // Once the projection is moved aside, the plan adds it again, as native APM does.
      rmSync(join(edited.repo, notes));
      expect(edited.compare().changes.find((item) => item.path === notes)?.operation).toBe('add');
      rmSync(join(removed.repo, notes));
      expect(removed.compare().changes.find((item) => item.path === notes)?.operation).toBe('unchanged');
    });
    it('blocks a hand-edited local projection and refuses a staged local projection without a hash', () => {
      const { repo, stage, compare } = localFixture({ [notes]: '# Notes\n' });
      localLock(repo, {}, { [notes]: '# Notes\n' }); write(repo, notes, '# Hand edited\n');
      expect(compare().changes.find((change) => change.path === notes)?.conflict).toContain('modified, unmanaged');
      const text = readFileSync(join(stage, 'apm.lock.yaml'), 'utf8').replace(/local_deployed_file_hashes:[\s\S]*$/, 'local_deployed_file_hashes: {}\n');
      writeFileSync(join(stage, 'apm.lock.yaml'), text);
      expect(compare).toThrow('Recorded projection lacks a content hash.');
    });
  });
});
