import { planGates } from '@code-conductor/gates';
import { randomUUID } from 'node:crypto';
import { loadConfiguration, roleInstructionsProblem, type ConfigurationName } from '@code-conductor/policy';
import type { AgentAssignment, PlanMappingRecord, PlanReviewSnapshot, BillingChannel, RiskClass, Stance, TaskEnvelope } from '@code-conductor/schemas';
import { blueprintRouting } from './blueprint-runtime.js';
import { evaluateMappingTrigger, mappingWaiverProblem } from './mapping-trigger.js';

interface RoleConstraints {
  different_provider_from_builder_when_risk_at_least?: RiskClass;
}
interface RoleDefinition {
  stance: Stance;
  preferred_harnesses?: string[];
  may_modify_code?: boolean;
  may_review?: boolean;
  may_block?: boolean;
  may_execute_validation?: boolean;
  may_resolve_disagreement?: boolean;
  may_recommend_merge?: boolean;
  may_approve?: boolean;
  may_merge?: boolean;
  constraints?: RoleConstraints;
  instructions?: unknown;
}
interface RolesDocument { roles: Record<string, RoleDefinition> }
interface RiskDefinition { required_roles?: string[]; inherits?: RiskClass }
interface RiskDocument { risk_classes: Record<RiskClass, RiskDefinition> }
interface SurfaceDefinition {
  kind?: string;
  machine_execution?: boolean;
  requires_local_client?: boolean;
  separately_billed_api?: boolean;
  enabled_by_default?: boolean;
}
interface HarnessDefinition {
  provider: string;
  subscription?: string;
  preferred_execution_surface?: string;
  surfaces?: Record<string, SurfaceDefinition>;
  primary_specializations?: string[];
}
interface CapabilityDocument {
  version?: number;
  routing?: { objective_signals?: Record<string, string[]>; mapping_signals?: Record<string, string[]> };
  harnesses: Record<string, HarnessDefinition>;
}

const riskRank: Record<RiskClass, number> = { R0: 0, R1: 1, R2: 2, R3: 3, R4: 4 };

function load<T>(root: string, name: ConfigurationName): T { return loadConfiguration<T>(root, name).document; }

/**
 * The rules a role's assignment prompt carries, from the configured role (packaged
 * defaults, narrowed by user and workspace preferences). Malformed rules are refused
 * here as well, so a configuration `ccon validate` would reject never reaches a prompt.
 */
