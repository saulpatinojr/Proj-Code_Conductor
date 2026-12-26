import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { compareFiles, driftBudget, driftCount, lastVerifiedInstall, packInventory, projectionDrift } from '@code-conductor/apm-adapter/pack-state';
import { readCheckedFile } from '@code-conductor/context-optimizer/checked-read';
import { conductorHome } from '@code-conductor/core/home';
import { loadConfiguration } from '@code-conductor/policy';
import type { AgentAssignment, BlueprintStatus, ManualSpecialist } from '@code-conductor/schemas';
import { renderBlueprintHandoff, BLUEPRINT_BEGIN, BLUEPRINT_END } from './blueprint.js';
import { validateTeamAdvice, type TeamAgent, type TeamInputs } from './orchestration-graph.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const keys = (value: Record<string, unknown>, expected: string[]) => Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const manifestPath = '.agent/orchestration.json';
const reviewAction = 'Review and apply a refreshed blueprint through the owner-approved orchestrator workflow.';

interface Candidate { role: string; provider: string; harness: string; specialist: ManualSpecialist }
interface BlueprintRouting { status: BlueprintStatus; candidates: Candidate[] }

/** Inputs a host must bind to the accepted application receipt, not a provider approval. */
export function blueprintPolicyDigest(root: string): string {
  return hash(JSON.stringify((['roles', 'risk', 'capabilities', 'authorities'] as const)
    .map((name) => [name, loadConfiguration(root, name).sources.map((source) => [source.source, source.sha256])])));
}

const contained = (root: string, path: string) => {
  const offset = relative(root, path);
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

function ownerOnly(path: string, directory: boolean): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return !!stat && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
    stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
}

function readInside(root: string, name: string, limit: number): string {
  const path = join(root, name);
  if (realpathSync(path) !== path) throw new Error('Noncanonical blueprint path.');
  return readCheckedFile(path, 'orchestrator blueprint data', limit);
}

