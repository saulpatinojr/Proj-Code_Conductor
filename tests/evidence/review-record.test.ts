import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_REVIEW_RECORD_BYTES, RunStore, reviewRecordStaleness } from '../../packages/evidence/src/index.js';
import { validateContract, type ReviewRecord } from '../../packages/schemas/src/index.js';

// The Review Record artifact (#351 phase 1): a versioned, digest-bound record of a
// review of an exact change set at a stated scope, whose findings carry classes the
// implementer cannot quietly change.

function reviewRecord(recordVersion = 1): ReviewRecord {
  return {
    version: 1, recordId: 'RR-20261228-demo', recordVersion,
    scope: 'run', runId: 'RUN-1', round: 1,
    changeSet: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
    reviewer: { agentId: 'reviewer-claude', role: 'run_reviewer', harness: 'claude', provider: 'anthropic' },
    independence: { statement: 'The reviewer did not implement, map, or task-review in this run; it was reserved at planning.' },
    checkInputs: [{ kind: 'ci', summary: 'All 13 check runs green on the integrated change set' }],
    findings: [
      { id: 'F-1', class: 'blocking', summary: 'The seam between the two tasks drops a field', raisedBy: 'reviewer-claude', disposition: 'open' },
      { id: 'F-2', class: 'informational', summary: 'Naming is inconsistent across the seam', raisedBy: 'reviewer-claude', disposition: 'accepted' },
    ],
    createdAt: '2026-12-28T10:00:00.000Z',
  };
}

describe('Review Record contract (#351 phase 1)', () => {
  it('accepts a well-formed record and rejects bad scopes, classes, and identities', () => {
    expect(validateContract('ReviewRecord', reviewRecord())).toMatchObject({ ok: true });

    const badScope = reviewRecord() as unknown as { scope: string };
    badScope.scope = 'branch';
    expect(validateContract('ReviewRecord', badScope).ok).toBe(false);

    const badClass = reviewRecord() as unknown as { findings: Array<{ class: string }> };
    badClass.findings[0]!.class = 'severe';
    expect(validateContract('ReviewRecord', badClass).ok).toBe(false);

    const badId = reviewRecord() as unknown as { recordId: string };
    badId.recordId = 'XX-1';
    expect(validateContract('ReviewRecord', badId).ok).toBe(false);
  });
});

