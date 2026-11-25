import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stampServiceWorker } from '../sw-stamp.js';

const STAMP = 'radwallet-test-0123456789ab';
const ORIGIN = 'https://wallet.test';
const BASE = `${ORIGIN}/app/`;
const SW_SOURCE = stampServiceWorker(
  readFileSync(fileURLToPath(new URL('../public/sw.js', import.meta.url)), 'utf8'),
  STAMP,
);

const INDEX = `${BASE}index.html`;
const ASSET = `${BASE}assets/index-AAAA1111.js`;

/** A Response whose type/redirected can be set (Node always says 'default'/false). */
function reply(body: string, init: { status?: number; type?: string; redirected?: boolean } = {}): Response {
  const status = init.status ?? 200;
  const res = new Response(status === 0 ? null : body, { status: status === 0 ? 200 : status });
  Object.defineProperty(res, 'type', { value: init.type ?? 'basic' });
  Object.defineProperty(res, 'redirected', { value: init.redirected ?? false });
  if (status === 0) Object.defineProperty(res, 'status', { value: 0 });
  return res;
}

const keyOf = (input: unknown): string =>
  typeof input === 'string' ? new URL(input, `${BASE}sw.js`).href : (input as { url: string }).url;

/** An in-memory CacheStorage. Stored bodies are cloned on the way out, like a real cache. */
class FakeCaches {
  readonly stores = new Map<string, Map<string, Response>>();
  async open(name: string) {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    const rows = this.stores.get(name)!;
    return {
      put: async (req: unknown, res: Response) => { rows.set(keyOf(req), res); },
      match: async (req: unknown) => rows.get(keyOf(req))?.clone(),
    };
  }
  async keys() { return [...this.stores.keys()]; }
  async delete(name: string) { return this.stores.delete(name); }
  has(name: string, url: string) { return !!this.stores.get(name)?.has(url); }
}

interface Call { url: string; cache?: string; mode?: string }

function boot() {
  const caches = new FakeCaches();
  const listeners: Record<string, (e: unknown) => void> = {};
  const calls: Call[] = [];
  const routes = new Map<string, () => Response>();
  const net = { down: false };
  let skipped = 0;
  let claimed = 0;

  const fakeFetch = async (input: unknown, init?: { cache?: string }) => {
    const url = keyOf(input);
    const asRequest = typeof input === 'object' ? (input as { cache?: string; mode?: string }) : {};
    calls.push({ url, cache: init?.cache ?? asRequest.cache, mode: asRequest.mode });
    if (net.down) throw new TypeError('Failed to fetch');
    const route = routes.get(url);
    return route ? route() : reply('not found', { status: 404 });
  };

  const self = {
    addEventListener: (type: string, fn: (e: unknown) => void) => { listeners[type] = fn; },
    skipWaiting: async () => { skipped++; },
    clients: { claim: async () => { claimed++; } },
  };
  const ctx = vm.createContext({
    self, caches, fetch: fakeFetch, location: { href: `${BASE}sw.js`, origin: ORIGIN },
    URL, Request, Response,
  });
  vm.runInContext(SW_SOURCE, ctx);

  const lifecycle = async (type: 'install' | 'activate') => {
    const waits: Promise<unknown>[] = [];
    listeners[type]({ waitUntil: (p: Promise<unknown>) => { waits.push(p); } });
    await Promise.all(waits);
  };

  /** Fire a fetch event. `intercepted` is false when respondWith was never called. */
  const request = async (url: string, opts: { mode?: string; method?: string } = {}) => {
    const waits: Promise<unknown>[] = [];
    let responded: Promise<Response> | undefined;
    listeners.fetch({
      request: { url, method: opts.method ?? 'GET', mode: opts.mode ?? 'cors' },
      respondWith: (p: Promise<Response>) => { responded = p; },
      waitUntil: (p: Promise<unknown>) => { waits.push(p); },
    });
    if (!responded) return { intercepted: false as const };
    let res: Response | undefined;
    let error: unknown;
    try { res = await responded; } catch (err) { error = err; }
    await Promise.all(waits);
    return { intercepted: true as const, res, error };
  };

  return {
    caches, calls, routes, net, listeners, lifecycle, request,
    get skipped() { return skipped; },
    get claimed() { return claimed; },
  };
}

