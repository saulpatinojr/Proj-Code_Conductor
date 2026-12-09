# ADR 0021 — A read-only chat front door: a local MCP server for planning and status

- **Status:** Proposed
- **Date:** 2026-12-09
- **Scope:** letting chat clients in VS Code (GitHub Copilot, Claude Code, Codex, Gemini Code Assist) plan tasks and read run status through Code Conductor
- **Related:** D-003, D-051, D-059, D-060, D-066, D-072; ADR 0009, ADR 0013; proposal [`docs/proposals/0.1.4-chat-front-door-and-local-models.md`](../proposals/0.1.4-chat-front-door-and-local-models.md)

## Context

The owner wants any chat window in VS Code to be able to use Code Conductor as an orchestration tool, in 0.1.4. Today the extension contributes commands and views but no MCP server provider, language-model tool or chat participant. `ccon mcp` only selects third-party servers; the one MCP server in the source (context optimizer) is experimental and has no official SDK dependency (W-006).

Owner direction, 2026-12-09, on proposal decisions 1 and 2 (the owner accepted the proposal's recommendations):

1. A chat **plans and reports**; the person **executes and approves in the terminal**.
2. Turning the server on is, **per repository**, consent to send **bounded, redacted summaries** to that chat's provider.

This record stays **Proposed**: it needs a narrow D-060 amendment, the open checks below, and the owner's merge of the change that implements it.

## Decision

1. **A local stdio MCP server**, started as `ccon serve-mcp`, built with the official TypeScript SDK and shipped in the single `.vsix` (D-066). It opens no network port and is a front door to the runtime. The runtime still schedules (D-003; AGENTS.md section 11).
2. **Tools in 0.1.4:** `status` (clients installed, signed in, trusted), `plan_task` (roles, risk class, gate preview), `prepare_run` (the existing dry run, which writes a run record), `list_runs`, `run_status`, `next_actions` (the text of `ccon next`).
3. **Deliberately absent:** execute, approve, commit, push, pull request, gate output and handoff packets. Approval stays with the person at the terminal (D-059). A tool never produces or relays approval.
4. **Disclosure.** Everything a tool returns goes to that chat's provider. Returns are bounded, redacted summaries. Enabling the server for a repository is the consent for those summaries (owner direction above); it is recorded per repository and can be turned off.
5. **Scope.** One repository, the open trusted workspace. Run records of other repositories are not visible.
6. **No recursion.** A client that Code Conductor itself started gets no tools from this server (D-051). Claude Code runs with `--setting-sources user`; whether a user-level MCP entry still loads under that flag is **untested** and must be checked before release.
7. **No readiness.** Text from a chat is never evidence and never sets a merge decision (D-075).
8. **Connecting.** Copilot: the extension registers the server through the VS Code `mcpServerDefinitionProviders` contribution. Claude Code, Codex and Gemini Code Assist: the extension shows the exact command or snippet for the person to apply (`claude mcp add --scope user`, a `[mcp_servers.<name>]` table in `~/.codex/config.toml`, `~/.gemini/settings.json`). It never edits another client's configuration. Because the extension folder name contains the version, a stable launcher under `~/.code-conductor/` is the target of every entry.
9. **Gemini.** Letting Gemini's chat *call* this server is not a Gemini adapter; the deferred adapter (D-072, #55) stays deferred.

## Consequences

- Positive: every chat client can see the same plans and run state without a new adapter per client, and nothing in a chat can spend subscription usage, change files or approve.
- Negative: a new surface to secure and test; summaries leave the machine to a hosted provider, which is why disclosure is explicit.
- Compatibility: `AgentResult`, `RunManifest` and the CLI are unchanged. Code Workflow needs nothing from this (ADR 0011).
- Governance: on acceptance, D-060 gets a narrow amendment naming this server and its read-only tool list, and new entries from D-082 record the disclosure rule. Those are not made here.

## Open before acceptance

- The recursion check in item 6.
- Which chat clients are in the 0.1.4 release (each named client must list and call the tools from an installed `.vsix`).
- Kiro's MCP configuration was not checked.

## Validation

Not implemented. Client mechanisms come from official documentation (VS Code MCP guide, Claude Code MCP, Codex MCP, Gemini Code Assist agent mode) and have not been tried against this server, which does not exist yet. Acceptance requires fake-client tests, the recursion check, and one installed-`.vsix` check per named client.
