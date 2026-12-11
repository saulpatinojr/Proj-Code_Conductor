# VS Code pack plan and apply click-through — Linux, 2026-12-10

## Scope

The real VS Code walkthrough of **Plan pack install** and **Apply a saved plan**: the
pickers, the plan review, the modal, and the confirmation code typed into the task
terminal (#142). Until now that path was covered only by CLI pseudo-terminal runs and
extension tests.

- **Host:** VS Code **1.150.0**, commit `c1c08d4bc39acf595a956a93846b9cd257d466af`,
  Linux x64. This is the official stable archive from Microsoft's update service, run
  under Xvfb with a clean user-data folder and extensions folder.
- **Extension:** a VSIX packaged from `main` at `e02deac` with
  `scripts/package-vscode.mjs`. It used a placeholder publisher ID, so it was never
  published. Installed with `code --install-extension`.

  | File | SHA-256 |
  |---|---|
  | extension.js | `918310f205188b853b00a0ee730bf62765af6e54903bdfdf958cd7d3dc881c1b` |
  | ccon.js | `9aa2299f5cb428aca4845fbb4f860ed4d25d5c9513a017950c480a62a55a27c0` |

- **Tools:** APM 0.40.0 (`bd170df`) and bubblewrap 0.9.0 on `PATH`. A private Code
  Conductor home and APM home.
- **Repository:** a new Git repository holding only `apm.yml`, with
  `targets: [claude, codex]`, `apm: []` and `compilation: { source_attribution: true }`.
- **Driver:** Playwright's Electron launcher drove the window with the command palette,
  quick-pick rows, the modal's buttons, and keystrokes into the integrated terminal.
  Commands ran from their palette titles, and the code was read from the terminal screen
  and typed. The driver scripts were scratch files and are not committed.

This run does not cover NVDA, JAWS or VoiceOver, or Windows, macOS and remote hosts
(refused by design). VS Code ran as root in a
container, so it showed its own "not recommended to run as root" notice.

## Results

| # | Step | Observed |
|---|---|---|
| 1 | **Plan pack install** in Restricted Mode | Refused with "Planning a pack install requires a trusted local Linux workspace, APM 0.40.0 and bubblewrap." No task started. |
| 2 | Trust granted through **Workspaces: Manage Workspace Trust** | Status bar showed **Conductor Ready**. |
| 3 | Plan an add | The picker offered `Add typescript-distinguished-engineer-pack · reviewed pin 97758f943688 · claude, codex` and the same for the GitHub pack. The task saved plan `9162a479…` (140 add, 1 replace), and its review opened by itself and named **Targets: claude, codex**. The repository was unchanged (`git status` was empty). |
| 4 | **Apply a saved plan**, then **Cancel** in the modal | The modal named the digest, the action and the pack, and said continuing is not approval. Cancel started no task and changed no file. |
| 5 | Apply, **Continue in terminal**, type a wrong code | The terminal listed the actions and asked for the code. The wrong code exited 1, VS Code showed "task failed", and the repository was unchanged. |
| 6 | Apply, **Continue in terminal**, type the shown code | Evidence `phase: installed`, 141 files written, native audit status 0. The tree was **identical** to native `apm install` run on a copy with the same `apm.yml`. |
| 7 | Plan **Remove** of the same pack, then apply with the code | The picker offered "Remove … only files it deployed and that are unchanged". Plan `dc5aad65…` (1 replace, 139 remove) applied with `phase: installed`, 140 files written and 61 emptied folders removed. `.claude` and `.codex` were kept and `.agents` was removed. |

## Update through the UI

A second scratch repository declared `typescript-distinguished-engineer-pack` at the
older full commit `bc62fd85fc69…`, with `targets: [claude, codex]`, and was installed by
native APM 0.40.0 and committed. Native APM's `apm_modules/` cache was present. With the
same VS Code, VSIX and profile:

| # | Step | Observed |
|---|---|---|
| 8 | **Plan pack install** after trust | The picker offered Update and Remove for the pack. Plan `2fed97af…` was saved, and its review named the reviewed pin, **Declared before** `…#bc62fd85…`, and **Targets: claude, codex**. The repository was unchanged. |
| 9 | **Apply a saved plan**, then **Continue in terminal** | The saved plan showed 13 add, 20 replace and 0 remove. The repository was still unchanged at the code prompt. |
| 10 | Type the shown code | Evidence `phase: installed`, 33 files written, native audit status 0. The tree was **identical** to native `apm install` on a copy with the same `apm.yml`. |

**Defect found and fixed:** the Update choice's description read `declared
bc62fd85fc69… [28 more characters not shown] → reviewed 97758f943688`. The declared
commit was shortened with the run-summary truncation, which appends a note. It is now
cut to 12 characters like the reviewed pin, and an extension test checks the exact
description. A VSIX rebuilt with the fix and opened on the same repository at the older
commit showed `declared bc62fd85fc69 → reviewed 97758f943688`.

## Keyboard only

The same update repository, reset to the older commit, was driven with key presses only,
with no clicks. Keyboard focus was recorded after each key.

| # | Keys | Observed |
|---|---|---|
| 11 | Ctrl+Shift+P, the command title, Enter | The pack picker opened with focus in its input and the first choice preselected. Its accessible name is the full choice, for example `Update typescript-distinguished-engineer-pack, declared bc62fd85fc69 → reviewed 97758f943688`. |
| 12 | Enter | The plan was saved and its review took focus. The repository was unchanged. |
| 13 | Ctrl+Shift+P, **Apply a Saved Pack Install Plan**, Enter, Enter | The modal took focus with **Continue in terminal** preselected, and Tab moved between it and **Cancel**. Continuing is not approval. |
| 14 | Escape | The modal closed and no apply terminal opened. Nothing was written. |
| 15 | Enter on **Continue in terminal** | The apply terminal opened and asked for the code. The repository was unchanged. |
| 16 | The code, then Enter | Evidence `phase: installed`, 33 files written, audit status 0. The tree was identical to native APM. |

**Defect found and fixed:** at step 15, focus stayed in the editor, so a keyboard or
screen-reader user had to press Ctrl+` (**Focus Terminal**) before typing the code.
Otherwise the code went into the editor. The apply task now asks VS Code to focus its
terminal (`focus: true` in its presentation options). Only the apply task does this,
because it is the one that asks for input; the plan task leaves focus on the review it
opens. An extension test checks both. With a VSIX rebuilt with the fix, steps 11 to 16
were repeated with no Ctrl+`. Focus was in the apply terminal at the prompt, and the code
typed straight in applied the update identically to native APM.

## Screen reader (Orca)

The update was repeated with **Orca 46.1** and the AT-SPI accessibility bus from Ubuntu
24.04's archive, installed only in the test container. VS Code was started with
`--force-renderer-accessibility` and `editor.accessibilitySupport: on`, and driven with
key presses. The container has no audio, so Orca's debug log, which records every
utterance (`SPEECH OUTPUT`), stood in for speech.

| # | Step | Orca said |
|---|---|---|
| 17 | **Plan Pack Install** picker, arrow keys | "Update typescript-distinguished-engineer-pack, declared bc62fd85fc69 → reviewed 97758f943688." and the Remove choice. |
| 18 | Plan the update | "Command Succeeded". The repository was unchanged. |
| 19 | **Apply a saved plan** picker | "Update typescript-distinguished-engineer-pack, 13 add · 20 replace · 0 remove, Plan 2fed97af… computed …" |
| 20 | The modal, VS Code's default `window.dialogStyle: native` | "alert Warning. Apply plan 2fed97af6589: update typescript-distinguished-engineer-pack? A terminal opens. …" (the full detail), then "Continue in terminal push button." |
| 21 | The modal, `window.dialogStyle: custom` | Only "Continue in terminal push button." and, after Tab, "Cancel push button." The dialog has `role=dialog` with its message and detail as label and description, but they were not read. This is VS Code's custom dialog with Orca, not something the extension sets. |
| 22 | Continue in terminal | "Terminal 2, Architect Code Conductor Pack Install Apply …" (focus from step 15's fix), then the lead-in described below. |
| 23 | Shift+Alt+F2 (VS Code's accessible view of the terminal) | "… Type 38e7e9 to approve these 1 action(s); anything else denies:" |
| 24 | Escape, the code, Enter | "Command Succeeded". Evidence `phase: installed`, 33 files written. The tree was identical to native APM. |

**Defect found and fixed:** the confirmation code is on the last line, after the full
file list. Orca skips a terminal insertion longer than 1,000 characters (its log says
"Ignoring because inserted text has more than 1000 chars"), so the code was never read
aloud. Before the fix, Orca read only the first insertion, which was 992 characters of the
description. The approval prompt now first writes one short line on its own, waits 300 ms
so the terminal reports it as a separate insertion, and then writes the requests:

> Architect Code Conductor: 1 action(s) need your approval. Review them below, then type
> the confirmation code shown on the last line. In VS Code, Shift+Alt+F2 opens the full
> output for reading.

It names neither the code nor the requests, so nothing can be approved before they are
shown. A first version put this line in the same write as the description. That pushed
the first insertion past 1,000 characters, and Orca then read none of the prompt in
3 runs out of 3. With the separate write, Orca read the lead-in in 3 runs out of 3. In
each run, step 23 read the code and the update applied identically to native APM. The
prompt is shared, so the lead-in also appears before approvals for running a task and
opening a draft pull request.

## Finding: lock after removing the last pack depends on APM's cache

After step 7, the plan had deleted `apm.lock.yaml`. Native APM 0.40.0 (`apm install`
then `apm prune` on a copy) does one of two things after the last package is removed:

- With its download cache `apm_modules/` present, as after a native install, it
  **deletes** `apm.lock.yaml`. Against that run, step 7's tree was **identical**. The
  earlier CLI remove-last comparisons in APM workflows also ran with the cache present.
- With `apm_modules/` absent, as after an apply by Code Conductor (which never creates
  it), it **keeps** a format-2 `apm.lock.yaml` that has an empty `dependencies` list.

Both are native outcomes. Code Conductor reads the empty format-2 lock, so neither one
breaks later plans.

**Decided 2026-12-11:** the owner chose to keep the empty lock when `apm_modules/` is
missing. A follow-up check showed the split more precisely: in place, `apm install`
always rewrites the lock with no dependencies, and `apm prune` deletes it only while
`apm_modules/` still holds the removed package. The plan now stages the existing lock in
that case, so native APM writes the empty lock. Planned and applied from the CLI on a
copy of the step-1 repository, the tree was identical to native `apm install` on another
copy; a plan for a repository with `apm_modules/` still removes the lock.

## Incidental: VS Code closed during the audit

On a first attempt at step 7, the driver closed VS Code while the apply was still
running. It had matched the "Terminal will be reused" line of an earlier hidden
terminal. The evidence record stopped at `phase: auditing`. Every planned write had
been made and checked, and the read-only native audit was running. Removing the
emptied folders happens after the audit, so it did not run, and nothing recovered
automatically. That matches the documented contract: the before-state stays in the
private evidence record for the owner to inspect. The fixture was reset to its
committed state and step 7 was repeated with a driver that reads only the visible
terminal. The table above records that repeated run.
