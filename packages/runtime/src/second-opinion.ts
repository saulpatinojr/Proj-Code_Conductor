import type { HarnessAdapter } from '@code-conductor/adapters';
import { failureLogEntry, failureSignatureKey, failureTriggerStates, signatureFromBlocker, signatureFromGateFailure, type RunStore } from '@code-conductor/evidence';
import type { AgentAssignment, AgentResult, GateResult, RunManifest, SecondOpinionNote, TaskEnvelope } from '@code-conductor/schemas';
import type { TaskPlan } from './planner.js';

/**
 * The stuck trigger (#357 phase 3): the same error twice pulls in an outside
 * second opinion. Failures are recorded as occurrences while the run executes
 * (each failed attempt of an assignment, each failed gate); when the run's work
 * is done, every signature the trigger is due on is judged here — the seat is a
 * provider that held no other seat in this run, it works read-only from the
 * error slice, and its diagnosis is stored as a Second Opinion Note bound to
 * the manifest. The trigger fires once per distinct error per run: a signature
 * that already has a note and occurs again escalates to a human instead, as
 * does a firing with no unused provider available — an involved provider is
 * never reused under the second-opinion label.
 *
 * Closing the loop (#365 phase 1): when the caller supplies `actOnOpinion`,
 * a firing does not end at the stored note. The failed assignment is re-run
 * once with the opinion in its prompt; the re-run's result replaces the failed
 * result in the manifest, its stated decision (followed, or not followed with
 * the written reason) and the judged outcome (whether the repeated error
 * cleared) are recorded on the note's next version through the store's
 * completion API, and a signature that recurs anyway escalates to a human.
 * Without the callback, a firing ends at the stored note, as before.
 */

/** Record one settled assignment's failures as occurrences: its failed first attempt (when it was retried) and its final result. */
export function recordAssignmentFailures(store: RunStore, runId: string, assignment: AgentAssignment, attempts: readonly AgentResult[], at: string): void {
  attempts.forEach((result, index) => {
    if (result.status !== 'failed' && result.status !== 'blocked') return;
    const seen = new Set<string>();
    for (const blocker of result.blockers) {
      const signature = signatureFromBlocker(assignment.agentId, blocker);
      const key = failureSignatureKey(signature);
      if (seen.has(key)) continue;
      seen.add(key);
      store.appendFailureEntry(runId, failureLogEntry({
        kind: 'occurrence', signature, at,
        attempt: `${assignment.agentId} attempt ${index + 1} ended ${result.status}: ${blocker}`,
        ...(index > 0 ? { changedSincePrevious: 'the automatic retry of the same assignment' } : {}),
      }));
    }
  });
}

/** Record the run's failed deterministic gates as occurrences, under the gate's own name. */
export function recordGateFailures(store: RunStore, runId: string, gates: readonly GateResult[], at: string): void {
  for (const gate of gates) {
    if (gate.status !== 'failed') continue;
    const signature = signatureFromGateFailure(gate.gate, gate.summary ?? `gate ${gate.gate} failed`);
    store.appendFailureEntry(runId, failureLogEntry({ kind: 'occurrence', signature, at, attempt: `gate ${gate.gate} failed: ${gate.summary ?? 'no summary recorded'}` }));
  }
}

/** The seat's preference order, mirroring the second_opinion role in config/roles.yaml. */
export const SECOND_OPINION_PREFERENCE = ['kiro', 'copilot', 'claude', 'codex', 'antigravity'] as const;

/** Choose the outside provider for a firing: the first preferred harness whose provider held no seat in this run. */
export function chooseSecondOpinionProvider(plan: TaskPlan, adapters: ReadonlyMap<string, HarnessAdapter>): { harness: string; provider: string; adapter: HarnessAdapter } | undefined {
  const usedProviders = new Set(plan.assignments.map((assignment) => assignment.provider));
  for (const harness of SECOND_OPINION_PREFERENCE) {
    const adapter = adapters.get(harness);
    if (adapter && adapter.available() && !usedProviders.has(adapter.provider)) return { harness, provider: adapter.provider, adapter };
  }
  return undefined;
}

