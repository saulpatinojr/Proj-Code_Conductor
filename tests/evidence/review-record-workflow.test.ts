import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REVIEW_ROUND_CAP, RunStore, reviewClosureProblem, reviewRoundProblem, staleReviewRecords, type ReviewAuthorityContext } from '../../packages/evidence/src/index.js';
import type { ReviewRecord } from '../../packages/schemas/src/index.js';

// The fix-or-waive workflow (#351 phase 2): finding updates under authority rules,
// written as new record versions; closure, round-cap, escalation, and staleness
// judgements over the stored records.

const REVIEWER = 'reviewer-claude';
const BUILDER = 'builder-codex';
const HUMAN = 'Saul';

function context(risk: ReviewAuthorityContext['risk'] = 'R1'): ReviewAuthorityContext {
  return { implementerAgentIds: [BUILDER], risk, humanApprover: HUMAN };
}

function record(scope: ReviewRecord['scope'] = 'task', recordId = 'RR-20261228-task'): ReviewRecord {
  return {
    version: 1, recordId, recordVersion: 1,
    scope, runId: 'RUN-1', taskId: scope === 'task' ? 'T-1' : undefined, round: 1,
    changeSet: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
    reviewer: { agentId: REVIEWER, role: 'reviewer', harness: 'claude', provider: 'anthropic' },
    independence: { statement: 'The reviewer did not implement in this run.' },
    checkInputs: [],
    findings: [
      { id: 'F-1', class: 'blocking', summary: 'The seam drops a field', raisedBy: REVIEWER, disposition: 'open' },
      { id: 'F-2', class: 'non-blocking', summary: 'A log line is missing', raisedBy: REVIEWER, disposition: 'open' },
      { id: 'F-3', class: 'informational', summary: 'Naming drift', raisedBy: REVIEWER, disposition: 'open' },
    ],
    createdAt: '2026-12-28T10:00:00.000Z',
  };
}

describe('finding updates (#351 phase 2)', () => {
  it('records a fix as the next version and leaves the cited version untouched', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-workflow-'));
    try {
      const store = new RunStore(temp);
      store.saveReviewRecord(record());
      const updated = store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: REVIEWER, disposition: 'fixed' }, context());
      expect(updated.recordVersion).toBe(2);
      expect(store.readReviewRecord('RR-20261228-task', { recordVersion: 1 }).findings[0]?.disposition).toBe('open');
      expect(store.readReviewRecord('RR-20261228-task').findings[0]?.disposition).toBe('fixed');
      expect(store.readReviewRecord('RR-20261228-task').findings[1]?.disposition).toBe('open');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses any update from an implementer of the reviewed change set', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-workflow-'));
    try {
      const store = new RunStore(temp);
      store.saveReviewRecord(record());
      expect(() => store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: BUILDER, disposition: 'fixed' }, context())).toThrow(/implemented the reviewed change set/);
      expect(() => store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: BUILDER, waiver: { reason: 'Fine' } }, context())).toThrow(/implemented the reviewed change set/);
      expect(store.listReviewRecordVersions('RR-20261228-task')).toEqual([1]);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('waives a finding only with a recorded waiver, under the grantor name', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-workflow-'));
    try {
      const store = new RunStore(temp);
      store.saveReviewRecord(record());
      expect(() => store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: REVIEWER, disposition: 'waived' }, context())).toThrow(/only with a recorded waiver/);
      store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: REVIEWER, disposition: 'waived', waiver: { reason: 'The seam is removed next release' } }, context());
      const finding = store.readReviewRecord('RR-20261228-task').findings[0];
      expect(finding?.disposition).toBe('waived');
      expect(finding?.waiver).toEqual({ reason: 'The seam is removed next release', by: REVIEWER });
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('down-classifies out of blocking only with a waiver in the same update, and records the history', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-workflow-'));
    try {
      const store = new RunStore(temp);
      store.saveReviewRecord(record());
      expect(() => store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: REVIEWER, classChange: { to: 'non-blocking', reason: 'Smaller than first read' } }, context())).toThrow(/requires a waiver in the same update/);
      store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: REVIEWER, classChange: { to: 'non-blocking', reason: 'Smaller than first read' }, waiver: { reason: 'Accepted at the lower class' } }, context());
      const finding = store.readReviewRecord('RR-20261228-task').findings[0];
      expect(finding?.class).toBe('non-blocking');
      expect(finding?.classHistory).toEqual([{ from: 'blocking', to: 'non-blocking', by: REVIEWER, reason: 'Smaller than first read' }]);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses to merely accept a blocking finding, and refuses updates once a finding is closed', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-workflow-'));
    try {
      const store = new RunStore(temp);
      store.saveReviewRecord(record());
      expect(() => store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: REVIEWER, disposition: 'accepted' }, context())).toThrow(/cannot be merely accepted/);
      store.updateReviewFinding('RR-20261228-task', { findingId: 'F-2', actor: REVIEWER, disposition: 'accepted' }, context());
      expect(store.readReviewRecord('RR-20261228-task').findings[1]?.disposition).toBe('accepted');
      expect(() => store.updateReviewFinding('RR-20261228-task', { findingId: 'F-2', actor: REVIEWER, disposition: 'fixed' }, context())).toThrow(/already accepted/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('at R3 reserves waivers and down-classifications to the human approver', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-workflow-'));
    try {
      const store = new RunStore(temp);
      store.saveReviewRecord(record());
      expect(() => store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: REVIEWER, disposition: 'waived', waiver: { reason: 'Risk accepted' } }, context('R3'))).toThrow(/human approver's act/);
      store.updateReviewFinding('RR-20261228-task', { findingId: 'F-1', actor: HUMAN, disposition: 'waived', waiver: { reason: 'Risk accepted by the approver' } }, context('R3'));
      expect(store.readReviewRecord('RR-20261228-task').findings[0]?.waiver?.by).toBe(HUMAN);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});

