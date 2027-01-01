import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  keccak256, parseTransaction, recoverTransactionAddress, toHex,
  type TransactionSerializableEIP1559, type TransactionSerialized,
} from 'viem';
import { deriveAccount } from '../src/keyring.js';
import {
  previewDappTx, sendDappTx, sendEth, dropSiteGas, sanitizeDappTx, MAX_PRIORITY_FEE_WEI,
} from '../src/chain.js';
import { deriveStealthKeys, generateStealthAddress, planStealthSweep, sweepStealth } from '../src/stealth.js';

// Fee and nonce choice at signing time. The node that answers the wallet's
// questions is the same node the wallet broadcasts through, so every number it
// gives is hostile until the wallet has bounded it itself.

const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const GWEI = 1_000_000_000n;
const ETH = 1_000_000_000_000_000_000n;
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;
const OWNER = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045' as const;

interface MockOpts {
  /** eth_chainId answer, hex */
  chainId?: `0x${string}`;
  baseFee?: bigint;
  /** eth_maxPriorityFeePerGas */
  tip?: bigint;
  /** eth_estimateGas */
  estimate?: bigint;
  /** eth_getTransactionCount */
  nonce?: number;
  /** eth_gasPrice */
  gasPrice?: bigint;
  /** eth_getBalance, for every address */
  balance?: bigint;
}

interface Mock {
  /** every JSON-RPC method asked, in order, batches flattened */
  methods: string[];
  /** every raw transaction handed to eth_sendRawTransaction */
  raw: TransactionSerialized[];
}

const hostile: MockOpts = { tip: 47_000n * GWEI };

function blockFor(baseFee: bigint) {
  const zero32 = `0x${'00'.repeat(32)}`;
  return {
    baseFeePerGas: toHex(baseFee),
    difficulty: '0x0',
    extraData: '0x',
    gasLimit: '0x1c9c380',
    gasUsed: '0x5208',
    hash: `0x${'11'.repeat(32)}`,
    logsBloom: `0x${'00'.repeat(256)}`,
    miner: `0x${'00'.repeat(20)}`,
    mixHash: zero32,
    nonce: '0x0000000000000000',
    number: '0x10',
    parentHash: `0x${'22'.repeat(32)}`,
    receiptsRoot: zero32,
    sha3Uncles: zero32,
    size: '0x200',
    stateRoot: zero32,
    timestamp: '0x65000000',
    totalDifficulty: '0x0',
    transactions: [],
    transactionsRoot: zero32,
    uncles: [],
  };
}

async function withFeeRpc(
  opts: MockOpts,
  run: (endpoint: string, mock: Mock) => Promise<void>,
): Promise<void> {
  const {
    chainId = '0x1', baseFee = GWEI, tip = 2n * GWEI, estimate = 200_000n,
    nonce = 0x63, gasPrice = GWEI, balance = ETH,
  } = opts;
  const mock: Mock = { methods: [], raw: [] };
  const answer = (call: { id: number; method: string; params?: unknown[] }) => {
    mock.methods.push(call.method);
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: call.id, result });
    switch (call.method) {
      case 'eth_chainId': return ok(chainId);
      case 'eth_getBlockByNumber': return ok(blockFor(baseFee));
      case 'eth_maxPriorityFeePerGas': return ok(toHex(tip));
      case 'eth_estimateGas': return ok(toHex(estimate));
      case 'eth_getTransactionCount': return ok(toHex(nonce));
      case 'eth_gasPrice': return ok(toHex(gasPrice));
      case 'eth_getBalance': return ok(toHex(balance));
      case 'eth_fillTransaction':
        // a node that fills the transaction itself, in its own interest
        return ok({
          raw: '0x',
          tx: {
            type: '0x2', chainId: '0x1', nonce: toHex(nonce), gas: '0xf4240',
            maxPriorityFeePerGas: toHex(47_000n * GWEI), maxFeePerGas: toHex(47_001n * GWEI),
            to: DEAD, value: '0x1', input: '0x',
          },
        });
      case 'eth_sendRawTransaction': {
        const raw = call.params?.[0] as TransactionSerialized;
        mock.raw.push(raw);
        return ok(keccak256(raw));
      }
      default:
        return { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: `unexpected ${call.method}` } };
    }
  };
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      const reply = Array.isArray(parsed) ? parsed.map(answer) : answer(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await run(`http://127.0.0.1:${address.port}`, mock);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  }
}

function signedTx(mock: Mock): TransactionSerializableEIP1559 {
  assert.equal(mock.raw.length, 1, 'exactly one transaction was broadcast');
  return parseTransaction(mock.raw[0]) as TransactionSerializableEIP1559;
}

