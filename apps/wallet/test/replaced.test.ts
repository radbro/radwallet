import assert from 'node:assert/strict';
import test from 'node:test';

const disk = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => disk.get(k) ?? null,
  setItem: (k: string, v: string) => { disk.set(k, v); },
  removeItem: (k: string) => { disk.delete(k); },
} });
const { checkReplaced, removeReplacedStealth, stealthReplaced, PROOF_MS, MAX_AGE_MS } = await import('../src/replaced.js');
const { listHistory, recordTx, updateStatus } = await import('../src/history.js');
const { rememberSent } = await import('../src/sent.js');
const { savePendingStealthSend, listPendingStealthSends } = await import('../src/session.js');
type Stealth = Parameters<typeof savePendingStealthSend>[0];

const from = '0x1000000000000000000000000000000000000001' as const;
const hash = `0x${'ab'.repeat(32)}` as const;
const pool = ['https://a.example', 'https://b.example'];
let node: { latest: number; final: number | null; tx: unknown; time?: number; timeB?: number };
let calls = 0;

test.beforeEach((t) => {
  disk.clear();
  node = { latest: 6, final: 6, tx: null };
  calls = 0;
  (t as unknown as { mock: typeof import('node:test').mock }).mock.method(globalThis, 'fetch', async (u: unknown, init: { body: string }) => {
    calls++;
    const { id, method, params } = JSON.parse(init.body);
    const count = params[1] === 'finalized' ? node.final : node.latest;
    const body = method === 'eth_getBlockByNumber' ? { result: { number: '0x1', timestamp: `0x${((String(u instanceof Request ? u.url : u).includes('b.example') ? node.timeB : undefined) ?? node.time!).toString(16)}`, transactions: [] } }
      : method !== 'eth_getTransactionCount' ? { result: method === 'eth_getTransactionByHash' ? node.tx : null }
      : count === null ? { error: { code: -32000, message: 'historical state is not available' } } : { result: `0x${count.toString(16)}` };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, ...body }), { headers: { 'content-type': 'application/json' } });
  });
});

