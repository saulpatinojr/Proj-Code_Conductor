# ADR 0026 - Durable repository identity for VS Code runs

- **Status:** Accepted (repository owner)
- **Date:** 2026-12-24
- **Scope:** VS Code Runs and commands scoped to a selected repository
- **Related:** D-085, [#260](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/260)

## Context

A checkout path can be reused by an unrelated repository. Path-only matching
then lists the earlier repository's runs and allows actions from those records.
The alternative of a checkout-local ID or a Git common-directory timestamp does
not survive re-cloning. A remote URL can be absent, changed or reused, and is
not enough to establish identity.

## Decision

Record the sorted, deduplicated set from `git rev-list --max-parents=0 HEAD` in
every new native run manifest, including dry runs. Match only an exact nonempty
root set. A normalized network `origin` URL is recorded when available and
shown in the run summary for comparison. It excludes user information, query
and fragment, and is never used to allow or deny a match. Local paths and
unsupported remote formats are omitted. Reads use the existing bounded, local
Git execution controls; no identity file is written in the checkout. Refreshing
Runs with a recorded root set uses background local Git reads, not client
discovery, a provider, APM or MCP.

- Matching history at the original canonical path can use the existing run
  actions. At a different path the run remains visible but read-only: recorded
  commands and worktree paths may still point to the original checkout.
- A missing field in a historical or imported record means **path-matched;
  identity unverified**. Show only a canonical path match and offer only the
  read-only summary. Do not backfill identity from today's checkout.
- Shallow clones and repositories with no commits record an empty root set,
  as do failed or bounded-out identity reads. VS Code hides these runs rather
  than matching them by path. Their records remain in the private store for
  explicit CLI lookup. Restricted Mode does not run Git for identity lookup.

## Consequences

A move or complete re-clone preserves identity; unrelated replacement does
not. Forks and other repositories with an identical set of roots still match:
this is lineage, not hosting identity or authentication. The recorded origin
may help a person distinguish forks, but does not disambiguate them in code.
Changing `HEAD` to unrelated history, rewriting a root, or joining independent
histories can change the set and hide earlier runs.

## Validation

The Git-backed scoping test covers unrelated replacement at the same path, a
move, a re-clone, legacy and empty records. The cockpit test covers refusal of
stale direct commands and legacy actions. The red check used the original
path-only guard against two real repositories with different root commits at
the same reused pathname: it returned `true` where the test required `false`.
