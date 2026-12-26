import { evidenceText, isCaptureId } from './evidence.js';
import { interviewStorageKey, runInterview } from './interview.js';
import { orchestratorStatusText } from './orchestrator-status.js';
import { agentNoteId, notesForAgent } from './agent-knowledge.js';
import { assignmentProgress, displayedDecision, nextProgressExpiry, progressEvents, type ProgressEvent } from './run-monitor.js';
import { KNOWLEDGE_SOURCE_BYTES, KnowledgeIndexCache, declarablePath, indexVault, knowledgeSourceKey, knowledgeSources, notesForSource, obsidianOpenUri, openedTextMatches, relatedKnowledgeNotes, resolveKnowledgeNote, resolveKnowledgeRelation, resolveKnowledgeSource, searchKnowledgeText, validateConnection, type KnowledgeNote, type KnowledgeRelation, type KnowledgeSource, type VaultConnection } from './knowledge.js';
import { NOT_ESTABLISHED, citedResults, knowledgeReviewReport, reviewKnowledge } from './knowledge-review.js';
import { managedKnowledgeWriter, reviewManagedKnowledgeUpdate } from './knowledge-write.js';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { compareFiles, driftBudget, driftCount, lastVerifiedInstall, packInventory, packInventoryText, projectionDrift, type VerifiedInstall } from './pack-inventory.js';
import { runScope, sameRepository, type RunScope } from './run-scope.js';
import { stringify } from 'yaml';
import { TaskLifecycle } from './task-lifecycle.js';
import { discoveryInventory } from './discovery.js';
import { loadConfiguration, type ConfigurationName } from '@code-conductor/policy';
import { readBoundedFile } from '@code-conductor/policy/bounded-read';
import { defaultWorktreeRoot, githubOriginRepository, readRepositoryRoots, readRepositoryRootsAsync, resolveRepositoryRoot } from '@code-conductor/git';
import { pullRequestInOrigin, recordedGatekeeperEvidence, recordedPullRequest } from './pull-request-link.js';
import { nextActions, printable, type NextAction } from '@code-conductor/runtime/next-actions';
import { validateContract } from '@code-conductor/schemas';
import type { RunManifest } from '@code-conductor/schemas';
import { nativeOperation, signInHint } from './native-actions.js';
import { CatalogError, declaredPacks, fetchPackSuggestions, manifestTargets, isCatalogVersionId, listSavedPlans, planReviewMarkdown, readMetadata, readSavedPlan, REVIEWED_PACK_PINS, SUPPORTED_APM_VERSION, type InstallAction, type SavedPlanSummary } from '@code-conductor/apm-adapter';
import { runStartedAt, runSummaryMarkdown, runTitle, type RunGitHubRecords } from './run-summary.js';
import * as vscode from 'vscode';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { startupSnapshot, type StartupMode } from './startup.js';
import { cliProcessSpec, localCommandName, missingBaselineCommands } from './execution.js';
import { absolutePathEnvironment, resolveExecutable, runIsolated } from '@code-conductor/core/processes';
import { applyKnowledgeLayer, layerPreview, planKnowledgeLayer, vaultUnchanged, KNOWLEDGE_SETTING_KEY, KNOWLEDGE_SETTING_SECTION, type CliOutcome } from './knowledge-setup.js';
import { catalogSelectionReference, packKnowledgeLink } from './pack-knowledge.js';
import { knowledgeHostProblem, knowledgeHostRefusal, knowledgeHostSupported, type KnowledgeHost } from './knowledge-host.js';

/**
 * The optional knowledge layer is off unless the person turns it on in their own user settings (ADR 0023).
 * Only the user-level value counts, so a repository's `.vscode/settings.json` cannot turn it on.
 */
function knowledgeEnabled(): boolean {
  const configuration = vscode.workspace.getConfiguration(KNOWLEDGE_SETTING_SECTION);
  const value = configuration.inspect<boolean>(KNOWLEDGE_SETTING_KEY);
  if (value?.globalValue === true) return true;
  // With the setting's application scope, VS Code ignores workspace values; in a non-default profile the user's
  // value can be in effect without appearing as globalValue. Use the effective value only when no workspace
  // or folder value exists at all, so a repository's settings can never be what turns it on.
  return value?.workspaceValue === undefined && value?.workspaceFolderValue === undefined && configuration.get<boolean>(KNOWLEDGE_SETTING_KEY) === true;
}
function knowledgeHost(): KnowledgeHost {
  return { enabled: knowledgeEnabled(), trusted: vscode.workspace.isTrusted, remoteName: vscode.env.remoteName, platform: process.platform };
}

/**
 * One row of a cockpit view. Every row that stands for something a person can act on
 * carries a command: open the file it comes from, open a run's summary, perform a next
 * action, or show the official sign-in guidance. Labels stay short; the whole story is
 * in the tooltip.
 */
type Node = {
  label: string;
  description?: string;
  tooltip?: string | vscode.MarkdownString;
  icon?: string;
  color?: string;
  command?: vscode.Command;
  children?: Node[];
  expanded?: boolean;
  contextValue?: string;
  nextRefreshAt?: number;
  /** A run row's displayed decision, shared with the Overview. */
  decision?: string;
  /** A run row's objective title without its start time, shared with the Overview. */
  title?: string;
};
type CapabilitySurface = { kind?: string; identifiers?: string[]; commands?: string[]; command?: string; interactive?: boolean; machine_execution?: boolean; requires_local_client?: boolean; enabled_by_default?: boolean };
type HarnessCapability = { provider?: string; sign_in?: unknown; command_candidates?: string[]; primary_specializations?: string[]; preferred_execution_surface?: string; native_capabilities?: string[]; surfaces?: Record<string, CapabilitySurface> };
type CapabilityDocument = { defaults?: { billing_policy?: string; allow_separately_billed_api?: boolean }; harnesses?: Record<string, HarnessCapability> };
/**
 * `wrappers` names the commands found only as a Windows batch shim (such as `codex.cmd`). The launcher, the
 * version probe and the sign-in probe start clients without a shell and refuse those, so a client found only
 * that way is not shown as installed.
 */
type LocalDiscovery = { version: 4; capturedAt: string; commands: Record<string, boolean>; extensions: Record<string, boolean>; wrappers: Record<string, string>; configurationError?: string };

const STARTUP_FINGERPRINT_KEY = 'codeConductor.startupFingerprint';
const STARTUP_MODE_KEY = 'codeConductor.startupMode';
const STARTUP_DISCOVERY_KEY = 'codeConductor.startupDiscovery';
const RUN_SCHEME = 'code-conductor-run';
let taskLifecycle: TaskLifecycle | undefined;
const taskOutcomes = new Map<string, string>();
const launchedTasks = new Map<string, string>();
/** Plan tasks whose saved plan opens for review when they finish. */
const pendingPlanReviews = new Map<string, { root: string; pack: string; action: InstallAction; since: string }>();

class ConductorItem extends vscode.TreeItem {
  constructor(readonly node: Node) {
    super(node.label, node.children?.length ? (node.expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None);
    this.description = node.description;
    this.tooltip = node.tooltip;
    this.iconPath = new vscode.ThemeIcon(node.icon ?? 'circle-outline', node.color ? new vscode.ThemeColor(node.color) : undefined);
    this.command = node.command;
    this.contextValue = node.contextValue;
    // The state is always in words: a screen reader hears the label and the description, never only an icon or a colour.
    this.accessibilityInformation = { label: node.description ? `${node.label}, ${node.description}` : node.label };
  }
}

class ConductorProvider implements vscode.TreeDataProvider<ConductorItem> {
  private readonly changed = new vscode.EventEmitter<ConductorItem | undefined | null | void>();
  readonly onDidChangeTreeData = this.changed.event;
  constructor(private readonly loader: () => Node[]) {}
  refresh(): void { this.changed.fire(); }
  getTreeItem(element: ConductorItem): vscode.TreeItem { return element; }
  getChildren(element?: ConductorItem): ConductorItem[] {
    let nodes: Node[];
    if (element) nodes = element.node.children ?? [];
    else {
      // A malformed repository or user override must not leave a view blank or broken.
      try { nodes = this.loader(); }
      catch (error) {
        nodes = [{ label: 'This view could not be loaded', description: 'see why, then Refresh', icon: 'warning', color: 'charts.yellow', tooltip: `${printable(error instanceof Error ? error.message : String(error), 500, false)}\n\nIf this names a file, fix it. Then click here to refresh.`, command: { command: 'codeConductor.refresh', title: 'Refresh' } }];
      }
    }
    return nodes.map((node) => new ConductorItem(node));
  }
}

let selectedWorkspace: string | undefined;
function workspaceRoot(): string | undefined {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 1) return folders[0]?.uri.fsPath;
  return folders.find((folder) => folder.uri.fsPath === selectedWorkspace)?.uri.fsPath;
}
function loadYaml<T>(root: string, path: string): T | undefined {
  if (path.startsWith('config/') && path.endsWith('.yaml')) return loadConfiguration<T>(root, path.slice(7, -5) as ConfigurationName).document;
  try { return parse(readFileSync(join(root, path), 'utf8')) as T; } catch { return undefined; }
}
function commandExists(command: string): boolean {
  if (!vscode.workspace.isTrusted || !localCommandName(command)) return false;
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(probe, [command], { stdio: 'ignore', shell: false, windowsHide: true, timeout: 2000, killSignal: 'SIGKILL' });
  return result.status === 0 && !result.error && !result.signal;
}
function harnessLabel(id: string): string {
  const labels: Record<string, string> = {
    'copilot-github': 'GitHub Copilot / GitHub',
    claude: 'Claude Code',
    codex: 'OpenAI Codex',
    kiro: 'Kiro',
    antigravity: 'Google Antigravity',
    perplexity: 'Perplexity',
    'internal-validator': 'Architect Code Conductor Validator',
  };
  return labels[id] ?? id;
}
function surfaceCommands(harness: HarnessCapability, surface?: CapabilitySurface): string[] {
  if (surface?.command) return [surface.command];
  if (surface?.commands?.length) return surface.commands;
  return harness.command_candidates ?? [];
}
/**
 * A tooltip as escaped plain text: run data, findings and file contents can hold Markdown, so
 * nothing here is rendered as Markdown. Templates must therefore not use Markdown syntax either;
 * it would be shown literally.
 */
function markdown(text: string): vscode.MarkdownString {
  const value = new vscode.MarkdownString();
  value.appendText(text);
  value.isTrusted = false;
  return value;
}
/** Open a file of the workspace (or the packaged default when the workspace has none) in the editor. */
function openFile(root: string | undefined, relative: string, title: string): vscode.Command {
  return { command: 'codeConductor.openFile', title, arguments: [root ? join(root, relative) : undefined, relative] };
}

// ---------------------------------------------------------------- Runs

/** Code Conductor's private home, absolute: a relative CODE_CONDUCTOR_HOME is read from the extension host's folder, and tasks get the same absolute path. */
function conductorHome(): string { return resolve(process.env.CODE_CONDUCTOR_HOME || join(homedir(), '.code-conductor')); }
function runsDirectory(): string { return join(conductorHome(), 'runs'); }

/** Bounded, read-only manifest load from the owner-private run store; malformed or oversized manifests are skipped. */
function storedManifest(runId: string): RunManifest | undefined {
  if (!validRunId(runId)) return undefined;
  try {
    const directory = lstatSync(join(runsDirectory(), runId));
    if (!directory.isDirectory() || directory.isSymbolicLink()) return undefined;
    const value = JSON.parse(readBoundedFile(join(runsDirectory(), runId, 'manifest.json'), 1048576).toString('utf8')) as Partial<RunManifest>;
    return value.runId === runId && validateContract('RunManifest', value).ok ? value as RunManifest : undefined;
  } catch { return undefined; }
}

function currentRunScope(manifest: RunManifest | undefined, root = workspaceRoot()): RunScope {
  return runScope(manifest, root, () => root && vscode.workspace.isTrusted ? readRepositoryRoots(root) : undefined);
}

const readOnlyRunLabel = { legacy: 'Path-matched; identity unverified (read-only)', relocated: 'Different checkout path (read-only)' };
const isRunRow = (node: Node): boolean => node.contextValue === 'run' || node.contextValue === 'readOnlyRun';

function storedJournal(runId: string): string {
  try { return readBoundedFile(join(runsDirectory(), runId, 'events.jsonl'), 1048576).toString('utf8'); }
  catch { return ''; }
}
/** True when the run's journal exists but is over the 1 MiB that `storedJournal` reads. */
function journalTooLarge(runId: string): boolean {
  try { return (lstatSync(join(runsDirectory(), runId, 'events.jsonl'), { throwIfNoEntry: false })?.size ?? 0) > 1048576; } catch { return false; }
}
function storedProgress(runId: string): ProgressEvent[] {
  return progressEvents(storedJournal(runId), runId);
}
/** The run's recorded pull request and the newest Gatekeeper evidence for it, from its own journal only (D-086). */
function runGitHubRecords(runId: string): RunGitHubRecords {
  const journal = storedJournal(runId);
  const pullRequest = recordedPullRequest(journal, runId);
  const gatekeeper = recordedGatekeeperEvidence(journal, runId, pullRequest);
  return { ...(pullRequest ? { pullRequest } : {}), ...(gatekeeper ? { gatekeeper } : {}), ...(journalTooLarge(runId) ? { journalTooLarge: true } : {}) };
}

function decisionLook(decision: string): { icon: string; color?: string } {
  switch (decision) {
    case 'ready': return { icon: 'pass-filled', color: 'testing.iconPassed' };
    case 'planned': return { icon: 'circle-large-outline' };
    case 'human_required': return { icon: 'person', color: 'charts.yellow' };
    case 'blocked': return { icon: 'error', color: 'testing.iconFailed' };
    default: return { icon: 'warning', color: 'charts.orange' };
  }
}
function statusLook(status: string): { icon: string; color?: string } {
  switch (status) {
    case 'completed': case 'passed': return { icon: 'pass', color: 'testing.iconPassed' };
    case 'failed': case 'blocked': case 'cancelled': return { icon: 'error', color: 'testing.iconFailed' };
    case 'running': return { icon: 'sync~spin', color: 'charts.blue' };
    case 'waiting': return { icon: 'watch' };
    case 'unknown': return { icon: 'question', color: 'charts.yellow' };
    case 'awaiting_external': case 'human_required': return { icon: 'person', color: 'charts.yellow' };
    case 'skipped': return { icon: 'debug-step-over' };
    default: return { icon: 'circle-outline' };
  }
}

