# Design: the Perplexity CLI research lane

**Status:** Revised after the devil's-advocate review of 2026-12-26. The owner's decisions are in section 16; spending is still open. The build is a separate pull request (#325), off until a person sets it up.
**Ticket:** [#323](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/323). **Decision record:** [ADR 0027](../adr/0027-perplexity-cli-subscription-research-lane.md), Proposed.
**Baseline:** this repository at `6bf30ce`; Perplexity's documentation at `perplexityai/perplexity` commit `5957a8f`, read 2026-12-26.

Statements marked **[doc]** come from Perplexity's documentation and have not been tried. The CLI was first run on 2026-12-26; section 14 says what that showed. Codes such as B05 refer to the review; section 17 answers each one.

## 1. Goal

A public research question runs on the owner's Perplexity subscription, in Perplexity's cloud, and comes back as text and source links. It cannot put files on the owner's computer, be sent twice by the software or hide its cost.

**Out of scope:** research on a connected computer, repository or customer material, modifying work, the paid MCP/API lane, GPU sessions, automations, Teammates, and passing research to another agent automatically.

## 2. What the current code does, and what must change

| Today | Why it matters | Change |
|---|---|---|
| Only R3 and R4 plans include `researcher` (`config/risk.yaml`), and `ccon run` refuses both before any adapter (`packages/runtime/src/execute.ts:288` for R3) | An adapter alone would never run | Add `ccon research` (section 3) |
| The runtime tries a failed assignment twice (`execute.ts:490`) | A second try sends the prompt again and pays again | No automatic retry for this lane |
| An `assignment.started` event is written before a client starts, but nothing looks for starts that never finished | A crash could hide a session that is still spending | A submission record that later runs check (section 8) |
| A missing `CC_RESULT_JSON` line counts as failed | A formatting slip would cost a full run | Keep the answer and ask a person |
| `assignmentPrompt` tells the agent to read `AGENTS.md` | A Cloud session loads no instruction files **[doc]** | A separate, smaller research prompt |
| The prompt is a command argument and standard input is closed (`packages/adapters/src/index.ts:323`) | Arguments show in process lists and have length limits | Send the prompt on standard input |
| Output keeps only its last 256 KiB (`appendTail`, `index.ts:258`) | A long run would lose the session ID | Read events as they arrive, within limits |
| A plan's surface comes from configuration only (`planner.ts:84`) | It cannot choose manual when the CLI is absent | `ccon research` chooses the lane itself |
| `harness-smoke` asks the client to read a local file, and trust is bound to the version text only | A Cloud session must not be able to do that, and a different program can report the same version | A separate research smoke test, bound to more than the version (section 11) |

## 3. How a run is started, and its authority

`ccon research [--execute] [--lane auto|cli|manual] [--timeout-minutes N]`, with the question typed at a prompt or sent on standard input. There is no option that puts the question in the command line, where process lists and shell history would show it (N18).

**The authority is narrower than `ccon run`, and code enforces it (B04):**

- It accepts a question, acceptance criteria and constraints. It accepts no repository, file, run, handoff packet or assignment, and no risk class.
- It records one run with one `researcher` assignment whose authority is only `observe` and `recommend`. It creates no worktree and runs no gate, so under D-075 it can never be `ready`.
- Nothing can depend on it, so its result never enters a handoff packet (B10).
- It cannot satisfy a role in an R3 run, and it carries no approval to one.
- `ccon run` keeps refusing R3 and R4.

Software cannot tell whether a question describes something confidential. The credential scan catches obvious secrets, and the approval asks the person to confirm that the question is fit to send to Perplexity.

**Lanes:** `auto` (the default) uses the CLI when every check in section 5 passes, otherwise manual. `cli` reports a failed check and stops. `manual` never runs the Perplexity program at all, not even to ask its version. Without `--execute`, only the plan is shown.

## 4. The command

```text
perplexity computer exec --json --usage --device cloud --incognito --no-project
  --no-save-assets --on-interaction fail --timeout 20m -
```

The working folder is a new, empty, private temporary folder.

| Choice | Reason |
|---|---|
| `--device cloud` | The default is this computer **[doc]** |
| `--incognito` | No account memory, no local transcript, no usage events; deleted after a day **[doc]** (section 15) |
| `--no-project` and an empty folder | A session started in a GitHub checkout is filed in a Project with that repository attached **[doc]** |
| `--no-save-assets` | Overrides a saved "save files automatically" setting **[doc]** |
| `--on-interaction fail` | Stops at most requests for a device, connector or credential. One kind continues; see section 6 |
| Never `-C`, `--add-dir`, `--attach`, `--allow-home`, `--gpu`, `--worktree`, `--resume` | Each adds local files, cost or another session's context |

**Settings.** `PERPLEXITY_CLI_CONFIG` changes only the settings file, not the sign-in **[doc]**. The adapter points it at a small file that Code Conductor writes for each run: device `cloud`, no saved transcripts, no automatic Project. The owner's own settings are neither read nor changed, so they cannot drift between the check and the start (B09, N15).

**Environment.** `providerEnvironment()` already removes `PERPLEXITY_API_KEY`; that stays. `PERPLEXITY_CLI_DISABLE=update-check,telemetry,projects` is set. `PPLX_HOME` selects the sign-in profile, so it is refused when it is relative or resolves into a repository, including through a symbolic link or Windows junction.

**Prompt.** It carries the question, criteria, constraints, role rules and result format, and nothing about the repository. If it contains something that looks like a credential, the run is refused.

**Approval (D-059).** One person approves, once, for one start. The approval binds the exact command, the prompt digest, the program's path, version and SHA-256 digest, the sign-in profile, the settings digest and the check results. Its text says that the question goes to Perplexity's cloud, the time limit, and that no spending limit applies to one run. It also covers one stop request (section 8).

## 5. Checks before starting

They run in this order and the first failure ends them. None of them sends a prompt. They run once before the approval and again after it, immediately before the start; any difference refuses the run (B09). A change in the instant between the second check and the start cannot be ruled out.

| # | Check | Passes when |
|---|---|---|
| 1 | The program is found on an absolute `PATH` entry | it resolves to a file outside any repository, and `--version` answers |
| 2 | The research smoke test is current | same program digest, version and account, and not older than 30 days |
| 3 | `perplexity account status --json` and `perplexity computer status --json` | both exit 0 and are recognised |
| 4 | `perplexity login --status` | exit **3** *and* `{"state":"sign_in_required"}`: this computer is not signed in as a device |
| 5 | `perplexity device list --json` | no saved or running connection |
| 6 | The owner's account confirmation | given in the last 30 days (below) |

An answer that is not understood, looks cut short or offers another page counts as a failure. The message gives the reason and next step.

**Linked services are the customer's choice.** Services, saved logins and skills on the Perplexity account do not block a run. The approval says that Perplexity can use them, and the documentation explains when that matters.

**The account confirmation (B01, B11).** Some things can be seen only on Perplexity's website. A person confirms them at the terminal, and the confirmation expires:

- every device on the account, including the Perplexity desktop app, is set to **Never**, or there are no devices;
- automatic credit purchases are off, or the cost is accepted.

It is a person's statement, and the run record says so. It is not proof.

## 6. Cloud only: what is enforced and what is not

| Layer | Control | Strength |
|---|---|---|
| Start | `--device cloud` | Fixes where the session starts, nothing more |
| This computer | Checks 4 and 5 | Prevents, for this sign-in profile |
| Other devices | The owner's confirmation. A device on *Ask first*, the default, needs approval **[doc]**, which ends the run | A person's statement; only *Automatically* would allow a silent move |
| Local folder | Empty temporary folder, no path arguments | Prevents |
| First event | `target` must be `cloud`, with no `working_directory` | Detects, then stops |
| Files | `artifact` and `diff` items are recorded, never fetched or applied | Prevents |

**An action to finish on the web** (`external_action`) continues under both interaction settings **[doc]** (B02). The adapter treats it as a containment event: it asks for a stop, marks the answer as quarantined and needs a person. The same applies to a wrong `target`, a `diff`, an `artifact` that links to an automation, and a session identity that changes.

**What remains outside our control:**

- A move during a run. The documented event list has no event for a device change.
- What a Cloud session did before the adapter saw an event.
- Perplexity's own isolation. It is their promise, not something this repository can test.

So the lane is described as "started in the cloud, with every known route to a device closed", never as "guaranteed cloud-only".

## 7. Reading the result

- Events are read line by line with limits on line size, event count and total size. Order, session identity and the final event are checked. A conflict makes the result ambiguous, which needs a person.
- An unknown field is ignored. An unknown `schema_version` means the result is not trusted.
- The answer is the last completed `answer_markdown` item. Notes, steps and tool output are never read as the result.
- The answer and sources are stored in the run's owner-private folder with a SHA-256 digest.
- Each `sources` item becomes evidence of kind `agent_output` with its address in `uri`. Addresses are shown as plain text and never opened by Code Conductor. Sign-in details are refused, sensitive query values are removed, and addresses on private networks are marked (N14).
- `sources` items carry no date **[doc]**. The prompt asks for each date; a missing one is recorded in `notVerified`.
- An address in the answer that is not in `sources` is marked as not listed by the client.
- If the result line is missing or invalid, the answer is kept and a person decides. Nothing is resent.

**Using the research (B10).** The stored answer is discovery material. A person moves a point into other work by checking it against official documentation or the repository (D-025) and writing it in their own task. A digest shows that text has not changed. It does not show that the text is true or safe to follow.

## 8. Never paying twice, and stopping

**Before the start,** the adapter writes a submission record: run, time, prompt digest and "about to send". It is created so that a second process cannot create it again, and it uses up the approval. If the record cannot be written, nothing starts (B06).

**The rule for "did it start?" (B05):** once the `exec` process has been launched, the answer is *yes* or *unknown*, never *no*. After that there is no automatic manual fallback and no retry, whatever the exit code. Manual fallback comes only from the checks in section 5.

**After a crash,** the submission record is still there. `ccon research` shows any unfinished submission first, with its link if known, or tells the person how to look for it (`perplexity computer session list --incognito`). Starting another run then needs a fresh approval that names the unfinished one.

**Time.** The default limit is 20 minutes and the maximum is 60. The CLI's own `--timeout` ends the run first; Code Conductor's timer is one minute longer.

**Stopping.** Closing the local program does not end a session **[doc]**. If no final event arrived and the ID is known, the adapter runs `perplexity computer session stop <id> -y` once. Stopping is documented for the running turn. Agents that the session started may continue (B07), so the record says "stop requested" or "turn stopped", and never that spending has ended.

**Out of credits is a pause.** Perplexity's help pages say that a task which runs out of credits pauses and can be resumed when credits are available. A run that ended with exit 9 may therefore continue later if credits are added, so its session should be looked at or deleted first. This is documented, not tried.

## 9. How each ending is handled

One function in the adapter classifies endings, and everything else uses its answer. All rows are after the `exec` launch, so none falls back or retries.

| Ending | Status | What the person is told |
|---|---|---|
| 0 with a valid result and no containment event | `completed` | Credits and sources |
| 0 otherwise | `awaiting_external` | The answer is kept; read it and decide |
| 5, needs input | `awaiting_external` | Open the session |
| 9 or code `credits_exhausted` | `blocked` | The credit message below |
| `turn.failed` with `exhausted` but no billing code | `blocked` | Perplexity ended the run as "exhausted" without saying why (N12) |
| 3, 4, 6 or 8 | `blocked` | Sign in, no access, or update; check for a session before trying again |
| 7, or 1 with `status_unavailable` | `blocked` | It may have started; check before trying again |
| 124, time limit | `failed` | What is known about the stop |
| 129, 130, 131, 143, interrupted | `cancelled` | What is known about the stop |
| Any other code, or no exit status | `failed` | It may have started |

Exit 2 means an argument was refused and is reported as an adapter defect. If the event code and exit status disagree, the stricter row is used.

The message for exit 9 is: "Perplexity stopped this research because the account is out of Computer credits or over a spending limit. Nothing was retried. Check billing on perplexity.ai, or run the question again with `--lane manual`."

When a check in section 5 fails in `auto`, the result has `surface: manual`, `billingChannel: manual`, status `awaiting_external` and the reason. It never says that research ran.

## 10. What the run record gains

One optional field on a result, written by the runtime only. `ccon import` drops it. The assignment's existing `surface` already says which lane was used (`cli`, `manual` or `mcp_api`), so the field does not repeat it.

```ts
research?: {
  fallbackReason?: string;
  client?: { version: string; sha256: string };
  sessionId?: string;
  sessionUrl?: string;
  target?: 'cloud' | 'here' | 'machine' | 'unknown';
  started: 'no' | 'yes' | 'unknown';
  stop?: 'not_needed' | 'requested' | 'turn_stopped' | 'unknown';
  quarantined?: string;
  exitCode?: number | null;
  errorCode?: string;
  privacyState?: string;
  timeLimitSeconds?: number;
  credits?: { session: number | null; turn: number | null; estimated: boolean; stable: boolean; observedAt: string };
}
```

- The two credit figures are shown with their meaning: the session total includes agents and side chats it started; the turn figure is an estimate (N13).
- A missing or `null` figure is "unknown", never zero. When `stable` is `false`, the display says "at least". A later reading replaces an earlier one for the same session; they are never added.
- The session link stays in the owner-private record. It is not copied into pull requests.

## 11. Doctor and the research smoke test

Doctor prints one lane and its reason, spends no credits, and does not run the program when the owner chose manual.

| Lane | Shown when |
|---|---|
| `cli-subscription` | Every check in section 5 passes |
| `manual-pro` | The CLI is missing or a check fails; the reason and next step follow |
| `paid-api-enabled` | As today, shown beside the main lane |
| `disabled` | The owner's configuration turns Perplexity off |

`ccon research --setup` does this. It runs the free checks, asks the person for the account confirmation, and sends one tiny public question after the usual approval. It passes when the session starts in the cloud and the run completes with nothing quarantined. Only then is the setup recorded. An earlier draft also placed a marker file; that was dropped because its absence from the answer proves nothing.

It is a regression test. It shows that the client still behaves as this design expects. **It does not prove isolation** (N16). A change of program, version or account, or 30 days, ends its validity.

## 12. Files expected to change when building starts

`packages/adapters` (adapter, outcome classification, status reading), `packages/runtime` (research path, submission record), `packages/cli` (`research`, Doctor, smoke test), `packages/schemas` (the optional field) and the Code Workflow fixture, `packages/workstation` (smoke record and account confirmation), `packages/policy` (the `cli` surface is cloud-only and not separately billed), `config/capabilities.yaml`, and `docs/AUTHENTICATION.md`, `docs/MCP-CATALOG.md`, `docs/ARCHITECTURE.md`, `docs/NATIVE-INTERFACES.md`, `docs/DECISIONS.md`. `config/roles.yaml` and `config/mcp-catalog.yaml` should not need to change.

## 13. Tests that need no Perplexity account

A fake `perplexity` program replays events and exit codes. Review tests are named in brackets.

1. **Command:** exact arguments; required flags always present and forbidden ones never; the question absent from arguments, approval text and logs.
2. **Environment:** API key removed; the owner's settings file not read; a `PPLX_HOME` that is relative or reaches a repository through a link or junction is refused [T20].
3. **Checks:** every failure, cut-short list and unreadable answer; exit 3 without the matching state fails. `auto` gives manual, `cli` reports the failure, and no prompt is sent in either.
4. **Manual:** no Perplexity program is run, even an untrusted one on `PATH` [T32].
5. **Authority:** repository, file, run, packet, assignment and risk inputs are refused before anything is sent [T30].
6. **Drift:** program with the same version but different content, account, settings or checks changing after approval [T18, T19].
7. **One submission at most:** for every row in section 9; two processes at once [T16]; a used approval [T17]; zero submissions when a check fails.
8. **Crash:** the process ends after sending and before the first event; the record survives and the next run shows it [T14, T33].
9. **Uncertain start:** `status_unavailable`, a dropped connection, no session ID [T15].
10. **Containment:** `external_action` while events continue [T21]; a wrong `target` followed by a valid result [T24]; `diff` and `artifact` items; a fake that writes into its folder leaves a test repository unchanged.
11. **Stopping:** confirmed, refused, impossible; the turn stops while a started agent continues, and the record does not claim that spending ended [T22]; Windows.
12. **Endings:** every row in section 9, and disagreeing codes [T23].
13. **Broken output:** too large, endless, cut-off UTF-8, duplicated, reordered or conflicting events; another session is never stopped by mistake [T25, T26].
14. **Credits:** known, unknown, missing, later increase without double counting [T27].
15. **Results:** dates missing, unlisted addresses, private addresses, control characters, misleading Markdown; nothing is opened [T28]; a result line inside tool output is ignored.
16. **Hostile text:** research never appears in a handoff packet, and cannot change a permission, approval or role [T29].
17. **Privacy state:** the reported state is recorded, including one that differs from what was asked [T31].
18. **Unchanged behaviour:** `ccon run` still refuses R3 and R4; Codex, Claude and Kiro keep their arguments and retry; older records still validate; import drops `research`; the paid lane is never selected.

These tests prove that Code Conductor reacts correctly to the *documented* behaviour. They cannot prove that the real client behaves as documented.

## 14. What only the owner's signed-in computer can show

**Group A: no credits. All must pass before the first paid test.**

| # | To check |
|---|---|
| A1 | Every device on the account, including the desktop app, is known and set to Never |
| A2 | Billing: automatic purchases, spending limits and the credit balance |
| A4 | The JSON shape of the commands in checks 3 and 5, which is not documented |
| A5 | That `perplexity login --account-only` leaves `perplexity login --status` at exit 3 |
| A6 | Where the program is installed, and that its digest changes when it is updated |
| A7 | The account and any organisation privacy settings |

First results, 2026-12-26: Pro plan, automatic purchases off, no paid credits, one device. The status commands of client 2026.12.25 on Windows gave the shapes that checks 3 to 5 now expect; `computer status` also shows where a session would start, so check 3 requires `cloud` under this lane's own settings.

**Group B: uses credits. One at a time, each with a fresh approval and a harmless public question.**

| # | To check |
|---|---|
| B1 | Real events, credit figures and how often sources are listed |
| B2 | Whether a time limit stops the session, seen from the website |
| B3 | Whether agents started by a session also stop |
| B4 | The credit figure right after a run compared with the account an hour later |
| B5 | What is left on the computer after an incognito run |
| B6 | Finding a session again after the local program is closed |
| B7 | Standard input, special characters and stopping on Windows ARM64 |

First results, 2026-12-26, Windows, client 2026.12.25: three approved runs started in the cloud, ran incognito and ended normally, so standard input and the event stream work (part of B1 and B7). Sources were listed. Every run reported 0 credits with `stable: false`, so B4 is still open, as are B2, B3, B5 and B6.

Exits 6, 8 and 9, and an action to finish on the web, may never be seen on a healthy account. Until they are, they stay tested against the fake only.

## 15. Regular or incognito sessions

The first draft chose regular sessions. The review changed that.

| | Incognito (chosen) | Regular |
|---|---|---|
| Account memory | Not used | Read and saved |
| Local transcript | None | Kept unless turned off |
| Kept by Perplexity | One day | Until deleted |
| An interrupted run | Can be opened for a day | Can be opened later |

Code Conductor keeps its own digest-protected copy of the answer and sources, so evidence does not depend on Perplexity's copy. The loss is that after a day nobody can compare the two, and an interrupted run must be looked at within a day. The message for an interrupted run says so. Regular sessions can be added later as an explicit choice if a real need appears.

## 16. Decisions

**Settled by the review and this design, unless the owner objects**

| Question | Answer |
|---|---|
| How is research started? | A separate `ccon research` command with the narrow authority in section 3 |
| Regular or incognito? | Incognito |
| Does running out of credits offer manual automatically? | No |

**Decided by the owner on 2026-12-26**

| Question | Answer |
|---|---|
| Linked services and saved credentials | The customer decides. They are explained in the documentation and named in the approval, and they do not block a run. This replaces the earlier answer to refuse. For the first test, linked services are assumed not to be connected |
| Start the build? | Yes, against a pretend client only (step 2 in section 18) |

**Still the owner's: spending.** No limit per run is documented. Recommended: accept that for a few approved test runs after check A2, then decide on routine use from real figures.

## 17. Answers to the review

| ID | Answer | Where |
|---|---|---|
| B01 other devices | **Accepted.** No documented command lists every device, so an expiring confirmation is required | 5, 6 |
| B02 web actions continue | **Accepted** | 6 |
| B03 skills and plugins | **Accepted by the review, then changed by the owner:** explained to the customer instead of refused, together with connectors and saved logins. The remaining risk is that a hostile web page could try to use them | 5, 16 |
| B04 authority | **Accepted.** Inputs are restricted by code. Whether a question is confidential stays a person's judgement | 3 |
| B05 uncertain start | **Accepted; the first draft was wrong.** The fix is stricter than asked: no fallback after launch at all | 8, 9 |
| B06 crash | **Accepted** | 8 |
| B07 agents continue | **Accepted** as unverified | 8, 14 |
| B08 program identity | **Accepted in part.** The digest is bound. A list of trusted folders is not added: the installer supports custom folders, and anyone able to put a program on the owner's `PATH` can already act as the owner | 4, 5, 11 |
| B09 drift | **Accepted**, with a settings file per run and a second check. A tiny gap remains and is stated | 4, 5 |
| B10 text reaching a coding agent | **Accepted.** Research never enters a handoff | 3, 7 |
| B11 spending | **Accepted.** Billing is checked before the first paid test; routine use is a later decision | 5, 14, 16 |
| N12, N13, N15 to N18 | **Accepted** | 9, 10, 4, 11, 7, 3 |
| N14 addresses | **Accepted in part.** Redirects are not followed or checked, because nothing here opens an address | 7 |
| Simplifications | **Accepted:** no repository comparison at run time, sources are a quality warning, one outcome classification, no `mcp_api` in the new field | 6, 9, 10, 11 |

## 18. Build order

1. The owner answers section 16 (done, except spending).
2. Build the adapter, checks, record and command against the fake client. The lane is **off by default** and cannot start the real program.
3. The owner completes group A; the undocumented shapes are added to the fake with private details removed.
4. The owner allows the real program, runs the smoke test, then group B.
5. The owner decides on routine use. Then D-017 and the documents are updated and ADR 0027 becomes Accepted.

## Sources

Perplexity's documentation at commit [`5957a8f`](https://github.com/perplexityai/perplexity/tree/5957a8f40234ebeb62b2b14859a9d05d76a4866f), read 2026-12-26: [headless exec](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/automation/headless-exec.md), [cloud vs. device](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/harness/cloud-vs-device.md), [devices](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/harness/devices.md), [how it works](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/harness/how-it-works.md), [sessions](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/harness/sessions.md), [authentication](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/getting-started/authentication.md), [install and update](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/getting-started/install-and-update.md), [privacy](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/security/privacy-and-enterprise.md), [plugins](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/extend/plugins.md), [skills](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/extend/skills.md), [connectors](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/extend/connectors-and-mcp.md), [credentials](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/extend/credentials.md), [commands and exit codes](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/reference/cli-commands.md), [configuration](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/reference/configuration.md).
