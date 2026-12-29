import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore, failureLogEntry, failureSignature, failureSignatureKey, failureTriggerStates, signatureFromBlocker, signatureFromGateFailure } from '../../packages/evidence/src/index.js';

// Failure signatures and occurrence tracking (#357 phase 1): what makes two
// failures "the same error" for the stuck trigger, and how a run's log answers
// whether the trigger is due — uninterrupted, or regressed after a confirmed fix.

const T = (second: number) => new Date(Date.UTC(2026, 11, 28, 12, 0, second)).toISOString();

describe('failure signatures (ruling 4a)', () => {
  it('match across raw-text noise but never across operation, class, or cause', () => {
    const a = failureSignature({ operation: 'test: orders reader', errorClass: 'AssertionError', message: 'expected  2\n to be 3' });
    const b = failureSignature({ operation: ' test: orders reader ', errorClass: 'AssertionError', message: 'expected 2 to be 3' });
    expect(failureSignatureKey(a)).toBe(failureSignatureKey(b));
    const otherOperation = failureSignature({ operation: 'test: orders writer', errorClass: 'AssertionError', message: 'expected 2 to be 3' });
    const otherClass = failureSignature({ operation: 'test: orders reader', errorClass: 'TypeError', message: 'expected 2 to be 3' });
    const withCause = failureSignature({ operation: 'test: orders reader', errorClass: 'AssertionError', message: 'expected 2 to be 3', cause: 'schema v2 renamed the field' });
    expect(failureSignatureKey(otherOperation)).not.toBe(failureSignatureKey(a));
    expect(failureSignatureKey(otherClass)).not.toBe(failureSignatureKey(a));
    expect(failureSignatureKey(withCause)).not.toBe(failureSignatureKey(a));
  });

  it('builds signatures from blockers and gate failures', () => {
    expect(signatureFromBlocker('builder-codex', 'tests failed').errorClass).toBe('blocker');
    expect(signatureFromGateFailure('unit-tests', '3 failed').errorClass).toBe('gate');
  });

  it('requires an attempt on occurrences and a note on resolutions', () => {
    const signature = failureSignature({ operation: 'op', errorClass: 'E', message: 'boom' });
    expect(() => failureLogEntry({ kind: 'occurrence', signature, at: T(0) })).toThrow(/attempted/);
    expect(() => failureLogEntry({ kind: 'resolution', signature, at: T(0) })).toThrow(/confirmed the fix/);
  });
});

describe('failure occurrence tracking (ruling 4b)', () => {
  it('stores and reads back a run\'s log, and refuses an entry whose key does not match its signature', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-failures-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const signature = failureSignature({ operation: 'test: orders reader', errorClass: 'AssertionError', message: 'expected 2 to be 3' });
      store.appendFailureEntry('run-1', failureLogEntry({ kind: 'occurrence', signature, at: T(0), attempt: 'parsed the field as a number' }));
      const entries = store.readFailureEntries('run-1');
      expect(entries).toHaveLength(1);
      expect(entries[0]?.attempt).toBe('parsed the field as a number');
      expect(store.readFailureEntries('run-never-failed')).toEqual([]);
      const forged = { ...failureLogEntry({ kind: 'occurrence', signature, at: T(1), attempt: 'again' }), signatureKey: 'a'.repeat(64) };
      expect(() => store.appendFailureEntry('run-1', forged)).toThrow(/does not match its signature/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('marks the trigger due on the second occurrence, consecutive or not', () => {
    const sigA = failureSignature({ operation: 'op-a', errorClass: 'E', message: 'boom' });
    const sigB = failureSignature({ operation: 'op-b', errorClass: 'E', message: 'bang' });
    const entries = [
      failureLogEntry({ kind: 'occurrence', signature: sigA, at: T(0), attempt: 'first try' }),
      failureLogEntry({ kind: 'occurrence', signature: sigB, at: T(1), attempt: 'unrelated' }),
      failureLogEntry({ kind: 'occurrence', signature: sigA, at: T(2), attempt: 'second try', changedSincePrevious: 'renamed the local variable' }),
    ];
    const states = failureTriggerStates(entries);
    const a = states.find((state) => state.signatureKey === failureSignatureKey(sigA));
    const b = states.find((state) => state.signatureKey === failureSignatureKey(sigB));
    expect(a?.triggerDue).toBe(true);
    expect(a?.kind).toBe('uninterrupted');
    expect(b?.triggerDue).toBe(false);
    expect(b?.kind).toBeUndefined();
  });

  it('calls a twice-seen failure regressed when a confirmed resolution sits between the occurrences', () => {
    const signature = failureSignature({ operation: 'op', errorClass: 'E', message: 'boom' });
    const entries = [
      failureLogEntry({ kind: 'occurrence', signature, at: T(0), attempt: 'first try' }),
      failureLogEntry({ kind: 'resolution', signature, at: T(1), note: 'fixed by reading the field as a string; test passed' }),
      failureLogEntry({ kind: 'occurrence', signature, at: T(2), attempt: 'after the schema merge', changedSincePrevious: 'the schema merge restored the numeric read' }),
    ];
    const [state] = failureTriggerStates(entries);
    expect(state?.triggerDue).toBe(true);
    expect(state?.kind).toBe('regressed');
    expect(state?.resolutions).toHaveLength(1);
  });
});
