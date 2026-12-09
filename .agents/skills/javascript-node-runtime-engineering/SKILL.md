---
name: javascript-node-runtime-engineering
description: "Engineer Node.js services and JavaScript modules for what happens when the code runs: event-loop behaviour, promises, cancellation, error propagation, resource cleanup, graceful shutdown, ESM and CommonJS interoperability, and the gap between compiled types and runtime. Use when asynchronous behaviour, a hang, leak or crash, process lifecycle, a module-resolution or import error, or running TypeScript directly in Node is in scope."
---

# JavaScript and Node.js Runtime Engineering

## Purpose and activation

Make code behave correctly once it runs: under concurrency, cancellation, failure and shutdown, and across module systems. Activate when a change touches asynchronous control flow, timers, streams, sockets, child processes or worker threads; when a process hangs, leaks, crashes on an unhandled rejection or will not shut down; when an import or `require` fails or a package's `exports` or `type` changes; or when TypeScript is run by Node.js, a transpiler or a bundler and compile-time assumptions meet runtime.

Do not activate for type modelling with no runtime question, which belongs to typescript-strict-engineering, or for browser-only rendering work, which belongs to frontend-react-engineering. Measuring where time or memory goes belongs to performance-reliability-and-operability.

## Scope and exclusions

In scope: event-loop and scheduling behaviour, promise handling, `AbortSignal` cancellation, error propagation and mapping, cleanup of sockets, timers, streams, child processes and files, startup and graceful shutdown, health and readiness, ESM and CommonJS boundaries, package entry points, and what TypeScript does and does not emit. Out of scope: switching a package's module system or raising its minimum Node.js version without authorisation, changing lockfiles beyond what the task needs, and tuning performance without a measurement.

## Responsibility

This skill owns the runtime correctness of a change and the evidence for it: that every promise is handled, every operation can be cancelled and bounded, every acquired resource is released on every path, errors keep their cause, and the module graph loads on each supported runtime.

## Inputs

The Node.js versions the repository supports, read from `engines`, the version file, CI and the container image, and any disagreement between them; `package.json` `type`, `exports`, `imports` and `main`; the lockfile; the loader, transpiler or bundler and how TypeScript reaches the runtime; the deployment target and its shutdown signal and grace period; and the failing behaviour or acceptance criteria.

## Dependencies and tools

- The repository's supported runtime, its test runner and scripts. `node --version` and the CI matrix say what really runs.
- Built-in diagnostics: `--trace-uncaught`, `--enable-source-maps`, `perf_hooks.monitorEventLoopDelay()` and `performance.eventLoopUtilization()`.
- The repository's lint rules for promises, where typescript-eslint is installed: `no-floating-promises`, `no-misused-promises`, `return-await`, `only-throw-error`.
- [references/async-and-lifecycle.md](references/async-and-lifecycle.md): event loop, promises, cancellation, error propagation, cleanup and shutdown, with the version from which each API holds.
- [references/modules-and-runtime-types.md](references/modules-and-runtime-types.md): ESM and CommonJS interoperability, `exports` conditions, the dual-package hazard, and what types do at runtime, including Node.js type stripping.

## Workflow

