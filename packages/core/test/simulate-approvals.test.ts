import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { getAddress, maxUint256 } from 'viem';
import { approvalsFromLogs, netTransfers, simulateTx, type SimLog } from '../src/simulate.js';

const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const APPROVAL_FOR_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const WALLET = getAddress('0x1000000000000000000000000000000000000001');
const OTHER = getAddress('0x3000000000000000000000000000000000000003');
const TOKEN = getAddress('0x2000000000000000000000000000000000000002');
const TOKEN_B = getAddress('0x2000000000000000000000000000000000000022');
const NFT = getAddress('0x4000000000000000000000000000000000000004');
const SPENDER = getAddress('0x00000000000000000000000000000000000a77ac');
const SPENDER_B = getAddress('0x00000000000000000000000000000000000b88bd');

const word = (n: bigint): string => `0x${n.toString(16).padStart(64, '0')}`;
const topic = (a: string): string => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;

const approval = (token: string, owner: string, spender: string, value: bigint): SimLog => ({
  address: token.toLowerCase(), topics: [APPROVAL, topic(owner), topic(spender)], data: word(value),
});
const approvalForAll = (token: string, owner: string, operator: string, w: bigint): SimLog => ({
  address: token.toLowerCase(), topics: [APPROVAL_FOR_ALL, topic(owner), topic(operator)], data: word(w),
});
/** ERC-721 single-token Approval: the token id is the fourth, indexed, topic */
const nftApproval = (token: string, owner: string, approved: string, id: bigint): SimLog => ({
  address: token.toLowerCase(), topics: [APPROVAL, topic(owner), topic(approved), word(id)], data: '0x',
});

const HEAD = {
  number: '0x10', baseFeePerGas: '0x64', mixHash: word(77n), miner: OTHER.toLowerCase(), transactions: [],
};

/** a node that answers every eth_simulateV1 with the one call result it is given */
async function withNode<T>(
  call: { status: string; gasUsed?: string; logs: SimLog[]; returnData?: string },
  run: (endpoint: string) => Promise<T>,
  seen: { method: string; params: any[] }[] = [],
  replies: Record<string, unknown> = {},
): Promise<T> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const rpc = JSON.parse(body) as { id: number; method: string; params: any[] };
      seen.push(rpc);
      res.writeHead(200, { 'content-type': 'application/json' });
      const known: Record<string, unknown> = {
        eth_getBlockByNumber: HEAD, eth_maxPriorityFeePerGas: '0x5', eth_estimateGas: '0xc350',
        eth_simulateV1: [{ calls: [{ gasUsed: '0x5208', ...call }] }], ...replies,
      };
      const reply = known[rpc.method];
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...(reply === undefined
        ? { error: { code: -32601, message: 'no such method' } }
        : (reply as any)?.error ? { error: (reply as any).error } : { result: reply }) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  }
}

const simulate = (logs: SimLog[], status = '0x1') =>
  withNode({ status, logs }, (ep) => simulateTx(ep, 4663, WALLET, { from: WALLET, to: TOKEN }));

test('approvals: an unlimited ERC-20 Approval by the wallet is reported with its spender and token', async () => {
  const r = await simulate([approval(TOKEN, WALLET, SPENDER, maxUint256)]);
  assert.ok(r);
  assert.deepEqual(r.approvals, [{ kind: 'erc20', token: TOKEN, spender: SPENDER, amount: maxUint256 }]);
  assert.deepEqual(r.moves, [], 'an approval moves nothing, which is exactly why it needs its own list');
});

test('approvals: a bounded ERC-20 Approval keeps its amount', async () => {
  const r = await simulate([approval(TOKEN, WALLET, SPENDER, 5_000_000n)]);
  assert.deepEqual(r?.approvals, [{ kind: 'erc20', token: TOKEN, spender: SPENDER, amount: 5_000_000n }]);
});

test('approvals: ApprovalForAll is "everything" for a data word of 1 and of 2', async () => {
  for (const w of [1n, 2n, (1n << 255n) + 7n]) {
    const r = await simulate([approvalForAll(NFT, WALLET, SPENDER, w)]);
    assert.deepEqual(
      r?.approvals, [{ kind: 'all', token: NFT, spender: SPENDER, amount: null }],
      `a data word of ${w} is approved: the contract does not check the bool`,
    );
  }
});

test('approvals: a revoke is not a grant (zero allowance, ApprovalForAll false)', async () => {
  const r = await simulate([
    approval(TOKEN, WALLET, SPENDER, 0n),
    approvalForAll(NFT, WALLET, SPENDER, 0n),
  ]);
  assert.deepEqual(r?.approvals, []);
});

test('approvals: an Approval whose owner is another address is ignored', async () => {
  const r = await simulate([
    approval(TOKEN, OTHER, SPENDER, maxUint256),
    approvalForAll(NFT, OTHER, SPENDER, 1n),
  ]);
  assert.deepEqual(r?.approvals, []);
});