const serve = (w: ReturnType<typeof boot>, url: string, body: string) => w.routes.set(url, () => reply(body));
const serveShell = (w: ReturnType<typeof boot>) => {
  serve(w, BASE, 'shell-root');
  serve(w, INDEX, 'shell-index');
  serve(w, `${BASE}manifest.webmanifest`, 'shell-manifest');
};

test('the worker registers install, activate and fetch listeners and uses the stamped cache name', async () => {
  const w = boot();
  assert.deepEqual(Object.keys(w.listeners).sort(), ['activate', 'fetch', 'install']);
  serveShell(w);
  await w.lifecycle('install');
  assert.deepEqual([...w.caches.stores.keys()], [STAMP]);
});

test('install precaches the shell with cache: reload, then skips waiting', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  assert.deepEqual(w.calls.map((c) => c.url), [BASE, INDEX, `${BASE}manifest.webmanifest`]);
  assert.ok(w.calls.every((c) => c.cache === 'reload'), 'every shell fetch bypasses the HTTP cache');
  for (const url of [BASE, INDEX, `${BASE}manifest.webmanifest`]) assert.ok(w.caches.has(STAMP, url), url);
  assert.equal(w.skipped, 1);
});

test('install fails, and does not skip waiting, when a shell file is not a plain 200', async () => {
  const w = boot();
  serve(w, BASE, 'shell-root');
  w.routes.set(INDEX, () => reply('oops', { status: 500 }));
  await assert.rejects(w.lifecycle('install'));
  assert.equal(w.skipped, 0);
});

test('a navigation with the network up returns the NEW body and updates the cache', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  serve(w, INDEX, 'shell-index-v2');
  w.calls.length = 0;

  const out = await w.request(INDEX, { mode: 'navigate' });
  assert.ok(out.intercepted && out.res);
  assert.equal(await out.res.text(), 'shell-index-v2');
  assert.equal(w.calls[0].cache, 'no-cache', 'navigations bypass the HTTP cache');

  w.net.down = true;
  const offline = await w.request(INDEX, { mode: 'navigate' });
  assert.equal(await offline.res!.text(), 'shell-index-v2', 'the cache now holds the new copy');
});

test('a navigation with the network down returns the cached body', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  w.net.down = true;
  const out = await w.request(INDEX, { mode: 'navigate' });
  assert.equal(await out.res!.text(), 'shell-index');
});

test('an offline navigation to an unknown query string falls back to the cached index', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  w.net.down = true;
  const out = await w.request(`${BASE}?panel=1`, { mode: 'navigate' });
  assert.equal(await out.res!.text(), 'shell-index');
});

test('offline with nothing cached, the failure reaches the page', async () => {
  const w = boot();
  w.net.down = true;
  const out = await w.request(`${BASE}other.html`);
  assert.ok(out.intercepted && out.error instanceof TypeError);
});

test('shell files are network-first too', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  w.routes.set(`${BASE}manifest.webmanifest`, () => reply('manifest-v2'));
  const out = await w.request(`${BASE}manifest.webmanifest`);
  assert.equal(await out.res!.text(), 'manifest-v2');
});

test('a 404 from the network reaches the page, is not cached, and is not served later', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  const url = `${BASE}missing.html`;

  const first = await w.request(url, { mode: 'navigate' });
  assert.equal(first.res!.status, 404);
  assert.equal(w.caches.has(STAMP, url), false, 'the 404 was not stored');

  serve(w, url, 'now it exists');
  const second = await w.request(url, { mode: 'navigate' });
  assert.equal(second.res!.status, 200);
  assert.equal(await second.res!.text(), 'now it exists');

  w.routes.delete(url);
  w.caches.stores.get(STAMP)!.delete(url);
  w.net.down = true;
  const third = await w.request(url);
  assert.ok(third.error, 'with nothing cached there is nothing to serve');
});

