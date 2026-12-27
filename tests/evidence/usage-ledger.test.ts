import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_USAGE_LEDGER_BYTES, RunStore } from '../../packages/evidence/src/index.js';
import { validateContract, type RunManifest, type UsageLedger } from '../../packages/schemas/src/index.js';

function ledger(runId: string): UsageLedger {
  return {
    version: 1, runId, calls: 1,
    entries: [{
      assignmentId: 'A-1', agentId: 'builder-claude', role: 'builder', stance: 'constructive',
      provider: 'anthropic', harness: 'claude', surface: 'cli',
      billing: 'subscription', billingSource: 'client_status_probe',
      calls: 1, startedAt: '2026-12-27T10:00:00.000Z', finishedAt: '2026-12-27T10:00:05.000Z', wallClockMs: 5000,
      callRecords: [{ attempt: 1, startedAt: '2026-12-27T10:00:00.000Z', finishedAt: '2026-12-27T10:00:05.000Z', durationMs: 5000, tokens: { input: 100, output: 40, source: 'claude:result.usage' } }],
      tokens: { input: 100, output: 40, source: 'claude:result.usage' },
    }],
  };
}

describe('stored usage ledger (#342 phase 1)', () => {
  it('stores the ledger owner-only next to the run and reads it back verified against the digest', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-usage-ledger-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      const value = ledger('RUN-1');
      const stored = store.saveUsageLedger(value);

      expect(stored.path).toBe(join(store.root, 'RUN-1', 'usage-ledger.json'));
      expect(stored.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(readFileSync(stored.path, 'utf8')).toContain('"version": 1');
      if (process.platform !== 'win32') expect(statSync(stored.path).mode & 0o777).toBe(0o600);

      // The manifest reference contract accepts the reference the store produced.
      const manifest: RunManifest = { runId: 'RUN-1', task: { id: 'T-1', objective: 'o', acceptanceCriteria: [], risk: 'R0', constraints: [], createdAt: new Date().toISOString() }, assignments: [], results: [], gates: [], usageLedger: { sha256: stored.sha256, entries: 1, calls: 1 } };
      expect(validateContract('RunManifest', manifest)).toMatchObject({ ok: true });
      expect(store.readUsageLedger('RUN-1', stored.sha256)).toEqual(value);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a stored ledger altered after the run, one stored for another run, and an unstored ledger', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-usage-ledger-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      const stored = store.saveUsageLedger(ledger('RUN-1'));

      // Altered after the run: the digest recorded in the manifest no longer matches.
      const path = join(store.root, 'RUN-1', 'usage-ledger.json');
      const altered = JSON.parse(readFileSync(path, 'utf8')) as UsageLedger;
      altered.entries[0]!.wallClockMs += 1;
      writeFileSync(path, `${JSON.stringify(altered, null, 2)}\n`, 'utf8');
      expect(() => store.readUsageLedger('RUN-1', stored.sha256)).toThrow(/does not match the digest/);

      // A ledger stored for another run is not this run's ledger.
      const other = store.saveUsageLedger(ledger('RUN-2'));
      expect(() => store.readUsageLedger('RUN-1', other.sha256)).toThrow(/does not match the digest/);
      expect(() => store.readUsageLedger('RUN-3', stored.sha256)).toThrow(/is not stored/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a ledger it cannot store: a wrong version, a malformed document, or one past the bound', () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-usage-ledger-'));
    try {
      const store = new RunStore(join(root, 'runs'));
      expect(() => store.saveUsageLedger({ ...ledger('RUN-1'), version: 2 as 1 })).toThrow(/Unsupported usage ledger version/);
      expect(() => store.saveUsageLedger({ version: 1, runId: '', calls: 0, entries: [] })).toThrow(/Invalid usage ledger/);
      expect(() => store.saveUsageLedger({ version: 1, runId: 'RUN-1', calls: 0, entries: 'no' as unknown as UsageLedger['entries'] })).toThrow(/Invalid usage ledger/);
      const huge = ledger('RUN-1');
      huge.entries[0]!.note = 'x'.repeat(MAX_USAGE_LEDGER_BYTES);
      expect(() => store.saveUsageLedger(huge)).toThrow(/exceeds/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});