test('approvals: the owner match is case-insensitive in both directions', async () => {
  const upper = `0x${'0'.repeat(24)}${WALLET.slice(2).toUpperCase()}`;
  const log: SimLog = { address: TOKEN, topics: [APPROVAL.toUpperCase().replace('0X', '0x'), upper, topic(SPENDER)], data: word(9n) };
  const lower = await withNode({ status: '0x1', logs: [log] }, (ep) =>
    simulateTx(ep, 4663, WALLET.toLowerCase() as `0x${string}`, { from: WALLET, to: TOKEN }));
  assert.equal(lower?.approvals.length, 1);
  assert.equal(lower?.approvals[0].amount, 9n);
});

test('approvals: a 4-topic ERC-721 Approval is power over that one token', async () => {
  const r = await simulate([
    nftApproval(NFT, WALLET, SPENDER, 874n),
    nftApproval(NFT, WALLET, `0x${'0'.repeat(40)}`, 875n), // cleared, as every transfer does
    nftApproval(NFT, OTHER, SPENDER, 876n),
  ]);
  assert.deepEqual(r?.approvals, [{ kind: 'nft', token: NFT, spender: SPENDER, amount: null, tokenId: '874' }]);
});

test('approvals: duplicates collapse to the largest amount, in order of first appearance', async () => {
  const r = await simulate([
    approval(TOKEN, WALLET, SPENDER, 100n),
    approval(TOKEN_B, WALLET, SPENDER, 7n),
    approval(TOKEN, WALLET, SPENDER, 500n),
    approval(TOKEN, WALLET, SPENDER, 200n),
    approvalForAll(NFT, WALLET, SPENDER, 1n),
    approvalForAll(NFT, WALLET, SPENDER, 2n),
    approval(TOKEN, WALLET, SPENDER_B, 3n),
  ]);
  assert.deepEqual(r?.approvals, [
    { kind: 'erc20', token: TOKEN, spender: SPENDER, amount: 500n },
    { kind: 'erc20', token: TOKEN_B, spender: SPENDER, amount: 7n },
    { kind: 'all', token: NFT, spender: SPENDER, amount: null },
    { kind: 'erc20', token: TOKEN, spender: SPENDER_B, amount: 3n },
  ]);
});

test('approvals: no logs, and a reverted call, both give an empty list rather than a missing one', async () => {
  assert.deepEqual((await simulate([]))?.approvals, []);
  const reverted = await simulate([approval(TOKEN, WALLET, SPENDER, maxUint256)], '0x0');
  assert.equal(reverted?.ok, false);
  assert.deepEqual(reverted?.approvals, [], 'a call that reverts grants nothing');
});

test('approvals: transfers and approvals in one call are both reported', async () => {
  const native = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const logs: SimLog[] = [
    { address: native, topics: [TRANSFER, topic(WALLET), topic(OTHER)], data: word(10n ** 18n) },
    approval(TOKEN, WALLET, SPENDER, maxUint256),
  ];
  const r = await withNode({ status: '0x1', logs }, (ep) =>
    simulateTx(ep, 4663, WALLET, { from: WALLET, to: TOKEN }));
  assert.equal(r?.moves.length, 1);
  assert.deepEqual(r?.approvals, [{ kind: 'erc20', token: TOKEN, spender: SPENDER, amount: maxUint256 }]);
});

test('approvals: a node that cannot simulate still returns null, never an empty list', async () => {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const rpc = JSON.parse(body) as { id: number };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'method not found' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    assert.equal(await simulateTx(`http://127.0.0.1:${address.port}`, 4663, WALLET, { from: WALLET, to: TOKEN }), null);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  }
});

test('approvalsFromLogs: unrelated and malformed logs are skipped without throwing', () => {
  const logs: SimLog[] = [
    { address: TOKEN, topics: [], data: '0x' },
    { address: TOKEN, topics: [TRANSFER, topic(WALLET), topic(SPENDER)], data: word(1n) },
    { address: TOKEN, topics: [APPROVAL, topic(WALLET)], data: word(1n) }, // 2 topics
    { address: TOKEN, topics: [APPROVAL, topic(WALLET), topic(SPENDER)], data: '0x' }, // no value
    { address: TOKEN, topics: [APPROVAL, topic(WALLET), topic(SPENDER)], data: '0xzz' }, // not hex
    { address: 'not an address', topics: [APPROVAL, topic(WALLET), topic(SPENDER)], data: word(1n) },
  ];
  assert.deepEqual(approvalsFromLogs(logs, WALLET), []);
  assert.deepEqual(approvalsFromLogs([approval(TOKEN, WALLET, SPENDER, 1n)], WALLET).length, 1);
});

