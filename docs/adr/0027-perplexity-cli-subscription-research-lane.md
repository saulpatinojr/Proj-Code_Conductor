# ADR 0027 — The official Perplexity CLI as the subscription research lane

- **Status:** Accepted. The devil's-advocate review was received and answered on 2026-12-26, the owner decided the open questions the same day, and the first real runs passed on the owner's computer.
- **Date:** 2026-12-26
- **Scope:** how a researcher assignment runs on the owner's Perplexity subscription without a person doing the research by hand
- **Amends:** D-017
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
11. **The lane is off by default** until a person sets it up on their computer. Each question then needs its own approval.

### D-017 text

The amended decision is in [`docs/DECISIONS.md`](../DECISIONS.md).

## Consequences

- **Positive:** research no longer needs copying by hand; it uses the subscription the owner already pays for; each run leaves sources, credits and a protected copy of the answer behind.
- **Negative:** the client is closed source, so its behaviour can be tested but not inspected. Perplexity can change what a session may do on its side without a new client version. A device sign-in on this computer blocks the lane.
- **Cost:** Computer credits are shared with the owner's other Perplexity use. No limit per run is documented, and longer research will cost more than the short first runs (see Validation).
- **Security:** web pages can carry hidden instructions. The controls above keep a misled session away from the owner's computer. If services are linked, it could still try to use those. The controls do not make its answer trustworthy.
- **Compatibility:** the shared result contract gains one optional field, so the Code Workflow fixture must be refreshed (ADR 0011). Older run records stay valid.
- **Migration:** none for existing runs. Without the CLI, research stays manual, as today.
- **Rollback:** set the preferred surface back to `manual`. Recorded runs stay readable.

## Validation

Done:

- The devil's-advocate review, with each objection answered (design section 17).
- Automated tests against a pretend client, listed in the design. They are skipped on Windows.
- Three approved runs on the owner's Windows computer on 2026-12-26 with client 2026.12.25. Each started in the cloud, ran incognito and ended normally. Setup and one question completed.

- First cost figure: the account's free usage counter went from 44 to 78 credits across those three runs, about 11 each. They were short questions, and usage may still have been settling.

Not verified with the real client:

- credits in the run record: every run reported 0, marked by Perplexity as not final, so the usage page is the figure to trust;
- the time limit, Ctrl+C, running out of credits, and whether agents a session started also stop.

If one of these happens, a person looks at the Perplexity session before asking again.

## Supersedes / Superseded by

Amends D-017 and the Perplexity line in ADR 0001. Supersedes no ADR.
