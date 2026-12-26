import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@code-conductor/git', async (original) => ({ ...await original<typeof import('@code-conductor/git')>(), githubOriginRepository: () => 'owner/repo', gitTopLevel: (path: string) => path }));
import { indexVault, knowledgeSources, notesForSource, resolveKnowledgeSource, type VaultConnection } from '../../apps/vscode/src/knowledge.js';
import { catalogSelectionReference, packKnowledgeKey, packKnowledgeLink, type KnowledgeHost } from '../../apps/vscode/src/pack-knowledge.js';
import { knowledgeHostProblem, knowledgeHostRefusal, knowledgeHostSupported } from '../../apps/vscode/src/knowledge-host.js';

const COMMIT = 'a'.repeat(40);
const DECLARED = `hybridcloudworks/Proj-AgentPacks/terraform-expert-engineer-pack#${COMMIT}`;
const OTHER = `hybridcloudworks/Proj-AgentPacks/docker-senior-engineer-pack#${'b'.repeat(40)}`;
const linux: KnowledgeHost = { enabled: true, trusted: true, remoteName: undefined, platform: 'linux' };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(): VaultConnection {
  const root = mkdtempSync(join(tmpdir(), 'cc-pack-knowledge-')); roots.push(root);
  const connection = { repository: join(root, 'repo'), vault: join(root, 'vault'), folder: 'project' };
  mkdirSync(connection.repository); mkdirSync(join(connection.vault, connection.folder), { recursive: true });
  return connection;
}
function writeNote(connection: VaultConnection, name: string, sources: unknown[]): void {
  writeFileSync(join(connection.vault, connection.folder, name), '---\n' + JSON.stringify({ code_conductor: { version: 1, id: name.replace('.md', ''), kind: 'pack', repository: connection.repository, sources, edges: [] } }) + '\n---\nHuman annotation.');
}

describe('knowledge host rule (ADR 0016, ADR 0032)', () => {
  it('allows a trusted local Linux window and a trusted Remote - WSL window whose extension host is Linux', () => {
    expect(knowledgeHostProblem(linux)).toBeUndefined();
    expect(knowledgeHostProblem({ ...linux, remoteName: 'wsl' })).toBeUndefined();
    expect(knowledgeHostSupported({ ...linux, remoteName: 'wsl' })).toBe(true);
    expect(knowledgeHostSupported({ ...linux, remoteName: 'wsl', enabled: false })).toBe(false);
  });
  it.each(['ssh-remote', 'dev-container', 'attached-container', 'codespaces', 'tunnel', 'k8s-container', 'WSL', ''])('refuses the %j remote even on Linux, naming the reason', (remoteName) => {
    const problem = knowledgeHostProblem({ ...linux, remoteName });
    expect(problem).toMatch(/only Remote - WSL is supported/);
    expect(problem).toMatch(/Nothing was read/);
    expect(knowledgeHostSupported({ ...linux, remoteName })).toBe(false);
  });
  it('refuses a wsl remote name when the extension host is not Linux', () => {
    for (const platform of ['win32', 'darwin']) {
      expect(knowledgeHostProblem({ ...linux, remoteName: 'wsl', platform })).toMatch(/not Linux/);
      expect(knowledgeHostSupported({ ...linux, remoteName: 'wsl', platform })).toBe(false);
    }
  });
  it('refuses native Windows and macOS, and an untrusted workspace, in plain words', () => {
    expect(knowledgeHostProblem({ ...linux, platform: 'win32' })).toMatch(/not supported on native Windows/);
    expect(knowledgeHostProblem({ ...linux, platform: 'darwin' })).toMatch(/not supported on macOS/);
    expect(knowledgeHostProblem({ ...linux, remoteName: 'wsl', trusted: false })).toMatch(/Restricted Mode/);
    expect(knowledgeHostRefusal('Knowledge indexing', { ...linux, trusted: false })).toContain('trusted local Linux workspace or a Remote - WSL window');
  });
  it('keeps a hostile remote name out of the message', () => {
    const problem = knowledgeHostProblem({ ...linux, remoteName: 'x\n[click](https://example.com)' });
    expect(problem).toContain('(xclickhttpsexample.com)');
    expect(problem).not.toContain('\n');
  });
});

describe('pack knowledge backlinks (#248)', () => {
  it('offers a link only with knowledge on, on a supported host, for a supported reference', () => {
    expect(packKnowledgeLink(DECLARED, linux)?.key).toBe(`pack:${DECLARED.toLowerCase()}`);
    expect(packKnowledgeLink(DECLARED, { ...linux, enabled: false })).toBeUndefined();
    for (const host of [{ ...linux, trusted: false }, { ...linux, remoteName: 'ssh-remote' }, { ...linux, platform: 'win32' }, { ...linux, platform: 'darwin' }]) expect(packKnowledgeLink(DECLARED, host)).toBeUndefined();
    // A Remote - WSL window's extension host is Linux, so it gets the link (ADR 0032).
    expect(packKnowledgeLink(DECLARED, { ...linux, remoteName: 'wsl' })?.key).toBe(`pack:${DECLARED.toLowerCase()}`);
    // The placeholder pack-state shows for an unsupported apm.yml reference never gets a link.
    expect(packKnowledgeLink('Unsupported reference (inspect apm.yml)', linux)).toBeUndefined();
    expect(packKnowledgeKey(`hybridcloudworks/Proj-AgentPacks/x-pack#${'a'.repeat(39)}`)).toBeUndefined();
  });
  it('maps a validated catalog selection to the package reference the catalog reports', () => {
    expect(catalogSelectionReference(`hybridcloudworks/proj-agentpacks/terraform-expert-engineer-pack@1.2.0#${COMMIT}`)).toBe(DECLARED);
    expect(catalogSelectionReference(`hybridcloudworks/proj-agentpacks/not a pack@1.2.0#${COMMIT}`)).toBeUndefined();
    expect(catalogSelectionReference(DECLARED)).toBeUndefined();
  });
});

describe.skipIf(process.platform !== 'linux')('pack sources in the knowledge index (#248)', () => {
  it('lists notes that declare a pack and none for an undeclared pack, without claiming install state', () => {
    const connection = fixture();
    writeNote(connection, 'declares.md', [{ kind: 'pack', id: DECLARED.replace(COMMIT, COMMIT.toUpperCase()) }]);
    writeNote(connection, 'unrelated.md', []);
    const index = indexVault(connection);
    expect(index.notes).toHaveLength(2);
    const declared = notesForSource(index, packKnowledgeKey(DECLARED)!);
    expect(declared.map((note) => note.id)).toEqual(['declares']);
    expect(declared[0]!.sources[0]!.state).toBe('unverified');
    expect(notesForSource(index, packKnowledgeKey(OTHER)!)).toEqual([]);
    expect(knowledgeSources(index).map((entry) => entry.key)).toEqual([packKnowledgeKey(DECLARED)]);
    expect(resolveKnowledgeSource(connection, declared[0]!, 0)).toMatchObject({ type: 'pack', state: 'unverified' });
  });
  it('excludes a note whose pack source is not a supported reference, and still refuses dot folders', () => {
    const connection = fixture();
    writeNote(connection, 'bad-pack.md', [{ kind: 'pack', id: 'someone/else/x-pack#' + COMMIT }]);
    writeNote(connection, 'dot.md', [{ kind: 'file', path: '.codex/agents/x.md', sha256: 'c'.repeat(64) }]);
    const index = indexVault(connection);
    expect(index.notes).toEqual([]);
    expect(index.diagnostics.length).toBeGreaterThan(0);
  });
});
