import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { assemblePlan, declaredPacks, keepsEmptyLock, localSourceFiles, ManifestRefusal, manifestTargets, planManifest, readLocalSource, readMetadata } from '../../packages/apm-adapter/src/install-plan.js';
import { comparePackProjections, reference, type StagedInstall } from '../../packages/apm-adapter/src/projection-preview.js';
import { REVIEWED_PACK_PINS, SUPPORTED_APM_VERSION } from '../../packages/apm-adapter/src/pins.js';

const github = 'github-expert-engineer-pack' as const;
const typescript = 'typescript-distinguished-engineer-pack' as const;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const governed = 'compilation:\n  source_attribution: true\n';
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('planManifest', () => {
  it('creates a minimal Codex-only, source-attributed manifest pinned to the reviewed commit', () => {
    const { text, packs } = planManifest(undefined, 'My Repo!', github);
    expect(packs).toEqual([github]);
    expect(parse(text)).toEqual({ name: 'my-repo', version: '0.1.0', targets: ['codex'], dependencies: { apm: [`hybridcloudworks/Proj-AgentPacks/${github}#${REVIEWED_PACK_PINS[github]}`], mcp: [] }, compilation: { source_attribution: true } });
  });
  it.each([['--a--b--', 'a-b'], ['-'.repeat(200) + 'x', 'x'], ['-'.repeat(50000) + 'x', 'project'], ['___', 'project'], ['x'.repeat(63) + '-y', 'x'.repeat(63)]])('derives a bounded manifest name from %#', (folder, expected) => {
    expect(parse(planManifest(undefined, folder, github).text).name).toBe(expected);
  });
  it('appends to an existing manifest and keeps comments, order and other bytes', () => {
    const existing = `# platform-owned\nname: app # inline\nversion: 2.0.0\ntargets:\n  - codex\ndependencies:\n  apm:\n    - ${reference(github)}\n  mcp: []\n${governed}`;
    const { text, packs } = planManifest(existing, 'ignored', typescript);
    expect(packs).toEqual([github, typescript]);
    expect(text).toBe(existing.replace(`    - ${reference(github)}\n`, `    - ${reference(github)}\n    - ${reference(typescript)}\n`));
  });
  it('keeps compact flow lists as written when appending', () => {
    const existing = `name: app\ntargets: [codex]\ndependencies:\n  apm:\n    - ${reference(github)}\n  mcp: []\n${governed}`;
    expect(planManifest(existing, 'x', typescript).text).toBe(existing.replace(`  mcp: []`, `    - ${reference(typescript)}\n  mcp: []`));
  });
  it('adds to an empty or one-line list as a block list instead of wrapping brackets', () => {
    const empty = `name: app\ntargets: [codex]\ndependencies:\n  apm: []\n  mcp: []\n${governed}`;
    expect(planManifest(empty, 'x', github).text).toBe(empty.replace('  apm: []\n', `  apm:\n    - ${reference(github)}\n`));
    const inline = `name: app\ntargets: [codex]\ndependencies:\n  apm: [${reference(github)}]\n  mcp: []\n${governed}`;
    expect(planManifest(inline, 'x', typescript).text).toBe(inline.replace(`  apm: [${reference(github)}]\n`, `  apm:\n    - ${reference(github)}\n    - ${reference(typescript)}\n`));
  });
  it('returns the manifest byte-for-byte when the pack is already declared', () => {
    const existing = `name: app\ntargets: [codex]\ndependencies:\n  apm: [${reference(github)}]\n${governed}`;
    expect(planManifest(existing, 'x', github)).toEqual({ text: existing, packs: [github], targets: ['codex'] });
  });
  it('keeps every validated target the manifest declares, in its order, and reports them', () => {
    const existing = `name: app\ntargets:\n  - claude\n  - copilot\n  - codex\n  - kiro\n  - antigravity\n  - agent-skills\ndependencies:\n  apm: []\n  mcp: []\n${governed}`;
    const planned = planManifest(existing, 'x', github);
    expect(planned.targets).toEqual(['claude', 'copilot', 'codex', 'kiro', 'antigravity', 'agent-skills']);
    expect(parse(planned.text).targets).toEqual(planned.targets);
    expect(manifestTargets(existing)).toEqual(planned.targets);
    expect(manifestTargets(undefined)).toEqual(['codex']);
  });
  it.each([
    ['a target outside the validated six', `name: a\ntargets: [codex, cursor]\n${governed}`, /distinct targets from copilot, claude, codex, kiro, antigravity, agent-skills/],
    ['a repeated target', `name: a\ntargets: [codex, codex]\n${governed}`, /distinct targets/],
    ['an empty target list', `name: a\ntargets: []\n${governed}`, /distinct targets/],
    ['a scalar target', `name: a\ntargets: codex\n${governed}`, /distinct targets/],
    ['no targets', `name: a\n${governed}`, /distinct targets/],
    ['no source attribution', 'name: a\ntargets: [codex]\n', /source_attribution/],
    ['scripts', `name: a\ntargets: [codex]\nscripts: {postinstall: x}\n${governed}`, /scripts/],
    ['MCP dependencies', `name: a\ntargets: [codex]\ndependencies: {mcp: [x]}\n${governed}`, /MCP/],
    ['unreviewed source', `name: a\ntargets: [codex]\ndependencies: {apm: [other/repo/pack#main]}\n${governed}`, /reviewed pack/],
    ['floating reviewed pack', `name: a\ntargets: [codex]\ndependencies: {apm: ['hybridcloudworks/Proj-AgentPacks/${github}']}\n${governed}`, /reviewed pin/],
    ['duplicate pack', `name: a\ntargets: [codex]\ndependencies: {apm: ['${reference(github)}', '${reference(github)}']}\n${governed}`, /twice/],
    ['aliases', `name: &n a\nversion: *n\ntargets: [codex]\n${governed}`, /aliases/],
    ['non-mapping', '- a\n', /mapping/],
  ])('refuses %s instead of guessing its native effect', (_name, manifest, message) => {
    expect(() => planManifest(manifest, 'x', github)).toThrow(ManifestRefusal);
    expect(() => planManifest(manifest, 'x', github)).toThrow(message);
  });
});

