# Optional APM workflows

APM remains optional. Basic handoffs require no package install. The supported
version is 0.40.0, coordinated with Agent Packs (ADR 0015 / D-077) and named once in
`packages/apm-adapter/src/pins.ts`.

## Available cockpit actions

- **Inspect Pack Provenance:** local metadata only, with source-file SHA-256 hashes.
  A supported reference names the reviewed `hybridcloudworks/Proj-AgentPacks`
  distribution mirror and a full commit. The source remains
  `saulpatinojr/Proj-Agent_Packs`. It also compares each pack's deployed files with
  the hashes in the lock's `deployed_file_hashes` (never through a symlink; bounded
  to 1,000 files and 64 MiB), lists changed, missing and unsafe files with how to
  remediate, and names the newest passing audit an apply recorded for this
  repository and whether its files changed since. A content comparison, not an audit.
- **Audit Packs:** explicitly starts `ccon apm-audit .` in the selected trusted
  local or WSL workspace; any other remote is refused and starts nothing. The CLI checks the version. On local Linux or WSL with bubblewrap it
  then runs the audit an apply uses: the reviewed pack policy, the repository
  mounted read-only, output sanitized and bounded, and `PASSED` or `FAILED` with the
  output's SHA-256. A repository needs no `apm-policy.yml` for this. Without
  bubblewrap, it runs the native audit with the repository's own `apm-policy.yml`
  and says it is unsandboxed; with no such file it reports `ERROR apm.policy` and
  starts nothing. Failures remain failures; partial output and timeout diagnostics
  stay in the terminal. This command installs nothing and grants no runtime authority.
- **Preview Pack Projections:** select one or both reviewed public TypeScript/
  GitHub engineer packs and compare staged Codex projections. Requires trusted
  local Linux or a WSL workspace, APM 0.40.0 and bubblewrap. Downloads occur only on request; the
  selected repository remains unchanged. Available without existing APM metadata
  through the command palette.
- **Plan Pack Install:** choose one change to one reviewed pack. The picker offers
  only what fits the repository's `apm.yml`: **Add** for a pack it does not declare,
  **Remove** for one it does, and **Update** for one declared at another commit
  (while such a pack exists, only that pack can be changed). A task runs
  `ccon apm-install --plan [--update|--remove]` (below); when it finishes, the saved
  plan opens as a read-only review naming the action and listing every file, the
  exact content of each projection it adds, a line diff for each one it replaces
  (the full before and after when a file is too large to diff), the metadata after
  applying and the digest. A saved plan whose content no longer matches its digest
  is not listed or opened. A manifest no plan can reproduce is
  explained instead, and nothing starts.
  Offered under **Packs** in every trusted local Linux workspace, including one with
  no APM files yet. The repository is unchanged.

Preview, Plan and Apply also run when VS Code on Windows opens the repository in
WSL (**WSL: Connect to WSL**): the extension, APM, bubblewrap and the approval
terminal all run inside the WSL distribution, so install APM 0.40.0 and bubblewrap
there. Every other remote (SSH, Dev Containers, Codespaces, tunnels) and VS Code on
Windows or macOS without WSL are refused, and the tree says why.
- **Apply a Saved Plan:** choose one of this repository's saved plans; its review
  opens, a blocked plan stops there, an outdated one stops there too, and an
  applicable one asks you to continue in a terminal. A plan is **outdated** when
  `apm.yml`, `apm.lock.yaml` or `.gitignore` no longer has the bytes it was computed
  against, for example because it was applied; its digest covers those bytes, so
  applying it would be refused. The row counts applicable, blocked and outdated plans. That task runs `ccon apm-install --apply <digest>` with the plan's action, which recomputes the
  plan and asks you in that terminal to type a confirmation code. Continuing in
  VS Code is not approval, and VS Code never answers the prompt. When the
  repository already holds exactly what the plan would write, apply says
  "Nothing to write", asks nothing and writes no evidence; it is not reported as
  an installation, and `ccon apm-audit .` audits the repository as it is.

