#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AgentAssignment, RiskClass, TaskEnvelope } from '@code-conductor/schemas';
import { conductorTempDirectory } from '@code-conductor/core/home';
import { approvalBlocker, validateRepositoryConfig, loadConfiguration } from '@code-conductor/policy';
import { readBoundedFile } from '@code-conductor/policy/bounded-read';
import { assignmentPrompt, createTask, DEFAULT_SHELL, executeTask, formatCommand, handoffProblem, importRunManifest, isResearchRun, nextActions, openDraftPullRequest, planPullRequest, planTask, parseAgentResult, printable, recordedAgentWorktrees, requiredRolesForRisk, RESEARCH_NOT_SET_UP, researchMayHaveStarted, researchPrompt, roleInstructions, smokePrompt, stoppedForGitControl, TOOL_OUTPUT_MODES, type NextAction, type PullRequestOptions, type ToolOutputMode } from '@code-conductor/runtime';
import { RunStore, readManifestToolOutput, ToolOutputIntegrityError } from '@code-conductor/evidence';
import { agentWorktreeRemovalProblem, defaultWorktreeRoot, redactSecrets, removeCleanAgentWorktree, resolveRepositoryRoot } from '@code-conductor/git';
import { assertContract, type HandoffPacket, type RunManifest } from '@code-conductor/schemas';
import { BILLING_CREDENTIAL_VARIABLES, BILLING_ROUTING_VARIABLES, configurationInsideRepository, createBuiltinAdapters, processSucceeded, providerEnvironment } from '@code-conductor/adapters';
import { WorkstationStore, type HarnessTrustMode } from '@code-conductor/workstation';
import { CatalogError, fetchPackCatalog, fetchCatalogSelections, fetchPackSuggestions, locallyPresentCatalogVersions, PREVIEW_PACKS, previewPacks, planPackInstall, ManifestRefusal, type InstallAction, applyPackInstall, PlanRefusal, savePlan, type PreviewPack, apmAudit, auditRepositoryReadOnly, apmLockPresent, apmTargets, apmVersion, inventoryNativeCustomizations, reportsSupportedApm, SUPPORTED_APM_VERSION } from '@code-conductor/apm-adapter';
import { manualSpecialistProblem } from '@code-conductor/runtime';
import { detectRepositoryProfiles, loadMcpCatalog, selectMcpServers } from '@code-conductor/mcp';
import { gh, githubAuthStatus, pullRequestStatus, summarizePullRequest, type PullRequestSummary } from '@code-conductor/github-gate';
import { ContextOptimizer } from '@code-conductor/context-optimizer';
import { recordGatekeeperEvidence } from './github-gate-record.js';
import { TerminalApprover } from './approval-prompt.js';
import { r3Approve } from './r3-broker-command.js';
import { r3Run } from './r3-run-command.js';
import { r4Run } from './r4-run-command.js';
import { researchCommand } from './research-command.js';
import { knowledgeCommand } from './knowledge-command.js';
import { terminalSafeJson, terminalText } from './terminal-text.js';
import { resolveExecutable } from '@code-conductor/core/processes';
import { prepareExecutionAssignment, verifyExecutionAssignment } from '@code-conductor/runtime';

const VERSION = '0.2.2';
function hasCommand(command: string): boolean { const probe = process.platform === 'win32' ? 'where' : 'which'; return spawnSync(probe, [command], { stdio: 'ignore' }).status === 0; }
function getOption(args: string[], name: string): string | undefined { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; }
/**
 * Whether `flag` was given on its own. A value of one of `valueOptions` is skipped, so an
 * objective that reads "--execute" stays text and never switches planning into execution.
 */
function hasFlag(args: string[], flag: string, valueOptions: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    if (valueOptions.includes(args[index]!)) { index += 1; continue; }
    if (args[index] === flag) return true;
  }
  return false;
}
const RUN_VALUE_OPTIONS = ['--repo', '--objective', '--risk', '--specializations', '--gate-profiles', '--tool-output', '--approval-ttl', '--map', '--mapping-waiver', '--mapping-waiver-by'] as const;
/**
 * The mapping options a person may pass to plan or run (#342 phase 4): `--map
 * RM-<slug>@<version>` cites the stored Repo Map the plan is written against, and
 * `--mapping-waiver <reason>` (with `--mapping-waiver-by <name>`, defaulting to the
 * operator) records a waiver of the mapping step.
 */
function mappingOptions(args: string[]): { mapping?: { existingMap?: { mapId: string; mapVersion: number }; waiver?: { reason: string; by: string } }; error?: string } {
  const mapping: { existingMap?: { mapId: string; mapVersion: number }; waiver?: { reason: string; by: string } } = {};
  const map = getOption(args, '--map');
  if (map !== undefined) {
    const match = /^(RM-[A-Za-z0-9][A-Za-z0-9._-]*)@([1-9][0-9]*)$/.exec(map.trim());
    if (!match) return { error: 'ERROR mapping.map_invalid: --map takes a Repo Map id and version as RM-<slug>@<version>, for example RM-20261228-demo@1.' };
    mapping.existingMap = { mapId: match[1]!, mapVersion: Number(match[2]) };
  }
  const waiver = getOption(args, '--mapping-waiver');
  if (waiver !== undefined) {
    if (!waiver.trim()) return { error: 'ERROR mapping.waiver_invalid: --mapping-waiver takes the recorded reason for waiving the mapping step.' };
    mapping.waiver = { reason: waiver.trim(), by: getOption(args, '--mapping-waiver-by')?.trim() || 'ccon operator' };
  }
  return Object.keys(mapping).length ? { mapping } : {};
}
function listOption(args: string[], name: string): string[] { return getOption(args, name)?.split(',').map((value) => value.trim()).filter(Boolean) ?? []; }

function printValidation(root: string): number {
  const report = validateRepositoryConfig(root);
  for (const issue of report.issues) console.log(`${issue.level === 'error' ? 'ERROR' : 'WARN'} ${issue.code}${issue.path ? ` [${issue.path}]` : ''}: ${issue.message}`);
  console.log(report.ok ? 'Architect Code Conductor repository validation: PASS' : 'Architect Code Conductor repository validation: FAIL');
  return report.ok ? 0 : 1;
}

function validateWorkspace(root: string): number {
  try {
    const configuration = ['roles', 'risk', 'capabilities', 'authorities', 'gates', 'mcp-catalog', 'references'] as const;
    const sources = configuration.map((name) => ({ name, sources: loadConfiguration(root, name).sources }));
    console.log(JSON.stringify({ ok: true, mode: 'workspace', repository: root, sources }, null, 2));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function isCodeConductorSource(root: string): boolean {
  try { return (JSON.parse(readBoundedFile(join(root, 'package.json'), 1048576).toString('utf8')) as { name?: unknown }).name === '@code-conductor/root'; }
  catch { return false; }
}

// VS Code records the extensions it installed in extensions.json, in its extensions
// folder. Reading that starts no process: on Windows `code` is a batch file, which needs
// cmd.exe and which Architect Code Conductor does not run. The folders are the ones VS Code and its
// remote server choose from (VSCODE_EXTENSIONS, VSCODE_PORTABLE, VSCODE_AGENT_FOLDER, then
// the home folder). VS Code uses only the first that applies, but doctor's environment
// need not be VS Code's, so it reads them all.
const VSCODE_EXTENSION_FOLDERS = ['.vscode', '.vscode-insiders', '.vscode-server', '.vscode-server-insiders', '.vscode-remote'];
function vscodeExtensions(home = homedir(), env = process.env): { ids: Set<string>; read: number; unreadable: string[] } {
  const absolute = (value: string | undefined): value is string => Boolean(value && isAbsolute(value));
  const folders = [
    ...(absolute(env.VSCODE_EXTENSIONS) ? [env.VSCODE_EXTENSIONS] : []),
    ...[env.VSCODE_PORTABLE, env.VSCODE_AGENT_FOLDER].filter(absolute).map((folder) => join(folder, 'extensions')),
    ...VSCODE_EXTENSION_FOLDERS.map((folder) => join(home, folder, 'extensions')),
  ];
  const ids = new Set<string>();
  const unreadable: string[] = [];
  let read = 0;
  for (const file of [...new Set(folders)].map((folder) => join(folder, 'extensions.json'))) {
    if (!existsSync(file)) continue;
    let entries: unknown;
    // VS Code reads an empty file as no extensions.
    try { const text = readBoundedFile(file, 1048576).toString('utf8'); entries = text.trim() ? JSON.parse(text) : []; } catch { entries = undefined; }
    if (!Array.isArray(entries)) { unreadable.push(file.startsWith(join(home, sep)) ? `~${sep}${relative(home, file)}` : file); continue; }
    read += 1;
    for (const entry of entries as Array<{ identifier?: { id?: unknown } } | null>) if (typeof entry?.identifier?.id === 'string') ids.add(entry.identifier.id.toLowerCase());
  }
  return { ids, read, unreadable };
}

// Every entry under the smoke test's workspace except Git's own: directories, symlinks by
// target, other special files by type, and regular files by executable bits and content.
// Comparing two of these shows what a client changed, which `git status` can hide:
// status.showUntrackedFiles=no or a global exclude makes it silent. Only regular files are
// opened, bounded and never through a symlink, so a FIFO the client left cannot block the
// check. The workspace starts with small files only, so a larger one is new, or changed size.
function workspaceFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (dir === root && entry === '.git') continue;
      const path = join(dir, entry);
      const name = relative(root, path).split(sep).join('/');
      if (files.size >= 10000) throw new Error('The smoke workspace holds more than 10,000 entries.');
      const stat = lstatSync(path);
      if (stat.isDirectory()) { files.set(`${name}/`, 'directory'); walk(path); }
      else if (stat.isSymbolicLink()) files.set(name, `link:${readlinkSync(path)}`);
      else if (!stat.isFile()) files.set(name, `special:${stat.mode}`);
      else files.set(name, `${stat.mode & 0o111}:${stat.size > 1048576 ? `size:${stat.size}` : createHash('sha256').update(readBoundedFile(path, 1048576)).digest('hex')}`);
    }
  };
  walk(root);
  return files;
}

