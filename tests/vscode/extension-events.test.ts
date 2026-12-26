import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } from 'node:child_process';
import { RunStore } from '../../packages/evidence/src/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
const host = vi.hoisted(() => ({
  // The user-level value of codeConductor.knowledge.enabled; the knowledge tests below exercise the enabled layer.
  knowledgeSetting: true as boolean | undefined, knowledgeWorkspaceSetting: undefined as boolean | undefined,
  // VS Code's effective value, when it differs from what inspect() reports (for example in a non-default profile).
  knowledgeEffective: undefined as boolean | undefined,
  contextKeys: new Map<string, unknown>(),
  watchers: [] as any[], pickOptions: [] as any[], trusted: true, remoteName: undefined as string | undefined, cloneTaskExecutions: false, taskExitCode: 0, dialogs: [] as any[], picks: [] as any[], opened: [] as any[], tasks: [] as any[], folders: [] as any[], commands: new Map<string, (...args: any[]) => any>(), trees: new Map<string, any>(), providers: new Map<string, any>(), documents: new Map<string, any>(), listeners: new Map<string, (event: any) => any>(), changes: [] as any[], prompts: 0, statusItems: [] as any[], inputs: [] as any[], inputOptions: [] as any[], previews: [] as string[], activeEditor: undefined as any,
}));
vi.mock('@code-conductor/apm-adapter', async (original) => ({
  ...await original<typeof import('@code-conductor/apm-adapter')>(),
  fetchPackSuggestions: vi.fn(),
}));
vi.mock('vscode', async () => {
  const { URI } = await import('vscode-uri');
  const disposable = () => ({ dispose() {} });
  const listen = (key: string) => (fn: (event: any) => any) => { host.listeners.set(key, fn); return disposable(); };
  return {
    Uri: URI, env: { get remoteName() { return host.remoteName; }, openExternal: async () => false },
    TreeItem: class { constructor(public label: string) {} }, ThemeIcon: class { constructor(public id: string, public color?: unknown) {} }, ThemeColor: class { constructor(public id: string) {} },
    MarkdownString: class { value = ''; appendText(text: string) { this.value += text; return this; } },
    EventEmitter: class { handlers = new Set<(value: any) => void>(); event = (handler: (value: any) => void) => { this.handlers.add(handler); return { dispose: () => this.handlers.delete(handler) }; }; fire(value: any) { host.changes.push(value); for (const handler of this.handlers) handler(value); } },
    TreeItemCollapsibleState: { Expanded: 2, Collapsed: 1, None: 0 }, StatusBarAlignment: { Left: 1 }, ProgressLocation: { Notification: 15 },
    TaskScope: { Workspace: 1 }, TaskRevealKind: { Always: 1 }, TaskPanelKind: { Dedicated: 1 },
    Task: class { presentationOptions = {}; constructor(public definition: any, public scope?: any, public name?: string, public source?: string, public execution?: any) {} }, ProcessExecution: class { constructor(public process?: string, public args?: string[], public options?: any) {} }, RelativePattern: class { constructor(public base: string, public pattern: string) {} },
    extensions: { getExtension: () => undefined },
    workspace: {
      get isTrusted() { return host.trusted; }, get textDocuments() { return [...host.documents.values()]; }, get workspaceFolders() { return host.folders; },
      registerTextDocumentContentProvider: (scheme: string, provider: any) => { host.providers.set(scheme, provider); return provider.onDidChange?.((uri: any) => { const doc = host.documents.get(uri.toString()); if (doc) doc.text = provider.provideTextDocumentContent(uri); }) ?? disposable(); },
      openTextDocument: async (uri: any) => {
        if (uri && typeof uri.content === 'string') { host.previews.push(uri.content); return { uri, isClosed: false, text: uri.content, getText() { return uri.content; } }; }
        host.opened.push(uri); const key = uri.toString();
        if (uri.scheme === 'file') {
          // A file document holds the bytes on disk at the moment it is opened, as VS Code reads them.
          const { readFileSync } = await import('node:fs');
          let text = ''; try { text = readFileSync(uri.fsPath, 'utf8'); } catch { text = ''; }
          return { uri, text, getText() { return text; } };
        }
        if (!host.documents.has(key)) host.documents.set(key, { uri, text: host.providers.get(uri.scheme)?.provideTextDocumentContent(uri) ?? '', getText() { return this.text; } });
        return host.documents.get(key);
      },
      onDidChangeWorkspaceFolders: listen('folders'), onDidGrantWorkspaceTrust: listen('trust'), onDidChangeConfiguration: listen('configuration'),
      getConfiguration: (section: string) => ({
        inspect: (key: string) => (section === 'codeConductor' && key === 'knowledge.enabled' ? { globalValue: host.knowledgeSetting, workspaceValue: host.knowledgeWorkspaceSetting } : undefined),
        get: (key: string) => (section === 'codeConductor' && key === 'knowledge.enabled' ? host.knowledgeEffective ?? host.knowledgeSetting ?? host.knowledgeWorkspaceSetting : undefined),
      }),
      createFileSystemWatcher: (pattern: any) => { host.watchers.push(pattern); const kind = String(pattern?.pattern ?? '').includes('apm.yml') ? 'apm' : 'file'; return { dispose() { if (pattern && typeof pattern === 'object') pattern.disposed = true; }, onDidCreate: listen(`${kind}Create`), onDidChange: listen(`${kind}Change`), onDidDelete: listen(`${kind}Delete`) }; },
    },
    window: {
      createStatusBarItem: () => { const item: any = { show() {}, dispose() {} }; host.statusItems.push(item); return item; },
      registerTreeDataProvider: (id: string, tree: any) => { host.trees.set(id, tree); return disposable(); },
      showOpenDialog: async () => { host.prompts += 1; return host.dialogs.shift(); },
      showInputBox: async (options?: any) => { host.prompts += 1; host.inputOptions.push(options); return host.inputs.shift(); },
      showQuickPick: async (items: any[], options?: any) => { host.pickOptions.push(options); const value = host.picks.shift(); return typeof value === 'function' ? value(items) : value === 'first' ? items[0] : value; },
      withProgress: async (_options: unknown, task: (progress: unknown, token: object) => unknown) => task({}, { isCancellationRequested: false, onCancellationRequested: disposable }),
      get activeTextEditor() { return host.activeEditor; },
      showTextDocument: async () => {},
      showErrorMessage: vi.fn(), showWarningMessage: vi.fn(), showInformationMessage: vi.fn(),
    },
    commands: {
      registerCommand: (name: string, fn: any) => { host.commands.set(name, fn); return disposable(); },
      executeCommand: async (name: string, ...args: any[]) => { if (name === 'vscode.open') { host.opened.push(args[0]); return undefined; } if (name === 'setContext') { host.contextKeys.set(args[0], args[1]); return undefined; } return host.commands.get(name)?.(...args); },
    },
    tasks: {
      onDidStartTask: listen('start'), onDidEndTaskProcess: listen('processEnd'), onDidEndTask: listen('end'),
      executeTask: async (task: any) => {
        host.tasks.push(task);
        // VS Code may clone the Task over RPC. Events can arrive before this promise resolves.
        const execution = { task: { definition: { ...task.definition } } };
        const eventExecution = () => host.cloneTaskExecutions ? { task: { definition: { ...task.definition } } } : execution;
        host.listeners.get('start')!({ execution: eventExecution() });
        host.listeners.get('processEnd')!({ execution: eventExecution(), exitCode: host.taskExitCode });
        host.listeners.get('end')!({ execution: eventExecution() });
        return execution;
      },
    },
  };
});
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  // spawnSync is stubbed; the asynchronous launchers keep their behaviour but record each call.
  return { ...actual, spawnSync: vi.fn(() => ({ status: 1 })), spawn: vi.fn(actual.spawn), execFile: vi.fn(actual.execFile), execFileSync: vi.fn(actual.execFileSync), exec: vi.fn(actual.exec), execSync: vi.fn(actual.execSync), fork: vi.fn(actual.fork) };
});
function fixtureIdentity(path: string) {
  return { rootCommits: existsSync(path) ? [createHash('sha1').update(realpathSync.native(path)).digest('hex')] : [] };
}
vi.mock('@code-conductor/git', async (original) => {
  const readRoots = vi.fn((path: string) => fixtureIdentity(path).rootCommits);
  return { ...await original<typeof import('@code-conductor/git')>(), readRepositoryRoots: readRoots, readRepositoryRootsAsync: async (path: string) => readRoots(path) };
});
import { readRepositoryRoots } from '@code-conductor/git';
import { fetchPackSuggestions } from '@code-conductor/apm-adapter';
import * as knowledge from '../../apps/vscode/src/knowledge.js';
import * as knowledgeWrite from '../../apps/vscode/src/knowledge-write.js';
import { agentNoteId } from '../../apps/vscode/src/agent-knowledge.js';
import { activate } from '../../apps/vscode/src/extension.js';
import { startupSnapshot } from '../../apps/vscode/src/startup.js';
import { listSavedPlans, savePlan } from '../../packages/apm-adapter/src/install-plan-store.js';
import type { InstallPlan } from '../../packages/apm-adapter/src/install-plan.js';
import { reference } from '../../packages/apm-adapter/src/projection-preview.js';
import { REVIEWED_PACK_PINS } from '../../packages/apm-adapter/src/pins.js';
let temp: string; let subscriptions: any[] = [];
afterEach(() => {
  for (const item of subscriptions) item.dispose(); subscriptions = [];
  if (temp) rmSync(temp, { recursive: true, force: true });
  host.folders = []; host.commands.clear(); host.trees.clear(); host.providers.clear(); host.documents.clear(); host.listeners.clear(); host.changes = [];
  host.contextKeys.clear();
  host.knowledgeSetting = true; host.knowledgeWorkspaceSetting = undefined; host.knowledgeEffective = undefined; host.trusted = true; host.remoteName = undefined; host.dialogs = []; host.picks = []; host.prompts = 0; host.opened = []; host.tasks = []; host.previews = []; host.activeEditor = undefined;
  host.cloneTaskExecutions = false; host.taskExitCode = 0; host.watchers = []; host.pickOptions = []; host.statusItems = []; host.inputs = []; host.inputOptions = [];
  vi.mocked(fetchPackSuggestions).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs(); vi.useRealTimers();
});
async function setup(withStart: boolean, beforeActivate?: (repository: string) => void, initialState?: (repository: string, temp: string) => Record<string, unknown>) {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-28T01:00:00Z'));
  temp = mkdtempSync(join(tmpdir(), 'cc-host-'));
  const repository = join(temp, 'repository'); mkdirSync(repository);
  const extension = join(temp, 'extension'); mkdirSync(join(extension, 'dist'), { recursive: true }); writeFileSync(join(extension, 'dist/ccon.js'), '');
  vi.stubEnv('CODE_CONDUCTOR_HOME', join(temp, 'home'));
  const runId = 'CC-test'; const runPath = join(temp, 'home/runs', runId); mkdirSync(runPath, { recursive: true });
  const run = { runId, task: { id: 'T', objective: 'Test execution overview', repository, acceptanceCriteria: [], risk: 'R1', constraints: [], createdAt: new Date().toISOString() }, repositoryIdentity: fixtureIdentity(repository), assignments: [{ id: 'A', taskId: 'T', agentId: 'builder', role: 'builder', stance: 'constructive', provider: 'openai', harness: 'codex', billingChannel: 'subscription', authority: ['observe'], dependsOn: [] }], results: [], gates: [] };
  writeFileSync(join(runPath, 'manifest.json'), JSON.stringify(run));
  if (withStart) writeFileSync(join(runPath, 'events.jsonl'), JSON.stringify({ runId, assignmentId: 'A', type: 'assignment.started', at: new Date().toISOString() }) + '\n');
  host.folders = [{ uri: { scheme: 'file', fsPath: repository }, name: 'repository' }];
  beforeActivate?.(repository);
  const state = new Map<string, unknown>(Object.entries(initialState?.(repository, temp) ?? {}));
  await activate({ subscriptions, extensionPath: extension, workspaceState: { get: (key: string) => state.get(key), update: async (key: string, value: unknown) => { if (value === undefined) state.delete(key); else state.set(key, value); } } } as any);
  return { runPath, run, state };
}
/** The bundled-CLI arguments a launched task runs (decoded from the bootstrap payload). */
function cliArgs(task: any): string[] { return (JSON.parse(Buffer.from(task.execution.args.at(-1), 'base64url').toString('utf8')) as { args: string[] }).args.slice(1); }
/** A saved plan whose digest is real (the store rejects any other); `label` keeps otherwise identical plans distinct. */
/** `manifest`: the repository's apm.yml when the plan was computed; omitted, the plan adds one. */
function installPlan(repository: string, pack: 'github-expert-engineer-pack' | 'typescript-distinguished-engineer-pack', label: string, blocked: string[] = [], action: InstallPlan['action'] = 'add', manifest?: string): InstallPlan {
  const content = { repository: realpathSync(repository), targets: ['codex'], apmVersion: '0.40.0', action, name: pack, pack: reference(pack), packs: [reference(pack)], metadata: [{ path: 'apm.yml', operation: manifest === undefined ? 'add' : 'replace', ...(manifest === undefined ? {} : { beforeSha256: createHash('sha256').update(manifest).digest('hex') }), afterSha256: 'a'.repeat(64), after: 'name: repository\n' }], projections: [{ path: '.agents/skills/x/SKILL.md', operation: 'add', afterSha256: 'b'.repeat(64), after: '# x\n' }], blocked, audit: { status: 0, outputSha256: createHash('sha256').update(label).digest('hex') }, scope: 'staged-install-plan' } as Omit<InstallPlan, 'digest'>;
  return { ...content, digest: createHash('sha256').update(JSON.stringify(content)).digest('hex') };
}
function rows() { return host.trees.get('codeConductor.runs').getChildren().map((item: any) => item.node); }
function overview() { return host.trees.get('codeConductor.overview').getChildren().map((item: any) => item.node); }
/** A result waiting for a person: it gives the run a manual-handoff next action. */
const awaitingResult = { taskId: 'T', assignmentId: 'A', agentId: 'builder', role: 'builder', stance: 'constructive', provider: 'openai', harness: 'codex', billingChannel: 'subscription', status: 'awaiting_external', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'human_required' };
function watcherPath(path: string): string { return path.replace(/\\/g, '/'); }
const apmFound = (state: Map<string, unknown>) => state.set('codeConductor.startupDiscovery', { version: 4, capturedAt: '2026-10-28T01:00:00Z', commands: { apm: true }, extensions: {}, wrappers: {} });
const labels = (nodes: any[]): string[] => nodes.flatMap((node: any) => [node.label, ...labels(node.children ?? [])]);
/**
 * Walks every row of the four cockpit views and runs each row's command. A row passes when its
 * command is registered (and contributed, for Code Conductor commands) and produces something a
 * person can see: a document, a task, a message, a picker or a prompt. A row without a command
 * must explain itself with children, a tooltip or a description.
 */
