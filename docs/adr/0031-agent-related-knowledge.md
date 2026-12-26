# ADR 0031 — Related knowledge from a named specialist

- **Scope:** #257; clarifies [ADR 0016](0016-local-first-knowledge-navigation.md).
- **Decision register:** D-090

A named specialist referral in the VS Code Runs view exposes **Related
knowledge** when the knowledge layer is enabled in user settings and the run
belongs to the selected, trusted local Linux workspace. Generic role lanes
do not represent named specialists and have no agent-specific action.

Reuse the existing `kind: agent` note and typed backlinks in that repository's
connected vault. The anchor note ID is `agent-<specialist-id>` when the ID has
1–74 letters, digits, hyphens or underscores and does not start with `sha256-`;
otherwise it is `agent-sha256-<SHA-256 of the exact UTF-8 ID>`. The action's
tooltip shows the exact ID. The picker includes the anchor and notes with a
declared edge to it. It does not infer relationships from note text.

There is no new source kind, metadata field, note write, network access,
authority, or claim of native invocation. Opening uses the existing safe
knowledge actions and rechecks the run and setting. Vaults need no migration.
