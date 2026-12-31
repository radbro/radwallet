import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  decodeFunctionData, encodeAbiParameters, encodeFunctionResult, erc20Abi, multicall3Abi, pad, toHex,
} from 'viem';
import { agreedAnswer, NoAgreement } from '../src/agree.js';
import { readApprovalUnits, resolveEns } from '../src/tokens.js';
import { TOKENS } from '../src/chains.js';
import { amountOf, spotPricesInEth, valueWithPrices } from '../src/price.js';
import { planSwap } from '../src/swapany.js';

// What one node says is not a fact. Each case here is a node that lies.

const A = 'https://a.example/x';
const B = 'https://b.example/x';
const C = 'https://c.example/x';
const TOKEN = '0x2222222222222222222222222222222222222222';
const OWNER = '0x1000000000000000000000000000000000000001';

const say = (answers: Record<string, unknown>) => async (e: string) => {
  const v = answers[e];
  if (v instanceof Error) throw v;
  return v;
};

test('agreement: two hosts decide, one liar does not, and two urls of one host are one voice', async () => {
  const down = new Error('down');
  assert.deepEqual((await agreedAnswer([A, B, C], say({ [A]: 'bad', [B]: 'ok', [C]: 'ok' }), String)).value, 'ok');
  await assert.rejects(agreedAnswer([A, B], say({ [A]: 'bad', [B]: 'ok' }), String), /do not agree/);
  await assert.rejects(agreedAnswer([A, B], say({ [A]: 'bad', [B]: down }), String), /only one of your nodes answered/);
  await assert.rejects(agreedAnswer([A, B], say({ [A]: down, [B]: down }), String), NoAgreement);
  await assert.rejects(agreedAnswer([], say({}), String), /no RPC endpoint/);
  await assert.rejects(agreedAnswer([A, 'https://a.example/y', B], say({
    [A]: 'bad', 'https://a.example/y': 'bad', [B]: 'ok',
  }), String), /do not agree/);
  // a host that does not offer the call has no say, and one that is down still does
  const refuses = Object.assign(new Error('x'), { cause: { code: -32601 } });
  assert.equal((await agreedAnswer([A, B], say({ [A]: 'ok', [B]: refuses }), String)).nodes, 1);
  await assert.rejects(agreedAnswer([A, B, C], say({ [A]: 'ok', [B]: refuses, [C]: down }), String), /only one/);
  await assert.rejects(agreedAnswer([A, B, C], say({ [A]: 'ok', [B]: refuses, [C]: 'bad' }), String), /do not agree/);
  let asked = 0;
  const flaky = async (e: string) => { if (e === B && asked++ === 0) throw down; return 'ok'; };
  assert.equal((await agreedAnswer([A, B], flaky, String)).nodes, 2, 'one failure is asked again');
  const alone = await agreedAnswer([A], say({ [A]: 'ok' }), String);
  assert.deepEqual([alone.value, alone.nodes], ['ok', 1]);
});

type Answer = (call: { to: string; data: `0x${string}` }) => `0x${string}` | null | { code: number; message: string };

/** a node that answers eth_call from `answer` (null reverts), through multicall3 or directly */
async function withNode<T>(answer: Answer, run: (url: string) => Promise<T>): Promise<T> {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    const reply = (r: object) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id, ...r })); };
    if (method === 'eth_getLogs') return reply({ result: [] });
    if (method === 'eth_blockNumber') return reply({ result: '0x1' });
    const call = params[0];
    if (call.data?.startsWith('0x82ad56cb')) {
      const calls = decodeFunctionData({ abi: multicall3Abi, data: call.data }).args[0] as readonly { target: string; callData: `0x${string}` }[];
      return reply({ result: encodeFunctionResult({
        abi: multicall3Abi, functionName: 'aggregate3',
        result: calls.map((c) => {
          const out = answer({ to: c.target, data: c.callData });
          return { success: typeof out === 'string', returnData: typeof out === 'string' ? out : '0x' as const };
        }),
      }) });
    }
    const out = answer(call);
    return reply(typeof out === 'string' ? { result: out } : { error: out ?? { code: 3, message: 'execution reverted' } });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
const other = (url: string) => url.replace('127.0.0.1', 'localhost');

const token = (o: { decimals?: number | null; nft?: boolean; balance?: bigint }): Answer => ({ data }) => {
  if (data.startsWith('0x313ce567')) return o.decimals == null ? null : pad(toHex(o.decimals));
  if (data.startsWith('0x01ffc9a7')) return o.nft === undefined ? null : pad(o.nft ? '0x1' : '0x0');
  if (data.startsWith('0x70a08231')) return pad(toHex(o.balance ?? 0n));
  return null;
};

test('token units: a wrong decimals answer is refused, and a listed token never asks', async () => {
  await withNode(token({ decimals: 18 }), async (liar) => withNode(token({ decimals: 6, balance: 7n }), async (honest) => {
    await assert.rejects(readApprovalUnits([liar, other(honest)], 1, TOKEN, OWNER), /do not agree/);
    const usdc = TOKENS[1].find((t) => t.symbol === 'USDC')!;
    const listed = await readApprovalUnits([liar], 1, usdc.address, OWNER);
    assert.deepEqual([listed.decimals, listed.nodes], [6, 'list']);
    const one = await readApprovalUnits([honest], 1, TOKEN, OWNER);
    assert.deepEqual(one, { decimals: 6, nft: false, nodes: 1, balance: 7n });
  }));
  // the balance only feeds a warning, so the lowest one is used
  await withNode(token({ decimals: 6, balance: 10n ** 20n }), async (a) => withNode(token({ decimals: 6, balance: 3n }), async (b) => {
    assert.deepEqual(await readApprovalUnits([a, other(b)], 1, TOKEN, OWNER), { decimals: 6, nft: false, nodes: 2, balance: 3n });
  }));
  await withNode(token({ decimals: 200 }), async (a) => assert.equal((await readApprovalUnits([a], 1, TOKEN, OWNER)).decimals, null));
  await withNode(token({ nft: true }), async (a) => {
    const nft = await readApprovalUnits([a], 1, TOKEN, OWNER);
    assert.deepEqual([nft.nft, nft.decimals], [true, null]);
  });
});