test('a 500 is returned to the page but never cached', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  w.routes.set(INDEX, () => reply('boom', { status: 500 }));
  const out = await w.request(INDEX, { mode: 'navigate' });
  assert.equal(out.res!.status, 500);
  // the precached good copy is still what an offline user gets
  w.net.down = true;
  const offline = await w.request(INDEX, { mode: 'navigate' });
  assert.equal(await offline.res!.text(), 'shell-index');
});

test('an asset under ./assets/ is cache-first: once cached it never touches the network', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  serve(w, ASSET, 'bundle-body');

  const first = await w.request(ASSET);
  assert.equal(await first.res!.text(), 'bundle-body');
  assert.ok(w.caches.has(STAMP, ASSET));

  w.calls.length = 0;
  w.routes.set(ASSET, () => reply('SHOULD NOT BE READ'));
  const second = await w.request(ASSET);
  assert.equal(await second.res!.text(), 'bundle-body');
  assert.equal(w.calls.length, 0, 'no network call for a cached hashed asset');
});

test('a 404 asset is not cached and the next request asks the network again', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  const first = await w.request(ASSET);
  assert.equal(first.res!.status, 404);
  assert.equal(w.caches.has(STAMP, ASSET), false);

  serve(w, ASSET, 'bundle-body');
  const second = await w.request(ASSET);
  assert.equal(second.res!.status, 200);
  assert.equal(await second.res!.text(), 'bundle-body');
});

test('a cross-origin request is not intercepted', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');
  w.calls.length = 0;
  for (const url of ['https://rpc.example/v1', 'https://ethereum-rpc.publicnode.com/', `${ORIGIN.replace('wallet', 'other')}/app/index.html`]) {
    const out = await w.request(url);
    assert.equal(out.intercepted, false, url);
  }
  assert.equal(w.calls.length, 0);
});

test('a non-GET request is not intercepted', async () => {
  const w = boot();
  const out = await w.request(INDEX, { method: 'POST' });
  assert.equal(out.intercepted, false);
});

test('activate deletes old radwallet caches, keeps the current one, then claims clients', async () => {
  const w = boot();
  await w.caches.open('radwallet-v1');
  await w.caches.open('radwallet-0.9.0-aaaaaaaaaaaa');
  await w.caches.open(STAMP);
  await w.caches.open('some-other-app');
  await w.lifecycle('activate');
  assert.deepEqual([...w.caches.stores.keys()].sort(), [STAMP, 'some-other-app'].sort());
  assert.equal(w.claimed, 1);
});

test('redirected and opaque responses are never cached', async () => {
  const w = boot();
  serveShell(w);
  await w.lifecycle('install');

  const page = `${BASE}moved.html`;
  w.routes.set(page, () => reply('landed', { redirected: true }));
  assert.equal(await (await w.request(page, { mode: 'navigate' })).res!.text(), 'landed');
  assert.equal(w.caches.has(STAMP, page), false, 'redirected navigation');

  w.routes.set(ASSET, () => reply('', { status: 0, type: 'opaque' }));
  await w.request(ASSET);
  assert.equal(w.caches.has(STAMP, ASSET), false, 'opaque asset');

  const other = `${BASE}assets/other.js`;
  w.routes.set(other, () => reply('via redirect', { redirected: true }));
  await w.request(other);
  assert.equal(w.caches.has(STAMP, other), false, 'redirected asset');

  w.routes.set(`${BASE}cors.json`, () => reply('{}', { type: 'cors' }));
  await w.request(`${BASE}cors.json`);
  assert.equal(w.caches.has(STAMP, `${BASE}cors.json`), false, 'non-basic response');
});
