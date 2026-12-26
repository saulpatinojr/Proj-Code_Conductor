# ADR 0033 — Reviewed pack presets

- **Status:** Accepted (owner-approved)
- **Date:** 2026-12-26
- **Scope:** [#247](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/247)
- **Decision register:** D-092

## Context

A public pack catalog tells an architect what exists, but not which packs might
fit the current repository. The recommendation should be explainable without
reading source code, starting a provider, or relaxing the approval boundary for
APM changes.

## Decision

Agent Packs reviews and versions one `pack-presets.yml` at the root of its
[source repository](https://github.com/saulpatinojr/Proj-Agent_Packs). Architect
Code Conductor reads it from the public `hybridcloudworks/Proj-AgentPacks` mirror
at the exact commit used for the catalog manifest. There is no local override or
second copy of the mapping. A missing file is normal and yields no suggestions.
An invalid file is rejected as a whole; catalog discovery and manual pack
selection remain available.

Version 1 accepts at most 100 entries in `presets`. Each entry has a unique `id`,
one to five distinct pack names, a plain-text `reason`, and `signals.files`
containing one to ten relative globs. No extra keys are allowed. Only literal
segments, `*` within a segment and `**` as a whole segment are supported. A
bounded scan reads names only, skips links, `node_modules` and dot-directories
other than `.github`, and sends no local paths to GitHub. A match is evidence
that a filename fits a pattern, not a claim about the file's contents. Only
packs with versions in the discovered catalog are suggested.

In the VS Code **Plan pack install** picker, **Suggested packs** is opt-in.
It shows reasons and example paths. Choosing an eligible pack selects the
existing add or update plan path; catalog candidates without a reviewed pin
remain informational. The same saved-plan review, digest verification and
explicit terminal approval remain mandatory; selection itself neither installs
nor approves anything. `ccon apm-catalog --suggest` lists matches read-only.

## Consequences and rollback

This keeps the mapping with its publishers and avoids a duplicated hard-coded
map. The trade-offs are an optional public GitHub read and incomplete discovery
when version tags or local scans hit their limits. A 64 KiB file cap, bounded
requests and signal scans, and plain diagnostics keep that cost limited.
There is no global install, saved preference, migration or change to basic
use without APM. A bad publisher rule can be reverted in Agent Packs;
withdrawing the file stops suggestions without altering the manual flow.
Hard-coding a map here or adopting a dynamic planner was rejected: the former
would drift from Agent Packs, and the latter would expand installation authority.

## Validation

Before locking D-092, verify the mirrored version-1 file at the same immutable
ref as the catalog and check schema rejection, absent-file handling, matches,
non-matches and unknown-pack handling. In a trusted Linux or WSL workspace,
declining must leave plans empty, and choosing an eligible pack must open the
existing plan review without applying it. Revisit on schema changes or a
separately reviewed expansion of the install allowlist.
