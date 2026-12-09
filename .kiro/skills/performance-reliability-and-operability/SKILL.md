---
name: performance-reliability-and-operability
description: "Improve TypeScript and Node.js performance and production operability from measurements: a baseline, the right profiling tool for the problem, the dominant cost, a targeted change and a re-measurement under the same workload, plus resilience controls and recovery evidence. Use when something is slow, memory grows, the event loop stalls, a bundle or build is too large or slow, or timeouts, overload and recovery behaviour need design or review."
---

# Performance and Operability

## Purpose and activation

Find where time, memory or capacity actually goes, change that, and show the difference with numbers taken the same way before and after. Activate when a latency, throughput, memory, start-up, bundle-size or build-time problem is reported or suspected, when a performance objective is set, or when timeouts, overload protection, shutdown and recovery behaviour need design or review.

Do not activate to tidy code that "looks slow" with no measurement and no objective, or for a correctness defect with no performance symptom, which belongs to the diagnose-failure prompt.

## Scope and exclusions

In scope: service-level objectives and critical paths, baselines and reproduction, CPU, memory, event-loop and bundle analysis, targeted optimisation, resilience controls, load and failure testing in isolation, and runbooks. Out of scope: load or failure tests against shared or production systems without authorisation, changing public behaviour to gain speed, and adding caches, dependencies or infrastructure without approval.

## Responsibility

This skill owns the measurement method and the claim. No performance claim is made without a measurement: every statement that something is faster, smaller or lighter carries the numbers, the workload and the environment they came from, or it is labelled a hypothesis.

## Inputs

The symptom and how it was observed, the objective or budget and who owns it, the workload shape (request mix, payload sizes, concurrency, data volume), the environment and versions, existing telemetry, and what may be run where.

## Dependencies and tools

- The repository's existing benchmarks, load scripts, telemetry and bundler. Do not add a tool without approval.
- Node.js built-in diagnostics: `--cpu-prof`, `--heap-prof`, heap snapshots, `perf_hooks.monitorEventLoopDelay()` and `performance.eventLoopUtilization()`. The inspector's profile views read the files these produce.
- For type-check and build time: `tsc --extendedDiagnostics` and `tsc --generateTrace`.
- [references/measurement.md](references/measurement.md): the method step by step, which tool fits which problem, how to read each result, and the version from which each tool is available.

## Workflow

1. Define the objective: service-level objectives, critical paths, capacity assumptions, dependencies, failure budgets, recovery objectives and ownership. State the number that would count as success before measuring.
2. Establish a baseline. Record the metric, the workload, the environment, the versions and the variation between repeated runs. Without a baseline there is nothing to compare a change against.
3. Reproduce the problem under a controlled workload, in an isolated environment. If it cannot be reproduced, say so and instrument in place of guessing.
4. Choose the tool by the type of problem, not by habit:

   | Problem | Tool | What it shows |
   |---|---|---|
   | High CPU, slow computation | CPU profile (`--cpu-prof`) | Which functions the time is spent in |
   | Memory grows and stays | Two or more heap snapshots, compared | What was retained between them and what holds it |
   | High allocation rate, frequent garbage collection | Allocation profile (`--heap-prof`) | Which call sites allocate |
   | Latency spikes for all requests at once | Event-loop delay and utilisation | Whether the loop is blocked, and for how long |
   | Time spent waiting on other systems | Traces and timings around each call | Which dependency, how many calls, sequential or parallel |
   | Large or slow-loading bundle | The bundler's own analysis output | Which modules make up the size, and what pulled them in |
   | Slow type-check or build | `tsc --extendedDiagnostics`, then `--generateTrace` | Which phase and which types cost the time |

5. Identify the dominant cost from the evidence. Review event-loop blocking, memory, streams, connection pools, caching, concurrency, backpressure, cold starts, bundle size, and database or API calls, and rank what the profile shows. Work on the largest item; a change to something that is two percent of the total cannot move the result.
6. Make one targeted change that addresses that cost, and keep it separate from unrelated edits.
7. Re-measure under the same workload, in the same environment, with the same number of runs. Compare against the baseline and its variation. A difference smaller than the run-to-run variation is not a result.
8. Check correctness: run the tests, and confirm outputs are identical where behaviour must not change. A faster wrong answer is a regression.
9. For reliability, use timeouts, cancellation, bounded queues, bulkheads, circuit breakers, graceful degradation, health and readiness, safe shutdown and runbooks where appropriate. Avoid unbounded retries, queues, logs or agent loops.
10. Test load and failure behaviour in an isolated environment when authorized. State what was measured, the workload shape, the environment and the limits; do not infer production performance from a unit test.

## Output

The objective, the baseline, the reproduction steps, the tool used and why, the dominant cost with its evidence, the change, the before and after figures with run counts and variation, the correctness check, and what was not measured. Artifacts such as profiles and snapshots are listed with where they are kept and whether they were sanitised.

## Validation

A performance claim is valid only with a before and an after measured under the same workload and environment. Report the commands, the numbers and the variation. If the re-measurement could not be run, report the change as prepared and the improvement as not verified. A micro-benchmark shows the cost of the code it runs, not the latency of the service.

## Failure handling and escalation

- No objective or budget exists: ask for one, or propose one and mark it as a draft for the owner.
- The problem does not reproduce: report the attempts and add measurement points; do not ship a speculative optimisation.
- The measurement varies more than the expected gain: increase runs, reduce noise, or report that no conclusion is possible.
- The dominant cost lies in a dependency, a query or another service: report it with the evidence; do not rewrite local code around it.
- The change does not improve the measurement: revert it and say so.
- The fix would change public behaviour, consistency or data freshness, as a cache does: stop and present the trade-off for a decision.

## Permissions and guardrails

Run load only against environments the task authorises. Heap snapshots and profiles can contain secrets and personal data from memory: keep them out of version control, redact before sharing, and never upload them to an external service without approval. Taking a heap snapshot pauses the process and can double its memory, so do not take one on a production instance that cannot be lost. Never expose a diagnostic endpoint or the inspector port on a public interface. Do not delete or weaken a test to make a benchmark pass.

## Connection to the pack

The optimize-typescript-performance prompt runs this skill, and diagnose-failure and release-readiness apply it. Event-loop and cleanup rules come from javascript-node-runtime-engineering, telemetry design from agent-observability-and-telemetry, and model and tool spend from agentic-cost-and-budget-controls. Installed with the pack, it follows the `typescript-distinguished-engineer-contract` instruction for approvals and the completion report.
