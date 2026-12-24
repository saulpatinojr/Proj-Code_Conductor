import { describe, expect, it } from 'vitest';
import { gatekeeperMessage, gatekeeperObservation, recordedGatekeeperEvidence, recordedPullRequest, type GatekeeperObservation } from '../../packages/runtime/src/run-records.js';

const head = 'c'.repeat(40);
const at = '2026-12-24T07:00:00.000Z';
const created = `${JSON.stringify({ at, runId: 'CC-1', type: 'pull_request.created', message: 'https://github.com/owner/repo/pull/7', data: { repository: 'github.com/owner/repo', head } })}\n`;
const pullRequest = recordedPullRequest(created, 'CC-1')!;
const summary = {
  number: 7, url: 'https://github.com/Owner/Repo/pull/7', state: 'OPEN', draft: false, headSha: head, reviewDecision: 'APPROVED', mergeState: 'CLEAN',
  checks: { passed: 2, failed: [], pending: [], total: 2 }, reviews: [{ state: 'APPROVED', stale: false }, { state: 'APPROVED', stale: true }], ready: true, blockers: [],
};
const observation = gatekeeperObservation(pullRequest, summary).observation!;
const event = (data: Partial<GatekeeperObservation> | Record<string, unknown>, fields: Record<string, unknown> = {}) => `${JSON.stringify({ at, runId: 'CC-1', type: 'gatekeeper.observed', message: gatekeeperMessage(observation), data: { ...observation, ...data }, ...fields })}\n`;

describe('recorded Gatekeeper evidence (#283)', () => {
  it('builds an observation of the run\'s own pull request, tied to its head commit', () => {
    expect(observation).toEqual({
      source: 'gh pr view', repository: 'owner/repo', number: 7, url: 'https://github.com/owner/repo/pull/7', head, runHead: head, headMatchesRun: true,
      state: 'OPEN', draft: false, reviewDecision: 'APPROVED', mergeState: 'CLEAN', checks: { passed: 2, failed: 0, pending: 0, total: 2 },
      reviews: { approved: 2, changesRequested: 0, other: 0, staleApprovals: 1 }, ready: true, blockers: 0,
    });
    expect(gatekeeperObservation(pullRequest, { ...summary, headSha: 'd'.repeat(40) }).observation?.headMatchesRun).toBe(false);
    // GitHub enumerations only; anything else is recorded as UNKNOWN, never as text.
    expect(gatekeeperObservation(pullRequest, { ...summary, reviewDecision: 'see <img src=x>' }).observation?.reviewDecision).toBe('UNKNOWN');
  });

  it('says none is recorded when the run has no pull request or no observation', () => {
    expect(recordedGatekeeperEvidence(event({}), 'CC-1', undefined)).toBeUndefined();
    expect(recordedGatekeeperEvidence(created, 'CC-1', pullRequest)).toBeUndefined();
  });

  it('reads the newest valid observation for the recorded pull request only', () => {
    const older = event({ ready: false, blockers: 2 }, { at: '2026-12-24T06:00:00.000Z' });
    const evidence = recordedGatekeeperEvidence(created + older + event({}), 'CC-1', pullRequest);
    expect(evidence).toEqual({ ...observation, at });
    expect(recordedGatekeeperEvidence(created + event({}) + older, 'CC-1', pullRequest)?.ready).toBe(false);
  });

  it('ignores foreign, malformed and partial observations instead of guessing', () => {
    const ignored = [
      event({}, { runId: 'CC-2' }), event({ repository: 'someone/repo' }), event({ number: 8 }), event({ source: 'web' }), event({ head: 'not-a-sha' }),
      event({ runHead: 'x' }), event({ checks: { passed: -1, failed: 0, pending: 0, total: 1 } }), event({ ready: 'yes' }), event({}, { at: 'yesterday' }), '{not json}\n',
    ];
    for (const line of ignored) expect(recordedGatekeeperEvidence(created + line, 'CC-1', pullRequest), line).toBeUndefined();
    // A trailing line without a newline may still be being written.
    expect(recordedGatekeeperEvidence(created + event({}).trimEnd(), 'CC-1', pullRequest)).toBeUndefined();
    // A recorded head match is recomputed from the recorded commits, never trusted as written.
    expect(recordedGatekeeperEvidence(created + event({ head: 'd'.repeat(40), headMatchesRun: true }), 'CC-1', pullRequest)?.headMatchesRun).toBe(false);
  });
});
