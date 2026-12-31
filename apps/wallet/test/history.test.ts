import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listHistory, recordTx, settleBroadcast, updateStatus } from '../src/history.js';

const hash = `0x${'ab'.repeat(32)}` as const;

test('a broadcast in doubt keeps its hash, and a refusal still throws', async () => {
  assert.deepEqual(await settleBroadcast(Promise.resolve(hash)), { hash, unsure: false });
  assert.deepEqual(await settleBroadcast(Promise.reject(Object.assign(new Error('?'), { sentHash: hash }))),
    { hash, unsure: true });
  await assert.rejects(settleBroadcast(Promise.reject(new Error('underpriced'))), /underpriced/);
});

test('the page and the background can both record a send, and it shows once', async () => {
  const rows = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k: string) => rows.get(k) ?? null,
    setItem: (k: string, v: string) => { rows.set(k, v); },
    removeItem: (k: string) => { rows.delete(k); },
  } });
  await recordTx({ hash, chainId: 1, kind: 'send', to: 'a' });
  await recordTx({ hash, chainId: 1, kind: 'send', to: 'a' });
  assert.equal((await listHistory()).length, 1);
});

/** the slow storage and the one lock that every window of the wallet shares */
function browser(locks: boolean): void {
  let stored: string | null = null;
  const later = () => new Promise((r) => setTimeout(r, 2));
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => stored, setItem: (_k: string, v: string) => { stored = v; }, removeItem: () => { stored = null; },
  } });
  let held: Promise<unknown> = Promise.resolve();
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: locks ? { locks: {
    request: (_name: string, run: () => Promise<unknown>) => {
      const turn = held.then(later).then(run);
      held = turn.catch(() => undefined);
      return turn;
    },
  } } : {} });
}
const other = `0x${'cd'.repeat(32)}`;

test('two windows that write at the same moment both keep their row', async () => {
  browser(true);
  // a second copy of the module is a second window: its own memory, the same storage
  const second = await import(`../src/history.js?${'window=2'}`) as typeof import('../src/history.js');
  assert.notEqual(second.recordTx, recordTx);
  await Promise.all([recordTx({ hash, chainId: 1, kind: 'send' }), second.recordTx({ hash: other, chainId: 1, kind: 'dapp' })]);
  assert.deepEqual((await listHistory()).map((e) => e.hash).sort(), [hash, other].sort());
  const third = `0x${'ef'.repeat(32)}`;
  await Promise.all([updateStatus(hash, 'confirmed'), second.recordTx({ hash: third, chainId: 1, kind: 'swap' }), second.updateStatus(other, 'failed')]);
  assert.deepEqual(Object.fromEntries((await listHistory()).map((e) => [e.hash, e.status])),
    { [hash]: 'confirmed', [other]: 'failed', [third]: 'pending' });
});

test('without Web Locks one window still keeps every row', async () => {
  browser(false);
  await Promise.all([hash, other].map((h) => recordTx({ hash: h, chainId: 1, kind: 'send' })));
  assert.equal((await listHistory()).length, 2);
});

test('a full disk does not make a sent transaction look failed', async () => {
  browser(true);
  (globalThis.localStorage as { setItem: unknown }).setItem = () => { throw new Error('QuotaExceededError'); };
  const warn = console.warn;
  console.warn = () => undefined;
  try { await recordTx({ hash, chainId: 1, kind: 'send' }); } finally { console.warn = warn; }
  browser(true);
  await recordTx({ hash: other, chainId: 1, kind: 'send' });
  assert.deepEqual((await listHistory()).map((e) => e.hash), [other], 'the next row is still written');
});
