import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Regression for an unhandled undici `RequestAbortedError` (UND_ERR_ABORTED) observed behind an
// HTTPS egress proxy that answered 403: `BodyReadable.destroy()` without an error emits 'error'
// when the body has not been consumed, and the catalog transport attached no listener.
// The real transport is exercised end to end; only the dispatcher's socket is redirected to a
// local plain-HTTP server, so undici parses a genuine response off the wire (no network, no TLS).
let port = 0;
let respond: (request: IncomingMessage, response: ServerResponse) => void = (_request, response) => response.end();
let served = 0;
const sockets = new Set<Socket>();

// `undici` is a dependency of the adapter package only, so mock it by the path the adapter resolves.
vi.mock('../../packages/apm-adapter/node_modules/undici/index.js', async (original) => {
  const actual = await original<typeof import('undici')>();
  class LocalAgent extends actual.Agent {
    constructor() {
      super({ connect: (_options, callback) => {
        const socket = connect(port, '127.0.0.1');
        socket.once('connect', () => callback(null, socket));
        socket.once('error', (error) => callback(error, null));
      } });
    }
  }
  return { ...actual, EnvHttpProxyAgent: LocalAgent };
});

const { CatalogError, fetchPackCatalog } = await import('../../packages/apm-adapter/src/catalog.js');

let server: Server;
beforeAll(async () => {
  server = createServer((request, response) => { served++; respond(request, response); });
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => { for (const socket of sockets) socket.destroy(); });
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

/** Run the public transport and report both its rejection and any uncaught exception it leaves behind. */
async function outcome(): Promise<{ error: unknown; uncaught: unknown[] }> {
  const uncaught: unknown[] = [];
  const listener = (error: unknown) => { uncaught.push(error); };
  process.on('uncaughtException', listener);
  const before = served;
  try {
    const error = await fetchPackCatalog().then(() => undefined, (rejection: unknown) => rejection);
    // undici defers the stream 'error' to setImmediate when the body was never read; give it time to surface.
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Guard: the mocked dispatcher must have routed to the local server, never to a real network or proxy.
    expect(served - before).toBe(1);
    return { error, uncaught };
  } finally { process.off('uncaughtException', listener); }
}

describe('public catalog transport error-response handling', () => {
  for (const status of [403, 429]) {
    it(`rejects a fully received ${status} with the limited-access CatalogError and no uncaught exception`, async () => {
      respond = (_request, response) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end('{"message":"denied by egress policy"}'); };
      const { error, uncaught } = await outcome();
      expect(uncaught).toEqual([]);
      expect(error).toBeInstanceOf(CatalogError);
      expect((error as Error).message).toBe('Catalog access is limited or unavailable. Retry later; no package was installed.');
    });
  }
  it('rejects a 403 whose body is still streaming without an uncaught exception', async () => {
    respond = (_request, response) => { response.writeHead(403, { 'content-length': '100000' }); response.write('partial'); };
    const { error, uncaught } = await outcome();
    expect(uncaught).toEqual([]);
    expect((error as Error).message).toBe('Catalog access is limited or unavailable. Retry later; no package was installed.');
  });
  it('rejects other non-200 responses with the fetch CatalogError and no uncaught exception', async () => {
    respond = (_request, response) => { response.writeHead(502); response.end('bad gateway'); };
    const { error, uncaught } = await outcome();
    expect(uncaught).toEqual([]);
    expect(error).toBeInstanceOf(CatalogError);
    expect((error as Error).message).toBe('Canonical catalog could not be fetched. No package was installed.');
  });
  it('rejects an oversize 200 body as unsupported metadata without an uncaught exception', async () => {
    respond = (_request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(Buffer.alloc(1024 * 1024 + 1, 0x20)); };
    const { error, uncaught } = await outcome();
    expect(uncaught).toEqual([]);
    expect(error).toBeInstanceOf(CatalogError);
    expect((error as Error).message).toBe('Canonical catalog metadata is unsupported or inconsistent. No package was installed.');
  });
});