CLI equivalent:

```sh
ccon apm-preview --repo /absolute/repository --packs typescript-distinguished-engineer-pack
```

Use both catalog names separated by a comma to compare both packs. Terminal JSON
contains exact before/after text and SHA-256 hashes, operations and conflicts,
the source pins, lock digests and a digest of the comparison. `audit` describes
the disposable staged project only. Unmanaged, modified, shared or unsafe local
instructions block replacement/removal candidates. This result is explicitly
`selected-pack-projections-only`: no manifest/lock merging, other-target cleanup,
deployment or installation approval is implied.

Materialization uses a write-isolated native sandbox with scripts/executable
grants denied. It is not a confidential-read or network sandbox. An APM executable
inside the hidden home may be unavailable; unsupported hosts/namespace setup fail
explicitly. No prerequisite is installed automatically. See [ADR 0017](adr/0017-write-isolated-pack-projection-preview.md).

APM 0.40.0 also deploys each skill's carried `LICENSE` beside its `SKILL.md`, and
writes a self-ignored `.apm-local/` install record. The comparison accepts those
licenses as projections and skips only a real root `.apm-local` directory, as it
already skips `apm_modules`; any other unexpected staged output is still refused.

### Install, update and removal plans (CLI, staged; #142)

```sh
ccon apm-install --plan --pack github-expert-engineer-pack --repo /absolute/repository
```

Computes, in the same write-isolated sandbox, the exact result of adding **one**
reviewed pack: the bytes APM writes for `apm.yml`, `apm.lock.yaml` and `.gitignore`,
every projection for the targets `apm.yml` declares with its operation, the staged
audit result and a `digest`
over all of it plus the repository's before-state hashes. Nothing in the repository
is written, and a plan is not an approval.

- **No `apm.yml`:** the plan proposes a minimal manifest named after the folder,
  with `targets: [codex]`, the pinned pack and `compilation.source_attribution: true`
  (the reviewed pack policy requires it).
- **Existing `apm.yml`:** the pack reference is appended to `dependencies.apm`, and
  comments, key order and every other byte are kept. Planning is refused, with the
  cause, when the manifest's `targets` is not a list of distinct targets from the six
  validated ones (below), lacks
  `compilation.source_attribution: true`, declares MCP dependencies, scripts or other
  unsupported keys, uses YAML aliases, or lists a dependency that is not a reviewed
  pack at its reviewed pin. Plan those manifests natively instead. An existing
  `apm.lock.yaml` that records packages the manifest does not declare is also refused.
- **`.gitignore`:** the repository's file is staged so the plan shows APM's exact
  append (`apm_modules/`). A rewrite instead of an append blocks the plan.
- **Exit status:** `0` plan computed and applicable; `2` plan computed but `blocked`
  lists modified, unmanaged or shared files, or a pack that would deploy nothing;
  `1` refused or failed. The repository's
  metadata is re-read after APM runs, and a change during planning fails the plan.

Re-planning after the plan's bytes are in place reports every file `unchanged`
(verified on APM 0.40.0, 2026-12-10). `.apm-local/` is APM's own working state and
is not part of a plan.

```sh
ccon apm-install --plan --update --pack typescript-distinguished-engineer-pack --repo /absolute/repository
ccon apm-install --plan --remove --pack github-expert-engineer-pack --repo /absolute/repository
```

- **`--update`** moves a pack that `apm.yml` declares at another full 40-character
  commit to its reviewed pin, editing that one entry in place (its comments stay; a
  comment naming the old version is left for you to correct). The old commit is never
  downloaded: the lock's recorded per-file hashes decide which files still hold
  exactly what it deployed, and only those are replaced or removed. Abbreviated
  commits, tags and branches are refused.