describe('planManifest updates and removals', () => {
  const old = '16f41836d65cbf79070ecdb2ef835c78c57b6ae6'.replace(/^1/, '2');
  const stale = (pack: typeof github | typeof typescript) => `hybridcloudworks/Proj-AgentPacks/${pack}#${old}`;
  const manifest = (...entries: string[]) => `# platform-owned\nname: app\ntargets: [codex]\ndependencies:\n  apm:\n${entries.map((entry) => `    - ${entry} # keep\n`).join('')}  mcp: []\n${governed}`;
  it('lists declared packs and whether each is at its reviewed pin', () => {
    expect(declaredPacks(undefined)).toEqual([]);
    expect(declaredPacks(manifest(reference(github), stale(typescript)))).toEqual([{ pack: github, reference: reference(github), reviewed: true }, { pack: typescript, reference: stale(typescript), reviewed: false }]);
  });
  it('moves a stale pin to the reviewed pin in place, keeping comments and layout', () => {
    const existing = manifest(reference(github), stale(typescript));
    const { text, packs } = planManifest(existing, 'x', typescript, 'update');
    expect(text).toBe(existing.replace(stale(typescript), reference(typescript)));
    expect(packs).toEqual([github, typescript]);
  });
  it('removes one entry and keeps the rest of the manifest', () => {
    const existing = manifest(reference(github), reference(typescript));
    const { text, packs } = planManifest(existing, 'x', github, 'remove');
    expect(text).toBe(existing.replace(`    - ${reference(github)} # keep\n`, ''));
    expect(packs).toEqual([typescript]);
  });
  it('removes the last pack, including one declared at an older commit, leaving an empty list', () => {
    const { text, packs } = planManifest(manifest(stale(github)), 'x', github, 'remove');
    expect(packs).toEqual([]);
    expect(parse(text).dependencies).toEqual({ apm: [], mcp: [] });
    expect(text.startsWith('# platform-owned\n')).toBe(true);
  });
  it.each([
    ['update without a manifest', undefined, github, 'update', /no apm\.yml/],
    ['remove without a manifest', undefined, github, 'remove', /no apm\.yml/],
    ['update of an undeclared pack', manifest(reference(github)), typescript, 'update', /does not declare typescript-distinguished-engineer-pack; plan adding it/],
    ['remove of an undeclared pack', manifest(reference(github)), typescript, 'remove', /does not declare/],
    ['update of a pack already at its reviewed pin', manifest(reference(github)), github, 'update', /nothing to update/],
    ['add of a pack declared at an older commit', manifest(stale(github)), github, 'add', /plan updating it instead/],
    ['any change while another pack is at an older commit', manifest(stale(github)), typescript, 'add', /declares github-expert-engineer-pack at a commit other than its reviewed pin; plan updating or removing that pack first/],
    ['an older commit given by an abbreviated hash', manifest(`hybridcloudworks/Proj-AgentPacks/${github}#16f4183`), github, 'update', /not a reviewed pack/],
  ] as const)('refuses %s', (_name, existing, pack, action, message) => {
    expect(() => planManifest(existing, 'x', pack, action)).toThrow(ManifestRefusal);
    expect(() => planManifest(existing, 'x', pack, action)).toThrow(message);
  });
});

