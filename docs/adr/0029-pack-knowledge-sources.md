# ADR 0029 - Notes can declare a pack by its package reference

- **Status:** Proposed, pending owner confirmation. The owner asked for issue #248 and was unavailable to approve this knowledge-model change; the coordinating session proceeded on its recommendation (yes, as navigation only). Confirm or reject before release.
- **Date:** 2026-12-26
- **Scope:** optional knowledge layer; Packs view and catalog selection in the VS Code cockpit
- **Amends:** ADR 0016 (items 4, 5 and 7, and the source limits)
- **Related:** D-089, D-082, ADR 0015, ADR 0023; [#248](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/248), [#142](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/142)

## Context

Issue #142 criterion 7 asks that packs link to the notes about them. The Packs view
lists notes that declare `apm.yml`, so the link exists only at the manifest level.
A note cannot name one pack: the pack's projected files live under dot folders
such as `.codex/`, which the knowledge index refuses as `file` sources, and
ADR 0016 has no pack source kind. A catalog entry that is not installed has no
file at all, so notes about a candidate cannot be reached from the catalog.

## Decision

1. Add a `pack` source kind to the note frontmatter: `{ kind: pack, id: <reference> }`.
   The identifier is a package reference of the form
   `hybridcloudworks/Proj-AgentPacks/<pack>#<40-hex-commit>`, validated by the same
   rule the pack inventory applies to `apm.yml` dependencies
   (`packages/apm-adapter/src/pack-reference.ts`). Any other value excludes the note
   with the existing unsupported-source diagnostic.
2. A pack source is navigation only. Its state is always `unverified`. Indexing
   reads no package, lock, catalog or network resource for it, and its presence
   claims no install, lock, audit, trust or runtime state. Opening the source shows
   the reference with that statement and offers the read-only pack inventory.
3. Matching is by the exact reference, ignoring case. A pack row lists notes that
   declare its declared reference; a validated catalog selection lists notes that
   declare the reference the catalog reports for it
   (`hybridcloudworks/Proj-AgentPacks/<path>#<commit>`). A note about another
   commit of the same pack is not listed; it remains reachable by source.
4. The links appear only when knowledge is on (D-082) and the host can index it
   (trusted, local, Linux). Otherwise nothing is shown.
5. Unchanged: the refusal of dot-folder and other unsafe `file` paths; version 1
   and version 2 frontmatter (a note without a pack source is read exactly as
   before); the fixed native destinations of ADR 0016 item 7 and its amendment.

## Consequences

Notes about installed packs and about catalog candidates become reachable from
the Packs view and the catalog selection, without making notes evidence. A pack
update changes the commit, so notes pinned to the previous commit stop matching
that row; this keeps the link honest about which reference a note describes.
A note that declares a pack is rejected by an older Code Conductor that does not
know the kind, as any unsupported source already is.

## Validation

`tests/vscode/pack-knowledge.test.ts` covers a declared pack, an undeclared pack,
an unsupported reference, the unchanged dot-folder refusal, knowledge off and
unsupported hosts, and catalog selection mapping. The index tests run on Linux
only, like the other knowledge index tests.
