import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { conductorHome } from '@code-conductor/core/home';
import type { Approver } from '@code-conductor/policy';
import {
  localMarkerR4Adapter, refusedCloudR4Adapter, runProtectedR4Action, windowsHelloR4OwnerPresence,
  type ProtectedR4Outcome, type R4Adapter, type R4OwnerPresence,
} from '@code-conductor/runtime';
import { TerminalApprover } from './approval-prompt.js';
import { terminalSafeJson, terminalText } from './terminal-text.js';

/**
 * `ccon r4-run`: the R4 protected action path. `--plan` prepares and records the plan for one
 * declared action with no side effect. With `--plan-sha256` it re-plans, requires the plan you
 * reviewed, asks you in this terminal to approve that exact action, requires a fresh Windows
 * Hello signature, then executes it once, verifies it and runs its recovery step.
 */
export const R4_RUN_USAGE = 'Usage: ccon r4-run <action.json> --plan\n       ccon r4-run <action.json> --plan-sha256 <sha256> --owner-hello-sha256 <sha256>';

export type R4RunInput =
  | { declarationFile: string; mode: 'plan' }
  | { declarationFile: string; mode: 'execute'; planSha256: string; ownerHelloSha256: string };

/** Parses `r4-run` arguments. Unknown, missing or repeated options refuse. */
export function parseR4RunArgs(args: readonly string[]): R4RunInput | string {
  const file = args[0];
  if (!file || file.startsWith('--')) return R4_RUN_USAGE;
  if (args.length === 2 && args[1] === '--plan') return { declarationFile: file, mode: 'plan' };
  if (args.length !== 5) return R4_RUN_USAGE;
  const values: Record<string, string> = {};
  for (let index = 1; index < args.length; index += 2) {
    const key = args[index]!;
    const value = args[index + 1];
    if (!['--plan-sha256', '--owner-hello-sha256'].includes(key) || value === undefined || value.startsWith('--') || key in values) return `Unexpected or repeated argument: ${key}\n${R4_RUN_USAGE}`;
    values[key] = value;
  }
  return { declarationFile: file, mode: 'execute', planSha256: values['--plan-sha256']!, ownerHelloSha256: values['--owner-hello-sha256']! };
}

export interface R4RunDependencies {
  harnessRoot?: string;
  repositoryRoot?: string;
  adapters?: readonly R4Adapter[];
  approver?: Approver;
  ownerPresence?: R4OwnerPresence;
  evidenceRoot?: string;
  print?: (text: string) => void;
  printError?: (text: string) => void;
}

/** The adapters this build ships: the owner-local marker canary and refused cloud placeholders. */
export function defaultR4Adapters(repositoryRoot: string): R4Adapter[] {
  return [
    localMarkerR4Adapter({ protectedRoots: [repositoryRoot, conductorHome()] }),
    refusedCloudR4Adapter('azure'), refusedCloudR4Adapter('aws'), refusedCloudR4Adapter('google-cloud'),
  ];
}

export function r4ExitCode(outcome: ProtectedR4Outcome): number {
  return outcome.status === 'planned' || outcome.status === 'completed' ? 0 : outcome.status === 'refused' ? 3 : 1;
}

export async function r4Run(args: string[], dependencies: R4RunDependencies = {}): Promise<number> {
  const print = dependencies.print ?? ((text: string) => { console.log(text); });
  const printError = dependencies.printError ?? ((text: string) => { console.error(text); });
  const repositoryRoot = dependencies.repositoryRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const harnessRoot = dependencies.harnessRoot ?? resolve(repositoryRoot, 'tests', 'r3-harness');
  const parsed = parseR4RunArgs(args);
  if (typeof parsed === 'string') { printError(parsed); return 2; }
  try {
    const outcome = await runProtectedR4Action({
      declarationFile: resolve(parsed.declarationFile),
      adapters: dependencies.adapters ?? defaultR4Adapters(repositoryRoot),
      mode: parsed.mode,
      ...(dependencies.evidenceRoot ? { evidenceRoot: dependencies.evidenceRoot } : {}),
      ...(parsed.mode === 'execute' ? {
        expectedPlanSha256: parsed.planSha256,
        ownerHelloPublicKeySha256: parsed.ownerHelloSha256,
        ownerPresence: dependencies.ownerPresence ?? windowsHelloR4OwnerPresence({ harnessRoot }),
        approver: dependencies.approver ?? new TerminalApprover(),
      } : {}),
    });
    print(terminalSafeJson(outcome));
    return r4ExitCode(outcome);
  } catch (error) {
    printError(`ERROR r4-run.failed: ${terminalText(error instanceof Error ? error.message : String(error)).text}`);
    return 1;
  }
}
