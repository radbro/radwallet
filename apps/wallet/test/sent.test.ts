import test from 'node:test';
import assert from 'node:assert/strict';
import type { SentTx } from '@radwallet/core';

// Same stub as wallet-list.test.ts: storage.ts falls back to localStorage when
// there is no extension, no native shell and no IndexedDB, as under node.
const rows = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => rows.get(key) ?? null,
  setItem: (key: string, value: string) => { rows.set(key, value); },
  removeItem: (key: string) => rows.delete(key),
} });
const sent = await import('../src/sent.js');

const KEY = 'sentTxs';

/** a hash with a distinct value per i: 0x000…0i */
function hashFor(i: number): `0x${string}` {
  return `0x${i.toString(16).padStart(64, '0')}`;
}

function rec(i: number, over: Partial<SentTx> = {}): SentTx {
  return {
    hash: hashFor(i),
    chainId: 1,
    from: '0x1234567890abcdef1234567890abcdef12345678',
    to: '0x000000000000000000000000000000000000dead',
    value: '0x1',
    data: '0x',
    nonce: i,
    gas: '0x5208',
    maxFeePerGas: '0x77359400',
    maxPriorityFeePerGas: '0x3b9aca00',
    ...over,
  };
}

const stored = () => JSON.parse(rows.get(KEY) ?? '[]') as SentTx[];

test.beforeEach(() => {
  rows.clear();
});

test('a remembered transaction is found by its hash, in any letter case', async () => {
  const hash = `0x${'abcdef01'.repeat(8)}` as const;
  const record = rec(1, { hash });
  await sent.rememberSent(record);

  assert.deepEqual(await sent.findSent(hash), record);
  assert.deepEqual(await sent.findSent(`0X${hash.slice(2).toUpperCase()}`), record);
  assert.deepEqual(await sent.findSent(hash.toUpperCase()), record);

  // a record stored with a mixed-case hash is found by a lowercase one too
  rows.clear();
  const mixed = rec(2, { hash: `0x${'ABCDEF01'.repeat(8)}` });
  await sent.rememberSent(mixed);
  assert.deepEqual(await sent.findSent(`0x${'abcdef01'.repeat(8)}`), mixed);
});

test('an unknown hash, or an empty store, answers null', async () => {
  assert.equal(await sent.findSent(hashFor(9)), null);
  await sent.rememberSent(rec(1));
  assert.equal(await sent.findSent(hashFor(9)), null);
  assert.deepEqual(await sent.findSent(hashFor(1)), rec(1));
});

test('remembering the same hash twice keeps one entry with the newest data', async () => {
  await sent.rememberSent(rec(1));
  await sent.rememberSent(rec(2));
  await sent.rememberSent(rec(1, { hash: hashFor(1).toUpperCase().replace('0X', '0x') as `0x${string}`, nonce: 77, value: '0x2a' }));

  const list = stored();
  assert.equal(list.length, 2);
  assert.equal(list[0].nonce, 77, 'the newest write is first');
  assert.equal(list[0].value, '0x2a');
  assert.equal(list[1].hash, hashFor(2));
  const found = await sent.findSent(hashFor(1));
  assert.equal(found?.nonce, 77);
  assert.equal(found?.value, '0x2a');
});

test('the store keeps the newest 100 records and drops the oldest', async () => {
  for (let i = 0; i <= 100; i++) await sent.rememberSent(rec(i));

  const list = stored();
  assert.equal(list.length, 100);
  assert.equal(list[0].hash, hashFor(100), 'newest first');
  assert.equal(list[99].hash, hashFor(1));
  assert.equal(await sent.findSent(hashFor(0)), null, 'the oldest is gone');
  assert.deepEqual(await sent.findSent(hashFor(1)), rec(1), 'the next oldest is kept');
  assert.deepEqual(await sent.findSent(hashFor(100)), rec(100));
});

test('a record that is remembered again moves to the front and is not duplicated at the cap', async () => {
  for (let i = 0; i < 100; i++) await sent.rememberSent(rec(i));
  assert.equal(stored().length, 100);
  await sent.rememberSent(rec(0, { nonce: 500 }));

  const list = stored();
  assert.equal(list.length, 100, 'a repeat does not push a different record out');
  assert.equal(list[0].hash, hashFor(0));
  assert.equal(list[0].nonce, 500);
  assert.deepEqual(await sent.findSent(hashFor(99)), rec(99));
});

test('stored data that is not an array is treated as empty', async () => {
  for (const raw of ['{"hash":"0x1"}', 'null', '"text"', '42', 'not json at all', '[', '']) {
    rows.set(KEY, raw);
    assert.equal(await sent.findSent(hashFor(1)), null, `find on ${JSON.stringify(raw)}`);

    // and the next write starts a clean list instead of failing or keeping the junk
    await sent.rememberSent(rec(1));
    assert.deepEqual(stored(), [rec(1)], `remember over ${JSON.stringify(raw)}`);
    assert.deepEqual(await sent.findSent(hashFor(1)), rec(1));
  }
});