describe.skipIf(process.platform !== 'linux')('comparePackProjections across a removal or an update', () => {
  const skill = '.agents/skills/testing/SKILL.md';
  const lockOf = (entries: { pack: string; commit: string; files: Record<string, string> }[]) => stringify({ lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: entries.map(({ pack, commit, files }) => ({ virtual_path: pack, host: 'github.com', repo_url: 'hybridcloudworks/proj-agentpacks', materialization_repo_url: 'hybridcloudworks/Proj-AgentPacks', resolved_commit: commit, deployed_files: Object.keys(files), deployed_file_hashes: Object.fromEntries(Object.entries(files).map(([path, text]) => [path, 'sha256:' + sha(text)])) })) });
  function trees(repoFiles: Record<string, string>, stageFiles: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), 'cc-compare-')); roots.push(root);
    const repo = join(root, 'repo'); const stage = join(root, 'stage');
    for (const [base, files] of [[repo, repoFiles], [stage, stageFiles]] as const) {
      mkdirSync(base, { recursive: true });
      for (const [path, text] of Object.entries(files)) { mkdirSync(join(base, path, '..'), { recursive: true }); writeFileSync(join(base, path), text); }
    }
    return { repo, stage };
  }
  it('removes the removed pack\'s unmodified files, blocks a modified one and keeps files a retained pack shares', () => {
    const shared = '.agents/skills/shared/SKILL.md';
    const ghFiles = { [skill]: '# Skill\n', '.agents/skills/edited/SKILL.md': '# Edited\n', [shared]: '# Shared\n' };
    const tsFiles = { [shared]: '# Shared\n', '.agents/skills/ts/SKILL.md': '# TS\n' };
    const stageLock = lockOf([{ pack: typescript, commit: REVIEWED_PACK_PINS[typescript], files: tsFiles }]);
    const { repo, stage } = trees(
      { ...ghFiles, ...tsFiles, '.agents/skills/edited/SKILL.md': 'my edit\n', 'apm.lock.yaml': lockOf([{ pack: github, commit: REVIEWED_PACK_PINS[github], files: ghFiles }, { pack: typescript, commit: REVIEWED_PACK_PINS[typescript], files: tsFiles }]) },
      { ...tsFiles, 'apm.lock.yaml': stageLock });
    const changes = comparePackProjections(repo, stage, [typescript], [github, typescript]).changes;
    expect(Object.fromEntries(changes.map((change) => [change.path, change.operation]))).toEqual({ [skill]: 'remove', '.agents/skills/edited/SKILL.md': 'blocked', [shared]: 'unchanged', '.agents/skills/ts/SKILL.md': 'unchanged' });
    expect(changes.find((change) => change.path === skill)).toMatchObject({ beforeSha256: sha('# Skill\n'), before: '# Skill\n' });
  });
  it('accepts a staged tree with no lock once no pack remains', () => {
    const { repo, stage } = trees({ [skill]: '# Skill\n', 'apm.lock.yaml': lockOf([{ pack: github, commit: REVIEWED_PACK_PINS[github], files: { [skill]: '# Skill\n' } }]) }, { 'apm.yml': 'name: x\n' });
    const preview = comparePackProjections(repo, stage, [], [github]);
    expect(preview.changes).toEqual([expect.objectContaining({ path: skill, operation: 'remove' })]);
    expect(preview.stagedLockSha256).toBeUndefined();
    // A selected pack must still have a staged lock.
    expect(() => comparePackProjections(repo, stage, [github])).toThrow(/did not produce a lock/);
  });
  it('plans adding a pack over the empty format-2 lock an in-place native removal leaves, and refuses a populated one', () => {
    const emptyV2 = "lockfile_version: '2'\napm_version: " + SUPPORTED_APM_VERSION + "\nmanifest_targets:\n- codex\ndependencies: []\ndeployments: []\n";
    const stageLock = lockOf([{ pack: github, commit: REVIEWED_PACK_PINS[github], files: { [skill]: '# Skill\n' } }]);
    const { repo, stage } = trees({ 'apm.lock.yaml': emptyV2 }, { [skill]: '# Skill\n', 'apm.lock.yaml': stageLock });
    const preview = comparePackProjections(repo, stage, [github], []);
    expect(preview.changes).toEqual([expect.objectContaining({ path: skill, operation: 'add' })]);
    expect(preview.previousLockSha256).toBe(sha(emptyV2));
    writeFileSync(join(repo, 'apm.lock.yaml'), emptyV2.replace('dependencies: []', `dependencies:\n- virtual_path: ${github}`));
    expect(() => comparePackProjections(repo, stage, [github], [])).toThrow(/Unsupported APM lock/);
  });
  it('replaces files an older commit deployed unchanged and removes ones the reviewed commit dropped', () => {
    const oldCommit = 'b'.repeat(40);
    const { repo, stage } = trees(
      { [skill]: '# Old\n', '.agents/skills/dropped/SKILL.md': '# Dropped\n', 'apm.lock.yaml': lockOf([{ pack: typescript, commit: oldCommit, files: { [skill]: '# Old\n', '.agents/skills/dropped/SKILL.md': '# Dropped\n' } }]) },
      { [skill]: '# New\n', 'apm.lock.yaml': lockOf([{ pack: typescript, commit: REVIEWED_PACK_PINS[typescript], files: { [skill]: '# New\n' } }]) });
    expect(Object.fromEntries(comparePackProjections(repo, stage, [typescript]).changes.map((change) => [change.path, change.operation]))).toEqual({ [skill]: 'replace', '.agents/skills/dropped/SKILL.md': 'remove' });
  });
});

