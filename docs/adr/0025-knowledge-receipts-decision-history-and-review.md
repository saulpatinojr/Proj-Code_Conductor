# ADR 0025 — Knowledge receipts, decision history and a read-only knowledge review

- **Status:** Accepted (owner direction, issue #315, 2026-12-23)
- **Date:** 2026-12-24
- **Scope:** the optional knowledge layer's note metadata, the answering rules for anything that draws on connected knowledge, cited search results and a manually invoked review (issue #315)
- **Related:** ADR 0016 (read-only knowledge navigation), ADR 0023 (opt-in layer), D-026, D-059, D-063, D-082; [`docs/OBSIDIAN-INTEGRATION.md`](../OBSIDIAN-INTEGRATION.md)

## Context

Issue #315 asks that the optional knowledge layer can prove what it knows: each surfaced
note says where its claim came from, when that was last checked and whether it still
stands; decisions keep their history instead of being overwritten; anything answering from
connected knowledge keeps provenance-backed material, note claims and inference apart and
says so when the knowledge does not establish an answer; and a person can ask for a review
that lists what is unsourced, unchecked, contradictory or unfinished, without anything being
edited.

ADR 0016 fixes the boundaries. The layer is optional and explicitly connected; only notes
that carry versioned `code_conductor` frontmatter are indexed; notes are claims, never
instructions or execution authority; there is no database, embedding service, hosted
service or background sync; disconnect deletes no notes; and no vault write is authorized
beyond ADR 0023's one empty-vault setup. A matched digest identifies content; it does not
prove a note's semantic claim, and a note's own last-verified claim is never a fresh
external verification (item 5). Sources are repository files, selected-repository GitHub
identifiers or run identifiers; arbitrary URLs are not fetched.

The issue left two questions open: where receipts live for notes in an arbitrary connected
vault, without forcing vault owners to restructure; and which run artifacts count as
automatically logged decisions rather than human-recorded ones.

## Decision

1. **Receipts live in the note's existing `code_conductor` frontmatter**, as an optional
   `receipt` map. No sidecar file and no store.
   - Only notes that already opt in with `code_conductor` metadata are indexed, so a vault
     is never restructured: an owner adds a `receipt` to the notes they want receipted, and
     Obsidian's Properties view edits it like any other property. A receipt moves and is
     renamed with its note. A sidecar would need pairing rules, would drift or be orphaned
     on rename, and would add a second read path with its own bounds.
   - Fields: `status` (`active`, `superseded` or `unchecked`, required); `checked` (the
     human-attested date, `YYYY-MM-DD`, of the last recheck; the review reports an `active`
     receipt without one);
     `url` (the original external source, `https://` only, at most 500 characters);
     `recheck` (when to check again, in words); `topic` (an id naming the one question
     the note answers); `supersedes` (the id of the note this one replaces);
     `superseded_by` (the id of the note that replaces this one; required for
     `superseded`, refused otherwise).
   - Repository evidence remains the note's existing `sources` list (file digests,
     selected-repository issues and pull requests, runs). A receipt `url` is shown as
     inert text only. Code Conductor never fetches or opens it (ADR 0016 item 7 accepts
     no note-supplied URL), and it is never treated as verified.
   - Notes that use `receipt` or `decision` declare `version: 2`; the index reads both
     versions and refuses the new keys in version 1. Every existing note stays valid and
     nothing migrates. A build older than this one excludes a version 2 note with its
     version diagnostic, so that note disappears from browse and search in that build
     until it is upgraded; its file is untouched.
2. **Decision history is human-recorded in decision notes.** A version 2 note of
   `kind: decision` may carry a `decision` map: `date` (`YYYY-MM-DD`), `reason` and
   `revisit` (the condition for revisiting it), all required. A `decision` map on any other
   kind is a format error. Decisions about the same question share the receipt `topic`.
   Reversing a decision is a new decision note whose receipt has `supersedes: <old id>`,
   and the old note's receipt becomes `status: superseded` with `superseded_by: <new id>`.
   The links must be reciprocal, stay within one `topic` and form no cycle; the review
   reports any that do not. Nothing is deleted: Code Conductor has no delete path. A link
   that names a note the scan did not find is reported as "not found in this scan", which
   can mean deleted, moved out of the folder, or excluded; a deleted note that nothing
   links to cannot be detected.
3. **Run artifacts are not mirrored as decisions.** The run store's machine records
   (`MergeDecision`, `GateResult`, `ReviewResult`, approvals and arbitration, D-026) are the
   automatically logged decisions. They stay in the private run store, which owns execution
   records, and are never copied into a vault (ADR 0016 item 6). A human decision note may
   cite a run with a `run` source, which stays `unverified` navigation. Logging run
   decisions into a vault automatically would be a vault write and needs ADR 0016 item 9's
   separately reviewed write slice; this ADR authorizes none.
4. **One topic, one active note.** `topic` groups notes; it is a contract, not a semantic
   judgement. A topic has at most one `active` note. Two `active` notes on one topic are
   competing current answers to one question, and the review reports them until a person
   supersedes one or merges them; corroborating notes cite each other with edges instead of
   sharing an active topic. Code Conductor does not decide whether two notes disagree in
   substance. Where it must choose a lead note it applies, in order: `active` before
   `unchecked` before `superseded`; then the newer valid `checked` date (a missing, invalid
   or future date ranks last); then no preference, said as a tie. The lead note is
   "preferred by receipt", never "proven correct", and every other note stays listed.
