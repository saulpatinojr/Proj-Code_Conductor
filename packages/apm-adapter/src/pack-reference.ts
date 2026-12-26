/** A reviewed Agent Packs mirror reference pinned to a full commit, as `apm.yml` declares it and the catalog reports it. */
const PACK_REFERENCE = /^hybridcloudworks\/Proj-AgentPacks\/([a-z0-9-]+)#([a-f0-9]{40})$/i;

export interface PackReference { name: string; commit: string }

/** The pack name and commit of a supported package reference, or undefined. Validates syntax only: not install, audit or runtime state. */
export function parsePackReference(reference: unknown): PackReference | undefined {
  if (typeof reference !== 'string') return undefined;
  const match = PACK_REFERENCE.exec(reference);
  return match ? { name: match[1]!, commit: match[2]! } : undefined;
}
