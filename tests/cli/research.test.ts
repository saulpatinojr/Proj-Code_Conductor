import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// The built CLI with a `perplexity` first on PATH that records being run. Nothing may
// run it before the person has set the lane up.
const HOME = mkdtempSync(join(tmpdir(), 'cc-research-cli-'));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
const BIN = join(HOME, 'bin');
mkdirSync(BIN);
writeFileSync(join(BIN, 'perplexity'), `#!/bin/sh\ntouch '${join(HOME, 'RAN')}'\n`);
chmodSync(join(BIN, 'perplexity'), 0o755);
const cli = (input: string, ...args: string[]) => spawnSync(process.execPath, [resolve('packages/cli/dist/index.js'), ...args], { encoding: 'utf8', input, env: { ...process.env, PATH: `${BIN}${delimiter}${process.env.PATH ?? ''}`, CODE_CONDUCTOR_HOME: HOME } });

describe('ccon research before setup', () => {
  it('only shows the plan without --execute', () => {
    const result = cli('What changed in Postgres 18?\n', 'research');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ execute: false, question: 'What changed in Postgres 18?', wouldUse: 'manual' });
    expect(existsSync(join(HOME, 'runs'))).toBe(false);
  });

  it('records manual research and hands over only the question', () => {
    const result = cli('What changed in Postgres 18?\n', 'research', '--execute');
    expect(result.status, result.stderr).toBe(0);
    const outcome = JSON.parse(result.stdout) as { manifestPath: string; next: string };
    expect(outcome).toMatchObject({ lane: 'manual', status: 'awaiting_external', research: { started: 'no' } });
    expect(JSON.parse(readFileSync(outcome.manifestPath, 'utf8'))).toMatchObject({ mergeDecision: { decision: 'human_required' } });
    const handoff = cli('', ...outcome.next.split(' ').slice(1));
    expect(handoff.status, handoff.stderr).toBe(0);
    expect(handoff.stdout).toContain('Question: What changed in Postgres 18?');
    expect(handoff.stdout).not.toMatch(/AGENTS\.md|Run risk/);
    expect(handoff.stdout).not.toContain(process.cwd());
  });

  it('refuses the program lane, a question given as an option, and every repository or risk option', () => {
    expect(cli('q', 'research', '--execute', '--lane', 'cli')).toMatchObject({ status: 1, stderr: expect.stringContaining('not set up on this computer') as unknown });
    for (const args of [['--objective', 'private words'], ['private words'], ['--repo', '.'], ['--risk', 'R3'], ['--run', 'CC-1'], ['--timeout-minutes', '61'], ['--lane', 'paid']]) {
      const result = cli('q', 'research', ...args);
      expect(result.status, args.join(' ')).toBe(2);
      expect(result.stdout + result.stderr).not.toContain('private words');
    }
    expect(cli('   ', 'research', '--execute').stderr).toContain('Research needs a question');
  });

  it('says in Doctor that the lane is not set up, needs a terminal for setup, and never runs a perplexity program', () => {
    expect(cli('', 'doctor', '.').stdout).toContain('INFO research-lane perplexity: manual-pro.');
    expect(cli('yes\n', 'research', '--setup')).toMatchObject({ status: 1, stderr: expect.stringContaining('run it yourself in a terminal') as unknown });
    expect(existsSync(join(HOME, 'RAN'))).toBe(false);
  });
});

describe('a research run that may already have been sent', () => {
  it('is not handed over again and is kept by cleanup', () => {
    const dir = join(HOME, 'runs', 'CC-crashed'); mkdirSync(dir, { recursive: true });
    const assignment = { id: 'A-1', taskId: 'T-1', agentId: 'researcher-perplexity', role: 'researcher', stance: 'neutral', provider: 'perplexity', harness: 'perplexity', surface: 'cli', billingChannel: 'subscription', authority: ['observe'], dependsOn: [] };
    const task = { id: 'T-1', objective: 'Private wording', acceptanceCriteria: [], risk: 'R1', constraints: [], createdAt: '2026-12-26T00:00:00.000Z' };
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ runId: 'CC-crashed', task, assignments: [assignment], results: [], gates: [] }));
    writeFileSync(join(dir, 'research-submission.json'), JSON.stringify({ version: 1, runId: 'CC-crashed', at: task.createdAt, promptSha256: 'a', approvalDigest: 'b', state: 'about_to_send', acknowledges: [] }));
    const old = new Date(Date.now() - 5 * 86_400_000); utimesSync(join(dir, 'manifest.json'), old, old);
    const handoff = cli('', 'handoff', '--run', 'CC-crashed', '--assignment', 'A-1');
    expect(handoff.status).toBe(1);
    expect(handoff.stdout).toBe('');
    expect(handoff.stderr).toContain('may already have been sent');
    expect(cli('', 'runs', '--older-than', '1', '--apply').stdout).toMatch(/KEEP CC-crashed/);
    expect(existsSync(join(dir, 'manifest.json'))).toBe(true);
  });
});