/** When the runtime started and finished an assignment; older runs did not record it. */
function assignmentTimes(result: { startedAt?: string; endedAt?: string }): string {
  return result.startedAt || result.endedAt ? `Started ${printable(result.startedAt ?? 'unknown', 40)}; ended ${printable(result.endedAt ?? 'unknown', 40)}.` : 'Start and end times: not recorded.';
}
function runNode(manifest: RunManifest, scope: Exclude<RunScope, 'hidden'>): Node {
  const { runId } = manifest;
  const actionable = scope === 'actionable';
  let actions: NextAction[] = [];
  try { if (actionable) actions = nextActions(manifest, { worktreeRoot: defaultWorktreeRoot() }); } catch { /* shown without next actions */ }
  const events = storedProgress(runId);
  const decision = displayedDecision(manifest, events);
  const progress = assignmentProgress(manifest, events);
  const open: vscode.Command = { command: 'codeConductor.openRun', title: 'Open run summary', arguments: [runId] };
  const children: Node[] = [];
  children.push({
    label: decision === 'planned' ? 'Planned only' : `Decision: ${printable(decision, 40)}`,
    description: printable(manifest.mergeDecision?.rationale ?? (decision === 'planned' ? 'nothing was executed' : 'execution observed; no final decision'), 90, false),
    tooltip: printable(manifest.mergeDecision?.rationale ?? (decision === 'planned' ? 'Planned only; nothing was executed.' : 'Execution observed; no final decision recorded.'), 600, false),
    ...decisionLook(decision), command: open,
  });
  children.push({ label: 'Plan details and approval boundaries', description: 'read-only · no execution authority', icon: 'checklist', tooltip: 'Open recorded specializations, acceptance criteria, constraints, billing lanes and the action-specific approval requirements. Missing historical command/readiness snapshots are labeled unknown.', command: open });
  for (const assignment of manifest.assignments) {
    const observation = progress.get(assignment.id)!;
    const result = manifest.results.find((item) => item.assignmentId === assignment.id);
    const failedDependencies = assignment.dependsOn.flatMap((id) => {
      const dependency = manifest.results.find((item) => item.assignmentId === id);
      return dependency && ['failed', 'blocked', 'cancelled'].includes(dependency.status) ? [`${printable(id, 80)} (${dependency.status})`] : [];
    });
    const blocking = result?.findings.filter((finding) => finding.blocking).length ?? 0;
    const specialist = assignment.manualSpecialist;
    const showAgentKnowledge = specialist && actionable && knowledgeHostSupported(knowledgeHost());
    children.push({
      label: assignment.manualSpecialist
        ? `${printable(assignment.role, 40)} · ${printable(assignment.manualSpecialist.id, 80)} (manual referral)`
        : `${printable(assignment.role, 40)} · ${harnessLabel(assignment.harness)}`,
      description: result ? `${observation.state === 'human_required' ? 'needs a person · ' : ''}${printable(result.status, 40)} · ${printable(result.recommendation, 40)}${blocking ? ` · ${blocking} blocking` : ''}` : observation.state === 'unknown' ? 'unknown / stale' : observation.state === 'blocked' && failedDependencies.length ? `blocked · ${failedDependencies.join(', ')}` : observation.state,
      tooltip: markdown([`${printable(assignment.agentId, 80)} (${printable(assignment.stance, 20)}, ${printable(assignment.surface ?? 'surface unknown', 20)})`, `Depends on: ${assignment.dependsOn.map((id) => printable(id, 80)).join(', ') || 'none'}. Provider: ${printable(assignment.provider, 60)}. Billing lane: ${printable(assignment.billingChannel, 30)} (planned, not authenticated). Current availability/trust: not recorded here. Authority: ${assignment.authority.map((item) => printable(item, 40)).join(', ')}.`, ...(failedDependencies.length ? [`Blocked by prerequisite result: ${failedDependencies.join(', ')}.`] : []), ...(observation.observedAt ? [`Last observation: ${observation.observedAt}. A start event is not a heartbeat.`] : []), ...(result ? [assignmentTimes(result), ...result.blockers.map((b) => `- ⛔ ${printable(b, 400, false)}`), ...result.findings.map((f) => `- ${f.blocking ? '🛑' : '•'} ${printable(f.severity, 20)}: ${printable(f.summary, 400, false)}`), ...(result.notVerified ?? []).map((n) => `- not verified: ${printable(n, 300, false)}`)] : [])].join('\n')),
      ...statusLook(observation.state), command: open,
      ...(showAgentKnowledge ? { children: [{
        label: 'Related knowledge', icon: 'book',
        tooltip: `Open the agent note with ID ${agentNoteId(specialist.id)} and notes linking to it. Navigation only; this is not invocation evidence or authority.`,
        command: { command: 'codeConductor.knowledge', title: 'Related knowledge', arguments: [runId, { assignmentId: assignment.id }] },
      }] } : {}),
    });
  }
  for (const gate of manifest.gates) {
    const policy = gate.blocking === true ? 'blocking' : gate.blocking === false ? 'advisory' : 'blocking policy unknown';
    children.push({ label: `gate · ${printable(gate.gate, 60)}`, description: `${printable(gate.status, 20)} · ${policy}${gate.summary ? ` · ${printable(gate.summary, 80, false)}` : ''}`, tooltip: `${policy}: ${printable(gate.summary ?? gate.status, 600, false)}`, ...statusLook(gate.status), command: open });
  }
  // The agent branch's head commit, as the runtime recorded it; never read from the working tree here.
  for (const worktree of (manifest.worktrees ?? []).slice(0, 10)) {
    children.push({
      label: `Head · ${printable(worktree.branch, 60)}`, description: worktree.headSha ? `${worktree.headSha.slice(0, 12)} · base ${worktree.baseSha.slice(0, 12)}` : `not recorded · base ${worktree.baseSha.slice(0, 12)}`,
      icon: 'git-commit', tooltip: worktree.headSha ? `The tip of ${printable(worktree.branch, 120)} when the runtime last checked its history: ${worktree.headSha}. It may have moved since.` : 'This run did not record the branch\'s head commit (an older run, or one that stopped before its history was checked).',
      command: open,
    });
  }
  // Approval records are evidence of past decisions only; no row here can approve or retry anything.
  const approvals = manifest.approvals ?? [];
  if (approvals.length) {
    const refused = approvals.filter((record) => record.status !== 'approved').length;
    children.push({
      label: 'Approvals', description: refused ? `${refused} of ${approvals.length} not approved` : `${approvals.length} approved`,
      icon: refused ? 'warning' : 'pass', color: refused ? 'charts.yellow' : 'charts.green',
      tooltip: 'Recorded pre-action approval decisions. Evidence only: a record never authorizes another action, and approvals are only given in an interactive terminal.',
      children: approvals.slice(0, 50).map((record): Node => ({
        label: `${printable(record.action, 40)}${record.recipient ? ` → ${printable(record.recipient, 60)}` : ''}`,
        description: `${printable(record.status, 20)}${record.decidedAt ? ` · ${printable(record.decidedAt, 30)}` : ''}${record.expiresAt ? ` · expires ${printable(record.expiresAt, 30)}` : ''}`,
        tooltip: `${printable(record.summary, 600, false)}\n\nRequested ${printable(record.requestedAt, 40)}; ${record.decidedAt ? `decided ${printable(record.decidedAt, 40)}` : 'decision time not recorded'}. Evidence only; never authorizes another action.`,
        icon: record.status === 'approved' ? 'pass' : record.status === 'denied' ? 'error' : 'warning',
        color: record.status === 'approved' ? 'charts.green' : record.status === 'denied' ? 'charts.red' : 'charts.yellow',
        command: open,
      })),
    });
  }
  // A draft pull request the run opened: navigation only, and the repository's origin is checked on every click.
  const { pullRequest, gatekeeper } = actionable ? runGitHubRecords(runId) : {};
  if (actionable && !pullRequest && journalTooLarge(runId)) {
    children.push({ label: 'Pull request: not shown', description: 'the run journal is larger than 1 MiB', icon: 'warning', tooltip: 'Code Conductor reads at most 1 MiB of a run\'s journal, so it cannot tell whether this run opened a pull request. Look for it on GitHub.' });
  }
  if (pullRequest) {
    // The row names one recorded pull request; a click opens it only while the journal still records that one.
    const link = (target: 'pull' | 'checks', title: string): vscode.Command => ({ command: 'codeConductor.openPullRequest', title, arguments: [runId, target, pullRequest.url] });
    children.push({
      label: `Pull request #${pullRequest.number}`, description: `${printable(pullRequest.repository, 80)} · opened as a draft · origin checked on open`,
      icon: 'git-pull-request', tooltip: `Opened by ccon pr --create at ${printable(pullRequest.at, 40)}${pullRequest.head ? ` for ${pullRequest.head.slice(0, 12)}` : ''}. Opens on GitHub only when this repository's origin is ${printable(pullRequest.repository, 80)}. A link never says the pull request is open, merged or passing.`,
      command: link('pull', 'Open pull request on GitHub'),
      children: [
        { label: 'Checks', description: 'CI and required checks on GitHub · origin checked on open', icon: 'checklist', tooltip: 'Opens the pull request\'s Checks tab on GitHub. Their results are read there, not here.', command: link('checks', 'Open pull request checks on GitHub') },
        // Recorded Gatekeeper evidence (D-086): opens the read-only run summary; GitHub is never read here.
        gatekeeper
          ? {
            label: 'Gatekeeper evidence', description: `${gatekeeper.ready ? 'all signals green' : `not ready · ${gatekeeper.blockers} blocker(s)`} then · ${gatekeeper.head.slice(0, 12)}${gatekeeper.headMatchesRun === false ? ' (not the run\'s commit)' : ''} · ${printable(gatekeeper.at, 30)}`,
            icon: 'shield', ...(gatekeeper.ready ? { color: 'charts.green' } : { color: 'charts.yellow' }),
            tooltip: `Recorded by ccon github-gate --run from gh pr view (read-only) at ${printable(gatekeeper.at, 40)} for head ${gatekeeper.head}. Review decision ${printable(gatekeeper.reviewDecision, 40)}; merge state ${printable(gatekeeper.mergeState, 40)}; checks ${gatekeeper.checks.passed}/${gatekeeper.checks.total} passed. A historical observation, not current state or an approval.`,
            command: open,
          }
          : { label: 'Gatekeeper evidence', description: 'none recorded', icon: 'circle-outline', tooltip: `No Gatekeeper evidence is recorded for this pull request. Run \`ccon github-gate --run ${runId}\` in a terminal to record what GitHub reports; Runs never reads GitHub.`, command: open },
      ],
    });
  }
  const captures = manifest.results.flatMap((result) => result.evidence).filter((item) => isCaptureId(item.id) && ['test', 'tool'].includes(item.kind) && typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256));
  if (actionable && captures.length) children.push({ label: 'Stored gate evidence', description: `${captures.length} reference(s)${captures.length > 50 ? "; showing first 50" : ""} · verify on open`, icon: 'output', children: captures.slice(0, 50).map((item) => ({ label: printable(item.id, 90), description: printable(item.source, 100, false), icon: 'file-text', tooltip: 'Open only the captured output matching this manifest digest. Evidence URIs are not followed.', command: { command: 'codeConductor.openEvidence', title: 'Open stored gate evidence', arguments: [runId, item.id] } })), command: open });
  if (actionable && knowledgeEnabled()) children.push({ label: 'Related knowledge', icon: 'book', tooltip: 'Find manually mapped local notes; no private run content is copied.', command: { command: 'codeConductor.knowledge', title: 'Related knowledge', arguments: [runId] } });
  actions.forEach((action, index) => {
    children.push({
      label: printable(action.title, 80, false),
      description: action.surface.replace('_', ' '),
      tooltip: markdown(`${printable(action.detail, 600, false)}${action.commands?.length ? '\n\n' + action.commands.map((argv) => printable(argv.join(' '), 300, false)).join('\n\n') : ''}`),
      icon: action.surface === 'source_control' ? 'source-control' : action.surface === 'github' ? 'github' : action.surface === 'terminal' ? 'terminal' : 'arrow-right',
      color: 'charts.blue',
      command: { command: 'codeConductor.performAction', title: 'Do this', arguments: [runId, index, actionKey(action)] },
    });
  });
  if (actionable) children.push({ label: 'Re-plan from this objective', description: 'plans only · nothing is executed', icon: 'refresh', tooltip: 'Plan a new run from this run\'s recorded objective, risk and specializations, after you review them. Like Plan a Task, it only records a plan; executing it still needs a fresh approval in a terminal.', command: { command: 'codeConductor.replanRun', title: 'Re-plan from this objective', arguments: [runId] } });
  // The start time leads the label: runs with similar objectives stay distinct in a narrow side bar, where the description is cut first (#265).
  const startedAt = runStartedAt(runId);
  const stamp = startedAt === runId ? '' : `${startedAt.slice(5, 16)} · `;
  return {
    label: `${stamp}${runTitle(manifest, 72 - stamp.length)}`,
    description: scope === 'actionable' ? printable(decision, 40) : readOnlyRunLabel[scope],
    tooltip: markdown(`${printable(runId, 80)} · risk ${printable(manifest.task.risk, 8)} · ${runStartedAt(runId)}\n\n${printable(manifest.task.objective, 600, false)}\n\n${printable(manifest.mergeDecision?.rationale ?? (decision === 'planned' ? 'Planned only; nothing was executed.' : 'Execution observed; no final decision recorded.'), 600, false)}\n\nClick for the full summary.`),
    ...decisionLook(decision), command: open, children, contextValue: actionable ? 'run' : 'readOnlyRun', decision, title: runTitle(manifest), nextRefreshAt: nextProgressExpiry(manifest, events),
  };
}

