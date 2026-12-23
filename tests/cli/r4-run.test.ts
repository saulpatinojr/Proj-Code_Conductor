import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { TerminalApprover } from '../../packages/cli/src/approval-prompt.js';
import { parseR4RunArgs, r4Run, R4_RUN_USAGE } from '../../packages/cli/src/r4-run-command.js';
import { localMarkerR4Adapter } from '../../packages/runtime/src/protected-r4.js';

const temporary: string[] = [];
const KEY = (() => {
  const jwk = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
  const e = Buffer.from(jwk.e!, 'base64url');
  const n = Buffer.from(jwk.n!, 'base64url');
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0x31415352, 0); header.writeUInt32LE(n.length * 8, 4); header.writeUInt32LE(e.length, 8); header.writeUInt32LE(n.length, 12);
  return Buffer.concat([header, e, n]);
})();
const KEY_SHA = createHash('sha256').update(KEY).digest('hex');
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('ccon r4-run arguments', () => {
  it('accepts the plan form and the complete execute form', () => {
    expect(parseR4RunArgs(['a.json', '--plan'])).toEqual({ declarationFile: 'a.json', mode: 'plan' });
    expect(parseR4RunArgs(['a.json', '--plan-sha256', 'a'.repeat(64), '--owner-hello-sha256', 'b'.repeat(64)]))
      .toEqual({ declarationFile: 'a.json', mode: 'execute', planSha256: 'a'.repeat(64), ownerHelloSha256: 'b'.repeat(64) });
  });

  it.each([
    ['no arguments', []],
    ['no declaration', ['--plan']],
    ['a missing option', ['a.json', '--plan-sha256', 'a'.repeat(64)]],
    ['a repeated option', ['a.json', '--plan-sha256', 'a'.repeat(64), '--plan-sha256', 'a'.repeat(64)]],
    ['an unknown option', ['a.json', '--plan-sha256', 'a'.repeat(64), '--yes', 'true']],
    ['plan with extra input', ['a.json', '--plan', 'extra']],
  ])('refuses %s', (_name, args) => {
    expect(typeof parseR4RunArgs(args)).toBe('string');
  });

  it('exits 2 with usage on invalid arguments', async () => {
    const errors: string[] = [];
    expect(await r4Run([], { printError: (text) => errors.push(text), print: () => undefined })).toBe(2);
    expect(errors.join('\n')).toContain(R4_RUN_USAGE.split('\n')[0]!);
  });

  it('cannot be approved from a non-interactive terminal and leaves the target untouched', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cc-r4-cli-'));
    temporary.push(root);
    const target = join(root, 'target');
    mkdirSync(target);
    const file = join(root, 'action.json');
    writeFileSync(file, JSON.stringify({
      version: 1, actionId: 'local-marker-canary', adapter: 'local-marker',
      target: { kind: 'local-directory', identifier: resolve(target) },
      identity: { provider: 'local-os', principal: 'canary-owner' },
      operation: { name: 'create-marker', parameters: { marker: 'ccon-r4-canary-cli.txt' } },
      blastRadius: 'One new file in the target directory.',
      recovery: { plan: 'Remove the marker file.', trigger: 'always' },
    }));
    const outputs: string[] = [];
    const dependencies = {
      adapters: [localMarkerR4Adapter({ protectedRoots: [join(root, 'repo')], currentUser: () => 'canary-owner' })],
      evidenceRoot: join(root, 'evidence'),
      print: (text: string) => outputs.push(text), printError: (text: string) => outputs.push(text),
      ownerPresence: { publicKey: () => KEY, sign: async () => { throw new Error('Hello must not be reached'); } },
    };
    expect(await r4Run([file, '--plan'], dependencies)).toBe(0);
    const planned = JSON.parse(outputs.pop()!) as { planSha256: string };
    // Not a TTY: the terminal approver cannot ask, so nothing is approved.
    const approver = new TerminalApprover(new PassThrough(), new PassThrough());
    const code = await r4Run([file, '--plan-sha256', planned.planSha256, '--owner-hello-sha256', KEY_SHA], { ...dependencies, approver });
    expect(code).toBe(3);
    const refused = JSON.parse(outputs.pop()!) as { status: string; grantConsumed: boolean; sideEffectStarted: boolean; blocker: string };
    expect(refused).toMatchObject({ status: 'refused', grantConsumed: false, sideEffectStarted: false });
    expect(refused.blocker).toContain('no interactive approver was available');
    expect(readdirSync(target)).toEqual([]);
  });
});