describe.skipIf(process.platform !== 'linux')('assemblePlan', () => {
  const skill = '.agents/skills/testing/SKILL.md';
  function setup(repoFiles: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'cc-plan-')); roots.push(root);
    const repo = join(root, 'repo'); const stage = join(root, 'stage');
    const write = (base: string, path: string, text: string) => { mkdirSync(join(base, path, '..'), { recursive: true }); writeFileSync(join(base, path), text); };
    for (const [path, text] of Object.entries(repoFiles)) write(repo, path, text);
    mkdirSync(repo, { recursive: true });
    const projections = { [skill]: '# Skill\n', '.agents/skills/testing/LICENSE': 'MIT\n' };
    const lockText = stringify({ lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: [{ virtual_path: github, host: 'github.com', repo_url: 'hybridcloudworks/proj-agentpacks', materialization_repo_url: 'hybridcloudworks/Proj-AgentPacks', resolved_commit: REVIEWED_PACK_PINS[github], deployed_files: Object.keys(projections), deployed_file_hashes: Object.fromEntries(Object.entries(projections).map(([path, text]) => [path, 'sha256:' + sha(text)])) }] });
    for (const [path, text] of Object.entries(projections)) write(stage, path, text);
    write(stage, 'apm.lock.yaml', lockText);
    const manifest = planManifest(undefined, 'repo', github).text;
    const staged = (gitignore: string): StagedInstall => ({ comparison: comparePackProjections(repo, stage, [github]), audit: { status: 0, outputSha256: '0'.repeat(64) }, captured: { 'apm.yml': manifest, 'apm.lock.yaml': lockText, '.gitignore': gitignore } });
    return { repo, staged, manifest, lockText };
  }
  it('records exact metadata bytes, projections and a digest bound to the before-state', () => {
    const { repo, staged, manifest } = setup({ '.gitignore': 'dist/\n' });
    const result = staged('dist/\n\n# APM dependencies\napm_modules/\n');
    const plan = assemblePlan(repo, github, [github], readMetadata(repo), result);
    expect(plan.blocked).toEqual([]);
    expect(plan.metadata.map((change) => [change.path, change.operation])).toEqual([['apm.yml', 'add'], ['apm.lock.yaml', 'add'], ['.gitignore', 'replace']]);
    expect(plan.metadata[0]).toMatchObject({ after: manifest, afterSha256: sha(manifest) });
    expect(plan.metadata[2]?.beforeSha256).toBe(sha('dist/\n'));
    expect(plan.projections.map((change) => change.operation)).toEqual(['add', 'add']);
    expect(plan).toMatchObject({ scope: 'staged-install-plan', targets: ['codex'], pack: reference(github), packs: [reference(github)] });
    expect(assemblePlan(repo, github, [github], readMetadata(repo), result).digest).toBe(plan.digest);
    writeFileSync(join(repo, '.gitignore'), 'dist/\nbuild/\n');
    expect(assemblePlan(repo, github, [github], readMetadata(repo), result).digest).not.toBe(plan.digest);
  });
  it('blocks a rewritten .gitignore, a missing staged metadata file and conflicted projections', () => {
    const { repo, staged } = setup({ '.gitignore': 'dist/\n', [skill]: 'Human instructions' });
    const result = staged('apm_modules/\n');
    result.captured['apm.lock.yaml'] = undefined;
    const plan = assemblePlan(repo, github, [github], readMetadata(repo), result);
    expect(plan.blocked).toHaveLength(3);
    expect(plan.blocked.join('\n')).toMatch(/rewrote \.gitignore[\s\S]*apm\.lock\.yaml|apm\.lock\.yaml[\s\S]*rewrote \.gitignore/);
    expect(plan.blocked.some((reason) => reason.startsWith(skill + ':'))).toBe(true);
  });
  it('plans removing the last pack as removing the lock, and records the action', () => {
    const projections = { [skill]: '# Skill\n' };
    const lockText = stringify({ lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: [{ virtual_path: github, host: 'github.com', repo_url: 'hybridcloudworks/proj-agentpacks', materialization_repo_url: 'hybridcloudworks/Proj-AgentPacks', resolved_commit: REVIEWED_PACK_PINS[github], deployed_files: [skill], deployed_file_hashes: { [skill]: 'sha256:' + sha('# Skill\n') } }] });
    const manifest = planManifest(undefined, 'repo', github).text;
    const { repo } = setup({ ...projections, 'apm.yml': manifest, 'apm.lock.yaml': lockText, '.gitignore': 'apm_modules/\n' });
    const stage = join(repo, '..', 'empty-stage'); mkdirSync(stage);
    const after = planManifest(manifest, 'repo', github, 'remove').text;
    const staged: StagedInstall = { comparison: comparePackProjections(repo, stage, [], [github]), audit: { status: 0, outputSha256: '0'.repeat(64) }, captured: { 'apm.yml': after, 'apm.lock.yaml': undefined, '.gitignore': 'apm_modules/\n' } };
    const plan = assemblePlan(repo, github, [], readMetadata(repo), staged, { action: 'remove', reference: reference(github) });
    expect(plan.blocked).toEqual([]);
    expect(plan).toMatchObject({ action: 'remove', name: github, pack: reference(github), packs: [] });
    expect(plan.metadata.map((change) => [change.path, change.operation])).toEqual([['apm.yml', 'replace'], ['apm.lock.yaml', 'remove'], ['.gitignore', 'unchanged']]);
    expect(plan.metadata[1]).toEqual({ path: 'apm.lock.yaml', operation: 'remove', beforeSha256: sha(lockText) });
    expect(plan.projections).toEqual([expect.objectContaining({ path: skill, operation: 'remove' })]);
    // The action is part of what the digest binds.
    expect(assemblePlan(repo, github, [], readMetadata(repo), staged, { action: 'update', from: reference(github) }).digest).not.toBe(plan.digest);
    // While a pack remains declared, a missing staged lock still blocks.
    expect(assemblePlan(repo, github, [github], readMetadata(repo), staged).blocked).toContain('APM did not produce apm.lock.yaml in staging.');
  });
  it('blocks adding a pack that deploys nothing for the declared targets, naming the targets it supports', () => {
    const { repo, staged, manifest } = setup();
    const result = staged('');
    const skipped = stringify({ lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: [{ virtual_path: github, host: 'github.com', repo_url: 'hybridcloudworks/proj-agentpacks', materialization_repo_url: 'hybridcloudworks/Proj-AgentPacks', resolved_commit: REVIEWED_PACK_PINS[github], package_targets: ['claude', 'codex', 'bad target!'] }] });
    result.captured['apm.lock.yaml'] = skipped;
    expect(assemblePlan(repo, github, [github], readMetadata(repo), result).blocked).toEqual([`${github} deploys nothing for codex: it supports claude, codex. Add one of those targets to apm.yml, or leave the pack out.`]);
    // Removing such a pack is still planned.
    expect(assemblePlan(repo, github, [], readMetadata(repo), result, { action: 'remove', reference: reference(github) }).blocked).toEqual([]);
    expect(manifest).toContain('codex');
  });
  it('records the local source it staged in the digest-bound plan', () => {
    const { repo, staged } = setup();
    const result = staged('');
    const source = { '.apm/skills/notes/SKILL.md': '# Notes\n' };
    const plan = assemblePlan(repo, github, [github], readMetadata(repo), result, { action: 'add' }, source);
    expect(plan.localSource).toEqual([{ path: '.apm/skills/notes/SKILL.md', sha256: sha('# Notes\n') }]);
    const without = assemblePlan(repo, github, [github], readMetadata(repo), result);
    expect(without.localSource).toBeUndefined();
    expect(without.digest).not.toBe(plan.digest);
    expect(assemblePlan(repo, github, [github], readMetadata(repo), result, { action: 'add' }, { '.apm/skills/notes/SKILL.md': '# Edited\n' }).digest).not.toBe(plan.digest);
  });
  it('refuses a staged comparison computed for another repository', () => {
    const first = setup(); const second = setup();
    expect(() => assemblePlan(second.repo, github, [github], readMetadata(second.repo), first.staged(''))).toThrow(/different repository/);
  });
});

