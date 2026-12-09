---
description: "Implement a Feature"
---
# Implement a Feature

Use the repository's conventions and the approved plan. Make the smallest coherent change in reviewable increments. Use strict TypeScript and runtime validation at trust boundaries. Add or update focused unit, contract, integration, browser, security, or regression tests as applicable. Update operational documentation and ADRs when needed. Run narrow checks first, diagnose failures, inspect the final diff for secrets and accidental scope, and report verified versus unverified acceptance criteria.

Responsible skills: typescript-strict-engineering for types and validation, javascript-node-runtime-engineering for asynchronous and module behaviour, api-contract-and-integration-engineering for service contracts, frontend-react-engineering for user interface work, and layered-testing-and-test-engineering for tests.

Modification boundaries: base each decision on evidence from the repository and state assumptions. Do not rewrite a module for a localised change, reformat unrelated files, rename or move unrelated components, or change a public signature without authorisation. Consider compatibility and security before editing. In the report, list every edit outside the requested scope, or state that there were none, and say plainly what was not verified.
