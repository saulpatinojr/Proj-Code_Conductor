import { describe, expect, it } from 'vitest';
import type { AgentAssignment } from '../../packages/schemas/src/index.js';
import { buildUsageLedger, callDurationMs, ledgerBillingFor, probeLedgerBilling, TOKENS_NOT_REPORTED, type UsageLedgerCallInput, type UsageLedgerRecordInput } from '../../packages/runtime/src/index.js';
import { FakeAdapter } from './fixtures.js';

// Unit coverage for the run's usage ledger (#342 phase 1, milestone 1): the ledger entry shape,
// the billing class on every entry, and time-only entries from the execution outcomes. The
// stored/digest-verified side is covered by tests/evidence/usage-ledger.test.ts; the run-level
// write is covered by tests/runtime/usage-ledger-run.test.ts.

const assignment = (over: Partial<AgentAssignment> = {}): AgentAssignment => ({
  id: 'A-1', taskId: 'T-1', agentId: 'builder-claude', role: 'builder', stance: 'constructive',
  provider: 'anthropic', harness: 'claude', billingChannel: 'subscription',
  authority: [], dependsOn: [], ...over,
});

const call = (over: Partial<UsageLedgerCallInput> = {}): UsageLedgerCallInput => ({
  attempt: 1, startedAt: '2026-12-27T10:00:00.000Z', finishedAt: '2026-12-27T10:00:05.000Z', ...over,
});

const record = (over: Partial<UsageLedgerRecordInput> = {}): UsageLedgerRecordInput => {
  const chosen = over.assignment ?? assignment();
  return { assignment: chosen, calls: [call()], billing: ledgerBillingFor(chosen), ...over };
};

