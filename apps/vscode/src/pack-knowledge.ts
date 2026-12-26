import { CATALOG_MIRROR, isCatalogVersionId } from '@code-conductor/apm-adapter';
import { parsePackReference } from '@code-conductor/apm-adapter/pack-reference';
import { knowledgeSourceKey } from './knowledge.js';

/** Where the cockpit runs. Knowledge is offered only when it is on and the host can index it (ADR 0023). */
export interface KnowledgeHost { enabled: boolean; trusted: boolean; remote: boolean; platform: string }
export function knowledgeHostSupported(host: KnowledgeHost): boolean {
  return host.enabled && host.trusted && !host.remote && host.platform === 'linux';
}

/** The knowledge source key for a declared package reference, or undefined when it is not a supported reference (ADR 0029). */
export function packKnowledgeKey(reference: unknown): string | undefined {
  return typeof reference === 'string' && parsePackReference(reference) ? knowledgeSourceKey({ kind: 'pack', id: reference }) : undefined;
}

/** The package reference a catalog compound version ID names, by the same rule the catalog uses for its `reference`. */
export function catalogSelectionReference(id: unknown): string | undefined {
  if (!isCatalogVersionId(id)) return undefined;
  const [, path, commit] = /^[^/]+\/[^/]+\/([^@]+)@[^#]+#([a-f0-9]{40})$/.exec(id) ?? [];
  if (!path || !commit) return undefined;
  const reference = `${CATALOG_MIRROR}/${path}#${commit}`;
  return parsePackReference(reference) ? reference : undefined;
}

export interface PackKnowledgeLink { key: string; tooltip: string }
/**
 * The "Related knowledge" link for one pack or catalog entry, or undefined when knowledge is off, the host
 * cannot index it, or the reference is unsupported. Navigation only: it claims no install, audit or runtime state.
 */
export function packKnowledgeLink(reference: unknown, host: KnowledgeHost): PackKnowledgeLink | undefined {
  if (!knowledgeHostSupported(host)) return undefined;
  const key = packKnowledgeKey(reference);
  return key ? { key, tooltip: 'List the local knowledge notes that declare this package reference, and open one. Notes are navigation only: they are not audit evidence, do not show that the pack is installed, and grant no install or runtime authority.' } : undefined;
}
