# ADR 0027 — The official Perplexity CLI as the subscription research lane

- **Status:** Proposed. The devil's-advocate review that [#323](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/323) requires was received on 2026-12-26 with the verdict "build after changes". The design is revised. The owner has approved a first build against a pretend client only, in a separate pull request.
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
2. **Research runs in Perplexity's cloud only.** `--device cloud` is necessary but not sufficient. This computer must not be connected as a Perplexity device, the owner must confirm the account's other devices, the session must report `target: "cloud"`, and the client starts in an empty temporary folder. The lane is never described as a guarantee, because Code Conductor cannot see a move during a run.
3. **Linked services are the customer's choice.** Connectors, saved credentials and skills on the Perplexity account do not block a run. The approval and the documentation say that Perplexity can use them. The owner chose this over refusing the lane.
4. **It has its own command, `ccon research`, with narrower authority than `ccon run`.** It takes a public question and nothing from a repository or another run. It cannot be ready, satisfy an R3 role or feed another agent. The R3 and R4 refusals stay.
5. **No file from a session is saved or applied.** Text and source links are untrusted discovery evidence. A person moves a point into other work after checking it (D-025).
6. **A prompt is submitted at most once.** A record is written before the client starts. After that there is no automatic retry or fallback, and an unfinished submission is shown before another can begin.
7. **Every run has a time limit and records its credits.** An unreadable figure is unknown, never zero. A stop is never reported as the end of spending. Running out of credits stops the assignment with a clear message.
8. **Sessions are incognito.** This keeps account memory out and leaves no local transcript. Code Conductor keeps its own copy of the evidence, because Perplexity deletes the session after a day.
9. **A person approves each start (D-059).** The approval binds the program's digest, profile, settings and check results as well as the command and prompt. "Unattended" means nobody has to do the research, not that nobody approves it.
10. **Sign-in stays in Perplexity's client (D-019).** The documented command is `perplexity login --account-only`.
11. **The lane is off by default** until the owner's checks pass. Routine use is a separate owner decision after measured test runs.

### Proposed D-017 text

> Perplexity is the primary Research Captain for discovery and synthesis. Its main lane is the official `perplexity` CLI on the owner's subscription, started in Perplexity's cloud only, for public questions, with a time limit, recorded credits, at most one submission and no file returned to the owner's computer. Manual research is the fallback when the CLI is not ready. Automated official MCP/API research stays optional and requires explicit separately billed API enablement. See ADR 0027.

## Consequences

- **Positive:** research no longer needs copying by hand; it uses the subscription the owner already pays for; each run leaves sources, credits and a protected copy of the answer behind.
- **Negative:** the client is closed source, so its behaviour can be tested but not inspected. Perplexity can change what a session may do on its side without a new client version. A device sign-in on this computer blocks the lane.
- **Cost:** Computer credits are shared with the owner's other Perplexity use. No limit per run is documented, and the cost of a typical run is not known until it is measured.
- **Security:** web pages can carry hidden instructions. The controls above keep a misled session away from the owner's computer. If services are linked, it could still try to use those. The controls do not make its answer trustworthy.
- **Compatibility:** the shared result contract gains one optional field, so the Code Workflow fixture must be refreshed (ADR 0011). Older run records stay valid.
- **Migration:** none for existing runs. Without the CLI, research stays manual, as today.
- **Rollback:** set the preferred surface back to `manual`. Recorded runs stay readable.

## Validation

Not verified against the real client. Acceptance requires:

1. the devil's-advocate review, with each objection answered (done; design section 17);
2. the owner's decision on spending in design section 16 (linked services: decided, the customer's choice);
3. the automated tests listed in the design;
4. the checks on the owner's signed-in computer listed in the design.

On acceptance, the same pull request updates D-017, adds the next free decision entry and lists this record in the ADR index. Those two files are left alone now because open pull request #317 changes both. The number 0027 follows 0026; #317 holds 0025.

## Supersedes / Superseded by

On acceptance, amends D-017 and the Perplexity line in ADR 0001. Supersedes no ADR.
