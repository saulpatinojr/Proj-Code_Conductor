import { describe, expect, it } from 'vitest';
import { parseR3RunArgs, r3Run, R3_RUN_USAGE } from '../../packages/cli/src/r3-run-command.js';

const run = ['a.json', '--verify', 'a'.repeat(64), '--operation', 'synthetic-canary', '--timeout', '120', '--max-output', '4096', '--runner-profile', 'b'.repeat(64), '--owner-hello-sha256', 'c'.repeat(64)];

describe('ccon r3-run arguments', () => {
  it('accepts the read-only qualify form and the complete run form', () => {
    expect(parseR3RunArgs(['--qualify', '--owner-hello-sha256', 'c'.repeat(64)])).toEqual({ qualify: 'c'.repeat(64) });
    expect(parseR3RunArgs(run)).toMatchObject({ assignmentFile: 'a.json', values: { '--operation': 'synthetic-canary', '--timeout': '120' } });
  });

  it.each(['build', 'test'] as const)('accepts the fixed offline %s operation only with its staged toolchain', (operation) => {
    const args = [...run];
    args[4] = operation;
    args.push('--toolchain', 'C:\\r3\\toolchain');
    expect(parseR3RunArgs(args)).toMatchObject({ values: { '--operation': operation, '--toolchain': 'C:\\r3\\toolchain' } });
  });

  it.each([
    ['no arguments', []],
    ['a missing option', run.slice(0, -2)],
    ['a repeated option', [...run.slice(0, -2), '--verify', 'a'.repeat(64)]],
    ['an unknown option', [...run.slice(0, -2), '--network', 'on']],
    ['an unknown operation', [...run.slice(0, -2), '--operation', 'shell']],
    ['an offline operation without a toolchain', run.map((value, index) => index === 4 ? 'build' : value)],
    ['a synthetic operation with an offline toolchain', [...run, '--toolchain', 'C:\\r3\\toolchain']],
    ['qualify with extra input', ['--qualify', '--owner-hello-sha256', 'c'.repeat(64), 'extra']],
  ])('refuses %s', (_name, args) => {
    expect(typeof parseR3RunArgs(args)).toBe('string');
  });

  it('exits 2 with usage and starts nothing on invalid arguments', async () => {
    const errors: string[] = [];
    expect(await r3Run(['--qualify'], { printError: (text) => errors.push(text), print: () => undefined })).toBe(2);
    expect(errors.join('\n')).toContain(R3_RUN_USAGE.split('\n')[0]!);
  });
});
