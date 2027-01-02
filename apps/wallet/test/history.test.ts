import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SentTx } from '@radwallet/core';
import { activityGroups, activityRows } from '../src/activity-groups.js';
import { listHistory, recordTx, settleBroadcast, updateStatus, observeReplacement, receiptStatus, type HistoryEntry } from '../src/history.js';
import { rememberSent } from '../src/sent.js';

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

const signed: SentTx = {
  hash, chainId: 1, from: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', nonce: 7,
  to: '0x1111111111111111111111111111111111111111', value: '0x01', gas: '0x5208',
  maxFeePerGas: '0x10', maxPriorityFeePerGas: '0x1',
};
const row: HistoryEntry = { hash, ts: 10, chainId: 1, kind: 'send', status: 'replaced' };
const speed: HistoryEntry = { ...row, hash: other, ts: 20, status: 'pending', replacement: 'speed-up' };
const expedited: SentTx = { ...signed, hash: other as SentTx['hash'], from: signed.from.toUpperCase().replace('0X', '0x') as SentTx['from'] };

test('Activity matches a nonce only for the same local sender and chain, preserving independent older and stealth rows', () => {
  const groups = (txs: SentTx[], original = row, newer = speed) => activityGroups(activityRows([newer, original], txs));
  const related = groups([signed, expedited]);
  assert.equal(related.length, 1);
  assert.deepEqual(related[0].rows.map(r => r.hash), [other, hash]);
  assert.equal(related[0].winner, undefined);
  assert.equal(related[0].pending?.hash, other);
  assert.equal(groups([signed]).length, 2);
  assert.equal(groups([signed, { ...expedited, nonce: 8 }]).length, 2);
  assert.equal(groups([signed, { ...expedited, nonce: NaN }]).length, 2);
  assert.equal(groups([signed, { ...expedited, from: signed.to! }]).length, 2);
  assert.equal(groups([signed, { ...expedited, chainId: 2 }], row, { ...speed, chainId: 2 }).length, 2);
  assert.equal(groups([signed, expedited], { ...row, kind: 'stealth' }).length, 2);
  assert.equal(groups([signed, expedited], { ...row, status: 'demo' }).length, 2);
});

test('a receipt decides which transaction was mined, even when a cancellation loses or reverts', () => {
  const result = (newer: HistoryEntry, original = row) => activityGroups(activityRows([newer, original], [signed, expedited]))[0];
  const cancel = { ...speed, replacement: 'cancel' } as const;
  const confirmed = { ...row, status: 'confirmed', receiptAt: 123 } as const;
  assert.equal(result({ ...cancel, status: 'replaced' }, confirmed).winner?.hash, hash);
  assert.equal(result({ ...cancel, status: 'failed', receiptAt: 124 }).winner?.status, 'failed');
  assert.equal(result({ ...cancel, status: 'confirmed', receiptAt: 124 }).winner?.replacement, 'cancel');
  assert.equal(result({ ...speed, status: 'confirmed' }).conflict, true, 'legacy status without exact receipt evidence');
  const conflicting = result({ ...speed, status: 'confirmed', receiptAt: 123 }, confirmed);
  assert.equal(conflicting.winner, undefined);
  assert.equal(conflicting.conflict, true);
});

test('a replacement receipt can never confirm or fail the original hash', () => {
  assert.equal(receiptStatus(hash, { transactionHash: other, status: 'success' }), 'unavailable');
  assert.equal(receiptStatus(hash, { transactionHash: other, status: 'reverted' }), 'unavailable');
  assert.equal(receiptStatus(hash, { transactionHash: hash, status: 'unknown' }), 'unavailable');
  assert.equal(receiptStatus(hash, { transactionHash: hash.toUpperCase(), status: 'success' }), 'confirmed');
  assert.equal(receiptStatus(hash, { transactionHash: hash, status: 'reverted' }), 'failed');
});

test('a replacement observed by the watcher is separate evidence and cannot settle the original', async () => {
  const disk = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => { disk.set(k, v); },
  } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  await recordTx({ hash, chainId: 1, kind: 'send' });
  await rememberSent(signed);
  const blockHash = '0x' + 'ef'.repeat(32);
  const transaction = { ...expedited, blockHash, blockNumber: 42n };
  const receipt = { transactionHash: other, from: signed.from, blockHash, blockNumber: 42n, status: 'success' };
  const observe = (tx = transaction, r = receipt) => observeReplacement(1, hash, {
    replacedTransaction: signed, transaction: tx, transactionReceipt: r,
  } as unknown as Parameters<typeof observeReplacement>[2]);
  await observe({ ...transaction, from: signed.to! });
  await observe({ ...transaction, nonce: 6 });
  await observe({ ...transaction, chainId: 8453 });
  await observe(transaction, { ...receipt, transactionHash: hash });
  await observe(transaction, { ...receipt, blockNumber: 43n });
  assert.equal((await listHistory())[0].observedReplacement, undefined);
  await observe();
  const [original] = await listHistory();
  assert.equal(original.status, 'pending');
  assert.equal(original.observedReplacement?.hash, other);
  assert.equal(original.observedReplacement?.status, 'confirmed');
  await updateStatus(hash, 'failed');
  await observe();
  const [final] = await listHistory();
  assert.equal(final.observedReplacement, undefined);
  assert.equal(final.status, 'failed');
  assert.ok(final.receiptAt);
});
