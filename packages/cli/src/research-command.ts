import { createInterface } from 'node:readline/promises';
import { resolveExecutable } from '@code-conductor/core/processes';
import { RESEARCH_LANES, RESEARCH_NOT_SET_UP, ResearchRefused, researchTask, runResearch, setUpResearch, type ResearchLane, type ResearchOutcome } from '@code-conductor/runtime';
import { WorkstationStore } from '@code-conductor/workstation';
import { TerminalApprover } from './approval-prompt.js';
import { terminalSafeJson, terminalText } from './terminal-text.js';

const MAX_INPUT_BYTES = 64 * 1024;
const USAGE = 'Usage: ccon research [--execute] [--lane auto|cli|manual] [--timeout-minutes 1-60]\n       ccon research --setup\nType the question when asked, or send it on standard input. It is not accepted as an option, because process lists and shell history would show it.';

async function ask(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  try { return await lines.question(question); } finally { lines.close(); }
}

/** The question, from a prompt or standard input. */
async function readQuestion(): Promise<string> {
  if (process.stdin.isTTY) return ask('Research question (one line, nothing confidential): ');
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

function program(): string {
  const found = resolveExecutable('perplexity');
  if (!found.path) throw new ResearchRefused('The Perplexity program was not found. Install it from Perplexity\'s own instructions, then open a new terminal.');
  return found.path;
}

function report(outcome: ResearchOutcome): number {
  const assignment = outcome.manifest.assignments[0]!;
  console.log(terminalSafeJson({
    runId: outcome.manifest.runId, manifestPath: outcome.manifestPath, lane: assignment.surface, status: outcome.result.status, message: outcome.result.blockers.join(' '), research: outcome.result.research,
    ...(outcome.answerPath ? { answerPath: outcome.answerPath } : {}),
    ...(outcome.result.research?.started === 'no' && assignment.surface === 'manual' ? { next: `ccon handoff --run ${outcome.manifest.runId} --assignment ${assignment.id}` } : {}),
  }));
  // A person at a terminal wants the answer, not a path. A quarantined one is never shown.
  if (process.stdout.isTTY && outcome.answer && !outcome.result.research?.quarantined) {
    const text = outcome.answer.slice(0, outcome.answer.includes('CC_RESULT_JSON:') ? outcome.answer.lastIndexOf('CC_RESULT_JSON:') : undefined).trim();
    console.log(`\n--- Answer from Perplexity (unchecked) ---\n\n${terminalText(text).text}\n\n--- End of answer. Check important points against an official source. ---`);
  }
  return outcome.result.status === 'completed' || assignment.surface === 'manual' ? 0 : 1;
}

/** Sets the automatic lane up: free checks, two statements from the person, one small approved question. */
async function setUp(): Promise<number> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new ResearchRefused('Setup asks you questions, so run it yourself in a terminal.');
  const executable = program();
  console.error('Setting up automatic Perplexity research. Before you continue, check on perplexity.ai:\n  1. Settings, Devices: every device is set to Never, or none is listed.\n  2. Settings, Usage and credits: auto-refill is off, or you accept that it can charge you.\nPerplexity can also use any service linked to your account. Whether to link them is your choice.');
  if ((await ask('Type yes if both are true: ')).trim().toLowerCase() !== 'yes') throw new ResearchRefused('Setup stopped. Nothing was sent.');
  console.error('Checking the Perplexity program. This is free. You will then be asked to approve one small test question, which uses a little of your Perplexity allowance.');
  const { outcome, readiness } = await setUpResearch(executable, { approver: new TerminalApprover() });
  const status = report(outcome);
  if (!readiness) { console.error('Automatic research is NOT set up, because the program did not finish the test normally. The message above says why.'); return 1; }
  new WorkstationStore().recordResearchSetup(readiness);
  console.error('Automatic research is set up for 30 days, or until the Perplexity program or account changes. Use: ccon research --execute');
  return status;
}

/** One research question: automatic once it is set up here, otherwise by hand. */
export async function researchCommand(args: readonly string[]): Promise<number> {
  let execute = false; let lane: ResearchLane = 'auto'; let minutes: number | undefined;
  const setup = args.length === 1 && args[0] === '--setup';
  if (!setup) for (let index = 0; index < args.length; index += 1) {
    const value = args[index + 1];
    if (args[index] === '--execute') execute = true;
    else if (args[index] === '--lane' && (RESEARCH_LANES as readonly (string | undefined)[]).includes(value)) { lane = value as ResearchLane; index += 1; }
    else if (args[index] === '--timeout-minutes' && value !== undefined && /^[1-9]\d?$/.test(value) && Number(value) <= 60) { minutes = Number(value); index += 1; }
    // The argument is not repeated: it may be the question itself.
    else { console.error(`ERROR research.option: option ${index + 1} is not accepted here. Research takes no repository, file, run, risk or question as an option.\n${USAGE}`); return 2; }
  }
  try {
    if (setup) return await setUp();
    // Without a setup on this computer, no Perplexity program is looked for or run.
    const readiness = lane === 'manual' ? undefined : new WorkstationStore().researchSetup();
    const question = await readQuestion();
    if (!execute) {
      const task = researchTask({ question });
      console.log(terminalSafeJson({ execute: false, question: task.objective, lane, wouldUse: readiness ? 'cli, if every check passes' : 'manual', ...(readiness ? {} : { reason: lane === 'manual' ? 'You chose manual research.' : RESEARCH_NOT_SET_UP }), note: 'Nothing was recorded, started or sent. Add --execute to continue.' }));
      return 0;
    }
    return report(await runResearch({ question }, { lane, ...(minutes ? { minutes } : {}), approver: new TerminalApprover(), ...(readiness ? { client: { executable: resolveExecutable('perplexity').path ?? 'not-found', readiness } } : {}) }));
  } catch (error) {
    if (!(error instanceof ResearchRefused)) throw error;
    console.error(terminalText(`ERROR research.refused: ${error.message}`).text);
    return 1;
  }
}
