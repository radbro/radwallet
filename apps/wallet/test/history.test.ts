import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listHistory, recordTx, settleBroadcast } from '../src/history.js';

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