describe('keepsEmptyLock', () => {
  const lockText = 'lockfile_version: "2"\n';
  const metadata = (lock: string | undefined) => ({ 'apm.yml': 'name: x\n', 'apm.lock.yaml': lock, '.gitignore': undefined });
  it('keeps the lock only when the last pack is removed, nothing local remains and apm_modules is missing', () => {
    const repo = mkdtempSync(join(tmpdir(), 'cc-keep-')); roots.push(repo);
    expect(keepsEmptyLock(repo, [], metadata(lockText), {})).toBe(true);
    expect(keepsEmptyLock(repo, [github], metadata(lockText), {})).toBe(false);
    expect(keepsEmptyLock(repo, [], metadata(undefined), {})).toBe(false);
    expect(keepsEmptyLock(repo, [], metadata(lockText), { '.apm/skills/notes/SKILL.md': '# Notes\n' })).toBe(false);
    // With the cache present, native `apm prune` deletes the lock.
    mkdirSync(join(repo, 'apm_modules'));
    expect(keepsEmptyLock(repo, [], metadata(lockText), {})).toBe(false);
    rmSync(join(repo, 'apm_modules'), { recursive: true }); writeFileSync(join(repo, 'apm_modules'), '');
    expect(keepsEmptyLock(repo, [], metadata(lockText), {})).toBe(false);
  });
});

