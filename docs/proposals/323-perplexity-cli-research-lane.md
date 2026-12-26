# Design: the Perplexity CLI research lane

**Status:** Draft for the devil's-advocate review. Nothing here is implemented.
**Ticket:** [#323](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/323). **Decision record:** [ADR 0027](../adr/0027-perplexity-cli-subscription-research-lane.md), Proposed.
**Baseline:** this repository at `6bf30ce`; Perplexity's documentation at `perplexityai/perplexity` commit `5957a8f`, read 2026-12-26.

Statements marked **[doc]** come from Perplexity's documentation and have not been tried. Nobody has run the CLI for this design.

## 1. Goal

A researcher assignment runs on the owner's Perplexity subscription, in Perplexity's cloud, and comes back as text and source links. It cannot put files on the owner's computer, start twice or hide its cost.

**Out of scope:** research on a connected computer, modifying work, the paid MCP/API lane, GPU sessions, automations and Teammates.

## 2. What the current code does, and what must change

| Today | Why it matters | Change |
|---|---|---|
| Only R3 and R4 plans include `researcher` (`config/risk.yaml`), and `ccon run` refuses both before any adapter (`packages/runtime/src/execute.ts:288` for R3) | An adapter alone would never run | Add `ccon research` (section 3) |
| The runtime tries a failed assignment twice (`execute.ts:490`) | A second try sends the prompt again and pays again | No automatic retry for this lane |
| A missing `CC_RESULT_JSON` line counts as failed, which triggers that second try | A formatting slip would cost a full run | Keep the answer and ask a person |
| `assignmentPrompt` names the harness and tells the agent to read `AGENTS.md` | A Cloud session loads no instruction files **[doc]** | A separate, smaller research prompt |
| The prompt is a command argument and standard input is closed (`packages/adapters/src/index.ts:323`) | Arguments show in process lists and have length limits | Send the prompt on standard input |
| Output keeps only its last 256 KiB (`appendTail`, `index.ts:258`) | A long run would lose `session.started`, and with it the session ID | Read events as they arrive |
| A plan's surface comes from configuration only (`planner.ts:84`) | It cannot choose manual when the CLI is absent | Choose the surface when planning, and check again before starting |
| An adapter is used whenever it is available | An assignment chosen as manual could be blocked or start the CLI | Honour `surface: manual` before looking at the adapter |
| `harness-smoke` asks the client to read a local file | A Cloud session must *not* be able to do that | A separate research smoke test (section 11) |

## 3. How a run is started

`ccon research --objective "<question>" [--execute] [--lane auto|cli|manual] [--timeout-minutes N]`

- It records one run with one `researcher` assignment. It creates no worktree and runs no gate, so under D-075 it can never be `ready`.
- Without `--execute` it only shows the plan, as `ccon run` does.
- `--lane auto` (the default) uses the CLI when every check in section 5 passes, otherwise manual. `manual` never starts the CLI. `cli` reports a failed check instead of falling back.
- `ccon run` keeps refusing R3 and R4. A person can use a finished research run when preparing R3 work; it carries no approval with it.

## 4. The command

```text
perplexity computer exec --json --usage --device cloud --no-project --no-save-assets
  --on-interaction fail --timeout 20m -
```

The prompt goes to standard input. The working folder is a new, empty, private temporary folder.

| Choice | Reason |
|---|---|
| `--device cloud` | The default is this computer **[doc]** |
| `--no-project` and an empty folder | A session started in a GitHub checkout is filed in a Project with that repository attached **[doc]** |
| `--no-save-assets` | Overrides a saved "save files automatically" setting **[doc]** |
| `--on-interaction fail` | Stops at a request to use a device, connector or credential instead of answering it |
| Not `--output-last-message` | The answer is in the event stream, so no file needs writing |
| Never `-C`, `--add-dir`, `--attach`, `--allow-home`, `--gpu`, `--worktree`, `--resume` | Each adds local files, cost or another session's context |

**Environment.** `providerEnvironment()` already removes `PERPLEXITY_API_KEY`; that stays. The lane also sets `PERPLEXITY_CLI_DISABLE=update-check,telemetry,projects`. `PPLX_HOME` and `PERPLEXITY_CLI_CONFIG` are refused when they are relative or inside the repository, because a repository could otherwise supply the client's settings.

**Prompt.** It carries the question, acceptance criteria, constraints, role rules and result format. It leaves out repository paths, commit IDs, file contents and handoff packets. If it contains something that looks like a credential, the run is refused.

**Approval (D-059).** One person approves the exact command and the prompt digest. The approval text says that the prompt goes to Perplexity's cloud, that the repository is not shared, the time limit, and that credits have no per-run cap. It also covers the stop command in section 8.

## 5. Checks before starting

They run in this order. The first failure ends the check, and none of them sends a prompt.

| # | Check | Passes when | If not |
|---|---|---|---|
| 1 | Client found on an absolute `PATH` entry | `perplexity --version` answers | manual |
| 2 | Research smoke passed for that version | recorded on this workstation | manual |
| 3 | `perplexity account status --json` and `perplexity computer status --json` | both exit 0 and are recognised | manual; exit 3 or 4 says to sign in, 6 says the account has no access, 8 says to update |
| 4 | `perplexity login --status` | **exit 3**: this computer is not signed in as a device | manual, with the command to disconnect it |
| 5 | `perplexity device list --json` | no saved or running connection | manual |
| 6 | `perplexity computer connectors list --json` and `perplexity computer credentials list --json` | both empty | manual, naming how many, never which |

An answer that is not understood counts as a failure. Check 4 looks reversed on purpose: `login --status` reports only the *device* sign-in **[doc]**, and this lane wants none.

## 6. Cloud only: what is enforced and what is not

| Layer | Control | Kind |
|---|---|---|
| Start | `--device cloud` in the fixed command | Prevents |
| This computer | Checks 4 and 5 | Prevents for this CLI profile |
| Local folder | Empty temporary folder, no path arguments | Prevents |
| First event | `target` must be `cloud` with no `working_directory`; otherwise stop | Detects, then stops |
| Later move | A device set to *Ask first* needs approval **[doc]**, so the run ends with exit 5 | Prevents, if the device is not set to *Automatically* |
| Files | No save option, and `artifact` and `diff` items are recorded but never fetched or applied | Prevents |
| Repository | Its state is compared before and after the run | Detects |

**What Code Conductor cannot see:**

- **Other computers and the Perplexity desktop app.** `device list` covers this computer's connections only **[doc]**. The owner must set each device to **Never** on the web, under Settings > Devices.
- **A move during a run.** The documented event list has no event for a device change.
- **Perplexity's own service.** Cloud isolation is Perplexity's promise, not something this repository can test.

**Text still comes back.** "No path into a worktree" is about files. A later builder could read a research finding, so findings pass through the existing handoff wording that marks them as claims to verify, not instructions.

## 7. Reading the result

- Events are read line by line. Unknown fields are ignored; an unknown `schema_version` stops trust in the result.
- The thread ID and link are written to the run record as soon as `session.started` arrives, so a crash cannot lose them.
- The answer is the last completed `answer_markdown` item. Notes, steps and tool output are never read as the result.
- The answer and sources are stored in the run's owner-private folder with a SHA-256 digest, within a size limit.
- Each `sources` item becomes evidence of kind `agent_output` with its address in `uri`. Only `https` addresses without embedded sign-in details are kept.
- **Dates:** `sources` items carry a number, title, host and address but no date **[doc]**. The prompt asks for each source's date. A source without one is recorded as "date not reported" in `notVerified`.
- An address in the answer that is not in `sources` is marked as not listed by the client.
- If the result line is missing or invalid, the assignment becomes `awaiting_external` with the answer and sources kept. Nothing is resent.
- A `diff` item, an `artifact` that links to an automation, or an `external_action` request marks the result as needing a person.

## 8. Time, stopping and retries

- The default limit is 20 minutes and the maximum is 60.
- The CLI's own `--timeout` ends the run first. Code Conductor's timer is one minute longer and is only a backstop.
- Closing the local program does not end a session: it lives on Perplexity's servers **[doc]**. If no `turn.cancelled`, `turn.completed` or `turn.failed` event arrived and the ID is known, the adapter runs `perplexity computer session stop <id> -y` once and records the outcome.
- If the stop is not confirmed, the message says that the session may still be running and using credits, and gives its link.
- If the client started but no ID arrived, the record says "may have started". The owner checks the session list before trying again.

## 9. How each ending is handled

| Ending | Before a session exists | After a session exists |
|---|---|---|
| 0 with a valid result | not applicable | `completed` |
| 0 without a valid result | `failed` | `awaiting_external`, answer kept |
| 1 or an unknown code | `failed` | `failed`, open the session |
| 2, bad arguments | `failed`; a defect in the adapter | `failed` |
| 3 or 4, sign in again | manual | `blocked`, sign in, then open the session |
| 5, needs input | `failed` | `awaiting_external`, open the session |
| 6, not enabled | manual | `blocked` |
| 7, unavailable | manual; "try again later" | `blocked`, open the session |
| 8, update required | manual; update, then repeat the smoke test | `blocked` |
| 9, out of credits or over a limit | `blocked`, **no fallback** | `blocked`, partial answer kept |
| 124, time limit | `failed`, "may have started" | `failed`, stop confirmed or not |
| 129, 130, 131, 143, interrupted | `cancelled`, "may have started" | `cancelled`, stop confirmed or not |

The message for exit 9 is: "Perplexity stopped this research because the account is out of Computer credits or over a spending limit. Nothing was retried. Check billing on perplexity.ai, or run it again with `--lane manual`."

The event's `code` is checked against the exit status. If they disagree, the stricter outcome is used. `turn.failed` with status `exhausted` is treated as exit 9.

Fallback writes the result with `surface: manual`, `billingChannel: manual`, status `awaiting_external` and the reason. It never says that research ran.

## 10. What the run record gains

One optional field on a result, written by the runtime only. `ccon import` drops it from imported results.

```ts
research?: {
  lane: 'cli' | 'manual' | 'mcp_api';
  fallbackReason?: string;
  clientVersion?: string;
  sessionId?: string;
  sessionUrl?: string;
  target?: 'cloud' | 'here' | 'machine' | 'unknown';
  started: 'yes' | 'no' | 'unknown';
  stopConfirmed?: boolean;
  exitCode?: number | null;
  errorCode?: string;
  privacyState?: string;
  timeLimitSeconds?: number;
  credits?: { session: number | null; turn: number | null; estimated: boolean; stable: boolean };
}
```

- Values come from `turn.usage`. A missing event or a `null` stays `null` and is shown as "credits unknown".
- When `stable` is `false` the total may still grow **[doc]**, and the display says "at least".
- `billingChannel` stays `subscription`. The capability entry names the unit as Computer credits.
- The session link stays in the owner-private record. It is not copied into pull requests or handoffs.

## 11. Doctor and the research smoke test

Doctor prints one lane, then its reason. It never spends credits.

| Lane | Shown when |
|---|---|
| `cli-subscription` | Every check in section 5 passes |
| `manual-pro` | The CLI is missing or a check fails; the reason and next step follow |
| `paid-api-enabled` | As today, for the separately billed lane; shown beside the main lane |
| `disabled` | The owner's configuration turns Perplexity off |

The reasons are: not installed, smoke test needed, not signed in, no access, update required, this computer is connected as a device, connectors or credentials present, status not understood.

`ccon harness-smoke perplexity --mode research --ack-credits` sends one tiny question and spends credits, so it needs that flag. A file with a random marker sits in a sibling temporary folder. The test passes only if the session starts in the cloud, the answer does not contain the marker, both folders are unchanged, a source link is returned and `turn.usage` is present. Trust is bound to the client version.

Automatic updates run only while a device connection is running **[doc]**, which this lane forbids. If the version changes anyway, trust is lost and research returns to manual until the test is repeated.

## 12. Files expected to change when building starts

`packages/adapters` (adapter, status reading), `packages/runtime` (research command path, result, no retry), `packages/cli` (`research`, Doctor, smoke test), `packages/schemas` (the optional field) and the Code Workflow fixture, `packages/policy` (a rule that the `cli` surface is cloud-only and not separately billed), `config/capabilities.yaml`, and `docs/AUTHENTICATION.md`, `docs/MCP-CATALOG.md`, `docs/ARCHITECTURE.md`, `docs/NATIVE-INTERFACES.md`, `docs/DECISIONS.md`. `config/roles.yaml` and `config/mcp-catalog.yaml` should not need to change.

## 13. Tests that need no Perplexity account

A fake `perplexity` program replays recorded-shape events and exit codes.

1. **Command:** the exact arguments; `--device cloud` always present; forbidden flags never present; prompt on standard input and absent from arguments, approval text and logs.
2. **Environment:** `PERPLEXITY_API_KEY` removed; relative or in-repository `PPLX_HOME` and `PERPLEXITY_CLI_CONFIG` refused; working folder empty and outside any repository.
3. **Checks:** absent, signed out, no access, update required, device signed in, device connected, connector present, credential present, unreadable answer. Each ends in manual with no prompt sent.
4. **Cloud only:** `target` of `here`, `machine` or missing stops the session. A fake that writes into its working folder, or returns `diff` and `artifact` items, leaves the repository unchanged and is recorded.
5. **No resend:** for every ending in section 9, the fake counts exactly one `exec` call.
6. **Exit codes:** every row in section 9, before and after `session.started`, including a code that disagrees with the exit status.
7. **Long and broken output:** more than 256 KiB, a cut-off line, invalid JSON, an unknown event, an unknown `schema_version`.
8. **Credits:** known, `null`, missing, `stable: false`. Unknown is never zero.
9. **Time limit:** the CLI's limit first; the backstop; stop confirmed, refused and impossible; Windows, where signals differ.
10. **Results:** sources with and without dates, unlisted addresses, unsafe addresses, a result line inside tool output that must be ignored.
11. **Lane choice:** `auto`, `cli`, `manual`; manual never starts the CLI; exit 9 never falls back; the paid lane is never selected.
12. **Unchanged behaviour:** `ccon run` still refuses R3 and R4; Codex, Claude and Kiro keep their arguments and retry; older run records still validate; import drops `research`.
13. **Hostile text:** instructions in a source title or answer stay quoted data in the handoff, summary and terminal.

These tests prove that Code Conductor reacts correctly to the *documented* behaviour. They cannot prove that the real client behaves as documented.

## 14. What only the owner's signed-in computer can show

| # | To check | Why it cannot be checked here |
|---|---|---|
| 1 | The JSON shape of `account status`, `computer status`, `device list`, `connectors list` and `credentials list` | Not documented; checks 3, 5 and 6 depend on it |
| 2 | That `login --account-only` leaves `login --status` at exit 3 | Needs a real sign-in |
| 3 | That a session starts and stays in the cloud, and what appears if it tries to move | Needs a real session |
| 4 | Whether a connector can write without asking | Needs a real account; decides open question 2 |
| 5 | Real events, `turn.usage` values and how often `sources` is filled | Needs credits |
| 6 | Credits for a typical research run | Needs credits |
| 7 | Whether a time limit really stops the session and its spending | Needs credits |
| 8 | Behaviour on Windows ARM64, including standard input and stopping | Needs that computer |
| 9 | Whether the account can buy extra credits automatically | Visible only in the owner's billing page |
| 10 | Device settings on the web, and account memory turned off | Visible only to the owner |

Exits 6, 8 and 9 may never be seen on a healthy account. Until they are, they stay tested against the fake only.

## 15. Regular or incognito sessions

| | Regular (chosen) | Incognito |
|---|---|---|
| Kept | Until the owner deletes it | Deleted after a day **[doc]** |
| Interrupted, paid run | Can be opened later | Lost after a day |
| Check evidence against the source session | Yes | No |
| Account memory | Read and saved unless turned off | Not used |
| Local transcript | Kept by the CLI unless turned off | None |

Code Conductor keeps its own copy of the answer either way. Regular was chosen because the second and third rows matter more here, and memory can be turned off separately. An organisation can force incognito; `privacyState` records what actually happened.

## 16. Open questions for the review and the owner

1. **How should research be started?** Recommended: the separate `ccon research` command. The alternatives are an optional researcher in R1 and R2 runs, or an exception to the R3 refusal. The last would weaken a locked safety boundary.
2. **What if the account has connectors or saved credentials?** Recommended: refuse the CLI lane. The alternative is that the owner accepts an exact, recorded list, and any change asks again. That is easier to live with, but a hostile web page could then try to use those connectors.
3. **Is a time limit enough without a per-run credit cap?** Recommended: yes for the first measured runs, then set the default limit from real numbers.
4. **Are regular sessions the right choice?** Recommended: yes, with account memory off.
5. **Should exit 9 offer manual automatically?** Recommended: no. The owner asked for the run to stop with a clear message, and `--lane manual` is one step away.

## 17. Build order after the review

1. The owner confirms the review is done and answers section 16.
2. The owner's computer supplies the undocumented shapes in section 14, rows 1 and 2, with private details removed.
3. Build the adapter, checks, record and command against the fake client.
4. The owner runs the smoke test, then a few measured research runs.
5. Update D-017 and the documents, and move ADR 0027 to Accepted.

## Sources

Perplexity's documentation at commit [`5957a8f`](https://github.com/perplexityai/perplexity/tree/5957a8f40234ebeb62b2b14859a9d05d76a4866f), read 2026-12-26: [headless exec](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/automation/headless-exec.md), [cloud vs. device](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/harness/cloud-vs-device.md), [devices](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/harness/devices.md), [how it works](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/harness/how-it-works.md), [sessions](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/harness/sessions.md), [authentication](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/getting-started/authentication.md), [install and update](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/getting-started/install-and-update.md), [privacy](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/security/privacy-and-enterprise.md), [connectors](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/extend/connectors-and-mcp.md), [credentials](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/extend/credentials.md), [commands and exit codes](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/reference/cli-commands.md), [configuration](https://github.com/perplexityai/perplexity/blob/5957a8f40234ebeb62b2b14859a9d05d76a4866f/docs/reference/configuration.md).