- **`--remove`** drops the pack from `apm.yml`. A file it deployed is removed only
  while it still holds the recorded bytes and no retained package owns it; an edited
  file blocks the plan (exit 2), and a file without a recorded hash refuses it.
  Removing the last pack leaves `dependencies.apm: []`. Without `apm_modules/` (Code
  Conductor never creates it), the plan keeps `apm.lock.yaml` as the empty format-2
  lock native APM 0.40.0 writes in place: the plan stages your existing lock, and APM
  rewrites it with no dependencies. With `apm_modules/` present, the plan removes the
  lock, as `apm prune` does while that cache still holds the removed package. (APM
  never lowers a rewritten lock's format once it was 2 or later.) Code Conductor reads
  that empty form, so a pack can be added over it, and refuses a format-2 lock that
  records packages (registry or semver sources).
- **`apm.yml` formatting:** your comments, key order and bracket spacing are kept. An
  added pack turns a one-line list such as `apm: []` into one entry per line, since a
  pinned reference does not fit on one line.
- **One stale pack at a time:** while any pack is declared at a commit other than its
  reviewed pin, every plan except updating or removing that pack is refused, because
  staging installs every other declared pack and only reviewed pins may be installed.
  Adding a pack declared at another commit is refused with a pointer to `--update`.

Verified on APM 0.40.0, 2026-12-10, against native APM on copies of the same
repository: updating the TypeScript pack from v1.5.0 (`bc62fd8`) to the reviewed pin,
removing the GitHub pack while the TypeScript pack stayed, and removing the last
pack each produced a tree identical to native `apm install` (plus `apm prune`) on
the edited manifest, apart from the lock difference above. An edited skill blocked
the removal with exit 2.

#### Targets

A plan deploys to, and compares, exactly the targets `apm.yml` declares, in any
combination of the six validated for ADR 0018: `copilot`, `claude`, `codex`, `kiro`,
`antigravity` and `agent-skills` (a new `apm.yml` gets `targets: [codex]`). The
staged install passes the same list to APM. Only these projection paths are accepted,
as APM 0.40.0 writes them; any other staged output refuses the plan:

| Target | Projections |
|---|---|
| `codex` | `.codex/agents/<name>.toml`, `.agents/skills/<skill>/…` |
| `copilot` | `.github/agents/<name>.agent.md`, `.github/instructions/<name>.instructions.md`, `.github/prompts/<name>.prompt.md`, `.agents/skills/<skill>/…` |
| `claude` | `.claude/agents/`, `.claude/commands/`, `.claude/rules/` (`<name>.md`), `.claude/skills/<skill>/…` |
| `kiro` | `.kiro/agents/`, `.kiro/prompts/`, `.kiro/steering/` (`<name>.md`), `.kiro/skills/<skill>/…` |
| `antigravity`, `agent-skills` | `.agents/skills/<skill>/…` |

A skill folder holds Markdown files and its carried `LICENSE`. Files recorded for a
target `apm.yml` does not declare are never compared, so their removal is never
inferred. Other targets, such as `cursor` or `gemini`, refuse the plan.

- **A pack must deploy something.** APM installs, but deploys nothing from, a pack
  that declares none of the active targets: both reviewed packs declare
  `agent-skills`, `claude`, `codex`, `copilot`, `gemini` and `kiro`, so under
  `antigravity` alone they deploy nothing. Adding or updating such a pack is blocked
  (exit 2) with the targets it supports; removing one is planned.
- **Kept folders.** After a removal, the client folders `.claude`, `.codex`,
  `.github` and `.kiro` are kept even when empty, as native APM keeps them; `.agents`
  and emptied folders below a client folder are removed.

Verified on APM 0.40.0, 2026-12-10, by applying each plan in a pseudo-terminal and
comparing with native `apm install` (plus `apm prune` for a removal) on a copy, with
all six targets and a local skill unless stated: adding the TypeScript pack (241
files), then the GitHub pack (145 more); removing the GitHub pack; removing the last
pack, with and without a local skill; updating the TypeScript pack from v1.5.0
(`bc62fd8`, 41 replaced, 24 added); adding the GitHub pack under
`targets: [claude, copilot]` (98 files); and removing a pack natively installed
under `antigravity` alone. Each applied tree was identical to native APM's, lock and
kept folders included, and re-planning after the second add reported 386 files
unchanged. Adding a pack under `antigravity` alone was blocked, and `[cursor]`,
`[codex, codex]` and `[]` were refused.

#### Local source (the repository's own skills)

APM also deploys a repository's own content from `.apm/`: each folder under
`.apm/skills/<name>/` is copied to every declared target's skills folder (for
Codex, `.agents/skills/<name>/`), and the lock
records those files under `local_deployed_files` with owner `.`. A plan reproduces
that. It copies the local source into staging so APM itself writes the local
projections and lock entries, compares the local projections like the pack's, and
lists every staged local file with its hash under **Local source** in the review.