describe('closure, rounds, escalation, staleness (#351 phase 2)', () => {
  it('names the open blocking or non-blocking finding that blocks closure; informational never blocks', () => {
    expect(reviewClosureProblem(record())).toMatch(/blocking finding F-1/);
    const noBlocking = record();
    noBlocking.findings[0]!.disposition = 'fixed';
    expect(reviewClosureProblem(noBlocking)).toMatch(/non-blocking finding F-2/);
    noBlocking.findings[1]!.disposition = 'accepted';
    expect(reviewClosureProblem(noBlocking)).toBeUndefined();
  });

  it('caps rounds per scope at the cap and points past it to escalation', () => {
    expect(REVIEW_ROUND_CAP).toBe(2);
    expect(reviewRoundProblem(2)).toBeUndefined();
    expect(reviewRoundProblem(3)).toMatch(/escalate the finding to run level/);
  });

  it('escalates a task finding into a run record for the human, leaving the source untouched', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-workflow-'));
    try {
      const store = new RunStore(temp);
      store.saveReviewRecord(record());
      const stored = store.escalateReviewFinding('RR-20261228-task', 'F-1', { escalationRecordId: 'RR-20261228-escalation', runId: 'RUN-1', humanApprover: HUMAN, createdAt: '2026-12-28T11:00:00.000Z' });
      const escalation = store.readReviewRecord('RR-20261228-escalation', { sha256: stored.sha256 });
      expect(escalation.scope).toBe('run');
      expect(escalation.reviewer.agentId).toBe(HUMAN);
      expect(escalation.findings).toHaveLength(1);
      expect(escalation.findings[0]?.id).toBe('F-1');
      expect(escalation.findings[0]?.disposition).toBe('open');
      expect(store.listReviewRecordVersions('RR-20261228-task')).toEqual([1]);
      expect(() => store.escalateReviewFinding('RR-20261228-escalation', 'F-1', { escalationRecordId: 'RR-20261228-again', runId: 'RUN-1', humanApprover: HUMAN, createdAt: '2026-12-28T12:00:00.000Z' })).toThrow(/only task-scoped findings escalate/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('judges staleness per scope, so a task-local fix stales only that task record', () => {
    const taskRecord = record('task', 'RR-20261228-task');
    const runRecord = record('run', 'RR-20261228-run');
    const both = staleReviewRecords([taskRecord, runRecord], { task: { commit: 'c'.repeat(40), tree: 'b'.repeat(40) }, run: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) } });
    expect(both.map((entry) => entry.record.recordId)).toEqual(['RR-20261228-task']);
    const integrated = staleReviewRecords([taskRecord, runRecord], { task: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) }, run: { commit: 'c'.repeat(40), tree: 'b'.repeat(40) } });
    expect(integrated.map((entry) => entry.record.recordId)).toEqual(['RR-20261228-run']);
  });
});