// `script` gives the CLI a real terminal, so the whole path a person takes is exercised.
const hasScript = process.platform === 'linux' && spawnSync('script', ['--version']).status === 0;
describe.skipIf(!hasScript)('ccon research --setup in a terminal', () => {
  it('asks, tests once with approval, records the setup and then answers a question', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cc-research-pty-')); const bin = join(home, 'bin'); mkdirSync(bin);
    copyFileSync(resolve('tests/fixtures/fake-perplexity.sh'), join(bin, 'perplexity')); chmodSync(join(bin, 'perplexity'), 0o755);
    copyFileSync(resolve('tests/fixtures/fake-perplexity.mjs'), join(bin, 'fake-perplexity.mjs'));
    const id = '00000000-0000-4000-8000-000000000001';
    writeFileSync(join(bin, 'scenario.json'), JSON.stringify({ events: [{ type: 'session.started', thread_id: id, web_url: `https://www.perplexity.ai/computer/tasks/${id}`, target: 'cloud' }, { type: 'item.completed', item: { id: 'i', kind: 'answer_markdown', markdown: 'Node.js 24.\nCC_RESULT_JSON:{"status":"completed","evidence":[],"risks":[],"blockers":[],"notVerified":[]}' } }, { type: 'turn.completed', status: 'completed' }] }));
    const terminal = (command: string, answers: Array<[RegExp, string | ((shown: string) => string)]>): Promise<{ text: string; code: number | null }> => new Promise((done) => {
      const child = spawn('script', ['-qec', `${process.execPath} ${resolve('packages/cli/dist/index.js')} ${command}`, '/dev/null'], { env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, CODE_CONDUCTOR_HOME: home, TERM: 'dumb' } });
      let text = ''; let next = 0;
      child.stdout.on('data', (chunk: Buffer) => {
        text += chunk.toString();
        const step = answers[next];
        if (step?.[0].test(text)) { next += 1; const reply = typeof step[1] === 'string' ? step[1] : step[1](text); setTimeout(() => child.stdin.write(`${reply}\r`), 400); }
      });
      child.on('close', (code) => done({ text, code }));
    });
    const code = (text: string): string => [...text.matchAll(/Type ([0-9a-f]{6}) to approve/g)].at(-1)![1]!;
    try {
      const setup = await terminal('research --setup', [[/Type yes if both are true: $/, 'yes'], [/Type [0-9a-f]{6} to approve these 2 action\(s\); anything else denies: /, code]]);
      expect(setup.text).toContain('Automatic research is set up for 30 days');
      expect(setup.code).toBe(0);
      expect(readFileSync(join(home, 'workstation.json'), 'utf8')).not.toContain('owner@');
      const doctor = spawnSync(process.execPath, [resolve('packages/cli/dist/index.js'), 'doctor', '.'], { encoding: 'utf8', env: { ...process.env, CODE_CONDUCTOR_HOME: home } });
      expect(doctor.stdout).toContain('OK research-lane perplexity: cli-subscription');
      const run = await terminal('research --execute', [[/nothing confidential\): $/, 'What is Node.js?'], [/Type [0-9a-f]{6} to approve these 2 action\(s\); anything else denies: /, code]]);
      expect(run.text).toMatch(/"lane": "cli"[\s\S]*"status": "completed"/);
      expect(run.text).toMatch(/--- Answer from Perplexity \(unchecked\) ---\s+Node\.js 24\.\s+--- End of answer/);
      expect(readFileSync(join(bin, 'calls.jsonl'), 'utf8').split('\n').filter((line) => line.includes('"exec"'))).toHaveLength(2);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 60_000);
});
