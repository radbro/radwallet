import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { keccak256, parseTransaction, toHex } from 'viem';
import { deriveAccount } from '../src/keyring.js';
import { sendDappTx, sendDappTxDetailed, MAX_LEGACY_GAS_PRICE_WEI } from '../src/chain.js';
import { registerCustomChain, unregisterCustomChain } from '../src/chains.js';
import { buildSpeedUp, buildCancel, pendingFromSent } from '../src/replace.js';

// Chains with no base fee (a custom network, an older fork) and the gas floor.

const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const GWEI = 1_000_000_000n;
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;

function legacyBlock() {
  const zero32 = `0x${'00'.repeat(32)}`;
  return {
    // no baseFeePerGas: this chain does not have one
    difficulty: '0x0', extraData: '0x', gasLimit: '0x1c9c380', gasUsed: '0x5208',
    hash: `0x${'11'.repeat(32)}`, logsBloom: `0x${'00'.repeat(256)}`, miner: `0x${'00'.repeat(20)}`,
    mixHash: zero32, nonce: '0x0000000000000000', number: '0x10', parentHash: `0x${'22'.repeat(32)}`,
    receiptsRoot: zero32, sha3Uncles: zero32, size: '0x200', stateRoot: zero32, timestamp: '0x65000000',
    totalDifficulty: '0x0', transactions: [], transactionsRoot: zero32, uncles: [],
  };
}

async function withLegacyRpc(
  opts: { gasPrice: bigint; estimate?: bigint; chainId?: number },
  run: (endpoint: string, seen: { methods: string[]; raw: `0x${string}`[] }) => Promise<void>,
): Promise<void> {
  const seen = { methods: [] as string[], raw: [] as `0x${string}`[] };
  const answer = (c: { id: number; method: string; params?: unknown[] }) => {
    seen.methods.push(c.method);
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: c.id, result });
    switch (c.method) {
      case 'eth_chainId': return ok(toHex(opts.chainId ?? 1));
      case 'eth_getBlockByNumber': return ok(legacyBlock());
      case 'eth_gasPrice': return ok(toHex(opts.gasPrice));
      case 'eth_estimateGas': return ok(toHex(opts.estimate ?? 21_000n));
      case 'eth_getTransactionCount': return ok('0x5');
      case 'eth_sendRawTransaction': {
        const raw = c.params?.[0] as `0x${string}`;
        seen.raw.push(raw);
        return ok(keccak256(raw));
      }
      default:
        // eth_maxPriorityFeePerGas and eth_fillTransaction do not exist here
        return { jsonrpc: '2.0', id: c.id, error: { code: -32601, message: `unexpected ${c.method}` } };
    }
  };
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await run(`http://127.0.0.1:${address.port}`, seen);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  }
}


const CUSTOM_ID = 424_242;

/** an owner-added network with no base fee, pointed at the mock node */
async function withCustomLegacyChain(
  opts: { gasPrice: bigint; estimate?: bigint },
  run: (endpoint: string, seen: { methods: string[]; raw: `0x${string}`[] }) => Promise<void>,
): Promise<void> {
  await withLegacyRpc({ ...opts, chainId: CUSTOM_ID }, async (endpoint, seen) => {
    const cfg = registerCustomChain({ id: CUSTOM_ID, name: 'legacy test net', nativeSymbol: 'TST', endpoint, testnet: true });
    assert.ok(cfg, 'the custom chain registers');
    try {
      await run(endpoint, seen);
    } finally {
      unregisterCustomChain(CUSTOM_ID);
    }
  });
}

test('legacy chain: a send is signed as a legacy transaction priced at the node\'s gas price', async () => {
  await withCustomLegacyChain({ gasPrice: 3n * GWEI }, async (endpoint, seen) => {
    await sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1' }, CUSTOM_ID);
    const tx = parseTransaction(seen.raw[0]!);
    assert.equal(tx.type, 'legacy');
    assert.equal((tx as { gasPrice: bigint }).gasPrice, 3n * GWEI);
    assert.equal(tx.nonce, 5);
    assert.equal(tx.gas, 25_200n, 'estimate 21000 x 1.2');
    assert.ok(!seen.methods.includes('eth_fillTransaction'));
  });
});

test('legacy chain: a hostile gas price is clamped, because the whole price is paid by the sender', async () => {
  await withCustomLegacyChain({ gasPrice: 5_000n * GWEI }, async (endpoint, seen) => {
    await sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1' }, CUSTOM_ID);
    const tx = parseTransaction(seen.raw[0]!) as { gasPrice: bigint };
    assert.equal(tx.gasPrice, MAX_LEGACY_GAS_PRICE_WEI);
  });
});

test('a bundled chain whose node omits the base fee is refused: the legacy path is only for owner-added networks', async () => {
  await withLegacyRpc({ gasPrice: 100n * GWEI }, async (endpoint, seen) => {
    await assert.rejects(
      () => sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1' }, 1),
      /this chain has one/,
    );
    assert.equal(seen.raw.length, 0, 'nothing was signed or sent');
  });
});

test('gas floor: an estimate below what any transaction costs is refused, nothing is signed', async () => {
  await withCustomLegacyChain({ gasPrice: GWEI, estimate: 0n }, async (endpoint, seen) => {
    await assert.rejects(
      () => sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1' }, CUSTOM_ID),
      /less gas than any transaction needs/,
    );
    assert.equal(seen.raw.length, 0);
  });
});

test('replace: the replacement carries the gas limit the wallet signed, and a cancel is a plain transfer', async () => {
  await withCustomLegacyChain({ gasPrice: 2n * GWEI, estimate: 100_000n }, async (endpoint) => {
    const { sent } = await sendDappTxDetailed(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x5', data: '0xabcd' }, CUSTOM_ID);
    const pending = pendingFromSent(sent);
    assert.equal(pending.gas, 120_000n);
    const up = buildSpeedUp(pending, 25, {});
    assert.equal(up.gas, '0x1d4c0', 'the recorded limit, so a node cannot pick a new one');
    assert.equal(up.to, DEAD);
    assert.equal(up.data, '0xabcd');
    const kill = buildCancel(pending, 25, {});
    assert.equal(kill.gas, '0x5208');
    assert.equal(kill.to, sent.from);
  });
});
