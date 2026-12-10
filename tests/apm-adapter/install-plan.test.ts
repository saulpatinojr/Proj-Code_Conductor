import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { assemblePlan, ManifestRefusal, planManifest, readMetadata } from '../../packages/apm-adapter/src/install-plan.js';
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
  it('returns the manifest byte-for-byte when the pack is already declared', () => {
    const existing = `name: app\ntargets: [codex]\ndependencies:\n  apm: [${reference(github)}]\n${governed}`;
    expect(planManifest(existing, 'x', github)).toEqual({ text: existing, packs: [github] });
  });
  it.each([
    ['multiple targets', `name: a\ntargets: [codex, claude]\n${governed}`, /targets: \[codex\]/],
    ['no targets', `name: a\n${governed}`, /targets: \[codex\]/],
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
    expect(plan).toMatchObject({ scope: 'staged-install-plan', target: 'codex', pack: reference(github), packs: [reference(github)] });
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
  it('refuses a staged comparison computed for another repository', () => {
    const first = setup(); const second = setup();
    expect(() => assemblePlan(second.repo, github, [github], readMetadata(second.repo), first.staged(''))).toThrow(/different repository/);
  });
});
