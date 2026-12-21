import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import type { ApprovalDecision, Approver } from '@code-conductor/policy';
import { approvalDigest } from '@code-conductor/policy/approvals';
import { printable } from '@code-conductor/runtime/next-actions';
import type { ApprovalRequest } from '@code-conductor/schemas';

type TerminalInput = Readable & { isTTY?: boolean };
type TerminalOutput = Writable & { isTTY?: boolean };

// Bound values are untrusted: each is kept on one line with control, format and
// line-separator characters replaced and non-ASCII escaped.
const MAX_SUMMARY = 2000;
const LEAD_IN_PAUSE_MS = 300;
const shown = (value: string, limit = 600): string => printable(value, limit, true, '; the full value is bound by the digest');

/**
 * A short code derived from the exact requests shown. It cannot be known before
 * the prompt appears, so input typed earlier (for example while a provider ran)
 * can never answer this prompt.
 */
export function confirmationCode(requests: readonly ApprovalRequest[]): string {
  return createHash('sha256').update(requests.map(approvalDigest).join(',')).digest('hex').slice(0, 6);
}

/**
 * The first line printed, kept short and written on its own: a screen reader skips a terminal
 * insertion longer than about 1,000 characters (Orca 46 ignores it whole), so the code at the
 * end of a long list is not read aloud. This line says where the code is without giving it,
 * so it cannot be typed before the requests are shown.
 */
export function approvalLeadIn(count: number): string {
  return `Architect Code Conductor: ${count} action(s) need your approval. Review them below, then type the confirmation code shown on the last line. In VS Code, Alt+F2 (Shift+Alt+F2 on Linux) opens the full output for reading.`;
}

export function describeApprovalRequests(requests: readonly ApprovalRequest[]): string {
  const lines = ['Architect Code Conductor pre-action approval required:'];
  for (const request of requests) {
    lines.push(`  • ${request.action}${request.recipient ? ` → ${shown(request.recipient)}` : ''}`);
    // Summaries lead with counts (for example how many changed files can affect later
    // execution), so even a truncated summary says how much is behind the cut.
    lines.push(`    ${shown(request.summary, MAX_SUMMARY)}`);
    lines.push(`    repository: ${shown(request.repository)}  revision: ${shown(request.revision)}`);
    for (const [key, value] of Object.entries(request.bindings)) lines.push(`    ${shown(key)}: ${shown(value)}`);
    lines.push(`    approval digest: ${approvalDigest(request)}`);
  }
  lines.push(`Approving: ${requests.map((request) => `${request.action}${request.recipient ? ` → ${shown(request.recipient, 120)}` : ''}`).join('; ')}`);
  lines.push('This approves only the action(s) above, once, for this exact context. Workstation trust is not approval.');
  return `${lines.join('\n')}\n`;
}

/**
 * Reads and throws away input that arrives before the confirmation question is shown. A key
 * pressed before the prompt existed, such as the Enter that chose "Continue in terminal" in
 * VS Code, must not answer, and so deny, a question nobody has seen yet (#230). Ctrl-C, Ctrl-D
 * and end of input in that window still refuse. The returned function stops discarding and
 * reports whether one of them arrived.
 */
function discardEarlyInput(input: TerminalInput): () => boolean {
  let interrupted = false;
  const discard = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('latin1');
    if (text.includes('\u0003') || text.includes('\u0004')) interrupted = true;
  };
  const ended = (): void => { interrupted = true; };
  input.on('data', discard);
  input.once('end', ended);
  return () => {
    input.off('data', discard);
    input.off('end', ended);
    // Paused, later input stays buffered for the prompt, which resumes the stream.
    input.pause();
    return interrupted || input.readableEnded;
  };
}

/**
 * Asks in the invoking terminal immediately before the action. A non-interactive
 * process cannot approve anything: the request is refused as missing. Approval
 * requires typing the confirmation code shown with these requests; any other
 * answer, end of input or Ctrl-C denies. Input that arrived before the question was
 * shown is discarded, never taken as the answer.
 */
export class TerminalApprover implements Approver {
  readonly #input: TerminalInput;
  readonly #output: TerminalOutput;

  constructor(input: TerminalInput = process.stdin, output: TerminalOutput = process.stderr) {
    this.#input = input;
    this.#output = output;
  }

  async decide(requests: readonly ApprovalRequest[]): Promise<ApprovalDecision | undefined> {
    if (!this.#input.isTTY || !this.#output.isTTY) return undefined;
    const code = confirmationCode(requests);
    const stopDiscarding = discardEarlyInput(this.#input);
    let interrupted: boolean;
    try {
      // The pause lets the terminal render the lead-in as its own short insertion, which a
      // screen reader reads, before the long description that it skips.
      this.#output.write(`\n${approvalLeadIn(requests.length)}\n`);
      await new Promise((resolve) => setTimeout(resolve, LEAD_IN_PAUSE_MS));
      this.#output.write(describeApprovalRequests(requests));
    } finally { interrupted = stopDiscarding(); }
    if (interrupted) return { approved: false, approver: 'interactive-terminal' };
    const prompt = createInterface({ input: this.#input, output: this.#output, terminal: true });
    // question() does not settle when the input closes, so end of input (Ctrl-D)
    // and Ctrl-C abort it explicitly; both are refusals, never a hang.
    const abort = new AbortController();
    prompt.once('close', () => abort.abort());
    prompt.once('SIGINT', () => abort.abort());
    try {
      const answer = (await prompt.question(`Type ${code} to approve these ${requests.length} action(s); anything else denies: `, { signal: abort.signal })).trim();
      // Say why, so a denial is never a silent failure for someone listening to the terminal.
      if (answer !== code) this.#output.write(answer ? 'Denied: that was not the confirmation code.\n' : 'Denied: no confirmation code was entered.\n');
      return { approved: answer === code, approver: 'interactive-terminal' };
    } catch {
      return { approved: false, approver: 'interactive-terminal' };
    } finally { prompt.close(); }
  }
}
