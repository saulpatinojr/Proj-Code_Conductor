# ADR 0028 — One shared knowledge index and read-only `ccon knowledge` diagnostics

- **Status:** Proposed (owner-approved implementation of issue #255, 2026-12-26). Acceptance follows review of the pull request and a passing run on Linux.
- **Date:** 2026-12-26
- **Scope:** where the knowledge index and its safety checks live, and what the `ccon` CLI may report about a knowledge vault (issue #255, from #141 criterion 8)
- **Related:** ADR 0016 (read-only knowledge navigation), ADR 0023 (opt-in layer), ADR 0025 (receipts and review), D-078, D-082, D-084, D-087; [`docs/OBSIDIAN-INTEGRATION.md`](../OBSIDIAN-INTEGRATION.md)

## Context

The VS Code extension can connect a vault, browse it, show diagnostics and disconnect.
The CLI had nothing, because the index lived in the extension (`apps/vscode/src/knowledge.ts`)
and the connection is stored in VS Code state, which the CLI cannot and should not read.
Issue #255 asks that `ccon` report the knowledge connection, the index limits and the
diagnostics read-only, without writing anything, starting a background process or
needing Obsidian, and that the CLI and the extension share one index and one set of
safety checks. It left open whether to move the index into a shared package and under
what limits.

## Decision

1. **One shared package.** The index, its connection and path checks, its limits and the
   read-only review move unchanged into `@code-conductor/knowledge`
   (`packages/knowledge`): `src/index.ts` (index, connection validation, safety checks,
   source resolution, search) and `src/review.ts` (receipts comparison, cited results and
   the review checklist, ADR 0025). The extension keeps its import paths through two
   one-line re-export modules, so its behavior and tests are unchanged. The package
   depends only on `@code-conductor/git`, `@code-conductor/context-optimizer` (the
   descriptor-checked reader) and `yaml`; it has no VS Code or Obsidian dependency.
   **Set Up Knowledge Vault** (ADR 0023) stays in the extension: it is the only writer and
   the CLI does not offer it.
2. **One set of limits.** The scan bounds that were literals in the index become one
   exported, frozen `KNOWLEDGE_INDEX_LIMITS` (400 directory entries, 200 notes, 4 MiB
   in total, 64 KiB per file, depth 8, 8 KiB of frontmatter, 32 sources and 32 edges per
   note, 50 search results), with the same values. Both callers use it; the CLI prints it.
3. **The CLI names the vault on every call.** `ccon knowledge --vault <dir> --folder
   <vault-relative folder> [--repo <dir>]` reports on exactly that vault folder for that
   repository (default: the current directory). The CLI reads no saved connection, from
   VS Code or anywhere else, and saves none. `--vault` and `--folder` are required.
4. **Read-only, one explicit scan.** The command runs the shared `validateConnection` and
   `indexVault` once, with no metadata cache, and prints the requested and resolved
   connection, the limits, counts (notes by kind, source states, edges and broken edges,
   receipts, decision records, open actions), whether a limit was reached, and the index's
   own diagnostics. It prints no note text, title or source content. `--review` adds the
   ADR 0025 checklist (`--date` sets the review date); `--json` prints the same as JSON.
   It writes nothing in the vault, the repository or the conductor home, starts no
   background process and does not use Obsidian. Like the extension, the index runs
   `git` once, read-only, only when a note declares an issue or pull request source, to
   learn the repository's GitHub `origin`.
5. **Platforms.** The trusted-local-Linux boundary is kept. Notes are read only where an
   opened file's location can be verified (Linux, including WSL). Elsewhere the command
   touches no path: it reports `unsupported_platform` with the limits and exits 1. Windows
   and macOS support stay with #256.
6. **Exit codes.** 0 when the folder was indexed (diagnostics may still list excluded
   notes), 1 when it was not (missing or refused vault, folder or repository, or an
   unsupported platform), 2 for a usage error. Problems are the index's own fixed messages;
   a file system error is reported generically so it cannot name paths outside the request.

## Consequences

- A fix to a safety check or limit reaches both the extension and the CLI at once.
- A script, CI job or agent can check a vault without VS Code, and without being able to
  change it.
- The CLI cannot tell which vault the extension is connected to; the person says which one.
  That is deliberate: the CLI never reads or writes extension state.
- One more workspace package, wired into the root `tsconfig.json` project references and
  `package-lock.json`; the extension bundle includes it like any other workspace package.

## Validation

`tests/cli/knowledge.test.ts` runs the built CLI against fixture vaults: a connected vault
(counts, limits, and a byte-for-byte unchanged vault, repository and empty conductor home),
the review checklist, a missing vault, repository or folder and an unsafe folder, and
malformed notes (an unsupported version, a broken receipt, invalid YAML and a
credential-shaped note, each listed while the valid notes are still indexed). It also checks
that the extension's modules export the very same functions and limits as the shared package,
and, off Linux, that the command reports the platform without touching the paths. The
existing knowledge tests keep running against the extension's import paths.
