import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { getAddress, maxUint256 } from 'viem';
import { approvalsFromLogs, simulateTx, type SimLog } from '../src/simulate.js';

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

/** a node that answers every eth_simulateV1 with the one call result it is given */
async function withNode<T>(
  call: { status: string; gasUsed?: string; logs: SimLog[]; returnData?: string },
  run: (endpoint: string) => Promise<T>,
): Promise<T> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const rpc = JSON.parse(body) as { id: number; method: string };
      assert.equal(rpc.method, 'eth_simulateV1', 'no log here names a token that needs a metadata read');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0', id: rpc.id,
        result: [{ calls: [{ gasUsed: '0x5208', ...call }] }],
      }));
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

test('approvals: a 4-topic ERC-721 single-token Approval is ignored', async () => {
  const r = await simulate([nftApproval(NFT, WALLET, SPENDER, 874n)]);
  assert.deepEqual(r?.approvals, []);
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
