/**
 * The run's recorded pull request link and Gatekeeper evidence. The parsers live in
 * `@code-conductor/runtime/run-records` so `ccon github-gate --run` and the Runs view read
 * the same records (D-086).
 */
export { pullRequestInOrigin, recordedGatekeeperEvidence, recordedPullRequest, type RecordedGatekeeperEvidence, type RecordedPullRequest } from '@code-conductor/runtime/run-records';
