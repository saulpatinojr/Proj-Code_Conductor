# Architect Code Conductor

**Architect Code Conductor** helps cloud architects carry a design into working,
reviewable change. It is a cloud-architect-first product direction built on a
VS Code-centered, multi-provider orchestration foundation, with isolated
worktrees, recorded evidence, deterministic checks and human approval.

Architecture is the starting point: requirements, official sources, options and
trade-offs, and decisions you can defend. Well-Architected concerns (security,
reliability, cost, operations, performance, sustainability) are the lens. No
model, agent or cloud provider is the authority.

This is a product priority, not a claim that the full cloud-architecture
lifecycle is already shipped. The current repository provides general planning
and orchestration, provider/harness boundaries, isolated worktrees, structured
evidence, human approval checkpoints, and configured deterministic validation.
Cloud-specific research coverage, diagram generation, IaC proposal workflows,
and Well-Architected assessment are not guaranteed built-in capabilities.
Read the [architect workflow and current capability boundaries](docs/ARCHITECT-WORKFLOW.md)
before relying on a stage as implemented.

## Status

**Target:** architect-first workflow, built incrementally on the v0.1 workstation/VS Code foundation.
**Current checkpoint:** [Architect Code Conductor](https://marketplace.visualstudio.com/items?itemName=hybridcloudworks.code-conductor-vscode) is published on the Visual Studio Marketplace (since 0.2.0, 2026-12-10) under the compatibility identifier `hybridcloudworks.code-conductor-vscode`, with the same signed package attached to each [GitHub release](https://github.com/saulpatinojr/Proj-Code_Conductor/releases); it does not itself implement the cloud-architect direction. See [`docs/STATUS.md`](docs/STATUS.md) for release and validation limits, and [`docs/INSTALL.md`](docs/INSTALL.md) for installation.

See [`docs/STATUS.md`](docs/STATUS.md) for the maintained checkpoint, GitHub issue **#7** for the durable product roadmap/backlog, and the [architect-prioritized open-issue assessment](docs/ARCHITECT-ISSUE-PRIORITIES.md) for evidence-based feasibility and priority.

The GitHub repository remains `Proj-Code_Conductor`, and the immutable VS Code
extension/package identifier remains `code-conductor-vscode`. Current-source
builds and the released 0.2.0 use the display name **Architect Code Conductor**;
v0.1.3 and earlier remain branded **Code Conductor** and expose **Code Conductor: Doctor**.
The `ccon` command, public contracts, package IDs, configuration, and local
state paths are not renamed. Exact historical release records and accepted
ADRs retain their original wording. See the naming/compatibility policy in the
workflow document.

## Architect workflow

The target workflow is **requirements → official-source research → options and
trade-offs → reviewable architecture/ADR/diagram and IaC proposal → independent
security, resilience, cost, and architecture challenge → configured
deterministic validation → explicit human approval and native handoff**.
Evaluate security, resilience, cost, operations, performance, and sustainability
explicitly. Azure, AWS, and Google Cloud remain options selected from requirements
and evidence.

Current planning, orchestration, evidence, approval, and validation foundations
support parts of this path; source-backed cloud research, diagrams, IaC, and
cloud-specific independent assessments depend on configured tools/specialists
and are not claimed as complete. See [`docs/ARCHITECT-WORKFLOW.md`](docs/ARCHITECT-WORKFLOW.md)
for stage-by-stage shipped-versus-direction status and safety boundaries.

## Architecture foundations

The workflow is designed to hold your Well-Architected and Cloud Adoption
Framework reasoning, not to replace it. Architect Code Conductor has no built-in
framework assessment. Cloud-specific guidance comes from specialists you install,
such as the cloud architect packs in
[Agent Packs](https://github.com/saulpatinojr/Proj-Agent_Packs). Decisions belong
in ADRs next to the code.

## Security and governance

- Work is classed R0 to R4. R2 adds a challenger from a different provider; R3
  adds a security reviewer and human approval; R4 requires approval before any
  side effect.
- Approvals are bound to the exact recipient, revision, content and diff.
- An implementer cannot approve or merge its own work.
- Provider credentials stay in the official clients, and separately billed API
  use is off by default.
- Worktrees isolate changes. They are not a security sandbox.
- The gates run tests, type checks, Terraform and Ansible checks. They are not a
  security scanner.

See [`docs/APPROVALS.md`](docs/APPROVALS.md) and [`SECURITY.md`](SECURITY.md).

## Privacy and telemetry

Architect Code Conductor sends no telemetry to the project. Neither the VS Code extension
nor the `ccon` CLI uses VS Code's telemetry API or an analytics service. VS Code's own
telemetry follows VS Code's settings.

Nothing goes out when the extension starts, refreshes or watches files: those steps only
read local files and ask whether commands are on your `PATH`.

**What can reach the network, and only after you start it:**

- **The pack catalog.** **Discover APM Pack Catalog**, **Validate APM Catalog
  Selection**, and the optional **Suggested packs** step (`ccon apm-catalog`)
  read public catalog metadata from the GitHub REST API
  (`api.github.com`, repository `hybridcloudworks/Proj-AgentPacks`). These are
  unauthenticated `GET` requests with a `Code-Conductor` user agent. GitHub sees your IP
  address, or your proxy's: they honour `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`.
  Public catalog reads are the only network request type Code Conductor's own code
  makes. **Suggested packs** also requests `pack-presets.yml` from the same mirror
  at the catalog commit. Matching reads filenames locally and sends neither paths
  nor file contents to GitHub.
- **Programs on your machine**, run with your own environment and sign-in:
  - **Provider clients.** When a run executes, the clients you have installed and enabled
    (for example Claude Code or Codex) receive the task prompt, which can include handoff
    notes from earlier assignments. They send it, and the repository content they read, to
    their provider under your account and its terms. A client may also use MCP servers
    you configured in it, some of them remote.
  - **Gates.** The checks a run uses can contact services. For example, the
    `terraform-plan` gate runs `terraform plan` with your cloud credentials and the
    configuration's provider plugins.
  - **`git` and `gh`.** A branch is pushed, and a draft pull request is opened with the
    generated title and body, only after you approve that in a terminal. If the pull
    request cannot be opened, the push stays done. `ccon github-gate` reads a pull request's
    checks, reviews and merge state with `gh pr view`.
  - **APM.** The APM CLI downloads packs from their sources when you preview, apply or audit
    packs.
  - **Doctor.** It asks the clients whether you are signed in (for example
    `claude auth status`).
  - **Your browser** opens documentation, a pull request or its checks when you choose them.
- **Knowledge notes** stay in your local Obsidian vault. The Obsidian CLI and `obsidian://`
  links work locally, and Code Conductor syncs nothing. If you sync the vault (for example
  with Obsidian Sync), the notes go with it. They include the repository's absolute local
  path, source file paths and their SHA-256 digests.

Code Conductor does not ask for your provider or Git credentials and does not store them.
Clients and `git` read them from your environment and configuration. A credential in a Git
remote URL is never shown: the approval prompt shows the URL without it and binds a digest
of the exact URL.

**Where local data is kept:**

- `~/.code-conductor` (or `CODE_CONDUCTOR_HOME`):
  - run records and their event journals, handoff packets and bounded gate output;
  - worktrees;
  - saved pack install plans and apply records, including the earlier contents of files
    an apply changed;
  - `workstation.json` (trust and smoke-test status);
  - local context-optimization estimates;
  - temporary files.
- VS Code workspace storage: local discovery results, the workspace fingerprint and start
  mode, and the knowledge vault connection.
- VS Code secret storage: the interview answers you choose to save.
- Your repository: the files an approved pack apply writes.
- Your vault: the notes knowledge setup creates after you approve them.

## Product shape

Architect Code Conductor v0.x is intentionally **not another standalone desktop app**.

- VS Code is the primary graphical cockpit.
- The Architect Code Conductor extension stays thin and deep-links into native provider/editor/terminal/diff/SCM/PR surfaces.
- An optional thin `ccon` CLI/TUI uses the same versioned core/runtime.
- The packaged extension bundles the compiled runtime; it is published on the Marketplace from 0.2.0; clean-machine installation remains unverified (see [`docs/STATUS.md`](docs/STATUS.md)).
- First run performs explicit local discovery/bootstrap; subsequent starts use cached non-secret state and lazy provider/MCP/APM activation.

### Sibling product: Code Workflow

[Code Workflow](https://github.com/saulpatinojr/Proj-Code_Workflow) is the slim, in-client sibling. It runs multi-agent workflows inside one AI client (Claude Code, Codex CLI, or GitHub Copilot) through that client's own subagents, installs with one script, and has no background runtime. Architect Code Conductor remains the full cross-provider program: routing, risk classes, independence, worktrees, gates, and human approval. Work exported from Code Workflow (`workflow.py export`) can be brought under Architect Code Conductor review with `ccon import <run-manifest.json>`; import never establishes readiness. The boundary and the shared `AgentResult`/`RunManifest` contract are locked in [ADR 0011](docs/adr/0011-code-workflow-sibling-boundary-and-shared-contract.md) (D-057).

## Architecture at a glance

| Layer | Responsibility |
|---|---|
| VS Code | Human cockpit and native editor/terminal/diff/SCM/provider surfaces |
| Architect Code Conductor | Task DAG, routing, risk, authority, context policy, evidence, arbitration, readiness |
| Surface-aware harness adapters | Native extensions, CLI/headless, ACP, MCP, platform workflows/APIs, manual lanes, provider-native agents/subagents/skills/hooks/plugins |
| Context preparation | Provider-neutral, workspace-bounded context reduction; lossless by default, aggressive only by explicit opt-in |
| Microsoft APM | Agent-pack dependency, distribution, lock, projection, integrity, drift |
| MCP | Vendor-official and approved first-party tools/resources; not the runtime scheduler |
| Deterministic tools | Terraform, Ansible, PowerShell, cloud CLIs, Git, Kubernetes/Helm, linters/tests/build tools |
| Git worktrees | Isolated modifying-agent workspaces |
| GitHub | Repository, PR, Actions, review, and merge source of truth |
| Human owner | Final authority for consequential/destructive operations |

The repository constitution is [`AGENTS.md`](AGENTS.md). Locked architectural decisions are in [`docs/DECISIONS.md`](docs/DECISIONS.md); the architect-first priority is ADR 0020 / D-081. The context-optimization boundary is recorded in ADR 0007, the thin-client/startup model in ADR 0008, and the surface-aware harness/provider-specialization model in ADR 0009.

## Team model

Architect Code Conductor separates **provider, model, harness, surface, billing channel, role, stance, specialization, tools, authority, and risk clearance**. Primary specialization is a routing preference, not exclusivity.

| Provider / platform | Primary Architect Code Conductor specialization |
|---|---|
| **Kiro** | specification/design/task planning, AWS specialist, Kiro-native workflows; preferred Architect Code Conductor boundary is `kiro-cli acp` where policy/workstation validation permits it |
| **Claude Code** | large-codebase engineering, refactoring, deep codebase reasoning |
| **Codex** | implementation, debugging, testing, repository execution |
| **GitHub Copilot / GitHub** | GitHub-native Gatekeeper for PR review/re-review, Actions/PR state, repository/merge context |
| **Perplexity** | external research discovery/synthesis; by hand by default, or automatic on your subscription after `ccon research --setup`; separately billed MCP/API automation only when explicitly enabled |
| **Google Antigravity** | Google/GCP specialist and alternate independent worker/reviewer; unattended execution remains gated by validated authority/sandbox behavior |
| **Architect Code Conductor** | orchestration, risk, routing, authority, evidence, gates, arbitration; it coordinates rather than competes with the specialists |

Provider-native subagents, skills, hooks, commands/plugins/Powers, sessions, permissions, and MCP capabilities should remain available where officially supported. Cross-provider AI invocation remains mediated by Architect Code Conductor so worktree ownership, billing channel, authority, evidence, and readiness are not bypassed.

Important work can add independent constructive, critical/challenger, neutral validator, security, arbiter, and finalizer roles according to risk.

## Agent and skill platform

Specialist agents, skills, instructions and prompts come from the Agent Packs repository ([`saulpatinojr/Proj-Agent_Packs`](https://github.com/saulpatinojr/Proj-Agent_Packs)), installed through APM from its mirror **`hybridcloudworks/Proj-AgentPacks`** at a pinned reference (`apm install hybridcloudworks/Proj-AgentPacks` installs the whole catalog; `-g` puts it in the user profile for every client); the same packs serve the slim sibling, [Code Workflow](https://github.com/saulpatinojr/Proj-Code_Workflow). Architect Code Conductor ships no agent files (ADR 0015). `.apm/` here holds only Architect Code Conductor's own skills, and the roles in `config/roles.yaml` carry the rules the runtime renders into every assignment prompt. Harness-specific projections are generated/materialized rather than manually maintained as divergent copies.

The user's larger legacy agent/skill library is tracked as a dedicated migration workstream in issue #13. The immutable inventory/lineage intake mechanism is implemented; the actual corpus review and migration are still pending. The migration rule is **100% source-lineage coverage**: every original file is preserved/inventoried and receives a canonical destination or explicit duplicate/superseded disposition before retirement. The goal is modular APM packages with lean personas, reusable deep skills/references, and provider overlays only for genuine harness differences.

## From design to delivery

![Architecture is the entry point. Agent Packs supply specialists to Code Workflow or Code Conductor. Work is checked and a person decides. Security and governance apply at every layer.](docs/brand/ecosystem.png)

*Forward deployed engineering (FDE)*, as used here, means carrying an
architecture into a working, validated solution close to the problem it solves.
*Hypervelocity Engineering (HVE)* is AI-assisted delivery that stays disciplined.
Microsoft's [HVE Core](https://github.com/microsoft/hve-core) states the principle as "AI carries the rules, humans keep the
judgment." This project uses it as a methodological reference. It does not depend
on it, is not built on it, and is not affiliated with or endorsed by Microsoft.

## Quick start

New here? Install the extension, add the agent packs you need, and plan a first
task from the command palette. The npm commands further down are only for working
on Architect Code Conductor itself.

To use Architect Code Conductor in your own repositories, install the VS Code extension from the
[Marketplace](https://marketplace.visualstudio.com/items?itemName=hybridcloudworks.code-conductor-vscode) or a release `.vsix`; no clone or build is needed. Prerequisites, compatibility, updates and
uninstalling are in [`docs/INSTALL.md`](docs/INSTALL.md).

Prerequisites for repository development are Git, Node.js 22+ (Node 24 recommended), GitHub CLI, and APM 0.40.0 (the version Agent Packs pins, D-077). Subscription-backed execution additionally requires the official vendor clients/surfaces described in [`docs/WORKSTATION-VALIDATION.md`](docs/WORKSTATION-VALIDATION.md).

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run ccon:validate
```

Validate APM state:

```bash
apm targets
apm audit --ci --policy ./apm-policy.yml --no-fail-fast
```

Run workstation diagnostics after building the development checkout:

```bash
npm run ccon:doctor
```

List provider-native agents and skills (project and user scope, read-only), marking project files APM did not deploy:

```bash
node packages/cli/dist/index.js agents --repo .
```

Prepare a repository file as context after building. Reads are scoped to the supplied root and sensitive/state paths are blocked. File reads need Linux (including WSL), the only platform where the opened file's location can be verified ([ADR 0007](docs/adr/0007-context-optimization-boundary.md)):

```bash
node packages/cli/dist/index.js compress README.md --root .
```

That command is lossless/conservative by default. `--aggressive` is an explicit opt-in for content where removing comments/extra whitespace is known to be acceptable. Token counts shown by this local optimizer are estimates, not provider billing or quota data.

Do not enable unattended paid-client execution until the appropriate **surface-specific** trust/smoke validation passes on that workstation. Kiro in particular must validate the approved ACP/native boundary rather than relying only on the older generic CLI smoke path.

## Documentation

Start with [`docs/README.md`](docs/README.md). Key documents include:

- [`docs/ARCHITECT-WORKFLOW.md`](docs/ARCHITECT-WORKFLOW.md) — authoritative architect workflow, capability status and naming exceptions.
- [`docs/ARCHITECT-ISSUE-PRIORITIES.md`](docs/ARCHITECT-ISSUE-PRIORITIES.md) — evidence-based prioritization and completion feasibility of open issues.
- [`STARTER.md`](STARTER.md) — short continuity handoff for a new work session.
- [`docs/STATUS.md`](docs/STATUS.md) — current implementation checkpoint.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — system design and boundaries.
- [`docs/IMPLEMENTATION-PLAN.md`](docs/IMPLEMENTATION-PLAN.md) — v0.1 plan and release definition.
- [`docs/AUTHENTICATION.md`](docs/AUTHENTICATION.md) — credential and subscription/API boundaries.
- [`docs/MCP-CATALOG.md`](docs/MCP-CATALOG.md) — MCP strategy and provenance/activation rules.
- [`docs/WORKSTATION-VALIDATION.md`](docs/WORKSTATION-VALIDATION.md) — live-client/surface validation runbook.
- [`docs/adr/`](docs/adr/) — architecture decision records.

## Repository truth model

- GitHub issue #7 / the linked GitHub Project is the durable product roadmap/backlog once the Project is created.
- `.apm/` holds Architect Code Conductor's own skills only; specialist packs come from Agent Packs through APM (ADR 0015). `apm.yml` pins the packs this repository works with to a tagged commit, and the files under `.claude/`, `.codex/`, `.github/`, `.kiro/` and `.agents/` that APM materializes from them are generated state recorded in `apm.lock.yaml`, not sources to edit here.
- `apm.yml` declares package targets/dependencies.
- `apm.lock.yaml` and harness-specific projections are generated/materialized state and are committed for reproducibility; do not hand-edit the lockfile.
- `config/mcp-catalog.yaml` is Architect Code Conductor's policy-driven MCP catalog. `.github/mcp.json` is a minimal Copilot CLI repository configuration, not a second catalog.
- Git is code-state truth; GitHub is PR/CI/review/merge truth.
- Architect Code Conductor run/evidence state is runtime truth, not a replacement for Git/GitHub.
- Chat is design collaboration, not durable product truth; approved substantive ideas are captured in GitHub issues/ADRs/config/tests before they are considered preserved.

## Contributing and security

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening a change. Security issues must follow [`SECURITY.md`](SECURITY.md); do not place credentials or exploitable vulnerability details in public issues.

This repository is licensed under the [Apache License 2.0](LICENSE).

Optional local knowledge navigation is described in
[Obsidian integration](docs/OBSIDIAN-INTEGRATION.md). It is read-only, on demand,
and currently limited to trusted local Linux hosts; it is not release validation.
