# Asynchronous behaviour and process lifecycle in Node.js

Verified on 2026-12-08 against the Node.js API documentation at https://nodejs.org/api/ (the `latest` documentation that day described v26) and the guides linked in each section. Release lines that day: v22, v24 and v26 in long-term support, v20 and earlier end-of-life (https://nodejs.org/en/about/previous-releases).

Follow the repository's supported Node.js and TypeScript versions over this reference. Where a statement gives "from vX", an API is not available to a repository that supports an older line, whatever this file says.

## Event loop

Source: https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick and https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop

One thread runs all JavaScript in a process. The loop moves through phases in this order: timers (`setTimeout`, `setInterval`), pending callbacks, idle and prepare (internal), poll (I/O callbacks; the loop waits here when idle), check (`setImmediate`), close callbacks.

**Microtasks run between callbacks, not in a phase.** After each callback returns, Node.js drains the `process.nextTick` queue and then the microtask queue, which holds promise reactions and `queueMicrotask` callbacks, before the loop continues. Three consequences:

- A promise chain that keeps scheduling more microtasks starves timers and I/O, because the loop cannot advance until the queue is empty.
- In an ES module the order of `nextTick` and promise callbacks differs from CommonJS, because module evaluation already runs inside the microtask queue. Do not write code that depends on the order of the two.
- `process.nextTick` is marked Legacy from v22.7.0 and v20.18.0; the documentation recommends `queueMicrotask` (https://nodejs.org/api/process.html).

`setImmediate` and `setTimeout(fn, 0)` scheduled from the main module run in an order that depends on process timing. Scheduled inside an I/O callback, the immediate always runs first.

**Blocking the loop delays every request, not just the slow one.** Usual causes: synchronous `fs`, `crypto`, `zlib` and `child_process` calls in a server path; `JSON.parse` or `JSON.stringify` on large payloads; a regular expression with nested quantifiers on untrusted input; large sorts or loops. Asynchronous `fs`, `dns.lookup`, some `crypto` and `zlib` work runs on libuv's thread pool, which has 4 threads by default (`UV_THREADPOOL_SIZE`, https://nodejs.org/api/cli.html), so a few slow calls of that kind delay unrelated ones.

**Decide with a measurement.** `perf_hooks.monitorEventLoopDelay()` (from v11.10.0) records a histogram of loop delay, and `performance.eventLoopUtilization()` (from v14.10.0 and v12.19.0) reports how much of the time the loop was busy (https://nodejs.org/api/perf_hooks.html). Then choose:

| Finding | Choice | Cost |
|---|---|---|
| Work is short and delay stays within the service's latency budget | Leave it on the loop | None |
| Work is long but divides into independent steps | Partition it and yield between steps with `setImmediate` | Longer total time for that task; a microtask or `nextTick` does not yield to I/O |
| Work is heavy and does not divide, such as image processing, large parsing or hashing in JavaScript | A fixed-size pool of worker threads with a bounded queue | Data is copied by structured clone or transferred; each worker has its own memory and start-up time |
| Work is I/O | Asynchronous I/O on the loop | Worker threads "do not help much with I/O-intensive work" (https://nodejs.org/api/worker_threads.html) |

Worked decision: a report endpoint builds a spreadsheet in JavaScript and loop delay rises while it runs. Partitioning does not fit because the library call is one synchronous step. A pool of worker threads keeps the loop responsive; in exchange the report data is copied to the worker and the service needs a queue limit so that requests are refused instead of piling up. One worker created per request would be worse than the original problem.

`worker_threads` is stable from v12.11.0.

## Promises and async/await

**Every promise is awaited, returned, or given a rejection handler.** A promise with none of these is floating: its error becomes an unhandled rejection and its work outlives the caller. From v15.0.0 the default `--unhandled-rejections` mode is `throw`: with no `unhandledRejection` handler installed, the rejection is raised as an uncaught exception and the process exits (https://nodejs.org/api/cli.html). Do not install a handler that logs and carries on; log with the cause and start shutdown.

Where floating promises hide:

- `items.forEach(async (item) => { ... })`: `forEach` ignores the promises it gets back. Use `for...of` with `await`, or collect the promises.
- An `async` function used as an event listener or timer callback: nothing awaits it, so it needs its own `try`/`catch`.
- A promise created early and awaited late. In `const a = loadA(); const b = await loadB(); await a;` a rejection of `a` while `loadB` is pending has no handler yet. Start both and await them together.
- `return somePromise` inside `try`: the function returns before the promise settles, so the `catch` and `finally` of that block do not see its rejection. Write `return await somePromise` there.

The typescript-eslint rules `no-floating-promises`, `no-misused-promises` and `return-await` report these when the repository enables them.

**`Promise.all` or `Promise.allSettled`.** `Promise.all` rejects as soon as one input rejects. The other operations are not cancelled: they keep running and their results are discarded. Use it when every result is required, and abort the siblings yourself:

```ts
async function loadDashboard(userId: string, parent: AbortSignal): Promise<Dashboard> {
  const group = new AbortController();
  const signal = AbortSignal.any([parent, group.signal]);
  try {
    const [profile, orders] = await Promise.all([
      loadProfile(userId, { signal }),
      loadOrders(userId, { signal }),
    ]);
    return { profile, orders };
  } catch (error: unknown) {
    group.abort(error);
    throw error;
  }
}
```

`Promise.allSettled` never rejects and reports each outcome. Use it when partial success is meaningful, such as notifying several recipients, and inspect every `status`: forgetting to look at the rejected entries is the same defect as swallowing an error. `Promise.race` leaves the losers running too, so clear their timers and abort their work.

**Bound concurrency.** `Promise.all(items.map(send))` starts every call at once. Over a large input that exhausts sockets, memory or the other service's rate limit. Use the repository's existing limiter, or a fixed number of workers that take items from a shared iterator.

## Cancellation with AbortSignal

Source: https://nodejs.org/api/globals.html and https://nodejs.org/api/events.html

A promise cannot be cancelled. Cancellation is cooperative: the caller owns an `AbortController`, and each operation watches its `signal`.

- A new or changed function that waits, and whose work can outlive its caller, takes an optional `signal` and passes it to whatever it awaits: `fetch`, `timersPromises.setTimeout` (the `signal` option, from v15.0.0), `events.once` (from v15.0.0), `pipeline` from `node:stream/promises`, and the repository's own clients. Where an existing function takes no `signal`, report the gap; adding the parameter to a public signature needs authorisation.
- `AbortSignal.timeout(ms)` gives a deadline (from v17.3.0 and v16.14.0).
- `AbortSignal.any(signals)` combines the caller's signal with a local deadline (from v20.3.0 and v18.17.0).
- `signal.throwIfAborted()` checks between steps of a loop (from v17.3.0 and v16.17.0).
- Global `fetch` is stable from v21.0.0 and available without a flag from v18.0.0.

```ts
export async function fetchQuote(
  id: string,
  options: { signal?: AbortSignal } = {},
): Promise<unknown> {
  const deadline = AbortSignal.timeout(2_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const response = await fetch(new URL(`/quotes/${encodeURIComponent(id)}`, baseUrl), { signal });
  if (!response.ok) throw new Error(`quote service answered ${response.status}`);
  return response.json();
}
```

The function returns `unknown` because the body is unvalidated; the caller parses it with a schema.

**Remove listeners.** A long-lived signal, such as the process shutdown signal, collects one `abort` listener per operation unless each is removed when its operation settles. Check `signal.aborted` first, because a listener added after the abort does not fire.

```ts
function waitForDrain(queue: EventEmitter, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      queue.off('drain', onDrain);
      reject(signal.reason);
    };
    const onDrain = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    queue.once('drain', onDrain);
  });
}
```

`events.once(queue, 'drain', { signal })` does the same in one call. `events.addAbortListener(signal, listener)` returns a disposable that removes the listener (from v20.5.0 and v18.18.0; stable from v24.0.0 and v22.16.0).

**Cancellation is not failure, and a deadline is not cancellation.** Only the caller's signal being aborted is cancellation: rethrow, do not retry, do not count it against an error budget, and do not log it as an error. A `TimeoutError` from the local deadline means the operation failed: wrap it with context, count it, and retry it only within the retry budget. After combining the two signals, test the caller's own signal to tell them apart, as the example under Error propagation does.

## Error propagation

- **Catch as `unknown`.** Anything can be thrown. TypeScript types the catch variable as `unknown` under `useUnknownInCatchVariables`, part of `strict` from TypeScript 4.4. Narrow with `instanceof Error` before reading `message`.
- **Add context with `cause`, keep the original.** `new Error(message, { cause })` sets `error.cause` (from v16.9.0, https://nodejs.org/api/errors.html). Do not build a new message from `String(error)` and drop the original: the stack and type are lost.
- **Map at the boundary, once.** Inner code throws domain errors. The HTTP handler, queue consumer or tool handler converts them to a status or protocol error in one place, logs once with the cause chain, and returns a message that carries no stack, query text, file path or secret.
- **Catch only what you can handle.** An empty `catch` block hides the defect; never swallow an error to keep a flow going. Logging and rethrowing at every layer produces the same error several times; log where it is handled.
- **Emitters and streams have their own channel.** An `EventEmitter` that emits `'error'` with no listener throws and the process exits (https://nodejs.org/api/events.html). `readable.pipe(writable)` does not close the destination when the source fails (https://nodejs.org/api/stream.html); use `pipeline`.
- **`uncaughtException` is for last words.** The documentation states that it is not safe to resume normal operation after it (https://nodejs.org/api/process.html). Log synchronously and exit.

```ts
async function loadOrder(id: string, caller: AbortSignal): Promise<Order> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(2_000)]);
  try {
    return await repository.load(id, { signal });
  } catch (error: unknown) {
    // The caller cancelled: pass it on unchanged. It is not a failure of this operation.
    if (caller.aborted) throw error;
    // Everything else is a failure, including a TimeoutError from the local deadline.
    throw new OrderLoadError(`could not load order ${id}`, { cause: error });
  }
}
```

## Resource cleanup

**`try`/`finally` works on every supported runtime.** Acquire, then enter `try` at once, and release in `finally`: timers, listeners, file handles, locks, transactions, pooled connections, temporary files, child processes.

**`using` and `await using` have preconditions.** TypeScript compiles them from 5.2, and for a `target` of ES2022 or lower it rewrites them, but the runtime must still provide `Symbol.dispose` and `Symbol.asyncDispose` and `lib` must include `esnext.disposable` (https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-2.html). Node.js enabled explicit resource management natively in v24.0.0 (https://nodejs.org/en/blog/release/v24.0.0). Node.js type stripping does not rewrite syntax, so there the runtime itself must support the declarations. Resources are disposed in reverse order of declaration. Use these declarations only when the repository's lowest supported Node.js version, TypeScript version and transpiler all handle them; otherwise keep `finally`.

**Streams.** `pipeline` from `node:stream/promises` (from v15.0.0) destroys every stream in the chain when one fails and accepts a `signal`. Iterating a readable with `for await` destroys the stream when the loop exits through `break`, `return` or a throw (https://nodejs.org/api/stream.html).

**Async iterators and generators.** `for await...of` calls the iterator's `return()` on early exit, which runs the generator's `finally` blocks. Code that calls `next()` by hand must call `return()` itself; a generator left suspended at a `yield` never runs its `finally`.

**Graceful shutdown.** On the platform's stop signal: fail readiness, stop accepting, let in-flight work finish within the grace period, abort what remains, close pools and flush telemetry, and let the process exit on its own.

```ts
let stopping = false;
const inFlight = new AbortController();

async function stop(reason: string): Promise<void> {
  if (stopping) return;
  stopping = true; // the readiness probe reads this and starts failing
  const deadline = setTimeout(() => {
    inFlight.abort(new Error(`shutdown deadline after ${reason}`));
    server.closeAllConnections();
  }, graceMs);
  try {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await pool.end();
  } finally {
    clearTimeout(deadline);
  }
}

process.once('SIGTERM', () => {
  stop('SIGTERM').catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
});
```

Version facts for HTTP servers (https://nodejs.org/api/http.html): `server.close()` stops new connections, and from v19.0.0 also closes idle keep-alive connections; on older lines call `server.closeIdleConnections()` (from v18.2.0) as well. `server.closeAllConnections()` (from v18.2.0) is the forceful step. Set `process.exitCode` and let the loop empty; `process.exit()` ends the process even with asynchronous work pending, including writes to stdout and stderr (https://nodejs.org/api/process.html), so logs and flushes can be lost. Signal delivery differs on Windows; check the process documentation for the deployment platform.

## Not verified here

The behaviour of other runtimes (Bun, Deno, edge and serverless platforms), of any HTTP framework's own shutdown helper, and of signal handling inside a particular container orchestrator. Check the platform's documentation and test shutdown on the real target.
