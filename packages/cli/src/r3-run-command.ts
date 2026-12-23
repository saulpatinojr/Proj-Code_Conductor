import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Approver } from '@code-conductor/policy';
import { qualifyProtectedR3, runProtectedR3Assignment, type ProtectedR3WindowsSandbox } from '@code-conductor/runtime';
import { TerminalApprover } from './approval-prompt.js';
import { terminalSafeJson, terminalText } from './terminal-text.js';

/**
 * `ccon r3-run`: the R3 protected execution path. With `--qualify` it only reports the Windows
 * Sandbox qualification and runner profile digest (read-only, starts nothing). Otherwise it runs
 * one reviewed R3 assignment's fixed offline operation in Windows Sandbox after the owner approves
 * the one-use grant in this terminal and signs that exact launch with Windows Hello. `build` and
 * `test` also need `--toolchain <dir>`, the owner-staged offline toolchain (Start-R3Run.ps1 makes it).
 */
export const R3_RUN_USAGE = 'Usage: ccon r3-run --qualify --owner-hello-sha256 <sha256>\n       ccon r3-run <assignment.json> --verify <review-sha256> --operation synthetic-canary --timeout <seconds> --max-output <bytes> --runner-profile <sha256> --owner-hello-sha256 <sha256>\n       ccon r3-run <assignment.json> --verify <review-sha256> --operation <build|test> --timeout <seconds> --max-output <bytes> --runner-profile <sha256> --owner-hello-sha256 <sha256> --toolchain <dir>';

const REQUIRED_OPTIONS = ['--verify', '--operation', '--timeout', '--max-output', '--runner-profile', '--owner-hello-sha256'] as const;
const RUN_OPTIONS = [...REQUIRED_OPTIONS, '--toolchain'] as const;
type RequiredOption = typeof REQUIRED_OPTIONS[number];
type RunOption = typeof RUN_OPTIONS[number];

export interface R3RunInput { assignmentFile: string; values: Record<RequiredOption, string> & { '--toolchain'?: string } }

/** Parses `r3-run` arguments. Unknown, missing or repeated options refuse. */
export function parseR3RunArgs(args: readonly string[]): { qualify: string } | R3RunInput | string {
  if (args[0] === '--qualify') {
    if (args.length !== 3 || args[1] !== '--owner-hello-sha256' || !args[2]) return R3_RUN_USAGE;
    return { qualify: args[2] };
  }
  const file = args[0];
  if (!file || file.startsWith('--') || (args.length !== 1 + REQUIRED_OPTIONS.length * 2 && args.length !== 1 + RUN_OPTIONS.length * 2)) return R3_RUN_USAGE;
  const values: Partial<Record<RunOption, string>> = {};
  for (let index = 1; index < args.length; index += 2) {
    const key = args[index] as RunOption;
    const value = args[index + 1];
    if (!RUN_OPTIONS.includes(key) || value === undefined || value.startsWith('--') || key in values) return `Unexpected or repeated argument: ${String(args[index])}\n${R3_RUN_USAGE}`;
    values[key] = value;
  }
  if (REQUIRED_OPTIONS.some((key) => values[key] === undefined)) return R3_RUN_USAGE;
  const operation = values['--operation'];
  if (typeof operation !== 'string' || !['synthetic-canary', 'build', 'test'].includes(operation)) return `Unsupported R3 operation: ${String(operation)}\n${R3_RUN_USAGE}`;
  if ((operation === 'build' || operation === 'test') !== (values['--toolchain'] !== undefined)) {
    return `The ${operation} operation requires --toolchain, and synthetic-canary does not accept it.\n${R3_RUN_USAGE}`;
  }
  return { assignmentFile: file, values: values as R3RunInput['values'] };
}

const integer = (value: string): number => (/^\d{1,7}$/.test(value) ? Number(value) : Number.NaN);

export interface R3RunDependencies {
  harnessRoot?: string;
  approver?: Approver;
  windowsSandbox?: Partial<ProtectedR3WindowsSandbox>;
  print?: (text: string) => void;
  printError?: (text: string) => void;
}

export async function r3Run(args: string[], dependencies: R3RunDependencies = {}): Promise<number> {
  const print = dependencies.print ?? ((text: string) => { console.log(text); });
  const printError = dependencies.printError ?? ((text: string) => { console.error(text); });
  const harnessRoot = dependencies.harnessRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tests', 'r3-harness');
  const parsed = parseR3RunArgs(args);
  if (typeof parsed === 'string') { printError(parsed); return 2; }
  const sandbox = (hello: string): ProtectedR3WindowsSandbox => ({ ...dependencies.windowsSandbox, harnessRoot, ownerHelloPublicKeySha256: hello });
  try {
    if ('qualify' in parsed) {
      const result = await qualifyProtectedR3(sandbox(parsed.qualify));
      print(terminalSafeJson({ qualified: !result.problems.length, runnerProfile: result.runnerProfile, problems: result.problems, qualification: result.qualification, note: 'Read-only: no guest was started and nothing was approved. Record runnerProfile.sha256 independently before using --runner-profile.' }));
      return result.problems.length ? 1 : 0;
    }
    const { values } = parsed;
    const timeoutSeconds = integer(values['--timeout']);
    const maxOutputBytes = integer(values['--max-output']);
    const outcome = await runProtectedR3Assignment({
      assignmentFile: resolve(parsed.assignmentFile), reviewSha256: values['--verify'], operation: values['--operation'],
      limits: { timeoutMs: Number.isSafeInteger(timeoutSeconds) ? timeoutSeconds * 1000 : Number.NaN, maxOutputBytes },
      trustedRunnerProfileSha256: values['--runner-profile'],
      ...(values['--toolchain'] !== undefined ? { offlineToolchainDir: resolve(values['--toolchain']) } : {}),
      windowsSandbox: sandbox(values['--owner-hello-sha256']),
      approver: dependencies.approver ?? new TerminalApprover(),
    });
    print(terminalSafeJson(outcome));
    return outcome.status === 'completed' ? 0 : outcome.status === 'refused' ? 3 : 1;
  } catch (error) {
    printError(`ERROR r3-run.failed: ${terminalText(error instanceof Error ? error.message : String(error)).text}`);
    return 1;
  }
}