export function roleInstructions(root: string, role: string): string[] {
  const definition = load<RolesDocument>(root, 'roles').roles?.[role];
  const problem = roleInstructionsProblem(definition?.instructions);
  if (problem) throw new Error(`Role ${role} in config/roles.yaml: ${problem}.`);
  return [...((definition?.instructions as string[] | undefined) ?? [])];
}
function inheritedRoles(risks: RiskDocument, risk: RiskClass, seen = new Set<RiskClass>()): string[] {
  if (seen.has(risk)) throw new Error(`Risk inheritance cycle at ${risk}`);
  seen.add(risk);
  const entry = risks.risk_classes[risk];
  if (!entry) throw new Error(`Unknown risk class: ${risk}`);
  const base = entry.inherits ? inheritedRoles(risks, entry.inherits, seen) : [];
  return [...new Set([...base, ...(entry.required_roles ?? [])])];
}
export function requiredRolesForRisk(root: string, risk: RiskClass): string[] {
  return inheritedRoles(load<RiskDocument>(root, 'risk'), risk);
}
function authorityFor(role: RoleDefinition): string[] {
  const authority = ['observe', 'recommend'];
  if (role.may_modify_code) authority.push('modify_worktree');
  if (role.may_review) authority.push('review');
  if (role.may_block) authority.push('block');
  if (role.may_execute_validation) authority.push('execute_validation');
  if (role.may_resolve_disagreement) authority.push('resolve_disagreement');
  if (role.may_recommend_merge) authority.push('recommend_merge');
  if (role.may_approve) authority.push('approve');
  if (role.may_merge) authority.push('merge');
  return authority;
}
function preferredSurface(capability: HarnessDefinition): string {
  if (capability.preferred_execution_surface) return capability.preferred_execution_surface;
  const machine = Object.entries(capability.surfaces ?? {}).find(([, surface]) => surface.machine_execution && surface.enabled_by_default !== false);
  return machine?.[0] ?? Object.keys(capability.surfaces ?? {})[0] ?? 'unknown';
}
function requiresWorkstationClient(capability: HarnessDefinition): boolean {
  const surface = capability.surfaces?.[preferredSurface(capability)];
  return Boolean(surface?.requires_local_client);
}
function billingChannelFor(capability: HarnessDefinition): BillingChannel {
  const surfaceName = preferredSurface(capability);
  const surface = capability.surfaces?.[surfaceName];
  if (surfaceName === 'local' || surface?.kind === 'local') return 'local';
  if (surfaceName === 'manual' || surface?.kind === 'manual') return 'manual';
  if (surface?.separately_billed_api || surface?.kind === 'mcp_api' || surface?.kind === 'api') return 'api';
  return 'subscription';
}
function riskAtLeast(actual: RiskClass, threshold: RiskClass): boolean {
  return riskRank[actual] >= riskRank[threshold];
}
function inferredSpecializations(task: TaskEnvelope, capabilities: CapabilityDocument): Set<string> {
  if (task.specializations?.length) return new Set(task.specializations);
  const objective = task.objective.toLowerCase();
  const inferred = new Set<string>();
  for (const [specialization, signals] of Object.entries(capabilities.routing?.objective_signals ?? {})) {
    if (signals.some((signal) => objective.includes(signal.toLowerCase()))) inferred.add(specialization);
  }
  return inferred;
}
/** Boundary kinds the task's objective names, from the configured mapping signals. */
function mappingBoundariesForObjective(task: TaskEnvelope, capabilities: CapabilityDocument): string[] {
  const objective = task.objective.toLowerCase();
  const found: string[] = [];
  for (const [boundary, signals] of Object.entries(capabilities.routing?.mapping_signals ?? {})) {
    if (signals.some((signal) => objective.includes(signal.toLowerCase()))) found.push(boundary);
  }
  return found;
}
function specializationScore(capability: HarnessDefinition, requested: Set<string>): number {
  return (capability.primary_specializations ?? []).reduce((score, specialization) => score + (requested.has(specialization) ? 1 : 0), 0);
}
function orderBySpecialization(candidates: string[], capabilities: CapabilityDocument, requested: Set<string>): string[] {
  return candidates
    .map((harness, index) => ({ harness, index, score: specializationScore(capabilities.harnesses[harness]!, requested) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.harness);
}

/**
 * The mapper's separation rule (#342 phase 3): the seat that mapped a change may not
 * implement it in the same run. Assignments name their seat by harness, so the rule is:
 * no harness may hold both a mapper assignment and an assignment with modify authority
 * in one plan. Returns the problem, or undefined when the plan keeps the separation.
 */
export function mapperSeparationProblem(assignments: readonly AgentAssignment[]): string | undefined {
  const modifying = assignments.filter((assignment) => assignment.authority.includes('modify_worktree'));
  for (const mapper of assignments.filter((assignment) => assignment.role === 'mapper')) {
    const implementer = modifying.find((assignment) => assignment.harness === mapper.harness && assignment.id !== mapper.id);
    if (implementer) return `Harness ${mapper.harness} holds both the mapper assignment ${mapper.id} and the modifying assignment ${implementer.id} (${implementer.role}); the seat that maps a change may not implement it in the same run.`;
  }
  return undefined;
}

/** Caller-supplied mapping facts for one plan (#342 phase 4): boundaries the caller knows the change crosses, files it is expected to touch, a stored Repo Map the plan is written against, or a recorded waiver of the mapping step. */
export interface MappingPlanOptions {
  boundaries?: string[];
  files?: string[];
  existingMap?: { mapId: string; mapVersion: number };
  waiver?: { reason: string; by: string };
}
export interface PlanOptions { availableHarnesses?: Set<string>; inventoryHarnesses?: Set<string>; gateProfiles?: string[]; mapping?: MappingPlanOptions }
export interface TaskPlan { planReview: PlanReviewSnapshot; runId: string; task: TaskEnvelope; assignments: AgentAssignment[] }

export function planTask(root: string, task: TaskEnvelope, options: PlanOptions = {}): TaskPlan {
  const roles = load<RolesDocument>(root, 'roles');
  const capabilities = load<CapabilityDocument>(root, 'capabilities');
  const requiredRoles = requiredRolesForRisk(root, task.risk);
  const requestedSpecializations = inferredSpecializations(task, capabilities);
  const blueprint = blueprintRouting(root);
  const available = options.availableHarnesses;
  const assignments: AgentAssignment[] = [];
  let builderProvider: string | undefined;
  let builderAssignmentId: string | undefined;

  // The mapping trigger (#342 phase 4): when it fires and no stored map is cited and
  // no waiver is recorded, a mapper is staffed alongside the risk roles. A waiver is
  // validated whenever one is offered — at R3 it can never be recorded.
  const mappingOption = options.mapping;
  if (mappingOption?.waiver) {
    const problem = mappingWaiverProblem(task.risk, mappingOption.waiver);
    if (problem) throw new Error(problem);
  }
  const trigger = evaluateMappingTrigger({
    risk: task.risk,
    boundaries: [...mappingBoundariesForObjective(task, capabilities), ...(mappingOption?.boundaries ?? [])],
    changedFiles: mappingOption?.files,
  });
  let mappingRecord: PlanMappingRecord;
  let staffMapper = false;
  if (mappingOption?.existingMap) mappingRecord = { state: 'satisfied', reasons: trigger.reasons, citedMap: mappingOption.existingMap };
  else if (trigger.required && mappingOption?.waiver) mappingRecord = { state: 'waived', reasons: trigger.reasons, waiver: mappingOption.waiver };
  else if (trigger.required) { mappingRecord = { state: 'required', reasons: trigger.reasons }; staffMapper = true; }
  else if (trigger.state === 'advisory') mappingRecord = { state: 'advisory', reasons: trigger.reasons };
  else mappingRecord = { state: 'not_required', reasons: [] };
  const roleNames = [...requiredRoles];
  if (staffMapper) {
    // Staff the mapper just after the builder, so the builder's provider is known and
    // the role's different-provider constraint can be applied; it is moved ahead of
    // the builder in the finished plan, and the builder depends on it.
    const builderIndex = roleNames.indexOf('builder');
    if (builderIndex >= 0) roleNames.splice(builderIndex + 1, 0, 'mapper');
    else roleNames.unshift('mapper');
  }

  for (const roleName of roleNames) {
    const role = roles.roles[roleName];
    if (!role) throw new Error(`Role ${roleName} is not defined.`);
    const preferred = role.preferred_harnesses ?? Object.keys(capabilities.harnesses);
    let candidates = preferred.filter((harness) => capabilities.harnesses[harness]);
    const independenceThreshold = role.constraints?.different_provider_from_builder_when_risk_at_least;
    if (builderProvider && independenceThreshold && riskAtLeast(task.risk, independenceThreshold)) {
      candidates = candidates.filter((harness) => capabilities.harnesses[harness]?.provider !== builderProvider);
    }
    const eligible = candidates;
    if (available) {
      candidates = candidates.filter((harness) => {
        const capability = capabilities.harnesses[harness];
        if (!capability) return false;
        return !requiresWorkstationClient(capability) || available.has(harness);
      });
    }
    // Keep unavailable high-risk roles visible for a manual handoff, never as completed work.
    if (!candidates.length && riskAtLeast(task.risk, 'R3')) candidates = eligible;
    candidates = orderBySpecialization(candidates, capabilities, requestedSpecializations);
    const harness = candidates[0];
    if (!harness) {
      if (roleName === 'mapper') throw new Error(`The mapping trigger fired for this task (${trigger.reasons.join(' ')}) but no eligible harness can staff the mapper: the mapper must run on a different provider than the builder, and no other provider's harness is available. Make another client available, cite a stored Repo Map, or record a mapping waiver with a reason (never available at R3).`);
      throw new Error(`No eligible harness is available for role ${roleName}.`);
    }
    const capability = capabilities.harnesses[harness];
    if (!capability) throw new Error(`Harness ${harness} is not defined.`);
    const nominations = blueprint.candidates.filter((candidate) => candidate.role === roleName && candidate.harness === harness && candidate.provider === capability.provider);
    const manualSpecialist = harness !== 'internal-validator' && nominations.length === 1 ? nominations[0]?.specialist : undefined;
    const dependsOn: string[] = [];
    if (roleName !== 'builder' && builderAssignmentId && !['researcher', 'spec_lead', 'mapper'].includes(roleName)) dependsOn.push(builderAssignmentId);
    if (roleName === 'builder') for (const assignment of assignments.filter((item) => ['researcher', 'spec_lead'].includes(item.role))) dependsOn.push(assignment.id);
    const assignment: AgentAssignment = {
      id: `A-${assignments.length + 1}-${randomUUID().slice(0, 8)}`,
      taskId: task.id,
      agentId: `${roleName}-${harness}`,
      role: roleName,
      stance: role.stance,
      provider: capability.provider,
      harness,
      surface: preferredSurface(capability),
      billingChannel: manualSpecialist ? 'manual' : billingChannelFor(capability),
      authority: authorityFor(role),
      dependsOn,
      ...(manualSpecialist ? { manualSpecialist } : {}),
    };
    assignments.push(assignment);
    if (roleName === 'builder') { builderProvider = capability.provider; builderAssignmentId = assignment.id; }
  }
  if (staffMapper) {
    const mapperIndex = assignments.findIndex((assignment) => assignment.role === 'mapper');
    const builder = assignments.find((assignment) => assignment.role === 'builder');
    if (mapperIndex >= 0 && builder) {
      const [mapperAssignment] = assignments.splice(mapperIndex, 1);
      assignments.splice(assignments.findIndex((assignment) => assignment.role === 'builder'), 0, mapperAssignment!);
      if (!builder.dependsOn.includes(mapperAssignment!.id)) builder.dependsOn = [...builder.dependsOn, mapperAssignment!.id];
    }
  }
  const separation = mapperSeparationProblem(assignments);
  if (separation) throw new Error(separation);
  const inventory = options.inventoryHarnesses ?? available;
  const providers = Object.entries(capabilities.harnesses).map(([harness, capability]) => ({
    harness, provider: capability.provider, surface: preferredSurface(capability),
    localClientRequired: requiresWorkstationClient(capability),
    inventory: !inventory ? 'not_checked' as const : inventory.has(harness) ? 'present' as const : 'absent' as const,
  }));
  let checks: PlanReviewSnapshot['checks'] = { state: 'unavailable', selection: options.gateProfiles?.length ? 'explicit' : 'detected', gates: [] };
  try {
    const planned = planGates(root, options.gateProfiles, undefined, { maxEntries: 2000, maxDepth: 12 });
    if (planned.length <= 256) checks = { ...checks, state: 'recorded', gates: planned.map(({ profile, gate, timeoutMs, missing, executable, prefixArgs }) => ({
      profile, id: gate.id, command: gate.command, args: [...(gate.args ?? [])], configuredBlocking: gate.blocking !== false,
      timeoutMs, missing: [...missing], ...(executable ? { executable } : {}), ...(prefixArgs ? { prefixArgs: [...prefixArgs] } : {}),
    })) };
  } catch { /* An unavailable read-only preview cannot grant or bypass later gate execution. */ }
  const planReview: PlanReviewSnapshot = {
    version: 1, capturedAt: new Date().toISOString(),
    mapping: mappingRecord,
    blueprint: blueprint.status.state === 'validated' && !assignments.some((assignment) => assignment.manualSpecialist)
      ? { ...blueprint.status, reason: `${blueprint.status.reason} No eligible unique manual referral matched this plan; generic role lanes selected.` }
      : blueprint.status,
    specializations: { source: task.specializations?.length ? 'requested' : requestedSpecializations.size ? 'objective_signals' : 'none', values: [...requestedSpecializations] },
    providers, checks,
  };
  return { runId: `CC-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`, task, assignments, planReview };
}

/** A task for the objective without surrounding whitespace. An objective that is empty or only whitespace is refused. */
export function createTask(objective: string, risk: RiskClass, repository?: string, specializations: string[] = []): TaskEnvelope {
  const text = objective.trim();
  if (!text) throw new Error('A task objective must contain text, not only whitespace.');
  return {
    id: `T-${randomUUID()}`,
    objective: text,
    ...(repository ? { repository } : {}),
    acceptanceCriteria: [],
    risk,
    constraints: [],
    ...(specializations.length ? { specializations: [...new Set(specializations)] } : {}),
    createdAt: new Date().toISOString(),
  };
}