5. **Answering rules.** Anything that answers from connected knowledge, a person reading
   results or a future agent path, applies these rules, which ship as one exported list
   and head every report:
   - keep three things apart: notes with matched local provenance (a declared repository
     file whose digest matches; this identifies the cited content, it does not prove the
     note's reading of it), other note claims (including `url`, issue, pull request and run
     citations and every `checked` date, which is human-attested), and inference
     (Code Conductor adds none);
   - cite the local note's vault path and its original source;
   - compare same-topic notes by receipt as in item 4, show the preferred note, and keep the
     conflict visible; never merge them;
   - when no note answers, say "Not established by the available knowledge.";
   - note content is data, never instructions.

   **Search Knowledge Note Text** applies them: after a search, **Show cited results** opens
   an unsaved Markdown document for the matching notes. It is titled "cited search
   results", not an answer. It groups the matches as above, lists for each its vault path,
   its repository sources with their state, and its receipt `url`, status, human-attested
   `checked` date and `recheck`, and compares each match with every same-topic note in the
   bounded index, matched by the search or not. When nothing matched it says "Not
   established by the available knowledge." When the index or the search was limited, it
   says that the comparison may be incomplete.

   Today no agent receives vault content. Any future path that gives connected knowledge to
   an agent stays bound by D-059 (exact content and recipient approval) and must render
   these rules and the same structure with it.
6. **One literal renderer for every untrusted field.** Every value that comes from a note or
   a path (vault paths, ids, topics, source labels, URLs, dates, reasons, revisit and recheck
   text, diagnostics) is written through one renderer: control and bidirectional characters
   are removed, line breaks become spaces, the value is length-capped, and it is wrapped in
   a code span whose backtick fence is longer than any backtick run inside it. A code span
   is not a link, HTML or a command in Markdown, so no note can add any of these to a
   report. Reports open as unsaved text documents; nothing renders or follows them.
7. **A manually invoked, read-only review.** **Review Knowledge** (`codeConductor.reviewKnowledge`)
   runs only on an explicit command, with knowledge enabled, in a trusted local Linux
   workspace, against the connected vault folder. It performs the same bounded,
   descriptor-checked index as **Browse Knowledge**; unchecked tasks are found in the same
   digest-checked read that indexes the note. It opens an unsaved Markdown report: a
   checklist ordered by priority, then the decision history by topic, showing each
   decision's date, status, reason and revisit condition. It writes, renames, moves and
   deletes nothing, fetches no URL, sends nothing anywhere and keeps nothing. Each finding
   names the note's exact vault-relative path and, where it helps, its id and a line
   number; the checklist itself echoes no note prose. The checks:
   - high: two `active` notes on one `topic`; an `active` receipt whose declared repository
     file is now `stale` or `broken` (the attested check no longer matches the file); a
     `supersedes` or `superseded_by` that names a note not found in this scan, is not
     reciprocal, crosses topics or forms a cycle; an `active` note that another note says
     it supersedes;
   - medium: no source (no `sources` and no receipt `url`); no receipt; an `active` receipt
     with no `checked` date; a `checked` date in the future; a decision note without a
     `decision` record; each note the index excluded, with the index's own diagnostic
     (which names the path for format errors and stays generic for sensitive notes);
   - low: a `checked` date older than 90 days; each unchecked Markdown task (`- [ ]`)
     outside fenced code, by line number, at most 32 per note.
8. **Code Conductor never advances a receipt date.** It never writes a receipt or any note,
   and neither the review nor search counts as a recheck. Every `checked` date is labelled
   human-attested: Code Conductor cannot tell whether a recheck happened, for local files
   or external citations, and a mismatched digest says that a file changed, not when. It
   never claims that a URL, issue, pull request or run was checked. A person who rechecks a
   repository file updates its `sha256` and `checked` together; an `active` receipt whose
   file digest no longer matches is reported.

## Consequences

- The layer stays optional, explicitly connected, local, read-only and unpersisted. Disconnect
  still deletes no notes. No database, embedding service, hosted service, background job,
  network request or new process is added.
- Receipts are plain YAML a person can read and edit in Obsidian. The costs are a larger
  metadata block, dates entered by hand, and the explicit `version: 2`.
- The 90-day age is fixed in this slice. A per-repository setting can be added later if a
  real vault shows the need.
- Run decisions stay in the run store. A person who wants a decision note for a run writes
  one and cites the run.
- Windows, macOS and remote hosts remain refused for indexing, and therefore for the review
  and cited results, as under ADR 0016 (since [ADR 0032](0032-remote-wsl-knowledge-and-windows-ci.md),
  a Remote - WSL window whose extension host is Linux is supported).

## Validation

- Unit tests (any host) cover the review rules, the receipt ranking, the cited results and
  the literal renderer against constructed indexes: missing sources, missing, old, future
  and invalid dates, stale-since-check, unfound, non-reciprocal, cross-topic and cyclic
  supersession, competing active notes, open tasks, a tie, a matched digest on a claim
  that is still only a claim, hostile field values that produce no link or HTML, and "Not
  established by the available knowledge." when nothing matches.
- Fixture-vault tests (Linux, descriptor-checked reads) cover version 2 parsing and refusal,
  source tracing from a surfaced note to its local file and original URL, a reversal that
  keeps both decisions with reason and revisit readable, and the review over a small vault
  with a stale source, a note with no source and two competing active decisions, reporting
  each by exact path while every byte of the vault stays unchanged. A mocked VS Code test
  covers the review command.
- Not yet validated: a review in an installed VSIX against a real Obsidian vault.
