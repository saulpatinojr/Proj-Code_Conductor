# ADR 0032 — Knowledge in a Remote - WSL window, and Windows CI for the knowledge tests

- **Status:** Accepted (owner-approved, 2026-12-26)
- **Date:** 2026-12-26
- **Scope:** which VS Code hosts may use the optional knowledge layer, and how the knowledge and URI tests run on Windows (issue #256)
- **Amends:** [ADR 0016](0016-local-first-knowledge-navigation.md) (host limitation), and the host rule that [ADR 0023](0023-optional-knowledge-layer-via-obsidian-cli.md), [ADR 0025](0025-knowledge-receipts-decision-history-and-review.md), [ADR 0029](0029-pack-knowledge-sources.md) and [ADR 0031](0031-agent-related-knowledge.md) inherit from it
- **Decision register:** D-091
- **Related:** ADR 0007 / D-070 (descriptor-bound reads), ADR 0028 / D-087 (`ccon knowledge`); [`docs/OBSIDIAN-INTEGRATION.md`](../OBSIDIAN-INTEGRATION.md)

## Context

Knowledge reads bind each opened file to its checked path through the kernel's
path for the open descriptor (`/proc/self/fd`). Only Linux exposes that to Node, so
ADR 0016 refused indexing on Windows, macOS and every remote host. The extension
enforced this as "trusted, not remote, Linux", which also refused VS Code's
Remote - WSL window. In that window the extension host runs inside the WSL
distribution: `process.platform` is `linux`, `/proc` is the distribution's, and the
same descriptor check runs unchanged. The package-level check (`ccon knowledge` and
the shared `@code-conductor/knowledge` reads) already accepted WSL, because it tests
only the platform.

CI ran on Ubuntu only. The Windows URI and path-encoding tests had passed only on a
workstation (2026-12-13), and the refusal paths that run only where indexing is
refused were never exercised in CI. The full suite exhausts memory on a Windows
workstation.

## Decision

1. **Supported hosts.** The knowledge layer (connect, browse, search, review, set up,
   source navigation, pack and agent related knowledge) is available in a trusted
   workspace whose extension host is Linux and that is either a local window or a
   Remote - WSL window (`vscode.env.remoteName === 'wsl'`). One shared predicate,
   `knowledgeHostProblem` in `apps/vscode/src/knowledge-host.ts`, decides this for
   every surface.
2. **Still refused, in plain words.** Every other remote (`ssh-remote`,
   `dev-container`, `attached-container`, `codespaces`, `tunnel`, and any name not
   exactly `wsl`), a `wsl` window whose extension host is not Linux, native Windows,
   macOS and an untrusted workspace are refused before any repository prompt or file
   access. The message names the supported hosts and the reason, including the
   remote's name with anything but letters, digits and `._+-` removed.
3. **Safeguards unchanged.** WSL support adds no new read path. Descriptor-checked
   reads, symlink and canonical-path refusal, single-hard-link checks, traversal and
   size limits, credential-shaped content refusal, dot-folder refusal and
   click-time rechecks are the same code as on local Linux. A vault on a Windows
   drive mounted into WSL (`/mnt/c/...`) is read with those same checks; where the
   mount cannot satisfy one, the read is refused, never weakened. **Set Up Knowledge
   Vault** in WSL runs only an `obsidian` executable on the WSL `PATH` that passes the
   existing ownership checks; otherwise it stops as it does on local Linux.
4. **`ccon knowledge`.** The CLI runs where it is started and keeps its Linux rule
   (Linux, including WSL), unchanged.
5. **Windows CI.** The `Code Conductor CI` workflow gains a `knowledge-windows` job on
   `windows-latest`: `npm ci --ignore-scripts`, `npm run typecheck`, then Vitest on
   the knowledge, pack-knowledge and CLI knowledge test files, and in a separate
   process `tests/vscode/extension-events.test.ts` (the cockpit's knowledge
   navigation, external-opener and remote-host refusal tests), the same set run on
   Windows on 2026-12-13 for #141. It has a 30-minute bound, read-only `contents`
   permission, the same pinned actions and no secrets. Linux-only tests stay
   `skipIf` and are reported as skipped; on Windows the refusal tests and the URI
   and Windows path-encoding tests run instead.
6. **Native Windows and macOS indexing stay unsupported.** Neither has a
   descriptor-to-path check Node can use, so neither is enabled by this ADR.

## Consequences

- People who work through Remote - WSL can use the knowledge layer with the same
  protections as local Linux.
- SSH, container, Codespaces and tunnel windows remain refused. Their hosts may be
  Linux, but a remote filesystem or a container's mounts need their own validation.
- Windows CI shows the URI and refusal tests passing on Windows, but it is not
  evidence of Windows indexing, which remains refused.
- Tests: `tests/vscode/pack-knowledge.test.ts` covers the rule (WSL allowed on Linux,
  other remote names refused, a `wsl` name on a non-Linux host refused, plain
  messages); `tests/vscode/extension-events.test.ts` covers a WSL window reaching a
  pack's related note and the remote refusal message.

## Validation

D-091 is VALIDATE until: the `knowledge-windows` job has passed on a pull request;
the Linux suite passes with the new host tests; and a Remote - WSL window has
connected, browsed and opened a note from an installed VSIX, with the evidence
recorded. Until then, WSL knowledge support is implemented but not validated on a
real Remote - WSL window.