describe('Review Record storage (#351 phase 1)', () => {
  it('stores a record owner-only and reads it back verified against its digest', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-record-'));
    try {
      const store = new RunStore(temp);
      const stored = store.saveReviewRecord(reviewRecord());
      expect(statSync(stored.path).mode & 0o777).toBe(0o600);
      expect(store.readReviewRecord('RR-20261228-demo', { sha256: stored.sha256 })).toEqual(reviewRecord());
      expect(store.readReviewRecord('RR-20261228-demo')).toEqual(reviewRecord());
      expect(() => store.readReviewRecord('RR-20261228-demo', { sha256: 'f'.repeat(64) })).toThrow(/does not match the digest/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses to overwrite a stored version, and reads versions independently', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-record-'));
    try {
      const store = new RunStore(temp);
      store.saveReviewRecord(reviewRecord(1));
      expect(() => store.saveReviewRecord(reviewRecord(1))).toThrow(/never overwritten/);
      const v2 = reviewRecord(2);
      v2.findings[0]!.disposition = 'fixed';
      store.saveReviewRecord(v2);
      expect(store.listReviewRecordVersions('RR-20261228-demo')).toEqual([1, 2]);
      expect(store.readReviewRecord('RR-20261228-demo', { recordVersion: 1 }).findings[0]?.disposition).toBe('open');
      expect(store.readReviewRecord('RR-20261228-demo').findings[0]?.disposition).toBe('fixed');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses a record whose stored bytes were tampered with', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-record-'));
    try {
      const store = new RunStore(temp);
      const stored = store.saveReviewRecord(reviewRecord());
      const text = readFileSync(stored.path, 'utf8').replace('drops a field', 'drops nothing');
      writeFileSync(stored.path, text);
      expect(() => store.readReviewRecord('RR-20261228-demo', { sha256: stored.sha256 })).toThrow(/does not match the digest/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses a record over the size bound', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-record-'));
    try {
      const store = new RunStore(temp);
      const big = reviewRecord();
      big.independence.statement = 'x'.repeat(MAX_REVIEW_RECORD_BYTES);
      expect(() => store.saveReviewRecord(big)).toThrow(/exceeds/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses scope records that do not name their scope identity', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-record-'));
    try {
      const store = new RunStore(temp);
      const runless = reviewRecord();
      delete runless.runId;
      expect(() => store.saveReviewRecord(runless)).toThrow(/names no run/);
      const taskRecord = reviewRecord();
      taskRecord.scope = 'task';
      delete taskRecord.runId;
      expect(() => store.saveReviewRecord(taskRecord)).toThrow(/names no task/);
      taskRecord.taskId = 'T-1';
      expect(() => store.saveReviewRecord(taskRecord)).not.toThrow();
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});

describe('Review Record classification guards (#351 phase 1)', () => {
  it('refuses duplicate finding ids and a waived finding with no waiver', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-record-'));
    try {
      const store = new RunStore(temp);
      const dup = reviewRecord();
      dup.findings.push({ ...dup.findings[0]! });
      expect(() => store.saveReviewRecord(dup)).toThrow(/two findings with id F-1/);
      const waived = reviewRecord();
      waived.findings[0]!.disposition = 'waived';
      expect(() => store.saveReviewRecord(waived)).toThrow(/carries no waiver/);
      waived.findings[0]!.waiver = { reason: 'The seam is scheduled for removal next release', by: 'Saul' };
      expect(() => store.saveReviewRecord(waived)).not.toThrow();
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses a down-classification out of blocking without a waiver, and accepts it with one', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-record-'));
    try {
      const store = new RunStore(temp);
      const down = reviewRecord();
      down.findings[0]!.class = 'non-blocking';
      down.findings[0]!.classHistory = [{ from: 'blocking', to: 'non-blocking', by: 'Saul', reason: 'Impact is smaller than first read' }];
      expect(() => store.saveReviewRecord(down)).toThrow(/waiver-level authority/);
      down.findings[0]!.waiver = { reason: 'Accepted with the down-classification', by: 'Saul' };
      expect(() => store.saveReviewRecord(down)).not.toThrow();
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses a broken or unfinished class history', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-record-'));
    try {
      const store = new RunStore(temp);
      const broken = reviewRecord();
      broken.findings[0]!.class = 'informational';
      broken.findings[0]!.classHistory = [
        { from: 'blocking', to: 'non-blocking', by: 'Saul', reason: 'First look' },
        { from: 'blocking', to: 'informational', by: 'Saul', reason: 'Second look' },
      ];
      broken.findings[0]!.waiver = { reason: 'Accepted', by: 'Saul' };
      expect(() => store.saveReviewRecord(broken)).toThrow(/broken class history/);
      const unfinished = reviewRecord();
      unfinished.findings[0]!.classHistory = [{ from: 'blocking', to: 'non-blocking', by: 'Saul', reason: 'First look' }];
      unfinished.findings[0]!.waiver = { reason: 'Accepted', by: 'Saul' };
      expect(() => store.saveReviewRecord(unfinished)).toThrow(/ends its class history/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});

describe('Review Record staleness (#351 phase 1)', () => {
  it('is current only for the exact change set it covers', () => {
    const record = reviewRecord();
    expect(reviewRecordStaleness(record, { commit: 'a'.repeat(40), tree: 'b'.repeat(40) })).toEqual({ state: 'current', differs: [] });
    expect(reviewRecordStaleness(record, { commit: 'c'.repeat(40), tree: 'b'.repeat(40) })).toEqual({ state: 'stale', differs: ['commit'] });
    expect(reviewRecordStaleness(record, { commit: 'a'.repeat(40), tree: 'd'.repeat(40) })).toEqual({ state: 'stale', differs: ['tree'] });
    expect(reviewRecordStaleness(record, { commit: 'a'.repeat(40) }).state).toBe('current');
  });

  it('judges a stored record through the store', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-review-record-'));
    try {
      const store = new RunStore(temp);
      store.saveReviewRecord(reviewRecord());
      expect(store.reviewRecordStaleness('RR-20261228-demo', { commit: 'a'.repeat(40), tree: 'b'.repeat(40) }).state).toBe('current');
      expect(store.reviewRecordStaleness('RR-20261228-demo', { commit: 'e'.repeat(40) }).state).toBe('stale');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
