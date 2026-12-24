import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANNOUNCER_DEPLOY_BLOCK } from '@radwallet/core';

const disk = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { value: {
  getItem: (k: string) => disk.get(k) ?? null,
  setItem: (k: string, v: string) => { disk.set(k, v); },
  removeItem: (k: string) => { disk.delete(k); },
} });
const { mergeRanges, unreadRanges, scanForStealth } = await import('../src/stealthflow.js');
const { session } = await import('../src/session.js');

const r = (a: number, b: number) => ({ fromBlock: BigInt(a), toBlock: BigInt(b) });

test('scan ranges: joined when they touch, and the gaps come newest first', () => {
  assert.deepEqual(mergeRanges([r(10, 20), r(0, 4), r(5, 9), r(30, 40)]), [r(0, 20), r(30, 40)]);
  assert.deepEqual(unreadRanges([r(10, 20), r(30, 40)], 0n, 50n), [r(41, 50), r(21, 29), r(0, 9)]);
  assert.deepEqual(unreadRanges([r(0, 60)], 0n, 50n), []);
  assert.deepEqual(unreadRanges([], 5n, 9n), [r(5, 9)]);
});

const HEAD = ANNOUNCER_DEPLOY_BLOCK + 500_000n;
function node(t: { mock: { method: typeof import('node:test').mock.method } }) {
  t.mock.method(globalThis, 'fetch', async (_u: unknown, init: { body: string }) => {
    const q = JSON.parse(init.body);
    const one = (x: { id: number; method: string }) => ({
      jsonrpc: '2.0', id: x.id, result: x.method === 'eth_blockNumber' ? `0x${HEAD.toString(16)}` : '0xde0b6b3a7640000',
    });
    return new Response(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)), { headers: { 'content-type': 'application/json' } });
  });
}
const scan = (meta: string) => scanForStealth({
  index: 0, meta, endpoints: ['https://node.test'], onProgress: () => {}, stopped: () => false,
});
const paid = { stealthAddress: '0x1111111111111111111111111111111111111111', ephemeralPubKey: '0x02', blockNumber: '1' } as const;

test('scan: stops when nodes refuse history, names what is unread, keeps what it found', async (t) => {
  node(t);
  const edge = HEAD - 9_999n;
  let calls = 0;
  t.mock.method(session, 'scanStealth', async (_i: number, _e: string[], from: string, to: string) => {
    calls++;
    return BigInt(from) >= edge
      ? { payments: [paid], read: [[from, to]], failed: [] }
      : { payments: [], read: [], failed: [{ from, to, error: 'archive refused' }] };
  });
  const out = await scan('st:eth:0xa');
  assert.equal(out.payments.length, 1);
  assert.equal(out.payments[0].balanceEth, '1');
  assert.deepEqual(out.unread, [{ fromBlock: ANNOUNCER_DEPLOY_BLOCK, toBlock: edge - 1n }]);
  assert.equal(out.reason, 'archive refused');
  assert.equal(calls, 4, 'one stretch read, then three refusals');
});

test('scan: a second run reads only what the first did not', async (t) => {
  node(t);
  const asked: Array<[bigint, bigint]> = [];
  t.mock.method(session, 'scanStealth', async (_i: number, _e: string[], from: string, to: string) => {
    asked.push([BigInt(from), BigInt(to)]);
    return { payments: [], read: [[from, to]], failed: [] };
  });
  const first = await scan('st:eth:0xb');
  assert.deepEqual(first.unread, []);
  asked.length = 0;
  await scan('st:eth:0xb');
  assert.deepEqual(asked, [[HEAD - 63n, HEAD]], 'only the blocks that could still be replaced');
});