describe.skipIf(process.platform !== 'linux')('readLocalSource', () => {
  function repository(files: Record<string, string> = {}) {
    const repo = mkdtempSync(join(tmpdir(), 'cc-local-')); roots.push(repo);
    for (const [path, text] of Object.entries(files)) { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text, { mode: 0o644 }); }
    return repo;
  }
  const notes = '.apm/skills/notes/SKILL.md';
  it('is empty without .apm and returns Markdown skills sorted by path', () => {
    expect(readLocalSource(repository({ 'README.md': 'x' }))).toEqual({});
    const repo = repository({ [notes]: '# Notes\n', '.apm/skills/notes/refs/style.md': 'Style\n', '.apm/skills/a/SKILL.md': '# A\n' });
    const source = readLocalSource(repo);
    expect(Object.keys(source)).toEqual(['.apm/skills/a/SKILL.md', notes, '.apm/skills/notes/refs/style.md']);
    expect(localSourceFiles(source)).toEqual(Object.keys(source).map((path) => ({ path, sha256: sha(source[path]!) })));
    // An .apm holding only an empty skills folder stages nothing.
    const empty = repository(); mkdirSync(join(empty, '.apm/skills'), { recursive: true });
    expect(readLocalSource(empty)).toEqual({});
  });
  it.each([
    ['another primitive kind', { '.apm/agents/a.agent.md': 'x' }, /\.apm\/agents is not supported/],
    ['a prompt folder', { '.apm/prompts/p.prompt.md': 'x' }, /\.apm\/prompts is not supported/],
    ['a file directly in .apm', { '.apm/README.md': 'x' }, /\.apm\/README\.md is not supported/],
    ['a script in a skill', { [notes]: 'x', '.apm/skills/notes/scripts/run.sh': 'x' }, /run\.sh is not supported/],
    ['a non-Markdown file', { [notes]: 'x', '.apm/skills/notes/LICENSE': 'x' }, /LICENSE is not supported/],
    ['a skill without SKILL.md', { '.apm/skills/notes/README.md': 'x' }, /\.apm\/skills\/notes has no SKILL\.md/],
    ['an unsafe folder name', { '.apm/skills/no tes/SKILL.md': 'x' }, /not supported/],
    ['folders nested too deep', { [notes]: 'x', '.apm/skills/notes/a/b/c/d/e/x.md': 'x' }, /not supported/],
  ])('refuses %s', (_name, files, message) => {
    const repo = repository(files);
    expect(() => readLocalSource(repo)).toThrow(ManifestRefusal);
    expect(() => readLocalSource(repo)).toThrow(message);
  });
  it('refuses executable, symlinked and hard-linked files, and a symlinked .apm', () => {
    const executable = repository({ [notes]: 'x' }); chmodSync(join(executable, notes), 0o755);
    expect(() => readLocalSource(executable)).toThrow(/executable/);
    const linked = repository({ [notes]: 'x', 'outside.md': 'secret' }); symlinkSync(join(linked, 'outside.md'), join(linked, '.apm/skills/notes/link.md'));
    expect(() => readLocalSource(linked)).toThrow(/link\.md is not supported/);
    const hard = repository({ [notes]: 'x' }); linkSync(join(hard, notes), join(hard, '.apm/skills/notes/hard.md'));
    expect(() => readLocalSource(hard)).toThrow(ManifestRefusal);
    const folder = repository({ 'elsewhere/skills/notes/SKILL.md': 'x' }); symlinkSync(join(folder, 'elsewhere'), join(folder, '.apm'));
    expect(() => readLocalSource(folder)).toThrow(/\.apm is not a plain directory/);
  });
  it('bounds the number of entries', () => {
    const files: Record<string, string> = { [notes]: 'x' };
    for (let index = 0; index < 205; index += 1) files[`.apm/skills/notes/f${index}.md`] = 'x';
    expect(() => readLocalSource(repository(files))).toThrow(/more than 200 entries/);
  });
});
