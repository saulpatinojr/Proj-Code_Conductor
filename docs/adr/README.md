# Architecture Decision Records

ADRs record decisions that materially change Architect Code Conductor's architecture, security boundaries, authentication/billing behavior, provider/harness contracts, or a `LOCKED` entry in `docs/DECISIONS.md`.

## Naming

Use sequential names:

```text
NNNN-short-kebab-case-title.md
```

Example: `0007-provider-capability-discovery.md`.

## Required sections

Each ADR should include:

1. **Status** — Proposed, Accepted, Superseded, or Rejected.
2. **Date** — decision date.
3. **Context** — problem, constraints, and evidence.
4. **Decision** — the chosen change in concrete terms.
5. **Consequences** — positive, negative, migration, compatibility, and security impacts.
6. **Validation** — tests, official documentation, runtime evidence, or experiments supporting the decision.
7. **Supersedes / Superseded by** — when applicable.

## Change rule

An accepted ADR that changes a locked baseline must update `docs/DECISIONS.md` in the same PR. Also update `AGENTS.md`, configuration, tests, `STARTER.md`, or implementation docs when they become inaccurate.

Do not use an ADR to justify bypassing a failing deterministic gate. Fix the problem or explicitly redesign the gate with evidence.

- [ADR 0017 — Write-isolated selected-pack projection previews](0017-write-isolated-pack-projection-preview.md)
- [ADR 0018 — Approve and deploy exact native APM artifacts](0018-approved-apm-artifact-deployment.md)
- [ADR 0019 — Pack controls, short interview and a live orchestrator blueprint](0019-pack-controls-and-orchestrator-blueprint.md).
- [ADR 0020 — Architect-first cloud architecture workflow](0020-architect-first-cloud-architecture-workflow.md).
- [ADR 0021 — A read-only chat front door: a local MCP server for planning and status](0021-chat-front-door-read-only-mcp-server.md) (Proposed).
- [ADR 0022 — A local-model lane: a read-only advisory reviewer on loopback](0022-local-model-advisory-reviewer-lane.md) (Proposed).
- [ADR 0023 — An opt-in knowledge layer created through the Obsidian CLI](0023-optional-knowledge-layer-via-obsidian-cli.md).
- [ADR 0024 — An owner-approved R4 protected action path](0024-owner-approved-r4-protected-action-path.md).
- [ADR 0025 — Knowledge receipts, decision history and a read-only knowledge review](0025-knowledge-receipts-decision-history-and-review.md).
- [ADR 0026 — Durable repository identity for VS Code runs](0026-durable-repository-identity.md).
- [ADR 0027 — The official Perplexity CLI as the subscription research lane](0027-perplexity-cli-subscription-research-lane.md).
- [ADR 0028 — One shared knowledge index and read-only `ccon knowledge` diagnostics](0028-shared-knowledge-index-and-cli-diagnostics.md) (Proposed).
- [ADR 0029 — Notes can declare a pack by its package reference](0029-pack-knowledge-sources.md) (Accepted).
- [ADR 0030 — Reviewed managed-block updates for existing knowledge notes](0030-reviewed-managed-knowledge-writes.md) (Accepted).
- [ADR 0031 — Related knowledge from a named specialist](0031-agent-related-knowledge.md).
- [ADR 0032 — Knowledge in a Remote - WSL window, and Windows CI for the knowledge tests](0032-remote-wsl-knowledge-and-windows-ci.md).
- [ADR 0033 — Reviewed pack presets](0033-reviewed-pack-presets.md).
- [ADR 0034 — A Marketplace pre-release channel and a standalone `ccon` release asset](0034-pre-release-channel-and-cli-asset.md).
