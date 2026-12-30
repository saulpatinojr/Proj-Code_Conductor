import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessAdapter } from '@code-conductor/adapters';
import type { RunStore } from '@code-conductor/evidence';
import type { RiskClass, TaskEnvelope } from '@code-conductor/schemas';
import { executeTask, type ExecuteOptions, type ExecuteOutcome } from './execute.js';

/**
 * The stuck trigger's paired fixture (#357 phase 4): the same scripted failure
 * run through scripted seats, varying only what surrounds the trigger — an
 * outside provider available or not, the error happening twice or once — so the
 * readout shows the trigger's judgement in each case. In the two fired
 * scenarios the run itself continues (#365 phase 1): the failed assignment is
 * re-run with the opinion, and the note's next version — written by the
 * runtime, from the re-run's record — carries the implementer's decision,
 * one following the opinion and one declining it with the written reason the
 * design requires. The readout reports that completed note.
 *
 * These are scripted fixture runs with fake seats, labelled as such in the
 * readout. They demonstrate the trigger's mechanics; they are not evidence
 * about live seats, and any success bar is the owner's to set.
 */
export type SecondOpinionScenario = 'fired-followed' | 'fired-declined' | 'single-failure' | 'no-unused-provider';

export interface SecondOpinionPairFixture {
  task: TaskEnvelope;
}

export interface SecondOpinionScenarioOutcome {
  scenario: SecondOpinionScenario;
  runId: string;
  fired: boolean;
  escalated: boolean;
  noteId?: string;
  provider?: string;
  occurrences: number;
  kind?: 'uninterrupted' | 'regressed';
  /** The fired scenarios only: the note after the implementer's decision and the outcome were recorded on its next version. */
  afterCompletion?: { noteVersion: number; followed: boolean; reason?: string; cleared: boolean };
}

export interface SecondOpinionPairReadout {
  version: 1;
  fixture: { taskId: string; objective: string; risk: RiskClass };
  scenarios: SecondOpinionScenarioOutcome[];
  note: string;
}

const SCENARIOS: SecondOpinionScenario[] = ['fired-followed', 'fired-declined', 'single-failure', 'no-unused-provider'];

function escalated(store: RunStore, runId: string): boolean {
  try { return readFileSync(join(store.runDirectory(runId), 'events.jsonl'), 'utf8').includes('second_opinion.escalated'); } catch { return false; }
}

export async function runSecondOpinionScenarios(
  root: string,
  fixture: SecondOpinionPairFixture,
  options: Omit<ExecuteOptions, 'adapters'> & { store: RunStore; adaptersFor: (scenario: SecondOpinionScenario) => Map<string, HarnessAdapter> },
): Promise<{ readout: SecondOpinionPairReadout; outcomes: Record<SecondOpinionScenario, ExecuteOutcome> }> {
  const outcomes = {} as Record<SecondOpinionScenario, ExecuteOutcome>;
  const summaries: SecondOpinionScenarioOutcome[] = [];
  for (const scenario of SCENARIOS) {
    const outcome = await executeTask(root, { ...fixture.task, id: `${fixture.task.id}-${scenario}` }, {
      ...options,
      adapters: options.adaptersFor(scenario),
    });
    outcomes[scenario] = outcome;
    const reference = outcome.manifest.secondOpinions?.[0];
    const summary: SecondOpinionScenarioOutcome = {
      scenario,
      runId: outcome.plan.runId,
      fired: reference !== undefined,
      escalated: escalated(options.store, outcome.plan.runId),
      occurrences: 0,
    };
    if (reference) {
      const note = options.store.readSecondOpinionNote(reference.noteId, { noteVersion: reference.noteVersion, sha256: reference.sha256 });
      summary.noteId = note.noteId;
      summary.provider = note.provider.provider;
      summary.occurrences = note.occurrences.length;
      summary.kind = note.kind;
      if ((scenario === 'fired-followed' || scenario === 'fired-declined') && note.decision && note.outcome) {
        // The runtime acted on the opinion during the run (#365 phase 1) and
        // completed the note from the re-run's record; report what it wrote.
        summary.afterCompletion = {
          noteVersion: note.noteVersion,
          followed: note.decision.followed,
          ...(note.decision.reason ? { reason: note.decision.reason } : {}),
          cleared: note.outcome.cleared,
        };
      }
    }
    summaries.push(summary);
  }
  const readout: SecondOpinionPairReadout = {
    version: 1,
    fixture: { taskId: fixture.task.id, objective: fixture.task.objective, risk: fixture.task.risk },
    scenarios: summaries,
    note: 'Scripted fixture runs with fake seats: they demonstrate the stuck trigger\'s mechanics (firing on the second occurrence, escalating instead of reusing an involved provider, staying silent on a single failure) and, since #365, the runtime acting on the opinion and recording follow-or-explain on the note. They are not evidence about live seats; any success bar is the owner\'s to set.',
  };
  return { readout, outcomes };
}