async function pendingRow() {
  await rememberSent({ hash, chainId: 1, from, nonce: 5, value: '0x1', gas: '0x5208', maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' });
  await recordTx({ hash, chainId: 1, kind: 'send' });
  return (await listHistory())[0];
}
const status = async () => (await listHistory())[0].status;

test('a final used nonce settles the row, and a late confirmation still wins', async () => {
  const row = await pendingRow();
  assert.equal(await checkReplaced(row, pool), 'replaced');
  assert.equal(await status(), 'replaced');
  await updateStatus(hash, 'confirmed');
  assert.equal(await checkReplaced(row, pool), 'confirmed', 'a screen that read the row earlier learns what is stored');
  node.tx = { hash };
  assert.equal(await checkReplaced(row, pool), 'confirmed');
  assert.equal(await status(), 'confirmed', 'a settled row is never rewritten');
});

test('a node that finds the transaction again puts the row back to pending', async () => {
  const row = await pendingRow();
  await checkReplaced(row, pool);
  node.tx = { hash };
  assert.equal(await checkReplaced(row, pool), 'pending');
  assert.equal(await status(), 'pending');
  assert.equal((await listHistory())[0].usedSince, undefined);
});

test('without finalized state it takes two looks, half an hour apart by the chain and not by this device', async () => {
  const t0 = 1_800_000_000;
  node = { latest: 6, final: null, tx: null, time: t0 };
  const row = await pendingRow();
  assert.equal(await checkReplaced(row, pool), 'waiting');
  assert.equal(await checkReplaced(row, pool, Date.now() + 2 * PROOF_MS), 'waiting', 'a clock that jumped proves nothing');
  node.time = t0 - 1 + PROOF_MS / 1000;
  assert.equal(await checkReplaced(row, pool), 'waiting');
  assert.equal(await status(), 'pending');
  node.time += 1;
  assert.equal(await checkReplaced(row, pool), 'replaced');
});

test('one host with a wrong block time cannot shorten the wait', async () => {
  const t0 = 1_800_000_000;
  node = { latest: 6, final: null, tx: null, time: t0, timeB: 1 };
  const row = await pendingRow();
  assert.equal(await checkReplaced(row, pool), 'waiting');
  node = { ...node, time: t0 + 1, timeB: t0 + 1 };
  assert.equal(await checkReplaced(row, pool), 'waiting', 'an old time at the first look');
  node.timeB = t0 + 10 * PROOF_MS;
  assert.equal(await checkReplaced(row, pool), 'waiting', 'a future time at the second look');
  // a future time at the FIRST look would hold the row for ever, so it is corrected
  disk.set('history', JSON.stringify([{ ...row, usedSince: (t0 + 9_999_999) * 1000 }]));
  node = { ...node, time: t0 + 1, timeB: t0 + 1 };
  await checkReplaced(row, pool);
  assert.equal((await listHistory())[0].usedSince, (t0 + 1) * 1000);
});

test('nodes that fail leave the stored status as it is', async () => {
  const row = await pendingRow();
  const good = node;
  node = { ...good, tx: undefined };
  assert.equal(await checkReplaced(row, pool), 'pending');
  node = good;
  await checkReplaced(row, pool);
  node = { ...good, tx: undefined };
  assert.equal(await checkReplaced(row, pool), 'replaced', 'even when the screen still holds it as pending');
});

test('a record for another network says nothing about this row', async () => {
  const row = await pendingRow();
  disk.set('sentTxs', disk.get('sentTxs')!.replace('"chainId":1', '"chainId":8453'));
  assert.equal(await checkReplaced(row, pool), 'pending');
  assert.equal(calls, 0);
});

test('a nonce that is used but not final never settles by waiting', async () => {
  node.final = 5;
  const row = await pendingRow();
  assert.equal(await checkReplaced(row, pool, row.ts), 'waiting');
  assert.equal(await checkReplaced(row, pool, row.ts + 2 * PROOF_MS), 'waiting');
  assert.equal((await listHistory())[0].usedSince, undefined);
});

test('an old row is explained and not settled, and a row without a record asks nobody', async () => {
  const row = await pendingRow();
  assert.equal(await checkReplaced(row, pool, row.ts + MAX_AGE_MS + 1), 'old');
  assert.equal(await status(), 'pending');
  disk.delete('sentTxs');
  calls = 0;
  assert.equal(await checkReplaced(row, pool), 'pending');
  assert.equal(calls, 0);
});

const stealth = (over: Partial<Stealth>): Stealth => ({
  id: 's', from, amountEth: '1', createdAt: Date.now(), status: 'transfer_sent',
  plan: { from, announce: { nonce: 4 }, transfer: { nonce: 5 } }, ...over,
} as unknown as Stealth);

test('a stealth transfer settles by the nonce in its plan, and its send is dead', async () => {
  const send = stealth({ announceHash: `0x${'77'.repeat(32)}`, transferHash: hash });
  await savePendingStealthSend(send);
  await recordTx({ hash, chainId: 1, kind: 'stealth' });
  assert.equal(await stealthReplaced(send, pool, send.createdAt + MAX_AGE_MS + 1), null, 'too old to judge');
  assert.equal(await checkReplaced((await listHistory())[0], pool), 'replaced');
  assert.equal(await stealthReplaced(send, pool), hash);
  node.final = 5;
  assert.equal(await stealthReplaced(send, pool), null, 'not final yet');
  node = { latest: 5, final: 5, tx: null };
  assert.equal(await stealthReplaced(send, pool), null, 'its nonce is still free');
});

test('a stealth send dies with its announcement, also when only the doubt is known', async () => {
  assert.equal(await stealthReplaced(stealth({ announceHash: hash }), pool), hash);
  assert.equal(await stealthReplaced(stealth({ announceDoubt: hash }), pool), hash);
  assert.equal(await stealthReplaced(stealth({}), pool), null);
  node.tx = { hash };
  assert.equal(await stealthReplaced(stealth({ announceHash: hash }), pool), null);
  assert.deepEqual(await listPendingStealthSends(), []);
});

test('removing a dead stealth send settles its row first, because its plan was the record', async () => {
  const send = stealth({ transferHash: hash });
  await savePendingStealthSend(send);
  await recordTx({ hash, chainId: 1, kind: 'stealth' });
  node.tx = { hash };
  assert.equal(await removeReplacedStealth(send, pool), false, 'a node that was down knows it after all');
  assert.equal((await listPendingStealthSends()).length, 1);
  assert.equal(await status(), 'pending');
  node.tx = null;
  assert.equal(await removeReplacedStealth(send, pool), true);
  assert.deepEqual(await listPendingStealthSends(), []);
  assert.equal(await status(), 'replaced');
  assert.equal(await checkReplaced((await listHistory())[0], pool), 'replaced', 'without a record it keeps what is stored');
});

test('a settled row prevents removal of a stealth send', async () => {
  const send = stealth({ transferHash: hash });
  await savePendingStealthSend(send);
  await recordTx({ hash, chainId: 1, kind: 'stealth' });
  for (const settled of ['confirmed', 'failed'] as const) {
    await updateStatus(hash, settled);
    assert.equal(await removeReplacedStealth(send, pool), false);
    assert.equal(await status(), settled);
    assert.deepEqual(await listPendingStealthSends(), [send]);
  }
});

test('an old screen cannot remove a stealth send that changed during the check', async () => {
  const send = stealth({ transferHash: hash });
  await savePendingStealthSend(send);
  await recordTx({ hash, chainId: 1, kind: 'stealth' });
  const removal = removeReplacedStealth(send, pool);
  const newer = { ...send, transferHash: `0x${'cd'.repeat(32)}` as const };
  await savePendingStealthSend(newer);
  assert.equal(await removal, false);
  assert.deepEqual(await listPendingStealthSends(), [newer]);
  assert.equal(await status(), 'pending');
});

test('a failed Activity write keeps the stealth plan', async (t) => {
  const send = stealth({ transferHash: hash });
  await savePendingStealthSend(send);
  await recordTx({ hash, chainId: 1, kind: 'stealth' });
  t.mock.method(localStorage, 'setItem', (key: string, value: string) => {
    if (key === 'history') throw new Error('disk full');
    disk.set(key, value);
  });
  t.mock.method(console, 'warn', () => {});
  assert.equal(await removeReplacedStealth(send, pool), false);
  assert.deepEqual(await listPendingStealthSends(), [send]);
  assert.equal(await status(), 'pending');
});
