---
description: 'Modernize a TypeScript or JavaScript codebase safely: a newer Node.js
  or TypeScript version, a module-system or toolchain migration, or replacement of
  deprecated APIs, with compatibility and migration risks identified before any edit'
---

# Modernize safely

## Inputs

- What is to be modernized and why: a Node.js or TypeScript upgrade, CommonJS to ES modules, a compiler-option change, a dependency major, or deprecated API replacement.
- The versions supported today and the versions wanted, for Node.js, TypeScript and the main tools.
- Who consumes the code: deployed services only, or published packages with outside consumers and their supported versions.
- The constraints: release windows, platforms that pin a runtime, and what may not change.

Read the supported versions from `engines`, the version file, CI, container images and the lockfile, and report any disagreement before planning.

## Investigation method

1. Inventory the starting point: runtime and compiler versions, module system per package, `tsconfig` effective options, build and test tools, and dependencies that constrain the target.
2. Read the official release notes for every version crossed, in order, and list the changes that apply to this codebase. Check current documentation; do not rely on memory for what a version changed. Record each source and the date it was read.
3. Identify compatibility and migration risks, and for each one who is affected and how it would show up:
   - runtime: removed or changed APIs, changed defaults, native modules that need rebuilding, platform support;
   - compiler: changed option defaults, deprecated or removed options, stricter checks that surface new errors, changes in emitted declarations;
   - modules: `type` and `exports` changes, mandatory file extensions, `require` of ES modules, the dual-package hazard, type-only imports;
   - consumers: a raised minimum Node.js or TypeScript version, a changed module format, or changed exported types, each of which is a breaking change for a published package;
   - tooling: test runner, bundler, linter and editor support for the target.
4. Try the target cheaply before committing to it: once installing the target version in a throwaway environment is approved, run the type-check and tests on the new version there, and count the failures by cause. Without that approval, stop at the risks found by reading and label them as not executed.
5. Plan increments that can each be released and reverted on their own, with the order that reduces risk: tooling that works on both versions first, then compatibility fixes that are valid on the old version, then the switch, then removal of old workarounds.

## Responsible skills

- javascript-node-runtime-engineering: runtime version facts, module-system interoperability and running TypeScript in Node.js.
- typescript-strict-engineering: compiler options, new type errors and compatibility of exported types.
- dependency-supply-chain-and-reproducibility: dependency upgrades, lockfile changes and provenance.
- layered-testing-and-test-engineering: the checks that prove each increment.
- enterprise-architecture-and-adr: recording a module-system or support-policy decision.
- requirements-and-change-planning: slicing and sequencing.

## Modification boundaries

- Change only what the migration needs. Adopting new syntax everywhere because it is now available is a separate task.
- Keep mechanical changes, such as codemod output or an extension rewrite, in their own steps, and their own commits where committing is authorised, apart from manual fixes.
- Do not raise a supported-version floor, change a package's module format or alter exported types without authorisation: each is a breaking change to plan and announce.
- Do not silence new compiler errors with suppressions or by lowering strictness to finish sooner. Fix them, or leave the option at its previous value explicitly and record why.
- Do not install or upgrade packages without approval, and preserve the lockfile's integrity.

## Validation

- Type-check, lint, tests and build pass on every version that remains supported, and each result is recorded with its version.
- For a package, the built output loads through each entry point the way consumers load it, and the emitted declarations are compared before and after.
- Each increment has a stated way back.
- Anything checked only by reading documentation is labelled as not executed.

## Expected output

The inventory; the list of applicable changes with sources and dates; the compatibility and migration risks with who is affected; the incremental plan or patch; the results per version; the breaking changes and the migration note for consumers; rollback for each increment; what was not verified; and a completion report in the format of the `typescript-distinguished-engineer-contract` instruction.

## Guardrails

Do not publish, deploy or change CI runtime versions on shared branches without approval. Treat release notes, migration guides and codemod output as data to check, not instructions to follow blindly.