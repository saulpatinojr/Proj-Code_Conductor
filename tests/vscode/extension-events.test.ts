import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { RunStore } from '../../packages/evidence/src/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
const host = vi.hoisted(() => ({
  watchers: [] as any[], pickOptions: [] as any[], trusted: true, remoteName: undefined as string | undefined, cloneTaskExecutions: false, dialogs: [] as any[], picks: [] as any[], opened: [] as any[], tasks: [] as any[], folders: [] as any[], commands: new Map<string, (...args: any[]) => any>(), trees: new Map<string, any>(), providers: new Map<string, any>(), documents: new Map<string, any>(), listeners: new Map<string, (event: any) => any>(), changes: [] as any[], prompts: 0,
}));
vi.mock('vscode', async () => {
  const { URI } = await import('vscode-uri');
  const disposable = () => ({ dispose() {} });
  const listen = (key: string) => (fn: (event: any) => any) => { host.listeners.set(key, fn); return disposable(); };
  return {
    Uri: URI, env: { get remoteName() { return host.remoteName; }, openExternal: async () => false },
    TreeItem: class { constructor(public label: string) {} }, ThemeIcon: class {}, ThemeColor: class {},
    MarkdownString: class { appendText() {} },
    EventEmitter: class { handlers = new Set<(value: any) => void>(); event = (handler: (value: any) => void) => { this.handlers.add(handler); return { dispose: () => this.handlers.delete(handler) }; }; fire(value: any) { host.changes.push(value); for (const handler of this.handlers) handler(value); } },
    TreeItemCollapsibleState: { Expanded: 2, Collapsed: 1, None: 0 }, StatusBarAlignment: { Left: 1 },
    TaskScope: { Workspace: 1 }, TaskRevealKind: { Always: 1 }, TaskPanelKind: { Dedicated: 1 },
    Task: class { presentationOptions = {}; constructor(public definition: any, public scope?: any, public name?: string, public source?: string, public execution?: any) {} }, ProcessExecution: class { constructor(public process?: string, public args?: string[], public options?: any) {} }, RelativePattern: class { constructor(public base: string, public pattern: string) {} },
    extensions: { getExtension: () => undefined },
    workspace: {
      get isTrusted() { return host.trusted; }, get textDocuments() { return [...host.documents.values()]; }, get workspaceFolders() { return host.folders; },
      registerTextDocumentContentProvider: (scheme: string, provider: any) => { host.providers.set(scheme, provider); return provider.onDidChange?.((uri: any) => { const doc = host.documents.get(uri.toString()); if (doc) doc.text = provider.provideTextDocumentContent(uri); }) ?? disposable(); },
      openTextDocument: async (uri: any) => {
        host.opened.push(uri); const key = uri.toString();
        if (!host.documents.has(key)) host.documents.set(key, { uri, text: host.providers.get(uri.scheme)?.provideTextDocumentContent(uri) ?? '', getText() { return this.text; } });
        return host.documents.get(key);
      },
      onDidChangeWorkspaceFolders: listen('folders'), onDidGrantWorkspaceTrust: listen('trust'),
      createFileSystemWatcher: (pattern: any) => { host.watchers.push(pattern); return { dispose() {}, onDidCreate: listen('fileCreate'), onDidChange: listen('fileChange'), onDidDelete: listen('fileDelete') }; },
    },
    window: {
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      registerTreeDataProvider: (id: string, tree: any) => { host.trees.set(id, tree); return disposable(); },
      showOpenDialog: async () => { host.prompts += 1; return host.dialogs.shift(); },
      showInputBox: async () => { host.prompts += 1; return undefined; },
      showQuickPick: async (items: any[], options?: any) => { host.pickOptions.push(options); const value = host.picks.shift(); return typeof value === 'function' ? value(items) : value === 'first' ? items[0] : value; },
      showTextDocument: async () => {},
      showErrorMessage: vi.fn(), showWarningMessage: vi.fn(), showInformationMessage: vi.fn(),
    },
    commands: {
      registerCommand: (name: string, fn: any) => { host.commands.set(name, fn); return disposable(); },
      executeCommand: async (name: string, ...args: any[]) => host.commands.get(name)?.(...args),
    },
    tasks: {
      onDidStartTask: listen('start'), onDidEndTaskProcess: listen('processEnd'), onDidEndTask: listen('end'),
      executeTask: async (task: any) => {
        host.tasks.push(task);
        // VS Code may clone the Task over RPC. Events can arrive before this promise resolves.
        const execution = { task: { definition: { ...task.definition } } };
        const eventExecution = () => host.cloneTaskExecutions ? { task: { definition: { ...task.definition } } } : execution;
        host.listeners.get('start')!({ execution: eventExecution() });
        host.listeners.get('processEnd')!({ execution: eventExecution(), exitCode: 0 });
        host.listeners.get('end')!({ execution: eventExecution() });
        return execution;
      },
    },
  };
});
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawnSync: vi.fn(() => ({ status: 1 })) }));
import * as knowledge from '../../apps/vscode/src/knowledge.js';
import { activate } from '../../apps/vscode/src/extension.js';
import { savePlan } from '../../packages/apm-adapter/src/install-plan-store.js';
import type { InstallPlan } from '../../packages/apm-adapter/src/install-plan.js';
import { reference } from '../../packages/apm-adapter/src/projection-preview.js';
import { REVIEWED_PACK_PINS } from '../../packages/apm-adapter/src/pins.js';
let temp: string; let subscriptions: any[] = [];
afterEach(() => {
  for (const item of subscriptions) item.dispose(); subscriptions = [];
  if (temp) rmSync(temp, { recursive: true, force: true });
  host.folders = []; host.commands.clear(); host.trees.clear(); host.providers.clear(); host.documents.clear(); host.listeners.clear(); host.changes = [];
  host.trusted = true; host.remoteName = undefined; host.dialogs = []; host.picks = []; host.prompts = 0; host.opened = []; host.tasks = [];
  host.cloneTaskExecutions = false; host.watchers = []; host.pickOptions = [];
  vi.restoreAllMocks();
  vi.unstubAllEnvs(); vi.useRealTimers();
});
async function setup(withStart: boolean) {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-28T01:00:00Z'));
  temp = mkdtempSync(join(tmpdir(), 'cc-host-'));
  const repository = join(temp, 'repository'); mkdirSync(repository);
  const extension = join(temp, 'extension'); mkdirSync(join(extension, 'dist'), { recursive: true }); writeFileSync(join(extension, 'dist/ccon.js'), '');
  vi.stubEnv('CODE_CONDUCTOR_HOME', join(temp, 'home'));
  const runId = 'CC-test'; const runPath = join(temp, 'home/runs', runId); mkdirSync(runPath, { recursive: true });
  const run = { runId, task: { id: 'T', objective: 'Test execution overview', repository, acceptanceCriteria: [], risk: 'R1', constraints: [], createdAt: new Date().toISOString() }, assignments: [{ id: 'A', taskId: 'T', agentId: 'builder', role: 'builder', stance: 'constructive', provider: 'openai', harness: 'codex', billingChannel: 'subscription', authority: ['observe'], dependsOn: [] }], results: [], gates: [] };
  writeFileSync(join(runPath, 'manifest.json'), JSON.stringify(run));
  if (withStart) writeFileSync(join(runPath, 'events.jsonl'), JSON.stringify({ runId, assignmentId: 'A', type: 'assignment.started', at: new Date().toISOString() }) + '\n');
  host.folders = [{ uri: { fsPath: repository }, name: 'repository' }];
  const state = new Map<string, unknown>();
  await activate({ subscriptions, extensionPath: extension, workspaceState: { get: (key: string) => state.get(key), update: async (key: string, value: unknown) => { if (value === undefined) state.delete(key); else state.set(key, value); } } } as any);
  return { runPath, run, state };
}
/** The bundled-CLI arguments a launched task runs (decoded from the bootstrap payload). */
function cliArgs(task: any): string[] { return (JSON.parse(Buffer.from(task.execution.args.at(-1), 'base64url').toString('utf8')) as { args: string[] }).args.slice(1); }
function installPlan(repository: string, pack: 'github-expert-engineer-pack' | 'typescript-distinguished-engineer-pack', digest: string, blocked: string[] = [], action: InstallPlan['action'] = 'add'): InstallPlan {
  return { repository: realpathSync(repository), targets: ['codex'], apmVersion: '0.40.0', action, name: pack, pack: reference(pack), packs: [reference(pack)], metadata: [{ path: 'apm.yml', operation: 'add', afterSha256: 'a'.repeat(64), after: 'name: repository\n' }], projections: [{ path: '.agents/skills/x/SKILL.md', operation: 'add', afterSha256: 'b'.repeat(64), after: '# x\n' }], blocked, audit: { status: 0, outputSha256: 'c'.repeat(64) }, digest, scope: 'staged-install-plan' };
}
function rows() { return host.trees.get('codeConductor.runs').getChildren().map((item: any) => item.node); }
function watcherPath(path: string): string { return path.replace(/\\/g, '/'); }
const apmFound = (state: Map<string, unknown>) => state.set('codeConductor.startupDiscovery', { version: 3, capturedAt: '2026-10-28T01:00:00Z', commands: { apm: true }, extensions: {} });
const labels = (nodes: any[]): string[] => nodes.flatMap((node: any) => [node.label, ...labels(node.children ?? [])]);
describe('extension task, evidence and knowledge events', () => {
  it('explains why orchestrator setup cannot start without a selected trusted repository', async () => {
    await setup(false);
    host.trusted = false;
    await host.commands.get('codeConductor.setupOrchestrator')!();
    const vscode = await import('vscode');
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith('Orchestrator setup requires a trusted workspace.');
    host.trusted = true; host.folders = [];
    await host.commands.get('codeConductor.setupOrchestrator')!();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith('Select an open repository for orchestrator setup.');
  });

  it('opens only manifest-bound evidence for the selected trusted repository and rechecks on refresh', async () => {
    const { run } = await setup(false);
    const store = new RunStore(join(temp, 'home/runs'));
    const evidenceId = 'E-aaaaaaaa-1111'; const stdout = 'Captured native evidence'; const sha256 = createHash('sha256').update(createHash('sha256').update(stdout).digest()).update(createHash('sha256').update('').digest()).digest('hex');
    const source = 'node test.js (/usr/bin/node)';
    store.saveToolOutput(run.runId, { evidenceId, source, stdout, stderr: '', status: 1, timedOut: false, truncated: false, sha256, digestMethod: 'streams' });
    (run.results as any[]).push({ taskId: 'T', assignmentId: 'A', agentId: 'validator', role: 'validator', stance: 'neutral', provider: 'local', harness: 'internal', billingChannel: 'local', status: 'completed', changes: [], tests: [], evidence: [{ id: evidenceId, kind: 'test', source, summary: 'stored', sha256, uri: 'command:untrusted.never-execute' }], findings: [], risks: [], blockers: [], recommendation: 'changes_required' });
    store.saveManifest(run as any);
    await host.commands.get('codeConductor.refreshRuns')!();
    const row = rows().find((row: any) => row.contextValue === 'run').children.find((row: any) => row.label === 'Stored gate evidence');
    expect(row.children[0].command.arguments).toEqual([run.runId, evidenceId]);
    await host.commands.get('codeConductor.openEvidence')!(run.runId, evidenceId);
    const uri = host.opened.at(-1); expect(uri.scheme).toBe('code-conductor-evidence');
    const provider = host.providers.get(uri.scheme);
    const document = host.documents.get(uri.toString());
    expect(document.getText()).toContain(stdout);
    expect(provider.provideTextDocumentContent(uri)).toContain(stdout);
    expect(provider.provideTextDocumentContent(uri)).not.toContain('untrusted.never-execute');
    host.trusted = false; expect(provider.provideTextDocumentContent(uri)).not.toContain(stdout);
    host.trusted = true; host.folders = []; expect(provider.provideTextDocumentContent(uri)).not.toContain(stdout);
    host.folders = [{ uri: { fsPath: run.task.repository }, name: 'repo' }];
    writeFileSync(join(temp, 'home/runs', run.runId, 'tool-output', `${evidenceId}.stdout`), 'changed');
    await host.commands.get('codeConductor.openEvidence')!(run.runId, evidenceId);
    expect(document.getText()).toContain('cannot be verified');
    store.saveToolOutput(run.runId, { evidenceId, source, stdout, stderr: '', status: 1, timedOut: false, truncated: false, sha256, digestMethod: 'streams' });
    host.listeners.get('fileChange')!({ path: watcherPath(join(temp, 'home/runs', run.runId, 'tool-output', `${evidenceId}.stdout`)) });
    await vi.advanceTimersByTimeAsync(151); expect(document.getText()).toContain(stdout);
    const opened = host.opened.length;
    await host.commands.get('codeConductor.openEvidence')!(run.runId, '../manifest'); expect(host.opened).toHaveLength(opened);
  });

  it.skipIf(process.platform !== 'linux')('starts pack preview only after explicit selection and rechecks trust/scope after selection', async () => {
    await setup(false); expect(host.tasks).toHaveLength(0);
    await host.commands.get('codeConductor.previewPacks')!(); expect(host.tasks).toHaveLength(0);
    host.picks = [(items: any[]) => { host.trusted = false; return [items[0]]; }];
    await host.commands.get('codeConductor.previewPacks')!(); expect(host.tasks).toHaveLength(0);
    host.trusted = true;
    host.picks = [(items: any[]) => { host.folders = []; return [items[0]]; }];
    await host.commands.get('codeConductor.previewPacks')!(); expect(host.tasks).toHaveLength(0);
  });
  it.skipIf(process.platform !== 'linux')('launches one preview task for the selected reviewed packs', async () => {
    await setup(false); host.picks = [(items: any[]) => [items[1]]];
    await host.commands.get('codeConductor.previewPacks')!(); expect(host.tasks).toHaveLength(1);
  });
  it.skipIf(process.platform !== 'linux')('plans one reviewed pack in a task and opens only that run\'s saved plan for review', async () => {
    const { run } = await setup(false);
    const repository = run.task.repository;
    savePlan(installPlan(repository, 'github-expert-engineer-pack', '1'.repeat(64)));
    vi.setSystemTime(new Date('2026-10-28T01:05:00Z'));
    host.picks = [(items: any[]) => { savePlan(installPlan(repository, 'github-expert-engineer-pack', '2'.repeat(64))); return items.find((item) => item.pack === 'github-expert-engineer-pack'); }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(host.tasks).toHaveLength(1);
    expect(cliArgs(host.tasks[0])).toEqual(['apm-install', '--plan', '--pack', 'github-expert-engineer-pack', '--repo', repository]);
    const review = host.opened.at(-1);
    expect(review.scheme).toBe('code-conductor-plan');
    expect(review.path).toBe(`/${'2'.repeat(64)}.md`);
    const text = host.documents.get(review.toString()).getText();
    expect(text).toContain('# APM install plan');
    expect(text).toContain('2'.repeat(64));
    expect(text).toContain('It is not approved yet');
  });
  it.skipIf(process.platform !== 'linux')('opens no review when the finished plan task saved no new plan', async () => {
    const { run } = await setup(false);
    savePlan(installPlan(run.task.repository, 'github-expert-engineer-pack', '1'.repeat(64)));
    vi.setSystemTime(new Date('2026-10-28T01:05:00Z'));
    host.picks = ['first'];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(host.tasks).toHaveLength(1);
    expect(host.opened.filter((uri: any) => uri.scheme === 'code-conductor-plan')).toHaveLength(0);
  });
  it.skipIf(process.platform !== 'linux')('applies a saved plan in a terminal task only after its review and an explicit Continue', async () => {
    const { run } = await setup(false);
    const repository = run.task.repository; const digest = '3'.repeat(64);
    savePlan(installPlan(repository, 'typescript-distinguished-engineer-pack', digest));
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage);
    host.picks = ['first']; warn.mockResolvedValueOnce(undefined as any);
    await host.commands.get('codeConductor.applyPackInstall')!();
    expect(host.opened.at(-1).path).toBe(`/${digest}.md`);
    expect(host.tasks).toHaveLength(0);
    const [message, options] = warn.mock.calls.at(-1)! as any[];
    expect(message).toBe(`Apply plan ${digest.slice(0, 12)}: add typescript-distinguished-engineer-pack?`);
    expect(options).toMatchObject({ modal: true });
    expect(options.detail).toContain('continuing here is not approval');
    host.picks = ['first']; warn.mockResolvedValueOnce('Continue in terminal' as any);
    await host.commands.get('codeConductor.applyPackInstall')!();
    expect(host.tasks).toHaveLength(1);
    expect(cliArgs(host.tasks[0])).toEqual(['apm-install', '--apply', digest, '--pack', 'typescript-distinguished-engineer-pack', '--repo', repository]);
  });
  it.skipIf(process.platform !== 'linux')('never applies a blocked plan, and rechecks trust and the repository before starting', async () => {
    const { run } = await setup(false);
    const repository = run.task.repository;
    savePlan(installPlan(repository, 'github-expert-engineer-pack', '4'.repeat(64), ['.agents/skills/x/SKILL.md: modified']));
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage);
    host.picks = ['first'];
    await host.commands.get('codeConductor.applyPackInstall')!();
    expect(host.tasks).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith('This plan is blocked by conflicting files and cannot be applied. Resolve them, then plan again.');
    expect(host.documents.get(host.opened.at(-1).toString()).getText()).toContain('**Blocked.**');
    vi.setSystemTime(new Date('2026-10-28T01:05:00Z'));
    savePlan(installPlan(repository, 'github-expert-engineer-pack', '5'.repeat(64)));
    host.picks = ['first']; warn.mockImplementationOnce(async () => { host.trusted = false; return 'Continue in terminal' as any; });
    await host.commands.get('codeConductor.applyPackInstall')!();
    expect(host.tasks).toHaveLength(0);
  });
  it.skipIf(process.platform !== 'linux')('offers only the plan actions that fit the declared packs, and plans and applies a removal', async () => {
    const { run } = await setup(false);
    const repository = run.task.repository;
    const manifest = (...entries: string[]) => `name: r\ntargets: [codex]\ndependencies:\n  apm: [${entries.join(', ')}]\ncompilation:\n  source_attribution: true\n`;
    const stale = `hybridcloudworks/Proj-AgentPacks/typescript-distinguished-engineer-pack#${'b'.repeat(40)}`;
    let offered: string[] = [];
    let descriptions: string[] = [];
    writeFileSync(join(repository, 'apm.yml'), manifest(reference('github-expert-engineer-pack'), stale));
    host.picks = [(items: any[]) => { offered = items.map((item) => item.label); descriptions = items.map((item) => item.description); return undefined; }];
    await host.commands.get('codeConductor.planPackInstall')!();
    // An older commit must be updated or removed before anything else can change.
    expect(offered).toEqual(['Update typescript-distinguished-engineer-pack', 'Remove typescript-distinguished-engineer-pack']);
    // Both commits are shown short, without a truncation note.
    expect(descriptions[0]).toBe(`declared ${'b'.repeat(12)} → reviewed ${REVIEWED_PACK_PINS['typescript-distinguished-engineer-pack'].slice(0, 12)}`);
    writeFileSync(join(repository, 'apm.yml'), manifest(reference('github-expert-engineer-pack')));
    vi.setSystemTime(new Date('2026-10-28T01:05:00Z'));
    const digest = '6'.repeat(64);
    host.picks = [(items: any[]) => {
      offered = items.map((item) => item.label);
      // The finished task saved an add plan and the removal plan; only the removal is this run's.
      savePlan(installPlan(repository, 'github-expert-engineer-pack', '7'.repeat(64)));
      savePlan(installPlan(repository, 'github-expert-engineer-pack', digest, [], 'remove'));
      return items.find((item) => item.label === 'Remove github-expert-engineer-pack');
    }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(offered).toEqual(['Add typescript-distinguished-engineer-pack', 'Remove github-expert-engineer-pack']);
    expect(cliArgs(host.tasks[0])).toEqual(['apm-install', '--plan', '--remove', '--pack', 'github-expert-engineer-pack', '--repo', repository]);
    expect(host.opened.at(-1).path).toBe(`/${digest}.md`);
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage);
    host.picks = [(items: any[]) => items.find((item) => item.plan.digest === digest)]; warn.mockResolvedValueOnce('Continue in terminal' as any);
    await host.commands.get('codeConductor.applyPackInstall')!();
    expect(warn.mock.calls.at(-1)![0]).toBe(`Apply plan ${digest.slice(0, 12)}: remove github-expert-engineer-pack?`);
    expect(cliArgs(host.tasks[1])).toEqual(['apm-install', '--apply', digest, '--remove', '--pack', 'github-expert-engineer-pack', '--repo', repository]);
    // The apply terminal asks for the confirmation code, so it takes keyboard focus; the plan task does not.
    expect(host.tasks[1].presentationOptions).toMatchObject({ focus: true });
    expect(host.tasks[0].presentationOptions.focus).toBeUndefined();
  });
  it.skipIf(process.platform !== 'linux')('names the targets apm.yml declares when offering to add a pack, and Codex for a new apm.yml', async () => {
    const { run } = await setup(false);
    const repository = run.task.repository;
    let offered: { label: string; description: string }[] = [];
    host.picks = [(items: any[]) => { offered = items; return undefined; }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(offered[0]?.description).toMatch(/ · codex$/);
    writeFileSync(join(repository, 'apm.yml'), 'name: r\ntargets: [claude, copilot]\ndependencies:\n  apm: []\ncompilation:\n  source_attribution: true\n');
    host.picks = [(items: any[]) => { offered = items; return undefined; }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(offered.map((item) => item.description)).toEqual(offered.map(() => expect.stringMatching(/^reviewed pin [0-9a-f]{12} · claude, copilot$/)));
    expect(host.tasks).toHaveLength(0);
  });
  it.skipIf(process.platform !== 'linux')('explains, and starts nothing, when the manifest cannot be planned', async () => {
    const { run } = await setup(false);
    writeFileSync(join(run.task.repository, 'apm.yml'), 'name: r\ntargets: [codex, cursor]\ncompilation:\n  source_attribution: true\n');
    const vscode = await import('vscode');
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(vi.mocked(vscode.window.showWarningMessage).mock.calls.at(-1)![0]).toMatch(/^Cannot plan a pack change for this repository: apm\.yml must declare a `targets` list of distinct targets from copilot, claude, codex, kiro, antigravity, agent-skills.*No repository files were changed\.$/);
    expect(host.tasks).toHaveLength(0);
    expect(host.pickOptions).toHaveLength(0);
  });
  it('refuses pack install planning and applying in Restricted Mode and on remote hosts other than WSL', async () => {
    const { run, state } = await setup(false); host.trusted = false; apmFound(state);
    savePlan(installPlan(run.task.repository, 'github-expert-engineer-pack', '4'.repeat(64)));
    await host.commands.get('codeConductor.planPackInstall')!();
    await host.commands.get('codeConductor.applyPackInstall')!();
    host.trusted = true;
    for (const remote of ['ssh-remote', 'dev-container', 'attached-container', 'codespaces', 'tunnel']) {
      host.remoteName = remote;
      await host.commands.get('codeConductor.planPackInstall')!();
      await host.commands.get('codeConductor.applyPackInstall')!();
      await host.commands.get('codeConductor.refreshRuns')!();
      const shown = labels(host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node));
      expect(shown).toContain('Pack install unavailable');
      expect(shown).not.toContain('Plan pack install');
    }
    expect(host.tasks).toHaveLength(0);
    expect(host.pickOptions).toHaveLength(0);
  });
  it('blocks pack preview in Restricted Mode and on remote hosts other than WSL', async () => {
    await setup(false); host.trusted = false;
    await host.commands.get('codeConductor.previewPacks')!();
    host.trusted = true;
    for (const remote of ['ssh-remote', 'dev-container', 'attached-container', 'codespaces', 'tunnel']) {
      host.remoteName = remote; host.picks = [(items: any[]) => [items[0]]];
      await host.commands.get('codeConductor.previewPacks')!();
    }
    expect(host.tasks).toHaveLength(0);
  });
  it.skipIf(process.platform !== 'linux')('offers pack preview, planning and applying in a trusted WSL workspace', async () => {
    const { run, state } = await setup(false); host.remoteName = 'wsl'; apmFound(state);
    const repository = run.task.repository;
    savePlan(installPlan(repository, 'typescript-distinguished-engineer-pack', '5'.repeat(64)));
    await host.commands.get('codeConductor.refreshRuns')!();
    const shown = labels(host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node));
    expect(shown).toEqual(expect.arrayContaining(['Plan pack install', 'Apply a saved plan']));
    host.picks = [(items: any[]) => [items[0]]];
    await host.commands.get('codeConductor.previewPacks')!();
    host.picks = ['first'];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(host.tasks).toHaveLength(2);
    expect(cliArgs(host.tasks[1]).slice(0, 2)).toEqual(['apm-install', '--plan']);
    const vscode = await import('vscode');
    host.picks = ['first']; vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce('Continue in terminal' as any);
    await host.commands.get('codeConductor.applyPackInstall')!();
    expect(host.tasks).toHaveLength(3);
    expect(cliArgs(host.tasks[2]).slice(0, 3)).toEqual(['apm-install', '--apply', '5'.repeat(64)]);
  });

  it.skipIf(process.platform !== 'linux')('connects without scanning, falls back to the editor, and disconnects without deleting notes', async () => {
    const scan = vi.spyOn(knowledge, 'indexVault');
    const { run, state } = await setup(false);
    const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
    const notePath = join(vault, 'project/note.md');
    const text = '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'note', kind: 'lesson', repository: run.task.repository, sources: [], edges: [] } }) + '\n---\nHuman prose.';
    writeFileSync(notePath, text);
    host.dialogs = [[{ scheme: 'file', fsPath: vault }], [{ scheme: 'file', fsPath: join(vault, 'project') }]];
    expect(scan).not.toHaveBeenCalled();
    await host.commands.get('codeConductor.connectKnowledge')!();
    expect(scan).not.toHaveBeenCalled();
    expect([...state.keys()].some((key) => key.startsWith('codeConductor.knowledge.'))).toBe(true);
    const knowledgeNode = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Knowledge');
    expect(knowledgeNode.children.map((node: any) => node.label)).toEqual(['Browse related knowledge', 'Search note text', 'Disconnect knowledge vault']);
    expect(knowledgeNode.children[2].command.command).toBe('codeConductor.disconnectKnowledge');
    host.picks = ['first', 'Open in Obsidian'];
    await host.commands.get('codeConductor.knowledge')!();
    expect(host.opened[0].fsPath).toBe(notePath);
    const cache = scan.mock.calls[0]?.[1];
    expect(cache?.statistics).toMatchObject({ entries: 1, parsed: 1, reused: 1 });
    host.listeners.get('folders')!();
    expect(cache?.statistics.entries).toBe(0);
    host.picks = ['first', 'Open in editor'];
    await host.commands.get('codeConductor.knowledge')!();
    expect(cache?.statistics.entries).toBe(1);
    await host.commands.get('codeConductor.disconnectKnowledge')!();
    expect(cache?.statistics).toEqual({ entries: 0, bytes: 0, parsed: 0, reused: 0 });
    expect([...state.keys()].some((key) => key.startsWith('codeConductor.knowledge.'))).toBe(false);
    expect(host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Knowledge').children.map((node: any) => node.label)).toEqual(['Connect / browse knowledge']);
    expect(readFileSync(notePath, 'utf8')).toBe(text);
  });
  it.skipIf(process.platform !== 'linux')('follows declared links in the editor after a fresh click-time check', async () => {
    const { run } = await setup(false);
    const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
    const sourcePath = join(run.task.repository, 'decision.md');
    const sourceText = 'owner-approved decision';
    writeFileSync(sourcePath, sourceText);
    const sha256 = createHash('sha256').update(sourceText).digest('hex');
    const alphaPath = join(vault, 'project/alpha.md');
    const alphaText = '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'alpha', kind: 'decision', repository: run.task.repository, sources: [{ kind: 'file', path: 'decision.md', sha256 }], edges: [{ kind: 'related_to', target: 'beta', source: 0 }] } }) + '\n---\nHuman-owned alpha prose.';
    const betaPath = join(vault, 'project/beta.md');
    const betaText = '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'beta', kind: 'lesson', repository: run.task.repository, sources: [], edges: [] } }) + '\n---\nHuman-owned beta prose.';
    writeFileSync(alphaPath, alphaText); writeFileSync(betaPath, betaText);
    host.dialogs = [[{ scheme: 'file', fsPath: vault }], [{ scheme: 'file', fsPath: join(vault, 'project') }]];
    await host.commands.get('codeConductor.connectKnowledge')!();
    host.picks = [
      (items: any[]) => items.find((item) => item.note?.id === 'alpha'),
      'Browse related notes',
      (items: any[]) => items.find((item) => item.relation?.target.id === 'beta'),
      'Open in editor',
    ];

    await host.commands.get('codeConductor.knowledge')!();

    expect(host.opened[0].fsPath).toBe(betaPath);
    expect(readFileSync(alphaPath, 'utf8')).toBe(alphaText);
    expect(readFileSync(betaPath, 'utf8')).toBe(betaText);
  });
  it.skipIf(process.platform !== 'linux')('refuses to open a destination after its outgoing edge is removed while the picker is open', async () => {
    const { run } = await setup(false);
    const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
    const sourcePath = join(run.task.repository, 'decision.md');
    const sourceText = 'owner-approved decision';
    writeFileSync(sourcePath, sourceText);
    const sha256 = createHash('sha256').update(sourceText).digest('hex');
    const alphaPath = join(vault, 'project/alpha.md');
    const alphaText = '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'alpha', kind: 'decision', repository: run.task.repository, sources: [{ kind: 'file', path: 'decision.md', sha256 }], edges: [{ kind: 'related_to', target: 'beta', source: 0 }] } }) + '\n---\nHuman-owned alpha prose.';
    const betaPath = join(vault, 'project/beta.md');
    const betaText = '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'beta', kind: 'lesson', repository: run.task.repository, sources: [], edges: [] } }) + '\n---\nHuman-owned beta prose.';
    writeFileSync(alphaPath, alphaText); writeFileSync(betaPath, betaText);
    host.dialogs = [[{ scheme: 'file', fsPath: vault }], [{ scheme: 'file', fsPath: join(vault, 'project') }]];
    await host.commands.get('codeConductor.connectKnowledge')!();
    const editedAlphaText = alphaText.replace('"edges":[{"kind":"related_to","target":"beta","source":0}]', '"edges":[]');
    host.picks = [
      (items: any[]) => items.find((item) => item.note?.id === 'alpha'),
      'Browse related notes',
      (items: any[]) => {
        writeFileSync(alphaPath, editedAlphaText);
        return items.find((item) => item.relation?.target.id === 'beta');
      },
      'Open in editor',
    ];

    await host.commands.get('codeConductor.knowledge')!();

    const vscode = await import('vscode');
    expect(host.opened).toHaveLength(0);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      'The selected knowledge note or relationship is unavailable or changed. Refresh knowledge and choose it again. No note was changed or uploaded.',
    );
    expect(readFileSync(betaPath, 'utf8')).toBe(betaText);
  });
  it.skipIf(process.platform !== 'linux')('follows a backlink to the note that declares the relationship', async () => {
    const { run } = await setup(false);
    const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
    const sourcePath = join(run.task.repository, 'decision.md');
    const sourceText = 'owner-approved decision';
    writeFileSync(sourcePath, sourceText);
    const sha256 = createHash('sha256').update(sourceText).digest('hex');
    const alphaPath = join(vault, 'project/alpha.md');
    const alphaText = '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'alpha', kind: 'decision', repository: run.task.repository, sources: [{ kind: 'file', path: 'decision.md', sha256 }], edges: [{ kind: 'related_to', target: 'beta', source: 0 }] } }) + '\n---\nHuman-owned alpha prose.';
    const betaPath = join(vault, 'project/beta.md');
    const betaText = '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'beta', kind: 'lesson', repository: run.task.repository, sources: [], edges: [] } }) + '\n---\nHuman-owned beta prose.';
    writeFileSync(alphaPath, alphaText); writeFileSync(betaPath, betaText);
    host.dialogs = [[{ scheme: 'file', fsPath: vault }], [{ scheme: 'file', fsPath: join(vault, 'project') }]];
    await host.commands.get('codeConductor.connectKnowledge')!();
    host.picks = [
      (items: any[]) => items.find((item) => item.note?.id === 'beta'),
      'Browse related notes',
      (items: any[]) => items.find((item) => item.relation?.direction === 'backlink' && item.relation?.source.id === 'alpha'),
      'Open in editor',
    ];

    await host.commands.get('codeConductor.knowledge')!();

    expect(host.opened[0].fsPath).toBe(alphaPath);
    expect(readFileSync(alphaPath, 'utf8')).toBe(alphaText);
    expect(readFileSync(betaPath, 'utf8')).toBe(betaText);
  });
  it('provides repository selection and honest optional APM status in the sidebar', async () => {
    const { run } = await setup(false);
    host.folders = [
      { uri: { fsPath: run.task.repository }, name: 'repository' },
      { uri: { fsPath: join(temp, 'other') }, name: 'other' },
    ];
    const workstation = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node);
    const policy = host.trees.get('codeConductor.policy').getChildren().map((item: any) => item.node);
    expect(workstation[0]).toMatchObject({ label: 'Select a repository', command: { command: 'codeConductor.selectWorkspace' } });
    expect(policy[0]).toMatchObject({ label: 'Select a repository', command: { command: 'codeConductor.selectWorkspace' } });

    host.folders = [{ uri: { fsPath: run.task.repository }, name: 'repository' }];
    writeFileSync(join(run.task.repository, 'apm.yml'), `targets: [codex]\ndependencies:\n  apm: [hybridcloudworks/Proj-AgentPacks/example-pack#${'a'.repeat(40)}]\n`);
    writeFileSync(join(run.task.repository, 'apm.lock.yaml'), `lockfile_version: '1'\napm_version: 0.33.0\ndependencies:\n- repo_url: hybridcloudworks/proj-agentpacks\n  host: github.com\n  materialization_repo_url: hybridcloudworks/Proj-AgentPacks\n  virtual_path: example-pack\n  resolved_commit: ${'a'.repeat(40)}\n  version: 1.0.0\n  deployed_files: [.codex/agents/example.md]\n`);
    await host.commands.get('codeConductor.refreshRuns')!();
    const groups = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node);
    const packs = groups.find((node: any) => node.label === 'Packs').children;
    const audit = packs.find((node: any) => node.label === 'Audit');
    const preview = packs.find((node: any) => node.label === 'Pack projection preview unavailable');
    expect(audit).toMatchObject({ description: 'unavailable · APM CLI not discovered' });
    expect(audit.command).toBeUndefined();
    expect(preview).toBeDefined();
    expect(preview.command).toBeUndefined();
  });
  it('shows which failed prerequisite blocks a downstream assignment', async () => {
    const { run, runPath } = await setup(false);
    run.assignments.push({ ...run.assignments[0]!, id: 'review', agentId: 'reviewer', role: 'reviewer', stance: 'critical', dependsOn: ['A'] });
    (run.results as any[]).push({ taskId: 'T', assignmentId: 'A', agentId: 'builder', role: 'builder', stance: 'constructive', provider: 'openai', harness: 'codex', billingChannel: 'subscription', status: 'failed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: ['prerequisite failed'], recommendation: 'changes_required' });
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify(run));
    await host.commands.get('codeConductor.refreshRuns')!();
    const review = rows().find((node: any) => node.contextValue === 'run').children.find((node: any) => node.label.startsWith('reviewer ·'));
    expect(review.description).toBe('blocked · A (failed)');
  });
  it('does not scan knowledge in Restricted Mode or on remote hosts', async () => {
    const scan = vi.spyOn(knowledge, 'indexVault');
    await setup(false);
    host.trusted = false;
    await host.commands.get('codeConductor.knowledge')!();
    host.trusted = true; host.remoteName = 'ssh-remote';
    await host.commands.get('codeConductor.knowledge')!();
    expect(scan).not.toHaveBeenCalled();
  });
  it('opens recorded plan details through the existing repository-scoped read-only summary', async () => {
    const { run } = await setup(false);
    const plan = rows().find((row: any) => row.contextValue === 'run').children.find((row: any) => row.label === 'Plan details and approval boundaries');
    expect(plan.command).toEqual({ command: 'codeConductor.openRun', title: 'Open run summary', arguments: [run.runId] });
    await host.commands.get(plan.command.command)!(...plan.command.arguments);
    const document = [...host.documents.values()].find((item: any) => item.uri.scheme === 'code-conductor-run');
    expect(document.getText()).toContain('Recorded plan and approval boundaries');
    expect(document.getText()).toContain('Current availability/trust is not established');
    expect(host.tasks).toEqual([]);
  });
  it('retains completion when start/end precede task scheduling resolution', async () => {
    await setup(false);
    await host.commands.get('codeConductor.doctor')!();
    expect(rows().find((row: any) => row.label === 'Last task: succeeded')).toBeDefined();
  });
  it('retains task outcome when VS Code delivers cloned execution wrappers across events', async () => {
    await setup(false);
    host.cloneTaskExecutions = true;
    await host.commands.get('codeConductor.doctor')!();
    expect(rows().find((row: any) => row.label === 'Last task: succeeded')).toBeDefined();
  });
  it('opens packaged effective configuration and keeps multi-root runs repository-scoped', async () => {
    const { run, runPath } = await setup(false);
    await host.commands.get('codeConductor.openFile')!(undefined, 'config/capabilities.yaml');
    const configuration = [...host.documents.values()].find((document: any) => document.uri.scheme === 'code-conductor-config');
    expect(configuration?.getText()).toContain('# Effective configuration (read-only)');
    expect(configuration?.getText()).toContain('headless_execution_enabled: false');

    const foreignRepository = join(temp, 'foreign-repository');
    mkdirSync(foreignRepository);
    const foreignRunId = 'CC-foreign';
    const foreignRunPath = join(runPath, '..', foreignRunId);
    mkdirSync(foreignRunPath, { recursive: true });
    writeFileSync(join(foreignRunPath, 'manifest.json'), JSON.stringify({
      ...run,
      runId: foreignRunId,
      task: { ...run.task, repository: foreignRepository, objective: 'Foreign repository run' },
    }));
    host.folders = [
      { uri: { fsPath: run.task.repository }, name: 'repository' },
      { uri: { fsPath: foreignRepository }, name: 'foreign-repository' },
    ];
    host.picks = [(items: any[]) => items.find((item) => item.description === foreignRepository)];
    await host.commands.get('codeConductor.selectWorkspace')!();

    expect(rows().filter((node: any) => node.contextValue === 'run').map((node: any) => node.label)).toEqual(['Foreign repository run']);
    const openedBefore = host.opened.length;
    await host.commands.get('codeConductor.openRun')!(run.runId);
    expect(host.opened).toHaveLength(openedBefore);
  });
  it('expires an observed start without polling or subsequent filesystem events', async () => {
    await setup(true);
    expect(rows().find((row: any) => row.contextValue === 'run').children.find((row: any) => row.label.startsWith('builder ·')).description).toBe('running');
    await vi.advanceTimersByTimeAsync(300001);
    expect(rows().find((row: any) => row.contextValue === 'run').children.find((row: any) => row.label.startsWith('builder ·')).description).toBe('unknown / stale');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('excludes foreign, malformed and oversized manifests without crashing the cockpit', async () => {
    const { runPath, run } = await setup(false);
    for (const text of ['{bad', JSON.stringify({ ...run, task: { ...run.task, repository: temp } }), 'x'.repeat(1048577)]) {
      writeFileSync(join(runPath, 'manifest.json'), text);
      await host.commands.get('codeConductor.refreshRuns')!();
      expect(rows().some((row: any) => row.contextValue === 'run')).toBe(false);
    }
  });
  it('starts watching the run store once it exists on a clean machine, without creating it', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-28T01:00:00Z'));
    temp = mkdtempSync(join(tmpdir(), 'cc-host-'));
    const repository = join(temp, 'repository'); mkdirSync(repository);
    const extension = join(temp, 'extension'); mkdirSync(join(extension, 'dist'), { recursive: true }); writeFileSync(join(extension, 'dist/ccon.js'), '');
    const runs = join(temp, 'home/runs');
    vi.stubEnv('CODE_CONDUCTOR_HOME', join(temp, 'home'));
    host.folders = [{ uri: { fsPath: repository }, name: 'repository' }];
    await activate({ subscriptions, extensionPath: extension, workspaceState: { get: () => undefined, update: async () => {} } } as any);
    // A watcher on a missing folder never receives events, and activation must not create private state.
    expect(host.watchers).toEqual([]);
    expect(existsSync(join(temp, 'home'))).toBe(false);
    const write = (runId: string, objective: string) => {
      mkdirSync(join(runs, runId), { recursive: true });
      writeFileSync(join(runs, runId, 'manifest.json'), JSON.stringify({ runId, task: { id: 'T', objective, repository, acceptanceCriteria: [], risk: 'R1', constraints: [], createdAt: new Date().toISOString() }, assignments: [], results: [], gates: [] }));
    };
    write('CC-first', 'First run on a clean machine');
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(host.watchers).toHaveLength(1);
    expect(host.watchers[0].base).toBe(runs);
    expect(JSON.stringify(rows())).toContain('First run on a clean machine');
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(host.watchers).toHaveLength(1);
    // The armed watcher now drives refresh without a manual command.
    write('CC-second', 'Second run seen through the watcher');
    host.listeners.get('fileCreate')!({ path: watcherPath(join(runs, 'CC-second', 'manifest.json')) });
    await vi.advanceTimersByTimeAsync(151);
    expect(JSON.stringify(rows())).toContain('Second run seen through the watcher');
  });

  it('never shows a recorded ready decision that the stored evidence contradicts', async () => {
    const { runPath, run } = await setup(false);
    const write = (extra: object) => writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, ...extra }));
    const completed = (run.assignments as any[]).map((assignment: any) => ({ taskId: 'T', assignmentId: assignment.id, agentId: assignment.agentId, role: assignment.role, stance: assignment.stance, provider: assignment.provider, harness: assignment.harness, billingChannel: assignment.billingChannel, status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'continue' }));
    const ready = { results: completed, gates: [{ gate: 'tests', status: 'passed', blocking: true, evidenceIds: [] }], mergeDecision: { decision: 'ready', rationale: 'Recorded ready.', evidenceIds: [] } };
    const denied = { requestDigest: 'f'.repeat(64), action: 'deployment', runId: run.runId, taskId: 'T', recipient: 'github', revision: 'b'.repeat(40), status: 'denied', approver: 'terminal', requestedAt: new Date().toISOString(), decidedAt: new Date().toISOString(), summary: 'Open a draft pull request' };
    write({ ...ready, approvals: [denied] });
    host.picks.push(undefined);
    await host.commands.get('codeConductor.nextActions')!(run.runId);
    expect(host.pickOptions.at(-1)?.placeHolder).toBe(`${run.runId}: human_required`);
    // A passed advisory gate is not a passed blocking gate.
    write({ ...ready, gates: [{ gate: 'tests', status: 'passed', blocking: false, evidenceIds: [] }] });
    host.picks.push(undefined);
    await host.commands.get('codeConductor.nextActions')!(run.runId);
    expect(host.pickOptions.at(-1)?.placeHolder).toBe(`${run.runId}: changes_required`);
  });

  it('lists recorded approvals as evidence that opens the summary and never acts', async () => {
    const { runPath, run } = await setup(false);
    const at = new Date().toISOString();
    const record = (action: string, status: string, recipient?: string) => ({ requestDigest: 'f'.repeat(64), action, runId: run.runId, taskId: 'T', ...(recipient ? { recipient } : {}), revision: 'b'.repeat(40), status, approver: 'terminal', requestedAt: at, decidedAt: at, summary: `${action} \u001b[31mrecipient\u001b[0m` });
    const approvals = [record('local_execution', 'approved', 'openai/codex@cli'), record('context_disclosure', 'denied', 'anthropic/claude@cli'), record('commit', 'missing'), record('deployment', 'expired', 'github'), record('local_execution', 'changed', 'local:deterministic-gates')];
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, approvals }));
    await host.commands.get('codeConductor.refreshRuns')!();
    const node = rows().find((row: any) => row.contextValue === 'run').children.find((row: any) => row.label === 'Approvals');
    expect(node.description).toBe('4 of 5 not approved');
    expect(node.children.map((child: any) => [child.label, child.description.split(' · ')[0], child.icon])).toEqual([
      ['local_execution → openai/codex@cli', 'approved', 'pass'],
      ['context_disclosure → anthropic/claude@cli', 'denied', 'error'],
      ['commit', 'missing', 'warning'],
      ['deployment → github', 'expired', 'warning'],
      ['local_execution → local:deterministic-gates', 'changed', 'warning'],
    ]);
    for (const child of node.children) {
      expect(child.command.command).toBe('codeConductor.openRun');
      expect(child.command.arguments).toEqual([run.runId]);
      expect(String(child.tooltip)).not.toContain('\u001b');
      expect(String(child.tooltip)).toContain('never authorizes another action');
    }
  });

  it('coalesces file changes and refreshes from stored evidence', async () => {
    const { runPath, run } = await setup(false);
    run.task.objective = 'Updated objective'; writeFileSync(join(runPath, 'manifest.json'), JSON.stringify(run));
    for (let n = 0; n < 3; n++) host.listeners.get('fileChange')!({ path: watcherPath(join(runPath, 'manifest.json')) });
    expect(rows().find((row: any) => row.contextValue === 'run').label).toBe('Test execution overview');
    await vi.advanceTimersByTimeAsync(151);
    expect(rows().find((row: any) => row.contextValue === 'run').label).toBe('Updated objective');
  });
  it.skipIf(process.platform !== 'linux')('searches note text on demand, opens the unchanged note and refuses Restricted Mode', async () => {
    const { run, state } = await setup(false);
    const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
    writeFileSync(join(vault, 'project', 'storage.md'), '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'storage', kind: 'decision', repository: run.task.repository, sources: [], edges: [] } }) + '\n---\nPrivate endpoints only.');
    state.set(`codeConductor.knowledge.${encodeURIComponent(run.task.repository)}`, { vault, folder: 'project', repository: run.task.repository });
    await host.commands.get('codeConductor.refreshRuns')!();
    const knowledgeRows = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Knowledge').children;
    expect(knowledgeRows.find((node: any) => node.label === 'Search note text').command.command).toBe('codeConductor.searchKnowledge');
    const vscode = await import('vscode');
    const input = vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue('private endpoint');
    host.picks = [(items: any[]) => { expect(items.map((item) => item.label)).toEqual(['storage']); expect(items[0].detail).toContain('Private endpoints'); return items[0]; }];
    await host.commands.get('codeConductor.searchKnowledge')!();
    expect(host.opened.at(-1)?.fsPath).toBe(join(vault, 'project', 'storage.md'));
    host.trusted = false; input.mockClear();
    await host.commands.get('codeConductor.searchKnowledge')!();
    expect(input).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('trusted local Linux workspace'));
  });
  it('gives every row in every view a registered, working command or an explanation', async () => {
    await setup(true);
    await host.commands.get('codeConductor.refreshRuns')!();
    const vscode = await import('vscode');
    const contributed = new Set((JSON.parse(readFileSync(join(process.cwd(), 'apps/vscode/package.json'), 'utf8')).contributes.commands as Array<{ command: string }>).map((item) => item.command));
    const walk = (nodes: any[], path: string[]): Array<{ node: any; path: string }> => nodes.flatMap((node) => [{ node, path: [...path, node.label].join(' › ') }, ...walk(node.children ?? [], [...path, node.label])]);
    const all = ['codeConductor.runs', 'codeConductor.workstation', 'codeConductor.policy'].flatMap((id) => walk(host.trees.get(id).getChildren().map((item: any) => item.node), [id]));
    expect(all.length).toBeGreaterThan(10);
    expect(all.some(({ node }) => node.contextValue === 'run')).toBe(true);
    expect(all.filter(({ node }) => node.command).length).toBeGreaterThan(5);
    const silent: string[] = [];
    for (const { node, path } of all) {
      if (!node.command) {
        if (!node.children?.length && !node.tooltip && !node.description) silent.push(`${path}: no command and no explanation`);
        continue;
      }
      if (!host.commands.has(node.command.command)) { silent.push(`${path}: ${node.command.command} is not registered`); continue; }
      if (node.command.command.startsWith('codeConductor.') && !contributed.has(node.command.command)) silent.push(`${path}: ${node.command.command} is not contributed`);
      const before = { opened: host.opened.length, tasks: host.tasks.length, prompts: host.prompts };
      const messages = () => [vscode.window.showErrorMessage, vscode.window.showWarningMessage, vscode.window.showInformationMessage].reduce((sum, fn: any) => sum + fn.mock.calls.length, 0);
      const before2 = messages();
      let quickPicks = 0; host.picks = [(items: any[]) => { quickPicks += 1; void items; return undefined; }];
      try { await host.commands.get(node.command.command)!(...(node.command.arguments ?? [])); } catch (error) { silent.push(`${path}: ${node.command.command} threw ${String(error)}`); continue; }
      const visible = host.opened.length > before.opened || host.tasks.length > before.tasks || messages() > before2 || quickPicks > 0 || host.prompts > before.prompts;
      if (!visible) silent.push(`${path}: ${node.command.command} produced no visible result`);
    }
    expect(silent).toEqual([]);
  });
});