async function rowContract(): Promise<{ all: Array<{ node: any; path: string }>; silent: string[] }> {
  const vscode = await import('vscode');
  const contributed = new Set((JSON.parse(readFileSync(join(process.cwd(), 'apps/vscode/package.json'), 'utf8')).contributes.commands as Array<{ command: string }>).map((item) => item.command));
  const walk = (nodes: any[], path: string[]): Array<{ node: any; path: string }> => nodes.flatMap((node) => [{ node, path: [...path, node.label].join(' › ') }, ...walk(node.children ?? [], [...path, node.label])]);
  const all = ['codeConductor.overview', 'codeConductor.runs', 'codeConductor.workstation', 'codeConductor.policy'].flatMap((id) => walk(host.trees.get(id).getChildren().map((item: any) => item.node), [id]));
  // VS Code's own commands that cockpit rows use; the click-through confirmed each in a real window.
  const builtIn = new Set(['workbench.trust.manage', 'vscode.open']);
  const refreshes = new Set(['codeConductor.refresh', 'codeConductor.refreshRuns']);
  const silent: string[] = [];
  for (const { node, path } of all) {
    if (node.command?.command === 'vscode.open') { if (typeof node.command.arguments?.[0]?.fsPath !== 'string') silent.push(`${path}: vscode.open without a file`); continue; }
    if (node.command && builtIn.has(node.command.command)) continue;
    if (!node.command) {
      if (!node.children?.length && !node.tooltip && !node.description) silent.push(`${path}: no command and no explanation`);
      continue;
    }
    if (!host.commands.has(node.command.command)) { silent.push(`${path}: ${node.command.command} is not registered`); continue; }
    if (node.command.command.startsWith('codeConductor.') && !contributed.has(node.command.command)) silent.push(`${path}: ${node.command.command} is not contributed`);
    const before = { opened: host.opened.length, tasks: host.tasks.length, prompts: host.prompts, changes: host.changes.length };
    const messages = () => [vscode.window.showErrorMessage, vscode.window.showWarningMessage, vscode.window.showInformationMessage].reduce((sum, fn: any) => sum + fn.mock.calls.length, 0);
    const before2 = messages();
    let quickPicks = 0; host.picks = [(items: any[]) => { quickPicks += 1; void items; return undefined; }];
    try { await host.commands.get(node.command.command)!(...(node.command.arguments ?? [])); } catch (error) { silent.push(`${path}: ${node.command.command} threw ${String(error)}`); continue; }
    // Refreshing the views (tree change events) is the visible result of the refresh commands only.
    const visible = host.opened.length > before.opened || host.tasks.length > before.tasks || messages() > before2 || quickPicks > 0 || host.prompts > before.prompts || (refreshes.has(node.command.command) && host.changes.length > before.changes);
    if (!visible) silent.push(`${path}: ${node.command.command} produced no visible result`);
  }
  // Toolbar buttons are visible whatever the state; each must act, refresh, or explain.
  const toolbar = (JSON.parse(readFileSync(join(process.cwd(), 'apps/vscode/package.json'), 'utf8')).contributes.menus['view/title'] as Array<{ command: string; when?: string }>)
    .filter((item) => /view == codeConductor\.(overview|runs|workstation|policy)\b/.test(item.when ?? ''));
  for (const item of toolbar) {
    const path = `toolbar › ${item.when} › ${item.command}`;
    if (!host.commands.has(item.command)) { silent.push(`${path}: not registered`); continue; }
    const before = { opened: host.opened.length, tasks: host.tasks.length, prompts: host.prompts, changes: host.changes.length };
    const messages = () => [vscode.window.showErrorMessage, vscode.window.showWarningMessage, vscode.window.showInformationMessage].reduce((sum, fn: any) => sum + fn.mock.calls.length, 0);
    const before2 = messages();
    let quickPicks = 0; host.picks = [() => { quickPicks += 1; return undefined; }];
    try { await host.commands.get(item.command)!(); } catch (error) { silent.push(`${path}: threw ${String(error)}`); continue; }
    const visible = host.opened.length > before.opened || host.tasks.length > before.tasks || messages() > before2 || quickPicks > 0 || host.prompts > before.prompts || (refreshes.has(item.command) && host.changes.length > before.changes);
    if (!visible) silent.push(`${path}: produced no visible result`);
  }
  return { all, silent };
}
describe('extension task, evidence and knowledge events', () => {
  it.skipIf(process.platform !== 'linux')('opens only a named specialist note and its declared backlinks, while knowledge is enabled', async () => {
    const { run, runPath, state } = await setup(false);
    const repository = run.task.repository;
    const vault = join(temp, 'vault');
    const folder = join(vault, 'project');
    mkdirSync(folder, { recursive: true });
    const specialistId = 'sample-specialist';
    const noteId = agentNoteId(specialistId);
    expect(noteId).toBe('agent-sample-specialist');
    expect(agentNoteId('sample.specialist')).toMatch(/^agent-sha256-[a-f0-9]{64}$/);
    const write = (name: string, id: string, kind: string, edges: object[] = []) => writeFileSync(join(folder, `${name}.md`),
      `---\n${JSON.stringify({ code_conductor: { version: 1, id, kind, repository, sources: [{ kind: 'run', id: run.runId }], edges } })}\n---\nHuman note\n`);
    write('Specialist', noteId, 'agent');
    write('Linked lesson', 'lesson', 'lesson', [{ kind: 'related_to', target: noteId, source: 0 }]);
    write('Unrelated', 'unrelated', 'lesson');
    state.set(`codeConductor.knowledge.${encodeURIComponent(repository)}`, { vault, folder: 'project', repository });
    const assignment = run.assignments[0]!;
    const store = (withSpecialist: boolean) => writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({
      ...run, assignments: [{ ...assignment, ...(withSpecialist ? { manualSpecialist: { id: specialistId, pack: 'sample-pack', sourceDigest: 'a'.repeat(64), templateDigest: 'b'.repeat(64) } } : {}) }],
    }));
    const refresh = () => host.commands.get('codeConductor.refreshRuns')!();
    const knowledgeAction = () => rows().find((row: any) => row.contextValue === 'run').children
      .find((row: any) => row.label.startsWith('builder ·'))?.children?.find((row: any) => row.label === 'Related knowledge');
    await refresh();
    expect(knowledgeAction()).toBeUndefined();
    store(true);
    await refresh();
    const { command } = knowledgeAction();
    host.picks = [(items: Array<{ label: string }>) => {
      expect(items.map(({ label }) => label)).toEqual(['Specialist', 'Linked lesson']);
      return items[1];
    }, 'Open in editor'];
    await host.commands.get(command.command)!(...command.arguments);
    expect(host.opened.at(-1)?.fsPath).toBe(realpathSync(join(folder, 'Linked lesson.md')));
    expect(host.tasks).toHaveLength(0);
    const opened = host.opened.length;
    host.knowledgeSetting = false;
    await refresh();
    expect(knowledgeAction()).toBeUndefined();
    await host.commands.get(command.command)!(...command.arguments);
    expect(host.opened).toHaveLength(opened);
    host.knowledgeSetting = true;
    store(false);
    await host.commands.get(command.command)!(...command.arguments);
    expect(host.opened).toHaveLength(opened);
  });
  it('hides a replaced checkout run and refuses direct commands for it and for legacy runs', async () => {
    const { run, runPath } = await setup(false);
    const read = vi.mocked(readRepositoryRoots);
    const vscode = await import('vscode');
    const render = () => host.providers.get('code-conductor-run').provideTextDocumentContent(vscode.Uri.parse(`code-conductor-run:/${run.runId}.md`));
    const replan = host.commands.get('codeConductor.replanRun')!;
    const next = host.commands.get('codeConductor.nextActions')!;
    try {
      read.mockReturnValue(['f'.repeat(40)]);
      await host.commands.get('codeConductor.refreshRuns')!();
      expect(rows()).toEqual([]);
      expect(render()).not.toContain(run.task.objective);
      await replan(run.runId);
      await next(run.runId);
      const { repositoryIdentity: _identity, ...legacy } = run;
      writeFileSync(join(runPath, 'manifest.json'), JSON.stringify(legacy));
      await host.commands.get('codeConductor.refreshRuns')!();
      expect(rows()[0]).toMatchObject({ contextValue: 'readOnlyRun', description: 'Path-matched; identity unverified (read-only)' });
      expect(rows()[0].children.every((row: { command?: { command: string } }) => row.command?.command === 'codeConductor.openRun')).toBe(true);
      expect(render()).toContain('Path-matched; identity unverified (read-only)');
      expect(render()).not.toContain('## Gatekeeper evidence');
      await replan(run.runId);
      await next(run.runId);
      expect(host.inputOptions).toEqual([]);
      expect(host.pickOptions).toEqual([]);
      expect(host.tasks).toEqual([]);
    } finally { read.mockImplementation((path) => fixtureIdentity(path).rootCommits); }
  });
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
    const { state: discovered } = await setup(false); apmFound(discovered); host.picks = [(items: any[]) => [items[1]]];
    await host.commands.get('codeConductor.previewPacks')!(); expect(host.tasks).toHaveLength(1);
  });
  it.skipIf(process.platform !== 'linux')('plans one reviewed pack in a task and opens only that run\'s saved plan for review', async () => {
    const { run, state } = await setup(false); apmFound(state);
    const repository = run.task.repository;
    savePlan(installPlan(repository, 'github-expert-engineer-pack', '1'.repeat(64)));
    vi.setSystemTime(new Date('2026-10-28T01:05:00Z'));
    const second = installPlan(repository, 'github-expert-engineer-pack', '2'.repeat(64));
    host.picks = [(items: any[]) => { savePlan(second); return items.find((item) => item.pack === 'github-expert-engineer-pack'); }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(host.tasks).toHaveLength(1);
    expect(cliArgs(host.tasks[0])).toEqual(['apm-install', '--plan', '--pack', 'github-expert-engineer-pack', '--repo', repository]);
    const review = host.opened.at(-1);
    expect(review.scheme).toBe('code-conductor-plan');
    expect(review.path).toBe(`/${second.digest}.md`);
    const text = host.documents.get(review.toString()).getText();
    expect(text).toContain('# APM install plan');
    expect(text).toContain(second.digest);
    expect(text).toContain('It is not approved yet');
    expect(fetchPackSuggestions).not.toHaveBeenCalled();
  });
  it.skipIf(process.platform !== 'linux')('declining a suggested pack leaves the repository and saved plans unchanged', async () => {
    const { run, state } = await setup(false); apmFound(state);
    const repository = run.task.repository;
    vi.mocked(fetchPackSuggestions).mockResolvedValueOnce({
      catalogCommit: 'a'.repeat(40), diagnostics: [],
      suggestions: [{ pack: 'github-expert-engineer-pack', presetId: 'github', reason: 'Workflow files were found.', matchedPaths: ['.github/workflows/ci.yml'] }],
    });
    let offered: unknown[] = [];
    host.picks = [(items: Array<{ label: string }>) => items.find((item) => item.label === 'Suggested packs…'), (items: unknown[]) => {
      offered = items;
      return undefined;
    }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(offered).toEqual([expect.objectContaining({ label: 'github-expert-engineer-pack', detail: expect.stringContaining('Workflow files were found. — Example matches: .github/workflows/ci.yml') })]);
    expect(fetchPackSuggestions).toHaveBeenCalledWith(repository, { signal: expect.any(AbortSignal) });
    expect(host.tasks).toHaveLength(0);
    expect(listSavedPlans(repository)).toEqual([]);
    expect(existsSync(join(repository, 'apm.yml'))).toBe(false);
  });
  it.skipIf(process.platform !== 'linux')('accepting a suggestion launches the existing plan and review; catalog candidates cannot plan', async () => {
    const { run, state } = await setup(false); apmFound(state);
    const repository = run.task.repository;
    const result = {
      catalogCommit: 'a'.repeat(40), diagnostics: [],
      suggestions: [
        { pack: 'terraform-expert-engineer-pack', presetId: 'terraform', reason: 'Terraform files were found.', matchedPaths: ['main.tf'] },
        { pack: 'github-expert-engineer-pack', presetId: 'github', reason: 'Workflow files were found.', matchedPaths: ['.github/workflows/ci.yml'] },
      ],
    };
    const browse = (items: Array<{ label: string }>) => items.find((item) => item.label === 'Suggested packs…');
    vi.mocked(fetchPackSuggestions).mockResolvedValue(result);
    host.picks = [browse, 'first'];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(host.tasks).toHaveLength(0);
    expect(listSavedPlans(repository)).toEqual([]);

    const plan = installPlan(repository, 'github-expert-engineer-pack', 'suggested');
    host.picks = [browse, (items: Array<{ label: string }>) => {
      savePlan(plan);
      return items.find((item) => item.label === 'github-expert-engineer-pack');
    }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(host.tasks).toHaveLength(1);
    expect(cliArgs(host.tasks[0])).toEqual(['apm-install', '--plan', '--pack', 'github-expert-engineer-pack', '--repo', repository]);
    expect(host.opened.at(-1).path).toBe(`/${plan.digest}.md`);
    expect(host.documents.get(host.opened.at(-1).toString()).getText()).toContain('It is not approved yet');
    expect(existsSync(join(repository, 'apm.yml'))).toBe(false);
  });
  it.skipIf(process.platform !== 'linux')('opens no review when the finished plan task saved no new plan', async () => {
    const { run, state } = await setup(false); apmFound(state);
    savePlan(installPlan(run.task.repository, 'github-expert-engineer-pack', '1'.repeat(64)));
    vi.setSystemTime(new Date('2026-10-28T01:05:00Z'));
    host.picks = ['first'];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(host.tasks).toHaveLength(1);
    expect(host.opened.filter((uri: any) => uri.scheme === 'code-conductor-plan')).toHaveLength(0);
  });
  it.skipIf(process.platform !== 'linux')('applies a saved plan in a terminal task only after its review and an explicit Continue', async () => {
    const { run, state } = await setup(false); apmFound(state);
    const repository = run.task.repository; const { digest } = installPlan(repository, 'typescript-distinguished-engineer-pack', '3'.repeat(64));
    savePlan(installPlan(repository, 'typescript-distinguished-engineer-pack', '3'.repeat(64)));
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
    const { run, state } = await setup(false); apmFound(state);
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
    const { run, state } = await setup(false); apmFound(state);
    const repository = run.task.repository;
    const manifest = (...entries: string[]) => `name: r\ntargets: [codex]\ndependencies:\n  apm: [${entries.join(', ')}]\ncompilation:\n  source_attribution: true\n`;
    const stale = `hybridcloudworks/Proj-AgentPacks/typescript-distinguished-engineer-pack#${'b'.repeat(40)}`;
    let offered: string[] = [];
    let descriptions: string[] = [];
    writeFileSync(join(repository, 'apm.yml'), manifest(reference('github-expert-engineer-pack'), stale));
    host.picks = [(items: any[]) => { offered = items.map((item) => item.label); descriptions = items.map((item) => item.description); return undefined; }];
    await host.commands.get('codeConductor.planPackInstall')!();
    // An older commit must be updated or removed before anything else can change.
    expect(offered).toEqual(['Update typescript-distinguished-engineer-pack', 'Remove typescript-distinguished-engineer-pack', 'Suggested packs…']);
    // Both commits are shown short, without a truncation note.
    expect(descriptions[0]).toBe(`declared ${'b'.repeat(12)} → reviewed ${REVIEWED_PACK_PINS['typescript-distinguished-engineer-pack'].slice(0, 12)}`);
    writeFileSync(join(repository, 'apm.yml'), manifest(reference('github-expert-engineer-pack')));
    vi.setSystemTime(new Date('2026-10-28T01:05:00Z'));
    const removal = installPlan(repository, 'github-expert-engineer-pack', '6'.repeat(64), [], 'remove', manifest(reference('github-expert-engineer-pack'))); const { digest } = removal;
    host.picks = [(items: any[]) => {
      offered = items.map((item) => item.label);
      // The finished task saved an add plan and the removal plan; only the removal is this run's.
      savePlan(installPlan(repository, 'github-expert-engineer-pack', '7'.repeat(64)));
      savePlan(removal);
      return items.find((item) => item.label === 'Remove github-expert-engineer-pack');
    }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(offered).toEqual(['Add typescript-distinguished-engineer-pack', 'Remove github-expert-engineer-pack', 'Suggested packs…']);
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
    const { run, state } = await setup(false); apmFound(state);
    const repository = run.task.repository;
    let offered: { label: string; description: string }[] = [];
    host.picks = [(items: any[]) => { offered = items; return undefined; }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(offered[0]?.description).toMatch(/ · codex$/);
    writeFileSync(join(repository, 'apm.yml'), 'name: r\ntargets: [claude, copilot]\ndependencies:\n  apm: []\ncompilation:\n  source_attribution: true\n');
    host.picks = [(items: any[]) => { offered = items; return undefined; }];
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(offered.map((item) => item.description)).toEqual([
      expect.stringMatching(/^reviewed pin [0-9a-f]{12} · claude, copilot$/),
      expect.stringMatching(/^reviewed pin [0-9a-f]{12} · claude, copilot$/),
      'Optional: match local filenames against the public pack presets',
    ]);
    expect(host.tasks).toHaveLength(0);
  });
  it.skipIf(process.platform !== 'linux')('explains, and starts nothing, when the manifest cannot be planned', async () => {
    const { run, state } = await setup(false); apmFound(state);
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
  it.skipIf(process.platform !== 'linux')('refuses the pack commands from the palette when discovery did not find APM, before any terminal opens (#249 F3)', async () => {
    const { run, state } = await setup(false);
    state.set('codeConductor.startupDiscovery', { version: 4, capturedAt: '2026-10-28T01:00:00Z', commands: { apm: false }, extensions: {}, wrappers: {} });
    savePlan(installPlan(run.task.repository, 'github-expert-engineer-pack', '8'.repeat(64)));
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage);
    const missing = 'The APM CLI was not discovered. Install APM 0.40.0, then run Refresh Local Discovery. No APM process was started.';
    for (const command of ['codeConductor.previewPacks', 'codeConductor.planPackInstall', 'codeConductor.applyPackInstall', 'codeConductor.auditPacks']) {
      warn.mockClear(); host.picks = [(items: any[]) => [items[0]]];
      await host.commands.get(command)!();
      expect(warn, command).toHaveBeenCalledWith(missing);
    }
    // With no discovery cached yet, the same refusal: the rows also offer none of these.
    state.delete('codeConductor.startupDiscovery'); warn.mockClear();
    await host.commands.get('codeConductor.planPackInstall')!();
    expect(warn).toHaveBeenCalledWith(missing);
    expect(host.tasks).toHaveLength(0);
    expect(host.pickOptions).toHaveLength(0);
    expect(fetchPackSuggestions).not.toHaveBeenCalled();
  });
  it.skipIf(process.platform !== 'linux')('counts a plan computed against apm.yml that has since changed as outdated, not applicable, and stops before applying it (#249 F1)', async () => {
    const { run, state } = await setup(false); apmFound(state);
    const repository = run.task.repository;
    const manifest = `name: r\ntargets: [codex]\ndependencies:\n  apm: [${reference('github-expert-engineer-pack')}]\ncompilation:\n  source_attribution: true\n`;
    writeFileSync(join(repository, 'apm.yml'), manifest);
    const saved = installPlan(repository, 'github-expert-engineer-pack', '9'.repeat(64), [], 'remove', manifest);
    savePlan(saved);
    const applyRow = () => host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Packs').children.find((node: any) => node.label === 'Apply a saved plan');
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(applyRow().description).toBe('1 applicable · 0 blocked');
    // Applying (or any edit) changes apm.yml, so the saved plan can no longer match.
    writeFileSync(join(repository, 'apm.yml'), 'name: r\ntargets: [codex]\ndependencies:\n  apm: []\ncompilation:\n  source_attribution: true\n');
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(applyRow().description).toBe('0 applicable · 0 blocked · 1 outdated');
    expect(applyRow().tooltip).toContain('An outdated plan was computed against an apm.yml, apm.lock.yaml or .gitignore that has since changed');
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage); warn.mockClear();
    let description = '';
    host.picks = [(items: any[]) => { description = items[0].description; return items[0]; }];
    await host.commands.get('codeConductor.applyPackInstall')!();
    expect(description).toBe('outdated · APM files changed since it was planned');
    expect(warn).toHaveBeenCalledWith('This plan is outdated: apm.yml, apm.lock.yaml or .gitignore changed since it was computed (for example, it was already applied), so applying would be refused. Plan again; nothing was written.');
    expect(host.tasks).toHaveLength(0);
  });
  it('refuses the pack audit on remote hosts other than WSL, before asking for a repository (#249)', async () => {
    const { run, state } = await setup(false); apmFound(state);
    writeFileSync(join(run.task.repository, 'apm.yml'), 'targets: [codex]\ndependencies:\n  apm: []\n');
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage);
    const info = vi.mocked(vscode.window.showInformationMessage);
    for (const remote of ['ssh-remote', 'dev-container', 'attached-container', 'codespaces', 'tunnel']) {
      host.remoteName = remote;
      await host.commands.get('codeConductor.refreshRuns')!();
      const packs = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Packs').children;
      const audit = packs.find((node: any) => node.label === 'Audit');
      expect(audit.description, remote).toMatch(/ · requires a local or WSL workspace$/);
      expect(audit.tooltip, remote).toContain('The pack audit requires a local or WSL workspace. No APM process was started.');
      expect(audit.command, remote).toBeUndefined();
      warn.mockClear(); info.mockClear();
      await host.commands.get('codeConductor.auditPacks')!();
      expect(warn, remote).toHaveBeenCalledWith('Pack audit requires a trusted local or WSL workspace; this remote host is not supported. No APM process was started.');
      expect(info, remote).not.toHaveBeenCalled();
    }
    expect(host.tasks).toHaveLength(0);
    expect(host.pickOptions).toHaveLength(0);
  });
  it('offers the pack audit in a trusted local or WSL workspace with APM discovered', async () => {
    const { run, state } = await setup(false); host.remoteName = 'wsl'; apmFound(state);
    writeFileSync(join(run.task.repository, 'apm.yml'), 'targets: [codex]\ndependencies:\n  apm: []\n');
    await host.commands.get('codeConductor.refreshRuns')!();
    const packs = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Packs').children;
    expect(packs.find((node: any) => node.label === 'Audit')).toMatchObject({ description: expect.stringMatching(/ · run explicitly$/), command: { command: 'codeConductor.auditPacks' } });
    host.remoteName = undefined;
    await host.commands.get('codeConductor.refreshRuns')!();
    const local = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Packs').children;
    expect(local.find((node: any) => node.label === 'Audit')).toMatchObject({ command: { command: 'codeConductor.auditPacks' } });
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
    const saved = installPlan(repository, 'typescript-distinguished-engineer-pack', '5'.repeat(64));
    savePlan(saved);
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
    expect(cliArgs(host.tasks[2]).slice(0, 3)).toEqual(['apm-install', '--apply', saved.digest]);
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
    expect(knowledgeNode.children.map((node: any) => node.label)).toEqual(['Browse related knowledge', 'Find knowledge by source', 'Search note text', 'Review knowledge', 'Disconnect knowledge vault']);
    expect(knowledgeNode.children[1].command.command).toBe('codeConductor.knowledgeBySource');
    expect(knowledgeNode.children[3].command.command).toBe('codeConductor.reviewKnowledge');
    expect(knowledgeNode.children[4].command.command).toBe('codeConductor.disconnectKnowledge');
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
    expect(host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Knowledge').children.map((node: any) => node.label)).toEqual(['Connect / browse knowledge', 'Set up an empty vault']);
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
  it('says no repository is selected in the status bar of a multi-root workspace and offers the picker', async () => {
    await setup(false);
    const alpha = join(temp, 'alpha'); const beta = join(temp, 'beta'); mkdirSync(alpha); mkdirSync(beta);
    host.folders = [{ uri: { fsPath: alpha }, name: 'alpha' }, { uri: { fsPath: beta }, name: 'beta' }];
    await host.commands.get('codeConductor.refresh')!();
    expect(host.statusItems.at(-1)).toMatchObject({ text: '$(folder) Conductor: No repository selected', command: 'codeConductor.selectWorkspace' });

    host.picks = [(items: any[]) => items.find((item) => item.description === beta)];
    await host.commands.get('codeConductor.selectWorkspace')!();
    expect(host.statusItems.at(-1).text).not.toContain('No repository selected');
    expect(host.statusItems.at(-1).command).toBe('codeConductor.doctor');

    host.folders = [];
    await host.commands.get('codeConductor.refresh')!();
    expect(host.statusItems.at(-1)).toMatchObject({ text: '$(radio-tower) Conductor: No Workspace', command: 'codeConductor.doctor' });
  });
  it('writes tooltips as plain text without Markdown syntax that the escaped tooltip would show literally', async () => {
    const { runPath, run } = await setup(true);
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, results: [awaitingResult] }));
    await host.commands.get('codeConductor.refreshRuns')!();
    const all = (nodes: any[]): any[] => nodes.flatMap((node: any) => [node, ...all(node.children ?? [])]);
    const trees = ['codeConductor.overview', 'codeConductor.runs', 'codeConductor.workstation', 'codeConductor.policy'];
    const tips = trees.flatMap((id) => all(host.trees.get(id).getChildren().map((item: any) => item.node))).map((node: any) => node.tooltip).filter((tip: any) => tip && typeof tip === 'object');
    expect(tips.length).toBeGreaterThan(5);
    for (const tip of tips) expect(tip.value).not.toContain('**');
    const runTip = all(rows()).find((node: any) => node.contextValue === 'run').tooltip.value;
    expect(runTip.startsWith(`${run.runId} · risk R1`)).toBe(true);
    const client = all(host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node)).find((node: any) => node.label === 'OpenAI Codex');
    expect(client.tooltip.value).not.toContain('`');
    expect(client.tooltip.value).toContain('Command: codex');
  });
  it('does not call a client installed when only a Windows batch wrapper of it was found', async () => {
    const { state } = await setup(false);
    state.set('codeConductor.startupDiscovery', { version: 4, capturedAt: '2026-10-28T01:00:00Z', commands: { node: true, git: true, gh: true, codex: true, claude: true }, extensions: {}, wrappers: { codex: 'codex.cmd' } });
    await host.commands.get('codeConductor.refreshRuns')!();
    const clients = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'AI clients');
    const codex = clients.children.find((node: any) => node.label === 'OpenAI Codex');
    expect(codex).toMatchObject({ description: 'codex.cmd only · cannot start', icon: 'warning' });
    expect(codex.tooltip.value).toContain('Found only as codex.cmd, a script that needs cmd.exe.');
    expect(codex.tooltip.value).not.toContain('Installed.');
    expect(clients.children.find((node: any) => node.label === 'Claude Code')).toMatchObject({ description: 'installed', icon: 'pass' });
    expect(clients.description).toBe(`${clients.children.filter((node: any) => node.icon === 'pass').length} installed`);
    expect(clients.children.filter((node: any) => node.icon === 'pass').map((node: any) => node.label)).not.toContain('OpenAI Codex');
    expect(overview().find((node: any) => node.label.startsWith('Workstation:')).description).toBe(clients.description.replace(' installed', ' AI client(s) installed'));
  });
  it('does not plan a task whose objective is only spaces', async () => {
    await setup(false);
    host.inputs = ['   \t  '];
    await host.commands.get('codeConductor.plan')!();
    const validate = host.inputOptions[0].validateInput;
    expect(validate('   ')).toMatch(/spaces alone are not a task/);
    expect(validate('  Add a test for subtract()  ')).toBeUndefined();
    expect(host.pickOptions).toHaveLength(0);
    expect(host.tasks).toHaveLength(0);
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
    // No passing audit is on record for this repository, and none is implied by a lock with matching pins.
    expect(audit).toMatchObject({ description: 'no current passing audit · APM CLI not discovered' });
    expect(audit.tooltip).toContain('has no passing audit on record that still applies to this repository');
    expect(audit.command).toBeUndefined();
    expect(preview).toBeDefined();
    expect(preview.command).toBeUndefined();
    expect(packs.find((node: any) => node.label === 'example-pack')).toMatchObject({ description: `locked · ${'a'.repeat(12)} · no recorded hashes`, icon: 'package' });
    // With hashes in the lock, a hand-edited deployed file shows on the pack row; this is a content comparison, not an audit.
    const deployed = '.codex/agents/example.md';
    mkdirSync(join(run.task.repository, '.codex/agents'), { recursive: true });
    writeFileSync(join(run.task.repository, deployed), 'edited by hand\n');
    writeFileSync(join(run.task.repository, 'apm.lock.yaml'), `${readFileSync(join(run.task.repository, 'apm.lock.yaml'), 'utf8')}  deployed_file_hashes:\n    ${deployed}: sha256:${createHash('sha256').update('as deployed\n').digest('hex')}\n`);
    await host.commands.get('codeConductor.refreshRuns')!();
    const drifted = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Packs').children.find((node: any) => node.label === 'example-pack');
    expect(drifted).toMatchObject({ description: `locked · ${'a'.repeat(12)} · 1 file(s) differ from the lock`, icon: 'warning' });
    expect(drifted.tooltip).toContain('1 changed, 0 missing, 0 unsafe or unreadable');
    expect(drifted.tooltip).toContain('A content comparison, not an audit.');
    writeFileSync(join(run.task.repository, deployed), 'as deployed\n');
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Packs').children.find((node: any) => node.label === 'example-pack').description).toBe(`locked · ${'a'.repeat(12)} · files match the lock`);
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
  it('keeps the optional knowledge layer off unless the user turns it on, and works without it', async () => {
    host.knowledgeSetting = undefined;
    // A repository's own workspace settings cannot turn it on.
    host.knowledgeWorkspaceSetting = true;
    const scan = vi.spyOn(knowledge, 'indexVault');
    const setupState = await setup(false);
    const vscode = await import('vscode');
    const workstation = () => host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node);
    const runChildren = () => rows().find((node: any) => node.contextValue === 'run').children.map((node: any) => node.label);
    expect(workstation().some((node: any) => node.label === 'Knowledge')).toBe(false);
    expect(runChildren()).not.toContain('Related knowledge');
    expect(runChildren().length).toBeGreaterThan(0);
    // A saved connection stays saved: a command reached while the layer is off changes nothing.
    const saved = { vault: temp, folder: 'notes', repository: host.folders[0].uri.fsPath };
    setupState.state.set(`codeConductor.knowledge.${encodeURIComponent(saved.repository)}`, saved);
    const info = vi.mocked(vscode.window.showInformationMessage);
    for (const command of ['codeConductor.knowledge', 'codeConductor.connectKnowledge', 'codeConductor.searchKnowledge', 'codeConductor.reviewKnowledge', 'codeConductor.updateManagedKnowledge', 'codeConductor.knowledgeBySource', 'codeConductor.knowledgeForActiveFile', 'codeConductor.disconnectKnowledge', 'codeConductor.setupKnowledgeVault']) {
      const before = info.mock.calls.length;
      await host.commands.get(command)!();
      // Each command says the layer is off, by itself, and does nothing else.
      expect(info.mock.calls.slice(before).map((call) => [String(call[0]).startsWith('Knowledge is off'), call[1]]), command).toEqual([[true, 'Open Settings']]);
    }
    expect(host.prompts).toBe(0);
    expect(scan).not.toHaveBeenCalled();
    expect(host.contextKeys.get('codeConductor.canReviewManagedKnowledgeUpdate')).toBe(false);
    expect(setupState.state.get(`codeConductor.knowledge.${encodeURIComponent(saved.repository)}`)).toEqual(saved);
    setupState.state.delete(`codeConductor.knowledge.${encodeURIComponent(saved.repository)}`);
    // Turning it on in user settings shows the rows without a reload: the settings listener redraws by itself.
    const toggle = async (value: boolean | undefined) => {
      host.knowledgeSetting = value;
      host.listeners.get('configuration')!({ affectsConfiguration: (key: string) => key === 'codeConductor.knowledge.enabled' });
      await vi.advanceTimersByTimeAsync(1);
    };
    await toggle(true);
    expect(workstation().find((node: any) => node.label === 'Knowledge').children.map((node: any) => node.label)).toEqual(['Connect / browse knowledge', 'Set up an empty vault']);
    expect(runChildren()).toContain('Related knowledge');
    // And turning it off again hides them the same way.
    await toggle(undefined);
    expect(workstation().some((node: any) => node.label === 'Knowledge')).toBe(false);
    expect(runChildren()).not.toContain('Related knowledge');
    // In a non-default profile the user's application-scoped value can be in effect without showing as globalValue.
    host.knowledgeWorkspaceSetting = undefined; host.knowledgeEffective = true;
    await toggle(undefined);
    expect(runChildren()).toContain('Related knowledge');
    // But an effective value is never trusted while a workspace value exists: that could be the repository's.
    host.knowledgeWorkspaceSetting = true;
    await toggle(undefined);
    expect(runChildren()).not.toContain('Related knowledge');
  });
  it('contributes the managed update command but gates the palette and direct invocation on a trusted local Linux host', async () => {
    const command = 'codeConductor.updateManagedKnowledge';
    const { contributes } = JSON.parse(readFileSync(join(process.cwd(), 'apps/vscode/package.json'), 'utf8'));
    expect(contributes.commands).toContainEqual(expect.objectContaining({ command }));
    expect(contributes.menus.commandPalette).toContainEqual({
      command, when: 'config.codeConductor.knowledge.enabled && isWorkspaceTrusted && codeConductor.canReviewManagedKnowledgeUpdate',
    });
    const { run, state } = await setup(false);
    const repository = run.task.repository;
    state.set(`codeConductor.knowledge.${encodeURIComponent(repository)}`, { vault: join(temp, 'vault'), folder: 'notes', repository });
    const warn = vi.mocked((await import('vscode')).window.showWarningMessage);
    const scan = vi.spyOn(knowledge, 'indexVault');
    const originalPlatform = process.platform;
    try {
      for (const [trusted, remote, platform] of [[false, undefined, 'linux'], [true, 'ssh-remote', 'linux'], [true, undefined, 'win32']] as const) {
        host.trusted = trusted; host.remoteName = remote;
        Object.defineProperty(process, 'platform', { value: platform });
        await host.commands.get('codeConductor.refreshRuns')!();
        expect(host.contextKeys.get('codeConductor.canReviewManagedKnowledgeUpdate')).toBe(false);
        await host.commands.get(command)!();
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('trusted local Linux workspace'));
      }
    } finally { Object.defineProperty(process, 'platform', { value: originalPlatform }); }
    expect(host.pickOptions).toEqual([]);
    expect(host.previews).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });
  it.skipIf(process.platform !== 'linux')('refuses without a verified writer and honours a declined exact managed-block preview', async () => {
    const { run, state } = await setup(false);
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage);
    const command = host.commands.get('codeConductor.updateManagedKnowledge')!;
    const repository = realpathSync(run.task.repository);
    const vault = join(realpathSync(temp), 'vault');
    const folder = join(vault, 'notes'); mkdirSync(folder, { recursive: true });
    const note = join(folder, 'example.md');
    const body = 'Old text.\n';
    const replacement = 'New text.\n';
    const before = `---\n${JSON.stringify({ code_conductor: { version: 1, id: 'example', kind: 'lesson', repository, sources: [], edges: [] } })}\n---\nHuman annotation.\n<!-- code-conductor:managed sha256=${createHash('sha256').update(body).digest('hex')} -->\n${body}<!-- code-conductor:managed-end -->\n`;
    writeFileSync(note, before, { mode: 0o600 });
    const contextKey = 'codeConductor.canReviewManagedKnowledgeUpdate';
    expect(host.contextKeys.get(contextKey)).toBe(false);
    await command();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('connect its knowledge vault'));
    state.set(`codeConductor.knowledge.${encodeURIComponent(run.task.repository)}`, { vault, folder: 'notes', repository });
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(host.contextKeys.get(contextKey)).toBe(true);
    const scan = vi.spyOn(knowledge, 'indexVault');
    await command();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('cannot exclude changes'));
    expect(scan).not.toHaveBeenCalled();
    expect(host.pickOptions).toEqual([]);
    expect(host.previews).toEqual([]);
    expect(readFileSync(note, 'utf8')).toBe(before);

    // The fixture controls all writers; this does not assert exclusion on a real VS Code host.
    const writer = vi.fn<NonNullable<knowledgeWrite.ManagedKnowledgeWriteHost['withExclusiveWriter']>>();
    vi.spyOn(knowledgeWrite, 'managedKnowledgeWriter').mockReturnValue(writer);
    host.activeEditor = { document: {
      uri: { scheme: 'untitled' }, languageId: 'plaintext', lineCount: 2,
      lineAt: () => ({ range: { end: {} } }), offsetAt: () => replacement.length, getText: () => replacement,
    } };
    host.picks = ['first'];
    warn.mockResolvedValueOnce(undefined);
    const open = vi.spyOn(vscode.workspace, 'openTextDocument');
    await command();
    expect(open).toHaveBeenCalledWith({ language: 'plaintext', content: expect.any(String) });
    expect(host.previews).toHaveLength(1);
    const [preview] = host.previews;
    expect(preview).toContain(`Note: ${JSON.stringify(note)}`);
    expect(preview).toContain('- "Old text.\\n"');
    expect(preview).toContain('+ "New text.\\n"');
    expect(preview).not.toContain('Human annotation.');
    const digest = preview?.match(/SHA-256: ([a-f0-9]{64})/)?.[1];
    expect(digest).toBeDefined();
    expect(warn).toHaveBeenLastCalledWith('Apply the previewed managed block update?', { modal: true, detail: expect.stringContaining(`SHA-256: ${digest}`) }, 'Update managed block');
    expect(vscode.window.showInformationMessage).toHaveBeenLastCalledWith('Managed note update cancelled. Nothing was written.');
    expect(writer).not.toHaveBeenCalled();
    expect(readFileSync(note, 'utf8')).toBe(before);
    expect(readdirSync(folder)).toEqual(['example.md']);
  });
  it.skipIf(process.platform !== 'linux')('sets up an empty vault through the Obsidian CLI only after its preview is approved, then connects it', async () => {
    const { run, state } = await setup(false);
    vi.useRealTimers();
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage);
    const vault = join(temp, 'Vault'); mkdirSync(join(vault, '.obsidian'), { recursive: true });
    // A stand-in for the Obsidian CLI: it logs each command and creates notes as the documented create command does.
    const bin = join(temp, 'bin'); mkdirSync(bin);
    // It runs outside the vault (Code Conductor runs it from its own folder), so it is told where the vault is.
    writeFileSync(join(bin, 'vault-path'), vault);
    writeFileSync(join(bin, 'obsidian'), `#!${process.execPath}\n` + String.raw`const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2);
const vault = fs.readFileSync(path.join(__dirname, 'vault-path'), 'utf8');
fs.appendFileSync(path.join(__dirname, 'obsidian.log'), args.slice(0, 2).join(' ') + ' #' + args.length + (process.cwd() === __dirname ? '' : ' wrong-cwd') + '\n');
if (args[0] === 'version') { console.log('1.12.7'); process.exit(0); }
if (args[1] === 'vault' && args[2] === 'info=path') { console.log(vault); process.exit(0); }
if (args[1] === 'create') { const target = path.join(vault, args[2].slice(5)); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, args[3].slice(8).split('\\n').join('\n'), { flag: 'wx' }); process.exit(0); }
process.exit(2);
`, { mode: 0o755 });
    // An obsidian inside the repository is never trusted, even first on PATH.
    writeFileSync(join(run.task.repository, 'obsidian'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${run.task.repository}:${process.env.PATH}`);
    host.dialogs = [[{ scheme: 'file', fsPath: vault }]];
    await host.commands.get('codeConductor.setupKnowledgeVault')!();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('is not trusted'));
    expect(host.previews).toEqual([]);
    rmSync(join(run.task.repository, 'obsidian'));
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    // Declining the preview writes nothing and runs no CLI command.
    host.dialogs = [[{ scheme: 'file', fsPath: vault }]]; warn.mockResolvedValueOnce(undefined as any);
    await host.commands.get('codeConductor.setupKnowledgeVault')!();
    expect(readdirSync(vault)).toEqual(['.obsidian']);
    expect(existsSync(join(bin, 'obsidian.log'))).toBe(false);
    host.dialogs = [[{ scheme: 'file', fsPath: vault }]]; warn.mockResolvedValueOnce('Create 3 notes' as any);
    await host.commands.get('codeConductor.setupKnowledgeVault')!();
    // The preview named the executable and showed every note in full.
    expect(host.previews.at(-1)).toContain(`Obsidian CLI: ${realpathSync(join(bin, 'obsidian'))}`);
    expect(host.previews.at(-1)).toContain('Code Conductor/repository/Runs and lessons.md');
    // The vault is checked before every create; every create has exactly four arguments, so never `overwrite`.
    expect(readFileSync(join(bin, 'obsidian.log'), 'utf8').trim().split('\n')).toEqual(['version #1', 'vault=Vault vault #3', 'vault=Vault create #4', 'vault=Vault vault #3', 'vault=Vault create #4', 'vault=Vault vault #3', 'vault=Vault create #4']);
    expect(readdirSync(join(vault, 'Code Conductor/repository')).sort()).toEqual(['Decisions.md', 'Project overview.md', 'Runs and lessons.md']);
    expect(readFileSync(join(vault, 'Code Conductor/repository/Project overview.md'), 'utf8')).toContain(`repository: ${realpathSync(run.task.repository)}`);
    expect(state.get(`codeConductor.knowledge.${encodeURIComponent(run.task.repository)}`)).toMatchObject({ folder: 'Code Conductor/repository' });
    const knowledgeRows = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Knowledge').children;
    expect(knowledgeRows.map((node: any) => node.label)).toContain('Browse related knowledge');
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
  it('does not scan or ask for a repository from the source commands in Restricted Mode or on remote hosts (#141)', async () => {
    const scan = vi.spyOn(knowledge, 'indexVault');
    await setup(false);
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage);
    for (const [trusted, remote] of [[false, undefined], [true, 'ssh-remote']] as const) {
      host.trusted = trusted; host.remoteName = remote; host.folders = [];
      const before = warn.mock.calls.length; const prompts = host.prompts; const picks = host.pickOptions.length;
      await host.commands.get('codeConductor.knowledgeBySource')!();
      await host.commands.get('codeConductor.knowledgeForActiveFile')!();
      await host.commands.get('codeConductor.knowledge')!();
      expect(warn.mock.calls.length).toBe(before + 3);
      expect(host.prompts).toBe(prompts); expect(host.pickOptions.length).toBe(picks);
    }
    // The remote refusal names the remote and the one remote that is supported (ADR 0032).
    expect(warn.mock.calls.some((call) => String(call[0]).includes('(ssh-remote)') && String(call[0]).includes('only Remote - WSL is supported'))).toBe(true);
    // None of them asked for, or about, a repository first.
    const info = vi.mocked(vscode.window.showInformationMessage);
    expect(info.mock.calls.filter((call) => /Select which repository|Open a repository folder/.test(String(call[0])))).toHaveLength(0);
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
  it('renders an executed R2 run from its stored manifest and results: roles, dependencies, providers, outcomes and gates, and nothing invented (#253)', async () => {
    const { run, runPath } = await setup(false);
    const reviewer = { id: 'review', taskId: 'T', agentId: 'reviewer', role: 'reviewer', stance: 'critical', provider: 'anthropic', harness: 'claude', surface: 'ide', billingChannel: 'subscription', authority: ['observe'], dependsOn: ['A'] };
    const validator = { id: 'validate', taskId: 'T', agentId: 'code-conductor-validator', role: 'validator', stance: 'neutral', provider: 'code-conductor', harness: 'internal-validator', surface: 'local', billingChannel: 'local', authority: ['observe'], dependsOn: ['A', 'review'] };
    const executed = {
      ...run, task: { ...run.task, risk: 'R2', objective: 'Executed R2 run' },
      assignments: [{ ...run.assignments[0]!, surface: 'ide' }, reviewer, validator],
      results: [
        { ...awaitingResult, surface: 'ide', status: 'completed', recommendation: 'ready' },
        { ...awaitingResult, assignmentId: 'review', agentId: 'reviewer', role: 'reviewer', stance: 'critical', provider: 'anthropic', harness: 'claude', surface: 'ide', status: 'completed', recommendation: 'changes_required', findings: [{ id: 'F1', severity: 'high', summary: 'Missing regression test', evidenceIds: [], blocking: true }] },
        { ...awaitingResult, assignmentId: 'validate', agentId: 'code-conductor-validator', role: 'validator', stance: 'neutral', provider: 'code-conductor', harness: 'internal-validator', surface: 'local', billingChannel: 'local', status: 'failed', recommendation: 'changes_required', blockers: ['lint failed'] },
      ],
      gates: [{ gate: 'unit-tests', status: 'passed', blocking: true, evidenceIds: [], summary: '12 passed' }, { gate: 'lint', status: 'failed', blocking: false, evidenceIds: [] }],
      mergeDecision: { decision: 'changes_required', rationale: 'A blocking review finding is open.', evidenceIds: [] },
    };
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify(executed));
    await host.commands.get('codeConductor.refreshRuns')!();
    // Read the rows the way VS Code does: through the tree provider's items.
    const tree = host.trees.get('codeConductor.runs');
    const runItem = tree.getChildren().find((item: any) => item.node.contextValue === 'run');
    expect(tree.getTreeItem(runItem).label).toBe('Executed R2 run');
    expect(runItem.node.tooltip.value).toContain('risk R2');
    const items = tree.getChildren(runItem).map((item: any) => tree.getTreeItem(item));
    // The complete child list: recorded rows, then the next actions this record derives. No stage or phase rows.
    expect(items.map((item: any) => item.label)).toEqual(['Decision: changes_required', 'Plan details and approval boundaries', 'builder · OpenAI Codex', 'reviewer · Claude Code', 'validator · Architect Code Conductor Validator', 'gate · unit-tests', 'gate · lint', 'Related knowledge', 'Resolve 1 blocking finding(s) from reviewer (claude@ide)', 'validator (internal-validator@local) failed', 'Re-plan from this objective']);
    const byLabel = (label: string) => items.find((item: any) => item.label === label);
    expect(byLabel('Decision: changes_required').description).toBe('A blocking review finding is open.');
    expect(byLabel('builder · OpenAI Codex').description).toBe('completed · ready');
    expect(byLabel('builder · OpenAI Codex').tooltip.value).toContain('builder (constructive, ide)');
    expect(byLabel('builder · OpenAI Codex').tooltip.value).toContain('Depends on: none. Provider: openai.');
    expect(byLabel('reviewer · Claude Code').description).toBe('completed · changes_required · 1 blocking');
    expect(byLabel('reviewer · Claude Code').tooltip.value).toContain('reviewer (critical, ide)');
    expect(byLabel('reviewer · Claude Code').tooltip.value).toContain('Depends on: A. Provider: anthropic.');
    expect(byLabel('reviewer · Claude Code').tooltip.value).toContain('high: Missing regression test');
    expect(byLabel('validator · Architect Code Conductor Validator').description).toBe('failed · changes_required');
    expect(byLabel('validator · Architect Code Conductor Validator').tooltip.value).toContain('code-conductor-validator (neutral, local)');
    expect(byLabel('validator · Architect Code Conductor Validator').tooltip.value).toContain('Depends on: A, review. Provider: code-conductor.');
    expect(byLabel('validator · Architect Code Conductor Validator').tooltip.value).toContain('lint failed');
    expect(byLabel('gate · unit-tests').description).toBe('passed · blocking · 12 passed');
    expect(byLabel('gate · lint').description).toBe('failed · advisory');
    expect(host.tasks).toEqual([]);
  });
  it('shows a planned provider that was absent from this machine as recorded, without swapping it or calling it available (#253)', async () => {
    const { run, runPath } = await setup(false);
    const planned = {
      ...run, assignments: [{ ...run.assignments[0]!, provider: 'amazon', harness: 'kiro', surface: 'acp' }],
      planReview: {
        version: 1, capturedAt: '2026-10-28T00:59:00Z',
        specializations: { source: 'none', values: [] },
        providers: [{ harness: 'kiro', provider: 'amazon', surface: 'acp', localClientRequired: true, inventory: 'absent' }, { harness: 'codex', provider: 'openai', surface: 'ide', localClientRequired: false, inventory: 'present' }],
        checks: { state: 'unavailable', selection: 'detected', gates: [] },
      },
    };
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify(planned));
    await host.commands.get('codeConductor.refreshRuns')!();
    const node = rows().find((row: any) => row.contextValue === 'run');
    const assignments = node.children.filter((row: any) => row.label.startsWith('builder ·'));
    expect(assignments.map((row: any) => row.label)).toEqual(['builder · Kiro']);
    expect(assignments[0].tooltip.value).toContain('Provider: amazon. Billing lane: subscription (planned, not authenticated). Current availability/trust: not recorded here.');
    // Open the summary through the plan row, as a person would.
    const plan = node.children.find((row: any) => row.label === 'Plan details and approval boundaries');
    await host.commands.get(plan.command.command)!(...plan.command.arguments);
    const text = [...host.documents.values()].find((item: any) => item.uri.scheme === 'code-conductor-run').getText();
    const chosen = text.split('\n').filter((line: string) => line.startsWith('- A: chosen'));
    expect(chosen).toEqual(['- A: chosen amazon / kiro / acp; no result recorded. Current availability/trust is not established by this record. Planning inventory: absent; local client required. This is adapter discovery, not authentication or trust.']);
    expect(text).toContain('| kiro | amazon / acp | yes | absent |');
    expect(text).toContain('| codex | openai / ide | no | present |');
    expect(text).toContain('no alternative is automatically selected here');
    expect(text).not.toMatch(/chosen openai/);
    expect(host.tasks).toEqual([]);
  });
  it('leaves no row of the previous run or repository behind when switching between them (#253)', async () => {
    const vscode = await import('vscode');
    const shown: string[] = [];
    vi.spyOn(vscode.window, 'showTextDocument').mockImplementation((async (document: any) => { shown.push(document.uri.path); return undefined; }) as any);
    const { run, runPath } = await setup(false);
    const repository = run.task.repository;
    const provider = host.providers.get('code-conductor-run');
    const render = (id: string): string => provider.provideTextDocumentContent(vscode.Uri.parse(`code-conductor-run:/${id}.md`));
    const first = { ...run, task: { ...run.task, objective: 'First run only' }, assignments: [{ ...run.assignments[0]!, agentId: 'agent-first-only', role: 'first-role' }] };
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify(first));
    const secondId = 'CC-test-second'; mkdirSync(join(runPath, '..', secondId));
    const second = { ...run, runId: secondId, task: { ...run.task, objective: 'Second run only' }, assignments: [{ ...run.assignments[0]!, agentId: 'agent-second-only', role: 'second-role', harness: 'kiro', provider: 'amazon' }], gates: [{ gate: 'second-gate', status: 'passed', blocking: true, evidenceIds: [] }] };
    writeFileSync(join(runPath, '..', secondId, 'manifest.json'), JSON.stringify(second));
    const foreignRepository = join(temp, 'other-repository'); mkdirSync(foreignRepository);
    const foreignId = 'CC-test-foreign'; mkdirSync(join(runPath, '..', foreignId));
    writeFileSync(join(runPath, '..', foreignId, 'manifest.json'), JSON.stringify({ ...run, runId: foreignId, repositoryIdentity: fixtureIdentity(foreignRepository), task: { ...run.task, repository: foreignRepository, objective: 'Other repository run' }, assignments: [{ ...run.assignments[0]!, agentId: 'agent-foreign-only', role: 'foreign-role' }] }));
    await host.commands.get('codeConductor.refreshRuns')!();
    const runs = () => rows().filter((row: any) => row.contextValue === 'run');
    // Every top-level row, so a foreign record shown as an unavailable row is caught too.
    const top = () => rows().map((row: any) => row.label);
    /** Every run id a row (or its children) is bound to through its command. */
    const boundRuns = (nodes: any[]): string[] => nodes.flatMap((node: any) => [...(typeof node.command?.arguments?.[0] === 'string' && node.command.arguments[0].startsWith('CC-') ? [node.command.arguments[0]] : []), ...boundRuns(node.children ?? [])]);
    const childLabels = (row: any) => row.children.filter((child: any) => child.command?.command !== 'codeConductor.performAction').map((child: any) => child.label);
    expect(top()).toEqual(['Second run only', 'First run only']);
    const [secondRow, firstRow] = runs();
    expect(childLabels(secondRow)).toEqual(['Planned only', 'Plan details and approval boundaries', 'second-role · Kiro', 'gate · second-gate', 'Related knowledge', 'Re-plan from this objective']);
    expect(childLabels(firstRow)).toEqual(['Planned only', 'Plan details and approval boundaries', 'first-role · OpenAI Codex', 'Related knowledge', 'Re-plan from this objective']);
    expect(new Set(boundRuns([secondRow]))).toEqual(new Set([secondId]));
    expect(new Set(boundRuns([firstRow]))).toEqual(new Set([run.runId]));
    // Clicking one run, then the other, shows each run's own summary in turn.
    await host.commands.get(firstRow.command.command)!(...firstRow.command.arguments);
    expect(shown.at(-1)).toBe(`/${run.runId}.md`);
    expect(render(run.runId)).toContain('agent-first-only');
    expect(render(run.runId)).not.toMatch(/agent-second-only|second-gate|Second run only|agent-foreign-only/);
    await host.commands.get(secondRow.command.command)!(...secondRow.command.arguments);
    expect(shown.at(-1)).toBe(`/${secondId}.md`);
    expect(render(secondId)).toContain('agent-second-only');
    expect(render(secondId)).not.toMatch(/agent-first-only|First run only|agent-foreign-only/);
    // Switching repository replaces every run row and command binding, and the open summaries stop rendering.
    host.folders = [{ uri: { fsPath: repository }, name: 'repository' }, { uri: { fsPath: foreignRepository }, name: 'other-repository' }];
    host.picks = [(items: any[]) => items.find((item) => item.description === foreignRepository)];
    await host.commands.get('codeConductor.selectWorkspace')!();
    expect(top()).toEqual(['Other repository run']);
    expect(childLabels(runs()[0])).toEqual(['Planned only', 'Plan details and approval boundaries', 'foreign-role · OpenAI Codex', 'Related knowledge', 'Re-plan from this objective']);
    expect(new Set(boundRuns(rows()))).toEqual(new Set([foreignId]));
    expect(new Set(boundRuns(overview()))).not.toContain(run.runId);
    expect(new Set(boundRuns(overview()))).not.toContain(secondId);
    expect(render(run.runId)).toBe(`Run ${run.runId} could not be read here. Use \`ccon next --run ${run.runId}\` in a terminal.`);
    expect(render(secondId)).toBe(`Run ${secondId} could not be read here. Use \`ccon next --run ${secondId}\` in a terminal.`);
    const openedBefore = shown.length;
    await host.commands.get('codeConductor.openRun')!(secondId);
    expect(shown.length).toBe(openedBefore);
    // Switching back restores only this repository's runs.
    host.picks = [(items: any[]) => items.find((item) => item.description === repository)];
    await host.commands.get('codeConductor.selectWorkspace')!();
    expect(top()).toEqual(['Second run only', 'First run only']);
    expect(new Set(boundRuns(rows()))).toEqual(new Set([secondId, run.runId]));
    expect(render(foreignId)).toBe(`Run ${foreignId} could not be read here. Use \`ccon next --run ${foreignId}\` in a terminal.`);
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
      repositoryIdentity: fixtureIdentity(foreignRepository),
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
  it('follows workspace folders added and removed while the window is open (#263)', async () => {
    const { run, runPath } = await setup(false);
    const repository = run.task.repository;
    const other = join(temp, 'other'); mkdirSync(other);
    mkdirSync(join(runPath, '..', 'CC-other'));
    writeFileSync(join(runPath, '..', 'CC-other', 'manifest.json'), JSON.stringify({ ...run, runId: 'CC-other', repositoryIdentity: fixtureIdentity(other), task: { ...run.task, repository: other, objective: 'Other repository run' } }));
    const runLabels = () => rows().map((node: any) => node.label).filter((label: string) => !label.startsWith('Unassociated'));
    const activeApmWatchers = () => host.watchers.filter((pattern: any) => String(pattern?.pattern).includes('apm.yml') && !pattern.disposed).map((pattern: any) => pattern.base.uri.fsPath).sort();
    const foldersChanged = async (folders: string[]) => {
      host.folders = folders.map((path) => ({ uri: { fsPath: path }, name: path === other ? 'other' : 'repository' }));
      host.listeners.get('folders')!({});
      await vi.advanceTimersByTimeAsync(10);
    };
    expect(runLabels()).toEqual(['Test execution overview']);
    expect(activeApmWatchers()).toEqual([repository]);

    // Adding a folder makes the workspace multi-root: no repository is guessed, and both folders are watched.
    await foldersChanged([repository, other]);
    expect(runLabels()).toEqual(['Select a repository']);
    expect(activeApmWatchers()).toEqual([repository, other].sort());
    host.picks = [(items: any[]) => items.find((item) => item.description === other)];
    await host.commands.get('codeConductor.selectWorkspace')!();
    expect(runLabels()).toEqual(['Other repository run']);

    // Removing the selected folder drops its runs and its watcher; the remaining folder is used.
    await foldersChanged([repository]);
    expect(runLabels()).toEqual(['Test execution overview']);
    expect(activeApmWatchers()).toEqual([repository]);
    expect(host.statusItems.at(-1).text).not.toContain('No repository selected');

    // Adding it back does not silently select it again.
    await foldersChanged([repository, other]);
    expect(runLabels()).toEqual(['Select a repository']);
    expect(host.statusItems.at(-1)).toMatchObject({ text: '$(folder) Conductor: No repository selected' });

    // Removing every folder empties the views.
    await foldersChanged([]);
    expect(rows()).toEqual([]);
    expect(activeApmWatchers()).toEqual([]);
  });
  it('shows a task ended with Ctrl+C as cancelled, not succeeded (#263)', async () => {
    const { state } = await setup(false);
    apmFound(state);
    host.taskExitCode = 130;
    await host.commands.get('codeConductor.auditPacks')!();
    expect(host.tasks).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ label: 'Last task: cancelled' });
    const vscode = await import('vscode');
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('Architect Code Conductor task was interrupted or ended without an exit status; it did not complete.');
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalledWith(expect.stringContaining('task failed'));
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
    for (const text of ['{bad', JSON.stringify({ ...run, repositoryIdentity: fixtureIdentity(temp), task: { ...run.task, repository: temp } }), 'x'.repeat(1048577)]) {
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
    // Only watchers on the run store matter here; the repository's APM files have their own.
    const runWatchers = () => host.watchers.filter((watcher: any) => watcher.base === runs);
    // A watcher on a missing folder never receives events, and activation must not create private state.
    expect(runWatchers()).toEqual([]);
    expect(existsSync(join(temp, 'home'))).toBe(false);
    const write = (runId: string, objective: string) => {
      mkdirSync(join(runs, runId), { recursive: true });
      writeFileSync(join(runs, runId, 'manifest.json'), JSON.stringify({ runId, task: { id: 'T', objective, repository, acceptanceCriteria: [], risk: 'R1', constraints: [], createdAt: new Date().toISOString() }, repositoryIdentity: fixtureIdentity(repository), assignments: [], results: [], gates: [] }));
    };
    // Looking for the store never creates it.
    await vi.advanceTimersByTimeAsync(15000);
    expect(existsSync(join(temp, 'home'))).toBe(false);
    expect(runWatchers()).toEqual([]);
    // A first run started from a terminal ends no VS Code task; it still appears without a manual refresh.
    write('CC-first', 'First run on a clean machine');
    await vi.advanceTimersByTimeAsync(5000 + 151);
    expect(runWatchers()).toHaveLength(1);
    expect(JSON.stringify(rows())).toContain('First run on a clean machine');
    // The check stops once the watcher is armed; refreshing again adds no second watcher.
    expect(vi.getTimerCount()).toBe(0);
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(runWatchers()).toHaveLength(1);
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

  it('never renders a run as ready when an approval was refused or the risk needs a person (#140)', async () => {
    const { runPath, run } = await setup(false);
    const write = (extra: object) => writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, ...extra }));
    const completed = (run.assignments as any[]).map((assignment: any) => ({ taskId: 'T', assignmentId: assignment.id, agentId: assignment.agentId, role: assignment.role, stance: assignment.stance, provider: assignment.provider, harness: assignment.harness, billingChannel: assignment.billingChannel, status: 'completed', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [], recommendation: 'continue' }));
    const ready = { results: completed, gates: [{ gate: 'tests', status: 'passed', blocking: true, evidenceIds: [] }], mergeDecision: { decision: 'ready', rationale: 'Recorded ready.', evidenceIds: [] } };
    const at = new Date().toISOString();
    const approval = (status: string) => ({ requestDigest: 'f'.repeat(64), action: 'deployment', runId: run.runId, taskId: 'T', recipient: 'github', revision: 'b'.repeat(40), status, approver: 'terminal', requestedAt: at, decidedAt: at, summary: 'Open a draft pull request' });
    const runRow = () => rows().find((row: any) => row.contextValue === 'run');
    // A committed builder worktree under the Code Conductor root: what a ready run needs to offer a pull request.
    const worktree = join(temp, 'home', 'worktrees', 'repository', run.runId, 'A'); mkdirSync(worktree, { recursive: true });
    Object.assign(ready, { results: completed.map((result: any) => ({ ...result, changes: ['a.ts'] })), worktrees: [{ assignmentId: 'A', path: worktree, branch: `cc/${run.runId}/A`, baseSha: 'a'.repeat(40) }] });
    // The control: the same evidence with nothing refused is ready, and offers the pull request.
    write(ready);
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(runRow().decision).toBe('ready');
    expect(runRow().children.map((child: any) => child.label)).toContain('Open a draft pull request');
    const cases: [string, object][] = [...['denied', 'missing', 'expired', 'changed'].map((status): [string, object] => [status, { approvals: [approval(status)] }]), ['R3', { task: { ...run.task, risk: 'R3' } }]];
    for (const [label, extra] of cases) {
      write({ ...ready, ...extra });
      await host.commands.get('codeConductor.refreshRuns')!();
      const row = runRow();
      expect(row.decision, label).toBe('human_required');
      expect(row.children[0].label, label).toBe('Decision: human_required');
      expect(row.children.map((child: any) => child.label), label).not.toContain('Open a draft pull request');
    }
  });

  it('clicking any action row only copies, shows or starts a read-only command: no push, pull request, run or provider (#140)', async () => {
    const { runPath, run } = await setup(false);
    const base = { taskId: 'T', assignmentId: 'A', agentId: 'builder', role: 'builder', stance: 'constructive', provider: 'openai', harness: 'codex', billingChannel: 'subscription', changes: [], tests: [], evidence: [], findings: [], risks: [], blockers: [] };
    const at = new Date().toISOString();
    const states: object[] = [
      { results: [awaitingResult] },
      { results: [{ ...base, status: 'failed', recommendation: 'changes_required' }], gates: [{ gate: 'tests', status: 'failed', blocking: true, evidenceIds: [] }] },
      { results: [{ ...base, status: 'completed', recommendation: 'continue' }], gates: [{ gate: 'tests', status: 'passed', blocking: true, evidenceIds: [] }], mergeDecision: { decision: 'ready', rationale: 'Recorded ready.', evidenceIds: [] }, approvals: [{ requestDigest: 'f'.repeat(64), action: 'deployment', runId: run.runId, taskId: 'T', recipient: 'github', revision: 'b'.repeat(40), status: 'denied', approver: 'terminal', requestedAt: at, decidedAt: at, summary: 'Open a draft pull request' }] },
      // Ready with a committed builder worktree: Review in Source Control and Open a draft pull request are offered.
      { results: [{ ...base, status: 'completed', recommendation: 'continue', changes: ['a.ts'] }], gates: [{ gate: 'tests', status: 'passed', blocking: true, evidenceIds: [] }], mergeDecision: { decision: 'ready', rationale: 'Recorded ready.', evidenceIds: [] }, worktrees: [{ assignmentId: 'A', path: join(temp, 'home', 'worktrees', 'repository', run.runId, 'A'), branch: `cc/${run.runId}/A`, baseSha: 'a'.repeat(40) }] },
    ];
    mkdirSync(join(temp, 'home', 'worktrees', 'repository', run.runId, 'A'), { recursive: true });
    const offered: string[] = [];
    const vscode = await import('vscode');
    const info = vi.mocked(vscode.window.showInformationMessage);
    let clicked = 0;
    for (const state of states) {
      writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, ...state }));
      await host.commands.get('codeConductor.refreshRuns')!();
      const actions = rows().find((row: any) => row.contextValue === 'run').children.filter((row: any) => row.command?.command === 'codeConductor.performAction');
      offered.push(...actions.map((row: any) => row.label));
      for (const row of actions) {
        const before = host.tasks.length;
        await host.commands.get('codeConductor.performAction')!(...row.command.arguments);
        clicked += 1;
        // Only the read-only handoff and next commands may start, in a visible task.
        expect(host.tasks.slice(before).map((task: any) => cliArgs(task)[0]).filter((command: string) => !['handoff', 'next'].includes(command)), row.label).toEqual([]);
      }
    }
    expect(clicked).toBeGreaterThan(3);
    expect(offered).toEqual(expect.arrayContaining(['Open a draft pull request', `Review cc/${run.runId}/A in Source Control`]));
    // The awaiting run started only its read-only handoff; the others explained themselves and started nothing.
    expect(host.tasks.map((task: any) => cliArgs(task)[0])).toEqual(['handoff']);
    expect(info.mock.calls.map((call) => String(call[0]))).toEqual(expect.arrayContaining([expect.stringMatching(/^Human decision required/)]));
    // The pull request action only offers its commands to copy; the mock declines the copy, so nothing ran.
    const copy = info.mock.calls.find((call) => String(call[0]).startsWith('Open a draft pull request: copy this command'));
    expect((copy?.[1] as any)?.detail).toContain(`pr --run ${run.runId} --assignment A --create`);
    expect((copy?.[1] as any)?.modal).toBe(true);
  });

  it('links a draft pull request the run opened, and opens it only when it is in this repository\'s origin (#140)', async () => {
    const { runPath, run } = await setup(false);
    const vscode = await import('vscode');
    const external = vi.spyOn(vscode.env, 'openExternal');
    // This file stubs spawnSync; the origin check here runs real Git against real remotes.
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(spawnSync).mockImplementation(actual.spawnSync as any);
    try {
    const event = (url: string, repository: string) => JSON.stringify({ at: new Date().toISOString(), runId: run.runId, type: 'pull_request.created', assignmentId: 'A', message: url, data: { repository, head: 'c'.repeat(40), base: 'main' } }) + '\n';
    writeFileSync(join(runPath, 'events.jsonl'), event('https://github.com/owner/repo/pull/7', 'github.com/owner/repo'));
    await host.commands.get('codeConductor.refreshRuns')!();
    const row = rows().find((node: any) => node.contextValue === 'run').children.find((node: any) => node.label === 'Pull request #7');
    expect(row.children.map((child: any) => child.label)).toEqual(['Checks', 'Gatekeeper evidence']);
    expect(row.children[1].description).toBe('none recorded');
    expect(row.children[1].command.command).toBe('codeConductor.openRun');
    const click = (node: any) => host.commands.get('codeConductor.openPullRequest')!(...node.command.arguments);
    // Not a Git repository with that origin yet: nothing opens.
    await click(row);
    expect(external).not.toHaveBeenCalled();
    // An enclosing checkout's origin does not count: the selected folder must be the repository's top level.
    execFileSync('git', ['init', '-q'], { cwd: temp });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: temp });
    await click(row);
    expect(external).not.toHaveBeenCalled();
    rmSync(join(temp, '.git'), { recursive: true, force: true });
    execFileSync('git', ['init', '-q'], { cwd: run.task.repository });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/someone-else/repo.git'], { cwd: run.task.repository });
    await click(row);
    expect(external).not.toHaveBeenCalled();
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/Owner/repo.git'], { cwd: run.task.repository });
    await click(row.children[0]);
    expect(String(external.mock.calls.at(-1)?.[0])).toBe('https://github.com/owner/repo/pull/7/checks');
    host.trusted = false;
    await click(row);
    expect(external).toHaveBeenCalledTimes(1);
    host.trusted = true;
    // A row drawn for #7 does not open #8 recorded since: it asks for a refresh.
    writeFileSync(join(runPath, 'events.jsonl'), event('https://github.com/owner/repo/pull/8', 'github.com/owner/repo'));
    await click(row);
    expect(external).toHaveBeenCalledTimes(1);
    // Later events never push the record out of reach; a journal too large to read says so instead of hiding it.
    const filler = Array.from({ length: 2500 }, (_, index) => JSON.stringify({ at: new Date().toISOString(), runId: run.runId, type: 'assignment.progress', assignmentId: 'A', message: `step ${index}` })).join('\n') + '\n';
    writeFileSync(join(runPath, 'events.jsonl'), event('https://github.com/owner/repo/pull/7', 'github.com/owner/repo') + filler);
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(rows().find((node: any) => node.contextValue === 'run').children.map((node: any) => node.label)).toContain('Pull request #7');
    writeFileSync(join(runPath, 'events.jsonl'), event('https://github.com/owner/repo/pull/7', 'github.com/owner/repo') + filler.repeat(8));
    await host.commands.get('codeConductor.refreshRuns')!();
    const labelsNow = rows().find((node: any) => node.contextValue === 'run').children.map((node: any) => node.label);
    expect(labelsNow).toContain('Pull request: not shown');
    expect(labelsNow).not.toContain('Pull request #7');
    // A URL in another repository than the event names, not https, or with a dot segment, is never linked.
    for (const [url, repository] of [['https://github.com/attacker/repo/pull/7', 'github.com/owner/repo'], ['http://github.com/owner/repo/pull/7', 'github.com/owner/repo'], ['https://github.com/owner/repo/pull/7?x=1', 'github.com/owner/repo'], ['https://github.com/owner/../pull/7', 'github.com/owner/..']]) {
      writeFileSync(join(runPath, 'events.jsonl'), event(url!, repository!));
      await host.commands.get('codeConductor.refreshRuns')!();
      expect(rows().find((node: any) => node.contextValue === 'run').children.some((node: any) => String(node.label).startsWith('Pull request')), url).toBe(false);
    }
    } finally { vi.mocked(spawnSync).mockImplementation((() => ({ status: 1 })) as any); }
  });

  it('links recorded Gatekeeper evidence for the run\'s pull request to its read-only summary, and never reads GitHub (#283)', async () => {
    const { runPath, run } = await setup(false);
    const at = new Date().toISOString();
    const head = 'c'.repeat(40);
    const created = JSON.stringify({ at, runId: run.runId, type: 'pull_request.created', assignmentId: 'A', message: 'https://github.com/owner/repo/pull/7', data: { repository: 'github.com/owner/repo', head, base: 'main' } }) + '\n';
    const observed = (data: Record<string, unknown>) => JSON.stringify({ at, runId: run.runId, type: 'gatekeeper.observed', message: `owner/repo#7@${head}`, data: {
      source: 'gh pr view', repository: 'owner/repo', number: 7, url: 'https://github.com/owner/repo/pull/7', head, runHead: head, headMatchesRun: true, state: 'OPEN', draft: false,
      reviewDecision: 'APPROVED', mergeState: 'CLEAN', checks: { passed: 2, failed: 0, pending: 0, total: 2 }, reviews: { approved: 1, changesRequested: 0, other: 0, staleApprovals: 0 }, ready: true, blockers: 0, ...data,
    } }) + '\n';
    const launchers = [spawnSync, spawn, execFile, execFileSync, exec, execSync, fork].map((fn) => vi.mocked(fn as (...args: unknown[]) => unknown));
    writeFileSync(join(runPath, 'events.jsonl'), created + observed({}));
    for (const fn of launchers) fn.mockClear();
    await host.commands.get('codeConductor.refreshRuns')!();
    const gatekeeper = () => rows().find((node: any) => node.contextValue === 'run').children.find((node: any) => node.label === 'Pull request #7').children.find((node: any) => node.label === 'Gatekeeper evidence');
    expect(gatekeeper().description).toContain('all signals green then · cccccccccccc');
    expect(gatekeeper().command).toMatchObject({ command: 'codeConductor.openRun', arguments: [run.runId] });
    // Evidence for another pull request in the same journal is not this run's evidence.
    writeFileSync(join(runPath, 'events.jsonl'), created + observed({ number: 8, url: 'https://github.com/owner/repo/pull/8' }));
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(gatekeeper().description).toBe('none recorded');
    expect(launchers.map((fn) => fn.mock.calls.filter((call) => /\bgh\b/.test(String(call[0]))).length)).toEqual(launchers.map(() => 0));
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

  it('shows recorded assignment times, a person being needed, the head commit and approval times; older runs say not recorded (#251)', async () => {
    const { runPath, run } = await setup(false);
    const result = (extra: Record<string, unknown>) => ({ ...awaitingResult, status: 'completed', ...extra });
    const approval = { requestDigest: 'f'.repeat(64), action: 'commit', runId: run.runId, taskId: 'T', revision: 'b'.repeat(40), status: 'approved', approver: 'terminal', requestedAt: '2026-10-28T00:50:00.000Z', summary: 'Commit' };
    const worktree = { assignmentId: 'A', path: join(temp, 'wt'), branch: 'cc/T/builder', baseSha: 'c'.repeat(40) };
    const read = () => {
      const children = rows().find((row: any) => row.contextValue === 'run').children;
      const builder = children.find((row: any) => String(row.label).startsWith('builder ·'));
      return { builder, head: children.find((row: any) => String(row.label).startsWith('Head ·')), approval: children.find((row: any) => row.label === 'Approvals').children[0] };
    };
    // An older run recorded none of these: nothing is guessed.
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, results: [result({})], approvals: [approval], worktrees: [worktree] }));
    await host.commands.get('codeConductor.refreshRuns')!();
    let shown = read();
    expect(shown.builder.description).toBe('completed · human_required');
    expect(shown.builder.icon).toBe('pass');
    expect(shown.builder.tooltip.value).toContain('Start and end times: not recorded.');
    expect(shown.head).toMatchObject({ label: 'Head · cc/T/builder', description: 'not recorded · base cccccccccccc', icon: 'git-commit', command: { command: 'codeConductor.openRun' } });
    expect(String(shown.approval.tooltip)).toContain('Requested 2026-10-28T00:50:00.000Z; decision time not recorded.');
    // A run that recorded them shows them.
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, results: [result({ startedAt: '2026-10-28T00:40:00.000Z', endedAt: '2026-10-28T00:49:00.000Z', humanRequired: true })], approvals: [{ ...approval, decidedAt: '2026-10-28T00:50:07.000Z' }], worktrees: [{ ...worktree, headSha: 'd'.repeat(40) }] }));
    await host.commands.get('codeConductor.refreshRuns')!();
    shown = read();
    expect(shown.builder.description).toBe('needs a person · completed · human_required');
    expect(shown.builder.icon).toBe('person');
    expect(shown.builder.tooltip.value).toContain('Started 2026-10-28T00:40:00.000Z; ended 2026-10-28T00:49:00.000Z.');
    expect(shown.head.description).toBe('dddddddddddd · base cccccccccccc');
    expect(String(shown.approval.tooltip)).toContain('Requested 2026-10-28T00:50:00.000Z; decided 2026-10-28T00:50:07.000Z.');
  });

  it('re-plans from a run\'s recorded objective after review, as a dry run that executes nothing (#252)', async () => {
    const { runPath, run } = await setup(false);
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, task: { ...run.task, risk: 'R2', specializations: ['terraform', 'azure'] } }));
    await host.commands.get('codeConductor.refreshRuns')!();
    const row = rows().find((node: any) => node.contextValue === 'run').children.find((node: any) => node.label === 'Re-plan from this objective');
    expect(row).toMatchObject({ description: 'plans only · nothing is executed', command: { command: 'codeConductor.replanRun', arguments: [run.runId] } });
    const contributed = JSON.parse(readFileSync(join(process.cwd(), 'apps/vscode/package.json'), 'utf8')).contributes;
    expect(contributed.commands.some((item: any) => item.command === 'codeConductor.replanRun')).toBe(true);
    expect(contributed.menus.commandPalette).toContainEqual({ command: 'codeConductor.replanRun', when: 'false' });
    // The person reviews (and here edits) the recorded objective, then confirms the risk; the recorded risk is offered first.
    host.inputs = ['Test execution overview, again'];
    host.picks = [(items: any[]) => { expect(items[0]).toMatchObject({ label: 'R2', description: 'recorded for this run' }); return items[0]; }];
    await host.commands.get(row.command.command)!(...row.command.arguments);
    expect(host.inputOptions.at(-1)).toMatchObject({ value: 'Test execution overview' });
    expect(host.tasks).toHaveLength(1);
    expect(host.tasks[0].name).toBe('Architect Code Conductor Re-plan');
    expect(cliArgs(host.tasks[0])).toEqual(['run', '--repo', '.', '--risk', 'R2', '--objective', 'Test execution overview, again', '--specializations', 'terraform,azure']);
    expect(cliArgs(host.tasks[0])).not.toContain('--execute');
    // Cancelling the review plans nothing.
    host.inputs = [undefined];
    await host.commands.get('codeConductor.replanRun')!(run.runId);
    expect(host.tasks).toHaveLength(1);
  });
  it('refuses to re-plan a run of another repository, an unknown run or one with a specialization that is not a plain name (#252)', async () => {
    const { runPath, run } = await setup(false);
    const vscode = await import('vscode');
    await host.commands.get('codeConductor.replanRun')!('CC-missing');
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, task: { ...run.task, repository: join(temp, 'elsewhere') } }));
    await host.commands.get('codeConductor.replanRun')!(run.runId);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith('This run is not recorded for the selected repository, so it cannot be planned again here. Nothing was planned.');
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, task: { ...run.task, specializations: ['a,--execute'] } }));
    await host.commands.get('codeConductor.replanRun')!(run.runId);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('not a plain name'));
    expect(host.tasks).toHaveLength(0);
    expect(host.prompts).toBe(0);
  });
  it('coalesces file changes and refreshes from stored evidence', async () => {
    const { runPath, run } = await setup(false);
    run.task.objective = 'Updated objective'; writeFileSync(join(runPath, 'manifest.json'), JSON.stringify(run));
    for (let n = 0; n < 3; n++) host.listeners.get('fileChange')!({ path: watcherPath(join(runPath, 'manifest.json')) });
    expect(rows().find((row: any) => row.contextValue === 'run').label).toBe('Test execution overview');
    await vi.advanceTimersByTimeAsync(151);
    expect(rows().find((row: any) => row.contextValue === 'run').label).toBe('Updated objective');
  });
  it('starts each run label with its start time, so runs with similar objectives stay distinct in a narrow sidebar (#265)', async () => {
    const { run, runPath } = await setup(false);
    const objective = (end: string) => `Document the purpose of the repository in the README for new architects joining the landing-zone ${end}`;
    for (const [runId, end] of [['CC-20261215090000-a1b2c3d4', 'review'], ['CC-20261215093000-d4e5f6a7', 'rollout']] as const) {
      mkdirSync(join(runPath, '..', runId));
      writeFileSync(join(runPath, '..', runId, 'manifest.json'), JSON.stringify({ ...run, runId, task: { ...run.task, objective: objective(end) } }));
      host.listeners.get('fileChange')!({ path: watcherPath(join(runPath, '..', runId, 'manifest.json')) });
    }
    // Without a timestamp in its id, a run keeps the bare objective.
    await vi.advanceTimersByTimeAsync(151);
    expect(rows().filter((row: any) => row.contextValue === 'run').map((row: any) => row.label)).toContain('Test execution overview');
    rmSync(runPath, { recursive: true, force: true });
    host.listeners.get('fileChange')!({ path: watcherPath(join(runPath, 'manifest.json')) });
    await vi.advanceTimersByTimeAsync(151);
    const runRows = rows().filter((row: any) => row.contextValue === 'run');
    const labels = runRows.map((row: any) => row.label);
    // Newest first; the objective is cut so the whole label keeps the 72-character budget.
    expect(labels).toEqual([
      '12-15 09:30 · Document the purpose of the repository in the README for…',
      '12-15 09:00 · Document the purpose of the repository in the README for…',
    ]);
    expect(Math.max(...labels.map((label: string) => label.length))).toBeLessThanOrEqual(72);
    // The time moved out of the description, which keeps only the decision; the tooltip keeps the whole objective.
    expect(runRows[0].description).toBe('planned');
    expect(String(runRows[0].tooltip.value ?? runRows[0].tooltip)).toContain(objective('rollout'));
    // The Overview names the latest run by its objective, without the time.
    expect(overview().find((row: any) => String(row.label).startsWith('Latest run: ')).label).toBe(`Latest run: ${'Document the purpose of the repository in the README for new architects joining the landing-zone rollout'.slice(0, 71).trimEnd()}…`);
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
    host.picks = [(items: any[]) => { expect(items.map((item) => item.label)).toEqual(['storage', 'Show cited results']); expect(items[0].detail).toContain('Private endpoints'); return items[0]; }];
    await host.commands.get('codeConductor.searchKnowledge')!();
    expect(host.opened.at(-1)?.fsPath).toBe(join(vault, 'project', 'storage.md'));
    // Cited results open as an unsaved document naming the note; nothing is written.
    host.picks = [(items: any[]) => items[1]];
    await host.commands.get('codeConductor.searchKnowledge')!();
    expect(host.previews.at(-1)).toContain('# Cited search results');
    expect(host.previews.at(-1)).toContain('`project/storage.md`');
    // A search that matches nothing says the knowledge does not establish it.
    input.mockResolvedValueOnce('quantum');
    await host.commands.get('codeConductor.searchKnowledge')!();
    expect(vscode.window.showInformationMessage).toHaveBeenLastCalledWith(expect.stringContaining('Not established by the available knowledge.'));
    // The review opens an unsaved checklist naming exact paths and changes no note.
    const before = readFileSync(join(vault, 'project', 'storage.md'), 'utf8');
    await host.commands.get('codeConductor.reviewKnowledge')!();
    expect(host.previews.at(-1)).toContain('# Knowledge review');
    expect(host.previews.at(-1)).toContain('(no-source) `project/storage.md`');
    expect(readFileSync(join(vault, 'project', 'storage.md'), 'utf8')).toBe(before);
    host.trusted = false; input.mockClear();
    await host.commands.get('codeConductor.searchKnowledge')!();
    expect(input).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('trusted local Linux workspace'));
  });
  it.skipIf(process.platform !== 'linux')('resolves an ADR, a GitHub issue and run evidence to their notes and back (#141)', async () => {
    // This file stubs spawnSync; the GitHub origin check needs the real one, for git only.
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(spawnSync).mockImplementation(((command: string, ...rest: any[]) => /(^|\/)git$/.test(command) ? (actual.spawnSync as any)(command, ...rest) : { status: 1 }) as any);
    try {
    const { run, runPath, state } = await setup(false);
    const repository = run.task.repository;
    const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { stdio: 'pipe' });
    git('init', '-q'); git('remote', 'add', 'origin', 'https://github.com/Owner/repository.git');
    mkdirSync(join(repository, 'docs/adr'), { recursive: true });
    const adrPath = join(repository, 'docs/adr/0001-choice.md'); const adrText = '# ADR 0001\nWe chose the local path.\n';
    writeFileSync(adrPath, adrText);
    const sha256 = createHash('sha256').update(adrText).digest('hex');
    const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
    const note = (name: string, id: string, kind: string, sources: unknown[]) => { const path = join(vault, 'project', `${name}.md`); writeFileSync(path, '---\n' + JSON.stringify({ code_conductor: { version: 1, id, kind, repository, sources, edges: [] } }) + `\n---\nHuman-owned ${name} prose.`); return path; };
    const decision = note('Decision context', 'decision-context', 'decision', [{ kind: 'file', path: 'docs/adr/0001-choice.md', sha256 }]);
    const issue = note('Issue seven', 'issue-seven', 'issue', [{ kind: 'issue', id: 'owner/repository#7' }]);
    const evidence = note('Run evidence', 'run-evidence', 'evidence', [{ kind: 'run', id: run.runId }]);
    state.set(`codeConductor.knowledge.${encodeURIComponent(repository)}`, { vault, folder: 'project', repository });
    await host.commands.get('codeConductor.refreshRuns')!();
    const vscode = await import('vscode');
    const external = vi.spyOn(vscode.env, 'openExternal');
    const shown = vi.spyOn(vscode.window, 'showTextDocument');
    const only = (title: string) => (items: any[]) => { expect(items.map((item) => item.label)).toEqual([title]); return items[0]; };
    // Note to source: each note opens its declared source through a fixed destination.
    host.picks = [only('Decision context'), 'Open a source', (items: any[]) => { expect(items[0]).toMatchObject({ label: 'docs/adr/0001-choice.md', description: 'file · locally_matched' }); return items[0]; }];
    await host.commands.get('codeConductor.knowledge')!(undefined, 'file:docs/adr/0001-choice.md');
    expect(host.opened.at(-1)?.fsPath).toBe(realpathSync(adrPath));
    // The editor is shown the checked document, not only asked to open it.
    expect((shown.mock.calls.at(-1)?.[0] as any)?.uri?.fsPath).toBe(realpathSync(adrPath));
    expect((shown.mock.calls.at(-1)?.[0] as any)?.getText()).toBe(adrText);
    host.picks = [only('Issue seven'), 'Open a source', (items: any[]) => { expect(items[0].description).toBe('issue · unverified'); expect(items[0].detail).toContain('GitHub owns its state'); return items[0]; }];
    await host.commands.get('codeConductor.knowledge')!(undefined, 'issue:owner/repository#7');
    expect(String(external.mock.calls.at(-1)?.[0])).toBe('https://github.com/owner/repository/issues/7');
    host.picks = [only('Run evidence'), 'Open a source', 'first'];
    await host.commands.get('codeConductor.knowledge')!(undefined, `run:${run.runId}`);
    expect(String(host.opened.at(-1))).toContain(`${run.runId}.md`);
    // Source to note: the active ADR file, a chosen issue, and the run's own row find the right note.
    host.activeEditor = { document: { uri: { scheme: 'file', fsPath: adrPath } } };
    host.picks = [only('Decision context'), 'Open in editor'];
    await host.commands.get('codeConductor.knowledgeForActiveFile')!();
    expect(host.opened.at(-1)?.fsPath).toBe(decision);
    host.picks = [(items: any[]) => { expect(items.map((item) => item.label)).toEqual(['docs/adr/0001-choice.md', 'owner/repository#7', run.runId]); return items[1]; }, only('Issue seven'), 'Open in editor'];
    await host.commands.get('codeConductor.knowledgeBySource')!();
    expect(host.opened.at(-1)?.fsPath).toBe(issue);
    const runRow = rows().find((node: any) => node.contextValue === 'run').children.find((node: any) => node.label === 'Related knowledge');
    host.picks = [only('Run evidence'), 'Open in editor'];
    await host.commands.get(runRow.command.command)!(...runRow.command.arguments);
    expect(host.opened.at(-1)?.fsPath).toBe(evidence);
    // A changed ADR is shown stale, never matched; a file outside the repository finds nothing; a note edited after it was listed is refused.
    writeFileSync(adrPath, `${adrText}Amended.\n`);
    host.picks = [only('Decision context'), 'Open a source', (items: any[]) => { expect(items[0].description).toBe('file · stale'); expect(items[0].detail).toContain('changed since'); return items[0]; }];
    await host.commands.get('codeConductor.knowledge')!(undefined, 'file:docs/adr/0001-choice.md');
    expect(host.opened.at(-1)?.fsPath).toBe(realpathSync(adrPath));
    host.activeEditor = { document: { uri: { scheme: 'file', fsPath: join(temp, 'outside.md') } } };
    writeFileSync(join(temp, 'outside.md'), 'x');
    const info = vi.mocked(vscode.window.showInformationMessage); const before = info.mock.calls.length;
    await host.commands.get('codeConductor.knowledgeForActiveFile')!();
    expect(String(info.mock.calls[before]?.[0])).toContain('Open a file from the selected repository');
    const opened = host.opened.length;
    host.picks = [only('Issue seven'), 'Open a source', (items: any[]) => { writeFileSync(issue, readFileSync(issue, 'utf8') + '\nEdited.'); return items[0]; }];
    await host.commands.get('codeConductor.knowledge')!(undefined, 'issue:owner/repository#7');
    expect(external.mock.calls.filter((call) => String(call[0]).includes('/issues/7'))).toHaveLength(1);
    expect(host.opened.length).toBe(opened);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('unavailable or changed'));
    // An in-repository symlink to a file outside it is not treated as a repository file.
    symlinkSync(join(temp, 'outside.md'), join(repository, 'docs/linked.md'));
    host.activeEditor = { document: { uri: { scheme: 'file', fsPath: join(repository, 'docs/linked.md') } } };
    const beforeLink = info.mock.calls.length;
    await host.commands.get('codeConductor.knowledgeForActiveFile')!();
    expect(String(info.mock.calls[beforeLink]?.[0])).toContain('Open a file from the selected repository');
    // A source file changed between listing and picking is refused, not opened.
    writeFileSync(adrPath, adrText); const amended = adrText; const beforeChange = host.opened.length;
    host.picks = [only('Decision context'), 'Open a source', (items: any[]) => { expect(items[0].description).toBe('file · locally_matched'); writeFileSync(adrPath, `${amended}Again.\n`); return items[0]; }];
    await host.commands.get('codeConductor.knowledge')!(undefined, 'file:docs/adr/0001-choice.md');
    expect(host.opened.length).toBe(beforeChange);
    // When the editor's text differs from the checked bytes, the document is not shown.
    const shownBefore = shown.mock.calls.length; const warn = vi.mocked(vscode.window.showWarningMessage);
    const realOpen = vscode.workspace.openTextDocument;
    const swapped = vi.spyOn(vscode.workspace, 'openTextDocument').mockImplementation((async (uri: any) => uri?.scheme === 'file' ? { uri, getText: () => 'not what was checked' } : (realOpen as any)(uri)) as any);
    host.picks = [only('Decision context'), 'Open a source', 'first'];
    await host.commands.get('codeConductor.knowledge')!(undefined, 'file:docs/adr/0001-choice.md');
    expect(shown.mock.calls.length).toBe(shownBefore);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain('changed while it was being opened');
    swapped.mockRestore();
    // The person's own unsaved edits are revealed and labelled, not reported as a disk race.
    const dirty = vi.spyOn(vscode.workspace, 'openTextDocument').mockImplementation((async (uri: any) => uri?.scheme === 'file' ? { uri, isDirty: true, getText: () => 'unsaved edits' } : (realOpen as any)(uri)) as any);
    const shownDirty = shown.mock.calls.length; const infoDirty = info.mock.calls.length;
    host.picks = [only('Decision context'), 'Open a source', 'first'];
    await host.commands.get('codeConductor.knowledge')!(undefined, 'file:docs/adr/0001-choice.md');
    expect(shown.mock.calls.length).toBe(shownDirty + 1);
    expect(String(info.mock.calls[infoDirty]?.[0])).toContain('unsaved edits');
    dirty.mockRestore();
    // A path no note could declare (over 500 characters) is reported rather than searched for.
    const deep = join(repository, 'a'.repeat(200), 'b'.repeat(200)); mkdirSync(deep, { recursive: true });
    const longFile = join(deep, `${'c'.repeat(100)}.md`); writeFileSync(longFile, 'long');
    host.activeEditor = { document: { uri: { scheme: 'file', fsPath: longFile } } };
    const infoLong = info.mock.calls.length;
    await host.commands.get('codeConductor.knowledgeForActiveFile')!();
    expect(String(info.mock.calls[infoLong]?.[0])).toContain('too long or contains control characters');
    // A run that is not recorded for this repository is reported, never opened.
    const foreignRepository = join(temp, 'foreign-repository'); mkdirSync(foreignRepository);
    const foreignRunPath = join(runPath, '..', 'CC-foreign-knowledge'); mkdirSync(foreignRunPath, { recursive: true });
    writeFileSync(join(foreignRunPath, 'manifest.json'), JSON.stringify({ ...run, runId: 'CC-foreign-knowledge', repositoryIdentity: fixtureIdentity(foreignRepository), task: { ...run.task, repository: foreignRepository } }));
    note('Foreign run', 'foreign-run', 'evidence', [{ kind: 'run', id: 'CC-foreign-knowledge' }]);
    const beforeForeign = host.opened.length; const beforeInfo = info.mock.calls.length;
    host.picks = [only('Foreign run'), 'Open a source', 'first'];
    await host.commands.get('codeConductor.knowledge')!(undefined, 'run:CC-foreign-knowledge');
    expect(host.opened.length).toBe(beforeForeign);
    expect(String(info.mock.calls[beforeInfo]?.[0])).toContain('No run with that identifier is recorded');
    for (const path of [decision, issue, evidence]) expect(readFileSync(path, 'utf8')).toContain('Human-owned');
    } finally { vi.mocked(spawnSync).mockImplementation((() => ({ status: 1 })) as any); }
  });
  it.skipIf(process.platform !== 'linux')('links the pack manifest and the notes that declare it, only with knowledge on (#142, #141)', async () => {
    const { run, state } = await setup(false);
    const repository = run.task.repository;
    const manifest = `name: r\ntargets: [codex]\ndependencies:\n  apm: [${reference('github-expert-engineer-pack')}]\n`;
    writeFileSync(join(repository, 'apm.yml'), manifest);
    writeFileSync(join(repository, 'apm.lock.yaml'), 'lockfile_version: "1"\ndependencies: []\n');
    const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
    const sha256 = createHash('sha256').update(manifest).digest('hex');
    const notePath = join(vault, 'project', 'Pack choice.md');
    writeFileSync(notePath, '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'pack-choice', kind: 'decision', repository, sources: [{ kind: 'file', path: 'apm.yml', sha256 }], edges: [] } }) + '\n---\nWhy we chose this pack.');
    // An unrelated note, so a handler that ignored the source filter would be caught.
    writeFileSync(join(vault, 'project', 'Unrelated.md'), '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'unrelated', kind: 'decision', repository, sources: [], edges: [] } }) + '\n---\nNot about packs.');
    state.set(`codeConductor.knowledge.${encodeURIComponent(repository)}`, { vault, folder: 'project', repository });
    await host.commands.get('codeConductor.refresh')!();
    // Walk the views without clicking rows (clicking every row would also disconnect knowledge).
    const nodes = (): any[] => { const walk = (items: any[]): any[] => items.flatMap((node) => [node, ...walk(node.children ?? [])]); return ['codeConductor.overview', 'codeConductor.runs', 'codeConductor.workstation', 'codeConductor.policy'].flatMap((id) => walk(host.trees.get(id).getChildren().map((item: any) => item.node))); };
    // Only rows under Workstation → Packs.
    const packChildren = (): any[] => nodes().find((node: any) => node.label === 'Packs')?.children ?? [];
    const packRow = async () => packChildren().find((node: any) => node.label === 'Related knowledge');
    const row = await packRow();
    expect(row?.command).toEqual({ command: 'codeConductor.knowledge', title: 'Related knowledge', arguments: [undefined, 'file:apm.yml'] });
    // From the Packs view to the note, and from the note back to apm.yml.
    const only = (title: string) => (items: any[]) => { expect(items.map((item) => item.label)).toEqual([title]); return items[0]; };
    host.picks = [only('Pack choice'), 'Open in editor'];
    await host.commands.get(row.command.command)!(...row.command.arguments);
    expect(host.opened.at(-1)?.fsPath).toBe(notePath);
    host.picks = [only('Pack choice'), 'Open a source', (items: any[]) => { expect(items[0]).toMatchObject({ label: 'apm.yml', description: 'file · locally_matched' }); return items[0]; }];
    await host.commands.get(row.command.command)!(...row.command.arguments);
    expect(host.opened.at(-1)?.fsPath).toBe(realpathSync(join(repository, 'apm.yml')));
    expect(readFileSync(notePath, 'utf8')).toContain('Why we chose this pack.');
    // With knowledge off there is no row, and the pack view still works.
    host.knowledgeSetting = false;
    await host.commands.get('codeConductor.refresh')!();
    expect(await packRow()).toBeUndefined();
    expect(packChildren().some((node: any) => node.label === 'Targets')).toBe(true);
    // Nor on a remote host, where knowledge cannot run.
    host.knowledgeSetting = true; host.remoteName = 'ssh-remote';
    await host.commands.get('codeConductor.refresh')!();
    expect(await packRow()).toBeUndefined();
    // A Remote - WSL window's extension host is Linux, so the row and the note it leads to work there (ADR 0032).
    host.remoteName = 'wsl';
    await host.commands.get('codeConductor.refresh')!();
    const wslRow = await packRow();
    expect(wslRow?.command.command).toBe('codeConductor.knowledge');
    host.picks = [only('Pack choice'), 'Open in editor'];
    await host.commands.get(wslRow.command.command)!(...wslRow.command.arguments);
    expect(host.opened.at(-1)?.fsPath).toBe(notePath);
  });
  it('opens with what the repository needs: decisions, next actions, the latest run, workstation and policy (#138)', async () => {
    const { run, runPath } = await setup(true);
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, results: [awaitingResult] }));
    await host.commands.get('codeConductor.refreshRuns')!();
    const shown = overview();
    // The one-line summaries come first, so a long Needs you list cannot hide them.
    expect(shown.map((node: any) => node.label.split(':')[0])).toEqual(['Repository', 'Workstation', 'Policy', 'Needs you', 'Latest run']);
    expect(shown[0]).toMatchObject({ label: 'Repository: repository', description: 'trusted' });
    expect(shown[0].command).toBeUndefined();
    const recorded = rows().find((node: any) => node.contextValue === 'run');
    expect(recorded.decision).toBe('incomplete');
    const needs = shown[3];
    expect(needs.expanded).toBe(true);
    // The run leads the label, so two runs in the same state stay distinct in a narrow sidebar;
    // the state is in the description, which the screen-reader label includes.
    expect(needs.children[0]).toMatchObject({ label: recorded.label, description: 'Incomplete · open the run summary', command: { command: 'codeConductor.openRun', arguments: [run.runId] } });
    expect(host.trees.get('codeConductor.overview').getChildren()[3].node.children[0].label).toBe(recorded.label);
    // The same next actions as the run's own rows, naming the run.
    const actions = recorded.children.filter((node: any) => node.command?.command === 'codeConductor.performAction');
    expect(actions.length).toBeGreaterThan(0);
    const listed = needs.children.filter((node: any) => node.command?.command === 'codeConductor.performAction');
    expect(listed.map((node: any) => node.command)).toEqual(actions.slice(0, 4).map((node: any) => node.command));
    expect(listed[0].description).toContain(recorded.label);
    expect(shown[4]).toMatchObject({ description: 'incomplete', command: { command: 'codeConductor.openRun', arguments: [run.runId] } });
    expect(shown[2].label).toMatch(/^Policy: (subscriptions only|separately billed API allowed)$/);
    expect(shown[2].description).toMatch(/^\d+ role\(s\) · \d+ risk class\(es\)$/);
    // A screen reader hears the state in words, not only the icon.
    const item = host.trees.get('codeConductor.overview').getChildren()[3];
    expect(item.accessibilityInformation).toEqual({ label: `Needs you, ${needs.description}` });
  });

  it('lists the first five things that need you and points to Runs for the rest (#138)', async () => {
    const { run, runPath } = await setup(true);
    writeFileSync(join(runPath, 'manifest.json'), JSON.stringify({ ...run, results: [awaitingResult] }));
    for (const id of ['CC-test2', 'CC-test3']) {
      mkdirSync(join(temp, 'home/runs', id), { recursive: true });
      writeFileSync(join(temp, 'home/runs', id, 'manifest.json'), JSON.stringify({ ...run, runId: id, results: [awaitingResult] }));
      writeFileSync(join(temp, 'home/runs', id, 'events.jsonl'), JSON.stringify({ runId: id, assignmentId: 'A', type: 'assignment.started', at: new Date().toISOString() }) + '\n');
    }
    await host.commands.get('codeConductor.refreshRuns')!();
    const needs = overview().find((node: any) => node.label === 'Needs you');
    const total = rows().filter((node: any) => node.contextValue === 'run').flatMap((node: any) => [node, ...node.children.filter((child: any) => child.command?.command === 'codeConductor.performAction')]).length;
    expect(total).toBeGreaterThan(5);
    expect(needs.description).toBe(`${total} item(s)`);
    expect(needs.children).toHaveLength(6);
    expect(needs.children[5]).toMatchObject({ label: `${total - 5} more in Runs`, description: 'newest run first' });
    expect(needs.children[5].command).toBeUndefined();
  });

  it('tells you what to do first: trust, select a repository, or plan the first task (#138)', async () => {
    const { run, runPath } = await setup(false);
    host.trusted = false;
    await host.commands.get('codeConductor.refreshRuns')!();
    let shown = overview();
    expect(shown[0]).toMatchObject({ description: 'Restricted Mode · trust it to run tasks', command: { command: 'workbench.trust.manage' } });
    expect(shown.find((node: any) => node.label.startsWith('Workstation'))).toMatchObject({ label: 'Workstation: not checked', description: 'Restricted Mode' });
    expect(shown.find((node: any) => node.label.startsWith('Policy'))).toMatchObject({ label: 'Policy: not read', description: 'Restricted Mode' });
    host.trusted = true;
    host.folders = [{ uri: { fsPath: run.task.repository }, name: 'repository' }, { uri: { fsPath: join(temp, 'other') }, name: 'other' }];
    expect(overview()).toEqual([expect.objectContaining({ label: 'Select a repository', command: expect.objectContaining({ command: 'codeConductor.selectWorkspace' }) })]);
    host.folders = [{ uri: { fsPath: run.task.repository }, name: 'repository' }];
    rmSync(runPath, { recursive: true, force: true });
    await host.commands.get('codeConductor.refreshRuns')!();
    shown = overview();
    expect(shown.map((node: any) => node.label.split(':')[0])).toEqual(['Repository', 'Workstation', 'Policy', 'Needs you']);
    expect(shown[3].children).toEqual([expect.objectContaining({ label: 'Plan your first task', command: expect.objectContaining({ command: 'codeConductor.plan' }) })]);
    host.folders = [];
    expect(overview()).toEqual([]);
  });

  it('gives every row in every view a registered, working command or an explanation', async () => {
    await setup(true);
    await host.commands.get('codeConductor.refreshRuns')!();
    const { all, silent } = await rowContract();
    expect(all.length).toBeGreaterThan(10);
    expect(all.some(({ node }) => node.contextValue === 'run')).toBe(true);
    expect(all.filter(({ node }) => node.command).length).toBeGreaterThan(5);
    expect(silent).toEqual([]);
  });

  it('keeps the row contract with APM packs, in Restricted Mode, in a multi-root workspace and with no folder', async () => {
    const { run, state } = await setup(true);
    const repository = run.task.repository;
    // A repository with declared and locked packs, its own skill, and the APM CLI discovered.
    writeFileSync(join(repository, 'apm.yml'), `name: r\ntargets: [codex]\ndependencies:\n  apm: [${reference('github-expert-engineer-pack')}]\ncompilation:\n  source_attribution: true\n`);
    writeFileSync(join(repository, 'apm.lock.yaml'), 'lockfile_version: "1"\ndependencies: []\n');
    mkdirSync(join(repository, '.apm/skills/own'), { recursive: true });
    apmFound(state);
    await host.commands.get('codeConductor.refresh')!();
    const apm = await rowContract();
    expect(labels(apm.all.map(({ node }) => node))).toEqual(expect.arrayContaining(['Own skills', 'Targets', 'Audit', 'Pack provenance']));
    expect(apm.silent).toEqual([]);

    host.trusted = false;
    await host.commands.get('codeConductor.refresh')!();
    const restricted = await rowContract();
    expect(restricted.all.some(({ node }) => /Restricted Mode/.test(`${node.label} ${node.description ?? ''}`))).toBe(true);
    expect(restricted.silent).toEqual([]);

    host.trusted = true;
    const other = join(temp, 'other'); mkdirSync(other);
    host.folders = [{ uri: { fsPath: repository }, name: 'repository' }, { uri: { fsPath: other }, name: 'other' }];
    host.listeners.get('folders')!({ added: [host.folders[1]], removed: [] });
    await host.commands.get('codeConductor.refresh')!();
    const multiRoot = await rowContract();
    expect(multiRoot.all.some(({ node }) => node.command?.command === 'codeConductor.selectWorkspace')).toBe(true);
    expect(multiRoot.all.some(({ node }) => node.contextValue === 'run')).toBe(false);
    expect(multiRoot.silent).toEqual([]);

    host.folders = [];
    host.listeners.get('folders')!({ added: [], removed: [] });
    await host.commands.get('codeConductor.refresh')!();
    expect((await rowContract()).silent).toEqual([]);
  });

  it.skipIf(process.platform !== 'linux')('keeps the row and command contract with knowledge connected, a pull request link and packs (#139 re-audit)', async () => {
    const { run, runPath, state } = await setup(true);
    const repository = run.task.repository;
    // Rows added after #240: a run's pull request and checks, connected knowledge, and the Packs knowledge row.
    writeFileSync(join(runPath, 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), runId: run.runId, type: 'pull_request.created', assignmentId: 'A', message: 'https://github.com/owner/repo/pull/7', data: { repository: 'github.com/owner/repo', head: 'c'.repeat(40), base: 'main' } }) + '\n');
    writeFileSync(join(repository, 'apm.yml'), `name: r\ntargets: [codex]\ndependencies:\n  apm: [${reference('github-expert-engineer-pack')}]\n`);
    writeFileSync(join(repository, 'apm.lock.yaml'), 'lockfile_version: "1"\ndependencies: []\n');
    apmFound(state);
    const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
    writeFileSync(join(vault, 'project', 'Note.md'), '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'note', kind: 'decision', repository, sources: [{ kind: 'file', path: 'apm.yml', sha256: 'a'.repeat(64) }, { kind: 'run', id: run.runId }], edges: [] } }) + '\n---\nProse.');
    state.set(`codeConductor.knowledge.${encodeURIComponent(repository)}`, { vault, folder: 'project', repository });
    await host.commands.get('codeConductor.refreshRuns')!();
    await host.commands.get('codeConductor.refresh')!();
    // Refresh re-probes the PATH (every probe misses in the test host); restore the found APM so its rows are swept too.
    apmFound(state);
    const contract = await rowContract();
    const paths = contract.all.map(({ path }) => path);
    for (const label of ['Pull request #7', 'Checks', 'Gatekeeper evidence', 'Find knowledge by source', 'Search note text', 'Disconnect knowledge vault']) expect(paths.some((path) => path.endsWith(`› ${label}`)), label).toBe(true);
    expect(paths.filter((path) => path.endsWith('› Related knowledge')).length).toBeGreaterThanOrEqual(2);
    expect(contract.silent).toEqual([]);
    // Every command the Command Palette shows, run with no arguments, acts or explains; none is a silent no-op.
    state.set(`codeConductor.knowledge.${encodeURIComponent(repository)}`, { vault, folder: 'project', repository });
    const vscode = await import('vscode');
    const manifest = JSON.parse(readFileSync(join(process.cwd(), 'apps/vscode/package.json'), 'utf8')).contributes;
    const hidden = new Set((manifest.menus.commandPalette as Array<{ command: string; when?: string }>).filter((item) => item.when === 'false').map((item) => item.command));
    const messages = () => [vscode.window.showErrorMessage, vscode.window.showWarningMessage, vscode.window.showInformationMessage].reduce((sum, fn: any) => sum + fn.mock.calls.length, 0);
    const silent: string[] = [];
    for (const { command } of manifest.commands as Array<{ command: string }>) {
      if (hidden.has(command)) continue;
      const before = { opened: host.opened.length, tasks: host.tasks.length, prompts: host.prompts, changes: host.changes.length, messages: messages(), picks: host.pickOptions.length };
      host.picks = [() => undefined]; host.inputs = [];
      // Each command starts connected with packs found, so an earlier command (Disconnect) cannot change what a later one sees.
      state.set(`codeConductor.knowledge.${encodeURIComponent(repository)}`, { vault, folder: 'project', repository }); apmFound(state);
      try { await host.commands.get(command)!(); } catch (error) { silent.push(`${command} threw ${String(error)}`); continue; }
      const visible = host.opened.length > before.opened || host.tasks.length > before.tasks || host.prompts > before.prompts || messages() > before.messages || host.pickOptions.length > before.picks || (command === 'codeConductor.refresh' && host.changes.length > before.changes);
      if (!visible) silent.push(`${command} produced no visible result`);
    }
    expect(silent).toEqual([]);
    const shownText = [vscode.window.showErrorMessage, vscode.window.showWarningMessage, vscode.window.showInformationMessage].flatMap((fn: any) => fn.mock.calls.map((call: unknown[]) => String(call[0])));
    expect(shownText.filter((text) => /TypeError|ReferenceError|Cannot read propert|is not a function|is not iterable/.test(text))).toEqual([]);
  });
  it.skipIf(process.platform !== 'linux')('starts no discovery, provider, APM or MCP process on warm activation with the local Git identity lookup stubbed', async () => {
    const scan = vi.spyOn(knowledge, 'indexVault');
    const launchers = [spawnSync, spawn, execFile, execFileSync, exec, execSync, fork].map((fn) => vi.mocked(fn as (...args: unknown[]) => unknown));
    const { state } = await setup(true, (repository) => {
      writeFileSync(join(repository, 'apm.yml'), `name: r\ntargets: [codex]\ndependencies:\n  apm: [${reference('github-expert-engineer-pack')}]\n`);
      writeFileSync(join(repository, 'apm.lock.yaml'), 'lockfile_version: "1"\ndependencies: []\n');
      const runPath = join(temp, 'home/runs/CC-test');
      writeFileSync(join(runPath, 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), runId: 'CC-test', type: 'pull_request.created', assignmentId: 'A', message: 'https://github.com/owner/repo/pull/7', data: { repository: 'github.com/owner/repo', head: 'c'.repeat(40), base: 'main' } }) + '\n');
      const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
      writeFileSync(join(vault, 'project', 'Note.md'), '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'note', kind: 'decision', repository, sources: [{ kind: 'issue', id: 'owner/repo#7' }], edges: [] } }) + '\n---\nProse.');
      // Count only what activation and rendering start.
      for (const fn of launchers) fn.mockClear();
    }, (repository, root) => ({
      [`codeConductor.knowledge.${encodeURIComponent(repository)}`]: { vault: join(root, 'vault'), folder: 'project', repository },
      'codeConductor.startupDiscovery': { version: 4, capturedAt: '2026-10-28T01:00:00Z', commands: { apm: true }, extensions: {}, wrappers: {} },
      // A warm start: the workspace fingerprint matches the one stored at the previous launch.
      'codeConductor.startupFingerprint': startupSnapshot(repository).fingerprint,
    }));
    // Render every view once, as VS Code does when the sidebar is shown.
    const walk = (items: any[]): any[] => items.flatMap((node) => [node, ...walk(node.children ?? [])]);
    const shown = ['codeConductor.overview', 'codeConductor.runs', 'codeConductor.workstation', 'codeConductor.policy'].flatMap((id) => walk(host.trees.get(id).getChildren().map((item: any) => item.node)));
    // The layers added after #240 are really on screen, so this is not passing on an empty cockpit.
    for (const label of ['Pull request #7', 'Find knowledge by source', 'Related knowledge']) expect(shown.some((node: any) => node.label === label), label).toBe(true);
    // Let deferred work run too: the refresh debounce and one run-store poll (5 s).
    await vi.advanceTimersByTimeAsync(6000);
    expect(state.get('codeConductor.startupMode')).toBe('warm');
    expect(launchers.map((fn) => fn.mock.calls.map((call) => String(call[0])))).toEqual(launchers.map(() => []));
    expect(host.tasks).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });
  it('limits a first-run activation to bounded PATH probes and starts no provider, APM or MCP process (#139 re-audit)', async () => {
    const launchers = [spawnSync, spawn, execFile, execFileSync, exec, execSync, fork].map((fn) => vi.mocked(fn as (...args: unknown[]) => unknown));
    // Every probe reports the command as found, so discovery also resolves each one; that must stay a file lookup.
    vi.mocked(spawnSync).mockImplementation((() => ({ status: 0 })) as any);
    let state: Map<string, unknown>;
    try {
      ({ state } = await setup(true, () => { for (const fn of launchers) fn.mockClear(); }));
      const walk = (items: any[]): any[] => items.flatMap((node) => [node, ...walk(node.children ?? [])]);
      for (const id of ['codeConductor.overview', 'codeConductor.runs', 'codeConductor.workstation', 'codeConductor.policy']) walk(host.trees.get(id).getChildren().map((item: any) => item.node));
      await vi.advanceTimersByTimeAsync(6000);
    } finally { vi.mocked(spawnSync).mockImplementation((() => ({ status: 1 })) as any); }
    expect(state.get('codeConductor.startupMode')).toBe('first_run');
    const probes = vi.mocked(spawnSync).mock.calls as unknown as Array<[string, string[], Record<string, unknown>]>;
    // First-run discovery (ADR 0008 item 5) only asks the PATH whether a command exists, once per command, with a timeout.
    const targets = probes.map(([, args]) => args);
    expect(probes.length).toBeGreaterThan(1);
    for (const [command, args, options] of probes) {
      expect(command).toBe(process.platform === 'win32' ? 'where' : 'which');
      expect(args).toHaveLength(1);
      expect(args[0]).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
      expect(options).toMatchObject({ shell: false, timeout: 2000 });
    }
    expect(new Set(targets.map(([target]) => target)).size).toBe(targets.length);
    expect(launchers.slice(1).map((fn) => fn.mock.calls)).toEqual(launchers.slice(1).map(() => []));
    expect(host.tasks).toEqual([]);
  });
  // #138 audit: every state the sidebar can be in, rendered through the tree API VS Code uses.
  const sidebarStates: Array<[string, (repository: string) => void]> = [
    ['a populated repository: runs, a pull request link, packs and connected knowledge', (repository) => {
      const manifestPath = join(temp, 'home/runs/CC-test/manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.task.objective = 'Design the landing zone network for three regions with private endpoints and a shared hub '.repeat(3);
      writeFileSync(manifestPath, JSON.stringify(manifest));
      writeFileSync(join(repository, 'apm.yml'), `name: r\ntargets: [codex]\ndependencies:\n  apm: [${reference('github-expert-engineer-pack')}]\n`);
      writeFileSync(join(repository, 'apm.lock.yaml'), 'lockfile_version: "1"\ndependencies: []\n');
      writeFileSync(join(temp, 'home/runs/CC-test/events.jsonl'), JSON.stringify({ at: new Date().toISOString(), runId: 'CC-test', type: 'pull_request.created', assignmentId: 'A', message: 'https://github.com/owner/repo/pull/7', data: { repository: 'github.com/owner/repo', head: 'c'.repeat(40), base: 'main' } }) + '\n');
      const vault = join(temp, 'vault'); mkdirSync(join(vault, 'project'), { recursive: true });
      writeFileSync(join(vault, 'project', 'Note.md'), '---\n' + JSON.stringify({ code_conductor: { version: 1, id: 'note', kind: 'decision', repository, sources: [{ kind: 'file', path: 'apm.yml', sha256: 'a'.repeat(64) }], edges: [] } }) + '\n---\nProse.');
    }],
    ['Restricted Mode', () => { host.trusted = false; }],
    ['a malformed .code-conductor/config.json', (repository) => { mkdirSync(join(repository, '.code-conductor')); writeFileSync(join(repository, '.code-conductor/config.json'), '{ not json'); }],
    ['an empty window with no folder open', () => { host.folders = []; }],
    ['a multi-root workspace with no repository selected', (repository) => { const other = join(temp, 'other'); mkdirSync(other); host.folders = [{ uri: { fsPath: repository }, name: 'repository' }, { uri: { fsPath: other }, name: 'other' }]; }],
  ];
  it.each(sidebarStates)('keeps every sidebar row theme-aware, spoken in words, short enough for a narrow sidebar and limited to its own commands: %s (#138 audit)', async (_name, arrange) => {
    const { state } = await setup(true, arrange, (repository, root) => ({
      [`codeConductor.knowledge.${encodeURIComponent(repository)}`]: { vault: join(root, 'vault'), folder: 'project', repository },
    }));
    apmFound(state);
    const vscode = await import('vscode');
    const contributed = new Set((JSON.parse(readFileSync(join(process.cwd(), 'apps/vscode/package.json'), 'utf8')).contributes.commands as Array<{ command: string }>).map((item) => item.command));
    // VS Code's own commands that rows may run; nothing else outside Code Conductor.
    const builtIn = new Set(['workbench.trust.manage', 'vscode.open', 'vscode.openFolder', 'workbench.action.addRootFolder']);
    const items: any[] = [];
    const viewIds = (JSON.parse(readFileSync(join(process.cwd(), 'apps/vscode/package.json'), 'utf8')).contributes.views.codeConductor as Array<{ id: string }>).map((view) => view.id);
    expect(viewIds.length).toBe(4);
    for (const id of viewIds) {
      const tree = host.trees.get(id);
      const visit = (element: any, depth: number): void => { for (const child of tree.getChildren(element)) { items.push(tree.getTreeItem(child)); if (depth < 8) visit(child, depth + 1); } };
      visit(undefined, 0);
    }
    // An empty window shows only the welcome content; every other state shows rows.
    if (host.folders.length) expect(items.length).toBeGreaterThan(3); else expect(items).toEqual([]);
    const problems: string[] = [];
    for (const item of items) {
      if (typeof item.label !== 'string') { problems.push(`${String(item.label)}: label is not text`); continue; }
      const label = item.label;
      if (!label.trim() || /[\r\n]/.test(label)) problems.push(`${label}: empty or multi-line label`);
      // The label is what survives a narrow sidebar; detail belongs in the description or tooltip.
      // A run's objective is the one label from user text: it is cut with an ellipsis (72 characters) and kept whole in the tooltip.
      const runTitleLabel = label.endsWith('…') && label.length <= 'Latest run: '.length + 72 && item.tooltip !== undefined;
      if (label.length > 48 && !runTitleLabel) problems.push(`${label}: label longer than 48 characters`);
      if (typeof item.tooltip === 'object' && item.tooltip.isTrusted !== false) problems.push(`${label}: Markdown tooltip is not marked untrusted`);
      if (!(item.iconPath instanceof vscode.ThemeIcon) || !/^[a-z][a-z0-9-]*(~spin)?$/.test(item.iconPath.id)) problems.push(`${label}: icon is not a product icon (codicon)`);
      if (item.iconPath?.color !== undefined && !(item.iconPath.color instanceof vscode.ThemeColor && /^[A-Za-z][\w.]*$/.test(item.iconPath.color.id))) problems.push(`${label}: colour is not a theme colour`);
      const spoken = item.description ? `${label}, ${item.description}` : label;
      if (item.accessibilityInformation?.label !== spoken) problems.push(`${label}: screen readers do not hear the label and state`);
      const command = item.command?.command;
      if (command !== undefined && !(command.startsWith('codeConductor.') ? contributed.has(command) : builtIn.has(command))) problems.push(`${label}: runs ${command}`);
      if ((item.command?.arguments ?? []).some((argument: unknown) => typeof argument === 'function')) problems.push(`${label}: passes a function as an argument`);
    }
    expect(problems).toEqual([]);
  });
  it('shows the welcome in every view of an empty window, and Select Repository offers Open Folder (#138 audit)', async () => {
    await setup(false, () => { host.folders = []; });
    for (const id of ['codeConductor.overview', 'codeConductor.runs', 'codeConductor.workstation', 'codeConductor.policy']) expect(host.trees.get(id).getChildren(), id).toEqual([]);
    const vscode = await import('vscode');
    const run = vi.spyOn(vscode.commands, 'executeCommand');
    vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce('Open Folder' as any);
    await host.commands.get('codeConductor.selectWorkspace')!();
    expect(vi.mocked(vscode.window.showInformationMessage)).toHaveBeenCalledWith('Open a repository folder to use Architect Code Conductor.', 'Open Folder');
    expect(run).toHaveBeenCalledWith('vscode.openFolder');
    expect(host.pickOptions).toEqual([]);
  });
  it('has no webview, remote asset or dashboard framework in the sidebar (#138 audit)', () => {
    const extension = join(process.cwd(), 'apps/vscode');
    const manifest = JSON.parse(readFileSync(join(extension, 'package.json'), 'utf8'));
    const views = Object.values(manifest.contributes.views as Record<string, Array<{ type?: string }>>).flat();
    // Native tree views take the theme, keyboard and screen-reader behaviour from VS Code.
    expect(views.filter((view) => view.type !== undefined && view.type !== 'tree')).toEqual([]);
    expect(manifest.contributes.customEditors ?? []).toEqual([]);
    const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)]);
    const sources = files(join(extension, 'src')).filter((path) => /\.(ts|tsx|js|mjs|cjs)$/.test(path)).map((path) => readFileSync(path, 'utf8')).join('\n');
    expect(sources.length).toBeGreaterThan(1000);
    expect(sources).not.toMatch(/createWebviewPanel|registerWebviewViewProvider|registerWebviewPanelSerializer|registerCustomEditorProvider|asWebviewUri/);
    // Runtime dependencies are the product's own packages and a YAML parser; no UI or dashboard framework.
    expect(Object.keys(manifest.dependencies ?? {}).filter((name) => !name.startsWith('@code-conductor/') && name !== 'yaml')).toEqual([]);
    for (const path of files(join(extension, 'media'))) {
      // Only an SVG and a PNG ship as media; nothing that could load or run something else.
      expect(path, path).toMatch(/\.(svg|png)$/);
      if (!path.endsWith('.svg')) continue;
      const svg = readFileSync(path, 'utf8').replace(/xmlns(:\w+)?="[^"]*"/g, '');
      expect(svg, path).not.toMatch(/https?:|\/\/|<script|<foreignObject|href=|url\(|@import|\son[a-z]+=/i);
    }
  });
  it('records a planned run when planning a task, so the plan appears in Runs (#139)', async () => {
    await setup(false);
    host.inputs = ['  Add a test for subtract()  ']; host.picks = ['first'];
    await host.commands.get('codeConductor.plan')!();
    expect(host.tasks).toHaveLength(1);
    // A run without --execute only plans and records; nothing is executed.
    expect(cliArgs(host.tasks[0])).toEqual(['run', '--repo', '.', '--risk', 'R1', '--objective', 'Add a test for subtract()']);
  });

  it('asks for a repository instead of doing nothing when a command needs one (#139)', async () => {
    const { run } = await setup(false);
    const other = join(temp, 'other'); mkdirSync(other);
    host.folders = [{ uri: { fsPath: run.task.repository }, name: 'repository' }, { uri: { fsPath: other }, name: 'other' }];
    const vscode = await import('vscode');
    const info = vi.mocked(vscode.window.showInformationMessage);
    for (const command of ['codeConductor.plan', 'codeConductor.doctor', 'codeConductor.validate', 'codeConductor.auditPacks']) {
      info.mockClear();
      await host.commands.get(command)!();
      expect(info, command).toHaveBeenCalledWith('Select which repository Architect Code Conductor should use.', 'Select Repository');
    }
    info.mockResolvedValueOnce('Select Repository' as any);
    let offered: string[] = [];
    host.picks = [(items: any[]) => { offered = items.map((item) => item.label); return undefined; }];
    await host.commands.get('codeConductor.doctor')!();
    expect(offered).toEqual(['repository', 'other']);
    expect(host.tasks).toHaveLength(0);
    // Picking one carries the command on, without running it again.
    info.mockResolvedValueOnce('Select Repository' as any);
    host.picks = [(items: any[]) => items.find((item) => item.label === 'repository')];
    await host.commands.get('codeConductor.doctor')!();
    expect(host.tasks).toHaveLength(1);
    expect(cliArgs(host.tasks[0])).toEqual(['doctor', '.']);
  });

  it('binds a run action to what it does and explains a stale or foreign click (#139)', async () => {
    const { run } = await setup(false);
    (run.results as any[]).push(awaitingResult);
    new RunStore(join(temp, 'home/runs')).saveManifest(run as any);
    await host.commands.get('codeConductor.refreshRuns')!();
    const action = rows().find((row: any) => row.contextValue === 'run').children.find((row: any) => row.command?.command === 'codeConductor.performAction');
    expect(action.command.arguments).toEqual([run.runId, 0, expect.any(String)]);
    const vscode = await import('vscode');
    const warn = vi.mocked(vscode.window.showWarningMessage);
    // The row was shown for an action the run no longer offers at that position.
    await host.commands.get('codeConductor.performAction')!(run.runId, 0, JSON.stringify(['terminal', 'An action that was replaced', []]));
    expect(warn.mock.calls.at(-1)?.[0]).toMatch(/no longer offered for run CC-test/);
    await host.commands.get('codeConductor.performAction')!('CC-gone', 0, action.command.arguments[2]);
    expect(warn.mock.calls.at(-1)?.[0]).toBe('Run CC-gone is not available for the selected repository. Refresh Runs.');
    // The Next Actions picker rechecks too: the run changed while the picker was open.
    host.picks = [(items: any[]) => { const store = new RunStore(join(temp, 'home/runs')); (run.results as any[]).length = 0; store.saveManifest(run as any); return items[0]; }];
    await host.commands.get('codeConductor.nextActions')!(run.runId);
    expect(warn.mock.calls.at(-1)?.[0]).toMatch(/no longer offered for run CC-test; the run changed while the list was open/);
    (run.results as any[]).push(awaitingResult); new RunStore(join(temp, 'home/runs')).saveManifest(run as any);
    const warnings = warn.mock.calls.length;
    await host.commands.get('codeConductor.performAction')!(...action.command.arguments);
    expect(warn.mock.calls.slice(warnings).map((call) => call[0])).not.toEqual(expect.arrayContaining([expect.stringMatching(/no longer offered|not available/)]));
  });

  it('loads the cockpit and names a malformed repository configuration instead of failing to activate (#139)', async () => {
    await setup(false, (repository) => {
      mkdirSync(join(repository, '.code-conductor'));
      writeFileSync(join(repository, '.code-conductor/config.json'), '{ not json');
    });
    for (const view of ['codeConductor.overview', 'codeConductor.runs', 'codeConductor.workstation', 'codeConductor.policy']) expect(host.trees.has(view), view).toBe(true);
    expect(host.commands.has('codeConductor.refresh')).toBe(true);
    const status = host.statusItems.at(-1);
    expect(status.text).toBe('$(warning) Conductor: Configuration error');
    expect(status.tooltip).toContain('.code-conductor');
    expect(status.tooltip).not.toContain('not json');
    // Views that read configuration show the problem as a row instead of breaking.
    const problem = overview().find((node: any) => node.label === 'This view could not be loaded');
    expect(problem.tooltip).toContain('.code-conductor');
    expect(problem.command.command).toBe('codeConductor.refresh');
    expect(status.command).toBe('codeConductor.refresh');
    expect((await rowContract()).silent).toEqual([]);
    // Once the file is fixed, Refresh clears the error.
    writeFileSync(join(host.folders[0].uri.fsPath, '.code-conductor/config.json'), '{ "version": 1 }');
    await host.commands.get('codeConductor.refresh')!();
    expect(host.statusItems.at(-1).text).not.toBe('$(warning) Conductor: Configuration error');
    expect(overview().some((node: any) => node.label === 'This view could not be loaded')).toBe(false);
    // The Overview toolbar's refresh (refreshRuns) must clear the status item too, not only the rows.
    writeFileSync(join(host.folders[0].uri.fsPath, '.code-conductor/config.json'), '{ not json');
    await host.commands.get('codeConductor.refresh')!();
    expect(host.statusItems.at(-1).text).toBe('$(warning) Conductor: Configuration error');
    writeFileSync(join(host.folders[0].uri.fsPath, '.code-conductor/config.json'), '{ "version": 1 }');
    await host.commands.get('codeConductor.refreshRuns')!();
    expect(host.statusItems.at(-1).text).not.toBe('$(warning) Conductor: Configuration error');
    expect(overview().some((node: any) => node.label === 'This view could not be loaded')).toBe(false);
  });

  it('refreshes the Packs rows when APM metadata changes outside VS Code (#139)', async () => {
    const { run } = await setup(false);
    const repository = run.task.repository;
    expect(host.watchers).toEqual(expect.arrayContaining([expect.objectContaining({ base: host.folders[0], pattern: expect.stringContaining('apm.yml,apm.lock.yaml,.apm,.apm/skills,.apm/skills/*') })]));
    writeFileSync(join(repository, 'apm.lock.yaml'), 'lockfile_version: "1"\ndependencies: []\n');
    const changes = host.changes.length;
    host.listeners.get('apmCreate')!({ path: watcherPath(join(repository, 'apm.lock.yaml')) });
    await vi.advanceTimersByTimeAsync(200);
    expect(host.changes.length).toBeGreaterThan(changes);
    const packs = host.trees.get('codeConductor.workstation').getChildren().map((item: any) => item.node).find((node: any) => node.label === 'Packs');
    expect(packs.description).toBe('APM');
  });
});
