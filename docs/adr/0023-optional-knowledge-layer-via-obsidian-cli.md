# ADR 0023 — An opt-in knowledge layer created through the Obsidian CLI

- **Status:** Accepted (owner direction, 2026-12-13)
- **Date:** 2026-12-13
- **Scope:** turning the optional Obsidian knowledge features on or off, and creating the first notes in an empty vault (issues #140 and #141)
- **Related:** ADR 0016 (read-only knowledge navigation), D-059, D-060, D-070, D-078, D-082; [`docs/OBSIDIAN-INTEGRATION.md`](../OBSIDIAN-INTEGRATION.md)

## Context

ADR 0016 made knowledge navigation optional and read-only, and authorized no vault write. The knowledge rows and commands were nonetheless always visible, whether or not the person used Obsidian. D-060 lists the processes the extension may start and says that list does not authorize vault writes.

Owner direction, 2026-12-13: Obsidian is an optional feature. A person turns it on with a checkbox and points Code Conductor at an empty Obsidian vault. The [Obsidian CLI](https://obsidian.md/cli) then creates the optional layer. When the feature is not turned on, the knowledge features are not available and Code Conductor works as it always has.

The Obsidian CLI ([help](https://obsidian.md/help/cli), read 2026-12-13) controls the running Obsidian desktop app. It needs the Obsidian 1.12.7 or later installer, which registers the CLI (on Linux it copies the binary to `~/.local/bin/obsidian`), and Settings → General → Command line interface turned on. If the app is not running, the first command starts it. It cannot create or register a vault. It addresses a vault with `vault=<name>` or `vault=<id>`; otherwise it uses the vault containing the working directory, or the active vault. `create path=<path> content=<text>` is described as "Create or overwrite a file"; `overwrite` replaces an existing file, and what `create` does without it when the file exists is not stated. It also offers `eval` (JavaScript in the app), `dev:*`, plugin, theme, delete and move commands. Its exit codes and output formats are largely undocumented.

## Decision

1. **Off by default.** A user-scoped setting `codeConductor.knowledge.enabled` (scope `application`, default `false`) controls every knowledge feature. Only the user-level value counts, so neither a repository's workspace settings nor remote or dev-container machine settings can turn it on. When it is off, no knowledge row is shown (Workstation → Knowledge, a run's Related knowledge), the knowledge commands are hidden from the Command Palette, and invoking one says how to turn it on and does nothing else. Saved connections are kept but unused. Turning the setting on or off takes effect without a reload. A knowledge command already waiting for input rechecks the setting after each prompt and before each scan, open, saved change or CLI command, and stops when it is off. A CLI command already handed to Obsidian is not recalled.
2. **Set Up Knowledge Vault** is the only write path, and it runs only on an explicit command with the setting on, in a trusted local Linux workspace (the same host limit as ADR 0016's reads). The person chooses a folder. It must be a real local directory, not a symlink, outside the repository and Code Conductor's private state, and empty except for Obsidian's own `.obsidian` folder.
3. **Exact preview, then approval.** Code Conductor plans three notes under `Code Conductor/<repository>/`: a project overview, a decisions note and a runs and lessons note. They carry ADR 0016's versioned `code_conductor` metadata and only public repository facts: the repository path, and the SHA-256 of its README and decision log when present. No prompt, run output, manifest, credential or provider output goes into a note. The full text of every note is shown in an editor before a modal approval, bound to the plan digest. Declining writes nothing.
4. **One approved executable, a fixed command set.** The extension finds `obsidian` once, on absolute PATH entries, before the preview. It refuses an executable whose PATH entry or target is inside the repository, the vault or another open workspace folder. It also refuses one owned by a user other than root or the current user, one writable by everyone, and one writable by its group unless that group is the current user's own private group. The preview names it, and its canonical path, file identity, mode and SHA-256 are bound to the approval. Every command runs that same file, rehashed and rechecked before each call, without a shell, from the executable's own folder (never from the vault, so only `vault=<name>` selects the vault), with a 20-second timeout and 64 KiB of output per command. It sends exactly these commands, and code refuses any other:
   - `version` (1.12.0 or later is reported by the CLI of the 1.12.7 installer);
   - `vault=<name> vault info=path`, whose answer must be the chosen folder. Otherwise nothing is written, because Obsidian may know another vault by that name, or none. It is sent again before every `create`, because Obsidian resolves the name on each call;
   - `vault=<name> create path=<note> content=<text>`, without `overwrite`, for a plain relative Markdown path only.

   `eval`, `dev:*`, plugin, theme, delete, move and every other command are never sent. Content with a backslash is refused, because the CLI reads backslash sequences as escapes.
5. **Verify; never ask to overwrite.** The plan records the vault folder's device and inode, and plans only what the knowledge index will accept: no repository or vault in a hidden or private folder, and only source files the index would read (64 KiB at most, nothing that looks like a secret). Before the first command, the plan is recomputed and must match the approved digest, so a changed vault, a different folder at the same path, or a changed executable runs nothing. Each note is created only while its path is still free, the vault folder is the same one, and the vault holds nothing but `.obsidian` and the notes this setup already created (so another window's setup into the same vault stops it). After each `create`, the vault folder must still be the same one, and the file is read back through the descriptor-checked reader and must hold the approved bytes (one final newline may differ). The generated notes must pass the index's own metadata rules before they are previewed. The first problem stops the setup. It names the notes created and verified, and any note that now exists but was not verified, for the person to inspect; nothing is deleted or retried. One setup runs at a time. On success, and only while the setting is still on, the vault and folder are connected for the repository, as **Connect Knowledge Vault** would have done; a connection failure is reported, never shown as success.
6. **Authority stays where it was.** Notes remain navigation claims under ADR 0016. Turning the layer on, creating notes or connecting a vault grants no execution authority, changes no gate or decision, and sends nothing to a provider. Later edits, regeneration or updates of notes stay out of scope and need their own reviewed slice.

## Consequences

- People who never turn the setting on see no knowledge features. A person who connected a vault before this change sees the knowledge rows again once they turn the setting on; the saved connection is kept.
- D-060 gains one named exception: the opt-in **Set Up Knowledge Vault** may start the Obsidian CLI with the fixed command set above, to create previewed notes in an empty vault. No other vault write is authorized.
- Obsidian must already be running, and the folder must have been opened as a vault in Obsidian with its folder name as the vault name. Setup cannot do either step for the person. The CLI would start Obsidian, but each CLI command runs in its own process group, which is ended when the command exits; an Obsidian started that way could be closed.
- Setup runs only in a local window: like indexing, it is refused in any remote window, including VS Code's Remote - WSL window. *Amended by [ADR 0032](0032-remote-wsl-knowledge-and-windows-ci.md): a trusted Remote - WSL window whose extension host is Linux is now supported; every other remote stays refused.*
- A multi-call binary reached through a symlink (for example a Snap launcher) is run by its canonical target, so it is not supported; setup then stops at the vault check and writes nothing.
- In a non-default VS Code profile, the user's application-scoped value may be in effect without appearing as `globalValue`. The effective value is then used, but only when no workspace or folder value exists.
- Windows, macOS and remote hosts are refused for setup, as they are for indexing under ADR 0016.

## Validation

- Unit tests cover:
  - the empty-vault rules;
  - the plan and the preview;
  - the command allowlist;
  - a fake CLI that creates the notes, which the knowledge reader then indexes with locally matched sources;
  - refusal when Obsidian knows the vault at another folder;
  - refusal with an old Obsidian or a timeout;
  - a read-back mismatch, and a note that appeared at the path as the CLI ran, each named as not verified;
  - a vault, a different folder at the same path, or an executable that changed after the preview: nothing runs;
  - a vault name that starts to mean another folder partway through: setup stops before the next create;
  - the setting turned off during setup: setup stops before the next command;
  - an executable inside the repository or a workspace folder, or writable by others, and a private home reached through a symlink, refused;
  - sources the index would not read are not recorded, and a repository in a hidden folder is refused before writing.
- Extension tests cover:
  - the setting off (no rows, no prompts, no scan; a workspace-level value is ignored);
  - each knowledge command says the layer is off and changes nothing, and turning it on or off redraws the views without a reload;
  - an `obsidian` inside the repository is refused, first on PATH or not;
  - the full setup through a fake `obsidian` executable on PATH: declining runs nothing; approving shows the executable and every note, then runs exactly `version` and, for each note, the vault check and a four-argument create from the executable's folder, then connects.
- Not yet validated: a run against the real Obsidian CLI (1.12.7 installer). Its exit codes, its behaviour when parent folders are missing or a file already exists, and its treatment of the final newline are undocumented, and must be confirmed on a real install before this is called verified.
- Residual: Node has no directory-relative writes, and Obsidian resolves the vault name inside the app. A note created in the moment between a check and the `create`, or a vault re-registered under the same name in that moment, is detected afterwards by the read-back and the next vault check, not prevented. Targeting by `vault=<id>` would narrow the second case; how to obtain a vault's ID from the CLI is not documented on the page read, so it is not used.