/** Read-only. A project manifest or an audit result cannot stand in for an accepted receipt. */
export function blueprintRouting(root: string, home = conductorHome()): BlueprintRouting {
  const pending = (reason: string, action = reviewAction): BlueprintRouting => ({ status: { state: 'pending', reason, action }, candidates: [] });
  if (process.platform !== 'linux') return pending('Private receipt and descriptor checks require local Linux (including WSL).', 'Review the blueprint in a supported local Linux workspace; meanwhile use the generic plan.');
  try {
    root = realpathSync(root);
    const inventory = packInventory(root);
    if (!inventory.packs.length || inventory.packs.some((pack) => pack.state !== 'locked')) {
      return pending('Required pack inventory is absent or has missing/mismatched locks.', 'Inspect the pack inventory and restore the reviewed pack pins or regenerate the blueprint for the retained packs.');
    }
    if (inventory.diagnostics.length) return pending('The pack inventory could not be verified.', 'Inspect APM metadata and repair inventory diagnostics.');
    if (!lstatSync(join(root, manifestPath), { throwIfNoEntry: false })) return pending('No machine blueprint is applied.');
    const budget = driftBudget();
    for (const pack of inventory.packs) {
      const drift = projectionDrift(root, pack, budget);
      if (!drift || driftCount(drift) || drift.limited || drift.unhashed) return pending(`Pack ${pack.name} has missing, changed or unverified projections.`, 'Inspect projection drift and restore the reviewed files or plan a pack update; rerun APM audit after repair.');
    }
    const audit = lastVerifiedInstall(root, join(home, 'apm-install'));
    if (!audit || audit.files['apm.yml'] !== inventory.manifestSha256 || audit.files['apm.lock.yaml'] !== inventory.lockSha256) {
      return pending('No passing install audit is bound to the current pack inventory.', 'Inspect the APM audit and reconcile the installation with its reviewed apply record.');
    }
    const auditDrift = compareFiles(root, audit.files, budget);
    if (driftCount(auditDrift) || auditDrift.limited) return pending('Files differ from the last passing install audit or could not be fully checked.', 'Inspect APM drift and restore or reapply the reviewed install before refreshing the blueprint.');

    const directory = join(home, 'orchestration-receipts');
    const receiptName = `${hash(root)}.json`;
    if (contained(root, directory) || !ownerOnly(home, true) || realpathSync(directory) !== directory ||
      !ownerOnly(directory, true) || !ownerOnly(join(directory, receiptName), false)) {
      return pending('No safely stored owner-private accepted blueprint receipt was found.');
    }
    const receipt: unknown = JSON.parse(readInside(directory, receiptName, 131072));
    if (!record(receipt) || !keys(receipt, ['version', 'repository', 'policyDigest', 'manifestDigest', 'lockDigest', 'auditPlanDigest', 'files']) ||
      receipt.version !== 1 || receipt.repository !== root || receipt.policyDigest !== blueprintPolicyDigest(root) ||
      receipt.manifestDigest !== inventory.manifestSha256 || receipt.lockDigest !== inventory.lockSha256 ||
      receipt.auditPlanDigest !== audit.planDigest || !record(receipt.files)) return pending('The accepted receipt is stale or belongs to different policy, packs or repository.');
    const files = receipt.files;
    const check = (path: string, data: string) => Object.hasOwn(files, path) && files[path] === hash(data);
    const data = readInside(root, manifestPath, 262144);
    if (!check(manifestPath, data)) return pending('The machine blueprint differs from the accepted receipt.');
    const value: unknown = JSON.parse(data);
    if (!record(value) || !keys(value, ['version', 'status', 'repository', 'interviewDigest', 'inputDigest', 'agents', 'assignments']) ||
        value.version !== 1 || value.status !== 'proposal' || value.repository !== root || !digest(value.interviewDigest) ||
        !digest(value.inputDigest) || !Array.isArray(value.agents) || value.agents.length > 256 ||
        !Array.isArray(value.assignments) || value.assignments.length > 256) return pending('The machine blueprint schema is invalid.');
    const agents: TeamAgent[] = [];
    const sources = new Map<string, { pack: string; harness: string }>();
    for (const agent of value.agents) {
      if (!record(agent) || !keys(agent, ['id', 'provider', 'capabilities', 'sourceDigest', 'binding']) || !identifier(agent.id) ||
          !identifier(agent.provider) || !digest(agent.sourceDigest) || !Array.isArray(agent.capabilities) || agent.capabilities.length > 256 ||
          !agent.capabilities.every(identifier) || (agent.binding !== 'manual' && agent.binding !== 'unavailable' && agent.binding !== 'verified-native')) {
        return pending('The machine blueprint contains invalid agent metadata.');
      }
      const sourcePaths = inventory.packs.flatMap((pack) => Object.entries(pack.fileHashes ?? {}).flatMap(([path, digest]) => {
        const match = /^(?:\.github\/agents\/([a-zA-Z0-9._-]+)\.agent\.md|\.claude\/agents\/([a-zA-Z0-9._-]+)\.md|\.codex\/agents\/([a-zA-Z0-9._-]+)\.toml|\.kiro\/agents\/([a-zA-Z0-9._-]+)\.json)$/.exec(path);
        if (!match || digest !== `sha256:${agent.sourceDigest}`) return [];
        const index = match.findIndex((part, i) => i > 0 && part === agent.id);
        const harness = ['', 'copilot', 'claude', 'codex', 'kiro'][index];
        return harness ? [{ pack: pack.name, harness, path }] : [];
      }));
      const source = sourcePaths.length === 1 ? sourcePaths[0] : undefined;
      if (!source || !inventory.targets.includes(source.harness) || source.pack.length > 128 || hash(readInside(root, source.path, 1048576)) !== agent.sourceDigest) return pending(`Specialist ${agent.id} has a missing, changed or ambiguous source in the verified packs.`, 'Restore the reviewed pack or regenerate the blueprint without the removed specialist.');
      sources.set(agent.id, source);
      agents.push({ id: agent.id, provider: agent.provider, capabilities: agent.capabilities, sourceDigest: agent.sourceDigest, binding: agent.binding });
    }

    const proposals = [];
    for (const item of value.assignments) {
      if (!record(item) || !keys(item, ['id', 'role', 'agentId', 'dependsOn', 'handoff']) || !identifier(item.id) ||
          !identifier(item.role) || !identifier(item.agentId) || item.handoff !== `.agent/handoffs/${item.id}.md`) return pending('The machine blueprint contains an invalid assignment or handoff path.');
      proposals.push({ id: item.id, role: item.role, agentId: item.agentId, dependsOn: item.dependsOn });
    }
    // The reviewed graph supplies nominations only; the planner independently computes
    // required roles, independence constraints, dependencies and authority for each run.
    const inputs: TeamInputs = { digest: value.inputDigest, agents, roles: [...new Set(proposals.map((p) => p.role))].map((id) => ({ id, requiredCapabilities: [] })), requiredRoles: [], separateAgents: [], separateProviders: [], requiredHandoffs: [] };
    const team = validateTeamAdvice({ version: 1, inputDigest: value.inputDigest, assignments: proposals }, inputs);
    const candidates: Candidate[] = [];
    for (const item of team.assignments) {
      const agent = agents.find((entry) => entry.id === item.agentId)!;
      const path = `.agent/handoffs/${item.id}.md`;
      const region = `${BLUEPRINT_BEGIN}\n${renderBlueprintHandoff(item, agent.binding)}${BLUEPRINT_END}\n`;
      const text = readInside(root, path, 16384);
      if (!check(path, region) || text.split(BLUEPRINT_BEGIN).length !== 2 || text.split(BLUEPRINT_END).length !== 2 || !text.includes(region)) return pending('A managed handoff differs from the accepted template.');
      const source = sources.get(agent.id)!;
      if (agent.binding === 'manual') candidates.push({ role: item.role, provider: agent.provider, harness: source.harness, specialist: { id: agent.id, pack: source.pack, sourceDigest: agent.sourceDigest, templateDigest: hash(region) } });
    }
    return { status: { state: 'validated', reason: 'Reviewed blueprint and pack sources match. Named selections are manual referrals only; native binding is unavailable.' }, candidates };
  } catch {
    return pending('Blueprint, pack sources or accepted receipt were missing or could not be validated safely.');
  }
}

/** Historical referrals cannot be handed off after the reviewed source or template changes. */
export function manualSpecialistProblem(root: string, assignment: AgentAssignment): string | undefined {
  const referral = assignment.manualSpecialist;
  if (!referral) return undefined;
  const { status, candidates } = blueprintRouting(root);
  if (status.state === 'pending') return `${status.reason} ${status.action ?? ''} Re-plan before handing off.`;
  const matches = candidates.filter(({ role, harness, provider }) => role === assignment.role && harness === assignment.harness && provider === assignment.provider);
  const current = matches.length === 1 ? matches[0]?.specialist : undefined;
  if (!current || current.id !== referral.id || current.pack !== referral.pack || current.sourceDigest !== referral.sourceDigest || current.templateDigest !== referral.templateDigest) {
    return 'The reviewed specialist referral changed. Re-plan before handing off.';
  }
  return undefined;
}
