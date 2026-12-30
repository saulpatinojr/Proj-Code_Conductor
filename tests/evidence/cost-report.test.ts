import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore, buildRunCostReport } from '../../packages/evidence/src/index.js';
import type { ReviewRecord, RunManifest, UsageLedger, UsageLedgerEntry } from '../../packages/schemas/src/index.js';

// The per-run cost report (#368 phase 1): billing honesty is structural —
// subscription seats carry no money, a charge appears only where a metered
// client's protocol reported one, and missing usage is a named gap.

const GENERATED = '2026-12-30T00:00:00.000Z';

function entry(partial: Partial<UsageLedgerEntry> & { assignmentId: string }): UsageLedgerEntry {
  return {
    agentId: partial.assignmentId, role: 'builder', stance: 'constructive', provider: 'openai', harness: 'codex',
    billing: 'subscription', billingSource: 'assignment', calls: 1, startedAt: GENERATED, finishedAt: GENERATED,
    wallClockMs: 1000, callRecords: [], ...partial,
  } as UsageLedgerEntry;
}

function manifestWith(results: RunManifest['results'], secondOpinions = 0): RunManifest {
  return {
    runId: 'CC-test-run', task: { id: 'task-1', objective: 'Test', risk: 'R1' }, assignments: [], results, gates: [],
    ...(secondOpinions ? { secondOpinions: Array.from({ length: secondOpinions }, (_, i) => ({ noteId: `SO-0000000${i}-x`, noteVersion: 2, scope: 'run' as const, sha256: 'a'.repeat(64) })) } : {}),
  } as unknown as RunManifest;
}

const builderResult = [{ assignmentId: 'a-builder', agentId: 'builder-1', status: 'completed' }] as unknown as RunManifest['results'];

describe('buildRunCostReport (#368 phase 1)', () => {
  it('shows a subscription seat as tokens and time only, with no money anywhere', () => {
    const ledger: UsageLedger = { version: 1, runId: 'CC-test-run', calls: 2, entries: [entry({ assignmentId: 'a-builder', calls: 2, wallClockMs: 5000, tokens: { input: 100, output: 40, source: 'client' } })] };
    const report = buildRunCostReport({ manifest: manifestWith(builderResult), ledger, generatedAt: GENERATED });
    expect(report.seats[0]?.reportedCharge).toBeUndefined();
    expect(report.providers).toEqual([{ provider: 'openai', billing: 'subscription', calls: 2, wallClockMs: 5000, tokensIn: 100, tokensOut: 40, tokensPartial: false, reportedCharges: [] }]);
    expect(report.totals).toEqual({ calls: 2, wallClockMs: 5000, tokensIn: 100, tokensOut: 40, partial: false, seatsMissingUsage: [] });
  });

  it('carries a charge only where a metered client protocol reported one', () => {
    const ledger: UsageLedger = { version: 1, runId: 'CC-test-run', calls: 1, entries: [entry({ assignmentId: 'a-builder', billing: 'api', protocolUsage: { cost: { amount: 0.42, currency: 'USD' } } })] };
    const report = buildRunCostReport({ manifest: manifestWith(builderResult), ledger, generatedAt: GENERATED });
    expect(report.seats[0]?.reportedCharge).toEqual({ amount: 0.42, currency: 'USD', basis: expect.stringMatching(/reported by the client protocol/) });
    expect(report.providers[0]?.reportedCharges).toHaveLength(1);
  });

  it('never attaches a protocol charge to a subscription seat', () => {
    const ledger: UsageLedger = { version: 1, runId: 'CC-test-run', calls: 1, entries: [entry({ assignmentId: 'a-builder', billing: 'subscription', protocolUsage: { cost: { amount: 9.99, currency: 'USD' } } })] };
    const report = buildRunCostReport({ manifest: manifestWith(builderResult), ledger, generatedAt: GENERATED });
    expect(report.seats[0]?.reportedCharge).toBeUndefined();
    expect(report.providers[0]?.reportedCharges).toEqual([]);
  });

  it('marks totals partial and names the gap when a seat ran without a ledger entry', () => {
    const results = [
      { assignmentId: 'a-builder', agentId: 'builder-1', status: 'completed' },
      { assignmentId: 'a-reviewer', agentId: 'reviewer-1', status: 'completed' },
    ] as unknown as RunManifest['results'];
    const ledger: UsageLedger = { version: 1, runId: 'CC-test-run', calls: 1, entries: [entry({ assignmentId: 'a-builder' })] };
    const report = buildRunCostReport({ manifest: manifestWith(results), ledger, generatedAt: GENERATED });
    expect(report.totals.partial).toBe(true);
    expect(report.totals.seatsMissingUsage).toEqual(['reviewer-1']);
    // A time-only seat (no tokens reported) is partial too.
    expect(report.seats[0]?.tokensPartial).toBe(true);
  });

  it('counts review rounds and second opinions from the run records', () => {
    const records = [{ round: 1, findings: [] }, { round: 2, findings: [{ disposition: 'waived' }] }] as unknown as ReviewRecord[];
    const report = buildRunCostReport({ manifest: manifestWith([], 2), reviewRecords: records, generatedAt: GENERATED });
    expect(report.reviewRounds).toBe(2);
    expect(report.flags.round2Reviews).toBe(1);
    expect(report.flags.waivedFindings).toBe(1);
    expect(report.secondOpinions).toBe(2);
    expect(report.totals.partial).toBe(false);
  });
});

describe('cost report storage (#368 phase 1)', () => {
  it('stores once, reads back digest-verified, and never overwrites', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-cost-report-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const report = buildRunCostReport({ manifest: manifestWith([]), generatedAt: GENERATED });
      const stored = store.saveCostReport(report);
      expect(store.readCostReport(report.runId, { sha256: stored.sha256 })).toEqual(report);
      expect(() => store.readCostReport(report.runId, { sha256: 'b'.repeat(64) })).toThrow(/does not match the digest/);
      expect(() => store.saveCostReport(report)).toThrow(/already stored/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
