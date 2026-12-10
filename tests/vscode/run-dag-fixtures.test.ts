import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTask, planTask } from '../../packages/runtime/src/index.js';
import type { AgentResult, RunManifest } from '../../packages/schemas/src/index.js';
import { assignmentProgress, displayedDecision } from '../../apps/vscode/src/run-monitor.js';
import { runSummaryMarkdown } from '../../apps/vscode/src/run-summary.js';

// Planner-to-view contract (#140): the cockpit renders the planner's actual assignment
// graph, row for row, and never adds stages the planner did not create.
const root = resolve('.');
const planned = (risk: 'R0' | 'R1' | 'R2' | 'R3', harnesses = ['codex', 'claude', 'kiro']): RunManifest => {
  const plan = planTask(root, createTask('Add a unit test for subtract() in math.test.js', risk, root), { availableHarnesses: new Set(harnesses) });
  return { runId: plan.runId, task: plan.task, assignments: plan.assignments, results: [], gates: [], planReview: plan.planReview } as RunManifest;
};
/** Rows of the summary's dependency table: [assignment, provider/harness/surface, depends on, observed state]. */
const dependencyRows = (text: string): string[][] => {
  const section = text.split('## Execution dependencies and observations')[1]!.split('\n### ')[0]!;
  return section.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| Assignment') && !line.startsWith('|---'))
    .map((line) => line.slice(2, -2).split(' | ')).map((cells) => [cells[0]!, cells[1]!, cells[4]!, cells[5]!]);
};
const unescape = (text: string): string => text.replace(/\\(.)/g, '$1');

describe('planner-to-view DAG fixtures', () => {
  it.each(['R0', 'R1', 'R2', 'R3'] as const)('renders exactly the planned %s assignments and dependency edges', (risk) => {
    const manifest = planned(risk);
    expect(manifest.assignments.length).toBeGreaterThan(0);
    const rows = dependencyRows(runSummaryMarkdown(manifest, []));
    expect(rows.map(([id]) => unescape(id!))).toEqual(manifest.assignments.map((assignment) => assignment.id));
    for (const [index, assignment] of manifest.assignments.entries()) {
      const [, surface, dependsOn, state] = rows[index]!;
      expect(unescape(surface!)).toBe(`${assignment.provider} / ${assignment.harness} / ${assignment.surface ?? 'unknown'}`);
      expect(unescape(dependsOn!)).toBe(assignment.dependsOn.join(', ') || 'none');
      // Nothing ran: roots are planned, and anything with a dependency waits on it.
      expect(state).toBe(assignment.dependsOn.length ? 'waiting' : 'planned');
      for (const dependency of assignment.dependsOn) expect(manifest.assignments.some((item) => item.id === dependency)).toBe(true);
    }
    expect(displayedDecision(manifest)).toBe('planned');
  });

  it('blocks dependents of a cancelled assignment and never shows the run as ready', () => {
    const manifest = planned('R2');
    const first = manifest.assignments.find((assignment) => manifest.assignments.some((other) => other.dependsOn.includes(assignment.id)))!;
    const result: AgentResult = { taskId: manifest.task.id, assignmentId: first.id, agentId: first.agentId, role: first.role, stance: first.stance, provider: first.provider, harness: first.harness, billingChannel: first.billingChannel, status: 'cancelled', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'human_required' };
    const executed = { ...manifest, results: [result], mergeDecision: { decision: 'ready' as const, rationale: 'recorded', evidenceIds: [] } };
    const progress = assignmentProgress(executed, []);
    for (const dependent of executed.assignments.filter((assignment) => assignment.dependsOn.includes(first.id))) expect(progress.get(dependent.id)?.state).toBe('blocked');
    expect(displayedDecision(executed)).not.toBe('ready');
  });
});