- **Supported:** regular, non-executable Markdown (`.md`) files in skill folders
  under `.apm/skills/<name>/` (at most four nested folders, 200 entries in all), each
  skill with a `SKILL.md` (ADR 0018 §2: local source is limited to non-executable
  skills). Anything else under `.apm`, such as `.apm/agents`, prompts, instructions,
  scripts, `LICENSE` files, symlinks, hard links or executable files, refuses the plan
  with the path; move it out of `.apm` or plan natively.
- **Bound to the plan:** the digest covers the local source. `--apply` recomputes the
  plan, binds the local source into the approval, and refuses if it changed after
  the approval was given; nothing is written then.
- **Only additions:** a plan adds a local projection that is not there yet and keeps
  one that is unchanged. It does not refresh or remove a deployed local projection
  whose source was edited or deleted: APM 0.40.0 does that only with a deployment
  receipt from its own earlier install in the same user home, which a staged plan
  never has, and without one native APM keeps the file and refuses. Such a plan is
  blocked (exit 2) with the remediation: move `.agents/skills/<name>/` aside (delete
  it if it holds no edits), then plan again, which adds the current version.
- **Last pack removed:** the lock stays, recording only the local deployments.

Before this, a plan for a repository with its own `.apm/skills` silently dropped
the local deployments from the planned lock, which would have left those files
unowned.

Verified on APM 0.40.0, 2026-12-10, by applying each plan in a pseudo-terminal and
comparing with native `apm install` (plus `apm prune` for a removal) on a copy:
adding the GitHub pack to a repository whose one local skill was never installed,
and to one where it was already installed; adding it after the skill's source was
edited, and after it was deleted, once the remediation above was followed; and then
removing that last pack. Each applied tree was identical to native APM's, lock
included; re-planning after the first add reported every file unchanged, and the
edited and deleted cases were blocked before the remediation. The plan refused `.apm/agents`, `.apm/prompts`, a script in a skill, an
executable `SKILL.md`, a skill without `SKILL.md`, a symlink, a hard link and a
symlinked `.apm`.

### Applying a plan (CLI)

```sh
ccon apm-install --apply <plan-digest> [--update|--remove] --pack github-expert-engineer-pack --repo /absolute/repository
```

Pass the same `--update` or `--remove` as the plan; the action is part of the digest.

1. Recomputes the plan in staging and refuses if its digest is not the one you reviewed,
   or if it is blocked. An unchanged plan applies nothing and asks nothing.
2. Asks in this terminal: you type the confirmation code shown with the exact file list.
   The approval binds the plan digest, the APM executable's path and SHA-256, and the
   current bytes and permission bits of every planned path; a change while you decide
   rejects it. A non-interactive terminal cannot approve.
3. Records the before-state privately under `<conductor home>/apm-install/` (mode 0600),
   then writes exactly the planned bytes: projections first, `apm.lock.yaml` last, never
   through a symlink, existing modes kept, new files `0600`.
4. Re-hashes every written file, runs `apm audit --ci` with the reviewed policy against
   the repository mounted read-only, and checks the hashes again.
5. On any failure, restores only files that still hold exactly what it wrote (a removed
   file is recreated with its earlier mode); a file edited in the meantime is left alone
   and listed for inspection with the evidence path.