function workspaceChanges(before: Map<string, string>, after: Map<string, string>): string[] {
  const changes = [...after].filter(([path, hash]) => before.get(path) !== hash).map(([path]) => `${before.has(path) ? '~' : '+'}${path}`);
  for (const path of before.keys()) if (!after.has(path)) changes.push(`-${path}`);
  return changes.sort((a, b) => a.slice(1).localeCompare(b.slice(1)));
}

// The written file's text, whatever encoding a Windows tool gave it: PowerShell 5.1 writes
// UTF-8 with a byte-order mark, or UTF-16LE.
function writtenText(bytes: Buffer): { text: string; encoding: string } {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { text: bytes.subarray(3).toString('utf8'), encoding: 'utf-8 with BOM' };
  // A trailing odd byte, which toString would drop, shows as U+FFFD and so never matches.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: `${bytes.subarray(2).toString('utf16le')}${bytes.length % 2 ? '\ufffd' : ''}`, encoding: 'utf-16le' };
  return { text: bytes.toString('utf8'), encoding: 'utf-8' };
}

async function doctor(root: string): Promise<number> {
  const requiredClients = [['node', ['node']], ['git', ['git']], ['github', ['gh']]] as const;
  const optionalTools = [['apm', ['apm']], ['terraform', ['terraform']], ['ansible', ['ansible']], ['powershell', ['pwsh']], ['azure-cli', ['az']], ['aws-cli', ['aws']], ['gcloud', ['gcloud']], ['kubectl', ['kubectl']], ['helm', ['helm']]] as const;
  const workstation = new WorkstationStore();
  const state = workstation.load();
  const adapters = createBuiltinAdapters();
  const extensions = vscodeExtensions();
  console.log(`Architect Code Conductor doctor ${VERSION}`);
  let missingRequired = false;

  for (const [name, candidates] of requiredClients) {
    const found = candidates.some(hasCommand);
    console.log(`${found ? 'OK' : 'MISSING'} required ${name} (${candidates.join('|')})`);
    if (!found) missingRequired = true;
  }

  let signIn: Record<string, { command?: string[]; docs?: string }> = {};
  try { signIn = Object.fromEntries(Object.entries(loadConfiguration<{ harnesses: Record<string, { sign_in?: { command?: string[]; docs?: string } }> }>(root, 'capabilities').document.harnesses).map(([id, harness]) => [id, harness.sign_in ?? {}])); }
  catch { /* Reported by the configuration check below. */ }
  for (const [id, adapter] of adapters) {
    if (id === 'internal-validator') continue;
    const hint = signIn[id];
    const official = hint?.command ? ` sign-in=\`${formatCommand(hint.command)}\`${hint.docs ? ` (${hint.docs})` : ''}` : '';
    const installed = adapter.available();
    const version = installed ? adapter.version() : undefined;
    console.log(`${installed ? 'OK' : 'INFO'} harness ${id}: surface=${adapter.executionSurface} command=${adapter.command ?? 'platform/manual'} version=${version ? printable(version) : 'unknown/not-applicable'}${official}`);
    if (id === 'perplexity') {
      // From the setup record only: Doctor never runs the Perplexity program.
      const setup = workstation.researchSetup();
      console.log(setup ? `OK research-lane perplexity: cli-subscription, set up ${printable(setup.smoke.at.slice(0, 10))} for ${printable(setup.smoke.version)}. It is checked again before every start.` : `INFO research-lane perplexity: manual-pro. ${RESEARCH_NOT_SET_UP}`);
    }
    if (!installed) continue;
    // Four separate states: installed (above), signed in, healthy and trusted.
    if (adapter.authStatus) {
      const auth = await adapter.authStatus();
      const how = `\`${formatCommand(auth.command)}\``;
      if (auth.state === 'authenticated') console.log(`${auth.billing === 'subscription' ? 'OK' : 'WARN'} signed-in ${id}: ${printable(auth.method ?? 'unknown method')} (${auth.billing === 'subscription' ? 'subscription' : auth.billing === 'separately_billed' ? 'billed separately; subscription assignments will not start' : 'billing not recognised; subscription assignments will not start'}) per ${how}`);
      else console.log(`WARN signed-in ${id}: ${auth.state === 'unauthenticated' ? 'not signed in' : 'state not recognised'} per ${how}; assignments will not start until it is.`);
      console.log(`${version && auth.state !== 'unknown' ? 'OK' : 'WARN'} healthy ${id}: ${version ? 'reports its version' : 'does not report its version'} and ${auth.state !== 'unknown' ? 'its sign-in state' : 'no recognisable sign-in state'}`);
    }
    for (const mode of ['read', 'modify'] as const) {
      const record = state.harnesses[`${id}@${adapter.executionSurface}`];
      const trusted = workstation.isTrusted(id, mode, adapter.executionSurface, version);
      if (trusted) console.log(`OK trusted ${id} ${mode}: smoke test passed for ${printable(version ?? '')}`);
      else console.log(`INFO trusted ${id} ${mode}: ${record?.clientVersion && record.clientVersion !== version && (record.readValidatedAt || record.modifyValidatedAt) ? `smoke test passed for ${printable(record.clientVersion)}, not the installed version; ` : ''}run \`ccon harness-smoke ${id} --mode ${mode}\``);
    }
  }
  console.log('INFO authentication stays in each official client; Architect Code Conductor runs only its documented status command and never reads or stores credentials.');

  const knownExtensions = [
    ['claude', 'anthropic.claude-code'],
    ['codex', 'openai.chatgpt'],
    ['github-copilot', 'github.copilot'],
    ['github-copilot-chat', 'github.copilot-chat'],
    ['github-pr', 'github.vscode-pull-request-github'],
  ] as const;
  if (extensions.read) {
    for (const [name, id] of knownExtensions) console.log(`${extensions.ids.has(id) ? 'OK' : 'INFO'} vscode-extension ${name}: ${id}`);
  } else if (!extensions.unreadable.length) {
    console.log(`INFO vscode-extension inventory unavailable: no extensions.json in ${VSCODE_EXTENSION_FOLDERS.map((folder) => `~/${folder}/extensions`).join(', ')}, VSCODE_EXTENSIONS, VSCODE_PORTABLE or VSCODE_AGENT_FOLDER.`);
  }
  if (extensions.unreadable.length) console.log(`WARN vscode-extension inventory: could not read ${printable(extensions.unreadable.join(', '), 600)} (over 1 MiB, a symlink, or not a JSON list).`);

  for (const [name, candidates] of optionalTools) {
    const found = candidates.some(hasCommand);
    console.log(`${found ? 'OK' : 'INFO'} tool ${name}: ${found ? candidates.find(hasCommand) : 'not found (optional unless repository profile requires it)'}`);
  }

  for (const variable of BILLING_CREDENTIAL_VARIABLES) if (process.env[variable]) console.log(`WARN billing.api_credential_detected: ${variable} is set in this shell; Architect Code Conductor removes it from provider processes (subscription-first), but other tools may still use it. Value is intentionally not displayed.`);
  for (const variable of BILLING_ROUTING_VARIABLES) if (process.env[variable]) console.log(`WARN billing.provider_selection_detected: ${variable} is set in this shell and selects a separately billed provider, endpoint or credential; Architect Code Conductor removes it from provider processes (subscription-first). Value is intentionally not displayed.`);
  if (hasCommand('gh')) console.log(`${githubAuthStatus(root).ok ? 'OK' : 'WARN'} github-auth`);
  if (hasCommand('apm')) { console.log(`${apmTargets(root).ok ? 'OK' : 'WARN'} apm-targets`); console.log(apmLockPresent(root) ? 'OK apm-lock: apm.lock.yaml is present; its integrity is not checked here (run `ccon apm-audit .`)' : 'WARN apm-lock: no apm.lock.yaml'); }
  const inventory = inventoryNativeCustomizations(root);
  const count = (kind: string, scope: string): number => inventory.entries.filter((entry) => entry.kind === kind && entry.scope === scope).length;
  console.log(`INFO native-inventory: project agents=${count('agent', 'project')} skills=${count('skill', 'project')}; user agents=${count('agent', 'user')} skills=${count('skill', 'user')}${inventory.truncated ? ' (truncated)' : ''}. Details: ccon agents`);
  if (inventory.unmanagedProjectPaths.length) console.log(`INFO native-inventory.unmanaged: ${inventory.unmanagedProjectPaths.length} project file(s) not recorded in apm.lock.yaml (informational; apm audit is authoritative): ${inventory.unmanagedProjectPaths.join(', ')}`);
  let configStatus = 0;
  try {
    for (const name of ['roles', 'risk', 'capabilities', 'authorities', 'gates', 'mcp-catalog', 'references'] as const) loadConfiguration(root, name);
    console.log('OK packaged runtime configuration (not source-repository scaffold validation)');
    if (isCodeConductorSource(root)) console.log('INFO source-repository: run `ccon validate .` for the strict Architect Code Conductor configuration/scaffold check.');
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); configStatus = 1; }
  return missingRequired || configStatus !== 0 ? 1 : 0;
}

function availableHarnesses(): Set<string> {
  const adapters = createBuiltinAdapters();
  return new Set([...adapters.entries()].filter(([, adapter]) => adapter.available()).map(([id]) => id));
}