async function runNodes(): Promise<Node[]> {
  const runs = runsDirectory();
  const root = workspaceRoot();
  // With no folder open the view stays empty, so VS Code shows its welcome and Open Folder.
  if (!root) return (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? [{ label: 'Select a repository', icon: 'folder', command: { command: 'codeConductor.selectWorkspace', title: 'Select repository' } }] : [];
  const outcome = taskOutcomes.get(root);
  const rows: Node[] = outcome ? [{ label: `Last task: ${outcome}`, icon: outcome === 'running' ? 'sync~spin' : outcome === 'succeeded' ? 'pass' : 'warning', tooltip: 'CLI process outcome; this is not a run readiness decision.' }] : [];
  try {
    const entries = (existsSync(runs) ? readdirSync(runs, { withFileTypes: true }) : []).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
    const scanned = entries.slice(0, 1000).map((id) => ({ id, manifest: storedManifest(id) }));
    const unavailable = scanned.filter((item) => !item.manifest?.task.repository).length;
    const roots = vscode.workspace.isTrusted && scanned.some(({ manifest }) => manifest?.repositoryIdentity?.rootCommits.length)
      ? await readRepositoryRootsAsync(root) : undefined;
    const scoped = scanned.flatMap(({ manifest }) => {
      const scope = runScope(manifest, root, () => vscode.workspace.isTrusted ? roots : undefined);
      return manifest && scope !== 'hidden' ? [{ manifest, scope }] : [];
    }).slice(0, 25).map(({ manifest, scope }) => runNode(manifest, scope));
    return [...rows, ...scoped,
      ...(unavailable ? [{ label: 'Unassociated or unavailable records', description: String(unavailable), icon: 'info', tooltip: 'Missing repository association, malformed or unreadable local records are excluded. Inspect global records explicitly with the CLI; none are assigned by guessing task text.' }] : []),
      ...(entries.length > 1000 ? [{ label: 'Run scan limited', description: 'latest 1,000 local records', icon: 'info', tooltip: 'Only the newest 1,000 local record directories were scanned. Use CLI run retention/lookup for older records.' }] : []),
    ];
  } catch { return [...rows, { label: 'Run store unavailable', icon: 'warning', contextValue: 'runStoreError', tooltip: 'Local run records could not be listed. Check the run-store directory permissions, then Refresh Runs.' }]; }

}

// ---------------------------------------------------------------- Workstation

function clientNodes(root: string, discovery?: LocalDiscovery): Node[] {
  const capabilities = loadYaml<CapabilityDocument>(root, 'config/capabilities.yaml');
  const nodes: Node[] = [];
  for (const [id, harness] of Object.entries(capabilities?.harnesses ?? {})) {
    if (id === 'internal-validator') continue;
    const preferredName = harness.preferred_execution_surface ?? 'unknown';
    const preferred = harness.surfaces?.[preferredName];
    const commands = surfaceCommands(harness, preferred);
    const localClientAvailable = commands.some((command) => discovery?.commands[command] === true && !discovery.wrappers?.[command]);
    const wrapper = localClientAvailable ? undefined : commands.map((command) => discovery?.wrappers?.[command]).find(Boolean);
    const extensionIds = Object.values(harness.surfaces ?? {}).flatMap((surface) => surface.identifiers ?? []);
    const extensionAvailable = extensionIds.some((extensionId) => Boolean(vscode.extensions.getExtension(extensionId)));
    const requiresLocal = Boolean(preferred?.requires_local_client);
    const manual = !requiresLocal && preferred?.kind !== 'vscode_extension';
    const available = requiresLocal ? localClientAvailable : preferred?.kind === 'vscode_extension' ? extensionAvailable : false;
    const hint = signInHint(harness.sign_in);
    nodes.push({
      label: harnessLabel(id),
      description: manual ? 'manual platform' : available ? 'installed' : requiresLocal && wrapper ? `${wrapper} only · cannot start` : 'not found',
      tooltip: markdown([
        `${harnessLabel(id)} · provider ${printable(harness.provider ?? 'unknown', 40)} · preferred surface ${printable(preferredName, 40)}`,
        commands.length ? `Command: ${commands.join(' or ')}` : '',
        extensionIds.length ? `VS Code extension: ${extensionIds.join(', ')}${extensionAvailable ? ' (installed)' : ''}` : '',
        manual ? 'Used through its own platform; nothing to detect locally.' : available ? 'Installed. Whether it is signed in and trusted is what Doctor checks.' : requiresLocal && wrapper ? `Found only as ${wrapper}, a script that needs cmd.exe. Architect Code Conductor starts clients without a shell, so it cannot start this one or check its sign-in, and does not count it as installed. Install a build of the client that puts an .exe on PATH, or open the repository in VS Code connected to WSL, then Refresh.` : 'Not found in the last discovery. Install the official client, then Refresh.',
        hint ? `Sign in: ${printable(hint.instructions, 300, false)}` : '',
        'Click for the official sign-in guidance.',
      ].filter(Boolean).join('\n\n')),
      icon: manual ? 'globe' : available ? 'pass' : requiresLocal && wrapper ? 'warning' : 'circle-slash',
      color: manual ? undefined : available ? 'testing.iconPassed' : requiresLocal && wrapper ? 'charts.yellow' : 'disabledForeground',
      command: { command: 'codeConductor.signIn', title: 'Sign in with the official client', arguments: [id] },
    });
  }
  return nodes;
}

function toolNodes(discovery?: LocalDiscovery): Node[] {
  const tools: Array<[string, string]> = [['node', 'Node.js'], ['git', 'Git'], ['gh', 'GitHub CLI'], ['apm', 'Microsoft APM'], ['terraform', 'Terraform'], ['ansible', 'Ansible'], ['pwsh', 'PowerShell 7'], ['az', 'Azure CLI'], ['aws', 'AWS CLI'], ['gcloud', 'Google Cloud CLI'], ['kubectl', 'kubectl'], ['helm', 'Helm']];
  const required = new Set(['node', 'git', 'gh']);
  return tools.map(([command, label]) => {
    const found = discovery?.commands[command] === true;
    return {
      label, description: `${found ? 'installed' : required.has(command) ? 'missing (required)' : 'not found'} · ${command}`,
      tooltip: found ? `\`${command}\` was found on PATH in the last discovery.` : required.has(command) ? `\`${command}\` is required and was not found. Install it, then Refresh.` : `\`${command}\` is optional; only repositories whose gate profile needs it use it.`,
      icon: found ? 'pass' : required.has(command) ? 'error' : 'circle-slash',
      color: found ? 'testing.iconPassed' : required.has(command) ? 'testing.iconFailed' : 'disabledForeground',
      command: { command: 'codeConductor.doctor', title: 'Run Doctor' },
    };
  });
}

function gateNodes(root: string): Node[] {
  const doc = loadYaml<{ profiles?: Record<string, { gates?: Array<{ id: string; command?: string; args?: string[]; blocking?: boolean }> }> }>(root, 'config/gates.yaml');
  return Object.entries(doc?.profiles ?? {}).map(([profile, spec]) => ({
    label: profile,
    description: `${(spec.gates ?? []).length} gate(s)`,
    icon: 'shield', command: openFile(root, 'config/gates.yaml', 'Open gate catalog'),
    children: (spec.gates ?? []).map((gate) => ({
      label: gate.id,
      description: `${gate.blocking === false ? 'advisory' : 'blocking'}${gate.command ? ` · ${printable([gate.command, ...(gate.args ?? [])].join(' '), 60)}` : ''}`,
      tooltip: gate.blocking === false ? 'Advisory: its result is recorded and never establishes readiness.' : 'Blocking: a failure makes the run changes_required; readiness needs at least one passed blocking gate.',
      icon: gate.blocking === false ? 'info' : 'shield', command: openFile(root, 'config/gates.yaml', 'Open gate catalog'),
    })),
  }));
}

/** Saved plans for this repository; the store holds plans keyed by the canonical repository path. */
function savedPlans(root: string): SavedPlanSummary[] {
  try { return listSavedPlans(realpathSync(root)); } catch { return []; }
}

/** Pack preview, planning, applying and auditing run APM on the extension host. Local hosts and VS Code's WSL connection qualify (preview, planning and applying also need Linux); SSH, Dev Containers, Codespaces, the web server and every other remote do not. */
function packHostSupported(): boolean { return !vscode.env.remoteName || vscode.env.remoteName === 'wsl'; }

function packInstallNodes(root: string, unavailable: string | undefined): Node[] {
  if (unavailable) return [{ label: 'Pack install unavailable', description: unavailable, tooltip: `Planning and applying a pack install ${unavailable}. No APM process was started.`, icon: 'info' }];
  const plans = savedPlans(root);
  const applicable = plans.filter((plan) => !plan.blocked && !plan.outdated).length;
  const blocked = plans.filter((plan) => plan.blocked).length;
  const outdated = plans.filter((plan) => !plan.blocked && plan.outdated).length;
  return [
    { label: 'Plan pack install', description: 'add · update · remove · read-only', tooltip: `APM computes, in private staging, the exact apm.yml, apm.lock.yaml, .gitignore and projected files, for every target apm.yml declares (Codex for a new apm.yml), that adding, updating or removing one reviewed pack would write. Repository files are unchanged and nothing is approved. Requires APM ${SUPPORTED_APM_VERSION} and bubblewrap.`, icon: 'list-ordered', command: { command: 'codeConductor.planPackInstall', title: 'Plan pack install' } },
    { label: 'Apply a saved plan', description: plans.length ? `${applicable} applicable · ${blocked} blocked${outdated ? ` · ${outdated} outdated` : ''}` : 'no saved plan', tooltip: plans.length ? `Review a saved plan, then continue in a terminal. The plan is recomputed and must match; you approve there by typing a confirmation code. Nothing is written before that approval.${outdated ? ' An outdated plan was computed against an apm.yml, apm.lock.yaml or .gitignore that has since changed (for example, it was applied); plan again.' : ''}` : 'Plan a pack install first.', icon: 'cloud-download', ...(plans.length ? { command: { command: 'codeConductor.applyPackInstall', title: 'Apply a saved pack install plan' } } : {}) },
  ];
}

function packNodes(root: string, discovery?: LocalDiscovery): Node[] {
  const inventory = packInventory(root);
  const inspect: vscode.Command = { command: 'codeConductor.inspectPacks', title: 'Inspect pack provenance' };
  const orchestrator: Node = { label: 'Orchestrator status', description: 'read-only · proposal/review pending', tooltip: 'Inspect local pack evidence and interview proposal hashes. Review, accepted baseline, artifact application and runtime use remain separately gated or unknown.', icon: 'checklist', command: { command: 'codeConductor.inspectOrchestrator', title: 'Inspect orchestrator status' } };
  const catalogActions: Node[] = [
    { label: 'Discover public pack catalog', description: 'on demand · read-only', tooltip: 'Explicitly fetch bounded public catalog metadata from the canonical mirror. Results are untrusted candidates, not an integrity, audit, trust or runtime-eligibility claim. No package is installed. Only the reviewed packs this version pins can be planned and installed; another catalog result is a candidate for review, not an install choice.', icon: 'search', command: { command: 'codeConductor.discoverPacks', title: 'Discover APM pack catalog' } },
    { label: 'Validate catalog selection', description: 'on demand · metadata only', tooltip: 'Paste a compound version ID from catalog output. The CLI refetches canonical membership and validates package metadata. Validation does not install a package or establish runtime eligibility. With optional knowledge on, you can then list the notes that declare the selected entry.', icon: 'verified', command: { command: 'codeConductor.validatePackSelection', title: 'Validate APM catalog selection' } },
  ];
  const apmAvailability = discovery?.commands.apm === true
    ? `APM CLI was found at ${discovery.capturedAt}; use Doctor/Refresh to verify current availability.`
    : discovery?.commands.apm === false
      ? `APM CLI was not found at ${discovery.capturedAt}; Refresh after installing it.`
      : 'APM CLI availability is unknown; run Doctor or Refresh Local Discovery.';
  const apmFound = discovery?.commands.apm === true;
  // Audit runs APM on the extension host, so a remote other than WSL is refused, as for preview.
  // Off Linux a local audit stays available: the CLI runs the native audit with the repository's own policy.
  const auditHostUnavailable = !vscode.workspace.isTrusted ? 'requires a trusted workspace'
    : !packHostSupported() ? 'requires a local or WSL workspace' : undefined;
  const auditAvailable = apmFound && !auditHostUnavailable;
  const auditUnavailable = auditHostUnavailable ?? (apmFound ? undefined : 'APM CLI not discovered');
  const previewUnavailable = auditHostUnavailable
    ?? (process.platform !== 'linux' ? 'requires local Linux'
      : !apmFound ? 'APM CLI unavailable or not discovered' : undefined);
  const installActions = packInstallNodes(root, previewUnavailable);
  if (!inventory.manifestSha256 && !inventory.lockSha256 && !inventory.diagnostics.length) return [{ label: 'No APM packaging', description: 'optional', tooltip: 'Basic handoffs work without APM. Click for packaging requirements.', icon: 'package', command: inspect }, ...catalogActions, ...installActions, orchestrator];
  // Evidence records name the canonical repository path.
  let verified: VerifiedInstall | undefined;
  try { verified = lastVerifiedInstall(realpathSync(root)); } catch { verified = undefined; }
  // One allowance for every comparison in this refresh, however many packs the lock declares.
  const budget = driftBudget();
  const sinceDrift = verified ? compareFiles(root, verified.files, budget) : undefined;
  const since = sinceDrift ? driftCount(sinceDrift) : 0;
  const unchecked = Boolean(sinceDrift?.limited) && !since;
  const day = verified ? printable(verified.at.slice(0, 10), 10, false) : '';
  const verifiedText = !verified ? 'no current passing audit' : since ? `last passed ${day} · ${since} file(s) changed since` : unchecked ? `last passed ${day} · not all files compared` : `last passed ${day} · files unchanged`;
  const verifiedTooltip = !verified
    ? 'Architect Code Conductor has no passing audit on record that still applies to this repository: an apply records one when its audit passes, and a later apply left for inspection voids it. Audit results shown in the terminal are not recorded.'
    : `The native audit passed at ${printable(verified.at, 40, false)}, after applying plan ${verified.planDigest.slice(0, 12)} (${printable(verified.action, 20, false)} ${printable(verified.pack, 120, false)}). ${since ? `${since} of the files that apply changed differ since, so it no longer describes them.` : unchecked ? 'The check limit was reached before every file that apply changed was compared.' : 'The files that apply changed are unchanged since.'}`;
  let ownSkills: number | undefined;
  try {
    const parent = lstatSync(join(root, '.apm'), { throwIfNoEntry: false });
    if (!parent) ownSkills = 0;
    else if (parent.isDirectory() && !parent.isSymbolicLink()) {
      const folder = lstatSync(join(root, '.apm/skills'), { throwIfNoEntry: false });
      if (!folder) ownSkills = 0;
      else if (folder.isDirectory() && !folder.isSymbolicLink()) ownSkills = readdirSync(join(root, '.apm/skills'), { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).length;
    }
  } catch { /* unavailable is distinct from zero */ }
  return [
    orchestrator,
    ...catalogActions,
    { label: 'Own skills', description: ownSkills === undefined ? 'unavailable' : String(ownSkills), tooltip: 'Repository-authored skill directories; not an audit or trust claim.', icon: 'extensions', command: inspect },
    ...inventory.packs.map((pack): Node => {
      const drift = projectionDrift(root, pack, budget);
      const differing = drift ? driftCount(drift) : 0;
      // Never "match" for files that were not compared: past the check limit, or listed without a hash.
      const partial = drift ? [drift.limited ? 'check limit reached' : '', drift.unhashed ? `${drift.unhashed} without a hash` : ''].filter(Boolean).join(', ') : '';
      const files = !drift ? 'no recorded hashes' : differing ? `${differing} file(s) differ from the lock` : partial ? `${drift.checked} checked match the lock (${partial})` : 'files match the lock';
      const knowledgeLink = packKnowledgeLink(pack.reference, knowledgeHost());
      return {
        label: printable(pack.name, 80, false), description: `${pack.state} · ${pack.commit?.slice(0, 12) ?? 'no locked commit'} · ${files}`,
        tooltip: `Declared: ${printable(pack.reference, 300, false)}. ${!drift ? 'The lock records no file hashes for this pack.' : differing ? `${drift.changed.length} changed, ${drift.missing.length} missing, ${drift.unreadable.length} unsafe or unreadable. Click for the list and how to restore them.` : partial ? `The ${drift.checked} files checked hold the bytes the lock records; ${partial}, so not every deployed file was compared.` : `All ${drift.checked} deployed files hold the bytes the lock records.`} A content comparison, not an audit.`,
        icon: pack.state === 'mismatch' || pack.state === 'unsupported' || differing ? 'warning' : 'package', command: inspect,
        // Optional knowledge backlink (#248): notes that declare this exact package reference. Nothing with knowledge off.
        ...(knowledgeLink ? { children: [{ label: 'Related knowledge', description: 'notes that declare this pack', icon: 'book', tooltip: knowledgeLink.tooltip, command: { command: 'codeConductor.knowledge', title: 'Related knowledge', arguments: [undefined, knowledgeLink.key] } }] } : {}),
      };
    }),
    { label: 'Targets', description: inventory.targets.map((target) => printable(target, 40)).join(', ') || 'none', icon: 'symbol-array', command: openFile(root, 'apm.yml', 'Open apm.yml') },
    // Optional knowledge backlinks (#141): notes that declare the pack manifest as a source. Nothing is shown with knowledge off.
    // Only where knowledge can run (trusted Linux, local or Remote - WSL), so the row never leads to an unsupported-host warning.
    ...(knowledgeHostSupported(knowledgeHost()) && inventory.manifestSha256 ? [{ label: 'Related knowledge', description: 'notes that declare apm.yml', icon: 'book', tooltip: 'List the local knowledge notes that declare apm.yml as a source, and open one. Notes are navigation only: they are not audit evidence and grant no install or runtime authority. Notes about one pack are listed under that pack; projected files cannot be declared.', command: { command: 'codeConductor.knowledge', title: 'Related knowledge', arguments: [undefined, 'file:apm.yml'] } } satisfies Node] : []),
    { label: previewUnavailable ? 'Pack projection preview unavailable' : 'Preview pack projections', description: previewUnavailable ?? 'optional · Codex · local Linux or WSL', tooltip: previewUnavailable ? `${previewUnavailable}. No APM process was started.` : `Select reviewed public packs and compare their staged Codex projections. ${apmAvailability} Preview requires bubblewrap; downloads happen only on request. Repository files are unchanged; installation is separate.`, icon: previewUnavailable ? 'info' : 'diff', ...(previewUnavailable ? {} : { command: { command: 'codeConductor.previewPacks', title: 'Preview pack projections' } }) },
    ...installActions,
    { label: 'Audit', description: `${verifiedText} · ${auditUnavailable ?? 'run explicitly'}`, tooltip: `${verifiedTooltip} ${apmAvailability} ${auditAvailable ? 'Run the bounded APM audit explicitly in a terminal. Audit does not install packs or authorize providers.' : auditHostUnavailable ? `The pack audit ${auditHostUnavailable}. No APM process was started.` : 'No audit action is offered until discovery finds the optional APM CLI.'}`, icon: auditAvailable ? 'shield' : 'info', ...(auditAvailable ? { command: { command: 'codeConductor.auditPacks', title: 'Audit packs' } } : {}) },
    ...inventory.diagnostics.map((message): Node => ({ label: 'APM metadata needs attention', tooltip: printable(message, 500, false), icon: 'warning', command: inspect })),
    { label: 'Pack provenance', description: 'read-only', icon: 'info', command: inspect },
  ];
}

function workstationNodes(root: string | undefined, discovery?: LocalDiscovery): Node[] {
  if (!root) return (vscode.workspace.workspaceFolders?.length ?? 0) > 1
    ? [{ label: 'Select a repository', description: 'required for scoped workstation status', icon: 'folder', command: { command: 'codeConductor.selectWorkspace', title: 'Select repository' } }]
    : [];
  if (!vscode.workspace.isTrusted) return [{ label: 'Restricted Mode', description: 'trust the workspace to discover clients', icon: 'lock', color: 'charts.yellow', command: { command: 'workbench.trust.manage', title: 'Manage Workspace Trust' } }];
  const clients = clientNodes(root, discovery);
  const tools = toolNodes(discovery);
  const missing = tools.filter((tool) => tool.icon === 'error').length;
  return [
    { label: 'AI clients', description: `${clients.filter((c) => c.icon === 'pass').length} installed`, icon: 'hubot', expanded: true, children: clients, tooltip: 'Installed means found on this machine. Signed in and trusted are checked by Doctor and by the smoke tests.' },
    { label: 'Tools', description: missing ? `${missing} required missing` : `${tools.filter((t) => t.icon === 'pass').length} installed`, icon: 'tools', children: tools, color: missing ? 'testing.iconFailed' : undefined },
    { label: 'Gate profiles', description: `${gateNodes(root).length} profile(s)`, icon: 'shield', children: gateNodes(root), tooltip: 'Deterministic checks the validator runs, chosen by what the repository contains.' },
    { label: 'Packs', description: existsSync(join(root, 'apm.lock.yaml')) ? 'APM' : 'none', icon: 'package', children: packNodes(root, discovery) },
  ];
}

// ---------------------------------------------------------------- Policy

function policyNodes(root: string | undefined): Node[] {
  if (!root) return (vscode.workspace.workspaceFolders?.length ?? 0) > 1
    ? [{ label: 'Select a repository', description: 'required for repository policy', icon: 'folder', command: { command: 'codeConductor.selectWorkspace', title: 'Select repository' } }]
    : [];
  if (!vscode.workspace.isTrusted) return [{ label: 'Restricted Mode', description: 'trust the workspace to inspect repository policy', icon: 'lock', color: 'charts.yellow', command: { command: 'workbench.trust.manage', title: 'Manage Workspace Trust' } }];
  const roles = loadYaml<{ roles?: Record<string, { stance?: string; preferred_harnesses?: string[]; instructions?: string[] }> }>(root, 'config/roles.yaml');
  const risk = loadYaml<{ risk_classes?: Record<string, { description?: string; required_roles?: string[]; human_approval?: boolean }> }>(root, 'config/risk.yaml');
  const capabilities = loadYaml<CapabilityDocument>(root, 'config/capabilities.yaml');
  const roleNodes: Node[] = Object.entries(roles?.roles ?? {}).map(([role, spec]) => ({
    label: role,
    description: `${spec.stance ?? ''}${spec.preferred_harnesses?.length ? ` · ${spec.preferred_harnesses.map(harnessLabel).join(', ')}` : ''}`,
    tooltip: markdown([`${role} (${spec.stance ?? 'stance unset'})`, spec.preferred_harnesses?.length ? `Preferred clients: ${spec.preferred_harnesses.map(harnessLabel).join(', ')}` : '', ...(spec.instructions ?? []).map((rule) => `- ${printable(rule, 300, false)}`)].filter(Boolean).join('\n\n')),
    icon: role === 'builder' ? 'tools' : role === 'validator' ? 'shield' : role.includes('review') || role === 'challenger' || role === 'github_gatekeeper' ? 'search' : role === 'arbiter' || role === 'finalizer' ? 'law' : 'account',
    command: openFile(root, 'config/roles.yaml', 'Open roles'),
  }));
  const riskNodes: Node[] = Object.entries(risk?.risk_classes ?? {}).map(([name, spec]) => ({
    label: name,
    description: `${(spec.required_roles ?? []).join(', ')}${spec.human_approval ? ' · human approval' : ''}`,
    tooltip: printable(spec.description ?? name, 300, false),
    icon: spec.human_approval ? 'person' : 'checklist',
    command: openFile(root, 'config/risk.yaml', 'Open risk classes'),
  }));
  const billingSeparate = Boolean(capabilities?.defaults?.allow_separately_billed_api);
  return [
    { label: 'Roles', description: `${roleNodes.length}`, icon: 'organization', children: roleNodes, tooltip: 'What each role may do, and the rules rendered into its prompt. Click a role to open config/roles.yaml.' },
    { label: 'Risk classes', description: `${riskNodes.length}`, icon: 'checklist', children: riskNodes, tooltip: 'Which roles a run needs, by risk class.' },
    { label: 'Billing', description: billingSeparate ? 'separately billed API allowed' : 'subscriptions only', tooltip: `Policy: ${printable(capabilities?.defaults?.billing_policy ?? 'subscription_first', 40)}. ${billingSeparate ? 'Separately billed API execution is enabled.' : 'Separately billed API execution is disabled; official clients run on their subscriptions.'}`, icon: billingSeparate ? 'warning' : 'credit-card', color: billingSeparate ? 'charts.yellow' : undefined, command: openFile(root, 'config/capabilities.yaml', 'Open capabilities') },
    { label: 'Decisions', description: 'ADRs and the decision register', tooltip: 'docs/DECISIONS.md, when this repository has one.', icon: 'book', command: { command: 'codeConductor.openDecisions', title: 'Open decision register' } },
  ];
}

// ---------------------------------------------------------------- Overview

const NEEDS_YOU_LIMIT = 5;
/** How often to look for a run store that does not exist yet; one lstat, until it appears. */
const RUN_STORE_POLL_MS = 5000;
const ATTENTION: Record<string, string> = { blocked: 'Blocked', human_required: 'Needs your decision', changes_required: 'Changes required', incomplete: 'Incomplete' };

/**
 * The first view: what the selected repository needs from you. It is built from the same rows
 * the Runs, Workstation and Policy views show, so the views cannot disagree. Every state is
 * spelled out in words, never by colour or icon alone. A run's row leads with the run, so two
 * runs in the same state stay distinct in a narrow sidebar; the state follows in the description
 * and in the screen-reader label. The one-line summaries come before Needs you, so a long list
 * cannot push them out of sight. Rows only open, select or perform what the other views already
 * offer; none of them approves anything.
 */
function overviewNodes(root: string | undefined, runs: readonly Node[], discovery?: LocalDiscovery): Node[] {
  const select: vscode.Command = { command: 'codeConductor.selectWorkspace', title: 'Select repository' };
  const several = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  if (!root) return several ? [{ label: 'Select a repository', description: 'needed before anything else', icon: 'folder', tooltip: 'This workspace has several folders. Choose the repository Architect Code Conductor works on; every view then follows it.', command: select }] : [];
  const trusted = vscode.workspace.isTrusted;
  const recorded = runs.filter(isRunRow);
  const latest = recorded[0];
  const latestRun: Node[] = latest ? [{ label: `Latest run: ${latest.title ?? latest.label}`, description: latest.description, icon: latest.icon, color: latest.color, tooltip: latest.tooltip, command: latest.command }] : [];
  return [
    overviewRepository(root, trusted, several ? select : undefined),
    overviewWorkstation(root, trusted, discovery),
    overviewPolicy(root, trusted),
    overviewNeedsYou(runs, recorded),
    ...latestRun,
  ];
}

function overviewRepository(root: string, trusted: boolean, select?: vscode.Command): Node {
  const name = printable(basename(root), 60);
  if (!trusted) return { label: `Repository: ${name}`, description: 'Restricted Mode · trust it to run tasks', icon: 'lock', color: 'charts.yellow', tooltip: 'Restricted Mode: only unverified historical path matches are readable. Architect Code Conductor discovers no clients, reads no repository policy and starts no process. Trust the workspace to continue.', command: { command: 'workbench.trust.manage', title: 'Manage Workspace Trust' } };
  return { label: `Repository: ${name}`, description: 'trusted', icon: 'repo', tooltip: `${printable(root, 300)}\n\nTrusted workspace: clients can be discovered and tasks can run. Consequential actions still ask for approval in a terminal.`, ...(select ? { command: select } : {}) };
}

/** Why a run needs you, in words, or undefined when it does not. */
function attentionReason(decision = 'unknown'): string | undefined {
  if (ATTENTION[decision]) return ATTENTION[decision];
  return ['ready', 'planned'].includes(decision) ? undefined : `Decision ${printable(decision, 40)}`;
}

/** A run's row in Needs you, when it needs you, followed by its next actions. */
function attentionItems(run: Node): Node[] {
  const reason = attentionReason(run.decision);
  const items: Node[] = reason ? [{ label: run.label, description: `${reason} · open the run summary`, icon: run.icon, color: run.color, tooltip: run.tooltip, command: run.command }] : [];
  for (const action of (run.children ?? []).filter((child) => child.command?.command === 'codeConductor.performAction')) {
    const description = action.description ? `${action.description} · ${run.label}` : run.label;
    items.push({ label: action.label, description, icon: action.icon, color: action.color, tooltip: action.tooltip, command: action.command });
  }
  return items;
}

function overviewNeedsYou(runs: readonly Node[], recorded: readonly Node[]): Node {
  const items: Node[] = [...runs.filter((node) => node.contextValue === 'runStoreError'), ...recorded.flatMap(attentionItems)];
  const shown = items.slice(0, NEEDS_YOU_LIMIT);
  if (items.length > shown.length) shown.push({ label: `${items.length - shown.length} more in Runs`, description: 'newest run first', icon: 'ellipsis', tooltip: `The overview lists the first ${NEEDS_YOU_LIMIT} items, newest run first. Every run and its next actions are in the Runs view.` });
  if (!items.length) shown.push(recorded.length
    ? { label: 'Nothing needs you', description: `${recorded.length} recent run(s) checked`, icon: 'check', tooltip: 'No recent run of this repository has a next action, a blocker or a missing decision. The Runs view lists them all.' }
    : { label: 'Plan your first task', description: 'no runs yet · planning executes nothing', icon: 'add', tooltip: 'A run plans the roles a task needs, isolates the change in a worktree, has it reviewed, runs the deterministic gates and records the evidence. Planning starts no client.', command: { command: 'codeConductor.plan', title: 'Plan a task' } });
  return { label: 'Needs you', description: items.length ? `${items.length} item(s)` : 'nothing now', icon: 'bell', expanded: true, children: shown, tooltip: 'Decisions, blockers and next actions from the recent runs of this repository, newest run first.' };
}

function overviewWorkstation(root: string, trusted: boolean, discovery?: LocalDiscovery): Node {
  if (!trusted) return { label: 'Workstation: not checked', description: 'Restricted Mode', icon: 'lock', tooltip: 'Clients and tools are discovered only in a trusted workspace.' };
  if (!discovery) return { label: 'Workstation: not discovered yet', description: 'use Refresh in Workstation', icon: 'question', tooltip: 'No local discovery is recorded for this workspace yet. Refresh in the Workstation view looks for clients and tools; it starts no AI client.' };
  const missing = toolNodes(discovery).filter((tool) => tool.icon === 'error');
  const installed = clientNodes(root, discovery).filter((client) => client.icon === 'pass').length;
  const description = `${installed} AI client(s) installed`;
  const tooltip = 'From the last local discovery. Installed does not mean signed in or trusted: Doctor checks that.';
  if (!missing.length) return { label: 'Workstation: required tools found', description, icon: 'pass', tooltip };
  return { label: `Workstation: ${missing.length} required tool(s) missing`, description, icon: 'error', color: 'testing.iconFailed', children: missing, expanded: true, tooltip };
}

function overviewPolicy(root: string, trusted: boolean): Node {
  if (!trusted) return { label: 'Policy: not read', description: 'Restricted Mode', icon: 'lock', tooltip: 'Repository policy is read only in a trusted workspace.' };
  const nodes = policyNodes(root);
  const count = (label: string) => nodes.find((node) => node.label === label)?.children?.length ?? 0;
  const billing = nodes.find((node) => node.label === 'Billing');
  if (!billing) return { label: 'Policy: billing unknown', description: `${count('Roles')} role(s) · ${count('Risk classes')} risk class(es)`, icon: 'law', tooltip: 'Roles, risk classes and billing are in the Policy view.' };
  return { label: `Policy: ${billing.description}`, description: `${count('Roles')} role(s) · ${count('Risk classes')} risk class(es)`, icon: billing.icon, color: billing.color, tooltip: billing.tooltip, command: billing.command };
}

// ---------------------------------------------------------------- Startup, commands

function discoverLocalSurfaces(): LocalDiscovery {
  if (!vscode.workspace.isTrusted) return { version: 4, capturedAt: new Date().toISOString(), commands: {}, extensions: {}, wrappers: {} };
  const root = workspaceRoot();
  // A malformed repository override must not stop the cockpit from loading: discovery
  // continues without it and the status bar names the problem.
  let capabilities: CapabilityDocument | undefined;
  let configurationError: string | undefined;
  if (root) {
    try { capabilities = loadYaml<CapabilityDocument>(root, 'config/capabilities.yaml'); }
    catch (error) { configurationError = printable(error instanceof Error ? error.message : String(error), 300, false); }
  }
  const inventory = discoveryInventory(capabilities);
  const commands = Object.fromEntries(inventory.commands.map((command) => [command, commandExists(command)]));
  const wrappers: Record<string, string> = {};
  for (const [command, found] of Object.entries(commands)) {
    if (!found) continue;
    const resolved = resolveExecutable(command);
    if (!resolved.path && resolved.batch) wrappers[command] = resolved.batch;
  }
  return {
    version: 4,
    capturedAt: new Date().toISOString(),
    commands,
    extensions: Object.fromEntries(inventory.extensionIds.map((id) => [id, Boolean(vscode.extensions.getExtension(id))])),
    wrappers,
    ...(configurationError ? { configurationError } : {}),
  };
}

function startupTooltip(mode: StartupMode, discovery?: LocalDiscovery): string {
  const label = mode === 'first_run' ? 'First-run local discovery completed.' : mode === 'config_changed' ? 'Configuration changed; local discovery refreshed.' : 'Warm start restored from cached local state.';
  if (!discovery) return `${label}\nNo AI provider, ACP session, MCP server, or APM materialization was started.`;
  const available = Object.entries(discovery.commands).filter(([, value]) => value).map(([key]) => key);
  return `${label}\nDetected local commands: ${available.join(', ') || 'none'}\nNo AI provider, ACP session, MCP server, or APM materialization was started.`;
}

async function performNextAction(context: vscode.ExtensionContext, action: NextAction, runId: string): Promise<void> {
  // Source Control opens only a worktree of the selected repository; without one, the command is copied instead.
  const operation = nativeOperation(action, defaultWorktreeRoot(), join(context.extensionPath, 'dist', 'ccon.js'), workspaceRoot() ?? '');
  switch (operation.type) {
    case 'open_source_control':
      try {
        await vscode.commands.executeCommand('git.openRepository', operation.path);
        await vscode.commands.executeCommand('workbench.view.scm');
      } catch {
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(operation.path), { forceNewWindow: true });
      }
      return;
    case 'run_cli': {
      const r = workspaceRoot();
      if (r) await runCli(context, r, operation.args, `Architect Code Conductor ${operation.args[0] ?? ''}`.trim());
      return;
    }
    case 'copy_command': {
      // Shown in a modal (non-modal messages do not show their detail) before anything is
      // copied, so the person sees the exact command they will paste.
      const shell = process.platform === 'win32' ? 'PowerShell' : 'a POSIX shell';
      const choice = await vscode.window.showInformationMessage(`${printable(action.title, 200)}: copy this command for ${shell}? Run it yourself; Architect Code Conductor does not run it for you.`, { detail: operation.text.split('\n').map((line) => printable(line, 2000, false)).join('\n'), modal: true }, 'Copy');
      if (choice === 'Copy') {
        if (currentRunScope(storedManifest(runId)) !== 'actionable') { await vscode.window.showWarningMessage('Repository identity changed. Nothing was copied.'); return; }
        await vscode.env.clipboard.writeText(operation.text);
      }
      return;
    }
    default:
      await vscode.window.showInformationMessage(operation.text);
  }
}

function validRunId(runId: unknown): runId is string { return typeof runId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(runId); }

async function showNextActions(context: vscode.ExtensionContext, runId: unknown): Promise<void> {
  if (!validRunId(runId)) return;
  const manifest = storedManifest(runId);
  if (!manifest || currentRunScope(manifest) !== 'actionable') { await vscode.window.showWarningMessage(`Run ${runId} has no actions for the selected repository. Refresh Runs.`); return; }
  let actions: NextAction[];
  try { actions = nextActions(manifest, { worktreeRoot: defaultWorktreeRoot() }); }
  catch { await vscode.window.showWarningMessage(`Run ${runId} could not be read here. Use \`ccon next --run ${runId}\` in a terminal.`); return; }
  if (!actions.length) { await vscode.window.showInformationMessage(`${runId}: ${printable(manifest.mergeDecision?.rationale ?? 'Planned only; nothing was executed.', 600, false)}`); return; }
  const picked = await vscode.window.showQuickPick(actions.map((action) => ({ label: printable(action.title, 200, false), detail: printable(action.detail, 600, false), description: action.surface.replace('_', ' '), action })), { placeHolder: `${runId}: ${printable(displayedDecision(manifest, storedProgress(runId)), 40)}`, matchOnDetail: true });
  if (!picked) return;
  // The run may have changed while the picker was open: act only if it still offers this action.
  const current = storedManifest(runId);
  let still: NextAction[] = [];
  try { still = current && currentRunScope(current) === 'actionable' ? nextActions(current, { worktreeRoot: defaultWorktreeRoot() }) : []; } catch { still = []; }
  const key = actionKey(picked.action);
  const action = still.find((item) => actionKey(item) === key);
  if (!action) { await vscode.window.showWarningMessage(`That action is no longer offered for run ${runId}; the run changed while the list was open. Choose again.`); return; }
  await performNextAction(context, action, runId);
}

/** Identifies a next action by what it does, so a click on a row shown before the run changed cannot start a different action. */
function actionKey(action: NextAction): string { return JSON.stringify([action.kind, action.surface, action.title, action.detail, action.assignmentId ?? null, action.path ?? null, action.commands ?? [], action.evidenceIds]); }

async function performRunAction(context: vscode.ExtensionContext, runId: unknown, index: unknown, key?: unknown): Promise<void> {
  if (!validRunId(runId) || typeof index !== 'number' || !Number.isInteger(index) || index < 0) return;
  const manifest = storedManifest(runId);
  if (!manifest || currentRunScope(manifest) !== 'actionable') { await vscode.window.showWarningMessage(`Run ${runId} is not available for the selected repository. Refresh Runs.`); return; }
  let actions: NextAction[];
  try { actions = nextActions(manifest, { worktreeRoot: defaultWorktreeRoot() }); }
  catch { await vscode.window.showWarningMessage(`Run ${runId} could not be read here. Use \`ccon next --run ${runId}\` in a terminal.`); return; }
  const action = typeof key === 'string' ? (actions[index] && actionKey(actions[index]!) === key ? actions[index] : actions.find((item) => actionKey(item) === key)) : actions[index];
  if (!action) { await vscode.window.showWarningMessage(`That action is no longer offered for run ${runId}; the run changed since the list was shown. Refresh Runs and choose again.`); return; }
  await performNextAction(context, action, runId);
}

async function openRunSummary(runId: unknown): Promise<void> {
  if (!validRunId(runId)) return;
  if (currentRunScope(storedManifest(runId)) === 'hidden') return;
  const uri = vscode.Uri.parse(`${RUN_SCHEME}:/${runId}.md`);
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document, { preview: true });
  try { await vscode.commands.executeCommand('markdown.showPreview', uri); } catch { /* the Markdown source is open either way */ }
}

