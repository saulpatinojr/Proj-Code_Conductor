import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { createHash } from 'node:crypto';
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

// `undici` is a dependency of the adapter package, so mock it by the file the adapter resolves. npm may
// install it under the adapter or hoist it to the root, so resolve it from the adapter's package.
const { adapterUndici } = await vi.hoisted(async () => {
  const { createRequire } = await import('node:module');
  return { adapterUndici: createRequire(new URL('../../packages/apm-adapter/package.json', import.meta.url)).resolve('undici') };
});
vi.mock(adapterUndici, async (original) => {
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

const { CATALOG_MIRROR, CatalogError, fetchPackCatalog } = await import('../../packages/apm-adapter/src/catalog.js');
const { fetchPackSuggestions } = await import('../../packages/apm-adapter/src/presets.js');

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
  it('allows a real HTTP 404 only for the optional preset file', async () => {
    const head = 'a'.repeat(40);
    // The server sees the full REST path, not the catalog transport's relative suffix.
    const base = `/repos/${CATALOG_MIRROR}`;
    const headPath = `${base}/git/ref/heads/main`;
    const presetPath = `${base}/contents/pack-presets.yml?ref=${head}`;
    const file = (path: string, text: string) => {
      const bytes = Buffer.from(text);
      return { type: 'file', path, encoding: 'base64', content: bytes.toString('base64'), size: bytes.length, sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') };
    };
    const routes = new Map<string, unknown>([
      [headPath, { object: { type: 'commit', sha: head } }],
      [`${base}/contents/apm.yml?ref=${head}`, file('apm.yml', 'dependencies: {apm: []}')],
      [`${base}/contents/tooling/apm-version.txt?ref=${head}`, file('tooling/apm-version.txt', '0.40.0')],
      [`${base}/tags?per_page=100&page=1`, []],
    ]);
    const requests: string[] = [];
    respond = (request, response) => {
      const path = request.url ?? '';
      requests.push(path);
      if (routes.has(path)) response.end(JSON.stringify(routes.get(path)));
      else { response.writeHead(path === presetPath || path === headPath ? 404 : 500); response.end(); }
    };
    await expect(fetchPackSuggestions('not a local path')).resolves.toEqual({ catalogCommit: head, suggestions: [], diagnostics: [] });
    expect(requests).toContain(presetPath);
    routes.delete(headPath);
    await expect(fetchPackSuggestions('not a local path')).rejects.toThrow('Canonical catalog could not be fetched.');
  });
});
