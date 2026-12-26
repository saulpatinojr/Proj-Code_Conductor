# Install, update and uninstall

Implements I01 from #33/#32. Architect Code Conductor ships as one VS Code extension (a `.vsix`).
The extension carries:

- the `ccon` runtime, bundled into a single file;
- the packaged defaults ([`PACKAGED-DEFAULTS.md`](PACKAGED-DEFAULTS.md));
- the contract schema.

It works in any repository without cloning or building Architect Code Conductor. There is no hosted
backend: everything runs, and is stored, on the machine where your workspace lives.

## Get the beta

The current release is 0.2.1. Install it from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=hybridcloudworks.code-conductor-vscode), or from the command line:

```bash
code --install-extension hybridcloudworks.code-conductor-vscode
```

To verify the package yourself first, download `code-conductor-0.2.1.vsix` and `SHA256SUMS` from the [v0.2.1 GitHub release](https://github.com/saulpatinojr/Proj-Code_Conductor/releases/tag/v0.2.1), then:

```bash
sha256sum -c SHA256SUMS
gh attestation verify code-conductor-0.2.1.vsix --repo saulpatinojr/Proj-Code_Conductor
code --install-extension code-conductor-0.2.1.vsix
```

`sha256sum` does not exist in Windows PowerShell. There, run `Get-FileHash .\code-conductor-0.2.1.vsix -Algorithm SHA256` and `Get-Content .\SHA256SUMS`, and check that the hash printed by the first command matches the `.vsix` line in the second. The release notes carry the full, exact `gh attestation verify` command, and [`RELEASE.md`](RELEASE.md) explains it.

The extension does not put `ccon` on `PATH`; run the bundled runtime by path. In PowerShell, this uses the newest installed version, so it keeps working after an update:

```powershell
function ccon { node (Get-ChildItem "$env:USERPROFILE\.vscode\extensions\hybridcloudworks.code-conductor-vscode-*\dist\ccon.js" | Sort-Object LastWriteTime | Select-Object -Last 1).FullName @args }
```

See [`STATUS.md`](STATUS.md) for the recorded release evidence.

## Prerequisites

| Requirement | Why |
|---|---|
| VS Code 1.105 or later | The extension's `engines.vscode`. |
| Node.js 22 or later on `PATH` | The extension runs its bundled runtime with `node`. |
| Git | Agent worktrees, diffs and commits. |
| GitHub CLI (`gh`) | Startup diagnostics, the GitHub gate and draft pull requests ([`GITHUB.md`](GITHUB.md)). |
| The official clients you want to use (Claude Code, Codex, Kiro), installed and signed in | Each provider runs through its own client ([`AUTHENTICATION.md`](AUTHENTICATION.md#client-states-before-a-provider-starts)). |

APM is needed only for repositories that package agent packs
([`APM-EXECUTION.md`](APM-EXECUTION.md)). Terraform, Ansible and package managers are
needed only by the gate profiles that use them ([`GATE-PROFILES.md`](GATE-PROFILES.md)).

## Compatibility

- **Windows, macOS and Linux.** Providers and gate commands run in their own process
  group on POSIX only ([`APPROVALS.md`](APPROVALS.md)).
- **Remote workspaces** (SSH, WSL, Dev Containers, Codespaces): the extension runs on the
  workspace host (`extensionKind: workspace`), so install Node.js, Git and the clients
  there.
- **Untrusted workspaces:** discovery and execution stay off until you grant Workspace
  Trust ([`VSCODE-EXECUTION.md`](VSCODE-EXECUTION.md)).
- **Virtual workspaces** (no local file system) are not supported.

## Install

From the Marketplace: search **Architect Code Conductor** in the Extensions view, or run
`code --install-extension hybridcloudworks.code-conductor-vscode`.

From a release `.vsix`:

```sh
code --install-extension code-conductor-<version>.vsix
```

You can also use the Extensions view: open its `…` menu and choose **Install from
VSIX…**. Then open any repository and trust it, and run
**Architect Code Conductor: Doctor** (0.1.3 and earlier name it
**Code Conductor: Doctor**). The command displays each client's
installed, signed-in, healthy and trusted state, and what to do next.

Since 0.2.0 the extension is [listed on the Marketplace](https://marketplace.visualstudio.com/items?itemName=hybridcloudworks.code-conductor-vscode). Each release's `.vsix` is also
attached to its GitHub release, with checksums, an SBOM and a provenance attestation to verify first
([`RELEASE.md`](RELEASE.md#verify-a-package)). CI also packages it under a
validation-only publisher on every pull request.

## Run `ccon` commands yourself

The extension does not put `ccon` on your `PATH` or change your shell configuration.
Commands the extension copies for you already name its bundled runtime:

```sh
node '<extension folder>/dist/ccon.js' worktrees --remove-clean
```

The extension folder is in VS Code's extensions directory, for example
`~/.vscode/extensions/<publisher>.code-conductor-vscode-<version>`. On a remote host (SSH,
WSL, Dev Containers) it is under `~/.vscode-server/extensions` there. Command lines shown
elsewhere in these docs as `ccon <command>` mean the same thing.

On Windows the extension formats copied commands for PowerShell. A command whose values
PowerShell would not pass on exactly is not offered for copying; use the native surface
the step names instead.

## Update

A Marketplace install updates through VS Code's normal extension updates. For a `.vsix`
install, install the newer `.vsix` the same way; VS Code replaces the installed version. Your local
evidence and settings stay. Workstation trust is bound to each provider client's version,
not the extension's. After you upgrade a client, run its smoke tests again.

## Uninstall

```sh
code --uninstall-extension <publisher>.code-conductor-vscode
```

You can also uninstall from the Extensions view.

Uninstalling removes the extension only. Architect Code Conductor never uploads anything, and it
leaves your data where it is:

- `~/.code-conductor/`, or `$CODE_CONDUCTOR_HOME` if you set it:
  - `runs/`: manifests, events, approvals, handoff packets and stored gate output;
  - `worktrees/`: agent worktrees;
  - `workstation.json`: smoke-test trust;
  - `context-optimization-stats.json`: local context-preparation estimates;
  - `tmp/`: short-lived working folders (a pull request body, a temporary Git index, a
    smoke-test workspace, a client probe). Each is removed when its step ends; if Code
    Conductor is killed mid-step one can be left here, and it is safe to delete;
  - `reports/`: reports written by the owner scripts when you do not pass `-OutFile` or
    `-EvidencePath`.
- `~/.code-conductor/config.json`: your preferences. It is always read from your home
  folder, even when `$CODE_CONDUCTOR_HOME` is set.
- `.code-conductor/config.json` in a repository: that workspace's preferences, if you
  created any.
- `cc/…` branches in your repositories, which hold any agent commits.
- VS Code's per-workspace state for the extension: a non-secret discovery cache.

To remove everything, do this **before** uninstalling:

1. Run `worktrees --remove-clean`. Review and remove any other worktrees with
   `git worktree remove`.
2. Delete the `cc/…` branches you no longer need with `git branch -D`.
3. Delete `~/.code-conductor/`, and `$CODE_CONDUCTOR_HOME` if you set it.

Architect Code Conductor stores no credentials. Sign-in state stays in each official client and is
removed through that client (for example `claude auth logout`, `codex logout` or
`kiro-cli logout`).

## Validation

CI's release preflight checks the package itself:

1. It packages the `.vsix` and unpacks it outside the checkout, as VS Code installs it.
   Packaging includes only the `files` that `apps/vscode/package.json` lists: the two
   bundles, the defaults, the schema, the icon, the README, the changelog and the
   licence (vsce adds the manifest).
2. It requires the unpacked package to hold only regular files that match the release
   allowlist, and every required file.
3. It runs the bundled runtime from that copy against an unrelated empty folder, with a
   fresh home and no `node_modules`. The runtime must validate its packaged defaults,
   report the packaged version, and leave the folder untouched.

To run the same check locally:

```sh
VSCE_PUBLISHER=code-conductor-validation npm run package:vscode
unzip -q release/code-conductor-*.vsix -d /tmp/vsix-install
node scripts/smoke-vscode-bundle.mjs --extension /tmp/vsix-install/extension
```

Installing into VS Code itself on a clean machine (Windows, macOS, Linux and remote)
remains owner workstation validation (#4).