6. After a successful update or removal, removes the directories that removed files
   left empty, one at a time and never recursively; the repository root and the
   client folders `.claude`, `.codex`, `.github` and `.kiro` are kept, as native APM
   keeps them.

Exit 0 means installed and audited; 1 means not installed (refused, not approved,
failed and restored, or left for inspection as stated). Nothing is staged or committed:
review the result in Source Control. This writes files directly instead of applying a
native Git patch, as the accepted [ADR 0018 amendment](adr/0018-approved-apm-artifact-deployment.md)
(D-080) records.

Verified in VS Code 1.150 with an installed VSIX on 2026-12-10: **Plan pack install**,
the review, the modal, and the typed code in the task terminal, for an add, an update
and a removal with `targets: [claude, codex]`
([evidence](validation/2026-12-10-vscode-pack-apply-clickthrough.md)). After removing
the last pack, a plan keeps the empty format-2 lock when `apm_modules/` is missing, as
native APM 0.40.0 does (owner decision, 2026-12-11). Planned and applied from the CLI
on a repository Code Conductor had installed, the tree was identical to native
`apm install` (then `apm prune`, which left the lock) on a copy; with `apm_modules/`
present, the plan still removes the lock.

## Orchestrator blueprint generation

The internal runtime renderer produces the ten `.agent/` context files,
`ORCHESTRATOR.md`, a versioned `orchestration.json` proposal and one handoff
template per assignment. It validates the full team graph before rendering,
keeps manual/native binding labels explicit, binds file hashes to the interview
and input digests, and rejects colliding or unsupported handoff filenames.

Its pure update planner compares an owner-private accepted baseline with current
file bytes. Redo preserves human text outside an unchanged managed Markdown
region. Existing files without that baseline, edited managed content, missing
accepted files and annotations on retired handoffs produce conflicts. A conflict
returns no applicable changes. Markers alone never establish ownership. The
machine JSON must match the accepted baseline exactly before replacement.

These functions prepare proposals only. They do not record acceptance, write
project files, run an AI review, or activate a blueprint in the task runtime.
Their before/after bytes still require the reviewed artifact application path.

The VS Code **Orchestrator status** cockpit entry is a local read-only inspection.
It shows bounded APM inventory evidence and, when available, hashes of the existing
interview-only draft without displaying private answers. It labels catalog
discovery, team metadata/review, accepted-baseline, application and runtime-use
states as pending or unknown when evidence is absent. It does not read project
`.agent/` files, invoke the catalog, validate a team graph, run the blueprint
update planner, contact a provider or write project files. The displayed interview
draft hashes describe an unreviewed and unapplied interview-only proposal; this
inspection does not activate a runtime blueprint or complete #140/#142. Each
untitled report is a timestamped static snapshot; it does not refresh when local
inventory or interview data changes, so rerun **Architect Code Conductor: Inspect
Orchestrator Status** to obtain a new snapshot.

## Orchestrator interview preview

The explicit **Orchestrator Interview / Redo** command offers defaults or three
short answers: mission/success, priorities/constraints and working style. It opens
a plaintext proposal for the ten `.agent/` context files. **Save answers** stores
only the repository-specific interview in VS Code SecretStorage; Cancel preserves
the previous answers. Redo prefills the confirmed values and can reset the draft
to defaults. Answer origin remains distinct from user confirmation.

This setup stage starts no provider and applies no project files. Installed-pack
analysis, approved AI review, graph validation, ownership comparison and guarded
application remain required before its proposals can become a runtime blueprint.
Unknown skills/tools/history remain explicitly unknown. Existing memory is never
read or replaced by this preview. Setup is on demand, not an activation-time
questionnaire or model call.

## On-demand catalog discovery

`ccon apm-catalog --repo /absolute/repository` fetches the canonical mirror's
catalog and release tags explicitly. Each candidate records its virtual package,
declared version and immutable full commit; packs sharing a commit stay distinct.
`locallyPresent` marks exact source-associated versions whose recorded projections
are present as safe regular files/directories (hashed entries must be files).
It does not verify their contents or establish an
audit pass. Missing/incomplete local metadata leaves versions visible with a
diagnostic. Consumers can hide present versions and offer other releases.

