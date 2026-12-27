import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { KiroAcpAdapter } from '../../packages/adapters/src/index.js';
import { RunStore } from '../../packages/evidence/src/index.js';
import { createTask, executeTask } from '../../packages/runtime/src/index.js';
import { providerReadinessProblem } from '../../packages/runtime/src/provider-readiness.js';
import type { AgentAssignment, TaskEnvelope } from '../../packages/schemas/src/index.js';
import { WorkstationStore } from '../../packages/workstation/src/index.js';

const fixture = resolve('tests/fixtures/fake-acp-agent.mjs');

function assignment(): AgentAssignment {
  return {
    id: 'A-KIRO',
    taskId: 'T-KIRO',
    agentId: 'builder-kiro',
    role: 'builder',
    stance: 'constructive',
    provider: 'aws',
    harness: 'kiro',
    surface: 'acp',
    billingChannel: 'subscription',
    authority: ['modify_worktree'],
    dependsOn: [],
  };
}

function task(): TaskEnvelope {
  return {
    id: 'T-KIRO',
    objective: 'Exercise the fake ACP agent',
    repository: resolve('.'),
    acceptanceCriteria: [],
    risk: 'R0',
    constraints: [],
    createdAt: new Date().toISOString(),
  };
}

function adapter(): KiroAcpAdapter {
  return new KiroAcpAdapter({ command: process.execPath, args: [fixture] });
}

function expectNoPrivilegedClientCapabilities(stderr: string): void {
  expect(stderr).toContain('CLIENT_CAPS:');
  expect(stderr).toContain('"readTextFile":false');
  expect(stderr).toContain('"writeTextFile":false');
  expect(stderr).toContain('"terminal":false');
}

describe('Kiro ACP adapter', () => {
  it.each([
    { name: 'missing smoke evidence', recorded: false, installed: '1.0' },
    { name: 'stale smoke evidence', recorded: true, installed: '2.0' },
    { name: 'unknown installed version', recorded: true, installed: undefined },
  ])('blocks execution with $name', async ({ recorded, installed }) => {
    const home = mkdtempSync(join(tmpdir(), 'cc-kiro-trust-'));
    try {
      const store = new WorkstationStore(join(home, 'workstation.json'));
      if (recorded) store.record('kiro', 'modify', '1.0', undefined, 'acp');
      const client = adapter();
      vi.spyOn(client, 'available').mockReturnValue(true);
      vi.spyOn(client, 'version').mockReturnValue(installed);
      const execute = vi.spyOn(client, 'execute');
      const isHarnessTrusted = (harness: string, mode: 'read' | 'modify', surface?: string, version?: string) =>
        store.isTrusted(harness, mode, surface ?? 'cli', version);
      const problem = await providerReadinessProblem(resolve('.'), assignment(), client, isHarnessTrusted);
      expect(problem).toContain('has not passed Code Conductor workstation modify smoke validation');

      const outcome = await executeTask(resolve('.'), createTask('Plan an AWS architecture', 'R3', resolve('.')), {
        execute: true,
        adapters: new Map([['kiro', client]]),
        store: new RunStore(join(home, 'runs')),
        isHarnessTrusted,
      });
      const specLead = outcome.manifest.results.find((result) => result.role === 'spec_lead');
      expect(specLead?.status).toBe('blocked');
      expect(specLead?.blockers[0]).toContain('no verified native execution boundary');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('initializes, creates a session, sends a prompt, and collects streamed assistant text', async () => {
    const outcome = await adapter().execute({ task: task(), assignment: assignment(), cwd: resolve('.'), timeoutMs: 5000, prompt: 'NORMAL' });

    expect(outcome.surface).toBe('acp');
    expect(outcome.timedOut).toBe(false);
    expect(outcome.stdout).toContain('Fake ACP response.');
    expect(outcome.stdout).toContain('CC_RESULT_JSON:');
    expectNoPrivilegedClientCapabilities(outcome.stderr);
  });

  it('advertises filesystem/terminal capabilities as unavailable and cancels permission requests by default', async () => {
    const outcome = await adapter().execute({ task: task(), assignment: assignment(), cwd: resolve('.'), timeoutMs: 5000, prompt: 'REQUEST_PERMISSION' });

    expectNoPrivilegedClientCapabilities(outcome.stderr);
    expect(outcome.stderr).toContain('[ACP permission cancelled]');
    expect(outcome.stderr).toContain('PERMISSION_OUTCOME:cancelled');
    expect(outcome.stdout).toContain('Permission was cancelled.');
    expect(outcome.stdout).toContain('CC_RESULT_JSON:');
  });

  it('sends session/cancel and terminates the child process on timeout', async () => {
    const outcome = await adapter().execute({ task: task(), assignment: assignment(), cwd: resolve('.'), timeoutMs: 250, prompt: 'HANG' });

    expect(outcome.timedOut).toBe(true);
    expect(outcome.stderr).toContain('[ACP cancel requested]');
    expect(outcome.stderr).toContain('Kiro ACP prompt timed out');
  });

  // The protocol's own usage reports (#342 phase 1). The installed kiro-cli 2.36.0 carries the
  // `usage_update` session update and the experimental per-turn Usage schema; whether a session
  // reports them is the protocol's choice, so the adapter captures what arrives and nothing when
  // the protocol reports none.
  it('captures the usage_update session update the protocol reports, exactly as received', async () => {
    const outcome = await adapter().execute({ task: task(), assignment: assignment(), cwd: resolve('.'), timeoutMs: 5000, prompt: 'USAGE_UPDATE_COST' });

    expect(outcome.timedOut).toBe(false);
    expect(outcome.acpUsage).toEqual({ contextUsed: 1234, contextSize: 200000, cost: { amount: 0.25, currency: 'USD' } });
  });

  it('captures a usage report without a cost figure, and none at all when the protocol reports no usage', async () => {
    const withoutCost = await adapter().execute({ task: task(), assignment: assignment(), cwd: resolve('.'), timeoutMs: 5000, prompt: 'USAGE_UPDATE' });
    expect(withoutCost.acpUsage).toEqual({ contextUsed: 99, contextSize: 1000 });

    const normal = await adapter().execute({ task: task(), assignment: assignment(), cwd: resolve('.'), timeoutMs: 5000, prompt: 'NORMAL' });
    expect(normal.acpUsage).toBeUndefined();
  });
});