test('token units: a throttled node has no vote, and an old token that halts still answers', async () => {
  const throttled = () => ({ code: 15, message: 'You reached Public endpoint rate limit' });
  await withNode(throttled, async (a) => withNode(throttled, async (b) => {
    await assert.rejects(readApprovalUnits([a, other(b)], 1, TOKEN, OWNER), /no node answered/);
  }));
  for (const message of ['InvalidFEOpcode', 'invalid opcode: INVALID', 'InvalidJump']) {
    const old: Answer = (c) => (c.data.startsWith('0x01ffc9a7') ? { code: -32003, message } : token({ decimals: 18 })(c));
    await withNode(old, async (a) => assert.equal((await readApprovalUnits([a], 1, TOKEN, OWNER)).decimals, 18, message));
  }
});

test('token units: a token that also claims to be an NFT is a token', async () => {
  await withNode(token({ decimals: 18, nft: true }), async (a) => {
    const both = await readApprovalUnits([a], 1, TOKEN, OWNER);
    assert.deepEqual([both.decimals, both.nft], [18, false]);
  });
  await withNode(token({ decimals: 0, nft: true }), async (a) => {
    const nft = await readApprovalUnits([a], 1, TOKEN, OWNER);
    assert.deepEqual([nft.decimals, nft.nft], [null, true], 'some collections answer 0 decimals');
  });
});

test('ENS: one node cannot say where a name points', async () => {
  const points = (address: string): Answer => () => encodeAbiParameters(
    [{ type: 'bytes' }, { type: 'address' }], [pad(address as `0x${string}`), OWNER],
  );
  await withNode(points(TOKEN), async (liar) => withNode(points(OWNER), async (honest) => {
    await assert.rejects(resolveEns([liar, other(honest)], 'bro.eth'), /do not agree/);
    assert.deepEqual(await resolveEns([honest, other(honest)], 'bro.eth'), { address: OWNER, nodes: 2 });
    assert.equal((await resolveEns([honest], 'bro.eth')).nodes, 1);
  }));
});

test('value: a balance shown as <0.0001 is worth what it is, not 0.0001', () => {
  const prices = new Map([[TOKEN, { ethPerToken: '30', feeTier: 500, quotedFor: '1' }]]);
  const dust = { symbol: 'X', address: TOKEN as `0x${string}`, amount: '<0.0001', decimals: 8 };
  assert.equal(valueWithPrices(1, [{ ...dust, raw: 1n }], prices)[0].ethValue, 30e-8);
  assert.equal(amountOf(dust), 0, 'without the exact balance, dust counts as nothing');
});

test('price: a pool that holds only dust does not set one', async () => {
  const quoter = (cap: bigint): Answer => ({ data }) => {
    if (!data.startsWith('0xc6a5026a')) return null;
    const amountIn = BigInt(`0x${data.slice(10 + 128, 10 + 192)}`);
    const out = amountIn / 1000n;
    return encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint160' }, { type: 'uint32' }, { type: 'uint256' }], [out > cap ? cap : out, 0n, 0, 0n],
    );
  };
  const ask = (url: string) => spotPricesInEth(url, 1, [{ address: TOKEN, decimals: 18 }], { throwOnRpcError: true });
  await withNode(quoter(10n ** 15n), async (url) => assert.equal((await ask(url)).size, 0));
  await withNode(quoter(10n ** 20n), async (url) => assert.equal((await ask(url)).get(TOKEN)?.ethPerToken, '0.001'));
});

test('swap: USDT with an open limit is set to 0 before the new limit', async () => {
  const usdt = TOKENS[1].find((t) => t.symbol === 'USDT')!;
  const usdc = TOKENS[1].find((t) => t.symbol === 'USDC')!;
  const quote = {
    protocol: 'v3', amountOut: 100n, minOut: 90n, feeTier: 500, fees: [500], hops: [usdt.address, usdc.address],
  } as never;
  const plan = (url: string, from: typeof usdt, to: typeof usdt) => planSwap(url, 1, OWNER, from, to, 50n, quote, 1n);
  const limits = (p: Awaited<ReturnType<typeof plan>>) => p.approvals.map((a) => decodeFunctionData({ abi: erc20Abi, data: a.tx.data! }).args![1]);
  await withNode(() => pad('0x5'), async (url) => {
    const p = await plan(url, usdt, usdc);
    assert.deepEqual(limits(p), [0n, 50n]);
    assert.equal(p.approvals[0].reset, true);
    assert.deepEqual(limits(await plan(url, usdc, usdt)), [50n], 'other tokens take the new limit directly');
  });
  await withNode(() => pad('0x0'), async (url) => assert.deepEqual(limits(await plan(url, usdt, usdc)), [50n]));
});
