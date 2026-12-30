import type { HarnessAdapter } from '@code-conductor/adapters';
import type { RunStore } from '@code-conductor/evidence';
import type { RiskClass, TaskEnvelope } from '@code-conductor/schemas';
import { executeTask, type ExecuteOptions, type ExecuteOutcome } from './execute.js';

/**
 * The Repo Map surfacing paired fixture (#362 phase 2): the same mapped run
 * twice, varying only whether the dependency the task turns on is present in
 * the map content surfaced to the builder. In the surfaced arm the map names
 * the dependency and its content reaches the builder's prompt, so a builder
 * that works from the content updates it. In the control arm the map exists
 * and the run is mapped — the builder is still told a mapper seat mapped —
 * but the map omits the dependency entry, which is what an unsurfaced map
 * looks like from the builder's seat: it cannot act on content it never sees,
 * the dependency is missed, and the reviewer flags it.
 *
 * The fixture builder's scripted rule keys on the entry's content line in its
 * prompt, never on the existence note, so the contrast isolates the content
 * itself. These are scripted fixture runs with fake seats, labelled as such
 * in the readout; they demonstrate the surfacing mechanics, and any success
 * bar is the owner's to set.
 */
export type MapSurfacingScenario = 'entry-surfaced' | 'entry-absent';

export interface MapSurfacingPairFixture {
  task: TaskEnvelope;
  /** The file a complete change must update, which only the map names as a dependency. */
  dependencyFile: string;
}

export interface MapSurfacingScenarioOutcome {
  scenario: MapSurfacingScenario;
  runId: string;
  /** The stored map bound to the run's manifest, when one was produced. */
  repoMap?: { mapId: string; mapVersion: number };
  changedFiles: string[];
  dependencyUpdated: boolean;
  /** Review-seat findings that name the dependency file as missed. */
  missedDependencyFindings: number;
}

export interface MapSurfacingPairReadout {
  version: 1;
  fixture: { taskId: string; objective: string; risk: RiskClass; dependencyFile: string };
  scenarios: MapSurfacingScenarioOutcome[];
  note: string;
}

const SCENARIOS: MapSurfacingScenario[] = ['entry-surfaced', 'entry-absent'];
const REVIEW_ROLES = new Set(['reviewer', 'challenger', 'security_reviewer']);

function summarize(fixture: MapSurfacingPairFixture, scenario: MapSurfacingScenario, outcome: ExecuteOutcome): MapSurfacingScenarioOutcome {
  const { manifest } = outcome;
  const changedFiles = [...new Set(manifest.results.flatMap((result) => result.changes))].sort();
  const missedDependencyFindings = manifest.results
    .filter((result) => REVIEW_ROLES.has(result.role))
    .flatMap((result) => result.findings)
    .filter((finding) => finding.summary.includes(fixture.dependencyFile)).length;
  return {
    scenario,
    runId: manifest.runId,
    ...(manifest.repoMap ? { repoMap: { mapId: manifest.repoMap.mapId, mapVersion: manifest.repoMap.mapVersion } } : {}),
    changedFiles,
    dependencyUpdated: changedFiles.includes(fixture.dependencyFile),
    missedDependencyFindings,
  };
}

export async function runMapSurfacingScenarios(
  root: string,
  fixture: MapSurfacingPairFixture,
  options: Omit<ExecuteOptions, 'adapters'> & { store: RunStore; adaptersFor: (scenario: MapSurfacingScenario) => Map<string, HarnessAdapter> },
): Promise<{ readout: MapSurfacingPairReadout; outcomes: Record<MapSurfacingScenario, ExecuteOutcome> }> {
  const outcomes = {} as Record<MapSurfacingScenario, ExecuteOutcome>;
  const summaries: MapSurfacingScenarioOutcome[] = [];
  for (const scenario of SCENARIOS) {
    // Two runs of one task id in one repository collide on worktree branch
    // names, so the control arm runs under a suffixed task id; the objective,
    // risk, and criteria are identical.
    const task = scenario === 'entry-surfaced' ? fixture.task : { ...fixture.task, id: `${fixture.task.id}-absent` };
    const outcome = await executeTask(root, task, { ...options, adapters: options.adaptersFor(scenario) });
    outcomes[scenario] = outcome;
    summaries.push(summarize(fixture, scenario, outcome));
  }
  const readout: MapSurfacingPairReadout = {
    version: 1,
    fixture: { taskId: fixture.task.id, objective: fixture.task.objective, risk: fixture.task.risk, dependencyFile: fixture.dependencyFile },
    scenarios: summaries,
    note: 'Scripted fixture runs with fake seats. The builder in this fixture updates the dependency only when the dependency entry\'s content line is in its prompt; the control arm\'s map omits that entry, which is what an unsurfaced map looks like from the builder\'s seat. The readout demonstrates the surfacing mechanics; it is not evidence about live seats, and any success bar is the owner\'s to set.',
  };
  return { readout, outcomes };
}