/** The error slice the seat is given (ruling 4c): the signature, both occurrences, and what changed between them — never the full run history. */
export function secondOpinionSlice(note: { signature: SecondOpinionNote['signature']; kind: SecondOpinionNote['kind']; occurrences: SecondOpinionNote['occurrences'] }): string {
  return [
    'Second opinion requested: the same error has occurred twice in this run.',
    `Error: operation ${note.signature.operation}; class ${note.signature.errorClass}; message ${note.signature.message}${note.signature.cause ? `; apparent cause ${note.signature.cause}` : ''}.`,
    `Pattern: ${note.kind === 'regressed' ? 'the failure was confirmed resolved and later regressed' : 'the failure ran uninterrupted across the attempts'}.`,
    ...note.occurrences.map((occurrence, index) => `Occurrence ${index + 1} at ${occurrence.at}: ${occurrence.attempt}${occurrence.changedSincePrevious ? ` Changed since the previous occurrence: ${occurrence.changedSincePrevious}.` : ''}`),
    'Diagnose why the same error happened twice and recommend the one next move. Work only from this slice; state what you could not verify from it.',
  ].join('\n');
}

export interface SecondOpinionSummary { fired: string[]; escalated: string[]; notFired: string[]; acted: string[] }

/** Starts the seat for one firing, through the caller's approval-bound path; returns the seat's parsed result. */
export type StartSecondOpinionSeat = (assignment: AgentAssignment, slice: string) => Promise<AgentResult>;

/**
 * Re-runs the failed assignment once with the opinion in its prompt (#365
 * phase 1), through the caller's approval-bound path; returns the re-run's
 * parsed result, or undefined when the re-run could not be started at all.
 * A blocked result means the re-run never executed (for example its start was
 * not approved) — the note then stays open rather than recording an outcome
 * for work that did not happen.
 */
export type ActOnSecondOpinion = (assignment: AgentAssignment, note: SecondOpinionNote) => Promise<AgentResult | undefined>;

