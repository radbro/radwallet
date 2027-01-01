import assert from 'node:assert/strict';
import test from 'node:test';
import { nonceOutcome } from '../src/outcome.js';

const tx = { from: '0x1000000000000000000000000000000000000001', nonce: 5, hash: `0x${'ab'.repeat(32)}` } as const;
interface Node { fail?: 'latest' | 'tx' | 'receipt'; latest?: number; final?: number | 'refused'; tx?: unknown; receipt?: unknown; time?: number }
const GONE: Node = { latest: 6, final: 6, tx: null, receipt: null };

/** one host per entry; an Error entry is a host that is down */
function nodes(t: { mock: { method: typeof import('node:test').mock.method } }, list: Array<Node | Error>): string[] {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init: { body: string }) => {
    const node = list[Number(new URL(String(url instanceof Request ? url.url : url)).host.split('.')[0].slice(1))];
    if (node instanceof Error) throw node;
    const { id, method, params } = JSON.parse(init.body);
    if ((node.fail === 'latest' && method === 'eth_getTransactionCount' && params[1] === 'latest')
      || (node.fail === 'tx' && method === 'eth_getTransactionByHash')
      || (node.fail === 'receipt' && method === 'eth_getTransactionReceipt')) throw new Error('unavailable');
    const count = params[1] === 'finalized' ? node.final : node.latest;
    const body = method === 'eth_getBlockByNumber' ? { result: { number: '0x1', timestamp: `0x${(node.time ?? 1).toString(16)}`, transactions: [] } }
      : method === 'eth_getTransactionCount'
      ? count === 'refused' ? { error: { code: -32000, message: 'historical state is not available' } } : { result: `0x${count!.toString(16)}` }
      : { result: method === 'eth_getTransactionByHash' ? node.tx : node.receipt };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, ...body }), { headers: { 'content-type': 'application/json' } });
  });
  return list.map((_, i) => `https://n${i}.example`);
}
const ask = async (t: Parameters<typeof nodes>[0], list: Array<Node | Error>) => (await nonceOutcome(nodes(t, list), 1, tx)).state;

test('a used nonce settles a transaction only when it is final and two hosts miss the transaction', async (t) => {
  assert.equal(await ask(t, [GONE, GONE]), 'replaced');
  assert.equal(await ask(t, [{ ...GONE, final: 5 }, { ...GONE, final: 5 }]), 'waiting');
  assert.equal(await ask(t, [{ ...GONE, final: 'refused' }, { ...GONE, final: 'refused' }]), 'unproven');
  assert.equal(await ask(t, [GONE, { ...GONE, final: 'refused' }]), 'replaced');
  assert.equal(await ask(t, [{ ...GONE, latest: 5, final: 5 }, { ...GONE, latest: 5, final: 5 }]), 'open');
});

test('a transaction that a node still knows is never replaced, with or without its receipt', async (t) => {
  // measured: two default Ethereum nodes had dropped the receipt and kept the transaction
  const noReceipt = { ...GONE, tx: { hash: tx.hash, blockNumber: '0x1' } };
  assert.equal(await ask(t, [noReceipt, noReceipt]), 'open');
  const noTx = { ...GONE, receipt: { transactionHash: tx.hash } };
  assert.equal(await ask(t, [noTx, noTx]), 'open');
});

test('one node alone cannot settle it', async (t) => {
  await assert.rejects(ask(t, [GONE, new Error('down')]), /do not settle/);
  // an empty reply is not "I do not have it"
  await assert.rejects(ask(t, [GONE, { ...GONE, tx: undefined }]), /do not settle/);
  const [a] = nodes(t, [GONE]);
  await assert.doesNotReject(nonceOutcome([a], 1, tx), 'a pool with one host has nobody else to ask');
  assert.equal((await nonceOutcome([a, `${a}/second-url`], 1, tx)).state, 'replaced', 'two URLs of one host are one host');
  const [up, down] = nodes(t, [GONE, new Error('down')]);
  await assert.rejects(nonceOutcome([up, `${up}/second-url`, down], 1, tx), /do not settle/, 'and have one voice');
});

test('one host that has the transaction settles it against all the others', async (t) => {
  const has = { ...GONE, tx: { hash: tx.hash } };
  for (const pool of [[GONE, GONE, has], [has, GONE, GONE], [GONE, has]]) assert.equal(await ask(t, pool), 'open');
});

test('one host that does not call the nonce final is reason enough to wait', async (t) => {
  assert.equal(await ask(t, [GONE, { ...GONE, final: 5 }]), 'waiting');
  // a host that lags behind has not seen the nonce used, and says nothing about the transaction
  assert.equal(await ask(t, [GONE, GONE, { ...GONE, latest: 5 }]), 'replaced');
  await assert.rejects(ask(t, [GONE, { ...GONE, latest: 5 }]), /do not settle/);
});

test('without finalized state it answers with the chain times', async (t) => {
  const node = { ...GONE, final: 'refused' as const };
  assert.deepEqual(await nonceOutcome(nodes(t, [{ ...node, time: 90 }, { ...node, time: 80 }]), 1, tx), { state: 'unproven', earliest: 80_000, latest: 90_000 });
});

test('a known hash blocks replacement even when the same host loses another read', async (t) => {
  const found = { hash: tx.hash };
  for (const partial of [
    { ...GONE, fail: 'tx', receipt: found },
    { ...GONE, fail: 'receipt', tx: found },
    { ...GONE, fail: 'latest', tx: found },
    { ...GONE, receipt: false, tx: found },
  ] as const) assert.equal(await ask(t, [GONE, GONE, partial]), 'open');
});

test('a partial response cannot count as a second host that missed the hash', async (t) => {
  for (const fail of ['tx', 'receipt', 'latest'] as const) {
    await assert.rejects(ask(t, [GONE, { ...GONE, fail }]), /do not settle/);
  }
});

test('a host that sees a nonfinal nonce can delay settlement even when one lookup fails', async (t) => {
  for (const fail of ['tx', 'receipt'] as const) {
    const partial = { ...GONE, final: 5, fail };
    assert.equal(await ask(t, [GONE, GONE, partial]), 'waiting');
    await assert.rejects(ask(t, [GONE, partial]), /do not settle/);
  }
});
