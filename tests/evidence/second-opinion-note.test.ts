import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore, failureSignature, failureSignatureKey } from '../../packages/evidence/src/index.js';
import type { SecondOpinionNote } from '../../packages/schemas/src/index.js';
import { createTask } from '../../packages/runtime/src/index.js';
import { importRunManifest } from '../../packages/runtime/src/import.js';

// The Second Opinion Note artifact (#357 phase 2): the stored record of the
// stuck trigger firing — immutable versions, digest-bound reads, and the
// follow-or-explain rule enforced where the note is completed.

const T = (second: number) => new Date(Date.UTC(2026, 11, 28, 12, 0, second)).toISOString();

function noteFixture(overrides: Partial<SecondOpinionNote> = {}): SecondOpinionNote {
  const signature = failureSignature({ operation: 'test: orders reader', errorClass: 'AssertionError', message: 'expected 2 to be 3' });
  return {
    version: 1, noteId: 'SO-20261228-orders-fixture', noteVersion: 1, scope: 'task', runId: 'run-1', taskId: 'T-1',
    signature, signatureKey: failureSignatureKey(signature),
    occurrences: [
      { at: T(0), attempt: 'parsed the field as a number' },
      { at: T(5), attempt: 'parsed with a fallback', changedSincePrevious: 'added a numeric fallback' },
    ],
    kind: 'uninterrupted',
    condition: 'The next action is another parse attempt; a different diagnosis changes what gets written.',
    provider: { agentId: 'second_opinion-kiro', role: 'second_opinion', harness: 'kiro', provider: 'aws' },
    independence: { statement: 'Held no other seat in this run; first involvement is this opinion.' },
    contextGiven: { scope: 'slice', summary: 'The error, both occurrences, the reader code, and the schema section.' },
    diagnosis: 'The field is a string in schema v2; the reader still coerces it to a number.',
    recommendation: 'Read the field as a string and drop the coercion.',
    createdAt: T(6),
    ...overrides,
  };
}

describe('Second Opinion Note store (#357 phase 2)', () => {
  it('stores, reads back digest-verified, and completes on the next version', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-second-opinion-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      const saved = store.saveSecondOpinionNote(noteFixture());
      const read = store.readSecondOpinionNote('SO-20261228-orders-fixture', { sha256: saved.sha256 });
      expect(read.diagnosis).toMatch(/string in schema v2/);
      expect(() => store.readSecondOpinionNote('SO-20261228-orders-fixture', { sha256: 'a'.repeat(64) })).toThrow(/does not match the digest/);
      const completed = store.completeSecondOpinionNote('SO-20261228-orders-fixture', {
        decision: { followed: false, reason: 'The coercion is load-bearing for the v1 reader still in the run; keeping it and pinning the schema instead.' },
        outcome: { cleared: true, note: 'Error cleared after pinning the schema version.' },
      });
      expect(completed.note.noteVersion).toBe(2);
      expect(completed.note.decision?.followed).toBe(false);
      // The cited version stays exactly as it was.
      expect(store.readSecondOpinionNote('SO-20261228-orders-fixture', { noteVersion: 1 }).decision).toBeUndefined();
      expect(() => store.completeSecondOpinionNote('SO-20261228-orders-fixture', { decision: { followed: true } })).toThrow(/cannot be recorded twice/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses a note that breaks the trigger\'s shape', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-second-opinion-'));
    try {
      const store = new RunStore(join(temp, 'runs'));
      expect(() => store.saveSecondOpinionNote(noteFixture({ signatureKey: 'a'.repeat(64) }))).toThrow(/does not match its signature/);
      expect(() => store.saveSecondOpinionNote(noteFixture({ occurrences: [{ at: T(0), attempt: 'only once' }] }))).toThrow(/schema validation|trigger fires on the second/);
      expect(() => store.saveSecondOpinionNote(noteFixture({ taskId: undefined }))).toThrow(/task-scoped but names no task/);
      expect(() => store.saveSecondOpinionNote(noteFixture({ decision: { followed: false } }))).toThrow(/declining silently/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses to import a manifest carrying Second Opinion Note references', () => {
    const temp = mkdtempSync(join(tmpdir(), 'cc-second-opinion-import-'));
    try {
      const task = createTask('import guard fixture', 'R1', resolve('.'));
      const manifest = {
        runId: 'run-imported', task, assignments: [], results: [], gates: [],
        secondOpinions: [{ noteId: 'SO-20261228-orders-fixture', noteVersion: 1, scope: 'task' as const, sha256: 'a'.repeat(64) }],
      };
      const file = join(temp, 'manifest.json');
      writeFileSync(file, JSON.stringify(manifest));
      expect(() => importRunManifest(file, { store: new RunStore(join(temp, 'runs')), source: 'test' })).toThrow(/Second Opinion Note references/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
