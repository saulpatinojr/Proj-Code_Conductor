import type { RiskClass } from '@code-conductor/schemas';

/**
 * The mapping trigger (#342 phase 4). Boundary-first: a change that crosses a package
 * or module boundary, a public interface, a schema, a config/policy surface, or a
 * second repository is planned against a Repo Map. The backstop is size: a change
 * touching {@link MAPPING_BACKSTOP_FILES} or more files fires the trigger even when
 * no boundary was declared or detected. Risk scaling: R0 never maps; R1 maps when
 * triggered (a short map is acceptable); R2 maps fully when triggered; R3 maps when
 * triggered and the map becomes part of the human approver's evidence; R4 is advisory
 * only — a map may inform a human decision and creates no automated path.
 */
export type MappingBoundary = 'new_package' | 'public_interface' | 'schema' | 'config_policy' | 'second_repo';

export const MAPPING_BOUNDARIES: readonly MappingBoundary[] = ['new_package', 'public_interface', 'schema', 'config_policy', 'second_repo'];

export const MAPPING_BACKSTOP_FILES = 3;

export interface MappingTriggerDecision {
  state: 'not_required' | 'required' | 'advisory';
  /** True when the trigger fired and the risk class requires a map before implementation. */
  required: boolean;
  reasons: string[];
}

export function evaluateMappingTrigger(input: { risk: RiskClass; boundaries?: readonly string[]; changedFiles?: readonly string[] }): MappingTriggerDecision {
  const boundaries = [...new Set((input.boundaries ?? []).filter((item): item is MappingBoundary => (MAPPING_BOUNDARIES as readonly string[]).includes(item)))];
  const files = [...new Set(input.changedFiles ?? [])];
  const reasons: string[] = boundaries.map((boundary) => `Crosses a boundary: ${boundary}.`);
  if (files.length >= MAPPING_BACKSTOP_FILES) reasons.push(`The change touches ${files.length} files; the backstop is ${MAPPING_BACKSTOP_FILES}.`);
  const triggered = reasons.length > 0;
  if (!triggered || input.risk === 'R0') return { state: 'not_required', required: false, reasons: [] };
  if (input.risk === 'R4') return { state: 'advisory', required: false, reasons };
  return { state: 'required', required: true, reasons };
}

/**
 * Boundary kinds visible in a set of changed paths, for the mid-run trigger. Only
 * surfaces a path alone can prove are reported: the config/policy tree and the schema
 * package or a schema file. A new package or a public interface cannot be told from
 * paths alone; those come from the objective signals or a declared boundary.
 */
export function boundariesForChangedPaths(paths: readonly string[]): MappingBoundary[] {
  const found = new Set<MappingBoundary>();
  for (const path of paths) {
    const normalized = path.replaceAll('\\', '/');
    if (normalized === 'config' || normalized.startsWith('config/')) found.add('config_policy');
    if (normalized.includes('packages/schemas/') || normalized.endsWith('.schema.json') || normalized.includes('/schema/')) found.add('schema');
  }
  return [...found];
}

/**
 * Whether a recorded waiver of the mapping step is acceptable. A waiver needs a reason
 * and a named person, is available only where mapping is required but the stakes allow
 * skipping it (R1, R2), and is never available at R3. Returns the problem, or undefined
 * when the waiver may be recorded.
 */
export function mappingWaiverProblem(risk: RiskClass, waiver: { reason: string; by: string }): string | undefined {
  if (!waiver.reason.trim()) return 'A mapping waiver must record a reason.';
  if (!waiver.by.trim()) return 'A mapping waiver must record who granted it.';
  if (risk === 'R3') return 'The mapping step is not waivable at R3: the map is part of the human approver\'s evidence.';
  if (risk === 'R0') return 'R0 never requires a map, so there is nothing to waive.';
  if (risk === 'R4') return 'R4 mapping is advisory only; there is no automated path to waive.';
  return undefined;
}