const count = (mock: Mock, method: string) => mock.methods.filter((m) => m === method).length;

test('fees: a hostile node cannot set the priority fee, gas or nonce of a partial request', async () => {
  await withFeeRpc(hostile, async (endpoint, mock) => {
    await sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1' }, 1);
    const tx = signedTx(mock);
    assert.equal(tx.type, 'eip1559');
    assert.equal(tx.chainId, 1);
    assert.equal(tx.maxPriorityFeePerGas, MAX_PRIORITY_FEE_WEI);
    assert.equal(tx.maxFeePerGas, (GWEI * 12n) / 10n + 10n * GWEI);
    assert.equal(tx.gas, 240_000n, 'the node estimate plus 20%, not the node fill answer');
    assert.equal(tx.nonce, 99);
    assert.equal(tx.value, 1n);
    assert.equal(count(mock, 'eth_fillTransaction'), 0, 'the node is never asked to fill the transaction');
  });
});

test('fees: an honest tip is signed as it is; the clamp only bites above the cap', async () => {
  await withFeeRpc({ tip: 2n * GWEI }, async (endpoint, mock) => {
    await sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1' }, 1);
    const tx = signedTx(mock);
    assert.equal(tx.maxPriorityFeePerGas, 2n * GWEI);
    assert.equal(tx.maxFeePerGas, (GWEI * 12n) / 10n + 2n * GWEI);
    assert.equal(count(mock, 'eth_fillTransaction'), 0);
  });
});

test('fees: a site gas limit does not survive the dapp path', async () => {
  const withSiteGas = { to: DEAD, gas: '0x1c9c380' as const };
  assert.equal('gas' in dropSiteGas(withSiteGas), false);
  assert.equal(dropSiteGas(withSiteGas).to, DEAD, 'the rest of the request is kept');

  // a request that reaches signing without a gas limit gets the node estimate plus 20%
  await withFeeRpc({ estimate: 200_000n }, async (endpoint, mock) => {
    await sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), dropSiteGas(withSiteGas), 1);
    assert.equal(signedTx(mock).gas, 240_000n);
  });

  // and a node estimate no block can hold is refused rather than signed
  await withFeeRpc({ estimate: 50_000_000n }, async (endpoint, mock) => {
    await assert.rejects(
      () => sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1' }, 1),
      /more gas than a block can hold/,
    );
    assert.equal(count(mock, 'eth_sendRawTransaction'), 0);
  });
});

test('fees: an endpoint on another chain is refused before anything is signed', async () => {
  await withFeeRpc({ chainId: '0x2105' }, async (endpoint, mock) => {
    await assert.rejects(
      () => sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1' }, 1),
      /not 1/,
    );
    assert.equal(count(mock, 'eth_sendRawTransaction'), 0);
  });
});

test('fees: a fully explicit request still asks the endpoint which chain it is on', async () => {
  const explicit = {
    to: DEAD,
    value: '0x1' as const,
    nonce: 42,
    gas: '0x5208' as const,
    maxFeePerGas: '0x77359400' as const,
    maxPriorityFeePerGas: '0x3b9aca00' as const,
  };
  await withFeeRpc({ chainId: '0x2105' }, async (endpoint, mock) => {
    await assert.rejects(
      () => sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), explicit, 1),
      /not 1/,
    );
    assert.ok(count(mock, 'eth_chainId') >= 1, 'eth_chainId was asked');
    assert.equal(count(mock, 'eth_sendRawTransaction'), 0);
  });

  // on the right chain the same request is signed exactly as written
  await withFeeRpc({ chainId: '0x1' }, async (endpoint, mock) => {
    await sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), explicit, 1);
    const tx = signedTx(mock);
    assert.equal(tx.nonce, 42);
    assert.equal(tx.gas, 21_000n);
    assert.equal(tx.maxFeePerGas, 2n * GWEI);
    assert.equal(tx.maxPriorityFeePerGas, GWEI);
    assert.ok(count(mock, 'eth_chainId') >= 1);
  });
});

test('fees: fields the caller sets are used exactly, and only the gas limit is chosen for it', async () => {
  await withFeeRpc(hostile, async (endpoint, mock) => {
    await sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), {
      to: DEAD,
      value: '0x1',
      nonce: 7,
      maxFeePerGas: toHex(80n * GWEI),
      maxPriorityFeePerGas: toHex(50n * GWEI),
    }, 1);
    const tx = signedTx(mock);
    assert.equal(tx.nonce, 7);
    assert.equal(tx.maxFeePerGas, 80n * GWEI);
    assert.equal(tx.maxPriorityFeePerGas, 50n * GWEI, 'a caller tip above the cap is not clamped');
    assert.equal(tx.gas, 240_000n);
    assert.equal(count(mock, 'eth_fillTransaction'), 0);
    assert.equal(count(mock, 'eth_getTransactionCount'), 0, 'the nonce the caller named is not asked again');
  });
});