/** Run summaries as read-only virtual documents; nothing is written to disk. */
class RunSummaryProvider implements vscode.TextDocumentContentProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  refresh(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme === RUN_SCHEME) this.changed.fire(document.uri);
    }
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    const runId = uri.path.replace(/^\//, '').replace(/\.md$/, '');
    if (!validRunId(runId)) return 'Not a run.';
    const manifest = storedManifest(runId);
    const scope = currentRunScope(manifest);
    if (!manifest || scope === 'hidden') return `Run ${runId} could not be read here. Use \`ccon next --run ${runId}\` in a terminal.`;
    let actions: NextAction[] = [];
    try { if (scope === 'actionable') actions = nextActions(manifest, { worktreeRoot: defaultWorktreeRoot() }); } catch { /* summary without next actions */ }
    return scope === 'actionable'
      ? runSummaryMarkdown(manifest, actions, storedProgress(runId), runGitHubRecords(runId))
      : runSummaryMarkdown(manifest, actions, storedProgress(runId), undefined, readOnlyRunLabel[scope]);
  }
}

async function showSignIn(root: string | undefined, harnessId: unknown): Promise<void> {
  if (!root || typeof harnessId !== 'string') return;
  const capabilities = loadYaml<CapabilityDocument>(root, 'config/capabilities.yaml');
  const hint = signInHint(capabilities?.harnesses?.[harnessId]?.sign_in);
  if (!hint) { await vscode.window.showInformationMessage(`${harnessLabel(harnessId)}: sign in through its official client.`); return; }
  const choices = [...(hint.command ? ['Copy sign-in command'] : []), ...(hint.docs ? ['Open official documentation'] : []), 'Run Doctor'];
  const choice = await vscode.window.showInformationMessage(`${harnessLabel(harnessId)}: ${hint.instructions} Architect Code Conductor never asks for, stores or copies your credentials.`, ...choices);
  if (choice === 'Copy sign-in command' && hint.command) await vscode.env.clipboard.writeText(hint.command);
  if (choice === 'Open official documentation' && hint.docs) await vscode.env.openExternal(vscode.Uri.parse(hint.docs));
  if (choice === 'Run Doctor') await vscode.commands.executeCommand('codeConductor.doctor');
}

export class ConfigurationProvider implements vscode.TextDocumentContentProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  refresh(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme === 'code-conductor-config') this.changed.fire(document.uri);
    }
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    const name = uri.path.replace(/^\//, '').replace(/\.yaml$/, '') as ConfigurationName;
    if (!['roles', 'risk', 'capabilities', 'authorities', 'gates', 'mcp-catalog', 'references'].includes(name)) return 'Unsupported configuration.';
    const root = uri.query;
    if (!vscode.workspace.workspaceFolders?.some((folder) => folder.uri.fsPath === root)) return 'Repository is no longer open.';
    try {
      const loaded = loadConfiguration(root, name, { workspaceOverrides: vscode.workspace.isTrusted });
      return loaded.sources.map((source) => `# ${source.source}: ${source.path} (SHA-256 ${source.sha256})`).join('\n') + '\n# Effective configuration (read-only)\n' + stringify(loaded.document);
    } catch (error) { return `# Configuration unavailable: ${String(error).replace(/[\r\n]/g, ' ')}`; }
  }
}
async function openWorkspaceFile(path: unknown, relative: unknown): Promise<void> {
  if (typeof relative === 'string' && /^config\/(roles|risk|capabilities|authorities|gates|mcp-catalog|references)\.yaml$/.test(relative)) {
    const uri = vscode.Uri.from({ scheme: 'code-conductor-config', path: `/${relative.slice(7)}`, query: workspaceRoot() ?? '' });
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
    return;
  }
  if (typeof path === 'string' && existsSync(path)) { await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path)); return; }
  await vscode.window.showInformationMessage(`${typeof relative === 'string' ? relative : 'That file'} is absent. Check repository setup; optional APM files require explicit installation.`);
}

