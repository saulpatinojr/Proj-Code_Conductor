import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { assignmentPrompt, createTask } from '../../packages/runtime/src/index.js';
import type { AgentAssignment } from '../../packages/schemas/src/index.js';

// The mapper and run-reviewer seats return structured artifacts (a Repo Map,
// a Review Record) whose contracts are exact: required keys, closed enums, no
// extra keys. A live mapper run on 2027-01-01 produced a map that failed
// contract validation because the prompt described the shape loosely (no
// entry id, no kind enum, no version field). These tests pin the prompt to
// the contract essentials so the seat is told everything validation demands.
function assignment(role: string): AgentAssignment {
  return {
    id: `A-${role}`, taskId: 'T-1', agentId: `${role}-claude`, role, stance: 'neutral',
    provider: 'anthropic', harness: 'claude', billingChannel: 'subscription',
    authority: ['read_repository'], dependsOn: [],
  };
}

describe('seat prompt contracts', () => {
  const task = createTask('Change the database schema for orders', 'R1', resolve('.'));

  test('the mapper prompt states the full Repo Map contract', () => {
    const prompt = assignmentPrompt(task, assignment('mapper'));
    for (const essential of [
      'version (the number 1)',
      'mapVersion (the number 1 for a new map)',
      'sourceState is an object with exactly two keys: commit',
      'kind (exactly one of package, module, file, entry-point, test, config, doc)',
      'confidence (exactly one of verified, inferred, unknown, unexamined)',
      'id (a short unique slug)',
      'dependsOn (an array of the ids of other entries this one depends on)',
      'outcome (exactly one of upheld, corrected, unresolved)',
      'fails validation and is discarded',
    ]) expect(prompt).toContain(essential);
  });

  test('the run reviewer prompt states the full Review Record contract', () => {
    const prompt = assignmentPrompt(task, assignment('run_reviewer'));
    for (const essential of [
      'version (the number 1)',
      'recordVersion (the number 1 for a new record)',
      'scope (the word run)',
      'reviewer is an object with agentId, role, harness and provider',
      'independence is an object with statement',
      'checkInputs is an array of objects with kind and summary',
      'class (exactly one of blocking, non-blocking, informational)',
      'disposition (exactly one of open, fixed, waived, accepted',
      'waiver, an object with reason and by',
      'fails validation and is discarded',
    ]) expect(prompt).toContain(essential);
  });

  test('other seats are not told to carry the artifacts', () => {
    const prompt = assignmentPrompt(task, assignment('builder'));
    expect(prompt).not.toContain('MUST also carry repoMap');
    expect(prompt).not.toContain('MUST also carry reviewRecord');
  });
});