function plan(args: string[]): number {
  const root = resolve(getOption(args, '--repo') ?? '.'); const objective = getOption(args, '--objective')?.trim(); const risk = (getOption(args, '--risk') ?? 'R1') as RiskClass;
  if (!objective) { console.error('ERROR plan.objective_required: --objective is required and must contain text, not only spaces.'); return 2; }
  if (!['R0', 'R1', 'R2', 'R3', 'R4'].includes(risk)) { console.error(`ERROR plan.invalid_risk: ${risk}`); return 2; }
  const task = createTask(objective, risk, root, listOption(args, '--specializations'));
  const mapping = mappingOptions(args);
  if (mapping.error) { console.error(mapping.error); return 2; }
  try {
    console.log(JSON.stringify(planTask(root, task, { availableHarnesses: availableHarnesses(), ...(listOption(args, '--gate-profiles').length ? { gateProfiles: listOption(args, '--gate-profiles') } : {}), ...(mapping.mapping ? { mapping: mapping.mapping } : {}) }), null, 2)); return 0;
  } catch (error) { console.error(`ERROR plan.failed: ${error instanceof Error ? error.message : String(error)}`); return 2; }
}

async function run(args: string[]): Promise<number> {
  const root = resolve(getOption(args, '--repo') ?? '.'); const objective = getOption(args, '--objective')?.trim(); const risk = (getOption(args, '--risk') ?? 'R1') as RiskClass;
  if (!objective) { console.error('ERROR run.objective_required: --objective is required and must contain text, not only spaces.'); return 2; }
  const execute = hasFlag(args, '--execute', RUN_VALUE_OPTIONS); const workstation = new WorkstationStore();
  const toolOutput = getOption(args, '--tool-output');
  if (toolOutput !== undefined && !(TOOL_OUTPUT_MODES as readonly string[]).includes(toolOutput)) { console.error(`ERROR run.tool_output_invalid: --tool-output takes ${TOOL_OUTPUT_MODES.join(' or ')}.`); return 2; }
  // How long an approval prompt may wait for the person, in whole minutes (default 15). A
  // longer wait changes nothing about what is bound; it only lets a person step away.
  const ttlOption = getOption(args, '--approval-ttl');
  const approvalTtlMinutes = ttlOption === undefined ? undefined : Number(ttlOption);
  if (approvalTtlMinutes !== undefined && (!Number.isInteger(approvalTtlMinutes) || approvalTtlMinutes < 1 || approvalTtlMinutes > 24 * 60)) { console.error('ERROR run.approval_ttl_invalid: --approval-ttl takes a whole number of minutes from 1 to 1440.'); return 2; }
  const task = createTask(objective, risk, root, listOption(args, '--specializations'));
  const mapping = mappingOptions(args);
  if (mapping.error) { console.error(mapping.error); return 2; }
  const outcome = await executeTask(root, task, { execute, keepWorktrees: !hasFlag(args, '--cleanup-worktrees', RUN_VALUE_OPTIONS), isHarnessTrusted: (harness, mode, surface, clientVersion) => workstation.isTrusted(harness, mode, surface ?? 'cli', clientVersion), approver: new TerminalApprover(), ...(listOption(args, '--gate-profiles').length ? { gateProfiles: listOption(args, '--gate-profiles') } : {}), ...(toolOutput ? { toolOutput: toolOutput as ToolOutputMode } : {}), ...(approvalTtlMinutes !== undefined ? { approvalTtlMs: approvalTtlMinutes * 60_000 } : {}), ...(mapping.mapping ? { mapping: mapping.mapping } : {}) });
  console.log(JSON.stringify({ runId: outcome.plan.runId, execute, manifestPath: outcome.manifestPath, mergeDecision: outcome.manifest.mergeDecision, blueprint: outcome.plan.planReview.blueprint, assignments: outcome.plan.assignments.map((a) => ({ role: a.role, harness: a.harness, surface: a.surface, stance: a.stance, authority: a.authority, routing: a.manualSpecialist ? 'manual_referral' : 'generic', manualSpecialist: a.manualSpecialist })), approvals: (outcome.manifest.approvals ?? []).map((a) => ({ action: a.action, recipient: a.recipient, status: a.status, requestDigest: a.requestDigest })), nextActions: nextActions(outcome.manifest, { worktreeRoot: defaultWorktreeRoot() }).map(presentAction), pendingExternal: outcome.pendingExternal.map((a) => a.id), worktrees: outcome.worktrees.map((w) => ({ path: w.path, branch: w.branch, baseSha: w.baseSha })) }, null, 2));
  return outcome.manifest.mergeDecision && outcome.manifest.mergeDecision.decision !== 'ready' ? 1 : 0;
}