/** Starts the bundled CLI as a task; returns its launch id when the task was started. */
/** `focus` moves keyboard focus to the task terminal, for commands that ask there for input such as a confirmation code. */
async function runCli(context: vscode.ExtensionContext, root: string, args: string[], title: string, beforeStart?: (launchId: string) => void, focus = false): Promise<string | undefined> {
  const runtime = join(context.extensionPath, 'dist', 'ccon.js');
  if (!existsSync(runtime)) {
    await vscode.window.showErrorMessage('Architect Code Conductor runtime bundle is missing. Reinstall the extension; customer repositories should never build the runtime themselves.');
    return undefined;
  }
  try {
    const spec = cliProcessSpec(root, runtime, args, vscode.workspace.isTrusted);
    const execution = new vscode.ProcessExecution(spec.executable, spec.args, { cwd: spec.cwd, ...(process.env.CODE_CONDUCTOR_HOME ? { env: { CODE_CONDUCTOR_HOME: conductorHome() } } : {}) });
    const folder = vscode.workspace.workspaceFolders?.find((item) => item.uri.fsPath === root);
    const launchId = randomUUID();
    const task = new vscode.Task({ type: 'code-conductor', operation: args[0] ?? 'unknown', launchId }, folder ?? vscode.TaskScope.Workspace, title, 'Architect Code Conductor', execution);
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, echo: false, ...(focus ? { focus: true } : {}) };
    launchedTasks.set(launchId, root);
    // Task events can arrive before executeTask resolves, so callers register interest first.
    beforeStart?.(launchId);
    try { await vscode.tasks.executeTask(task); }
    catch (error) { launchedTasks.delete(launchId); pendingPlanReviews.delete(launchId); throw error; }
    return launchId;
  } catch (error) {
    await vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Architect Code Conductor command failed to start.');
    return undefined;
  }
}

async function initializeStartup(context: vscode.ExtensionContext): Promise<vscode.StatusBarItem> {
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 25);
  status.command = 'codeConductor.doctor';
  const root = workspaceRoot();
  if (!root) {
    if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
      // A multi-root workspace is open but no repository is selected yet: match the views' wording.
      status.text = '$(folder) Conductor: No repository selected';
      status.tooltip = 'This workspace has several folders. Select the repository Architect Code Conductor works on.';
      status.command = 'codeConductor.selectWorkspace';
    } else {
      status.text = '$(radio-tower) Conductor: No Workspace';
      status.tooltip = 'Open a repository workspace to initialize Architect Code Conductor.';
    }
    status.show();
    return status;
  }

  if (!vscode.workspace.isTrusted) {
    status.text = '$(lock) Conductor: Restricted Mode';
    status.tooltip = 'Use VS Code Workspace Trust before local discovery or process execution. Trust does not approve model calls, disclosure, commits or deployments.';
    status.show();
    return status;
  }

  const previous = context.workspaceState.get<string>(STARTUP_FINGERPRINT_KEY);
  const snapshot = startupSnapshot(root, previous);
  let discovery = context.workspaceState.get<LocalDiscovery>(STARTUP_DISCOVERY_KEY);

  if (snapshot.mode !== 'warm' || !discovery || discovery.version !== 4) {
    discovery = discoverLocalSurfaces();
    await context.workspaceState.update(STARTUP_DISCOVERY_KEY, discovery);
  }
  await context.workspaceState.update(STARTUP_FINGERPRINT_KEY, snapshot.fingerprint);
  await context.workspaceState.update(STARTUP_MODE_KEY, snapshot.mode);
  await vscode.commands.executeCommand('setContext', 'codeConductor.startupMode', snapshot.mode);

  if (discovery?.configurationError) {
    status.text = '$(warning) Conductor: Configuration error';
    status.command = 'codeConductor.refresh';
    status.tooltip = `Configuration could not be read: ${discovery.configurationError}\nFix that file, then click here to refresh. Local discovery continued without it.`;
    status.show();
    return status;
  }
  const missingRequired = missingBaselineCommands(discovery?.commands ?? {});
  status.text = missingRequired.length ? '$(warning) Conductor: Setup' : '$(check) Conductor Ready';
  status.tooltip = `${startupTooltip(snapshot.mode, discovery)}${missingRequired.length ? `\nMissing baseline commands: ${missingRequired.join(', ')}. Click to run Doctor.` : '\nClick to run Doctor for deeper auth/trust validation.'}`;
  status.show();
  return status;
}

class PackInventoryProvider implements vscode.TextDocumentContentProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  refresh(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme === 'code-conductor-packs') this.changed.fire(document.uri);
    }
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    if (!vscode.workspace.workspaceFolders?.some((folder) => folder.uri.fsPath === uri.query)) return 'Repository is no longer open.';
    return packInventoryText(uri.query);
  }
}

const PLAN_SCHEME = 'code-conductor-plan';
/** Read-only review of a saved install plan; the query is the workspace folder it belongs to. */
class PlanReviewProvider implements vscode.TextDocumentContentProvider {
  provideTextDocumentContent(uri: vscode.Uri): string {
    const folder = vscode.workspace.workspaceFolders?.find((item) => item.uri.fsPath === uri.query);
    if (!folder) return 'Repository is no longer open.';
    const saved = readSavedPlan(uri.path.replace(/^\//, '').replace(/\.md$/, ''));
    let repository: string;
    try { repository = realpathSync(folder.uri.fsPath); } catch { return 'Repository is unavailable.'; }
    if (!saved || saved.plan.repository !== repository) return 'This saved plan is unavailable or belongs to another repository. Plan the install again.';
    return planReviewMarkdown(saved.plan, saved.savedAt);
  }
}
async function openPlanReview(root: string, digest: string): Promise<void> {
  const uri = vscode.Uri.from({ scheme: PLAN_SCHEME, path: `/${digest}.md`, query: root });
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
}
type ReviewedPackName = keyof typeof REVIEWED_PACK_PINS;
type PackPlanChoice = { label: string; description: string; pack: ReviewedPackName; action: InstallAction };
const isReviewedPack = (name: string): name is ReviewedPackName => Object.hasOwn(REVIEWED_PACK_PINS, name);
const ACTION_VERB: Record<InstallAction, string> = { add: 'Add', update: 'Update', remove: 'Remove' };
/** The plan actions that fit what the repository's apm.yml declares now, or the reason none can be planned. */
function packPlanChoices(root: string): { choices: PackPlanChoice[] } | { refusal: string } {
  let declared: ReturnType<typeof declaredPacks>; let targets: string;
  try {
    const manifest = readMetadata(realpathSync(root))['apm.yml'];
    declared = declaredPacks(manifest); targets = manifestTargets(manifest).join(', ');
  }
  catch (error) { return { refusal: error instanceof Error ? error.message : 'apm.yml cannot be read.' }; }
  const choices: PackPlanChoice[] = [];
  // Matches the planner: while any pack is declared at an older commit, only that pack can change.
  const stale = declared.filter((item) => !item.reviewed).map((item) => item.pack);
  for (const pack of Object.keys(REVIEWED_PACK_PINS) as ReviewedPackName[]) {
    if (stale.length && !stale.includes(pack)) continue;
    const current = declared.find((item) => item.pack === pack);
    const pin = REVIEWED_PACK_PINS[pack].slice(0, 12);
    if (!current) choices.push({ label: `Add ${pack}`, description: `reviewed pin ${pin} · ${targets}`, pack, action: 'add' });
    else {
      if (!current.reviewed) choices.push({ label: `Update ${pack}`, description: `declared ${printable(current.reference.split('#')[1] ?? '', 40, false).slice(0, 12)} → reviewed ${pin}`, pack, action: 'update' });
      choices.push({ label: `Remove ${pack}`, description: 'only files it deployed and that are unchanged', pack, action: 'remove' });
    }
  }
  return { choices };
}

async function chooseSuggestedPack(root: string, inScope: () => boolean): Promise<PackPlanChoice | undefined> {
  const safe = (text: string, limit: number) => printable(text.replaceAll('$(', '$ ('), limit, false);
  try {
    const result = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, title: 'Finding suggested packs', cancellable: true,
    }, async (_progress, token) => {
      const abort = new AbortController();
      if (token.isCancellationRequested) return undefined;
      const listener = token.onCancellationRequested(() => abort.abort());
      try {
        const suggestions = await fetchPackSuggestions(root, { signal: abort.signal });
        return abort.signal.aborted ? undefined : suggestions;
      } catch (error) {
        if (!abort.signal.aborted) throw error;
        return undefined;
      } finally { listener.dispose(); }
    });
    if (!result || !inScope()) return undefined;
    const diagnostic = result.diagnostics[0];
    const notice = diagnostic ? `${diagnostic}${result.diagnostics.length > 1 ? ` (${result.diagnostics.length - 1} more; see ccon apm-catalog --suggest.)` : ''}` : '';
    if (!result.suggestions.length) {
      if (notice) await vscode.window.showWarningMessage(notice);
      else await vscode.window.showInformationMessage('No packs were suggested for this repository. You can still choose a reviewed pack manually.');
      return undefined;
    }
    const options = packPlanChoices(root);
    if ('refusal' in options) {
      await vscode.window.showWarningMessage(`Cannot plan a pack change for this repository: ${safe(options.refusal, 300)} No repository files were changed.`);
      return undefined;
    }
    const items = result.suggestions.map((suggestion) => {
      const choice = options.choices.find((item) => item.pack === suggestion.pack && item.action !== 'remove');
      const status = choice ? `${ACTION_VERB[choice.action]} plan` : isReviewedPack(suggestion.pack) ? 'No add or update available' : 'Catalog candidate only';
      return {
        label: suggestion.pack, description: status, choice,
        detail: `${safe(suggestion.reason, 200)} — Example matches: ${suggestion.matchedPaths.map((path) => safe(path, 160)).join(', ')}`,
      };
    });
    const picked = await vscode.window.showQuickPick(items, {
      title: `Suggested packs · catalog ${result.catalogCommit.slice(0, 12)}`,
      placeHolder: notice || 'Choose an eligible pack to plan; Esc skips suggestions. Nothing is installed.',
      matchOnDetail: true, ignoreFocusOut: true,
    });
    if (!picked || !inScope()) return undefined;
    if (!picked.choice) await vscode.window.showInformationMessage(`${picked.label}: ${picked.description}. No plan was created.`);
    return picked.choice;
  } catch (error) {
    if (inScope()) await vscode.window.showWarningMessage(error instanceof CatalogError ? error.message : 'Pack suggestions are unavailable. No plan was created; you can still choose a reviewed pack manually.');
    return undefined;
  }
}

