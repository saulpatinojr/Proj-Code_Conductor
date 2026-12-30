import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RunStore } from '@code-conductor/evidence';
import type { RiskClass, RunManifest, SecondOpinionNote } from '@code-conductor/schemas';

/**
 * The second-opinion effectiveness readout (#365 phase 2): the cross-run
 * answer to the question the Second Opinion Notes exist to answer — does the
 * second opinion actually unstick runs, or is it ceremony? Computed purely
 * from the notes a store holds, at their latest versions, joined with each
 * run's manifest for its risk class. Notes still open (no decision or outcome
 * recorded) are counted as open and kept out of the followed/declined matrix:
 * a note nobody acted on says nothing about whether acting works.
 *
 * The readout reports what the notes record. On a store of scripted fixture
 * runs it reports fixture data, labelled as such by the caller; any success
 * bar — for the seat, a provider, or the mechanic — is the owner's to set.
 */
export interface SecondOpinionEffectivenessReadout {
  version: 1;
  /** Distinct runs that produced at least one note in this store. */
  runsWithNotes: number;
  notes: { total: number; open: number; completed: number };
  decisions: { followed: number; declined: number; unstated: number };
  outcomes: { cleared: number; notCleared: number; unrecorded: number };
  /** The followed/declined × cleared matrix, over notes that record both. */
  matrix: { followedCleared: number; followedNotCleared: number; declinedCleared: number; declinedNotCleared: number };
  byProvider: Array<{ provider: string; harness: string; notes: number; followed: number; declined: number; cleared: number; notCleared: number }>;
  byRisk: Array<{ risk: RiskClass | 'unknown'; notes: number; cleared: number; notCleared: number }>;
  note: string;
}

function latestNotes(store: RunStore): SecondOpinionNote[] {
  let ids: string[];
  try { ids = readdirSync(join(store.root, '.second-opinions'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { return []; }
  const notes: SecondOpinionNote[] = [];
  for (const id of ids) {
    try { notes.push(store.readSecondOpinionNote(id)); } catch { /* An unreadable note is not counted as evidence either way. */ }
  }
  return notes;
}

function riskOf(store: RunStore, runId: string): RiskClass | 'unknown' {
  try {
    const manifest = store.readManifest(runId) as RunManifest;
    return manifest.task?.risk ?? 'unknown';
  } catch { return 'unknown'; }
}

export function summarizeSecondOpinionEffectiveness(store: RunStore): SecondOpinionEffectivenessReadout {
  const notes = latestNotes(store);
  const readout: SecondOpinionEffectivenessReadout = {
    version: 1,
    runsWithNotes: new Set(notes.map((note) => note.runId)).size,
    notes: { total: notes.length, open: 0, completed: 0 },
    decisions: { followed: 0, declined: 0, unstated: 0 },
    outcomes: { cleared: 0, notCleared: 0, unrecorded: 0 },
    matrix: { followedCleared: 0, followedNotCleared: 0, declinedCleared: 0, declinedNotCleared: 0 },
    byProvider: [],
    byRisk: [],
    note: 'Computed from the stored Second Opinion Notes at their latest versions. Open notes (no decision or outcome yet) are counted separately and excluded from the matrix. The readout reports what the notes record; any success bar is the owner\'s to set.',
  };
  const providers = new Map<string, SecondOpinionEffectivenessReadout['byProvider'][number]>();
  const risks = new Map<string, SecondOpinionEffectivenessReadout['byRisk'][number]>();
  for (const note of notes) {
    const completed = note.decision !== undefined || note.outcome !== undefined;
    if (completed) readout.notes.completed += 1; else readout.notes.open += 1;
    if (note.decision?.followed === true) readout.decisions.followed += 1;
    else if (note.decision?.followed === false) readout.decisions.declined += 1;
    else readout.decisions.unstated += 1;
    if (note.outcome?.cleared === true) readout.outcomes.cleared += 1;
    else if (note.outcome?.cleared === false) readout.outcomes.notCleared += 1;
    else readout.outcomes.unrecorded += 1;
    if (note.decision && note.outcome) {
      if (note.decision.followed && note.outcome.cleared) readout.matrix.followedCleared += 1;
      else if (note.decision.followed) readout.matrix.followedNotCleared += 1;
      else if (note.outcome.cleared) readout.matrix.declinedCleared += 1;
      else readout.matrix.declinedNotCleared += 1;
    }
    const providerKey = `${note.provider.provider}/${note.provider.harness}`;
    const provider = providers.get(providerKey) ?? { provider: note.provider.provider, harness: note.provider.harness, notes: 0, followed: 0, declined: 0, cleared: 0, notCleared: 0 };
    provider.notes += 1;
    if (note.decision?.followed === true) provider.followed += 1;
    if (note.decision?.followed === false) provider.declined += 1;
    if (note.outcome?.cleared === true) provider.cleared += 1;
    if (note.outcome?.cleared === false) provider.notCleared += 1;
    providers.set(providerKey, provider);
    const risk = riskOf(store, note.runId);
    const riskBucket = risks.get(risk) ?? { risk, notes: 0, cleared: 0, notCleared: 0 };
    riskBucket.notes += 1;
    if (note.outcome?.cleared === true) riskBucket.cleared += 1;
    if (note.outcome?.cleared === false) riskBucket.notCleared += 1;
    risks.set(risk, riskBucket);
  }
  readout.byProvider = [...providers.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.harness.localeCompare(b.harness));
  readout.byRisk = [...risks.values()].sort((a, b) => a.risk.localeCompare(b.risk));
  return readout;
}
