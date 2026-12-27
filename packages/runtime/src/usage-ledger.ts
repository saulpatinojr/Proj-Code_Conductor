import type { HarnessAdapter } from '@code-conductor/adapters';
import type { AgentAssignment, LedgerBillingSource, LedgerBillingType, UsageCallRecord, UsageCredits, UsageLedger, UsageLedgerEntry, UsageProtocolReport, UsageTokens } from '@code-conductor/schemas';

/**
 * The run's usage ledger (#342 phase 1): one entry per seat that called a provider, recording
 * seat/role, provider, call count, wall-clock time from the execution outcomes'
 * startedAt/finishedAt, and tokens in/out where the client emitted them in parseable form.
 * Every entry carries its billing type; billing types are never blended into one money figure,
 * and no money figure is computed here at all.
 */

/** Why a call's tokens are absent when the client emitted none in parseable form. */
export const TOKENS_NOT_REPORTED = 'the client did not emit token usage in parseable form';

/** One provider call as the execution left it: a retry is a separate call. */
export interface UsageLedgerCallInput {
  attempt: number;
  startedAt: string;
  finishedAt: string;
  tokens?: UsageTokens;
  tokensUnavailable?: string;
}

/** One seat's recorded calls and the billing class they are charged to. */
export interface UsageLedgerRecordInput {
  assignment: AgentAssignment;
  calls: readonly UsageLedgerCallInput[];
  billing: { billing: LedgerBillingType; billingSource: LedgerBillingSource };
  /** Protocol-reported usage as received (the ACP `usage_update` reports), when any. */
  protocolUsage?: UsageProtocolReport;
  /** The lane's credit reading, when it reports credits instead of tokens (Perplexity research). */
  credits?: UsageCredits;
  note?: string;
}

/** Wall-clock milliseconds between two recorded instants; 0 when either cannot be read. */
export function callDurationMs(startedAt: string, finishedAt: string): number {
  const start = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, end - start);
}

/**
 * The billing class of a call (#342 phase 1). The official client's own status probe (D-065)
 * establishes the class where it recognises one: a subscription sign-in is `subscription`, a
 * separately billed credential is `api`. Otherwise the assignment's configured channel stands,
 * and a channel that establishes no class (a manual referral that somehow called a provider)
 * is `unknown`, which is never counted as subscription.
 */
export function ledgerBillingFor(assignment: AgentAssignment, auth?: { billing: string } | undefined): { billing: LedgerBillingType; billingSource: LedgerBillingSource } {
  if (auth?.billing === 'subscription') return { billing: 'subscription', billingSource: 'client_status_probe' };
  if (auth?.billing === 'separately_billed') return { billing: 'api', billingSource: 'client_status_probe' };
  switch (assignment.billingChannel) {
    case 'subscription': return { billing: 'subscription', billingSource: 'assignment' };
    case 'api': return { billing: 'api', billingSource: 'assignment' };
    case 'local': return { billing: 'local', billingSource: 'assignment' };
    default: return { billing: 'unknown', billingSource: 'assignment' };
  }
}

/**
 * The billing class the installed client's own status command reports, for the ledger; a probe
 * that does not exist or does not answer establishes nothing, and the assignment's channel stands.
 */
export async function probeLedgerBilling(adapter: HarnessAdapter): Promise<{ billing: string } | undefined> {
  if (!adapter.authStatus) return undefined;
  try {
    const auth = await adapter.authStatus();
    return { billing: auth.billing };
  } catch { return undefined; }
}

/** Build the run's ledger from the recorded seats. A seat with no recorded calls has no entry. */
export function buildUsageLedger(runId: string, records: readonly UsageLedgerRecordInput[]): UsageLedger {
  const entries: UsageLedgerEntry[] = [];
  for (const record of records) {
    if (!record.calls.length) continue;
    const callRecords: UsageCallRecord[] = record.calls.map((call) => ({
      attempt: call.attempt,
      startedAt: call.startedAt,
      finishedAt: call.finishedAt,
      durationMs: callDurationMs(call.startedAt, call.finishedAt),
      ...(call.tokens ? { tokens: call.tokens } : { tokensUnavailable: call.tokensUnavailable ?? TOKENS_NOT_REPORTED }),
    }));
    // Tokens are the client's own figures, summed over the calls that reported them; a figure
    // the client labelled an estimate stays labelled, and a partial report says so.
    const reported = callRecords.filter((call): call is UsageCallRecord & { tokens: UsageTokens } => call.tokens !== undefined);
    const notes = record.note ? [record.note] : [];
    let tokens: UsageTokens | undefined;
    if (reported.length) {
      const last = reported[reported.length - 1]!;
      tokens = {
        input: reported.reduce((sum, call) => sum + call.tokens.input, 0),
        output: reported.reduce((sum, call) => sum + call.tokens.output, 0),
        source: last.tokens.source,
        ...(reported.some((call) => call.tokens.estimated === true) ? { estimated: true } : {}),
      };
      if (reported.length < callRecords.length) notes.push(`Tokens reported for ${reported.length} of ${callRecords.length} calls.`);
    }
    entries.push({
      assignmentId: record.assignment.id,
      agentId: record.assignment.agentId,
      role: record.assignment.role,
      stance: record.assignment.stance,
      provider: record.assignment.provider,
      harness: record.assignment.harness,
      ...(record.assignment.surface ? { surface: record.assignment.surface } : {}),
      billing: record.billing.billing,
      billingSource: record.billing.billingSource,
      calls: callRecords.length,
      startedAt: callRecords[0]!.startedAt,
      finishedAt: callRecords[callRecords.length - 1]!.finishedAt,
      wallClockMs: callRecords.reduce((sum, call) => sum + call.durationMs, 0),
      callRecords,
      ...(tokens ? { tokens } : {}),
      ...(record.credits ? { credits: record.credits } : {}),
      ...(record.protocolUsage ? { protocolUsage: record.protocolUsage } : {}),
      ...(notes.length ? { note: notes.join(' ') } : {}),
    });
  }
  return { version: 1, runId, calls: entries.reduce((sum, entry) => sum + entry.calls, 0), entries };
}