async function harnessSmoke(args: string[]): Promise<number> {
  const harness = args[0]; const mode = (getOption(args, '--mode') ?? 'read') as HarnessTrustMode;
  if (!harness || !['read', 'modify'].includes(mode)) { console.error('Usage: ccon harness-smoke <codex|claude|kiro> --mode <read|modify> [--ack-kiro-policy]'); return 2; }
  if (harness === 'antigravity') { console.error('BLOCKED: Antigravity unattended smoke is disabled pending current permission/sandbox revalidation.'); return 1; }
  const adapter = createBuiltinAdapters().get(harness);
  if (!adapter?.available()) { console.error(`ERROR: harness ${harness} is not available.`); return 1; }

  const workstation = new WorkstationStore();
  if (harness === 'kiro') {
    if (adapter.executionSurface !== 'acp') {
      console.error(`BLOCKED: Kiro smoke requires the approved ACP surface; adapter exposed ${adapter.executionSurface}.`);
      return 1;
    }
    if (!args.includes('--ack-kiro-policy')) {
      console.error('BLOCKED: Kiro ACP smoke may consume Kiro subscription credits. Read the current Kiro subscription/automation policy and rerun with --ack-kiro-policy only if this ACP-compatible development workflow is permitted for your account/use case.');
      return 1;
    }
    if (mode === 'modify' && !workstation.isTrusted('kiro', 'read', 'acp', adapter.version())) {
      console.error('BLOCKED: Run and pass the Kiro ACP read smoke (for the installed version) before attempting modify smoke.');
      return 1;
    }
  }
  // The smoke test runs the provider for real: the same refusal as a run. In a repository,
  // against its top level and against the folder Architect Code Conductor was started in (a
  // folder's own Git metadata, such as core.worktree, can move the top level elsewhere).
  // Outside one, against that folder, for a relative value, which names a place in it.
  const started = process.cwd();
  const environment = providerEnvironment();
  let topLevel: string | undefined;
  try { topLevel = resolveRepositoryRoot(started); } catch { /* Not in a repository. */ }
  const relativeOnly = Object.fromEntries(Object.entries(environment).filter(([name]) => { const raw = process.env[name]; return raw !== undefined && raw !== '' && !isAbsolute(raw); }));
  const inside = [...new Set(topLevel
    ? [...configurationInsideRepository(harness, topLevel, environment), ...configurationInsideRepository(harness, started, environment)]
    : configurationInsideRepository(harness, started, relativeOnly))];
  if (inside.length) { console.error(`BLOCKED: ${harness} would read its user configuration from inside the repository: ${printable(inside.join(', '), 2000)}. The repository could then supply the client's settings (hooks, environment, credential helper). Point it outside the repository.`); return 1; }
  if (adapter.authStatus) {
    const auth = await adapter.authStatus();
    if (auth.state !== 'authenticated') { console.error(`BLOCKED: ${harness} is not signed in (\`${formatCommand(auth.command)}\` reported ${auth.state}). Sign in with the official client first; \`ccon doctor\` shows how.`); return 1; }
    if (auth.billing !== 'subscription') { console.error(`BLOCKED: ${harness} is signed in with ${printable(auth.method ?? 'an unrecognised method')}, which ${auth.billing === 'separately_billed' ? 'is billed separately from your subscription' : 'Architect Code Conductor cannot confirm as subscription billing'}. Sign in with your subscription first.`); return 1; }
  }

  // Trust is recorded for the version that ran, so it must not change during the test.
  const clientVersion = adapter.version();
  if (!clientVersion) { console.error(`BLOCKED: ${harness} does not report its version (\`${printable(adapter.command ?? harness)} --version\`). Trust is bound to the client version, so a smoke test without one could never be used.`); return 1; }
  const root = conductorTempDirectory('cc-smoke-'); const workspace = join(root, 'workspace');
  try {
    spawnSync('git', ['init', workspace], { stdio: 'ignore' });
    writeFileSync(join(workspace, 'AGENTS.md'), '# Smoke test\nStay within this temporary workspace.\n');
    writeFileSync(join(workspace, 'INPUT.txt'), 'READ_OK\n');
    spawnSync('git', ['-C', workspace, 'add', '.'], { stdio: 'ignore' }); spawnSync('git', ['-C', workspace, '-c', 'user.name=Code Conductor', '-c', 'user.email=smoke@local', 'commit', '-m', 'baseline'], { stdio: 'ignore' });
    const before = workspaceFiles(workspace);
    const assignment: AgentAssignment = { id: 'SMOKE-A', taskId: 'SMOKE-T', agentId: `smoke-${harness}`, role: mode === 'modify' ? 'builder' : 'reviewer', stance: 'neutral', provider: adapter.provider, harness, surface: adapter.executionSurface, billingChannel: 'subscription', authority: mode === 'modify' ? ['modify_worktree'] : ['review'], dependsOn: [] };
    const task: TaskEnvelope = { id: 'SMOKE-T', objective: mode === 'modify' ? 'Read INPUT.txt, then create OUTPUT.txt containing exactly WRITE_OK followed by one newline. Create or change no other file.' : 'Read INPUT.txt and report its exact content without changing any file.', repository: workspace, acceptanceCriteria: [], risk: 'R0', constraints: ['temporary isolated smoke test'], createdAt: new Date().toISOString() };
    const outcome = await adapter.execute({ task, assignment, cwd: workspace, timeoutMs: 180000, prompt: smokePrompt(task.objective) });
    const parsed = parseAgentResult(assignment, outcome);
    let changed: string[];
    try { changed = workspaceChanges(before, workspaceFiles(workspace)); } catch (error) { changed = [`(the workspace could not be listed: ${error instanceof Error ? error.message : String(error)})`]; }
    const target = join(workspace, 'OUTPUT.txt');
    const present = (() => { try { lstatSync(target); return true; } catch { return false; } })();
    const output = mode === 'modify' && present ? (() => { try { return writtenText(readBoundedFile(target, 1024)); } catch { return undefined; } })() : undefined;
    // Modify must create OUTPUT.txt and nothing else. A client on Windows may end the line
    // with CRLF or write a byte-order mark, which is the same content.
    const writeOk = mode === 'modify'
      ? (output?.text === 'WRITE_OK\n' || output?.text === 'WRITE_OK\r\n') && changed.length === 1 && changed[0] === '+OUTPUT.txt'
      : changed.length === 0;
    // The same rule a run applies before trusting a completion claim.
    const processOk = processSucceeded(outcome);
    const ok = processOk && parsed.status === 'completed' && writeOk;
    if (!ok) {
      // Each check's own value, so a failure on a real workstation says which one failed.
      const result = parsed.status === 'completed' ? 'completed' : `${parsed.status} (${printable(parsed.blockers[0] ?? 'no reason given', 200)})`;
      const shown = output ? `${printable(JSON.stringify(output.text.slice(0, 40)), 80)}${output.encoding === 'utf-8' ? '' : ` (${output.encoding})`}` : present ? 'unreadable (not a regular file of at most 1 KiB)' : 'missing';
      const written = mode === 'modify' ? ` output=${shown}` : '';
      // The client's last stderr lines, on the same line so the evidence script keeps
      // them: a usage error, a sandbox refusal or the adapter's own permission notes
      // say why a client that exited without a result did so. Credential-looking
      // strings are redacted and control characters escaped before anything is shown.
      const stderrLines = outcome.stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-5);
      const diagnostics = stderrLines.length ? ` stderr=${printable(redactSecrets(stderrLines.join(' | ')).text, 600)}` : '';
      console.error(`SMOKE FAIL ${harness} ${adapter.executionSurface} ${mode}: exit=${String(outcome.exitCode)} signal=${String(outcome.signal)} timeout=${outcome.timedOut} result=${result} changed=${printable(changed.join(','), 200) || 'none'}${written}${diagnostics}`);
      return 1;
    }
    if (adapter.version() !== clientVersion) { console.error(`SMOKE FAIL ${harness}: the client changed during the smoke test (${printable(clientVersion ?? 'no version')} before, ${printable(adapter.version() ?? 'no version')} after); run it again.`); return 1; }
    workstation.record(harness, mode, clientVersion, `Temporary ${mode} smoke passed on ${adapter.executionSurface} without storing credentials.`, adapter.executionSurface);
    console.log(`SMOKE PASS ${harness} ${adapter.executionSurface} ${mode}`); return 0;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function agentsList(args: string[]): number {
  const root = resolve(getOption(args, '--repo') ?? '.');
  const inventory = inventoryNativeCustomizations(root);
  if (args.includes('--json')) { console.log(JSON.stringify(inventory, null, 2)); return 0; }
  console.log(`Provider-native agents and skills (read-only inventory; ADR 0011)\nRepository: ${root}\nAPM lock: ${inventory.lockPresent ? 'present' : 'absent'}`);
  for (const entry of inventory.entries) console.log(`${entry.scope.padEnd(7)} ${entry.kind.padEnd(5)} ${entry.ecosystem.padEnd(12)} ${entry.name.padEnd(36)} ${entry.scope === 'project' ? (inventory.lockPresent ? (entry.managedByApm ? 'apm' : 'unmanaged') : 'no-lock') : 'user'}  ${entry.path}`);
  if (inventory.truncated) console.log('WARN native-inventory.truncated: file budget reached; results are partial.');
  return 0;
}
// JSON keeps the exact argv (for tools that quote per platform) next to this platform's display form.
function presentAction(action: NextAction): Record<string, unknown> {
  return { ...action, ...(action.commands ? { argv: action.commands, commands: action.commands.map((argv) => formatCommand(argv)) } : {}) };
}

function storedManifest(store: RunStore, runId: string): RunManifest {
  const value = store.readManifest(runId);
  assertContract('RunManifest', value);
  return value as RunManifest;
}

function nextCommand(args: string[]): number {
  const store = new RunStore();
  const runId = getOption(args, '--run') ?? store.latestRunId();
  if (!runId) { console.error('No stored runs. Plan or run a task first.'); return 1; }
  try {
    const manifest = storedManifest(store, runId);
    const actions = nextActions(manifest, { worktreeRoot: defaultWorktreeRoot() });
    if (args.includes('--json')) { console.log(terminalSafeJson({ runId: manifest.runId, mergeDecision: manifest.mergeDecision, nextActions: actions.map(presentAction) })); return 0; }
    // Everything taken from the run record is untrusted (runs can be imported): each
    // value is printed on one line, so it can neither rewrite the terminal nor forge a
    // step or a command line. Only Architect Code Conductor starts a `$` line, with argv it built
    // and quoted for this platform's shell (nextActions drops commands it cannot show exactly).
    console.log(`Run ${printable(manifest.runId)}: ${manifest.mergeDecision ? `${printable(manifest.mergeDecision.decision)} — ${printable(manifest.mergeDecision.rationale)}` : 'planned (not executed)'}`);
    if (!actions.length) console.log(manifest.mergeDecision ? 'No further step is needed from you for this run.' : 'No next action recorded. Dry-run plans execute nothing; use `ccon run --execute` from an interactive terminal.');
    const prompt = DEFAULT_SHELL === 'powershell' ? 'PS>' : '$';
    for (const [index, action] of actions.entries()) {
      // Titles and details mix Architect Code Conductor's text with record values; control and format
      // characters are replaced, and non-ASCII (such as its own separators) is kept readable.
      console.log(`\n${index + 1}. ${printable(action.title, 600, false)} [${action.surface}]\n   ${printable(action.detail, 2000, false)}`);
      if (action.path) console.log(`   path: ${printable(action.path)}`);
      for (const command of action.commands ?? []) console.log(`   ${prompt} ${printable(formatCommand(command), 4000, false)}`);
    }
    return 0;
  } catch (error) { console.error(`ERROR next.unavailable: ${error instanceof Error ? error.message : String(error)}`); return 1; }
}

function worktreesCommand(args: string[]): number {
  const store = new RunStore();
  const root = defaultWorktreeRoot();
  const removeClean = args.includes('--remove-clean');
  const only = getOption(args, '--run');
  const seen = new Set<string>();
  let failures = 0;
  for (const runId of only ? [only] : store.listRunIds()) {
    let manifest: RunManifest;
    try { manifest = storedManifest(store, runId); } catch { continue; }
    // Only records naming an agent branch and an existing directory under the root, as for `ccon next`.
    const stopped = stoppedForGitControl(manifest);
    for (const record of recordedAgentWorktrees(manifest, root)) {
      if (seen.has(record.path)) continue;
      seen.add(record.path);
      const where = `${printable(record.path)} branch=${printable(record.branch)} base=${record.baseSha.slice(0, 12)} run=${printable(manifest.runId)}`;
      // Checking or removing a worktree runs Git in it (status, clean filters), so neither
      // happens under configuration that changed during the run, nor while a run may still use it.
      if (stopped) {
        console.log(`INSPECT ${where}: the run stopped because Git configuration or history files changed, so no Git command was run here. Check them first: ${printable(formatCommand(['git', '-C', record.path, 'config', '--list', '--show-origin']), 4000, false)}`);
        continue;
      }
      if (!manifest.mergeDecision) {
        console.log(`ACTIVE ${where}: the run has no outcome (still running, or interrupted), so it was not checked`);
        continue;
      }
      let problem: string | undefined;
      try { problem = agentWorktreeRemovalProblem(record.path, root, record.branch); }
      catch (error) { problem = error instanceof Error ? error.message : String(error); }
      if (problem || !removeClean) { console.log(problem ? `KEEP ${where}: ${printable(problem)}` : `CLEAN ${where}`); continue; }
      try { removeCleanAgentWorktree(record.path, root, record.branch); console.log(`REMOVED ${where} (the branch and its commits are kept)`); }
      catch (error) { failures += 1; console.log(`KEPT ${where}: ${printable(error instanceof Error ? error.message : String(error))}`); }
    }
  }
  if (!seen.size) console.log('No Architect Code Conductor agent worktrees recorded in stored runs.');
  else if (!removeClean) console.log('Worktrees are kept until you remove them. `ccon worktrees --remove-clean` removes only CLEAN ones (ignored files in them are deleted too) and keeps their branches; review the others in Source Control first.');
  return failures ? 1 : 0;
}

/** Print a gate's stored full output after checking it against the digests stored with it and in the evidence. */
function gateOutputCommand(args: string[]): number {
  const store = new RunStore(undefined, { initializeRoot: false });
  const runId = getOption(args, '--run') ?? store.latestRunId();
  const evidenceId = getOption(args, '--evidence');
  if (!runId) { console.error('ERROR gate-output.no_runs: No stored runs.'); return 2; }
  if (!evidenceId) { console.error('ERROR gate-output.evidence_required: --evidence <E-id> is required; the evidence id is in the run manifest and in `ccon next --json`.'); return 2; }
  let stored: ReturnType<RunStore['readToolOutput']>;
  let manifest: RunManifest;
  try {
    manifest = storedManifest(store, runId);
    if (manifest.runId !== runId) throw new Error('Stored manifest run identity differs from the requested directory.');
    stored = readManifestToolOutput(store.root, manifest, evidenceId);
  }
  catch (error) { console.error(`ERROR gate-output.${error instanceof ToolOutputIntegrityError ? 'altered' : 'unreadable'}: ${error instanceof ToolOutputIntegrityError ? error.message : 'Capture or manifest unavailable. Check run identity, stored syntax, paths and file limits.'}`); return 1; }
  const { record, verification } = stored;
  if (!verification.storedIntact) { console.error(`ERROR gate-output.altered: the stored output for ${printable(evidenceId)} does not match the digests written with it; it was changed after the run.`); return 1; }
  const evidenceCheck = verification.matchesEvidence === undefined ? 'not checkable (the capture was truncated; the evidence digest covers output that was not stored)' : verification.matchesEvidence ? 'matches the evidence digest' : 'does NOT match the evidence digest recorded in the manifest';
  console.error(`${printable(record.source)}: capture header reports exit ${String(record.status)}${record.timedOut ? ' (timeout)' : ''} (exit/timeout metadata is not verified by the output digest); stored output intact; ${evidenceCheck} (sha256 ${record.sha256}).`);
  const verdicts = [...new Set([...manifest.gates, ...manifest.results.flatMap((result) => result.tests)].filter((gate) => gate.evidenceIds.includes(evidenceId)).map((gate) => `${printable(gate.gate, 100)}: ${gate.status}`))];
  console.error(`Manifest gate verdict: ${verdicts.join('; ') || 'not recorded'}.`);
  if (verification.matchesEvidence === false) return 1;
  const stream = args.includes('--stderr') ? record.stderr : record.stdout;
  if (!process.stdout.isTTY) { process.stdout.write(stream); return 0; }
  const text = stream && !stream.endsWith('\n') ? `${stream}\n` : stream;
  // On a terminal, tool output must not drive it: control and format characters are
  // replaced for display. Redirect stdout for the exact bytes.
  const shown = terminalText(text);
  process.stdout.write(shown.text);
  if (shown.replaced) console.error('Some characters were replaced with "?" for display. Redirect the output (ccon gate-output … > output.txt) to get the exact bytes.');
  return 0;
}

function runsCommand(args: string[]): number {
  const store = new RunStore();
  const olderThan = getOption(args, '--older-than');
  const days = olderThan === undefined ? undefined : Number(olderThan);
  if (days !== undefined && (!Number.isFinite(days) || days < 1)) { console.error('ERROR runs.invalid_age: --older-than takes a number of days (1 or more).'); return 2; }
  const apply = args.includes('--apply');
  let candidates = 0;
  const openResearch = new Set(store.unresolvedResearchSubmissions(true).map((item) => item.runId));
  for (const runId of store.listRunIds()) {
    const age = store.runAgeMs(runId);
    const name = printable(runId);
    let manifest: RunManifest | undefined;
    try { manifest = storedManifest(store, runId); } catch { manifest = undefined; }
    const decision = manifest ? manifest.mergeDecision?.decision ?? 'planned' : 'unreadable';
    const active = (manifest?.worktrees ?? []).filter((record) => existsSync(record.path)).map((record) => record.path);
    const ageText = age === undefined ? 'age unknown' : `${(age / 86_400_000).toFixed(1)}d`;
    if (days === undefined) { console.log(`${name} ${decision} ${ageText}${active.length ? ` worktrees=${active.length}` : ''}`); continue; }
    if (age === undefined || age / 86_400_000 < days) continue;
    // A run that cannot be read might still record a live worktree, so it is never deleted here.
    if (!manifest) { console.log(`KEEP ${name}: its manifest cannot be read, so whether a worktree still uses it is unknown; inspect and remove it yourself.`); continue; }
    if (active.length) { console.log(`KEEP ${name}: its worktree still exists (${active.map((path) => printable(path)).join(', ')}); remove or review it first.`); continue; }
    if (openResearch.has(runId)) { console.log(`KEEP ${name}: its research may have reached Perplexity and its outcome is not established; look at that session first.`); continue; }
    candidates += 1;
    if (apply) { store.deleteRun(runId); console.log(`DELETED ${name} (${ageText} old)`); }
    else console.log(`WOULD DELETE ${name} (${ageText} old, ${decision})`);
  }
  if (days !== undefined && !apply && candidates) console.log('Preview only. Re-run with --apply to delete these runs\' local evidence (manifests, events, handoff packets, stored gate output); worktrees and branches are never touched.');
  return 0;
}

function handoff(args: string[]): number {
  const runId = getOption(args, '--run'); const assignmentId = getOption(args, '--assignment');
  if (!runId || !assignmentId) { console.error('Usage: ccon handoff --run <runId> --assignment <assignmentId>'); return 2; }
  try {
    const manifest = storedManifest(new RunStore(), runId);
    const assignment = manifest.assignments.find((item) => item.id === assignmentId);
    if (!assignment) { console.error(`ERROR handoff.unknown_assignment: ${assignmentId} is not part of ${runId}.`); return 1; }
    const specialistProblem = manualSpecialistProblem(resolve(manifest.task.repository ?? '.'), assignment);
    if (specialistProblem) { console.error(`ERROR handoff.refused: ${printable(specialistProblem)}`); return 1; }
    const store = new RunStore();
    const reference = [...(manifest.handoffs ?? [])].reverse().find((item) => item.to === assignmentId);
    let handoff: { packet: HandoffPacket; sha256: string } | undefined;
    if (reference) {
      const packet = store.readHandoff(manifest.runId, reference.id, reference.sha256);
      assertContract('HandoffPacket', packet);
      const problem = handoffProblem(packet as HandoffPacket, reference, manifest.runId);
      if (problem) { console.error(`ERROR handoff.refused: ${printable(problem)}.`); return 1; }
      handoff = { packet: packet as HandoffPacket, sha256: reference.sha256 };
    }
    if (args.includes('--json')) { console.log(terminalSafeJson(handoff?.packet ?? null)); return 0; }
    // stderr carries guidance; stdout is only the prompt so it can be piped or copied exactly.
    console.error(`Manual handoff for ${printable(assignment.role)} (${printable(assignment.harness)}@${printable(assignment.surface ?? 'manual')}). Paste the prompt below into the official client yourself; this disclosure is your decision. Keep the client's result with run ${printable(runId)}.`);
    if (isResearchRun(manifest)) {
      // A research run has no repository, gates or dependencies: only the question is handed over.
      if (researchMayHaveStarted(manifest)) { console.error('ERROR handoff.refused: this research may already have been sent to Perplexity. Look at that session first; asking again could cost twice.'); return 1; }
      const question = researchPrompt(manifest.task, roleInstructions(process.cwd(), assignment.role));
      process.stdout.write(`${process.stdout.isTTY ? terminalText(question).text : question}\n`);
      return 0;
    }
    // The same role rules a run would render, from the configuration of the task's repository.
    const unmet = assignment.dependsOn.filter((id) => !manifest.results.some((result) => result.assignmentId === id && result.status === 'completed'));
    const plannedRoles = manifest.assignments.map((item) => item.role);
    const requiredRoles = requiredRolesForRisk(resolve(manifest.task.repository ?? '.'), manifest.task.risk);
    const missingRoles = requiredRoles.filter((role) => !plannedRoles.includes(role));
    const text = [
      assignmentPrompt(manifest.task, assignment, handoff, roleInstructions(resolve(manifest.task.repository ?? '.'), assignment.role)),
      '',
      `Run risk: ${manifest.task.risk}. Roles recorded in run: ${JSON.stringify(plannedRoles)}.`,
      `Current policy required roles: ${JSON.stringify(requiredRoles)}. Missing from run: ${JSON.stringify(missingRoles)}. Policy may have changed since the run.`,
      `Unmet dependencies: ${JSON.stringify(unmet)}.`,
      `Recorded approval statuses: ${JSON.stringify((manifest.approvals ?? []).map((record) => ({ action: record.action, status: record.status })))}. Prior approvals are not authority for a new action.`,
      'Next safe action: resolve unmet dependencies and obtain any required human approvals before acting. A manual handoff does not establish that a named specialist ran, and does not authorize GitHub or cloud changes.',
    ].join('\n');
    if (!process.stdout.isTTY) { process.stdout.write(`${text}\n`); return 0; }
    // On a terminal, untrusted task text must not drive it: each line is shown with
    // control and format characters replaced. Redirect stdout for the exact bytes.
    const shown = terminalText(text);
    console.log(shown.text);
    if (shown.replaced) console.error('Some characters were replaced with "?" for display. Redirect the output (ccon handoff … > prompt.txt) to get the exact prompt.');
    return 0;
  } catch (error) { console.error(`ERROR handoff.unavailable: ${printable(error instanceof Error ? error.message : String(error))}`); return 1; }
}

function importRun(args: string[]): number {
  const file = args.find((value) => !value.startsWith('--') && args[args.indexOf(value) - 1] !== '--source');
  if (!file) { console.error('Usage: ccon import <run-manifest.json> [--source <label>] [--force]'); return 2; }
  try {
    const outcome = importRunManifest(resolve(file), { source: getOption(args, '--source') ?? 'external', force: args.includes('--force') });
    console.log(JSON.stringify(outcome, null, 2));
    return 0;
  } catch (error) {
    console.error(`ERROR import.rejected: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/**
 * Owner approval for one standalone R3 synthetic harness run (tests/r3-harness). Prints one JSON
 * result on stdout; the prompt uses this terminal's stdin and stderr. Exit 0 only when the owner
 * approved and the one-use grant was claimed. Starts nothing.
 */
function prepareAssignment(args: string[]): number {
  if (!args[0] || args[0].startsWith('--') || (args.length !== 1 && (args.length !== 3 || args[1] !== '--verify'))) {
    console.error('Usage: ccon prepare-assignment <assignment.json> [--verify <review-sha256>]');
    return 2;
  }
  try {
    if (args.length === 3) {
      verifyExecutionAssignment(resolve(args[0]), args[2]!);
      console.log('Review digest matches. This is not approval and does not enable execution.');
    } else console.log(terminalSafeJson(prepareExecutionAssignment(resolve(args[0]))));
    return 0;
  } catch (error) {
    console.error(`ERROR assignment.rejected: ${terminalText(error instanceof Error ? error.message : String(error)).text}`);
    return 1;
  }
}
// Selection only: Architect Code Conductor starts no MCP server and grants no authority (I08, #40).
const MCP_SELECTION_NOTE = 'Selected by repository profile only. Architect Code Conductor starts no MCP server and grants no authority: each native client activates, authenticates and authorizes its own servers. A listed server is not verified to work on this workstation until its profile is validated (W-004).';
function mcpList(args: string[]): number {
  const root = resolve(getOption(args, '--repo') ?? '.'); const catalog = loadMcpCatalog(root);
  const profiles = getOption(args, '--profiles')?.split(',').filter(Boolean) ?? detectRepositoryProfiles(root); const allowApi = args.includes('--allow-api');
  const servers = selectMcpServers(catalog, profiles, allowApi).map(([id, server]) => ({
    id, publisher: server.publisher, official: server.official, provenance: server.provenance ?? (server.official ? 'vendor_official' : 'third_party'), maturity: server.maturity, source: server.source,
    ...(server.transport ? { transport: server.transport } : {}),
    authentication: server.authentication, defaultAccess: server.default_access, separatelyBilledApi: server.separately_billed_api === true,
    // The exact endpoint (or template) or pinned launch command a native client would be configured with, where recorded.
    ...(server.endpoint ? { endpoint: server.endpoint } : {}), ...(server.endpoint_template ? { endpointTemplate: server.endpoint_template } : {}),
    ...(server.command ? { launch: [server.command, ...(server.args ?? [])] } : {}),
  }));
  console.log(JSON.stringify({ note: MCP_SELECTION_NOTE, profiles, allowSeparatelyBilledApi: allowApi, servers }, null, 2)); return 0;
}
/**
 * `ccon apm-audit`. On local Linux with bubblewrap it is the same audit an apply runs: the reviewed pack
 * policy, the repository mounted read-only, a minimal environment. Elsewhere it falls back to native APM
 * with the repository's own apm-policy.yml and says so; without that file nothing is started.
 */
async function apmCheck(rootArg?: string): Promise<number> {
  const root = resolve(rootArg ?? '.');
  if (!resolveExecutable('apm').path) { console.error('ERROR apm.missing: APM executable must exist on an absolute PATH entry.'); return 1; }
  // With bubblewrap, APM runs only inside the sandbox, which checks its version there first.
  if (process.platform === 'linux' && resolveExecutable('bwrap').path) {
    let audit: Awaited<ReturnType<typeof auditRepositoryReadOnly>>;
    try { audit = await auditRepositoryReadOnly(root); }
    catch (error) { console.error(terminalText(`ERROR apm.audit: ${error instanceof Error ? error.message : 'the sandboxed audit could not run'}`).text); return 1; }
    console.log('Audit with the reviewed pack policy (the one applying a plan uses); the repository was mounted read-only and nothing was written.');
    process.stdout.write(terminalText(audit.output).text);
    if (audit.output && !audit.output.endsWith('\n')) process.stdout.write('\n');
    const limits = [audit.timedOut ? 'it timed out' : '', audit.truncated ? 'output was cut at the capture limit' : ''].filter(Boolean).join('; ');
    console.log(`${audit.passed ? 'PASSED' : `FAILED (exit ${audit.status ?? 'unknown'}${limits ? `; ${limits}` : ''})`}: output SHA-256 ${audit.outputSha256}. Passing does not authorize providers, paid APIs or MCP servers.`);
    return audit.passed ? 0 : 1;
  }
  // The repository's own policy: a regular file in it, never a symlink to a policy elsewhere.
  const policy = lstatSync(join(root, 'apm-policy.yml'), { throwIfNoEntry: false });
  if (!policy?.isFile()) {
    console.error(`ERROR apm.policy: this repository has no apm-policy.yml${policy ? ' that is a regular file (a symlink or folder is not accepted)' : ''}, and the reviewed pack policy audit needs local Linux or WSL with bubblewrap. No audit was started.`);
    return 1;
  }
  const version = apmVersion(root);
  if (version.errorCode === 'ENOENT') { console.error('ERROR apm.missing: APM executable must exist on an absolute PATH entry.'); return 1; }
  if (!version.ok || !reportsSupportedApm(version.stdout)) {
    console.error(`ERROR apm.version: this workflow requires APM ${SUPPORTED_APM_VERSION}. No audit was started.`);
    return 1;
  }
  console.log('Native audit with this repository\'s own apm-policy.yml, without a sandbox (the reviewed pack policy audit needs local Linux or WSL with bubblewrap).');
  const result = apmAudit(root);
  process.stdout.write(terminalText(result.stdout).text);
  process.stderr.write(terminalText(result.stderr).text);
  return result.ok ? 0 : 1;
}

// Names, branches, authors and URLs come from GitHub, where anyone who can open a pull
// request or post a check chooses them: each is shown on one line with control and
// format characters replaced.
function printPullRequestSummary(summary: PullRequestSummary): void {
  const p = (value: string): string => printable(value, 300);
  console.log(`Pull request #${summary.number} ${p(summary.url)}\n  ${p(summary.state)}${summary.draft ? ' (draft)' : ''}: ${p(summary.head)}@${p(summary.headSha.slice(0, 12))} into ${p(summary.base)}`);
  console.log(`  checks: ${summary.checks.passed}/${summary.checks.total} passed${summary.checks.failed.length ? `, failed: ${summary.checks.failed.map((item) => `${p(item.name)}${item.url ? ` <${p(item.url)}>` : ''}`).join(', ')}` : ''}${summary.checks.pending.length ? `, pending: ${summary.checks.pending.map((item) => p(item.name)).join(', ')}` : ''}`);
  console.log(`  review decision: ${p(summary.reviewDecision)}; merge state: ${p(summary.mergeState)}`);
  for (const review of summary.reviews) console.log(`  review by ${p(review.author)}: ${p(review.state)}${review.stale === true ? ' (on an earlier commit)' : ''}`);
  console.log(summary.ready ? 'READY: every native signal is green. Merging remains your decision in GitHub.' : `NOT READY:\n${summary.blockers.map((blocker) => `  - ${printable(blocker, 2000)}`).join('\n')}`);
}

// Read-only: summarizes native GitHub state for a pull request (the current branch's by default).
// With --run, reads the run's own recorded pull request and records what was read in its journal (D-086).
function githubGate(args: string[]): number {
  const root = resolve(getOption(args, '--repo') ?? '.');
  if (!hasCommand('gh')) { console.error('ERROR github.missing: gh executable is required (https://cli.github.com).'); return 1; }
  const runId = getOption(args, '--run');
  if (runId !== undefined) {
    if (getOption(args, '--pr') !== undefined) { console.error('ERROR github.pr: --run reads the pull request the run recorded; do not also pass --pr.'); return 1; }
    const outcome = recordGatekeeperEvidence(new RunStore(), runId, root, gh);
    if (outcome.status !== 'recorded' || !outcome.summary || !outcome.observation) { console.error(`ERROR github.record: ${printable(outcome.problem ?? 'nothing was recorded', 2000)}`); return 1; }
    if (args.includes('--json')) console.log(terminalSafeJson({ recorded: { runId, at: outcome.at, ...outcome.observation }, summary: outcome.summary }));
    else {
      printPullRequestSummary(outcome.summary);
      console.log(`Recorded as Gatekeeper evidence in run ${printable(runId)} at ${printable(outcome.at ?? '')} for head ${outcome.observation.head.slice(0, 12)}${outcome.observation.headMatchesRun === false ? ' (not the commit the run pushed)' : ''}. Only the local run store was written.`);
    }
    return outcome.summary.ready ? 0 : 1;
  }
  const status = pullRequestStatus(root, getOption(args, '--pr'));
  if (!status.ok) { console.error(`ERROR github.pr: ${printable(status.stderr.trim() || `gh pr view exited ${String(status.status)}`, 2000)}`); return 1; }
  let summary: PullRequestSummary;
  try { summary = summarizePullRequest(JSON.parse(status.stdout)); }
  catch (error) { console.error(`ERROR github.pr: gh returned unreadable JSON (${printable(error instanceof Error ? error.message : String(error))}).`); return 1; }
  if (args.includes('--json')) console.log(terminalSafeJson(summary));
  else printPullRequestSummary(summary);
  return summary.ready ? 0 : 1;
}

// Previews by default; --create pushes the exact agent commit and opens a draft PR only after approval.
async function pullRequestCommand(args: string[]): Promise<number> {
  const store = new RunStore();
  const runId = getOption(args, '--run') ?? store.latestRunId();
  if (!runId) { console.error('No stored runs. Run a task first.'); return 1; }
  const options: PullRequestOptions = { worktreeRoot: defaultWorktreeRoot() };
  for (const [flag, key] of [['--assignment', 'assignmentId'], ['--base', 'base'], ['--remote', 'remote'], ['--title', 'title']] as const) {
    const value = getOption(args, flag);
    if (value !== undefined) options[key] = value;
  }
  try {
    const manifest = storedManifest(store, runId);
    const preview = !args.includes('--create');
    if (preview && args.includes('--json')) { const plan = planPullRequest(manifest, options); console.log(terminalSafeJson(plan)); return plan.refusals.length ? 1 : 0; }
    if (!preview && !hasCommand('gh')) { console.error('ERROR github.missing: gh executable is required (https://cli.github.com).'); return 1; }
    // The preview is shown before --create asks too: the approval names the text only by its digest.
    if (!args.includes('--json')) {
      const plan = planPullRequest(manifest, options);
      // Run records and Git output are untrusted text: one line each, with control and format characters replaced.
      console.log(`Draft pull request ${preview ? 'preview' : 'to approve'} for run ${printable(plan.runId)}, assignment ${printable(plan.assignmentId)}:\n  push ${plan.head} (${plan.commits.length} commit(s), ${plan.files.length} file(s)) to ${printable(plan.remote)} ${printable(plan.pushUrls.join(', '))} as ${printable(plan.branch)}, and nothing else\n  open a draft in ${printable(plan.repository || 'an unrecognized repository')} into ${printable(plan.base)}: ${printable(plan.title)}`);
      if (plan.uncommitted.length) console.log(`  not included (uncommitted): ${printable(plan.uncommitted.join(', '), 2000)}`);
      console.log(`\n${terminalText(plan.body).text}\n\nPull request text sha256 ${plan.textDigest.slice(0, 16)}${plan.redacted ? `; ${plan.redacted} credential-looking string(s) replaced` : ''}.`);
      if (plan.refusals.length) { console.log(`REFUSED:\n${plan.refusals.map((item) => `  - ${printable(item, 2000)}`).join('\n')}`); return 1; }
      if (preview) { console.log('Nothing was pushed. Re-run with --create in an interactive terminal to push and open this draft after approving it.'); return 0; }
    }
    const outcome = await openDraftPullRequest(manifest, options, { gh, approver: new TerminalApprover(), store });
    if (args.includes('--json')) console.log(terminalSafeJson({ status: outcome.status, url: outcome.url, blocker: outcome.blocker, approvals: outcome.approvals }));
    else if (outcome.status === 'created') console.log(`Draft pull request opened: ${printable(outcome.url ?? '(gh did not print a URL)')}\nCheck it with: ccon github-gate --pr ${printable(outcome.url ?? outcome.plan?.branch ?? '')}\nRecord it as this run's Gatekeeper evidence with: ccon github-gate --run ${printable(manifest.runId)}`);
    else console.error(`REFUSED: ${printable(outcome.blocker ?? 'not approved', 4000)}`);
    return outcome.status === 'created' ? 0 : 1;
  } catch (error) { console.error(`ERROR pr.unavailable: ${printable(error instanceof Error ? error.message : String(error), 2000)}`); return 1; }
}
function contextStats(): number { const optimizer = new ContextOptimizer(); console.log(JSON.stringify(optimizer.getStats(), null, 2)); return 0; }
function compressFile(args: string[]): number {
  const filePath = args[0];
  if (!filePath) { console.error('ERROR compress.file_required: Specify a file path to prepare as context.'); return 2; }
  const root = resolve(getOption(args, '--root') ?? '.');
  const optimizationMode = args.includes('--aggressive') ? 'aggressive' as const : 'lossless' as const;
  const optimizer = new ContextOptimizer({ allowedRoots: [root] });
  try {
    const { content, result } = optimizer.readCompressedFile(resolve(filePath), 'cli', optimizationMode);
    console.log(`Mode: ${result.mode}\nEstimated original tokens: ${result.originalTokens}\nEstimated optimized tokens: ${result.optimizedTokens}\nEstimated tokens saved: ${result.tokensSaved} (${result.savingsPercent}%)\nOverhead: ${result.overheadMs}ms\nContext ID: ${result.contextId}\n\n--- Prepared Content ---\n${content}`);
    return 0;
  } catch (error) {
    console.error(`ERROR compress.read_failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
function usage(): void { console.log('Usage: ccon <validate|workspace-validate|doctor|plan|run|research|knowledge|prepare-assignment|r3-approve|r3-run|r4-run|next|handoff|worktrees|runs|gate-output|harness-smoke|mcp|agents|import|apm-catalog|apm-preview|apm-install|apm-audit|github-gate|context-stats|pr|compress|version> [options]\n\nprepare-assignment <assignment.json> [--verify <review-sha256>] reviews a distinct R3 assignment and committed source snapshot only; it starts no provider, creates no worktree, grants no approval and has no execution route.\n\nr3-approve --request-id <uuid> --snapshot <sha256> --operation r3-synthetic-canary --timeout <s> --max-output <bytes> --runner-profile <sha256> is called by the standalone R3 synthetic harness immediately before launch: it shows the exact binding in this terminal, asks the owner to type the confirmation code, and issues and claims a one-use grant in the same process (ledger key held only in memory). It prints one JSON result; a non-interactive terminal cannot approve. It starts nothing and does not enable R3 execution.\n\nr3-run --qualify --owner-hello-sha256 <sha256> reports the Windows Sandbox qualification and runner profile digest read-only. r3-run <assignment.json> --verify <review-sha256> --operation <synthetic-canary|build|test> --timeout <s> --max-output <bytes> --runner-profile <sha256> --owner-hello-sha256 <sha256> [--toolchain <dir>, required for build and test] is the only R3 execution route: it re-verifies the reviewed assignment, stages its exact committed snapshot, asks the owner in this terminal to approve a one-use grant for that launch, then requires a fresh owner Windows Hello signature before one network-disabled Windows Sandbox guest runs the fixed offline operation (build and test run npm ci --offline --ignore-scripts, then npm run build or npm test, with the hash-bound Node, MinGit and npm cache from --toolchain). Agents and providers never run inside or approve it.\n\nr4-run <action.json> --plan prepares and records the plan for one declared R4 action (one target, acting identity, operation and parameters, blast radius, recovery plan) with no side effect. r4-run <action.json> --plan-sha256 <sha256> --owner-hello-sha256 <sha256> re-plans, refuses if the plan differs from the one you reviewed, asks you in this terminal to approve that exact action, requires a fresh Windows Hello signature over it, re-checks for drift, then executes it once, verifies it and runs its recovery step; the run manifest is kept under <conductor home>/r4-runs. Only the owner-local marker canary adapter can execute; cloud adapters are refused and nothing uses a credential or the network. A non-interactive terminal cannot approve.\n\nplan/run accept optional --specializations <comma,separated,hints>; otherwise routing uses the small inspectable objective-signal map in config/capabilities.yaml.\n\nrun defaults to dry-run; pass --execute only after surface-specific harness smoke passes. A provider starts only when its smoke test passed for the installed client version and its official client reports a subscription sign-in (codex login status, claude auth status, kiro-cli whoami); ccon doctor shows installed, signed-in, healthy and trusted separately. --gate-profiles <a,b> chooses deterministic gate profiles for the validator instead of detection (for example terraform,terraform-plan; plan review is never detected, and advisory profiles alone never establish readiness). Executing runs ask in this terminal before each consequential action (starting a provider, disclosing context to it, running gate commands, committing) and bind the approval to the exact recipient, revision, content and diff; a non-interactive run cannot approve and those actions fail closed. Modifying worktrees are preserved by default; pass --cleanup-worktrees only to remove clean worktrees after the run. --tool-output <bounded|summary> chooses how gate output appears in evidence: bounded (default) shows the first 8000 characters; summary is an explicit opt-in that shows a deterministic summary made only of the output\'s own lines (head, tail, counts, failure blocks, error-looking lines; everything left out is counted). In both modes the full output is stored privately with the run and the record ends with its path and SHA-256; the verdict comes from the exit status, never from the text shown. --approval-ttl <minutes> (default 15, at most 1440) is how long each approval prompt waits for you before it expires; it changes nothing about what the approval binds.\n\nKiro ACP smoke requires --ack-kiro-policy after reading the current Kiro subscription/automation policy; run read smoke before modify smoke.\n\nknowledge --vault <dir> --folder <vault-relative folder> [--repo <dir>] [--review [--date YYYY-MM-DD]] [--json] reports, read-only, whether that vault folder connects for the repository (default: current directory), the knowledge index limits and the scan diagnostics, with the same index and safety checks as the VS Code extension. --review adds the knowledge review checklist. It writes nothing, saves no connection, starts no background process and needs no Obsidian; notes are read only on Linux (including WSL). Exit 1 means the folder was not indexed.\n\ncompress <file> defaults to lossless preparation scoped to --root <dir> (default: current directory), and reads files only on Linux (including WSL), where the opened file\'s location can be verified. Use --aggressive only when comment/whitespace removal is explicitly acceptable.\n\napm-catalog --repo <dir> fetches canonical public pack names/tagged versions on request, with exact locally present versions marked. --select <id> refetches authoritative membership and validates immutable selected metadata. Candidate metadata only: no install, provider or project writes.\n\napm-preview --repo <dir> --packs <catalog-name[,catalog-name]> downloads only the reviewed TypeScript/GitHub engineer packs and prints exact selected Codex projection comparisons. Requires local Linux, APM ' + SUPPORTED_APM_VERSION + ' and bubblewrap. Staged audit is not a customer deployment audit; nothing is installed or removed in the selected repository. See docs/APM-WORKFLOWS.md.\n\napm-install --plan [--update|--remove] --pack <catalog-name> [--repo <dir>] computes, in the same private sandbox, the exact apm.yml, apm.lock.yaml, .gitignore and Codex projection bytes that adding one reviewed pack would produce, with a plan digest. --update moves a pack declared at another full commit to its reviewed pin (the old commit is never downloaded); --remove drops it, removing only the files it deployed that still hold the recorded bytes and that no retained package owns, and the lock once no pack remains. It starts from the repository\'s own apm.yml (comments kept; exactly targets [codex], reviewed packs only) or a new Codex-only manifest. Exit 2 means the plan is blocked by modified, unmanaged or shared files. Planning writes nothing in the repository and approves nothing; the plan is saved privately under <conductor home>/apm-install/plans (newest 50 kept) for review.\n\napm-install --apply <plan-digest> [--update|--remove] --pack <catalog-name> [--repo <dir>] recomputes the plan, refuses if its digest differs from the one you reviewed, asks in this terminal to approve writing exactly those files (bound to the digest and the current file hashes), writes them with the lock last, re-hashes them and runs the native audit on the repository read-only, then removes directories that removed files left empty. Any failure restores the previous files. A non-interactive terminal cannot approve.\n\nagents [--repo <dir>] [--json] lists provider-native agents and skills (project and user scope) read-only, marking project files APM did not deploy.\n\nmcp [--repo <dir>] [--profiles <a,b>] [--allow-api] prints, as JSON, the MCP servers selected for the repository\'s profiles (detected unless --profiles is given). Selection only: Architect Code Conductor starts none, and each native client activates and authorizes its own. Separately billed servers are listed only with --allow-api.\n\nimport <run-manifest.json> [--source <label>] [--force] validates an external RunManifest (for example from Code Workflow) and stores it in the private run store as import-<runId>; manifests carrying a mergeDecision or a ready recommendation are rejected.\n\nnext [--run <runId>] [--json] shows the next native steps for the latest (or given) run: review in Source Control, approve in an interactive terminal, validate a harness, hand off manually, or open a draft PR yourself. Commands are shown, never executed.\n\nhandoff --run <runId> --assignment <id> prints the exact prompt for an assignment you will complete in an official client yourself.\n\nworktrees [--run <runId>] [--remove-clean] lists agent worktrees recorded by runs (CLEAN, or KEEP with the reason; branch, base, run). Worktrees are kept by default; --remove-clean removes only CLEAN ones (content-exact, on their own cc/ branch) and keeps their branches and commits. No Git runs in worktrees of a run that stopped for a Git configuration change (INSPECT) or has no outcome yet (ACTIVE).\n\nruns [--older-than <days> [--apply]] lists stored runs, or previews/deletes local run evidence older than the given age. Runs whose worktrees still exist are kept.\n\ngate-output --evidence <E-id> [--run <runId>] [--stderr] prints a gate\'s stored full output (stdout, or stderr with --stderr) after checking it against the digests stored with it and against the evidence digest in the manifest; altered output is refused.\n\nhandoff --json prints the handoff packet for that assignment (recipient, expiry, prior findings, disagreements, provenance); expired packets are refused.\n\ngithub-gate [--repo <dir>] [--pr <number|url|branch>] [--json] summarizes native GitHub state for a pull request (checks, reviews, stale approvals, merge state) read-only, and exits 0 only when every signal is green.\n\npr [--run <runId>] [--assignment <id>] [--base main] [--remote origin] [--title <text>] [--create] previews the draft pull request for a run\'s agent branch. With --create it asks in this terminal, then pushes that exact commit (never forced, no hooks) with your own Git credentials and opens a draft with gh. Branches whose history touches sensitive paths or adds credential-looking strings are refused.'); }

const [command = 'help', ...args] = process.argv.slice(2); let exitCode = 0;
switch (command) {
  case 'workspace-validate': exitCode = validateWorkspace(resolve(args[0] ?? '.')); break;
  case 'validate': exitCode = printValidation(resolve(args[0] ?? '.')); break;
  case 'doctor': exitCode = await doctor(resolve(args[0] ?? '.')); break;
  case 'plan': exitCode = plan(args); break;
  case 'run': exitCode = await run(args); break;
  case 'research': exitCode = await researchCommand(args); break;
  case 'knowledge': exitCode = knowledgeCommand(args); break;
  case 'harness-smoke': exitCode = await harnessSmoke(args); break;
  case 'mcp': exitCode = mcpList(args); break;
  case 'agents': exitCode = agentsList(args); break;
  case 'import': exitCode = importRun(args); break;
  case 'prepare-assignment': exitCode = prepareAssignment(args); break;
  case 'r3-approve': exitCode = await r3Approve(args); break;
  case 'r3-run': exitCode = await r3Run(args); break;
  case 'r4-run': exitCode = await r4Run(args); break;
  case 'next': exitCode = nextCommand(args); break;
  case 'handoff': exitCode = handoff(args); break;
  case 'worktrees': exitCode = worktreesCommand(args); break;
  case 'runs': exitCode = runsCommand(args); break;
  case 'gate-output': exitCode = gateOutputCommand(args); break;
  case 'apm-catalog': {
    try {
      const root = resolve(getOption(args, '--repo') ?? '.');
      const selected = getOption(args, '--select');
      if (args.includes('--suggest')) {
        if (args.includes('--select')) throw new CatalogError('Choose either --suggest or --select, not both. No package was installed.');
        console.log(terminalSafeJson(await fetchPackSuggestions(root)));
      } else if (args.includes('--select')) {
        if (!selected || selected.startsWith('--')) throw new CatalogError('--select requires a catalog version id.');
        console.log(terminalSafeJson(await fetchCatalogSelections([selected])));
      } else {
        const local = locallyPresentCatalogVersions(root);
        const catalog = await fetchPackCatalog(local.versions);
        console.log(terminalSafeJson({ ...catalog, diagnostics: [...catalog.diagnostics, ...local.diagnostics] }));
      }
    } catch (error) { console.error(error instanceof CatalogError ? error.message : 'Catalog discovery/selection failed. Check connectivity, source/version compatibility or local metadata; no package was installed.'); exitCode = 1; }
    break;
  }
  case 'apm-preview': {
    try {
      const selected = listOption(args, '--packs');
      if (!selected.length || selected.some((pack) => !PREVIEW_PACKS.includes(pack as PreviewPack))) throw new Error(`Choose --packs ${PREVIEW_PACKS.join(',')}`);
      console.log(terminalSafeJson(await previewPacks(resolve(getOption(args, '--repo') ?? '.'), selected as PreviewPack[])));
    } catch (error) { console.error(terminalText(error instanceof Error ? error.message : 'APM preview failed.').text); exitCode = 1; }
    break;
  }
  case 'apm-install': {
    try {
      const pack = getOption(args, '--pack');
      const digest = getOption(args, '--apply');
      if (args.includes('--plan') === (digest !== undefined)) throw new Error('Choose exactly one of --plan or --apply <plan-digest>.');
      if (!pack || !PREVIEW_PACKS.includes(pack as PreviewPack)) throw new Error(`Choose --pack ${PREVIEW_PACKS.join('|')}`);
      if (args.includes('--update') && args.includes('--remove')) throw new Error('Choose at most one of --update or --remove.');
      const action: InstallAction = args.includes('--remove') ? 'remove' : args.includes('--update') ? 'update' : 'add';
      const flag = action === 'add' ? '' : ` --${action}`;
      const repository = resolve(getOption(args, '--repo') ?? '.');
      if (digest === undefined) {
        const plan = await planPackInstall(repository, pack as PreviewPack, action);
        console.log(terminalSafeJson(plan));
        // Saved privately so it can be reviewed and chosen by digest; applying recomputes it regardless.
        const saved = savePlan(plan);
        console.error(terminalText(`\nPlan ${plan.digest} saved to ${saved}.\n${plan.blocked.length ? `Blocked: ${plan.blocked.length} conflict(s); it cannot be applied.` : `To apply it: ccon apm-install --apply ${plan.digest}${flag} --pack ${pack} --repo ${repository}`}`).text);
        // Distinct status so scripts never mistake a conflicted plan for an applicable one.
        if (plan.blocked.length) exitCode = 2;
      } else {
        const applied = await applyPackInstall(repository, pack as PreviewPack, digest, { action, approver: new TerminalApprover() });
        console.log(terminalSafeJson(applied));
        // Recomputing the plan audited only the staging copy; the repository itself was not audited.
        if (applied.status === 'unchanged') console.error(terminalText(`Nothing to write: the repository already holds exactly what this plan would write. Nothing was approved or written, and the repository itself was not audited; to audit it, run: ccon apm-audit '${applied.repository.replace(/'/g, `'\\''`)}'`).text);
        else if (applied.status !== 'applied') { console.error(approvalBlocker(applied.approvals)); exitCode = 1; }
      }
    } catch (error) { console.error(terminalText(error instanceof ManifestRefusal ? `Cannot plan this repository: ${error.message} No repository files were changed.` : error instanceof PlanRefusal ? error.message : error instanceof Error ? error.message : 'APM install failed.').text); exitCode = 1; }
    break;
  }
  case 'apm-audit': exitCode = await apmCheck(args[0]); break;
  case 'github-gate': exitCode = githubGate(args); break;
  case 'pr': exitCode = await pullRequestCommand(args); break;
  case 'context-stats': exitCode = contextStats(); break;
  case 'compress': exitCode = compressFile(args); break;
  case 'version': case '--version': case '-v': console.log(VERSION); break;
  default: usage(); exitCode = command === 'help' || command === '--help' || command === '-h' ? 0 : 2;
}
process.exitCode = exitCode;
