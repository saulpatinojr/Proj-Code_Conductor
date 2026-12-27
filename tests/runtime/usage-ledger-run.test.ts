import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessAdapter } from '../../packages/adapters/src/index.js';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, executeTask } from '../../packages/runtime/src/index.js';
import type { Approver } from '../../packages/policy/src/index.js';
import { FakeAdapter, SandboxWorktrees } from './fixtures.js';

// The run-level side of the usage ledger (#342 phase 1, milestone 1): a run writes its ledger
// with the evidence, digest-bound to the manifest, with a billing type on every entry and
// time-only calls, because the fake client's machine-readable output carries no token figures.

const approveAll: Approver = { decide: async () => ({ approved: true, approver: 'test' }) };

describe('run usage ledger (#342 phase 1)', () => {
  it('writes the run ledger with the evidence, bound to the manifest by digest', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-usage-run-'));
    try {
      const adapters = new Map<string, HarnessAdapter>([['codex', new FakeAdapter('codex', 'openai')], ['claude', new FakeAdapter('claude', 'anthropic')]]);
      const store = new RunStore(temp);
      const outcome = await executeTask(resolve('.'), createTask('fake ledger run', 'R1', resolve('.')), {
        execute: true, adapters, store, worktrees: new SandboxWorktrees(temp),
        gateExecutor: () => ({ status: 0, stdout: 'ok', stderr: '' }), isHarnessTrusted: () => true, approver: approveAll,
      });

      // The manifest carries the reference; the stored ledger reads back verified against it.
      const reference = outcome.manifest.usageLedger;
      expect(reference).toBeDefined();
      const ledger = store.readUsageLedger(outcome.plan.runId, reference!.sha256);
      expect(ledger.version).toBe(1);
      expect(ledger.runId).toBe(outcome.plan.runId);
      expect(ledger.entries).toHaveLength(reference!.entries);
      expect(ledger.calls).toBe(reference!.calls);
      expect(ledger.calls).toBe(ledger.entries.reduce((sum, entry) => sum + entry.calls, 0));

      for (const entry of ledger.entries) {
        // Every entry carries a billing class; the fake harness has no status probe, so the
        // assignment's configured channel establishes it.
        expect(['subscription', 'api', 'local', 'unknown']).toContain(entry.billing);
        expect(entry.billingSource).toBe('assignment');
        expect(entry.callRecords).toHaveLength(entry.calls);
        for (const call of entry.callRecords) {
          // The fake client's CC_RESULT_JSON output carries no tokens: every call is time-only.
          expect(call.tokens).toBeUndefined();
          expect(call.tokensUnavailable).toBeTruthy();
          expect(call.durationMs).toBeGreaterThanOrEqual(0);
        }
        expect(entry).not.toHaveProperty('tokens');
      }

      // The run journal names the recorded ledger.
      const journal = readFileSync(join(temp, outcome.plan.runId, 'events.jsonl'), 'utf8');
      expect(journal).toContain('usage_ledger.recorded');
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});