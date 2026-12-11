import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { conductorHome } from '@code-conductor/core/home';
import { readCheckedFile } from '@code-conductor/context-optimizer/checked-read';
import { INSTALL_ACTIONS, type InstallAction, type InstallPlan } from './install-plan.js';
import { LOCAL_SOURCE, planTargets, PREVIEW_PACKS, type PreviewPack } from './projection-preview.js';

/**
 * Owner-private store of computed install plans, so a person can review one in VS Code and apply it
 * by digest. A saved plan is never authority: `--apply` recomputes the plan and requires the same
 * digest plus a fresh terminal approval, so an edited file here can only fail to match.
 */
export const PLAN_STORE_LIMIT = 50;
const PLAN_BYTES = 32 * 1024 * 1024;
const DIGEST = /^[a-f0-9]{64}$/;

export function planStoreDirectory(home = conductorHome()): string { return join(home, 'apm-install', 'plans'); }

export interface SavedPlanSummary {
  digest: string;
  repository: string;
  action: InstallAction;
  /** Catalog name of the pack the plan acts on. */
  name: PreviewPack;
  pack: string;
  savedAt: string;
  counts: { add: number; replace: number; remove: number; unchanged: number };
  blocked: number;
  path: string;
}

/** Write `<digest>.json` (0600, directory 0700) and keep only the newest `PLAN_STORE_LIMIT` plans. */
export function savePlan(plan: InstallPlan, directory = planStoreDirectory()): string {
  if (!DIGEST.test(plan.digest)) throw new Error('Refusing to save a plan without a valid digest.');
  mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(directory, 0o700);
  const path = join(directory, `${plan.digest}.json`);
  const temporary = join(directory, `.${plan.digest}.${randomUUID()}.tmp`);
  writeFileSync(temporary, `${JSON.stringify({ savedAt: new Date().toISOString(), plan })}\n`, { flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
  const saved = readdirSync(directory).filter((name) => DIGEST.test(name.replace(/\.json$/, '')) && name.endsWith('.json'))
    .map((name) => ({ name, time: lstatSync(join(directory, name)).mtimeMs })).sort((a, b) => b.time - a.time);
  for (const old of saved.slice(PLAN_STORE_LIMIT)) { try { unlinkSync(join(directory, old.name)); } catch { /* already gone */ } }
  return path;
}

function isPlan(value: unknown): value is InstallPlan {
  if (!value || typeof value !== 'object') return false;
  const plan = value as Partial<InstallPlan>;
  return plan.scope === 'staged-install-plan' && typeof plan.digest === 'string' && DIGEST.test(plan.digest) && typeof plan.repository === 'string'
    && INSTALL_ACTIONS.includes(plan.action as InstallAction) && PREVIEW_PACKS.includes(plan.name as PreviewPack)
    && Array.isArray(plan.targets) && planTargets(plan.targets)
    && typeof plan.pack === 'string' && Array.isArray(plan.metadata) && Array.isArray(plan.projections) && Array.isArray(plan.blocked)
    && (plan.localSource === undefined || (Array.isArray(plan.localSource) && plan.localSource.every((file) => !!file && typeof file === 'object' && typeof file.path === 'string' && LOCAL_SOURCE.test(file.path) && typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256))));
}

/** Read one saved plan by digest; undefined when absent or not a plan this version understands. */
export function readSavedPlan(digest: string, directory = planStoreDirectory()): { plan: InstallPlan; savedAt: string } | undefined {
  if (!DIGEST.test(digest)) return undefined;
  const path = join(directory, `${digest}.json`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return undefined;
  try {
    const value = JSON.parse(readCheckedFile(path, `${digest}.json`, PLAN_BYTES)) as { savedAt?: unknown; plan?: unknown };
    if (!isPlan(value.plan) || value.plan.digest !== digest || typeof value.savedAt !== 'string') return undefined;
    return { plan: value.plan, savedAt: value.savedAt };
  } catch { return undefined; }
}

/** Saved plans for one canonical repository path, newest first. Unreadable entries are skipped. */
export function listSavedPlans(repository: string, directory = planStoreDirectory()): SavedPlanSummary[] {
  let names: string[];
  try { names = readdirSync(directory); } catch { return []; }
  const summaries: SavedPlanSummary[] = [];
  for (const name of names) {
    const digest = name.replace(/\.json$/, '');
    if (!name.endsWith('.json') || !DIGEST.test(digest)) continue;
    const saved = readSavedPlan(digest, directory);
    if (!saved || saved.plan.repository !== repository) continue;
    const counts = { add: 0, replace: 0, remove: 0, unchanged: 0 };
    for (const change of [...saved.plan.metadata, ...saved.plan.projections]) if (change.operation in counts) counts[change.operation as keyof typeof counts] += 1;
    summaries.push({ digest, repository, action: saved.plan.action, name: saved.plan.name, pack: saved.plan.pack, savedAt: saved.savedAt, counts, blocked: saved.plan.blocked.length, path: join(directory, name) });
  }
  return summaries.sort((a, b) => (a.savedAt < b.savedAt ? 1 : a.savedAt > b.savedAt ? -1 : 0));
}

/** A fence longer than any backtick run in the text, so file content can never close it. */
function fenced(text: string, language = ''): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}`;
}
/** One table/list line: newlines flattened, then backslashes and pipes escaped in one pass. */
const cell = (value: string) => value.replace(/[\r\n]+/g, ' ').replace(/[\\|]/g, '\\$&');

/** Plain Markdown source for review. Opened as text, never rendered as HTML by Code Conductor. */
export function planReviewMarkdown(plan: InstallPlan, savedAt?: string): string {
  const action = plan.action === 'remove' ? `Remove ${plan.name} and the files only it deployed` : plan.action === 'update' ? `Update ${plan.name} to its reviewed pin` : `Add ${plan.name}`;
  const lines = [`# APM install plan`, '', `- **Action:** ${cell(action)}`, `- **Pack:** \`${cell(plan.pack)}\``, ...(plan.from ? [`- **Declared before:** \`${cell(plan.from)}\``] : []), `- **Repository:** \`${cell(plan.repository)}\``, `- **Plan digest:** \`${plan.digest}\``, `- **APM:** ${cell(plan.apmVersion)} (staged)`, `- **Targets:** ${plan.targets.map(cell).join(', ')}`];
  if (savedAt) lines.push(`- **Computed:** ${cell(savedAt)}`);
  lines.push('', plan.blocked.length
    ? `> **Blocked.** This plan cannot be applied. Resolve the files below, then plan again.`
    : `> Applying this plan writes exactly the files below. It is not approved yet: **Apply** recomputes the plan, refuses if the digest differs, and asks you in a terminal to type a confirmation code.`);
  if (plan.blocked.length) { lines.push('', '## Blocking conflicts', ''); for (const reason of plan.blocked) lines.push(`- ${cell(reason)}`); }
  lines.push('', '## Files', '', '| Operation | Path | SHA-256 after |', '|---|---|---|');
  for (const change of [...plan.projections, ...plan.metadata]) lines.push(`| ${change.operation} | \`${cell(change.path)}\` | ${change.afterSha256 ? `\`${change.afterSha256.slice(0, 16)}…\`` : '—'} |`);
  if (plan.localSource?.length) {
    lines.push('', '## Local source', '', 'The project\'s own skills under `.apm/skills`, staged with the plan exactly as read. Their projections are listed above; applying refuses if any of these files changes first.', '', '| Path | SHA-256 |', '|---|---|');
    for (const file of plan.localSource) lines.push(`| \`${cell(file.path)}\` | \`${file.sha256.slice(0, 16)}…\` |`);
  }
  lines.push('', '## Metadata after applying', '');
  for (const change of plan.metadata) lines.push(`### \`${cell(change.path)}\` (${change.operation})`, '', change.after === undefined ? 'Removed: no package is declared and `apm_modules/` is present, where native `apm prune` deletes the lock.' : fenced(change.after, change.path.endsWith('.yml') || change.path.endsWith('.yaml') ? 'yaml' : ''), '');
  lines.push('## Audit', '', `The staged native audit passed (output SHA-256 \`${plan.audit.outputSha256}\`). It describes the staging copy; \`--apply\` audits the repository itself after writing.`, '');
  return `${lines.join('\n')}\n`;
}