const SINGLE = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62';
const BATCH = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb';
const words = (...ns: bigint[]): string => `0x${ns.map((n) => word(n).slice(2)).join('')}`;
const single = (from: string, to: string, id: bigint, n: bigint): SimLog => ({
  address: NFT, topics: [SINGLE, topic(SPENDER), topic(from), topic(to)], data: words(id, n),
});

test('simulation: ERC-1155 single and batch transfers are movements', async () => {
  const batch: SimLog = {
    address: NFT, topics: [BATCH, topic(SPENDER), topic(WALLET), topic(OTHER)],
    data: words(64n, 160n, 2n, 7n, 8n, 2n, 3n, 4n),
  };
  const r = await simulate([single(WALLET, OTHER, 7n, 5n), batch, single(OTHER, WALLET, 9n, 1n), single(OTHER, SPENDER, 1n, 1n)]);
  assert.deepEqual(r?.moves.map((m) => [m.kind, m.raw, m.tokenIds, m.quantities]), [
    ['erc1155', -12n, ['7', '8'], ['8', '4']],
    ['erc1155', 1n, ['9'], ['1']],
  ]);
});

test('simulation: an NFT that leaves and one that arrives are separate rows', async () => {
  const nft = (from: string, to: string, id: bigint): SimLog => ({ address: NFT, topics: [TRANSFER, topic(from), topic(to), word(id)], data: '0x' });
  const r = await simulate([nft(WALLET, OTHER, 1n), nft(OTHER, WALLET, 2n)]);
  assert.deepEqual(r?.moves.map((m) => [m.raw, m.tokenIds]), [[-1n, ['1']], [1n, ['2']]]);
});

test('netTransfers: an old NFT that indexes nothing counts, malformed logs do not throw', () => {
  const kitty: SimLog = { address: NFT, topics: [TRANSFER], data: words(BigInt(WALLET), BigInt(OTHER), 42n) };
  assert.deepEqual([...netTransfers([kitty], WALLET).values()][0].ids, new Map([['42', -1n]]));
  assert.equal(netTransfers([
    { address: NFT, topics: [SINGLE, topic(OTHER), topic(WALLET), topic(OTHER)], data: '0x' },
    { address: NFT, topics: [BATCH, topic(OTHER), topic(WALLET), topic(OTHER)], data: '0xzz' },
    { address: NFT, topics: [TRANSFER], data: '0x' },
  ], WALLET).size, 0);
});

test('simulation: a token off the bundled list is unverified, and one with a listed name is a lookalike', async () => {
  const { TOKENS } = await import('../src/chains.js');
  const { encodeFunctionResult, erc20Abi, multicall3Abi } = await import('viem');
  const usdc = TOKENS[1].find((t) => t.symbol === 'USDC')!;
  const pay = (token: string): SimLog => ({ address: token, topics: [TRANSFER, topic(OTHER), topic(WALLET)], data: word(5_000_000n) });
  const run = (symbol: string) => {
    const text = encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: symbol });
    const metadata = encodeFunctionResult({
      abi: multicall3Abi, functionName: 'aggregate3',
      result: [text, text, word(6n) as `0x${string}`].map((returnData) => ({ success: true, returnData })),
    });
    return withNode({ status: '0x1', logs: [pay(usdc.address), pay(TOKEN)] },
      (ep) => simulateTx(ep, 1, WALLET, { from: WALLET, to: TOKEN }), [], { eth_call: metadata });
  };
  for (const [symbol, lookalike] of [['USDC', true], ['u s.d-c', true], ['ETH', true], ['JUNKCOIN', undefined]] as const) {
    const r = await run(symbol);
    const [real, fake] = [usdc.address, TOKEN].map((a) => r!.moves.find((m) => m.address!.toLowerCase() === a.toLowerCase())!);
    assert.equal(real.verified, true);
    assert.equal(fake.verified, false);
    assert.equal(fake.symbol, symbol);
    assert.equal(fake.lookalike, lookalike, symbol);
  }
});

