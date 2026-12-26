import { resolve } from 'node:path';
import { knowledgeDiagnostics, type KnowledgeDiagnostics } from '@code-conductor/knowledge';
import { knowledgeDate, knowledgeReviewReport, reviewKnowledge, type KnowledgeReview } from '@code-conductor/knowledge/review';
import { terminalSafeJson, terminalText } from './terminal-text.js';

const USAGE = 'Usage: ccon knowledge --vault <dir> --folder <vault-relative folder> [--repo <dir>] [--review [--date YYYY-MM-DD]] [--json]';
const VALUE_OPTIONS = ['--vault', '--folder', '--repo', '--date'] as const;
const FLAGS = ['--review', '--json'] as const;

function textReport(report: KnowledgeDiagnostics): string {
  const { limits } = report;
  const shown = report.connection ?? report.requested;
  const lines = [
    'Knowledge diagnostics (read-only: nothing was written, saved or started, and Obsidian is not used)',
    `Status: ${report.status}`,
    `Vault: ${shown.vault}`,
    `Folder: ${shown.folder}`,
    `Repository: ${shown.repository}`,
    `Limits: ${limits.entries} directory entries, ${limits.notes} notes, ${limits.totalBytes} bytes in total, ${limits.fileBytes} bytes per file, folder depth ${limits.depth}, ${limits.frontmatterBytes} bytes of frontmatter, ${limits.sourcesPerNote} sources and ${limits.edgesPerNote} edges per note`,
  ];
  if (report.problem) lines.push(`Problem: ${report.problem}`);
  const index = report.index;
  if (index) {
    const kinds = Object.entries(index.kinds).sort(([a], [b]) => a.localeCompare(b)).map(([kind, count]) => `${count} ${kind}`).join(', ');
    lines.push(
      `Notes: ${index.notes}${kinds ? ` (${kinds})` : ''}`,
      `Sources: ${index.sourceStates.locally_matched} locally matched, ${index.sourceStates.stale} stale, ${index.sourceStates.broken} broken, ${index.sourceStates.unverified} unverified`,
      `Edges: ${index.edges}, ${index.brokenEdges} broken`,
      `Receipts: ${index.receipts.active} active, ${index.receipts.unchecked} unchecked, ${index.receipts.superseded} superseded, ${index.receipts.none} none`,
      `Decision records: ${index.decisionRecords}; open actions: ${index.openActions}`,
      `Scan limit reached: ${index.limited ? 'yes, narrow the folder' : 'no'}`,
      `Diagnostics: ${index.diagnostics.length || 'none'}`,
      ...index.diagnostics.map((item) => `- ${item}`),
    );
  }
  return terminalText(lines.join('\n')).text;
}

function parse(args: readonly string[]): { options: Map<string, string>; flags: Set<string> } | string {
  const options = new Map<string, string>(); const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if ((VALUE_OPTIONS as readonly string[]).includes(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--') || options.has(arg)) return `${arg} needs one value.`;
      options.set(arg, value); index += 1;
    } else if ((FLAGS as readonly string[]).includes(arg) && !flags.has(arg)) flags.add(arg);
    else return `option ${index + 1} is not accepted here.`;
  }
  if (!options.has('--vault') || !options.has('--folder')) return '--vault and --folder are required; the CLI reads no saved connection.';
  if (options.has('--date') && !flags.has('--review')) return '--date is used only with --review.';
  return { options, flags };
}

/**
 * `ccon knowledge`: report the knowledge connection, index limits and diagnostics for an explicit vault folder and
 * repository, with the extension's own index and safety checks (ADR 0028). It writes nothing, saves no connection,
 * starts no background process and needs no Obsidian. Exit 0 when the folder was indexed, 1 when it was not.
 */
export function knowledgeCommand(args: readonly string[]): number {
  const parsed = parse(args);
  if (typeof parsed === 'string') { console.error(`ERROR knowledge.option: ${parsed}\n${USAGE}`); return 2; }
  const { options, flags } = parsed;
  const date = options.get('--date') ?? new Date().toISOString().slice(0, 10);
  if (!knowledgeDate(date)) { console.error(`ERROR knowledge.option: --date must be a real date written YYYY-MM-DD.\n${USAGE}`); return 2; }
  const { report, index } = knowledgeDiagnostics({ vault: resolve(options.get('--vault')!), folder: options.get('--folder')!, repository: resolve(options.get('--repo') ?? '.') });
  let review: KnowledgeReview | undefined;
  if (flags.has('--review') && index) review = reviewKnowledge(index, date);
  if (flags.has('--json')) {
    console.log(terminalSafeJson({ readOnly: true, ...report, ...(review ? { review: { date, noteCount: review.noteCount, limited: review.limited, findings: review.findings } } : {}) }));
  } else {
    console.log(textReport(report));
    if (review) console.log(`\n${terminalText(knowledgeReviewReport(review, date)).text}`);
  }
  return report.status === 'connected' ? 0 : 1;
}
