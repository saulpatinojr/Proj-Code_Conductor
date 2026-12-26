# ADR 0030 — Reviewed managed-block updates for existing knowledge notes

- **Status:** Accepted (owner-confirmed 2026-12-26)
- **Date:** 2026-12-26
- **Owner:** Repository owner
- **Scope:** One existing note in an explicitly connected local Obsidian vault ([#258](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/258))
- **Related:** D-059, D-060, D-078, D-082, D-084, D-088; ADRs 0016, 0023 and 0025

## Context

ADR 0023 authorizes creating the first notes in an empty vault, not editing
existing notes. Once people have added annotations, Code Conductor needs a
narrow way to propose an update without taking ownership of a page or treating
its content as authority. The owner accepted the managed-block design for
issue #258. Acceptance does not establish that a live host can safely commit.

## Decision

1. **One enrolled block, one explicitly selected note.** The interactive
   VS Code command requires user-scoped knowledge opt-in, a trusted local
   Linux workspace, and the repository's explicit saved connection. The note
   must be inside the connected folder; vaults overlapping the repository or
   private state, symlinks, hard links, and sensitive or oversized text are
   refused. Notes and replacements are inert data, not instructions. There is
   no background write, provider disclosure, settings bypass, or bulk update.
2. **Byte ownership.** The owner deliberately enrolls a block outside
   frontmatter using a line `<!-- code-conductor:managed sha256=<64 lowercase hex digits> -->`
   and a later line `<!-- code-conductor:managed-end -->`. The SHA-256 is of the
   exact UTF-8 bytes between the lines, including any line endings of the body,
   not of the markers. Replacement text is empty or ends in a newline. Only
   the opening digest and body may change. Everything else, including the
   closing marker, receipts, frontmatter, annotations and line endings outside
   the replaced body, is carried forward byte for byte. Missing, duplicate,
   malformed or out-of-order markers, or a digest mismatch, are refusals.
   The digest detects edits, not authorship; manually changing it is not a
   product-granted authority. No existing note is enrolled by this change.
3. **Review the exact change.** Show the exact path and the removed and added
   literal lines in plain text, with whitespace and line endings visible.
   Require a fresh explicit confirmation of the digest bound to the connection,
   note/file identity and version, old bytes and new bytes. Declining, changing
   the scope, disabling knowledge, reusing the approval, or reaching 15 minutes
   stops the operation. Re-read the whole note and recheck authorization and
   identities, including after staging; an edit even outside the block
   invalidates the preview. There are no retries or persistent approvals.
4. **Atomic commit only under verified writer exclusion.** Stage only in the
   same, descriptor-checked directory using an exclusive temporary file. Sync
   the complete bytes, preserve supported file mode and group, validate again,
   rename over the selected note, sync the parent directory and read back. A
   staging failure leaves the original and removes the scratch file when
   possible. A post-rename error is reported as an uncertain save, not as
   unchanged. Reject unsupported hosts. Do not invoke the Obsidian CLI or
   expand ADR 0023's allowlist (`version`, `vault info=path`, `create` without
   overwrite); no `eval`, plugin, delete or move commands are permitted.

   A digest recheck followed by Node's rename is not a compare-and-swap: an
   Obsidian editor, sync client, or another writer could save between the two.
   The command requires a trusted host to exclude external writes and path
   replacement for the commit, and refuses without that capability.
   A Code Conductor mutex or a lock Obsidian ignores is not sufficient. No live
   host currently provides that guarantee. Registration exposes the guarded
   entry point, not live write authority: it refuses before reading or
   previewing a note without the required capability. Do not enable a live
   writer, add a configuration toggle, or amend D-060/D-082 until the host
   demonstrates the guarantee (or a verified atomic conditional replace).
   The live host must also verify metadata preservation (including ACLs,
   extended attributes and labels) or refuse notes for which it cannot
   establish it.

## Options considered

- **Managed block (recommended):** smallest editable surface; retains the
  person's page and can be reviewed as a literal diff. Requires explicit
  enrollment and verified writer exclusion.
- **Whole-file regeneration or applying a patch to arbitrary prose:** more
  flexible but cannot establish which text belongs to the person and can
  overwrite annotations or receipts. Not proposed.
- **Separate generated note:** leaves the existing note intact but duplicates
  history and would not update the existing note. Not proposed for this slice.
- **Obsidian `create overwrite` or another existing-note CLI command:** the
  ADR 0023 surface has no digest-conditional update. Expanding it would not
  provide the conflict guarantee. Not proposed.

## Consequences and rollback

Existing notes remain read-only on current hosts. If a verified writer
is enabled later, keep a local backup or native version history before applying
an update. To revert, use the prior managed body as a new reviewed replacement
against the current note, or manually restore only the prior block and its
digest in the editor after comparing with the current annotations. Never restore
the whole old file over later edits. After an interruption, inspect the note
before retrying. An abrupt process stop before rename can leave a
`.ccon-note-*.tmp` file in the note directory; once no write is running, inspect
and manually remove that scratch file. No persistent backup, sync service, or
automatic rollback is added.

## Validation and review

- `tests/vscode/knowledge-write.test.ts` exercises exact-byte preservation,
  malformed markers and digest mismatch, sensitive content, unavailable write
  authority, confirmation refusal, changes after preview and interruption
  after staging on a disposable filesystem. It does not claim to exclude a
  running Obsidian editor or to exercise host crashes.
- Before enabling live writes, validate the commit boundary against competing
  edits (including unsaved buffers and a sync client), verify metadata
  preservation, and verify refusal and recovery through an installed Linux VSIX.
