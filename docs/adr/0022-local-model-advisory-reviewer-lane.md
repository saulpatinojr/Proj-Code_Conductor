# ADR 0022 — A local-model lane: a read-only advisory reviewer on loopback

- **Status:** Proposed
- **Date:** 2026-12-09
- **Scope:** letting a model that runs on the owner's workstation take part in a run
- **Related:** D-010, D-011, D-041, D-051, D-059, D-070, D-075; ADR 0009; proposal [`docs/proposals/0.1.4-chat-front-door-and-local-models.md`](../proposals/0.1.4-chat-front-door-and-local-models.md)

## Context

The owner has local models on the workstation and wants them used in Code Conductor in 0.1.4. There is no local-model adapter: `createBuiltinAdapters()` registers Claude and Codex as subprocesses, Kiro over ACP and the rest as unsupported. A bare local model has no tool loop, sandbox or approval flow of its own, and a weak one could stall every run if its findings block.

Owner direction, 2026-12-09, on proposal decisions 3 and 5 (the owner accepted the proposal's recommendations):

3. A local model is, in 0.1.4, an **advisory reviewer only**.
5. Both features ship in 0.1.4. If it grows too large, the local-model lane moves to 0.1.5 and the chat front door (ADR 0021) ships first.

**Proposal decision 4, which runner and which models, is still open.** On 2026-12-08 no Ollama, LM Studio or Foundry Local command was on PATH, nothing answered on ports 11434 or 1234, and AI Toolkit listed no providers. This record stays **Proposed** until the owner names a runner.

## Decision

1. **A `local` harness** that calls an OpenAI-compatible HTTP endpoint on **loopback only**. The runner stays a configuration choice. Each runner is checked for compatibility, including on Windows ARM64, before it is called supported.
2. **Read-only roles only.** It never receives a modifying worktree. The runtime supplies the context (task, diff, role rules), bounded and with the existing sensitive-path exclusions; D-070 (context file reads are Linux only) applies.
3. **An extra opinion, not required independence.** It does not satisfy the R2 different-provider challenger until it has been evaluated.
4. **Advisory.** Its findings are recorded as advisory and do not block. This is a change to the fail-closed decision rule (D-075) and is made explicit, not implied. Whether an advisory assignment that fails affects readiness is decided with that amendment.
5. **Same result contract.** Invalid or missing `CC_RESULT_JSON` fails that assignment (D-041). The prompt states the contract as runs do.
6. **Proof it is local.** Non-loopback endpoints are refused. Some runners can forward a model to a hosted service, so loopback alone is not enough: the model name is recorded and must be on an allowlist.
7. **Trust.** A smoke test per runner and model, in the way `harness-smoke` binds trust to a client version, before the lane is used.
8. **Approvals.** Starting it needs the same D-059 pre-action approval as any provider. Billing: it is a new lane next to the subscription clients that D-010 and D-011 prefer, with no subscription or API charge; how to record that is settled on acceptance.

## Consequences

- Positive: a review lane whose context stays on the machine, useful for architects with data they will not send to a hosted provider.
- Negative: a new adapter and a decision-rule change to maintain; a weak model can add noise.
- Compatibility: `AgentResult` and `RunManifest` are unchanged; findings gain an advisory marker only if the contract change is needed, with the Code Workflow fixture refreshed if so.
- Governance: on acceptance, D-075 gets the advisory amendment and new entries from D-082 record the lane. Not made here.

## Out of scope

Local models that modify files, a local planner or builder, and any hosted forwarding.

## Validation

Not implemented. Acceptance requires the owner's runner choice, fake-endpoint tests (loopback refusal, allowlist, invalid result), and one real run on the workstation with a local review recorded.