describe('usage ledger entries (#342 phase 1)', () => {
  it('builds a version-1 ledger for the run, counting every provider call including retries', () => {
    const ledger = buildUsageLedger('RUN-1', [
      record({ calls: [call({ attempt: 1 }), call({ attempt: 2, startedAt: '2026-12-27T10:00:05.000Z', finishedAt: '2026-12-27T10:00:08.000Z' })] }),
      record({ assignment: assignment({ id: 'A-2', agentId: 'reviewer-claude', role: 'reviewer', stance: 'critical' }) }),
    ]);
    expect(ledger.version).toBe(1);
    expect(ledger.runId).toBe('RUN-1');
    expect(ledger.entries).toHaveLength(2);
    expect(ledger.calls).toBe(3);
    const [first, second] = ledger.entries;
    expect(first!.calls).toBe(2);
    expect(first!.callRecords.map((entry) => entry.attempt)).toEqual([1, 2]);
    // Wall-clock time is the sum of the calls' durations, spanning first start to last finish.
    expect(first!.wallClockMs).toBe(8000);
    expect(first!.startedAt).toBe('2026-12-27T10:00:00.000Z');
    expect(first!.finishedAt).toBe('2026-12-27T10:00:08.000Z');
    expect(second!.calls).toBe(1);
    expect(ledger.calls).toBe(ledger.entries.reduce((sum, entry) => sum + entry.calls, 0));
  });

  it('carries a time-only entry when the client emitted no tokens, and never invents a figure', () => {
    const ledger = buildUsageLedger('RUN-1', [record({ calls: [call({ tokensUnavailable: TOKENS_NOT_REPORTED })] })]);
    const entry = ledger.entries[0]!;
    expect(entry).not.toHaveProperty('tokens');
    expect(entry.callRecords[0]!.tokens).toBeUndefined();
    expect(entry.callRecords[0]!.tokensUnavailable).toBe(TOKENS_NOT_REPORTED);
    expect(entry.callRecords[0]!.durationMs).toBe(5000);
    expect(entry.wallClockMs).toBe(5000);
    // A call input without either figure still records the default unavailability reason.
    const defaulted = buildUsageLedger('RUN-1', [record({ calls: [call()] })]).entries[0]!;
    expect(defaulted.callRecords[0]!.tokensUnavailable).toBe(TOKENS_NOT_REPORTED);
  });

  it('puts a billing type and its source on every entry, with the client-status probe first and the assignment standing otherwise', () => {
    // The probe establishes the class where it recognises one, whatever the assignment says.
    expect(ledgerBillingFor(assignment({ billingChannel: 'api' }), { billing: 'subscription' })).toEqual({ billing: 'subscription', billingSource: 'client_status_probe' });
    expect(ledgerBillingFor(assignment({ billingChannel: 'subscription' }), { billing: 'separately_billed' })).toEqual({ billing: 'api', billingSource: 'client_status_probe' });
    // A probe that recognises nothing leaves the assignment's configured channel to stand.
    expect(ledgerBillingFor(assignment({ billingChannel: 'api' }), { billing: 'unknown' })).toEqual({ billing: 'api', billingSource: 'assignment' });
    expect(ledgerBillingFor(assignment({ billingChannel: 'local' }))).toEqual({ billing: 'local', billingSource: 'assignment' });
    // A channel that establishes no class is unknown, and is never counted as subscription.
    expect(ledgerBillingFor(assignment({ billingChannel: 'manual' }))).toEqual({ billing: 'unknown', billingSource: 'assignment' });

    const ledger = buildUsageLedger('RUN-1', [
      record(),
      record({ assignment: assignment({ id: 'A-2', billingChannel: 'api', provider: 'openai', harness: 'codex' }) }),
      record({ assignment: assignment({ id: 'A-3', billingChannel: 'manual', provider: 'local', harness: 'internal-validator' }) }),
    ]);
    expect(ledger.entries).toHaveLength(3);
    for (const entry of ledger.entries) {
      expect(['subscription', 'api', 'local', 'unknown']).toContain(entry.billing);
      expect(['client_status_probe', 'assignment']).toContain(entry.billingSource);
    }
    expect(ledger.entries.map((entry) => entry.billing)).toEqual(['subscription', 'api', 'unknown']);
  });

  it('sums the tokens the calls reported, keeps an estimate labelled, and says so when a report is partial', () => {
    const ledger = buildUsageLedger('RUN-1', [record({
      calls: [
        call({ tokens: { input: 100, output: 40, source: 'claude:result.usage', estimated: true } }),
        call({ attempt: 2, startedAt: '2026-12-27T10:00:05.000Z', finishedAt: '2026-12-27T10:00:09.000Z' }),
      ],
    })]);
    const entry = ledger.entries[0]!;
    expect(entry.tokens).toEqual({ input: 100, output: 40, source: 'claude:result.usage', estimated: true });
    expect(entry.note).toContain('Tokens reported for 1 of 2 calls.');
    // The newest reported source names where the summed figures were read from.
    const newest = buildUsageLedger('RUN-1', [record({
      calls: [
        call({ tokens: { input: 1, output: 1, source: 'first' } }),
        call({ attempt: 2, startedAt: '2026-12-27T10:00:05.000Z', finishedAt: '2026-12-27T10:00:09.000Z', tokens: { input: 2, output: 3, source: 'second' } }),
      ],
    })]).entries[0]!;
    expect(newest.tokens).toEqual({ input: 3, output: 4, source: 'second' });
    expect(newest).not.toHaveProperty('note');
  });

  it('records protocol reports and credit readings as received, keeps the lane note, and drops seats that made no call', () => {
    const ledger = buildUsageLedger('RUN-1', [
      record({
        protocolUsage: { contextUsed: 1234, contextSize: 200000, cost: { amount: 0.25, currency: 'USD' } },
        credits: { session: 2, turn: null, estimated: false, stable: true, observedAt: '2026-12-27T10:00:05.000Z' },
        note: 'Perplexity reports Computer credits, not tokens.',
      }),
      record({ assignment: assignment({ id: 'A-2' }), calls: [] }),
    ]);
    expect(ledger.entries).toHaveLength(1);
    const entry = ledger.entries[0]!;
    expect(entry.protocolUsage).toEqual({ contextUsed: 1234, contextSize: 200000, cost: { amount: 0.25, currency: 'USD' } });
    expect(entry.credits).toEqual({ session: 2, turn: null, estimated: false, stable: true, observedAt: '2026-12-27T10:00:05.000Z' });
    expect(entry.note).toBe('Perplexity reports Computer credits, not tokens.');
    expect(ledger.calls).toBe(1);
  });

  it('measures wall-clock time from the recorded instants and refuses to invent one', () => {
    expect(callDurationMs('2026-12-27T10:00:00.000Z', '2026-12-27T10:00:05.000Z')).toBe(5000);
    expect(callDurationMs('not an instant', '2026-12-27T10:00:05.000Z')).toBe(0);
    expect(callDurationMs('2026-12-27T10:00:05.000Z', '2026-12-27T10:00:00.000Z')).toBe(0);
  });
});

describe('the billing probe (#342 phase 1)', () => {
  class ProbingAdapter extends FakeAdapter {
    constructor(private readonly answer: () => Promise<{ state: 'authenticated'; billing: 'subscription' | 'separately_billed' | 'unknown' }>) { super('claude', 'anthropic'); }
    async authStatus() { return this.answer(); }
  }

  it('takes the billing class the installed client reports, and establishes nothing when the probe is absent or fails', async () => {
    // A harness without the official client's status command establishes nothing.
    await expect(probeLedgerBilling(new FakeAdapter('claude', 'anthropic'))).resolves.toBeUndefined();
    await expect(probeLedgerBilling(new ProbingAdapter(async () => ({ state: 'authenticated', billing: 'subscription' })))).resolves.toEqual({ billing: 'subscription' });
    await expect(probeLedgerBilling(new ProbingAdapter(async () => { throw new Error('client unavailable'); }))).resolves.toBeUndefined();
  });
});