1. Inspect `package.json` exports, `type`, `engines`, the lockfile, the runtime version, the loader or bundler, and ESM/CommonJS boundaries before changing imports. Verify the actual supported runtime; do not assume current Node.js behaviour or silently mix module systems. The repository's supported Node.js and TypeScript versions take precedence over the references in this skill: an API that a reference marks as available from a later version is not available to this repository.
2. Trace the asynchronous path of the change. For each operation that waits, answer: who awaits it, what cancels it, what bounds its time, how many run at once, and what happens to its error. An operation with no answer to one of these is a defect to fix or report.
3. Handle every promise: await it, return it, or attach a rejection handler. Choose `Promise.all` when every result is required and `Promise.allSettled` when partial success is meaningful, and bound concurrency over large inputs.
4. Thread an `AbortSignal` from the caller through each new or changed operation that can outlive its caller, add a deadline, and remove listeners when the operation settles. Where an existing signature takes no signal, report the gap; do not change a public signature without authorisation.
5. Catch errors as `unknown`, wrap them with `cause` when adding context, and map them to the boundary's error type in one place. Never swallow an error, and treat cancellation as cancellation, not as failure: only the caller's abort is cancellation, and a timeout from a local deadline is a failure to wrap and count.
6. Release what was acquired on every path with `finally`, or with `using` and `await using` only where the repository's runtime and compiler support them. Clean up sockets, timers, streams, child processes and files.
7. Design HTTP and worker processes with explicit configuration, secret separation, bounded resource use, graceful shutdown, health and readiness semantics, timeouts, abort signals and cleanup. Use secure path and process handling and avoid shell interpolation with untrusted values.
8. When a change crosses a module boundary, decide from the rules in the modules reference, and confirm by loading the built package the way each consumer does.
9. Keep the event loop free. If the change adds CPU-bound work to a request path, decide between leaving it, partitioning it and moving it to a worker thread from a measurement, not from intuition.
10. Test startup, shutdown, malformed configuration, dependency failure, streaming, cancellation and concurrency. Profile before optimizing. Preserve lockfiles and document runtime or package export changes.

### Decision table

| Situation | Default | Reference section |
|---|---|---|
| Several independent calls | `Promise.all` with a shared abort, or a bounded pool for large inputs | Promises |
| Results wanted even if some fail | `Promise.allSettled`, then inspect every status | Promises |
| A call that might hang | A deadline with `AbortSignal.timeout`, combined with the caller's signal; the caller's abort is cancellation, a deadline expiry is a failure | Cancellation |
| Something acquired | `try`/`finally`; `await using` only where supported | Resource cleanup |
| CPU work on a request path | Measure loop delay first; worker thread when it is heavy and cannot be split | Event loop |
| `require` of an ES module fails | Check the Node.js version and top-level `await` before restructuring | Modules |
| Type exists but value is `undefined` at runtime | A type-only import, an erased construct or an unvalidated input | Runtime and compile time |

## Output

The runtime behaviour changed and why, the cancellation and timeout path for each new asynchronous operation, the resources acquired and where each is released, the error mapping, the supported-version facts the change relies on, the tests added for failure, cancellation and shutdown, and any runtime or package export change that consumers must know about.

## Validation

Run the repository's tests on the lowest supported Node.js version available as well as the current one, and record the commands, versions and results. A unit test with fake timers shows the logic, not the behaviour of a real socket or signal; say which was exercised. For a module change, load the built output through each entry point with both `import` and `require` where both are supported. A check that could not be run is reported as not run.

## Failure handling and escalation

- The supported Node.js version cannot be determined, or sources disagree: stop version-dependent work and ask, listing what each source says.
- A needed API is newer than the lowest supported version: use the older equivalent, or raise the version bump as a decision with its consumers.
- A hang or leak cannot be reproduced: report what was tried and add instrumentation in place of a speculative fix.
- A fix would require switching module system or changing `exports`: stop and present it as a breaking change.
- A test only passes with a longer sleep: treat the sleep as the defect and wait on the event or condition.

## Permissions and guardrails

Do not install packages, change the lockfile beyond the task, send signals to processes the task did not start, or run load against a shared environment without approval. Never pass untrusted values to a shell, `eval`, `new Function` or `child_process.exec`; use argument arrays with `execFile` or `spawn`. Never weaken or delete a failing test to make a suite pass. Keep secrets out of logs, error messages and thrown causes that reach a client.

## Connection to the pack

The implement-typescript-feature, diagnose-failure, refactor-typescript-code, optimize-typescript-performance and modernize-typescript-code prompts apply this skill. It takes type questions to typescript-strict-engineering, measurement to performance-reliability-and-operability and test design to layered-testing-and-test-engineering. Installed with the pack, it follows the `typescript-distinguished-engineer-contract` instruction for approvals and the completion report.
