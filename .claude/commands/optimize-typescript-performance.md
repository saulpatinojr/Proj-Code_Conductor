---
description: 'Optimize TypeScript or Node.js performance from measurements: baseline,
  reproduce, profile with the tool that fits the problem, change the dominant cost,
  re-measure under the same workload and check correctness'
---

# Optimize from measurements

## Inputs

- The symptom and the metric: latency, throughput, memory, start-up, bundle size or build time, and how it was observed.
- The objective or budget, and who owns it.
- The workload: request mix, payload sizes, concurrency, data volume.
- The environment in which measurement is authorised, and what may be run there.
- The behaviour that must not change.

If there is no objective, propose one and mark it as a draft. If the workload is unknown, ask or derive it from telemetry and state the assumption.

## Investigation method

1. Record a baseline: the metric, the workload, the environment and versions, and the spread across repeated runs.
2. Reproduce the problem from a script, in an isolated environment, with production build settings.
3. Choose the tool by the type of problem: a CPU profile for computation, compared heap snapshots for memory that is retained, an allocation profile for churn, event-loop delay and utilisation for stalls, traces for time spent waiting on other systems, the bundler's analysis for size, and compiler diagnostics for type-check time.
4. Identify the dominant cost from that evidence and state its share of the total. If nothing dominates, say so.
5. Form one hypothesis about that cost and the smallest change that would test it.

## Responsible skills

- performance-reliability-and-operability: the measurement method, the tool for each problem type, and the claim.
- javascript-node-runtime-engineering: event-loop blocking, worker threads, streams, concurrency limits and cleanup.
- typescript-strict-engineering: when the cost is type-check time, or when a change touches typed contracts.
- layered-testing-and-test-engineering: the correctness check that guards the change.
- agent-observability-and-telemetry: when a measurement point has to be added.

## Modification boundaries

- Change only the code responsible for the dominant cost. One change per measurement.
- Behaviour, public signatures and output stay the same. A change that trades consistency, freshness or accuracy for speed, as a cache does, needs a decision first.
- Do not add a dependency, a cache or infrastructure without approval.
- Do not rewrite a module for speed when the profile points at one function, and do not reformat or rename alongside the change.
- If the re-measurement shows no improvement, revert the change.

## Validation

- Re-measure under the same workload, in the same environment, with the same run count, and compare with the baseline and its variation.
- Run the tests, and compare outputs where behaviour must be identical.
- No performance claim without measurement: a result that was not measured is reported as a hypothesis, and a difference inside the run-to-run variation is reported as no difference.

## Expected output

The objective; the baseline; the reproduction script or steps; the tool and what it showed; the dominant cost; the change; before and after figures with run counts and spread; the correctness check and its result; what was not measured, such as production traffic; where profiles and snapshots are kept and whether they were sanitised; and a completion report in the format of the `typescript-distinguished-engineer-contract` instruction.

## Guardrails

Do not run load against shared or production systems without authorisation. Heap snapshots and profiles can hold secrets and personal data: do not commit or upload them. Do not disable a check, a validation or a test to gain speed.