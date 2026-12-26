import { createInterface } from 'node:readline/promises';
import { RESEARCH_LANES, RESEARCH_SWITCHED_OFF, ResearchRefused, researchTask, runResearch, type ResearchLane } from '@code-conductor/runtime';
import { TerminalApprover } from './approval-prompt.js';
import { terminalSafeJson, terminalText } from './terminal-text.js';

const MAX_INPUT_BYTES = 64 * 1024;
const USAGE = 'Usage: ccon research [--execute] [--lane auto|cli|manual] [--timeout-minutes 1-60]\nType the question when asked, or send it on standard input. It is not accepted as an option, because process lists and shell history would show it.';

/** The question, from a prompt or standard input. */
async function readQuestion(): Promise<string> {
  if (process.stdin.isTTY) {
    const lines = createInterface({ input: process.stdin, output: process.stderr });
    try { return await lines.question('Public research question (one line, nothing confidential): '); } finally { lines.close(); }
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk as Buffer);
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) throw new ResearchRefused(`The question is larger than ${MAX_INPUT_BYTES} bytes.`);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One public research question. This build has no route from here to the real Perplexity program. */
export async function researchCommand(args: readonly string[]): Promise<number> {
  let execute = false; let lane: ResearchLane = 'auto'; let minutes: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index + 1];
    if (args[index] === '--execute') execute = true;
    else if (args[index] === '--lane' && (RESEARCH_LANES as readonly (string | undefined)[]).includes(value)) { lane = value as ResearchLane; index += 1; }
    else if (args[index] === '--timeout-minutes' && value !== undefined && /^[1-9]\d?$/.test(value) && Number(value) <= 60) { minutes = Number(value); index += 1; }
    // The argument is not repeated: it may be the question itself.
    else { console.error(`ERROR research.option: option ${index + 1} is not accepted here. Research takes no repository, file, run, risk or question as an option.\n${USAGE}`); return 2; }
  }
  try {
    const question = await readQuestion();
    if (!execute) {
      const task = researchTask({ question });
      console.log(terminalSafeJson({ execute: false, question: task.objective, lane, wouldUse: 'manual', reason: lane === 'manual' ? 'You chose manual research.' : RESEARCH_SWITCHED_OFF, note: 'Nothing was recorded, started or sent. Add --execute to record a manual research run.' }));
      return 0;
    }
    const outcome = await runResearch({ question }, { lane, ...(minutes ? { minutes } : {}), approver: new TerminalApprover() });
    const assignment = outcome.manifest.assignments[0]!;
    console.log(terminalSafeJson({
      runId: outcome.manifest.runId, manifestPath: outcome.manifestPath, lane: assignment.surface, status: outcome.result.status, message: outcome.result.blockers.join(' '), research: outcome.result.research,
      ...(outcome.answerPath ? { answerPath: outcome.answerPath } : {}),
      ...(outcome.result.research?.started === 'no' && assignment.surface === 'manual' ? { next: `ccon handoff --run ${outcome.manifest.runId} --assignment ${assignment.id}` } : {}),
    }));
    return outcome.result.status === 'completed' || assignment.surface === 'manual' ? 0 : 1;
  } catch (error) {
    if (!(error instanceof ResearchRefused)) throw error;
    console.error(terminalText(`ERROR research.refused: ${error.message}`).text);
    return 1;
  }
}