test('simulation: it runs with real fees and block values, not the zeros a contract could look for', async () => {
  const seen: { method: string; params: any[] }[] = [];
  await withNode({ status: '0x1', logs: [] }, (ep) => simulateTx(ep, 4663, WALLET, { from: WALLET, to: TOKEN }), seen);
  const [{ blockStateCalls: [block] }] = seen.find((c) => c.method === 'eth_simulateV1')!.params;
  assert.deepEqual(block.blockOverrides, { baseFeePerGas: '0x64', prevRandao: word(77n), feeRecipient: OTHER.toLowerCase() });
  // Ethereum also has a blob base fee and a beacon root, both zero if left out
  const eth: { method: string; params: any[] }[] = [];
  await withNode({ status: '0x1', logs: [] }, (ep) => simulateTx(ep, 1, WALLET, { from: WALLET, to: TOKEN }), eth, {
    eth_getBlockByNumber: { ...HEAD, excessBlobGas: '0x0', parentBeaconBlockRoot: word(88n) }, eth_call: word(1234n),
  });
  const overrides = eth.find((c) => c.method === 'eth_simulateV1')!.params[0].blockStateCalls[0].blockOverrides;
  assert.equal(overrides.blobBaseFee, '0x4d2');
  assert.match(overrides.beaconRoot, /^0x[0-9a-f]{64}$/);
  assert.notEqual(overrides.beaconRoot, word(88n), 'a copy of the head\'s root gives the simulation away');
  assert.notEqual(BigInt(overrides.beaconRoot), 0n);
  assert.deepEqual(block.calls[0], {
    from: WALLET, to: TOKEN, maxFeePerGas: '0x7d', maxPriorityFeePerGas: '0x5', gas: '0xea60',
  });
});

test('simulation: no base fee, or no block, is a node that cannot answer', async () => {
  for (const eth_getBlockByNumber of [{ number: '0x1' }, null]) {
    assert.equal(await withNode({ status: '0x1', logs: [] },
      (ep) => simulateTx(ep, 4663, WALLET, { from: WALLET, to: TOKEN }), [], { eth_getBlockByNumber }), null);
  }
});

test('simulation: a revert found while estimating is a failed simulation, a dead method is no answer', async () => {
  const run = (error: object) => withNode({ status: '0x1', logs: [] },
    (ep) => simulateTx(ep, 4663, WALLET, { from: WALLET, to: TOKEN }), [], { eth_estimateGas: { error } });
  const reverted = await run({ code: 3, message: 'execution reverted: nope', data: '0x' });
  assert.equal(reverted?.ok, false);
  assert.equal(await run({ code: -32601, message: 'no such method' }), null);
});

test('simulation: a wallet that cannot pay is a failed simulation with that reason', async () => {
  for (const method of ['eth_estimateGas', 'eth_simulateV1']) {
    const r = await withNode({ status: '0x1', logs: [] }, (ep) => simulateTx(ep, 4663, WALLET, { from: WALLET, to: TOKEN }), [],
      { [method]: { error: { code: -38014, message: 'insufficient funds for gas * price + value: have 0 want 4' } } });
    assert.equal(r?.ok, false, method);
    assert.match(r!.reverted!, /does not hold enough/);
  }
});

const DEPOSIT = '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c';
const WITHDRAWAL = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

test('netTransfers: wrapping and unwrapping ETH moves WETH, once, and only for the real WETH', () => {
  const wrap = (kind: string, n: bigint): SimLog => ({ address: TOKEN, topics: [kind, topic(WALLET)], data: word(n) });
  const raw = (logs: SimLog[], weth?: string) => [...netTransfers(logs, WALLET, weth).values()].map((s) => s.raw);
  assert.deepEqual(raw([wrap(WITHDRAWAL, 5n)], TOKEN), [-5n]);
  assert.deepEqual(raw([wrap(DEPOSIT, 5n)], TOKEN), [5n]);
  // a deployment that also emits the ERC-20 mint or burn
  const burn: SimLog = { address: TOKEN, topics: [TRANSFER, topic(WALLET), topic(ZERO_ADDRESS)], data: word(5n) };
  assert.deepEqual(raw([burn, wrap(WITHDRAWAL, 5n)], TOKEN), [-5n]);
  assert.deepEqual(raw([wrap(WITHDRAWAL, 5n), burn, wrap(WITHDRAWAL, 5n)], TOKEN), [-10n]);
  assert.deepEqual(raw([wrap(DEPOSIT, 5n)], TOKEN_B), [], 'any other contract is not believed');
  assert.deepEqual(raw([wrap(DEPOSIT, 5n)]), []);
});

test('approvalsFromLogs: a Permit2 grant is read from Permit2 and from nobody else', () => {
  const permit2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
  const grant = (address: string, topic0: string, amount: bigint): SimLog => ({
    address, topics: [topic0, topic(WALLET), topic(TOKEN), topic(SPENDER)], data: `${word(amount)}${word(9n).slice(2)}`,
  });
  const APPROVE2 = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b';
  const PERMIT = '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec';
  assert.deepEqual(approvalsFromLogs([grant(permit2, APPROVE2, 7n), grant(permit2, PERMIT, 9n)], WALLET),
    [{ kind: 'erc20', token: TOKEN, spender: SPENDER, amount: 9n }]);
  assert.deepEqual(approvalsFromLogs([grant(TOKEN_B, APPROVE2, 7n), grant(permit2, APPROVE2, 0n)], WALLET), []);
  assert.deepEqual(approvalsFromLogs([grant(permit2, APPROVE2, 7n)], OTHER), []);
});
