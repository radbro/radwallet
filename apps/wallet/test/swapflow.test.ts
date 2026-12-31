import test from 'node:test';
import assert from 'node:assert/strict';
import { pad } from 'viem';
import type { DappTxRequest, TxPreview } from '@radwallet/core';
import { runSwapSteps, SwapStopped, type SwapIo } from '../src/swapflow.js';

const ME = '0x2Bc7ac8C41F86f4c27F06F090eC2F42e9aA4f29B' as const;
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' as const;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ok = (gasLimit: `0x${string}`): TxPreview => ({ out: [], in_: [], gasEth: '0', gasWei: 0n, gasLimit, maxFeeWei: `${gasLimit}00`, ok: true });
const paid = (n: bigint) => ({ logs: [{ address: WETH, topics: [TRANSFER, pad(WETH), pad(ME)], data: `0x${n.toString(16)}` }] });

function rig(over: Partial<SwapIo> = {}) {
  const log: string[] = [];
  const sent: DappTxRequest[] = [];
  const io: SwapIo = {
    preview: async (tx) => { log.push(`preview ${tx.data}`); return ok('0x20'); },
    send: async (tx, what) => { log.push(`send ${what}`); sent.push(tx); return `0x${what.length}`; },
    mined: async (_h, what) => { log.push(`mined ${what}`); return paid(995n * 10n ** 15n); },
    onStage: () => {},
    pause: async () => {},
    ...over,
  };
  return { io, log, sent };
}
const steps = {
  owner: ME, amountIn: '1', shown: ok('0x10'),
  wrap: { label: 'wrap', tx: { data: '0xaa' as const } },
  swap: { label: 'swap', tx: { data: '0xbb' as const } },
  unwrap: { label: 'unwrap', weth: WETH, build: (n: bigint) => ({ data: `0x${n.toString(16)}` as `0x${string}` }) },
};

test('swap steps: every step is simulated, and waits for the one before it', async () => {
  const { io, log, sent } = rig();
  await runSwapSteps(steps, io);
  const amount = `0x${(995n * 10n ** 15n).toString(16)}`;
  assert.deepEqual(log, [
    'preview 0xaa', 'send wrap', 'mined the wrap',
    'preview 0xbb', 'send swap', 'mined the swap',
    `preview ${amount}`, 'send unwrap',
  ]);
  assert.deepEqual(sent.map((t) => t.gasSeen), ['0x10', '0x20', '0x20'], 'the first is held to what the user read');
  assert.deepEqual(sent.map((t) => t.feeSeen), ['0x1000', '0x2000', '0x2000'], 'and to the largest fee');
  assert.ok(sent.every((t) => t.from === ME));
});

test('swap steps: a failed wrap means no swap, and the message says what is held', async () => {
  const { io, log } = rig({ mined: async () => { throw new Error('the wrap failed on chain.'); } });
  await assert.rejects(runSwapSteps(steps, io), (e: unknown) =>
    e instanceof SwapStopped && e.holding === '1 WETH, if the wrap confirms');
  assert.ok(!log.includes('send swap'));
});

test('swap steps: a failed simulation after the wrap stops there', async () => {
  const { io, log } = rig({
    preview: async (tx) => (tx.data === '0xbb' ? { ...ok('0x1'), ok: false, error: 'price moved' } : ok('0x1')),
  });
  await assert.rejects(runSwapSteps(steps, io), (e: unknown) =>
    e instanceof SwapStopped && e.holding === '1 WETH' && e.message === 'price moved');
  assert.ok(!log.includes('send swap'));
});

test('swap steps: a reverted swap is never followed by an unwrap', async () => {
  const { io, log } = rig({
    mined: async (_h, what) => { if (what === 'the swap') throw new Error('the swap failed on chain.'); return paid(1n); },
  });
  await assert.rejects(runSwapSteps(steps, io), SwapStopped);
  assert.ok(!log.includes('send unwrap'));
  const none = rig({ mined: async () => ({ logs: [] }) });
  await assert.rejects(runSwapSteps({ ...steps, wrap: undefined }, none.io), /paid no WETH/);
  assert.ok(!none.log.includes('send unwrap'));
});

test('swap steps: a node one block behind gets another try, the first step does not', async () => {
  let asked = 0;
  const { io, log } = rig({ preview: async (tx) => {
    if (tx.data !== '0xbb') return ok('0x1');
    return ++asked < 3 ? { ...ok('0x1'), ok: false, error: 'behind' } : ok('0x1');
  } });
  await runSwapSteps(steps, io);
  assert.equal(asked, 3);
  assert.ok(log.includes('send swap'));
  let first = 0;
  const bad = rig({ preview: async () => { first += 1; return { ...ok('0x1'), ok: false, error: 'no' }; } });
  await assert.rejects(runSwapSteps(steps, bad.io), /no/);
  assert.equal(first, 1);
});