Pass `--select '<id>'` using a returned compound ID to refetch authoritative
membership and check the selected package's name, version and declared targets
at its exact commit. The response includes catalog/package manifest hashes;
targets remain publisher claims and runtime eligibility remains unverified.
Discovery is bounded to 1,000 tags, 1 MiB per HTTP response and 15 seconds per
operation; a truncated version list is explicitly incomplete. Public GitHub rate
limits and proxy/TLS failures remain visible. Requests use configured proxy and
TLS trust without collecting client credentials or following returned URLs.

This CLI foundation starts no APM/provider process and writes no project files.
It does not extend the fixed two-pack projection preview, install a selected
release, or expose the planned +/−/Save controls yet.

The VS Code **Discover APM Pack Catalog** action runs this bounded request only
after an explicit user command in the selected trusted workspace and keeps the
CLI result visible in its task terminal. **Validate APM Catalog Selection**
accepts a copied compound version ID and invokes `--select <id>`, which refetches
canonical membership and checks package/version/target metadata. These actions
surface candidate/selection metadata only; they do not establish signature,
audit, trust, installation or runtime eligibility. A missing bundled CLI runtime
is reported visibly without a fallback. Neither action runs during activation or
changes APM files, installs packages, or starts providers, MCP servers or hooks.

### Optional suggested packs

In a trusted local Linux or WSL workspace with APM discovered, choose
**Suggested packs…** inside **Plan pack install**. This fetches Agent Packs'
reviewed `pack-presets.yml` from the same immutable mirror commit as the catalog.
Matching uses only local filenames, not file contents; no path is sent to GitHub.
The picker shows the reason and up to three example paths for each match.
It skips symbolic links, `node_modules` and dot-folders other than `.github`,
does not descend beyond 12 directory levels, and stops without suggestions if
the scan exceeds 10,000 entries.

A missing preset file or no matching signal produces no suggestions. Invalid
preset data (including files over 64 KiB) is rejected as a whole, and packs
without a discovered catalog version are omitted with a diagnostic. The manual
picker still works without a catalog request. Press Esc to decline; no plan is
created. Suggestions do not extend the fixed reviewed install allowlist:
unreviewed matches are catalog candidates only. Choosing an eligible pack
starts the normal read-only add or update plan. Review and explicit terminal
approval are still required to apply it; nothing is installed globally or
silently.

`ccon apm-catalog --repo /absolute/repository --suggest` lists the catalog commit,
matches and diagnostics without starting APM, saving a plan or writing project
files. It is an explicit alternative to `--select`, not an install command.

### Inventory evidence

Inventory states mean only:

| State | Evidence |
|---|---|
| declared | Reviewed pinned reference exists in apm.yml; no matching lock entry. |
| locked | GitHub host, mirror identity, virtual package path and full commit match. |
| mismatch | A candidate lock entry exists but its source or commit differs. |
| unsupported | Reference is outside the reviewed pinned mirror format. |

A locked entry is not an audit pass, authentication, trust or permission to run
providers, hooks or MCP servers. Recorded projection paths are inventory; they
are not a proposed installation diff. The inventory reads no audit state from the
lock: the only audit it names is the newest passing one an apply recorded in the
owner-private evidence for this repository, with whether its files changed since.

Reads are limited to 1 MiB per metadata file and 1,000 dependencies/projection
paths per list. Symlinked metadata, malformed shapes, unsupported lock formats,
unsafe projection paths and ambiguous source associations fail visibly. Parser
errors do not echo source snippets. Refresh or reopening provenance regenerates
its read-only virtual document; nothing writes into the repository.

## Remaining installation workflow (#142)

### Approved interaction

The owner's clarified UX is the implementation target, not the current static
inventory UI:

