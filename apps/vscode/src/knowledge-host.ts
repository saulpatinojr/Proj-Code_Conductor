/**
 * Where the cockpit's extension host runs, for the knowledge layer (ADR 0016, amended by ADR 0032).
 * `remoteName` is VS Code's `env.remoteName`: undefined for a local window, `wsl` for a Remote - WSL window.
 */
export interface KnowledgeHost { enabled: boolean; trusted: boolean; remoteName: string | undefined; platform: string }

/** The only remote whose extension host is a Linux kernel with /proc, where descriptor-checked reads hold (ADR 0032). */
export const KNOWLEDGE_SUPPORTED_REMOTE = 'wsl';

/**
 * Why knowledge cannot be indexed, reviewed or written on this host, in plain words, or undefined when it can.
 * Does not consider the knowledge setting: callers that offer knowledge check that separately.
 */
export function knowledgeHostProblem(host: Omit<KnowledgeHost, 'enabled'>): string | undefined {
  if (!host.trusted) return 'This workspace is in Restricted Mode. Trust it to use knowledge.';
  if (host.remoteName !== undefined && host.remoteName !== KNOWLEDGE_SUPPORTED_REMOTE) {
    const name = String(host.remoteName).replace(/[^A-Za-z0-9._+-]/g, '').slice(0, 40) || 'unnamed';
    return `This window's extension host runs on a remote host (${name}). Of the remote hosts, only Remote - WSL is supported, because only there is it known to be a Linux kernel on this machine. Nothing was read.`;
  }
  if (host.platform !== 'linux') {
    const where = host.platform === 'win32' ? 'native Windows' : host.platform === 'darwin' ? 'macOS' : host.platform;
    return host.remoteName === KNOWLEDGE_SUPPORTED_REMOTE
      ? `This Remote - WSL window's extension host reports ${where}, not Linux, so an opened file's location cannot be verified. Nothing was read.`
      : `Knowledge is not supported on ${where}: an opened file's location cannot be verified there, so a folder swapped for a link could go unnoticed. Use a local Linux or Remote - WSL window. Nothing was read.`;
  }
  return undefined;
}

/** True when knowledge is on and the host can index it: trusted, Linux, and local or Remote - WSL (ADR 0023, ADR 0032). */
export function knowledgeHostSupported(host: KnowledgeHost): boolean {
  return host.enabled && knowledgeHostProblem(host) === undefined;
}

/** A refusal message for one knowledge action, naming the supported hosts and the reason this one is refused. */
export function knowledgeHostRefusal(action: string, host: Omit<KnowledgeHost, 'enabled'>): string {
  return `${action} requires a trusted local Linux workspace or a Remote - WSL window. ${knowledgeHostProblem(host) ?? ''}`.trim();
}
