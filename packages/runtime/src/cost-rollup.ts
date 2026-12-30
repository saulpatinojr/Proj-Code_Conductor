import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RunStore } from '@code-conductor/evidence';
import type { RiskClass, RunCostProviderLine, RunCostReport, RunManifest } from '@code-conductor/schemas';

/**
 * The cost roll-up (#368 phase 3): the periodic cross-run view over the stored
 * per-run cost reports — what the fleet of runs cost, by provider, by risk
 * class, and by seat role, with the mechanic-level expenditure the design
 * wants compared side by side: mapping spend, review spend (second rounds,
 * waivers, stale rework), and second-opinion spend and escalations.
 *
 * Comparisons are reported as recorded: provider lines stay keyed by provider
 * AND billing class, so billing types sit side by side and are never blended
 * into a single money figure; reported charges stay labelled as the estimates
 * their basis states. Runs without a stored report (R0 runs record totals
 * only; older runs predate the report) are counted as such, never silently
 * folded in or treated as zero-cost runs. Any success bar — for example the
 * mapper seat's — is the owner's to set from data like this.
 */
export interface RunCostRollup {
  version: 1;
  /** Runs in this store with a stored cost report. */
  runs: number;
  /** Run directories whose manifest binds no cost report. */
  runsWithoutReports: number;
  byProvider: RunCostProviderLine[];
  byRisk: Array<{ risk: RiskClass; runs: number; calls: number; wallClockMs: number; tokensIn: number; tokensOut: number; partialRuns: number }>;
  byRole: Array<{ role: string; calls: number; wallClockMs: number; tokensIn: number; tokensOut: number }>;
  mapping: { calls: number; wallClockMs: number; tokensIn: number; tokensOut: number };
  review: { round2Reviews: number; waivedFindings: number; staleReviewRecords: number };
  secondOpinions: { firings: number; escalations: number; calls: number; wallClockMs: number };
  totals: { calls: number; wallClockMs: number; tokensIn: number; tokensOut: number; partialRuns: number };
  note: string;
}

function storedReports(store: RunStore): { entries: Array<{ manifest: RunManifest; report: RunCostReport }>; without: number } {
  let names: string[];
  try { names = readdirSync(store.root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { return { entries: [], without: 0 }; }
  const entries: Array<{ manifest: RunManifest; report: RunCostReport }> = [];
  let without = 0;
  for (const name of names) {
    if (!existsSync(join(store.root, name, 'manifest.json'))) continue;
    let manifest: RunManifest;
    try { manifest = store.readManifest(name) as RunManifest; } catch { continue; }
    if (!manifest.costReport) { without += 1; continue; }
    try { entries.push({ manifest, report: store.readCostReport(manifest.runId, { sha256: manifest.costReport.sha256 }) }); } catch { without += 1; }
  }
  entries.sort((a, b) => a.report.runId.localeCompare(b.report.runId));
  return { entries, without };
}

export function summarizeRunCosts(store: RunStore): RunCostRollup {
  const { entries, without: runsWithoutReports } = storedReports(store);
  const rollup: RunCostRollup = {
    version: 1,
    runs: entries.length,
    runsWithoutReports,
    byProvider: [],
    byRisk: [],
    byRole: [],
    mapping: { calls: 0, wallClockMs: 0, tokensIn: 0, tokensOut: 0 },
    review: { round2Reviews: 0, waivedFindings: 0, staleReviewRecords: 0 },
    secondOpinions: { firings: 0, escalations: 0, calls: 0, wallClockMs: 0 },
    totals: { calls: 0, wallClockMs: 0, tokensIn: 0, tokensOut: 0, partialRuns: 0 },
    note: 'Computed from the stored per-run cost reports. Provider lines stay split by billing class — billing types are shown side by side, never blended; reported charges keep the basis their reports state. Runs without a stored report are counted separately, never treated as zero-cost.',
  };
  const providers = new Map<string, RunCostProviderLine>();
  const risks = new Map<string, RunCostRollup['byRisk'][number]>();
  const roles = new Map<string, RunCostRollup['byRole'][number]>();
  for (const { manifest, report } of entries) {
    for (const line of report.providers) {
      const key = `${line.provider}/${line.billing}`;
      const bucket = providers.get(key) ?? { provider: line.provider, billing: line.billing, calls: 0, wallClockMs: 0, tokensIn: 0, tokensOut: 0, tokensPartial: false, reportedCharges: [] };
      bucket.calls += line.calls;
      bucket.wallClockMs += line.wallClockMs;
      bucket.tokensIn += line.tokensIn;
      bucket.tokensOut += line.tokensOut;
      bucket.tokensPartial = bucket.tokensPartial || line.tokensPartial;
      bucket.reportedCharges.push(...line.reportedCharges);
      providers.set(key, bucket);
    }
    const risk = risks.get(manifest.task.risk) ?? { risk: manifest.task.risk, runs: 0, calls: 0, wallClockMs: 0, tokensIn: 0, tokensOut: 0, partialRuns: 0 };
    risk.runs += 1;
    risk.calls += report.totals.calls;
    risk.wallClockMs += report.totals.wallClockMs;
    risk.tokensIn += report.totals.tokensIn;
    risk.tokensOut += report.totals.tokensOut;
    if (report.totals.partial) risk.partialRuns += 1;
    risks.set(manifest.task.risk, risk);
    for (const seat of report.seats) {
      const role = roles.get(seat.role) ?? { role: seat.role, calls: 0, wallClockMs: 0, tokensIn: 0, tokensOut: 0 };
      role.calls += seat.calls;
      role.wallClockMs += seat.wallClockMs;
      role.tokensIn += seat.tokens?.input ?? 0;
      role.tokensOut += seat.tokens?.output ?? 0;
      roles.set(seat.role, role);
      if (seat.role === 'mapper') {
        rollup.mapping.calls += seat.calls;
        rollup.mapping.wallClockMs += seat.wallClockMs;
        rollup.mapping.tokensIn += seat.tokens?.input ?? 0;
        rollup.mapping.tokensOut += seat.tokens?.output ?? 0;
      }
      if (seat.role === 'second_opinion') {
        rollup.secondOpinions.calls += seat.calls;
        rollup.secondOpinions.wallClockMs += seat.wallClockMs;
      }
    }
    rollup.review.round2Reviews += report.flags.round2Reviews;
    rollup.review.waivedFindings += report.flags.waivedFindings;
    rollup.review.staleReviewRecords += report.flags.staleReviewRecords;
    rollup.secondOpinions.firings += report.flags.stuckTriggerFirings;
    rollup.secondOpinions.escalations += report.flags.opinionEscalations;
    rollup.totals.calls += report.totals.calls;
    rollup.totals.wallClockMs += report.totals.wallClockMs;
    rollup.totals.tokensIn += report.totals.tokensIn;
    rollup.totals.tokensOut += report.totals.tokensOut;
    if (report.totals.partial) rollup.totals.partialRuns += 1;
  }
  rollup.byProvider = [...providers.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.billing.localeCompare(b.billing));
  rollup.byRisk = [...risks.values()].sort((a, b) => a.risk.localeCompare(b.risk));
  rollup.byRole = [...roles.values()].sort((a, b) => a.role.localeCompare(b.role));
  return rollup;
}
