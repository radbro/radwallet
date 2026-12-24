import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  keccak256, parseTransaction, recoverTransactionAddress, toHex,
  type TransactionSerializableEIP1559,
} from 'viem';
import { deriveAccount } from '../src/keyring.js';
import {
  sendDappTx, sendEth, dropSiteGas, sanitizeDappTx, MAX_PRIORITY_FEE_WEI,
} from '../src/chain.js';
import { deriveStealthKeys, generateStealthAddress, sweepStealth } from '../src/stealth.js';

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
  raw: `0x${string}`[];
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
        const raw = call.params?.[0] as `0x${string}`;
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
    await sweepStealth(endpoint, keys, payment, OWNER);
    const tx = signedTx(mock);
    assert.equal(tx.to?.toLowerCase(), OWNER.toLowerCase());
    assert.equal(tx.gas, 21_000n);
    assert.ok(tx.maxPriorityFeePerGas! <= MAX_PRIORITY_FEE_WEI, 'tip is bounded');
    assert.ok(tx.maxPriorityFeePerGas! <= tx.maxFeePerGas!);
    // value plus the most the transaction can ever spend on gas fits the balance
    assert.ok(tx.value! + tx.gas! * tx.maxFeePerGas! <= balance);
    // and the owner gets nearly everything: at most one 1.2x gas reserve, plus 20% slack, is held back
    assert.ok(tx.value! >= balance - 21_000n * ((GWEI * 12n) / 10n) * 12n / 10n);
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
  // 21000 gas * (price * 1.2) is 0.9 ETH of a 1 ETH payment
  const gasPrice = 35_714_285_714_286n;
  assert.ok(21_000n * ((gasPrice * 12n) / 10n) >= (ETH * 899n) / 1000n);
  await withFeeRpc({ gasPrice, balance: ETH }, async (endpoint, mock) => {
    await assert.rejects(() => sweepStealth(endpoint, keys, payment, OWNER), /more than half/);
    assert.equal(count(mock, 'eth_sendRawTransaction'), 0);
  });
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