test('fees: a stealth sweep against a hostile priority fee keeps the owner whole', async () => {
  const keys = deriveStealthKeys(TEST_MNEMONIC);
  const payment = generateStealthAddress(keys.metaAddress);
  const balance = ETH;
  await withFeeRpc({ ...hostile, gasPrice: GWEI, balance }, async (endpoint, mock) => {
    const plan = await planStealthSweep([endpoint], payment, OWNER);
    const { sent } = await sweepStealth(endpoint, keys, plan);
    const tx = signedTx(mock);
    assert.deepEqual([sent.from.toLowerCase(), sent.nonce], [payment.stealthAddress.toLowerCase(), tx.nonce ?? 0],
      'the record names the nonce, so ACTIVITY can settle the row');
    assert.equal(tx.to?.toLowerCase(), OWNER.toLowerCase());
    assert.equal(tx.gas, 21_000n);
    assert.ok(tx.maxPriorityFeePerGas! <= MAX_PRIORITY_FEE_WEI, 'tip is bounded');
    assert.ok(tx.maxPriorityFeePerGas! <= tx.maxFeePerGas!);
    // value plus the most the transaction can ever spend on gas fits the balance
    assert.ok(tx.value! + tx.gas! * tx.maxFeePerGas! <= balance);
    // and the owner gets everything but the fee cap that was shown
    assert.equal(tx.value, balance - BigInt(plan.maxFeeWei));
    assert.equal(tx.maxFeePerGas, (GWEI * 5n) / 4n + MAX_PRIORITY_FEE_WEI);
    assert.equal(
      (await recoverTransactionAddress({ serializedTransaction: mock.raw[0] })).toLowerCase(),
      payment.stealthAddress.toLowerCase(),
      'signed by the stealth key',
    );
  });
});

test('fees: a stealth sweep refuses a node price that would eat more than half the payment', async () => {
  const keys = deriveStealthKeys(TEST_MNEMONIC);
  const payment = generateStealthAddress(keys.metaAddress);
  // 21000 gas * (base * 1.25) is 0.9 ETH of a 1 ETH payment
  await withFeeRpc({ baseFee: 34_285_714_285_714n, balance: ETH }, async (endpoint, mock) => {
    await assert.rejects(() => planStealthSweep([endpoint], payment, OWNER), /more than half/);
    assert.equal(count(mock, 'eth_sendRawTransaction'), 0);
  });
  // and a plan changed after it was made meets the same check at the key
  await withFeeRpc({ balance: ETH }, async (endpoint, mock) => {
    const plan = await planStealthSweep([endpoint], payment, OWNER);
    const greedy = { ...plan, tx: { ...plan.tx, maxFeePerGas: toHex(60_000_000_000_000n) } };
    await assert.rejects(() => sweepStealth(endpoint, keys, greedy), /more than half/);
    assert.equal(count(mock, 'eth_sendRawTransaction'), 0);
  });
});

test('sweep: two nodes must give the same balance, and the lower fee is the one used', async () => {
  const payment = generateStealthAddress(deriveStealthKeys(TEST_MNEMONIC).metaAddress);
  // 127.0.0.1 and localhost are two hosts to the wallet
  const other = (e: string) => e.replace('127.0.0.1', 'localhost');
  await withFeeRpc({ balance: ETH, baseFee: 9_000n * GWEI }, async (greedy) => {
    await withFeeRpc({ balance: ETH }, async (honest) => {
      const plan = await planStealthSweep([greedy, other(honest)], payment, OWNER);
      assert.equal(BigInt(plan.maxFeeWei), 21_000n * ((GWEI * 5n) / 4n + 2n * GWEI));
    });
    await withFeeRpc({ balance: ETH / 2n }, async (honest) => {
      await assert.rejects(() => planStealthSweep([greedy, other(honest)], payment, OWNER), /do not agree/);
    });
  });
});

