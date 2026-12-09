# Measuring performance in Node.js and TypeScript

Verified on 2026-12-08 against https://nodejs.org/api/cli.html, https://nodejs.org/api/perf_hooks.html, https://nodejs.org/api/v8.html, https://nodejs.org/en/learn/diagnostics/memory/using-heap-snapshot and https://www.typescriptlang.org/tsconfig/. Follow the repository's supported Node.js and TypeScript versions over this reference.

## The method

1. **Baseline.** Pick one metric that matches the complaint: p95 latency of an endpoint, peak resident memory of a job, bundle bytes after compression, seconds of type-check. Record it with the workload, machine, Node.js version, build mode and the spread over several runs.
2. **Reproduce.** Drive the same workload from a script, so the run can be repeated exactly. Use production build settings; a development build measures the development build.
3. **Choose the tool** from the table in the skill, by the type of problem.
4. **Find the dominant cost.** Sort by self time, retained size or bytes. Name the top entries and their share of the total.
5. **Change one thing** that addresses the top entry.
6. **Re-measure** with the same script, machine, versions and run count.
7. **Check correctness** with the tests and, where output must not change, by comparing outputs.
8. **Report** both sets of numbers, or report that the change made no measurable difference and revert it.

What is not evidence: a single timing; a timing taken while the profiler was attached, compared with one taken without it; a micro-benchmark of a function that the profile did not rank; a run on a different machine or data size from the baseline.

## CPU: where the time goes

`node --cpu-prof app.js` starts the V8 CPU profiler and writes a `.cpuprofile` file when the process exits (from v12.0.0; the flags are stable from v22.4.0 and v20.16.0). `--cpu-prof-dir` chooses the folder. Open the file in the inspector's performance view or the editor's profile viewer.

Read it by self time first, which is time in the function itself, then by total time to see which caller is responsible. A flat profile with no dominant function means the cost is spread out, or the process is waiting on I/O and CPU is not the problem.

The process must exit cleanly for the file to be written, so stop a server through its shutdown path, not by killing it.

## Memory: growth and allocation

Two different questions need two different tools.

**What is being kept?** Take a heap snapshot after warm-up, run the workload, take another, and compare. Objects present in the second and absent from the first, with a retaining path to something long-lived, are the leak. Usual holders: a module-level `Map` or array used as a cache with no bound, listeners added per request and never removed, timers never cleared, closures captured by a long-lived object.

Ways to take a snapshot: `v8.writeHeapSnapshot()` (from v11.13.0), `node --heapsnapshot-signal=SIGUSR2` (from v12.0.0), the inspector's memory panel through `--inspect`, and `--heapsnapshot-near-heap-limit=<count>` (from v15.1.0 and v14.18.0; no longer experimental from v25.4.0, v24.13.1 and v22.22.1) to capture one as the heap approaches its limit.

The Node.js guide warns that while a snapshot is created all other work on the main thread stops, that it can take more than a minute, and that building it in memory can double the heap and crash the process. Take snapshots on an instance that can be lost. A snapshot contains the strings in memory, including secrets and personal data.

**What allocates so much?** `node --heap-prof app.js` samples allocations and writes a `.heapprofile` on exit (from v12.4.0; stable from v22.4.0 and v20.16.0). Use it when garbage collection is frequent but memory returns to its level, so the cost is churn, not retention.

## Event loop: is it blocked?

```ts
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const delay = monitorEventLoopDelay({ resolution: 20 });
delay.enable();
const start = performance.eventLoopUtilization();

await runWorkload();

delay.disable();
const used = performance.eventLoopUtilization(start);
console.log({
  p99Ms: delay.percentile(99) / 1e6,
  maxMs: delay.max / 1e6,
  utilization: used.utilization,
});
```

`monitorEventLoopDelay` is available from v11.10.0 and reports nanoseconds; `performance.eventLoopUtilization` from v14.10.0 and v12.19.0. High delay with high utilisation means JavaScript is holding the loop: take a CPU profile to find what. High latency with low delay and low utilisation means the time is spent waiting on something else: look at the dependencies, not the code.

## Waiting on other systems

A CPU profile cannot see time spent waiting. Use the repository's tracing, or timings around each outbound call, and look for: calls made one after another that could run together; the same query repeated per item of a list; a missing timeout; a connection pool smaller than the concurrency. Report the count and duration of calls per request before and after.

## Bundle size

Use the analysis output of the bundler the repository already has; each one can report which modules make up each chunk. Measure the compressed size that users download, for the route in question. Look for a large dependency imported for one function, a server-only module pulled into the client, two versions of one package, and a barrel file that defeats tree-shaking. Confirm after the change with the same build mode.

Not verified here: the flag or plugin name for each bundler. Read the pinned bundler's documentation.

## Type-check and build time

`tsc --extendedDiagnostics` prints where the compiler spends its time (parse, bind, check, emit) and how many files and types were involved. `tsc --generateTrace <dir>` (TypeScript 4.1 and later) writes a trace that shows which files and types are expensive. Usual causes: too many files included, a missing project boundary, very large unions, and deep recursive conditional or mapped types. Record the check time before and after as for any other measurement.

## Recording the result

| Field | Example |
|---|---|
| Metric and objective | p95 latency of `GET /reports`, objective 300 ms |
| Workload | 50 concurrent clients, 2,000 requests, fixture dataset of 10,000 rows |
| Environment | laptop model, Node.js version, production build, local database container |
| Baseline | median and spread over 5 runs |
| Tool and finding | CPU profile; the serializer at 60 percent of self time |
| Change | one sentence |
| After | median and spread over 5 runs, same script |
| Correctness | test command and result; output comparison |
| Not measured | production traffic mix, cold start |

The example values show the shape of a record, not results from any system.
