---
description: "Prefer the repository's supported TypeScript or JavaScript runtime and module system. Use strict typing, explicit public contracts, runtime validation at untrusted boundaries, safe narrowing, clear er"
applyTo: "**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"
---

# TypeScript and JavaScript Standards

Prefer the repository's supported TypeScript or JavaScript runtime and module system. Use strict typing, explicit public contracts, runtime validation at untrusted boundaries, safe narrowing, clear error causes, cancellation and bounded retries, resource cleanup, and deterministic tests. Avoid `any`, unsafe assertions, hidden global mutable state, swallowed exceptions, invented APIs, unnecessary dependencies, secrets, and unrelated refactoring. Keep the edit local: no whole-file rewrite for a small change, no reformatting of untouched code, no renames or moves outside the task, and no change to a public signature without authorisation. Report every modification outside the requested scope: list each out-of-scope edit and why it was made, or state that there were none.

For public or operational behavior, update documentation and compatibility notes. For UI, preserve accessible semantics and useful error feedback. For APIs, define versioning, timeout, idempotency, authorization, and error mapping behavior.