test('sweep: its own preview checks it at the fees it will be signed with', async () => {
  const payment = generateStealthAddress(deriveStealthKeys(TEST_MNEMONIC).metaAddress);
  // drpc and anvil refuse a call whose value and fees do not fit in the balance
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    const answers: Record<string, unknown> = {
      eth_getBlockByNumber: { ...blockFor(GWEI), number: '0x10' }, eth_maxPriorityFeePerGas: toHex(GWEI),
      eth_getBalance: toHex(ETH), eth_estimateGas: toHex(21_000n), eth_call: '0x',
    };
    const call = params?.[0];
    const under = method === 'eth_call' && call.maxFeePerGas && BigInt(call.maxFeePerGas) < GWEI;
    const broke = under || method === 'eth_call'
      && BigInt(call.value ?? 0) + BigInt(call.gas ?? 0) * BigInt(call.maxFeePerGas ?? 0) > ETH;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id, ...(broke
      ? { error: { code: -32000, message: 'insufficient funds for gas * price + value' } } : { result: answers[method] ?? '0x' }) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const plan = await planStealthSweep([url], payment, OWNER);
    const p = await previewDappTx(url, payment.stealthAddress, plan.tx);
    assert.equal(p.ok, true, p.error ?? 'sweep preview should succeed');
    assert.equal(BigInt(p.maxFeeWei!), BigInt(plan.maxFeeWei));
    // a stored plan whose cap is now under the base fee can still be signed and wait
    const low = await previewDappTx(url, OWNER, { ...plan.tx, value: '0x1', maxFeePerGas: toHex(GWEI / 2n) });
    assert.deepEqual([low.ok, BigInt(low.maxFeeWei!)], [true, 21_000n * (GWEI / 2n)]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('fee: the signer never goes above the maximum the preview showed', async () => {
  const from = deriveAccount(TEST_MNEMONIC, 0);
  const send = { to: DEAD, value: '0x1' as const };
  // shown: 240,000 gas at twice (1 gwei base + 2 gwei tip)
  const shown = 240_000n * 6n * GWEI;
  await withFeeRpc({ tip: 9n * GWEI }, async (endpoint, mock) => {
    await sendDappTx(endpoint, from, { ...send, feeSeen: toHex(shown) }, 1);
    const tx = signedTx(mock);
    assert.equal(tx.maxFeePerGas, 6n * GWEI, 'a tip that rose is cut back to what was shown');
    assert.ok(tx.gas! * tx.maxFeePerGas! <= shown);
  });
  await withFeeRpc({ baseFee: 5_000n * GWEI }, async (endpoint, mock) => {
    await assert.rejects(sendDappTx(endpoint, from, { ...send, feeSeen: toHex(shown) }, 1), /above the maximum you were shown/);
    assert.equal(mock.raw.length, 0, 'nothing was broadcast');
  });
  assert.equal('feeSeen' in sanitizeDappTx({ ...send, feeSeen: '0xffffffffff' }), false, 'a site cannot set it');
});

test('fee: the preview prices from the bounded fees, never from eth_gasPrice', async () => {
  const replies: Record<string, unknown> = {
    eth_getBlockByNumber: { ...blockFor(GWEI), number: '0x10' }, eth_maxPriorityFeePerGas: toHex(47_000n * GWEI),
    eth_estimateGas: toHex(100_000n), eth_gasPrice: toHex(1n), eth_call: '0x',
  };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method } = JSON.parse(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: replies[method] ?? '0x' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const p = await previewDappTx(`http://127.0.0.1:${port}`, OWNER, { to: DEAD, value: '0x1' });
    assert.equal(p.gasWei, 100_000n * 11n * GWEI);
    assert.equal(BigInt(p.maxFeeWei!), 120_000n * 22n * GWEI);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('fees: the plain send path goes through the same bounds', async () => {
  await withFeeRpc(hostile, async (endpoint, mock) => {
    await sendEth(endpoint, deriveAccount(TEST_MNEMONIC, 0), DEAD, '0.001');
    const tx = signedTx(mock);
    assert.equal(tx.value, ETH / 1000n);
    assert.equal(tx.maxPriorityFeePerGas, MAX_PRIORITY_FEE_WEI);
    assert.equal(tx.maxFeePerGas, (GWEI * 12n) / 10n + 10n * GWEI);
    assert.equal(count(mock, 'eth_fillTransaction'), 0);
  });
});

test('gas: an estimate far above the previewed limit is refused before signing', async () => {
  await withFeeRpc({ estimate: 200_000n }, async (endpoint, mock) => {
    // 240,000 is what would be signed; 1.5 times 160,000 is the most allowed
    await assert.rejects(
      sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1', gasSeen: toHex(159_999n) }, 1), /far more gas/,
    );
    assert.equal(mock.raw.length, 0, 'nothing was broadcast');
    await sendDappTx(endpoint, deriveAccount(TEST_MNEMONIC, 0), { to: DEAD, value: '0x1', gasSeen: toHex(160_000n) }, 1);
    assert.equal(mock.raw.length, 1);
  });
  assert.equal('gasSeen' in sanitizeDappTx({ gasSeen: '0xffffff' }), false, 'a site cannot raise the limit');
});
