# ADR 0024 — An owner-approved R4 protected action path

- **Status:** Accepted (owner direction, 2026-12-21)
- **Date:** 2026-12-21
- **Scope:** executing R4 (destructive/production) work through `ccon r4-run`
- **Related:** AGENTS.md §5, D-083, [`docs/AUTHENTICATION.md`](../AUTHENTICATION.md#what-r4-can-do-today-ccon-r4-run), the R3 protected path (`ccon r3-run`)

## Context

AGENTS.md defines R4 as R3 plus explicit human approval before external side effects, and
AUTHENTICATION.md lists the sequence: validate identity, prepare plan/diff/evidence, stop,
obtain explicit human approval, execute only the approved action, record the result. Until
now no route implemented it: `ccon run` and `ccon r3-run` refused R4.

Owner direction (2026-12-21): implement the R4 path mirroring the R3 design. Live cloud work
additionally needs a specific target, identity, operation and recovery authorization; no
live action may be inferred from broad approval.

## Decision

1. `runProtectedR4Action` / `ccon r4-run` is the only R4 route. `ccon run` keeps blocking R4.
2. An R4 action is a declaration naming one target, the acting identity, the exact operation
   and parameters, the blast radius and the recovery plan. Any missing or unknown field refuses.
3. Plan first: the identity is checked read-only and the plan is prepared with no side effect
   and recorded with its digest. Execution requires the owner-reviewed plan digest.
4. Approval binds the declaration, observed identity, operation, blast radius, recovery,
   plan digest, owner Hello key fingerprint and expiry. It needs an interactive terminal
   confirmation and a fresh owner Windows Hello signature over that binding (the R3 enrolled
   key and fingerprint, with an R4-specific digest). Agents can verify, never approve.
5. Drift or expiry after approval refuses without spending the one-use grant; once execution
   starts the grant is spent, failures and ambiguous results run recovery, and retries need a
   new plan and approval. Every run writes a manifest.
6. Adapters are narrow (`checkIdentity`, `plan`, `execute`, `verify`, `recover`). Only the
   owner-local `local-marker` canary adapter can execute. Cloud adapters exist only as refused
   placeholders; adding a live cloud adapter needs a new owner authorization of a named
   target, identity, operation and recovery, and its own review.

## Consequences

- R4 can be exercised end to end on an owner workstation with a reversible local side
  effect (`tests/r4-harness/Start-R4Canary.ps1`) before any production target exists.
- The grant is in-process only; it cannot be reused by another process or after restart.
- The Windows Hello step reuses the R3 harness module and is unverified on a host until the
  owner runs the canary. Same-user tampering remains out of scope, as for R3.
- Verification update (2026-12-22): the owner ran the canary on the owner's host from main at
  `12ddc9c`, and it completed, including the Windows Hello step and recovery. See
  [owner verification](../HANDOFFS.md#owner-verification-and-scenarios-2026-12-22).
  The decision is unchanged.