- **+** fetches the canonical mirror's available pack/version catalog on demand.
  Exclude already installed exact versions; distinguish an available update from
  another copy. Resolve selection to immutable full commits and show provenance.
  Fetching a catalog installs nothing and starts no model.
- **−** enters removal editing. **×** marks individual packs for removal, with
  undo/cancel. No package or project file changes while marking removals.
- **Save** is the removal commit trigger. It submits the whole pending selection,
  stages removals and orchestrator reevaluation as one workflow, and applies only
  the reviewed, freshly approved change set. Failure retains an explicit pending/
  repair state; it never reports a partially verified operation as saved.
- Successful additions illuminate an **Orchestrator** button. The user presses
  it to rebuild the team blueprint/handoffs. Removals invoke that reevaluation
  through **Save**, without requiring a separate Orchestrator click.
- The rebuilt system includes `SOUL.md`, `MEMORY.md` and correlated orchestration/
  handoff files. Preserve human-owned content and annotations. Generated routing
  and handoff contracts must be validated and consumed by the existing runtime;
  creating disconnected documentation is insufficient.

The owner chose **metadata validation plus approved AI review**, with quickness
and quality both required. Build a deterministic candidate first, batch related
changes and review the affected team/dependency/handoff delta once. Reuse a prior
validated analysis only when its complete relevant input hashes match. Validation
receipts are not approval: provider/context and file-application permissions remain
fresh action-bound decisions. Deterministic checks run over the complete resulting
graph for missing/unsupported agents, dependencies, cycles, roles and handoffs.
SOUL/MEMORY content cannot grant runtime authority or contain credentials.

Catalog expansion and orchestration-file ownership/runtime integration require the
reviewed boundaries in [ADR 0018](adr/0018-approved-apm-artifact-deployment.md) and
the accepted [ADR 0019](adr/0019-pack-controls-and-orchestrator-blueprint.md).

[ADR 0018](adr/0018-approved-apm-artifact-deployment.md) defines the remaining
preview/approval/artifact-application boundary. Native fixture testing reproduced
unowned-file deletion and annotated-skill overwrite during same-version reinstall
without `--force`; direct customer-tree reinstall is unsuitable for this workflow.
The reviewed design keeps generation in staging and requires complete per-file ownership,
fresh approval, constrained application and deployment-correlated native audit.
The design is accepted. The single-pack install (`ccon apm-install --plan`, then
`--apply`, with `--update` and `--remove`) is implemented with direct verified writes
under the accepted 2026-12-10 ADR 0018 amendment.

The fixed-catalog Codex projection comparison and the single-pack install plan
(exact `apm.yml`, `apm.lock.yaml`, `.gitignore` and projections for any of the six
validated targets, including the repository's own `.apm/skills`) and its
digest-bound, audited apply are available for adding, updating and removing one
reviewed pack, from the CLI and VS Code. Existing APM owns resolution and lock generation;
Architect Code Conductor must not hand-edit the lock or overwrite human instructions.

The official 0.33.0 CLI advertises `install --dry-run`, `--only apm`, `--target`,
`--no-trust-bin` and `--root`. These findings, and the reinstall behavior above, were
observed on APM 0.33.0. Re-verified on the 0.40.0 pin on 2026-12-10: native reinstall,
upgrade and uninstall now keep unowned and locally edited files without `--force`, while
`--force` still overwrites annotations and `--dry-run` still omits stale-file cleanup
([evidence](validation/2026-12-10-apm-0.40.0-install-behavior.md); ADR 0018 amendment).
Before exposing installation, validate their actual
semantics using disposable repositories, conflict fixtures, hook/MCP boundaries
and exact generated diffs. A package preview must not invoke a provider, start an
MCP server or execute package hooks. A summary of package names alone is not an
exact projection preview.

Official references:

- [APM 0.33.0 source](https://github.com/microsoft/apm/tree/v0.33.0)
- [APM CLI reference](https://microsoft.github.io/apm/reference/cli-commands/)
- [APM governance](https://microsoft.github.io/apm/enterprise/governance/)
