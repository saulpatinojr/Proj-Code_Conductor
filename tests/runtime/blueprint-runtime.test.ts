import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertContract } from '@code-conductor/schemas';
import { SUPPORTED_APM_VERSION } from '../../packages/apm-adapter/src/pins.js';
import { blueprintPolicyDigest, manualSpecialistProblem } from '../../packages/runtime/src/blueprint-runtime.js';
import { proposeBlueprint } from '../../packages/runtime/src/blueprint.js';
import { assignmentPrompt } from '../../packages/runtime/src/execute.js';
import { confirmInterview, INTERVIEW_DEFAULTS } from '../../packages/runtime/src/interview.js';
import { createTask, planTask, requiredRolesForRisk } from '../../packages/runtime/src/planner.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const agentPath = '.codex/agents/sample-specialist.toml';
let temp: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

function fixture(binding: 'manual' | 'verified-native' = 'manual') {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'cc-blueprint-routing-')));
  const root = join(temp, 'repo');
  const home = join(temp, 'private');
  vi.stubEnv('CODE_CONDUCTOR_HOME', home);
  const write = (base: string, path: string, value: string) => {
    const target = join(base, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, value, { mode: 0o600 });
  };
  const pack = 'sample-pack';
  const ref = 'c'.repeat(40);
  const definition = 'name = "sample-specialist"\n';
  const manifest = JSON.stringify({ targets: ['codex'], dependencies: { apm: [`hybridcloudworks/Proj-AgentPacks/${pack}#${ref}`] } });
  const lock = JSON.stringify({ lockfile_version: '4', apm_version: SUPPORTED_APM_VERSION, dependencies: [{
    host: 'github.com', repo_url: 'hybridcloudworks/proj-agentpacks', materialization_repo_url: 'hybridcloudworks/proj-agentpacks',
    virtual_path: pack, resolved_commit: ref, deployed_files: [agentPath], deployed_file_hashes: { [agentPath]: `sha256:${hash(definition)}` },
  }] });
  write(root, agentPath, definition);
  write(root, 'apm.yml', manifest);
  write(root, 'apm.lock.yaml', lock);
  const audit = 'd'.repeat(64);
  write(home, `apm-install/2026-12-26T11-00-00-000Z-${audit.slice(0, 12)}.json`, JSON.stringify({
    version: 1, repository: root, phase: 'installed', audit: { status: 0, outputSha256: 'b'.repeat(64) },
    planDigest: audit, updatedAt: '2026-12-26T11:00:00Z', pack, action: 'add',
    written: Object.entries({ 'apm.yml': manifest, 'apm.lock.yaml': lock, [agentPath]: definition }).map(([path, content]) => ({ path, operation: 'add', sha256: hash(content) })),
  }));
  const inputDigest = 'e'.repeat(64);
  const proposal = proposeBlueprint(confirmInterview(root, { ...INTERVIEW_DEFAULTS }), {
    digest: inputDigest, agents: [{ id: 'sample-specialist', provider: 'openai', capabilities: ['code'], sourceDigest: hash(definition), binding }],
    roles: [{ id: 'builder', requiredCapabilities: ['code'] }], requiredRoles: ['builder'], separateAgents: [], separateProviders: [], requiredHandoffs: [],
  }, { version: 1, inputDigest, assignments: [{ id: 'build', role: 'builder', agentId: 'sample-specialist', dependsOn: [] }] });
  for (const file of proposal.files) write(root, file.path, file.content);
  write(home, `orchestration-receipts/${hash(root)}.json`, JSON.stringify({
    version: 1, repository: root, policyDigest: blueprintPolicyDigest(root), manifestDigest: hash(manifest), lockDigest: hash(lock),
    auditPlanDigest: audit, files: Object.fromEntries(proposal.files.map((file) => [file.path, file.sha256])),
  }));
  const task = createTask('Build an example', 'R1', root);
  const plan = () => planTask(root, task, { availableHarnesses: new Set(['codex', 'claude']) });
  return { root, plan, write, proposal, home };
}

describe.skipIf(process.platform !== 'linux')('planner consumption of an accepted blueprint', () => {
  it('selects a manual specialist without replacing required roles, authority or dependencies', () => {
    const { root, plan } = fixture();
    const planned = plan();
    expect(planned.planReview.blueprint?.state).toBe('validated');
    expect(planned.assignments.map(({ role }) => role)).toEqual(requiredRolesForRisk(root, 'R1'));
    const builder = planned.assignments.find(({ role }) => role === 'builder')!;
    assertContract('AgentAssignment', builder);
    expect(builder).toMatchObject({ agentId: 'builder-codex', billingChannel: 'manual', manualSpecialist: { id: 'sample-specialist', pack: 'sample-pack' } });
    expect(builder.authority).toContain('modify_worktree');
    expect(builder.authority).not.toContain('approve');
    expect(planned.assignments.find(({ role }) => role === 'reviewer')?.dependsOn).toContain(builder.id);
    expect(assignmentPrompt(planned.task, builder)).toMatch(/sample-specialist.+No named specialist was invoked/);
    expect(manualSpecialistProblem(root, builder)).toBeUndefined();
  });

  it('handles template drift and pack removal without offering the old referral', () => {
    const { root, plan, write } = fixture();
    const referral = plan().assignments.find(({ manualSpecialist }) => manualSpecialist)!;
    write(root, '.agent/handoffs/build.md', 'changed managed handoff');
    expect(plan().planReview.blueprint).toMatchObject({ state: 'pending', reason: expect.stringMatching(/handoff/) });
    expect(manualSpecialistProblem(root, referral)).toMatch(/Re-plan/);
    write(root, 'apm.yml', '{}');
    const missing = plan();
    expect(missing.planReview.blueprint).toMatchObject({ state: 'pending', action: expect.stringMatching(/pack inventory/) });
    expect(missing.assignments.some(({ manualSpecialist }) => manualSpecialist)).toBe(false);
  });

  it('never substitutes generic execution for a claimed native binding or trusts a workspace-only blueprint', () => {
    const { home, root, plan } = fixture('verified-native');
    const unsupported = plan();
    const builder = unsupported.assignments.find(({ role }) => role === 'builder')!;
    expect(builder.manualSpecialist).toBeUndefined();
    expect(assignmentPrompt(unsupported.task, builder)).toContain('Generic role execution');
    unlinkSync(join(home, 'orchestration-receipts', `${hash(root)}.json`));
    expect(plan().planReview.blueprint).toMatchObject({ state: 'pending', reason: expect.stringMatching(/owner-private/) });
  });
});
