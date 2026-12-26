# ADR 0027 — The official Perplexity CLI as the subscription research lane

- **Status:** Proposed. Waiting for the ChatGPT devil's-advocate review that [#323](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/323) requires before any build. Nothing here is implemented.
- **Date:** 2026-12-26
- **Scope:** how a researcher assignment runs on the owner's Perplexity subscription without a person doing the research by hand
- **Amends on acceptance:** D-017
- **Related:** D-010, D-011, D-018, D-019, D-024, D-025, D-041, D-059, D-075; ADR 0001, ADR 0009, ADR 0011; closed issue #17
- **Design:** [`docs/proposals/323-perplexity-cli-research-lane.md`](../proposals/323-perplexity-cli-research-lane.md)

## Context

D-017 makes Perplexity the Research Captain and keeps its subscription mode human-in-the-loop, because in September 2026 there was no official way to automate a subscription. ADR 0001 and issue #17 named the condition for changing that: an official, subscription-backed automation interface.

Perplexity published one on 2026-12-16. `perplexity computer exec` runs one prompt without a user interface, signs in with the Perplexity account and spends Computer credits, not API credits. The condition is met. The owner has approved adopting it.

Four facts shape the decision. The first three come from Perplexity's documentation at commit `5957a8f`, read on 2026-12-26; the last comes from this repository at `6bf30ce`.

1. **`--device cloud` chooses only where a session starts.** Computer can later move a session to a connected device by itself. The device's switch mode decides whether it asks first.
2. **A Cloud session loads the account's connectors, saved credentials, skills and memory.** No documented `exec` flag turns connectors off. A connected GitHub account could therefore reach a repository without touching the owner's computer.
3. **No per-run credit limit is documented.** The time limit is the only documented bound on one run.
4. **`ccon run` cannot reach this lane today.** Only R3 and R4 include the `researcher` role, and `ccon run` refuses both before any provider starts.

## Decision

1. **The official `perplexity` CLI becomes the main Perplexity lane.** Manual handoff stays as the fallback. The separately billed MCP/API lane is unchanged: off by default and listed only with `--allow-api`. `pplx`, the API-key tool, is not used.
2. **Research runs in Perplexity's cloud only.** `--device cloud` is necessary but not sufficient, so the lane also requires that:
   - this computer is not signed in or connected as a Perplexity device;
   - the session reports `target: "cloud"` when it starts, or it is stopped;
   - the client starts in an empty temporary folder, never in a repository or worktree.
3. **The lane is refused while the account has connectors or saved credentials.** This is the default until the owner decides otherwise (open question 2 in the design).
4. **No file from a session is saved or applied.** Only text and source links come back. They are recorded as untrusted discovery evidence, and D-025 still decides what may be relied on.
5. **A prompt is never sent twice automatically.** This lane has no automatic retry.
6. **Every run has a time limit and records its credits.** A credit figure that cannot be read is recorded as unknown, never as zero. Running out of credits stops the assignment with a clear message; it does not fall back to another lane.
7. **Fallback to manual happens only when nothing was started.** Once a session may exist, a person opens that session instead.
8. **Sessions are regular, not incognito.** Incognito sessions are deleted after a day, which would remove both the source record and the only safe way to continue an interrupted, already paid run. The cost is that account memory can influence a session, so turning memory off is a documented setup step.
9. **A person still approves each start (D-059).** "Unattended" means nobody has to do the research, not that nobody approves it.
10. **Sign-in stays in Perplexity's client (D-019).** The documented command is `perplexity login --account-only`.
11. **The lane gets its own command, `ccon research`.** The R3 and R4 refusals in `ccon run` stay as they are (open question 1 in the design).

### Proposed D-017 text

> Perplexity is the primary Research Captain for discovery and synthesis. Its main lane is the official `perplexity` CLI on the owner's subscription, running in Perplexity's cloud only, with a time limit, recorded credits, no automatic retry and no file returned to the owner's computer. Manual research is the fallback when the CLI is not ready. Automated official MCP/API research stays optional and requires explicit separately billed API enablement. See ADR 0027.

## Consequences

- **Positive:** research no longer needs copying by hand; it uses the subscription the owner already pays for; each run leaves sources, credits and a session link behind.
- **Negative:** the client is closed source, so its behaviour can be tested but not inspected. Perplexity can change what a session may do on its side without a new client version. Refusing connectors and device sign-in may be inconvenient if the owner uses them elsewhere.
- **Cost:** Computer credits are shared with the owner's other Perplexity use. The cost of a typical research run is not known until it is measured.
- **Security:** web pages can carry hidden instructions. The controls above limit what a misled session can reach. They do not make its answer trustworthy.
- **Compatibility:** the shared result contract gains one optional field, so the Code Workflow fixture must be refreshed (ADR 0011). Older run records stay valid.
- **Migration:** none for existing runs. Without the CLI, research stays manual, as today.
- **Rollback:** set the preferred surface back to `manual`. Recorded runs stay readable.

## Validation

Not implemented and not verified. Acceptance requires:

1. the devil's-advocate review, with each objection answered;
2. the owner's answers to the design's open questions;
3. the automated tests listed in the design;
4. the checks on the owner's signed-in computer listed in the design.

On acceptance, the same pull request updates D-017, adds the next free decision entry and lists this record in the ADR index. Those two files are left alone now because open pull request #317 changes both. The number 0027 follows 0026; #317 holds 0025.

## Supersedes / Superseded by

On acceptance, amends D-017 and the Perplexity line in ADR 0001. Supersedes no ADR.
