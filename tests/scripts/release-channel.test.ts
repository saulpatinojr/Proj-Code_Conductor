import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// Release channel (odd minor = Marketplace pre-release) and the standalone CLI asset's version
// check (ADR 0034). Each script runs as the Release workflow runs it, in a child process.
const SPAWN_TIMEOUT_MS = 15_000;
const temps: string[] = [];
afterEach(() => { for (const temp of temps.splice(0)) rmSync(temp, { recursive: true, force: true }); });
const scratch = (): string => { const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cc-release-channel-'))); temps.push(dir); return dir; };
const node = (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  spawnSync(process.execPath, args, { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, ...options });

describe('scripts/release-channel.mjs', () => {
  it.each([
    ['0.2.1', 'false'], ['0.3.0', 'true'], ['1.0.0', 'false'], ['1.11.4', 'true'], ['2.10.0', 'false'],
  ])('derives the channel of %s (prerelease=%s)', (version, prerelease) => {
    const result = node([resolve('scripts/release-channel.mjs'), version]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`version=${version}\nprerelease=${prerelease}\n`);
  });

  it('reads apps/vscode/package.json by default, from any working directory', () => {
    const version = (JSON.parse(readFileSync('apps/vscode/package.json', 'utf8')) as { version: string }).version;
    const result = node([resolve('scripts/release-channel.mjs')], { cwd: scratch() });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`version=${version}\n`);
  });

  it.each(['0.3', 'v0.3.0', '0.3.0-beta.1', '01.3.0', ''])('refuses %j, which is not a MAJOR.MINOR.PATCH extension version', (version) => {
    const result = node([resolve('scripts/release-channel.mjs'), version]);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Not a MAJOR.MINOR.PATCH extension version');
  });
});

describe('scripts/package-vscode.mjs release channel', () => {
  // A scratch copy of the layout: the channel is checked before any build input or vsce.
  function packageWith(version: string, args: string[]) {
    const repo = scratch();
    mkdirSync(join(repo, 'scripts'));
    mkdirSync(join(repo, 'apps', 'vscode'), { recursive: true });
    for (const script of ['package-vscode.mjs', 'release-channel.mjs']) cpSync(resolve('scripts', script), join(repo, 'scripts', script));
    writeFileSync(join(repo, 'apps', 'vscode', 'package.json'), JSON.stringify({ version }));
    return node([join(repo, 'scripts', 'package-vscode.mjs'), ...args], { env: { ...process.env, VSCE_PUBLISHER: 'code-conductor-test' } });
  }

  it('refuses an odd minor version packaged without --pre-release', () => {
    const result = packageWith('0.3.0', []);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('0.3.0 has an odd minor version, which is a pre-release: pass --pre-release');
  });

  it('refuses --pre-release for an even minor version', () => {
    const result = packageWith('0.2.1', ['--pre-release']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('--pre-release was given, but 0.2.1 has an even minor version');
  });

  it('refuses an unknown argument', () => {
    const result = packageWith('0.2.1', ['--prerelease']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Unsupported argument(s): --prerelease');
  });

  it.each([['0.3.0', ['--pre-release']], ['0.2.1', []]])('accepts the matching channel for %s and goes on to the build inputs', (version, args) => {
    const result = packageWith(version, args);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Missing VS Code release input dist/extension.js');
  });
});

describe('scripts/package-cli.mjs and the CLI asset smoke (--cli)', () => {
  // A stand-in extracted package whose ccon answers the smoke's commands and reports `reports`.
  function extension(declared: string, reports: string): string {
    const dir = join(scratch(), 'extension');
    mkdirSync(join(dir, 'dist'), { recursive: true });
    mkdirSync(join(dir, 'defaults'));
    mkdirSync(join(dir, 'schema'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'code-conductor-vscode', version: declared, type: 'module' }));
    writeFileSync(join(dir, 'LICENSE.txt'), 'Apache-2.0\n');
    writeFileSync(join(dir, 'dist', 'extension.js'), '');
    writeFileSync(join(dir, 'defaults', 'manifest.json'), JSON.stringify({ version: 1, files: {} }));
    writeFileSync(join(dir, 'schema', 'contracts.schema.json'), '{}');
    writeFileSync(join(dir, 'dist', 'ccon.js'), [
      'const [command] = process.argv.slice(2);',
      "if (command === 'workspace-validate') console.log(JSON.stringify({ ok: true, mode: 'workspace', sources: [1, 2, 3, 4, 5, 6, 7] }));",
      `else if (command === 'version') console.log(${JSON.stringify(reports)});`,
      "else if (command === 'worktrees') console.log('No Architect Code Conductor agent worktrees recorded in stored runs.');",
      'else process.exit(2);',
      '',
    ].join('\n'));
    return dir;
  }

  function stageAndSmoke(declared: string, reports: string, expected: string) {
    const out = scratch();
    const staged = node([resolve('scripts/package-cli.mjs'), '--extension', extension(declared, reports), '--out', out]);
    expect(staged.status, staged.stderr).toBe(0);
    const stage = join(out, `code-conductor-ccon-${declared}`);
    expect(staged.stdout.trim()).toBe(stage);
    return { stage, smoke: node([resolve('scripts/smoke-vscode-bundle.mjs'), '--cli', stage, '--expect-version', expected]) };
  }

  it('stages only the runtime, its defaults, schema and license, and passes when ccon reports the release version', () => {
    const { stage, smoke } = stageAndSmoke('0.3.0', '0.3.0', '0.3.0');
    expect(smoke.status, smoke.stderr).toBe(0);
    expect(smoke.stdout).toContain('Standalone CLI asset runtime/defaults: PASS');
    expect(JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'))).toMatchObject({ name: 'code-conductor-ccon', version: '0.3.0', private: true, type: 'module' });
    expect(readFileSync(join(stage, 'LICENSE.txt'), 'utf8')).toBe('Apache-2.0\n');
  });

  it('fails when ccon version differs from the version the release is cut for', () => {
    const { smoke } = stageAndSmoke('0.3.0', '0.3.0', '0.3.1');
    expect(smoke.status).not.toBe(0);
    expect(smoke.stderr).toContain('ccon version printed 0.3.0, but the release is for 0.3.1');
  });

  it('fails when the bundled runtime reports another version than its package', () => {
    const { smoke } = stageAndSmoke('0.3.0', '0.2.1', '0.3.0');
    expect(smoke.status).not.toBe(0);
    expect(smoke.stderr).toContain('ccon version printed 0.2.1, but the package declares 0.3.0');
  });

  it('refuses --cli without --expect-version', () => {
    const { stage } = stageAndSmoke('0.3.0', '0.3.0', '0.3.0');
    const result = node([resolve('scripts/smoke-vscode-bundle.mjs'), '--cli', stage]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('--cli needs --expect-version');
  });
});
