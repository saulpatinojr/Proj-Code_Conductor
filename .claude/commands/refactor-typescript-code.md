---
description: 'Refactor TypeScript or JavaScript without changing behaviour: characterisation
  tests first, mechanical steps kept apart from behavioural ones, public API frozen
  unless a change is authorised'
---

# Refactor without changing behaviour

## Inputs

- The code to refactor and the reason: what is hard to change, read or test today.
- The intended end state, and what is out of scope.
- The public surface that must stay fixed: exported functions, types, package entry points, wire formats, error types, log and metric names that others consume.
- Whether any behaviour change is explicitly authorised, and which.
- The repository's type-check, lint and test commands.

Discover the public surface and existing test coverage from the repository before asking.

## Investigation method

1. Map what depends on the code: callers inside the repository, package `exports`, generated declarations, and consumers outside it when known.
2. Establish current behaviour. Run the existing tests and record the result as the baseline. Where behaviour is uncertain or untested, write characterisation tests first: tests that record what the code does now, including odd cases, before any structural edit. Confirm they pass on the unchanged code.
3. List the hazards that make a refactor change behaviour without anyone intending it: evaluation order and side effects at import time, error types and messages that callers match on, timing and concurrency, object identity, property enumeration order, default parameter values, and thrown versus returned failures.
4. Plan the work as a sequence of small steps, each of which leaves the build and tests green, and decide the order so that the riskiest step is the smallest.

## Responsible skills

- typescript-strict-engineering: type modelling, inference at boundaries, and the compatibility rules for exported types.
- javascript-node-runtime-engineering: asynchronous ordering, cleanup and module boundaries that a restructuring can disturb.
- layered-testing-and-test-engineering: characterisation tests and the layer that protects each behaviour.
- requirements-and-change-planning: slicing the work when it spans components.

## Modification boundaries

- Preserve behaviour. A refactor changes structure and nothing observable, unless a behaviour change is explicitly authorised; an authorised change is made in its own step with its own test.
- Keep mechanical steps separate from behavioural ones. A rename, move, extraction or signature-preserving rewrite goes in its own step, and its own commit where committing is authorised; anything that changes what the code does goes in another. Do not mix a move with an edit to the moved code.
- The public API is frozen: no change to exported names, signatures, types, entry points or module format. If the refactor cannot finish without one, stop and ask.
- Stay inside the stated scope. Do not reformat files the refactor does not touch, rename or move unrelated components, or upgrade dependencies.
- Do not delete or weaken a test because the new structure makes it awkward. Move the test with the behaviour it protects.
- A defect found on the way is reported and fixed separately, unless fixing it was authorised.

## Validation

- The characterisation and existing tests pass after every step, with no change to their expectations except in the test of an authorised behaviour change.
- The type-check and lint pass.
- For a package, the emitted declarations are the same before and after, or every difference is listed and classified.
- The diff of each mechanical step can be reviewed as mechanical: a move shows as a move.

## Expected output

The baseline test result; the characterisation tests added; the sequence of steps with each marked mechanical or behavioural; the public surface checked and how; every out-of-scope edit, or a statement that there were none; behaviour that could not be pinned by a test; and a completion report in the format of the `typescript-distinguished-engineer-contract` instruction.

## Guardrails

Do not rewrite a module when a targeted change achieves the goal. Do not push, merge or publish. If the tests cannot be run, report the refactor as prepared and not verified.