class EvidenceProvider implements vscode.TextDocumentContentProvider {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  refresh(): void { for (const document of vscode.workspace.textDocuments) if (document.uri.scheme === 'code-conductor-evidence') this.changed.fire(document.uri); }
  provideTextDocumentContent(uri: vscode.Uri): string {
    const r = workspaceRoot();
    if (!r || !vscode.workspace.isTrusted || !sameRepository(r, uri.query)) return 'Evidence is unavailable for the selected trusted repository.';
    const parts = uri.path.split('/');
    const runId = parts[1]; const evidenceId = parts[2]?.replace(/\.txt$/, '');
    if (parts.length !== 3 || !validRunId(runId) || !isCaptureId(evidenceId)) return 'Invalid evidence reference.';
    const manifest = storedManifest(runId);
    return manifest && currentRunScope(manifest, r) === 'actionable' ? evidenceText(r, runsDirectory(), manifest, evidenceId) : 'Run manifest is unavailable for the selected repository.';
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const root = () => workspaceRoot();
  /** The selected repository, or a message that says how to choose one (never a silent no-op). */
  const requireRoot = async (): Promise<string | undefined> => {
    const r = root(); if (r) return r;
    if (!vscode.workspace.workspaceFolders?.length) { await vscode.window.showInformationMessage('Open a repository folder to use Architect Code Conductor.'); return undefined; }
    const choice = await vscode.window.showInformationMessage('Select which repository Architect Code Conductor should use.', 'Select Repository');
    if (choice !== 'Select Repository') return undefined;
    await vscode.commands.executeCommand('codeConductor.selectWorkspace');
    return root();
  };
  const knowledgeCache = new KnowledgeIndexCache();
  let knowledgeScopeRevision = 0;
  const invalidateKnowledgeScope = (): void => { knowledgeScopeRevision++; knowledgeCache.clear(); };
  context.subscriptions.push({ dispose: invalidateKnowledgeScope });
  const knowledgeKey = (r: string): string => `codeConductor.knowledge.${encodeURIComponent(r)}`;
  const connectionFor = (r: string | undefined): VaultConnection | undefined => r ? context.workspaceState.get<VaultConnection>(knowledgeKey(r)) : undefined;
  // Trusted, Linux, and local or Remote - WSL; every other remote and native Windows or macOS is refused (ADR 0016, ADR 0032).
  const knowledgeAvailable = (): boolean => knowledgeHostProblem(knowledgeHost()) === undefined;
  const managedKnowledgeConnection = (r: string | undefined): VaultConnection | undefined => {
    if (!knowledgeAvailable() || !knowledgeEnabled() || !vscode.workspace.workspaceFolders?.some(({ uri }) => uri.scheme === 'file' && uri.fsPath === r)) return undefined;
    const connection = connectionFor(r);
    return connection && sameRepository(connection.repository, r) ? connection : undefined;
  };

  let startupStatus = await initializeStartup(context);
  context.subscriptions.push({ dispose: () => startupStatus.dispose() });

  const summaries = new RunSummaryProvider();
  const configurations = new ConfigurationProvider();
  let runRows: Node[] = [];
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const packs = new PackInventoryProvider();
  const evidence = new EvidenceProvider();
  const providers = {
    overview: new ConductorProvider(() => overviewNodes(root(), runRows, context.workspaceState.get<LocalDiscovery>(STARTUP_DISCOVERY_KEY))),
    runs: new ConductorProvider(() => runRows),
    workstation: new ConductorProvider(() => {
      const selectedRoot = root();
      const connection = connectionFor(selectedRoot);
      return [
        ...workstationNodes(selectedRoot, context.workspaceState.get<LocalDiscovery>(STARTUP_DISCOVERY_KEY)),
        ...(selectedRoot && knowledgeEnabled() ? [{
          label: 'Knowledge',
          description: connection ? 'connected · explicit read-only index' : 'optional · not connected',
          icon: 'book',
          expanded: Boolean(connection),
          tooltip: 'An optional local navigation layer. Connect or browse explicitly; no startup scan, note write, network request or provider process.',
          children: [
            { label: connection ? 'Browse related knowledge' : 'Connect / browse knowledge', description: connection ? 'on demand · repository scoped' : 'select an existing local vault folder', icon: 'book', command: { command: 'codeConductor.knowledge', title: 'Browse related knowledge' } },
            ...(connection ? [] : [{ label: 'Set up an empty vault', description: 'preview, then create notes through the Obsidian CLI', icon: 'new-folder', tooltip: 'Choose an empty folder you have opened as a vault in Obsidian. Code Conductor shows the exact notes first; nothing is written until you approve, and nothing is overwritten.', command: { command: 'codeConductor.setupKnowledgeVault', title: 'Set Up Knowledge Vault' } }]),
            ...(connection ? [{ label: 'Find knowledge by source', description: 'ADR, file, issue, pull request or run', icon: 'references', tooltip: 'List the sources the indexed notes declare, then the notes that declare the one you choose. Nothing is written or uploaded.', command: { command: 'codeConductor.knowledgeBySource', title: 'Find Knowledge by Source' } }] : []),
            ...(connection ? [{ label: 'Search note text', description: 'on demand · read-only · not retained', icon: 'search', tooltip: 'Search the text of the notes indexed for this repository. Notes are re-read and must be unchanged since indexing; nothing is written, uploaded or kept.', command: { command: 'codeConductor.searchKnowledge', title: 'Search Knowledge Note Text' } }] : []),
            ...(connection ? [{ label: 'Review knowledge', description: 'on demand · read-only checklist', icon: 'checklist', tooltip: 'List notes with no source, missing or old check dates, files changed since their check, competing active notes, broken supersession and unfinished next actions, by exact path. Nothing is edited, fetched or uploaded.', command: { command: 'codeConductor.reviewKnowledge', title: 'Review Knowledge' } }] : []),
            ...(connection ? [{ label: 'Disconnect knowledge vault', description: 'forget connection only · keep notes', icon: 'debug-disconnect', command: { command: 'codeConductor.disconnectKnowledge', title: 'Disconnect Knowledge Vault' } }] : []),
          ],
        }] : []),
      ];
    }),
    policy: new ConductorProvider(() => policyNodes(root())),
  };
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('codeConductor.overview', providers.overview),
    vscode.window.registerTreeDataProvider('codeConductor.runs', providers.runs),
    vscode.window.registerTreeDataProvider('codeConductor.workstation', providers.workstation),
    vscode.window.registerTreeDataProvider('codeConductor.policy', providers.policy),
    vscode.workspace.registerTextDocumentContentProvider(RUN_SCHEME, summaries),
    vscode.workspace.registerTextDocumentContentProvider('code-conductor-packs', packs),
    vscode.workspace.registerTextDocumentContentProvider('code-conductor-evidence', evidence),
    vscode.workspace.registerTextDocumentContentProvider('code-conductor-config', configurations),
    vscode.workspace.registerTextDocumentContentProvider(PLAN_SCHEME, new PlanReviewProvider()),
  );
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleRunRefresh = (): void => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { refreshTimer = undefined; void refreshViews(); }, 150);
  };
  let captureRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const changedRunFile = (uri: vscode.Uri): void => {
    if (/\/(manifest\.json|events\.jsonl)$/.test(uri.path)) scheduleRunRefresh();
    else if (/\/tool-output\/E-[A-Za-z0-9-]{8,80}\.(json|stdout|stderr)$/.test(uri.path) && !captureRefreshTimer) captureRefreshTimer = setTimeout(() => { captureRefreshTimer = undefined; evidence.refresh(); }, 150);
  };
  context.subscriptions.push({ dispose: () => { if (refreshTimer) clearTimeout(refreshTimer); if (captureRefreshTimer) clearTimeout(captureRefreshTimer); } });
  // VS Code delivers no events for a watcher whose base folder did not exist when it was
  // created, and on a clean machine the run store appears only with the first run. Arm the
  // watcher once the folder exists; every refresh (including task end) checks again. A first
  // run started from a terminal ends no VS Code task, so until the folder exists a cheap
  // existence check also runs every few seconds and stops as soon as the watcher is armed.
  // Nothing is created here: activation never writes to the run store.
  let runWatcherArmed = false;
  let runStorePoll: ReturnType<typeof setInterval> | undefined;
  const armRunWatcher = (): boolean => {
    if (runWatcherArmed) return true;
    try { if (!lstatSync(runsDirectory()).isDirectory()) return false; } catch { return false; }
    runWatcherArmed = true;
    if (runStorePoll) { clearInterval(runStorePoll); runStorePoll = undefined; }
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(runsDirectory(), '{*/manifest.json,*/events.jsonl,*/tool-output/*}'));
    context.subscriptions.push(watcher, watcher.onDidCreate(changedRunFile), watcher.onDidChange(changedRunFile), watcher.onDidDelete(changedRunFile));
    return true;
  };

  let runRefreshRevision = 0;
  const refreshViews = async (): Promise<void> => {
    armRunWatcher();
    const revision = ++runRefreshRevision;
    const selected = root();
    const rows = await runNodes();
    if (revision !== runRefreshRevision || selected !== root()) return;
    runRows = rows;
    if (expiryTimer) clearTimeout(expiryTimer);
    const expiries = runRows.flatMap((node) => node.nextRefreshAt === undefined ? [] : [node.nextRefreshAt]);
    expiryTimer = expiries.length ? setTimeout(() => { expiryTimer = undefined; void refreshViews(); }, Math.max(1, Math.min(...expiries) - Date.now() + 1)) : undefined;
    summaries.refresh();
    configurations.refresh();
    packs.refresh();
    evidence.refresh();
    Object.values(providers).forEach((provider) => provider.refresh());
    await vscode.commands.executeCommand('setContext', 'codeConductor.hasRuns', runRows.some(isRunRow));
    await vscode.commands.executeCommand('setContext', 'codeConductor.canReviewManagedKnowledgeUpdate', !!managedKnowledgeConnection(root()));
  };
  // Watch local Git identity and APM metadata changes outside VS Code as well.
  let apmWatchers: vscode.Disposable[] = [];
  const watchApmFiles = (): void => {
    for (const item of apmWatchers) item.dispose();
    apmWatchers = (vscode.workspace.workspaceFolders ?? []).flatMap((folder) => {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '{apm.yml,apm.lock.yaml,.apm,.apm/skills,.apm/skills/*,.git,.git/HEAD,.git/config,.git/packed-refs,.git/shallow,.git/refs/heads/**}'));
      const changed = (): void => { if (sameRepository(folder.uri.fsPath, root())) scheduleRunRefresh(); };
      return [watcher, watcher.onDidCreate(changed), watcher.onDidChange(changed), watcher.onDidDelete(changed)];
    });
  };
  watchApmFiles();
  context.subscriptions.push({ dispose: () => { for (const item of apmWatchers) item.dispose(); } });
  await refreshViews();
  if (!runWatcherArmed) runStorePoll = setInterval(() => { if (armRunWatcher()) scheduleRunRefresh(); }, RUN_STORE_POLL_MS);
  context.subscriptions.push({ dispose: () => { if (expiryTimer) clearTimeout(expiryTimer); if (runStorePoll) clearInterval(runStorePoll); } });
  taskLifecycle = new TaskLifecycle((taskRoot, outcome) => {
    taskOutcomes.set(taskRoot, outcome);
    void refreshViews();
    if (outcome === 'failed') void vscode.window.showWarningMessage('Architect Code Conductor task failed. See its terminal output for diagnostics.');
    if (outcome === 'cancelled') void vscode.window.showInformationMessage('Architect Code Conductor task was interrupted or ended without an exit status; it did not complete.');
  });
  context.subscriptions.push(
    vscode.tasks.onDidStartTask((event) => {
      const launchId: unknown = event.execution.task.definition.launchId;
      if (typeof launchId !== 'string') return;
      const taskRoot = launchedTasks.get(launchId);
      launchedTasks.delete(launchId);
      if (taskRoot) taskLifecycle?.start(launchId, taskRoot);
    }),
    vscode.tasks.onDidEndTaskProcess((event) => {
      const launchId: unknown = event.execution.task.definition.launchId;
      if (typeof launchId === 'string') taskLifecycle?.end(launchId, event.exitCode);
      const review = typeof launchId === 'string' ? pendingPlanReviews.get(launchId) : undefined;
      if (typeof launchId === 'string') pendingPlanReviews.delete(launchId);
      // Exit 0 is an applicable plan and 2 a blocked one; both were saved and are worth reviewing.
      if (review && (event.exitCode === 0 || event.exitCode === 2) && sameRepository(root(), review.root)) {
        const plan = savedPlans(review.root).find((item) => item.name === review.pack && item.action === review.action && item.savedAt >= review.since);
        if (plan) void openPlanReview(review.root, plan.digest);
      }
    }),
    vscode.tasks.onDidEndTask((event) => {
      const launchId: unknown = event.execution.task.definition.launchId;
      if (typeof launchId === 'string') taskLifecycle?.end(launchId, undefined);
    }),
    { dispose: () => { taskLifecycle = undefined; } },
  );
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.refresh', async () => {
    const r = root();
    if (r && vscode.workspace.isTrusted) {
      const discovery = discoverLocalSurfaces();
      await context.workspaceState.update(STARTUP_DISCOVERY_KEY, discovery);
      await context.workspaceState.update(STARTUP_FINGERPRINT_KEY, startupSnapshot(r).fingerprint);
    }
    startupStatus.dispose();
    startupStatus = await initializeStartup(context);
    await refreshViews();
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.selectWorkspace', async () => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) {
      // An empty picker would say nothing; say what to do and offer it.
      const choice = await vscode.window.showInformationMessage('Open a repository folder to use Architect Code Conductor.', 'Open Folder');
      if (choice === 'Open Folder') await vscode.commands.executeCommand('vscode.openFolder');
      return;
    }
    const picked = await vscode.window.showQuickPick(folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath })), { placeHolder: 'Select the repository for Architect Code Conductor', ignoreFocusOut: true });
    if (!picked) return;
    invalidateKnowledgeScope();
    selectedWorkspace = picked.description;
    await vscode.commands.executeCommand('codeConductor.refresh');
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
    // A removed folder stops being the selected repository; adding it back later must not select it silently.
    if (!vscode.workspace.workspaceFolders?.some((folder) => folder.uri.fsPath === selectedWorkspace)) selectedWorkspace = undefined;
    invalidateKnowledgeScope(); watchApmFiles(); void vscode.commands.executeCommand('codeConductor.refresh');
  }));
  // Turning the knowledge layer on or off shows or hides its rows at once; turning it off also drops any index.
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration(`${KNOWLEDGE_SETTING_SECTION}.${KNOWLEDGE_SETTING_KEY}`)) return;
    invalidateKnowledgeScope(); void refreshViews();
  }));
  /** Today's local calendar date, `YYYY-MM-DD`, for comparing human-attested check dates. */
  const localToday = (): string => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; };
  /** True, after saying how to turn it on, when the optional knowledge layer is off. */
  const knowledgeOff = async (): Promise<boolean> => {
    if (knowledgeEnabled()) return false;
    const choice = await vscode.window.showInformationMessage('Knowledge is off. It is an optional Obsidian layer; turn on "Code Conductor › Knowledge: Enabled" in your user settings to use it.', 'Open Settings');
    if (choice === 'Open Settings') await vscode.commands.executeCommand('workbench.action.openSettings', `${KNOWLEDGE_SETTING_SECTION}.${KNOWLEDGE_SETTING_KEY}`);
    return true;
  };
  /** Runs the executable approved with the plan; it is never looked up on PATH again. */
  const obsidianRunner = async (executable: string, args: readonly string[], cwd: string): Promise<CliOutcome> =>
    runIsolated(executable, args, { cwd, env: absolutePathEnvironment(), timeoutMs: 20_000, maxBytes: 64 * 1024 });
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.refreshRuns', async () => {
    // While the status item reports a configuration error, redraw it too, so it cannot outlive the fix.
    if (context.workspaceState.get<LocalDiscovery>(STARTUP_DISCOVERY_KEY)?.configurationError) { await vscode.commands.executeCommand('codeConductor.refresh'); return; }
    await refreshViews();
  }));
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => { void vscode.commands.executeCommand('codeConductor.refresh'); }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.connectKnowledge', async () => {
    if (await knowledgeOff()) return;
    const r = await requireRoot(); if (!r || !knowledgeEnabled()) return;
    if (!knowledgeAvailable()) { await vscode.window.showWarningMessage(knowledgeHostRefusal('Knowledge indexing', knowledgeHost())); return; }
    const vault = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Select existing Obsidian vault' });
    if (!vault?.[0] || vault[0].scheme !== 'file' || r !== root() || !knowledgeEnabled()) return;
    const folder = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, defaultUri: vault[0], openLabel: 'Select allowed folder inside vault' });
    if (!folder?.[0] || folder[0].scheme !== 'file' || r !== root() || !knowledgeAvailable() || !knowledgeEnabled()) return;
    try {
      const connection = validateConnection({ vault: vault[0].fsPath, folder: relative(vault[0].fsPath, folder[0].fsPath).split('\\').join('/'), repository: r });
      invalidateKnowledgeScope();
      await context.workspaceState.update(knowledgeKey(r), connection);
      await refreshViews();
      await vscode.window.showInformationMessage('Knowledge connected. Browse to index explicitly. No notes were created or uploaded.');
    } catch { await vscode.window.showWarningMessage('Knowledge connection refused. Select an existing non-symlink vault and a contained non-hidden folder.'); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.disconnectKnowledge', async () => {
    if (await knowledgeOff()) return;
    const r = await requireRoot(); if (!r || !knowledgeEnabled()) return;
    invalidateKnowledgeScope();
    await context.workspaceState.update(knowledgeKey(r), undefined);
    await refreshViews();
    await vscode.window.showInformationMessage('Knowledge disconnected. No notes were deleted.');
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.openPullRequest', async (runId: unknown, target: unknown, shown: unknown) => {
    const r = root();
    if (!r || !validRunId(runId) || (target !== 'pull' && target !== 'checks') || typeof shown !== 'string') { await vscode.window.showWarningMessage('That run is not available for the selected repository. Refresh Runs.'); return; }
    // Reading the origin runs Git in the repository, so only in a trusted workspace.
    if (!vscode.workspace.isTrusted) { await vscode.window.showWarningMessage('Trust this workspace to open its pull request links; nothing was opened.'); return; }
    if (currentRunScope(storedManifest(runId), r) !== 'actionable') { await vscode.window.showWarningMessage('That run is not available for the selected repository. Refresh Runs.'); return; }
    const pullRequest = recordedPullRequest(storedJournal(runId), runId);
    if (!pullRequest || pullRequest.url !== shown) { await vscode.window.showWarningMessage('The run\'s pull request record changed since Runs was drawn. Refresh Runs; nothing was opened.'); return; }
    // The origin must be the selected folder's own: Git would otherwise answer for an enclosing checkout.
    let topLevel: string | undefined;
    try { topLevel = resolveRepositoryRoot(r); } catch { topLevel = undefined; }
    if (!sameRepository(topLevel, r) || !pullRequestInOrigin(pullRequest, githubOriginRepository(r))) { await vscode.window.showWarningMessage('The recorded pull request is not in the selected repository\'s GitHub origin. Nothing was opened.'); return; }
    await vscode.env.openExternal(vscode.Uri.parse(target === 'checks' ? pullRequest.checksUrl : pullRequest.url));
  }));
  let knowledgeSetupRunning = false;
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.setupKnowledgeVault', async () => {
    if (await knowledgeOff()) return;
    // One setup at a time: two could otherwise both find the vault empty and race each other's writes.
    if (knowledgeSetupRunning) { await vscode.window.showInformationMessage('Knowledge setup is already open.'); return; }
    knowledgeSetupRunning = true;
    try { await setupKnowledgeVault(); } finally { knowledgeSetupRunning = false; }
  }));
  const setupKnowledgeVault = async (): Promise<void> => {
    const r = await requireRoot(); if (!r || !knowledgeEnabled()) return;
    if (!knowledgeAvailable()) { await vscode.window.showWarningMessage(knowledgeHostRefusal('Setting up a knowledge vault', knowledgeHost())); return; }
    const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Select empty Obsidian vault' });
    if (!picked?.[0] || picked[0].scheme !== 'file' || r !== root() || !knowledgeAvailable() || !knowledgeEnabled()) return;
    let plan: ReturnType<typeof planKnowledgeLayer>;
    // The executable is found once, here, shown in the preview, bound to the approval and used for every call.
    const workspaceFolders = (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === 'file').map((folder) => folder.uri.fsPath);
    try { plan = planKnowledgeLayer(picked[0].fsPath, r, resolveExecutable('obsidian').path, workspaceFolders); } catch (error) {
      await vscode.window.showWarningMessage(`${error instanceof Error ? error.message : 'This folder cannot hold the knowledge layer.'} Nothing was written.`); return;
    }
    const preview = await vscode.workspace.openTextDocument({ language: 'markdown', content: layerPreview(plan) });
    await vscode.window.showTextDocument(preview, { preview: true });
    if (!knowledgeEnabled() || r !== root()) return;
    const approve = `Create ${plan.notes.length} notes`;
    const choice = await vscode.window.showWarningMessage(`Create ${plan.notes.length} notes in the Obsidian vault "${plan.vaultName}"?`, { modal: true, detail: `The preview shows every note in full (plan ${plan.digest.slice(0, 12)}). Start Obsidian first, with its command line interface turned on: Code Conductor ends each CLI command's process group, which could close an Obsidian the CLI started. Nothing is overwritten, installed or sent to a provider.` }, approve);
    if (choice !== approve || r !== root() || !knowledgeAvailable() || !knowledgeEnabled()) { await vscode.window.showInformationMessage('Knowledge setup cancelled. Nothing was written.'); return; }
    const stillAllowed = () => knowledgeEnabled() && r === root() && knowledgeAvailable();
    const result = await applyKnowledgeLayer(plan, obsidianRunner, stillAllowed);
    if (result.problem) {
      const unverified = result.unverified ? ` ${result.unverified} exists but was not verified as previewed: inspect it in Obsidian.` : '';
      await vscode.window.showWarningMessage(`${result.problem} Created and verified: ${result.created.length ? result.created.join(', ') : 'nothing'}.${unverified} Code Conductor asked Obsidian to overwrite and delete nothing.`); return;
    }
    if (!stillAllowed() || !vaultUnchanged(plan)) { await vscode.window.showWarningMessage(`Created ${result.created.length} notes in "${plan.vaultName}", but knowledge was turned off, the workspace changed or the vault folder was replaced, so the vault was not connected.`); return; }
    try {
      const connection = validateConnection({ vault: plan.vault, folder: plan.folder, repository: r });
      invalidateKnowledgeScope();
      await context.workspaceState.update(knowledgeKey(r), connection);
    } catch (error) {
      await refreshViews();
      await vscode.window.showWarningMessage(`Created ${result.created.length} notes in "${plan.vaultName}", but the vault could not be connected: ${error instanceof Error ? error.message : 'the connection was refused'} Use Connect Knowledge Vault after fixing it.`); return;
    }
    await refreshViews();
    await vscode.window.showInformationMessage(`Created ${result.created.length} notes in "${plan.vaultName}" and connected the vault for this repository. Browse Knowledge to see them.`);
  };
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.searchKnowledge', async () => {
    if (await knowledgeOff()) return;
    const r = await requireRoot(); if (!r || !knowledgeEnabled()) return;
    if (!knowledgeAvailable()) { await vscode.window.showWarningMessage(knowledgeHostRefusal('Knowledge search', knowledgeHost())); return; }
    const connection = connectionFor(r);
    if (!connection) { await vscode.commands.executeCommand('codeConductor.connectKnowledge'); return; }
    if (!sameRepository(connection.repository, r)) return;
    const query = await vscode.window.showInputBox({
      prompt: 'Search the text of this repository\'s indexed knowledge notes (local, read-only)',
      validateInput: (value) => value.trim().length >= 2 && value.trim().length <= 100 ? undefined : 'Enter 2 to 100 characters.',
    });
    const unchanged = (): boolean => knowledgeEnabled() && r === root() && knowledgeAvailable() && JSON.stringify(connectionFor(r)) === JSON.stringify(connection);
    if (query === undefined || !unchanged()) return;
    try {
      const index = indexVault(connection, knowledgeCache);
      const result = searchKnowledgeText(connection, index, query);
      const skipped = result.skipped ? ` ${result.skipped} changed or unreadable notes were skipped.` : '';
      if (!result.matches.length) { await vscode.window.showInformationMessage(`${NOT_ESTABLISHED} No indexed note contains that text.${skipped}`); return; }
      const cited = { label: 'Show cited results', description: 'every match with its sources, receipt and same-topic notes', detail: 'Opens an unsaved document; nothing is fetched, written or uploaded.', cited: true as const };
      const picked = await vscode.window.showQuickPick([...result.matches.map((match) => ({
        label: printable(match.note.title, 100, false),
        description: `${match.note.kind} · ${match.note.sources.map((source) => source.state).join(', ') || 'no verified source'}${receiptSummary(match.note)}`,
        detail: printable(match.excerpt, 200, false) || 'Title match',
        match,
      })), cited], { placeHolder: `${result.matches.length} notes${result.limited ? ' (limited)' : ''}.${skipped} Search is navigation; it grants no execution authority.`, matchOnDetail: true });
      if (!picked || !unchanged()) return;
      if ('cited' in picked) {
        const report = citedResults(index, result.matches.map((match) => match.note), query, localToday(), result.limited || result.skipped > 0);
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'markdown', content: report.markdown }), { preview: true });
        return;
      }
      await showVerified(resolveKnowledgeNote(connection, picked.match.note, knowledgeCache), picked.match.note.sha256, unchanged);
    } catch { await vscode.window.showWarningMessage('Knowledge search is unavailable or a note changed. Refresh knowledge and search again. No note was changed or uploaded.'); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.reviewKnowledge', async () => {
    const scope = await knowledgeScope(); if (!scope) return;
    const { r, connection } = scope;
    try {
      const index = indexVault(connection, knowledgeCache);
      if (!knowledgeEnabled() || r !== root() || JSON.stringify(connectionFor(r)) !== JSON.stringify(connection)) { await vscode.window.showInformationMessage('Knowledge was turned off, disconnected or the workspace changed during the review, so no report was shown. Nothing was edited.'); return; }
      const today = localToday();
      const review = reviewKnowledge(index, today);
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'markdown', content: knowledgeReviewReport(review, today) }), { preview: true });
      const count = (priority: string) => review.findings.filter((finding) => finding.priority === priority).length;
      await vscode.window.showInformationMessage(`Knowledge review of ${review.noteCount} notes: ${count('high')} high, ${count('medium')} medium, ${count('low')} low. The checklist is open in an unsaved document; nothing was edited, fetched or sent.`);
    } catch { await vscode.window.showWarningMessage('Knowledge review is unavailable. Refresh knowledge and try again. No note was changed or uploaded.'); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.updateManagedKnowledge', async () => {
    if (await knowledgeOff()) return;
    if (!knowledgeAvailable()) { await vscode.window.showWarningMessage(`${knowledgeHostRefusal('A managed note update', knowledgeHost())} Nothing was written.`); return; }
    const r = root();
    const connection = managedKnowledgeConnection(r);
    if (!connection) { await vscode.window.showWarningMessage('Select a repository and connect its knowledge vault first. Nothing was written.'); return; }
    const withExclusiveWriter = managedKnowledgeWriter();
    if (!withExclusiveWriter) { await vscode.window.showWarningMessage('This host cannot exclude changes from other editors or sync clients, or verify that file metadata will be preserved. Nothing was written.'); return; }
    const draft = vscode.window.activeTextEditor?.document;
    if (draft?.uri.scheme !== 'untitled' || draft.languageId !== 'plaintext') {
      await vscode.window.showInformationMessage('Open an untitled Plain Text editor with the replacement block body, then run this command. Nothing was written.'); return;
    }
    if (draft.offsetAt(draft.lineAt(draft.lineCount - 1).range.end) > KNOWLEDGE_SOURCE_BYTES) {
      await vscode.window.showWarningMessage('The replacement exceeds the 64 KiB knowledge note limit. Nothing was written.'); return;
    }
    const replacement = draft.getText();
    const revision = knowledgeScopeRevision;
    const scope = JSON.stringify(connection);
    const currentConnection = (): VaultConnection | undefined => {
      if (revision !== knowledgeScopeRevision || r !== root()) return undefined;
      const current = managedKnowledgeConnection(r);
      return JSON.stringify(current) === scope ? current : undefined;
    };
    let result: Awaited<ReturnType<typeof reviewManagedKnowledgeUpdate>>;
    try {
      const notes = indexVault(connection, knowledgeCache).notes;
      if (!notes.length) { await vscode.window.showInformationMessage('No indexed note is available for a managed block update. Nothing was written.'); return; }
      const picked = await vscode.window.showQuickPick(notes.map((note) => ({ label: note.path, description: printable(note.title, 100, false), note })), {
        placeHolder: 'Select one indexed note with an enrolled managed block',
      });
      if (!picked) return;
      result = await reviewManagedKnowledgeUpdate({
        currentConnection,
        withExclusiveWriter,
        previewAndConfirm: async (preview) => {
          const path = JSON.stringify(preview.absolutePath).replace(/[\u202a-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16)}`);
          const content = `Note: ${path}\nSHA-256: ${preview.digest}\n\n${preview.diff}`;
          const document = await vscode.workspace.openTextDocument({ language: 'plaintext', content });
          const previewUsable = () => !!currentConnection() && !document.isClosed && document.getText() === content;
          if (!previewUsable()) return undefined;
          await vscode.window.showTextDocument(document, { preview: true });
          if (!previewUsable()) return undefined;
          const approve = 'Update managed block';
          const choice = await vscode.window.showWarningMessage('Apply the previewed managed block update?', { modal: true, detail: `Note: ${path}\nSHA-256: ${preview.digest}\nOnly the managed block will change.` }, approve);
          return choice === approve && previewUsable() ? preview.digest : undefined;
        },
      }, picked.note, replacement);
    } catch (error) {
      await vscode.window.showWarningMessage(`Managed note update stopped: ${error instanceof Error ? error.message : 'the update could not be verified.'}`);
      return;
    }
    if (result === 'updated') { knowledgeCache.clear(); await vscode.window.showInformationMessage('The managed block was updated and verified.'); return; }
    await vscode.window.showInformationMessage(result === 'declined' ? 'Managed note update cancelled. Nothing was written.' : 'The managed block already matches the replacement. Nothing was written.');
  }));
  /** A short receipt label for a picker: status and human-attested check date. */
  const receiptSummary = (note: KnowledgeNote): string => note.receipt ? ` · ${note.receipt.status}${note.receipt.checked ? ` ${note.receipt.checked} (attested)` : ''}` : '';
  /** What a source's state means, in plain words; a state is never semantic verification. */
  const sourceStateText = (source: Pick<KnowledgeSource, 'kind' | 'state'>): string => source.state === 'locally_matched' ? 'the local file matches the SHA-256 the note recorded'
    : source.state === 'stale' ? 'the file changed since the note recorded it'
      : source.state === 'broken' ? 'missing, blocked or unreadable'
        : source.kind === 'run' ? 'a run reference; it is not readiness evidence'
          : source.kind === 'pack' ? 'a pack reference; not an install, audit or runtime claim'
          : source.kind === 'file' ? 'not checked here; the scan read budget was reached' : 'not verified here; GitHub owns its state';
  const sourceLabel = (source: Pick<KnowledgeSource, 'kind' | 'path' | 'id'>): string => printable(source.kind === 'file' ? source.path ?? '' : source.id ?? '', 120, false);
  /** Open a checked note or source in the editor, and show it only when the editor holds the bytes that were checked. */
  const showVerified = async (path: string, sha256: string, unchanged: () => boolean): Promise<void> => {
    if (!unchanged()) return;
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    if (!unchanged()) return;
    if (document.isDirty) {
      // The person's own unsaved edits are already open in this tab; reveal it and say what they are looking at.
      await vscode.window.showTextDocument(document, { preview: true });
      await vscode.window.showInformationMessage('This file has unsaved edits in the editor, so what is shown is not the checked version on disk. No note was changed or uploaded.');
      return;
    }
    if (!openedTextMatches(path, sha256, document.getText())) {
      await vscode.window.showWarningMessage('The file changed while it was being opened, so it was not shown. Refresh knowledge and choose it again. No note was changed or uploaded.');
      return;
    }
    await vscode.window.showTextDocument(document, { preview: true });
  };
  /** Open one declared source of a note through a fixed native destination, after a fresh click-time check. */
  const openKnowledgeSource = async (r: string, connection: VaultConnection, note: KnowledgeNote, unchanged: () => boolean): Promise<void> => {
    const picked = await vscode.window.showQuickPick(note.sources.map((source, index) => ({
      label: sourceLabel(source), description: `${source.kind} · ${source.state}`, detail: sourceStateText(source), index,
    })), { placeHolder: 'Open a declared source with a fixed native action. Source status is not semantic verification.' });
    if (!picked || !unchanged()) return;
    const target = resolveKnowledgeSource(connection, note, picked.index, knowledgeCache);
    if (!unchanged()) return;
    if (target.type === 'file') {
      await showVerified(target.path, target.sha256, unchanged);
    } else if (target.type === 'github') {
      await vscode.env.openExternal(vscode.Uri.parse(target.url));
    } else if (target.type === 'pack') {
      const inspect = await vscode.window.showInformationMessage(`The note declares the pack ${printable(target.reference, 200, false)}. A pack reference is navigation only: it does not show that the pack is installed, audited or allowed to run.`, 'Inspect packs');
      if (inspect && unchanged()) await vscode.commands.executeCommand('codeConductor.inspectPacks');
    } else if (validRunId(target.id) && currentRunScope(storedManifest(target.id), r) !== 'hidden') {
      await openRunSummary(target.id);
    } else {
      await vscode.window.showInformationMessage('No run with that identifier is recorded for this repository. The note\'s reference is unverified.');
    }
  };
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.knowledge', async (runId: unknown, selector?: unknown) => {
    if (await knowledgeOff()) return;
    // Refuse an unsupported host before offering repository selection, and again after it.
    if (!knowledgeAvailable()) { await vscode.window.showWarningMessage(knowledgeHostRefusal('Knowledge indexing', knowledgeHost())); return; }
    const r = await requireRoot(); if (!r || !knowledgeEnabled()) return;
    if (!knowledgeAvailable()) { await vscode.window.showWarningMessage(knowledgeHostRefusal('Knowledge indexing', knowledgeHost())); return; }
    const isAssignment = !!selector && typeof selector === 'object' && 'assignmentId' in selector;
    const assignmentId = isAssignment ? selector.assignmentId : undefined;
    const sourceKey = isAssignment ? undefined : selector;
    const requestedSpecialist = (): string | undefined => {
      if (!validRunId(runId) || typeof assignmentId !== 'string' || assignmentId.length > 128) return undefined;
      const run = storedManifest(runId);
      if (currentRunScope(run, r) !== 'actionable') return undefined;
      return run?.assignments.find((assignment) => assignment.id === assignmentId)?.manualSpecialist?.id;
    };
    const specialist = isAssignment ? requestedSpecialist() : undefined;
    if (isAssignment && !specialist) return;
    const connection = connectionFor(r);
    if (!connection) { await vscode.commands.executeCommand('codeConductor.connectKnowledge'); return; }
    if (!sameRepository(connection.repository, r)) return;
    if (runId !== undefined && (!validRunId(runId) || currentRunScope(storedManifest(runId), r) !== 'actionable')) return;
    if (sourceKey !== undefined && (typeof sourceKey !== 'string' || sourceKey.length > 600 || /[\u0000-\u001f\u007f]/.test(sourceKey))) return;
    try {
      const index = indexVault(connection, knowledgeCache);
      const notes = specialist ? notesForAgent(index, specialist) : typeof sourceKey === 'string' ? notesForSource(index, sourceKey)
        : runId === undefined ? index.notes : index.notes.filter((note) => note.sources.some((source) => source.kind === 'run' && source.id === runId));
      // Name up to two distinct reasons, so a note excluded by its format says which rule it breaks.
      const reasons = [...new Set(index.diagnostics)].slice(0, 2).map((reason) => printable(reason, 300, false)).join(' ');
      if (!notes.length) { await vscode.window.showInformationMessage(`No matching knowledge notes. ${index.limited ? 'Scan limit reached; narrow the folder.' : 'Only valid metadata for the selected repository is indexed.'} ${index.diagnostics.length} excluded/unavailable items${reasons ? `: ${reasons}` : '.'}`); return; }
      const selected = await vscode.window.showQuickPick(notes.map((note) => ({ label: printable(note.title, 100, false), description: `${note.kind} · ${note.sources.map((source) => source.state).join(', ') || 'no verified source'}${receiptSummary(note)}`, detail: `${note.id}: ${note.edges.map((edge) => `${edge.kind} ${edge.target} (source ${edge.state})`).join('; ') || 'No declared edges'}`, note })), { placeHolder: `Local knowledge: ${notes.length} notes; ${index.diagnostics.length} excluded/unavailable items${index.limited ? ' · scan limited' : ''}`, matchOnDetail: true });
      if (!selected || !knowledgeEnabled()) return;
      const relations = relatedKnowledgeNotes(index, selected.note);
      const action = await vscode.window.showQuickPick(['Open in editor', 'Open in Obsidian', ...(relations.length ? ['Browse related notes'] : []), ...(selected.note.sources.length ? ['Open a source'] : [])], { placeHolder: 'Knowledge is navigation; it grants no execution authority.' });
      const unchanged = (): boolean => knowledgeEnabled() && r === root() && knowledgeAvailable() &&
        JSON.stringify(connectionFor(r)) === JSON.stringify(connection) && (!specialist || requestedSpecialist() === specialist);
      if (!action || !unchanged()) return;
      if (action === 'Open a source') { await openKnowledgeSource(r, connection, selected.note, unchanged); return; }
      let selectedRelation: KnowledgeRelation | undefined;
      let destination: string | undefined = action;
      if (action === 'Browse related notes') {
        const relation = await vscode.window.showQuickPick(relations.map((item) => ({
          label: printable((item.direction === 'outgoing' ? item.target : item.source).title, 100, false),
          description: `${item.direction} · ${item.kind} · source ${item.sourceState}`,
          detail: `${(item.direction === 'outgoing' ? item.target : item.source).id} · ${(item.direction === 'outgoing' ? item.target : item.source).kind}`,
          relation: item,
        })), { placeHolder: 'Declared links and backlinks; source status is not semantic verification.' });
        if (!relation || !knowledgeEnabled()) return;
        selectedRelation = relation.relation;
        destination = await vscode.window.showQuickPick(['Open in editor', 'Open in Obsidian'], { placeHolder: 'Open the related note using a fixed native action.' });
      }
      if ((destination !== 'Open in editor' && destination !== 'Open in Obsidian') || !unchanged()) return;
      const path = selectedRelation
        ? resolveKnowledgeRelation(connection, selectedRelation, knowledgeCache)
        : resolveKnowledgeNote(connection, selected.note, knowledgeCache);
      if (destination === 'Open in Obsidian') {
        try { if (await vscode.env.openExternal(vscode.Uri.parse(obsidianOpenUri(path)))) return; }
        catch { /* Unsupported URI characters or absent client fall back to the editor. */ }
      }
      const expected = selectedRelation ? (selectedRelation.direction === 'outgoing' ? selectedRelation.target : selectedRelation.source).sha256 : selected.note.sha256;
      await showVerified(path, expected, unchanged);
    } catch { await vscode.window.showWarningMessage('The selected knowledge note or relationship is unavailable or changed. Refresh knowledge and choose it again. No note was changed or uploaded.'); }
  }));
  /** Shared entry checks for the source-to-note commands; returns the scope when knowledge may be indexed here. */
  const knowledgeScope = async (): Promise<{ r: string; connection: VaultConnection } | undefined> => {
    if (await knowledgeOff()) return undefined;
    const unsupported = async (): Promise<undefined> => { await vscode.window.showWarningMessage(knowledgeHostRefusal('Knowledge indexing', knowledgeHost())); return undefined; };
    // Refuse an unsupported host before offering repository selection, and again after it.
    if (!knowledgeAvailable()) return unsupported();
    const r = await requireRoot(); if (!r || !knowledgeEnabled()) return undefined;
    if (!knowledgeAvailable()) { await vscode.window.showWarningMessage(knowledgeHostRefusal('Knowledge indexing', knowledgeHost())); return undefined; }
    const connection = connectionFor(r);
    if (!connection) { await vscode.commands.executeCommand('codeConductor.connectKnowledge'); return undefined; }
    return sameRepository(connection.repository, r) ? { r, connection } : undefined;
  };
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.knowledgeBySource', async () => {
    const scope = await knowledgeScope(); if (!scope) return;
    const { r, connection } = scope;
    try {
      const sources = knowledgeSources(indexVault(connection, knowledgeCache));
      if (!sources.length) { await vscode.window.showInformationMessage('No indexed note declares a source.'); return; }
      const picked = await vscode.window.showQuickPick(sources.map((entry) => ({
        label: sourceLabel(entry.source), description: `${entry.source.kind} · ${entry.states.join(', ')} · ${entry.notes.length} note(s)`, detail: entry.states.map((state) => sourceStateText({ kind: entry.source.kind, state })).join('; '), entry,
      })), { placeHolder: 'Choose a source to list the notes that declare it. Notes are navigation; they grant no execution authority.', matchOnDescription: true });
      if (!picked || !knowledgeEnabled() || r !== root() || JSON.stringify(connectionFor(r)) !== JSON.stringify(connection)) return;
      await vscode.commands.executeCommand('codeConductor.knowledge', undefined, picked.entry.key);
    } catch { await vscode.window.showWarningMessage('Knowledge is unavailable or changed. Refresh knowledge and try again. No note was changed or uploaded.'); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.knowledgeForActiveFile', async () => {
    const scope = await knowledgeScope(); if (!scope) return;
    const { r } = scope;
    const uri = vscode.window.activeTextEditor?.document.uri;
    let path: string | undefined;
    try {
      if (uri?.scheme === 'file') {
        const offset = relative(realpathSync.native(r), realpathSync.native(uri.fsPath));
        if (offset && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)) path = offset.split(sep).join('/');
      }
    } catch { path = undefined; }
    if (!path) { await vscode.window.showInformationMessage('Open a file from the selected repository first; knowledge is found by the repository file a note declares.'); return; }
    if (!declarablePath(path)) { await vscode.window.showInformationMessage('This file path is too long or contains control characters, so notes cannot declare it. No note was changed or uploaded.'); return; }
    await vscode.commands.executeCommand('codeConductor.knowledge', undefined, knowledgeSourceKey({ kind: 'file', path }));
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.inspectPacks', async () => {
    const r = await requireRoot(); if (!r) return;
    const uri = vscode.Uri.from({ scheme: 'code-conductor-packs', path: '/inventory.txt', query: r });
    const document = await vscode.workspace.openTextDocument(uri);
    packs.refresh();
    // Regenerate a new snapshot on each request; never claim an old audit or live state.
    await vscode.window.showTextDocument(document, { preview: true });
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.discoverPacks', async () => {
    const r = root();
    if (!r) {
      await vscode.window.showWarningMessage('Select an open repository before discovering the APM catalog. Use Architect Code Conductor: Select Repository, then run discovery explicitly.');
      return;
    }
    if (!vscode.workspace.isTrusted) {
      await vscode.window.showWarningMessage('APM catalog discovery requires a trusted workspace. No catalog request was made.');
      return;
    }
    await runCli(context, r, ['apm-catalog', '--repo', r], 'Architect Code Conductor APM Catalog Discovery');
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.validatePackSelection', async () => {
    const r = root();
    if (!r) {
      await vscode.window.showWarningMessage('Select an open repository before validating an APM catalog selection. Use Architect Code Conductor: Select Repository, then retry.');
      return;
    }
    if (!vscode.workspace.isTrusted) {
      await vscode.window.showWarningMessage('APM catalog selection validation requires a trusted workspace. No catalog request was made.');
      return;
    }
    const selection = await vscode.window.showInputBox({
      title: 'Validate APM Catalog Selection',
      prompt: 'Paste one compound version ID from the visible catalog output. The CLI refetches canonical membership; this does not install the pack.',
      placeHolder: 'hybridcloudworks/proj-agentpacks/<pack>@<version>#<40-character-commit>',
      ignoreFocusOut: true,
      validateInput: (value) => isCatalogVersionId(value) ? undefined : 'Enter a compound ID copied from catalog output.',
    });
    if (!selection) return;
    if (!isCatalogVersionId(selection)) {
      await vscode.window.showWarningMessage('Catalog selection is not a valid compound version ID. Copy one ID from the catalog output; no request was made.');
      return;
    }
    if (!sameRepository(root(), r) || !vscode.workspace.isTrusted) {
      await vscode.window.showWarningMessage('Repository selection or workspace trust changed. Start catalog selection validation again.');
      return;
    }
    await runCli(context, r, ['apm-catalog', '--repo', r, '--select', selection], 'Architect Code Conductor APM Catalog Selection Validation');
    // Optional knowledge backlink (#248) for the selected entry; offered only with knowledge on and a supported host.
    const link = packKnowledgeLink(catalogSelectionReference(selection), knowledgeHost());
    if (!link) return;
    const open = await vscode.window.showInformationMessage('Notes can declare this catalog entry by its package reference. Listing them is navigation only: it does not depend on the validation result and does not install, audit or trust the pack.', 'Related knowledge');
    if (open && sameRepository(root(), r)) await vscode.commands.executeCommand('codeConductor.knowledge', undefined, link.key);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.inspectOrchestrator', async () => {
    const r = await requireRoot(); if (!r) return;
    try {
      const stored = await context.secrets.get(interviewStorageKey(r));
      if (root() !== r) return;
      let interview: unknown;
      if (stored !== undefined) {
        try { interview = JSON.parse(stored) as unknown; }
        catch { interview = null; }
      }
      const content = orchestratorStatusText(r, packInventory(r), interview);
      const document = await vscode.workspace.openTextDocument({ content, language: 'plaintext' });
      if (root() !== r) return;
      await vscode.window.showTextDocument(document, { preview: true });
    } catch {
      await vscode.window.showWarningMessage('Orchestrator status is unavailable for the current repository. No project files were changed.');
    }
  }));
  let interviewOpen = false;
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.setupOrchestrator', async () => {
    const r = root();
    if (!r) { await vscode.window.showWarningMessage('Select an open repository for orchestrator setup.'); return; }
    if (!vscode.workspace.isTrusted) { await vscode.window.showWarningMessage('Orchestrator setup requires a trusted workspace.'); return; }
    if (interviewOpen) { await vscode.window.showInformationMessage('Orchestrator setup is already open.'); return; }
    interviewOpen = true;
    try { await runInterview(context, r, () => vscode.workspace.isTrusted && root() === r); }
    catch { await vscode.window.showWarningMessage('Orchestrator setup could not complete. Saved answers were not replaced by an invalid draft. Reopen setup to retry.'); }
    finally { interviewOpen = false; }
  }));
  // The palette offers what the rows hide, so the pack commands check the same cached discovery and refuse before any terminal opens.
  const apmMissing = async (): Promise<boolean> => {
    if (context.workspaceState.get<LocalDiscovery>(STARTUP_DISCOVERY_KEY)?.commands.apm === true) return false;
    await vscode.window.showWarningMessage(`The APM CLI was not discovered. Install APM ${SUPPORTED_APM_VERSION}, then run Refresh Local Discovery. No APM process was started.`);
    return true;
  };
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.previewPacks', async () => {
    const r = await requireRoot(); if (!r) return;
    if (!vscode.workspace.isTrusted || !packHostSupported() || process.platform !== 'linux') { await vscode.window.showWarningMessage(`Pack preview requires a trusted local Linux or WSL workspace, APM ${SUPPORTED_APM_VERSION} and bubblewrap.`); return; }
    if (await apmMissing()) return;
    const selected = await vscode.window.showQuickPick([
      { label: 'TypeScript distinguished engineer', pack: 'typescript-distinguished-engineer-pack', description: `Reviewed mirror · ${REVIEWED_PACK_PINS['typescript-distinguished-engineer-pack'].slice(0, 12)} · Codex projections` },
      { label: 'GitHub expert engineer', pack: 'github-expert-engineer-pack', description: `Reviewed mirror · ${REVIEWED_PACK_PINS['github-expert-engineer-pack'].slice(0, 12)} · Codex projections` },
    ], { canPickMany: true, title: 'Preview public pack downloads; repository files stay unchanged', ignoreFocusOut: true });
    if (!selected?.length || !sameRepository(root(), r) || !vscode.workspace.isTrusted || !packHostSupported()) return;
    await runCli(context, r, ['apm-preview', '--repo', r, '--packs', selected.map((item) => item.pack).join(',')], 'Architect Code Conductor Pack Projection Preview');
  }));
  const packInstallHost = (): string | undefined => !vscode.workspace.isTrusted || !packHostSupported() || process.platform !== 'linux' ? undefined : root();
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.planPackInstall', async () => {
    const r = packInstallHost();
    if (!r) { await vscode.window.showWarningMessage(`Planning a pack install requires a trusted local Linux or WSL workspace, APM ${SUPPORTED_APM_VERSION} and bubblewrap.`); return; }
    if (await apmMissing()) return;
    const options = packPlanChoices(r);
    if ('refusal' in options) { await vscode.window.showWarningMessage(`Cannot plan a pack change for this repository: ${printable(options.refusal, 300, false)} No repository files were changed.`); return; }
    const browse = { label: 'Suggested packs…', description: 'Optional: match local filenames against the public pack presets', browse: true };
    const picked = await vscode.window.showQuickPick<PackPlanChoice | typeof browse>([...options.choices, browse],
      { title: 'Plan adding, updating or removing one reviewed pack; repository files stay unchanged', ignoreFocusOut: true });
    const inScope = () => sameRepository(packInstallHost(), r)
      && context.workspaceState.get<LocalDiscovery>(STARTUP_DISCOVERY_KEY)?.commands.apm === true;
    if (!picked || !inScope()) return;
    const choice = 'browse' in picked ? await chooseSuggestedPack(r, inScope) : picked;
    if (!choice || !inScope()) return;
    const since = new Date().toISOString();
    await runCli(context, r, ['apm-install', '--plan', ...(choice.action === 'add' ? [] : [`--${choice.action}`]), '--pack', choice.pack, '--repo', r], 'Architect Code Conductor Pack Install Plan', (launchId) => pendingPlanReviews.set(launchId, { root: r, pack: choice.pack, action: choice.action, since }));
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.applyPackInstall', async () => {
    const r = packInstallHost();
    if (!r) { await vscode.window.showWarningMessage(`Applying a pack install requires a trusted local Linux or WSL workspace, APM ${SUPPORTED_APM_VERSION} and bubblewrap.`); return; }
    if (await apmMissing()) return;
    const plans = savedPlans(r);
    if (!plans.length) { await vscode.window.showInformationMessage('No saved plan for this repository. Run Plan pack install first.'); return; }
    const picked = await vscode.window.showQuickPick(plans.map((plan) => ({
      label: `${plan.blocked || plan.outdated ? '$(warning) ' : ''}${ACTION_VERB[plan.action]} ${printable(plan.name, 80, false)}`,
      description: plan.blocked ? `blocked · ${plan.blocked} conflict(s)` : plan.outdated ? 'outdated · APM files changed since it was planned' : `${plan.counts.add} add · ${plan.counts.replace} replace · ${plan.counts.remove} remove`,
      detail: `Plan ${plan.digest.slice(0, 16)}… computed ${plan.savedAt}`,
      plan,
    })), { title: 'Choose a saved plan to review and apply', ignoreFocusOut: true });
    if (!picked || !sameRepository(root(), r)) return;
    const { plan } = picked;
    await openPlanReview(r, plan.digest);
    // The review shown must be this plan: if the saved file changed or went away after the picker, stop here.
    const shown = readSavedPlan(plan.digest);
    if (!shown || shown.plan.repository !== plan.repository) { await vscode.window.showWarningMessage('This saved plan changed or was removed after you chose it, so its review cannot be shown. Plan again.'); return; }
    const pack = isReviewedPack(plan.name) ? plan.name : undefined;
    if (plan.blocked || !pack) { await vscode.window.showWarningMessage(plan.blocked ? 'This plan is blocked by conflicting files and cannot be applied. Resolve them, then plan again.' : 'This plan is not for a reviewed pack and cannot be applied.'); return; }
    if (plan.outdated) { await vscode.window.showWarningMessage('This plan is outdated: apm.yml, apm.lock.yaml or .gitignore changed since it was computed (for example, it was already applied), so applying would be refused. Plan again; nothing was written.'); return; }
    const choice = await vscode.window.showWarningMessage(`Apply plan ${plan.digest.slice(0, 12)}: ${ACTION_VERB[plan.action].toLowerCase()} ${pack}?`, {
      modal: true,
      detail: 'A terminal opens. Architect Code Conductor recomputes the plan with APM, refuses if it no longer matches this digest, and asks you there to type a confirmation code. Nothing is written before you approve in that terminal; continuing here is not approval.',
    }, 'Continue in terminal');
    if (choice !== 'Continue in terminal' || !sameRepository(root(), r) || !packInstallHost()) return;
    await runCli(context, r, ['apm-install', '--apply', plan.digest, ...(plan.action === 'add' ? [] : [`--${plan.action}`]), '--pack', pack, '--repo', r], 'Architect Code Conductor Pack Install Apply', undefined, true);
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.auditPacks', async () => {
    // Restricted Mode is refused by requireRoot/runCli with the trust message; the host check comes first so a remote is refused before any repository prompt.
    if (!packHostSupported()) { await vscode.window.showWarningMessage('Pack audit requires a trusted local or WSL workspace; this remote host is not supported. No APM process was started.'); return; }
    const r = await requireRoot(); if (!r) return;
    // Restricted Mode keeps its trust message; runCli refuses it before a terminal opens.
    if (vscode.workspace.isTrusted && await apmMissing()) return;
    await runCli(context, r, ['apm-audit', '.'], 'Architect Code Conductor APM Audit');
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.doctor', async () => { const r = await requireRoot(); if (r) await runCli(context, r, ['doctor', '.'], 'Architect Code Conductor Doctor'); }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.validate', async () => { const r = await requireRoot(); if (r) await runCli(context, r, ['workspace-validate', '.'], 'Architect Code Conductor Validate'); }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.plan', async () => {
    const r = await requireRoot(); if (!r) return; const objective = (await vscode.window.showInputBox({ prompt: 'What should the run do? One sentence; name the files.', placeHolder: 'Add a test for subtract() in math.test.js; do not change math.js', ignoreFocusOut: true, validateInput: (value) => value.trim() ? undefined : 'Describe the task in words; spaces alone are not a task.' }))?.trim(); if (!objective) return;
    const risk = await vscode.window.showQuickPick([
      { label: 'R1', description: 'normal change: builder, reviewer, gates' },
      { label: 'R0', description: 'trivial: builder and gates' },
      { label: 'R2', description: 'important: builder, different-provider challenger, gates, GitHub review' },
      { label: 'R3', description: 'high impact: research, spec, build, challenge, security, gates, GitHub, finalizer, human approval' },
      { label: 'R4', description: 'destructive or production: R3 plus approval before any side effect' },
    ], { placeHolder: 'Risk class' }); if (!risk) return;
    if (r !== root()) { await vscode.window.showWarningMessage('Repository selection changed. Start planning again for the selected repository.'); return; }
    // A run without --execute only plans: it records the plan in the private run store, so it
    // appears in Runs with its assignments and next actions. Nothing is executed and the
    // repository is not changed.
    await runCli(context, r, ['run', '--repo', '.', '--risk', risk.label, '--objective', objective], 'Architect Code Conductor Plan');
    await refreshViews();
  }));
  // Re-plan (#252): a dry `ccon run` from a run's recorded objective, reviewed first. It plans only, like Plan a Task.
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.replanRun', async (runId: unknown) => {
    const r = await requireRoot(); if (!r) return;
    const manifest = validRunId(runId) ? storedManifest(runId) : undefined;
    if (!manifest || currentRunScope(manifest, r) !== 'actionable') { await vscode.window.showWarningMessage('This run is not recorded for the selected repository, so it cannot be planned again here. Nothing was planned.'); return; }
    const specializations = manifest.task.specializations ?? [];
    if (specializations.some((value) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value))) { await vscode.window.showWarningMessage('This run records a specialization that is not a plain name, so it cannot be passed on. Use Plan a Task instead. Nothing was planned.'); return; }
    // The recorded objective is shown for review and can be edited; an imported run's text is someone else's words.
    const objective = (await vscode.window.showInputBox({ prompt: `Plan again from run ${printable(manifest.runId, 80)}. Review the recorded objective; nothing is executed.`, value: printable(manifest.task.objective, 2000, false), ignoreFocusOut: true, validateInput: (value) => value.trim() ? undefined : 'Describe the task in words; spaces alone are not a task.' }))?.trim(); if (!objective) return;
    const recordedRisk = ['R0', 'R1', 'R2', 'R3', 'R4'].includes(manifest.task.risk) ? manifest.task.risk : undefined;
    const risk = await vscode.window.showQuickPick(['R0', 'R1', 'R2', 'R3', 'R4'].map((label) => ({ label, description: label === recordedRisk ? 'recorded for this run' : '' })).sort((a, b) => Number(b.label === recordedRisk) - Number(a.label === recordedRisk)), { placeHolder: `Risk class${specializations.length ? ` · specializations kept: ${specializations.join(', ')}` : ''}`, ignoreFocusOut: true }); if (!risk) return;
    if (r !== root()) { await vscode.window.showWarningMessage('Repository selection changed. Start planning again for the selected repository.'); return; }
    if (currentRunScope(manifest, r) !== 'actionable') { await vscode.window.showWarningMessage('Repository identity changed. Nothing was planned.'); return; }
    await runCli(context, r, ['run', '--repo', '.', '--risk', risk.label, '--objective', objective, ...(specializations.length ? ['--specializations', specializations.join(',')] : [])], 'Architect Code Conductor Re-plan');
    await refreshViews();
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.nextActions', async (runId: unknown) => showNextActions(context, runId)));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.performAction', async (runId: unknown, index: unknown, key: unknown) => performRunAction(context, runId, index, key)));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.openEvidence', async (runId: unknown, evidenceId: unknown) => {
    const r = root();
    if (!r || !vscode.workspace.isTrusted || !validRunId(runId) || !isCaptureId(evidenceId) || currentRunScope(storedManifest(runId), r) !== 'actionable') { await vscode.window.showWarningMessage('Evidence is unavailable for the selected trusted repository.'); return; }
    const uri = vscode.Uri.from({ scheme: 'code-conductor-evidence', path: `/${runId}/${evidenceId}.txt`, query: r });
    const document = await vscode.workspace.openTextDocument(uri);
    evidence.refresh(); // Reverify already-open virtual documents; VS Code may cache openTextDocument.
    if (!sameRepository(root(), r) || currentRunScope(storedManifest(runId), r) !== 'actionable') return;
    await vscode.window.showTextDocument(document, { preview: true });
  }));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.openRun', async (runId: unknown) => openRunSummary(runId)));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.openFile', async (path: unknown, relative: unknown) => openWorkspaceFile(path, relative)));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.signIn', async (harnessId: unknown) => showSignIn(root(), harnessId)));
  context.subscriptions.push(vscode.commands.registerCommand('codeConductor.openDecisions', async () => {
    const r = await requireRoot(); if (!r) return; const uri = vscode.Uri.file(join(r, 'docs', 'DECISIONS.md'));
    if (existsSync(uri.fsPath)) await vscode.window.showTextDocument(uri);
    else await vscode.window.showInformationMessage('This repository has no docs/DECISIONS.md. Architect Code Conductor\'s own decision register is at github.com/saulpatinojr/Proj-Code_Conductor/blob/main/docs/DECISIONS.md.');
  }));
}

export function deactivate(): void {}