export async function runSecondOpinions(input: {
  task: TaskEnvelope;
  plan: TaskPlan;
  manifest: RunManifest;
  store: RunStore;
  adapters: ReadonlyMap<string, HarnessAdapter>;
  startSeat: StartSecondOpinionSeat;
  actOnOpinion?: ActOnSecondOpinion;
  at?: string;
}): Promise<SecondOpinionSummary> {
  const { task, plan, manifest, store } = input;
  const at = input.at ?? new Date().toISOString();
  const summary: SecondOpinionSummary = { fired: [], escalated: [], notFired: [], acted: [] };
  const journal = (type: string, message: string, data?: Record<string, unknown>) => {
    try { store.appendEvent({ at, runId: plan.runId, type, message, ...(data ? { data } : {}) }); } catch { /* The journal is best-effort here; the note is the record. */ }
  };
  const states = failureTriggerStates(store.readFailureEntries(plan.runId)).filter((state) => state.triggerDue);
  if (!states.length) return summary;
  const alreadyFired = new Set<string>();
  for (const reference of manifest.secondOpinions ?? []) {
    try { alreadyFired.add(store.readSecondOpinionNote(reference.noteId, { noteVersion: reference.noteVersion, sha256: reference.sha256 }).signatureKey); } catch { /* An unreadable note cannot prove a firing; treat the signature as unfired. */ }
  }
  for (const state of states) {
    if (task.risk === 'R0') {
      journal('second_opinion.skipped', `Stuck trigger does not fire at R0; the repeated error (${state.signature.operation}) is a human glance, not a council seat.`, { signatureKey: state.signatureKey });
      summary.notFired.push(state.signatureKey);
      continue;
    }
    if (alreadyFired.has(state.signatureKey)) {
      journal('second_opinion.escalated', `The error ${state.signature.operation} occurred again after a second opinion was already sought in this run; repeated firings escalate to a human instead of looping opinions.`, { signatureKey: state.signatureKey });
      summary.escalated.push(state.signatureKey);
      continue;
    }
    // The explicit condition: the opinion is invoked only when its answer could
    // change the next action. A validator's failure is a deterministic gate
    // outcome — the next action is already fixed (make the gate pass) — so the
    // seat does not fire for it, and the reason is recorded.
    const failing = plan.assignments.find((assignment) => assignment.agentId === state.signature.operation);
    if (!failing || failing.role === 'validator') {
      const reason = failing ? 'the failure is a deterministic gate outcome; the next action is already fixed, so an opinion could not change it' : 'the failing seat is not part of this run\'s plan, so no next action in this run could change';
      journal('second_opinion.not_fired', `Stuck trigger did not fire for ${state.signature.operation}: ${reason}.`, { signatureKey: state.signatureKey });
      summary.notFired.push(state.signatureKey);
      continue;
    }
    const choice = chooseSecondOpinionProvider(plan, input.adapters);
    if (!choice) {
      journal('second_opinion.escalated', `No provider unused in this run is available for a second opinion on ${state.signature.operation}; escalating to a human instead of reusing an involved provider.`, { signatureKey: state.signatureKey });
      summary.escalated.push(state.signatureKey);
      continue;
    }
    const seat: AgentAssignment = {
      id: `SO-A-${state.signatureKey.slice(0, 8)}`, taskId: task.id, agentId: `second_opinion-${choice.harness}`, role: 'second_opinion', stance: 'critical',
      provider: choice.provider, harness: choice.harness, surface: choice.adapter.executionSurface, billingChannel: 'subscription',
      authority: ['observe', 'review'], dependsOn: [],
    };
    const occurrences = state.occurrences.map((entry) => ({ at: entry.at, attempt: entry.attempt ?? 'attempt not recorded', ...(entry.changedSincePrevious ? { changedSincePrevious: entry.changedSincePrevious } : {}) }));
    const slice = secondOpinionSlice({ signature: state.signature, kind: state.kind ?? 'uninterrupted', occurrences });
    const result = await input.startSeat(seat, slice);
    if (!result.secondOpinion || result.status === 'failed' || result.status === 'blocked') {
      journal('second_opinion.failed', `The second-opinion seat (${choice.provider}/${choice.harness}) returned no usable opinion for ${state.signature.operation}; no note was stored.`, { signatureKey: state.signatureKey });
      summary.notFired.push(state.signatureKey);
      continue;
    }
    manifest.assignments = [...manifest.assignments, seat];
    manifest.results = [...manifest.results, result];
    const note: SecondOpinionNote = {
      version: 1,
      noteId: `SO-${plan.runId.replace(/[^A-Za-z0-9-]/g, '').slice(-10)}-${state.signatureKey.slice(0, 10)}`,
      noteVersion: 1,
      scope: 'task', runId: plan.runId, taskId: task.id,
      signature: state.signature, signatureKey: state.signatureKey,
      occurrences, kind: state.kind ?? 'uninterrupted',
      condition: `The failing seat (${failing.agentId}) still has actionable work in this run, and a different diagnosis would change what it writes next; the run is not abandoning the approach.`,
      provider: { agentId: seat.agentId, role: 'second_opinion', harness: choice.harness, provider: choice.provider },
      independence: { statement: `${choice.provider} held no other seat in this run; this opinion is its first involvement.` },
      contextGiven: { scope: 'slice', summary: 'The error signature, both occurrences with what changed between them, and the failure pattern; no run history was sent.' },
      diagnosis: result.secondOpinion.diagnosis,
      recommendation: result.secondOpinion.recommendation,
      createdAt: at,
    };
    try {
      const stored = store.saveSecondOpinionNote(note);
      manifest.secondOpinions = [...(manifest.secondOpinions ?? []), { noteId: note.noteId, noteVersion: note.noteVersion, scope: note.scope, sha256: stored.sha256 }];
      journal('second_opinion.recorded', `Second opinion on ${state.signature.operation} recorded from ${choice.provider}/${choice.harness}: ${result.secondOpinion.recommendation}`, { signatureKey: state.signatureKey, noteId: note.noteId });
      summary.fired.push(state.signatureKey);
      // Closing the loop (#365 phase 1): re-run the failed assignment once
      // with the opinion in its prompt, then record the implementer's
      // decision and the outcome on the note's next version. A failure to act
      // never unmakes the firing — the stored note stands either way.
      if (input.actOnOpinion) {
        try {
          const rerun = await input.actOnOpinion(failing, note);
          if (rerun && rerun.status !== 'blocked') {
            const index = manifest.results.map((entry) => entry.assignmentId).lastIndexOf(failing.id);
            if (index >= 0) manifest.results[index] = rerun;
            else manifest.results = [...manifest.results, rerun];
            let cleared = true;
            const seen = new Set<string>();
            for (const blocker of rerun.blockers) {
              const signature = signatureFromBlocker(failing.agentId, blocker);
              const key = failureSignatureKey(signature);
              if (key === state.signatureKey) cleared = false;
              if (rerun.status !== 'failed') continue;
              if (seen.has(key)) continue;
              seen.add(key);
              store.appendFailureEntry(plan.runId, failureLogEntry({
                kind: 'occurrence', signature, at,
                attempt: `opinion-driven re-run of ${failing.agentId} ended ${rerun.status}: ${blocker}`,
                changedSincePrevious: 'the assignment was re-run with the second opinion in its prompt',
              }));
            }
            const stated = rerun.secondOpinionDecision && rerun.secondOpinionDecision.noteId === note.noteId ? rerun.secondOpinionDecision : undefined;
            if (!stated) journal('second_opinion.decision_missing', `The opinion-driven re-run of ${failing.agentId} stated no decision on ${note.noteId}; the note records the outcome only.`, { signatureKey: state.signatureKey, noteId: note.noteId });
            const completed = store.completeSecondOpinionNote(note.noteId, {
              ...(stated ? { decision: { followed: stated.followed, ...(stated.reason ? { reason: stated.reason } : {}) } } : {}),
              outcome: { cleared, note: cleared ? 'The repeated error did not recur in the opinion-driven re-run.' : 'The repeated error recurred in the opinion-driven re-run.' },
            });
            manifest.secondOpinions = (manifest.secondOpinions ?? []).map((reference) => (reference.noteId === note.noteId ? { ...reference, noteVersion: completed.note.noteVersion, sha256: completed.sha256 } : reference));
            journal('second_opinion.acted', `The opinion on ${state.signature.operation} was acted on: ${failing.agentId} re-ran with it, ${stated ? (stated.followed ? 'followed the recommendation' : 'declined it with the reason on the note') : 'stated no decision'}, and the error ${cleared ? 'cleared' : 'recurred'}.`, { signatureKey: state.signatureKey, noteId: note.noteId, followed: stated?.followed, cleared });
            summary.acted.push(state.signatureKey);
            if (!cleared) {
              journal('second_opinion.escalated', `The error ${state.signature.operation} recurred after the opinion-driven re-run; escalating to a human instead of seeking another opinion.`, { signatureKey: state.signatureKey, noteId: note.noteId });
              summary.escalated.push(state.signatureKey);
            }
          } else if (rerun) {
            journal('second_opinion.rerun_blocked', `The opinion-driven re-run of ${failing.agentId} was blocked before it executed; note ${note.noteId} stays open.`, { signatureKey: state.signatureKey, noteId: note.noteId });
          }
        } catch (error) {
          journal('second_opinion.act_failed', `Acting on the second opinion for ${state.signature.operation} failed (${error instanceof Error ? error.message : String(error)}); the stored note stands at version 1.`, { signatureKey: state.signatureKey, noteId: note.noteId });
        }
      }
    } catch (error) {
      journal('second_opinion.failed', `The second opinion on ${state.signature.operation} could not be stored (${error instanceof Error ? error.message : String(error)}).`, { signatureKey: state.signatureKey });
      summary.notFired.push(state.signatureKey);
    }
  }
  return summary;
}
