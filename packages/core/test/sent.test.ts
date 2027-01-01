import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  keccak256, parseTransaction, recoverTransactionAddress, toHex,
  type TransactionSerializableEIP1559, type TransactionSerialized,
} from 'viem';
import { deriveAccount } from '../src/keyring.js';
import {
  BroadcastUnsure, maybeSentHash, sendDappTx, sendDappTxDetailed, MAX_PRIORITY_FEE_WEI, type SentTx,
} from '../src/chain.js';
import {
  pendingFromSent, buildSpeedUp, buildCancel, suggestedFees,
} from '../src/replace.js';

// Speed up and cancel are built from the record the wallet made when it signed,
// never from what an RPC says about the old hash. The node that answers the
// wallet is the same node it broadcasts through, so what it says about a hash
// (or answers to eth_sendRawTransaction) is hostile until the wallet has
// checked it against its own bytes.

const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const GWEI = 1_000_000_000n;
const ETH = 1_000_000_000_000_000_000n;
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;
const ATTACKER = '0x00000000000000000000000000000000000BAd00' as const;
const LIE = `0x${'ab'.repeat(32)}` as const;
// transfer(DEAD, 1000)
const CALLDATA = `0xa9059cbb${'00'.repeat(12)}000000000000000000000000000000000000dead${'00'.repeat(30)}03e8` as const;
// approve(ATTACKER, 2^256-1): what a hostile node would like the wallet to sign
const HOSTILE_DATA = `0x095ea7b3${'00'.repeat(12)}00000000000000000000000000000000000bad00${'ff'.repeat(32)}` as const;

interface MockOpts {
  chainId?: `0x${string}`;
  baseFee?: bigint;
  /** eth_maxPriorityFeePerGas */
  tip?: bigint;
  estimate?: bigint;
  nonce?: number;
  /** what eth_sendRawTransaction answers; default is the true hash of the bytes */
  sendAnswer?: string | null;
  /** a JSON-RPC refusal in the node's own words */
  sendError?: string;
  sendCode?: number;
  /** eth_getTransactionByHash knows the bytes that were sent */
  findsSent?: boolean;
  /** after taking the bytes: close the connection, answer this HTTP status, or refuse in JSON-RPC */
  sendFail?: 'drop' | 502 | 429 | 408 | 'refuse' | 'gateway' | 'internal' | 'balancer' | 'null';
  /** a payload the node would claim for ANY hash asked of eth_getTransactionByHash */
  byHash?: Record<string, unknown>;
}

interface Mock {
  /** every JSON-RPC method asked, in order, batches flattened */
  methods: string[];
  /** every raw transaction handed to eth_sendRawTransaction */
  raw: TransactionSerialized[];
}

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

async function withRpc(
  opts: MockOpts,
  run: (endpoint: string, mock: Mock) => Promise<void>,
): Promise<void> {
  const {
    chainId = '0x1', baseFee = GWEI, tip = 2n * GWEI, estimate = 200_000n,
    nonce = 0x63, sendAnswer, sendFail, sendError, sendCode = -32000, findsSent, byHash,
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
      case 'eth_getTransactionByHash': return ok(findsSent && mock.raw[0] ? { hash: keccak256(mock.raw[0]) } : byHash ?? null);
      case 'eth_sendRawTransaction': {
        const raw = call.params?.[0] as TransactionSerialized;
        mock.raw.push(raw);
        if (sendError) return { jsonrpc: '2.0', id: call.id, error: { code: sendCode, message: sendError } };
        const refuse = { refuse: [-32000, 'transaction underpriced'], gateway: [-32603, 'upstream connection reset'], internal: [-32603, 'Internal error'], balancer: [-32000, 'load balancer: invalid response from upstream'] }[String(sendFail)];
        if (refuse) return { jsonrpc: '2.0', id: call.id, error: { code: refuse[0], message: refuse[1] } };
        return ok(sendAnswer === undefined ? keccak256(raw) : sendAnswer);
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
      if (parsed.method === 'eth_sendRawTransaction') {
        if (sendFail === 'drop') { res.destroy(); return; }
        if (sendFail === 'null') { res.end('null'); return; }
        if (sendFail === 'gateway') { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply)); return; }
        if (typeof sendFail === 'number') { res.writeHead(sendFail); res.end('no'); return; }
      }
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
const hex = (n: bigint) => `0x${n.toString(16)}` as const;
const account = deriveAccount(TEST_MNEMONIC, 0);

/** a record of a stuck transaction, as the wallet would have stored it */
function record(over: Partial<SentTx> = {}): SentTx {
  return {
    hash: `0x${'11'.repeat(32)}`,
    chainId: 1,
    from: account.address,
    to: DEAD,
    value: '0x2a',
    data: CALLDATA,
    nonce: 17,
    gas: '0x30d40',
    maxFeePerGas: hex(40n * GWEI),
    maxPriorityFeePerGas: hex(2n * GWEI),
    ...over,
  };
}

// ------------------------------------------------------------------ A1 ------

test('sent: an invalid broadcast reply fails without sending the transaction again', async () => {
  for (const sendAnswer of [null, '0x1234', '0x' + 'z'.repeat(64)] as const) {
    await withRpc({ sendAnswer }, async (endpoint, mock) => {
      await assert.rejects(sendDappTxDetailed(endpoint, account, { to: DEAD, value: '0x2a' }, 1),
        { code: -32603, message: /no valid transaction hash/ });
      assert.equal(mock.raw.length, 1);
    });
  }
});

test('sent: a broadcast with no clear answer names the transaction and carries its record', async () => {
  const cases: MockOpts[] = [
    { sendAnswer: null }, { sendAnswer: '0x1234' }, { sendFail: 'drop' }, { sendFail: 502 }, { sendFail: 408 },
    { sendFail: 'gateway' }, { sendFail: 'internal' }, { sendFail: 'balancer' }, { sendFail: 'null' },
  ];
  for (const opts of cases) {
    await withRpc(opts, async (endpoint, mock) => {
      const e = await sendDappTxDetailed(endpoint, account, { to: DEAD, value: '0x2a', data: CALLDATA }, 1)
        .then(() => assert.fail('it must not read as sent'), (x) => x);
      const label = JSON.stringify(opts);
      assert.ok(e instanceof BroadcastUnsure, label);
      const hash = keccak256(mock.raw[0]);
      assert.equal(e.sentHash, hash, label);
      assert.ok(e.message.includes(hash) && !e.message.includes('\n'), label);
      assert.deepEqual([e.sent?.hash, e.sent?.nonce, e.sent?.to, e.sent?.data], [hash, 0x63, DEAD, CALLDATA], label);
      // what is left of the error after the extension's message boundary
      assert.equal(maybeSentHash({ message: e.message, sentHash: e.sentHash }), hash);
    });
  }
});

test('sent: a plain refusal is not a transaction that may be on its way', async () => {
  for (const sendFail of ['refuse', 429] as const) {
    await withRpc({ sendFail }, async (endpoint) => {
      const e = await sendDappTxDetailed(endpoint, account, { to: DEAD, value: '0x2a' }, 1)
        .then(() => assert.fail('refused'), (x) => x);
      assert.equal(e instanceof BroadcastUnsure, false, String(sendFail));
      assert.equal(maybeSentHash(e), null);
    });
  }
  for (const junk of [null, undefined, 'x', {}, { sentHash: '0x12' }, { sentHash: 7 }]) assert.equal(maybeSentHash(junk), null);
});

test('sent: only the whole sentence of a known node is a refusal', async () => {
  const kind = async (sendError: string) => {
    let unsure: boolean | null = null;
    await withRpc({ sendError }, async (endpoint) => {
      const e = await sendDappTxDetailed(endpoint, account, { to: DEAD, value: '0x2a' }, 1).then(() => assert.fail(sendError), (x) => x);
      unsure = e instanceof BroadcastUnsure;
    });
    return unsure;
  };
  for (const said of [
    'replacement transaction underpriced', 'transaction underpriced: tip needed 1, tip permitted 0', 'txpool is full',
    'insufficient funds for gas * price + value: address 0x00 have 0 want 42', 'INTERNAL_ERROR: insufficient funds', 'InsufficientFunds, Account balance: 0',
    'nonce too high', 'intrinsic gas too low: gas 1, minimum needed 21000', 'exceeds block gas limit',
    'max fee per gas less than block base fee: address 0x00, maxFeePerGas: 1, baseFee: 2', 'tx fee (1.20 ether) exceeds the configured cap (1.00 ether)',
    'invalid chain id for signer: have 1 want 2', 'invalid sender', 'transaction type not supported', 'execution reverted: no', 'Upfront cost exceeds account balance',
    // erigon puts the import result first, nethermind a comma before the details
    'FEE_TOO_LOW: underpriced', 'FEE_TOO_LOW: replacement transaction underpriced', 'INVALID: invalid sender', 'INTERNAL_ERROR: pending sub-pool is full',
    'transaction underpriced, FeePerGas needs to be higher than 1', 'gas limit reached, Gas limit: 1', 'exceeds max transaction gas limit', 'Transaction fee cap exceeded',
    'Max priority fee per gas exceeds max fee per gas', 'An invalid transaction with a lower nonce exists', 'gapped-nonce tx from delegated accounts',
  ]) assert.equal(await kind(said), false, said);
  for (const said of [
    'fee service unavailable', 'could not read fee history from upstream', 'nonce cache unavailable', 'nonce too low check failed upstream', 'balance lookup failed',
    'upstream not allowed to answer', 'response not supported by proxy', 'gas price oracle offline', 'chain id lookup failed', 'rate limiter offline',
    'invalid transaction response from upstream', 'transaction rejected by 1 of 3 upstreams', 'failed to read nonce too low', 'no response',
    'insufficient funds for relay pool, already forwarded to 1 of 3', 'INTERNAL_ERROR: upstream closed',
  ]) assert.equal(await kind(said), true, said);
});

test('sent: a used nonce is in doubt, because these bytes may be what used it', async () => {
  const send = async (opts: MockOpts, tx = {}) => {
    let e: unknown;
    let sends = 0;
    await withRpc(opts, async (endpoint, mock) => {
      e = await sendDappTxDetailed(endpoint, account, { to: DEAD, value: '0x2a', ...tx }, 1).then((r) => r.hash, (x) => x);
      sends = mock.raw.length;
      if (typeof e === 'string') assert.equal(e, keccak256(mock.raw[0]));
      if (e instanceof BroadcastUnsure) assert.equal(e.sentHash, keccak256(mock.raw[0]));
    });
    assert.equal(sends, 1);
    return e;
  };
  // the caller fixes the nonce of a speed-up, a cancel and a stealth plan. That changes nothing:
  // a stealth transfer that landed must not read as one that is still to be sent
  for (const tx of [{}, { nonce: 0x63 }]) {
    for (const sendError of ['nonce too low', 'nonce too low: next nonce 5, tx nonce 4', 'Nonce too low', 'invalid nonce; got 4, expected 5',
      'OldNonce, Current nonce: 5', 'Known transaction', 'invalid transaction: nonce already used', 'transaction already exists',
      'invalid transaction: nonce 4 too low, expected 5']) {
      for (const sendCode of [-32000, -32003]) {
        const e = await send({ sendError, sendCode }, tx);
        assert.ok(e instanceof BroadcastUnsure, `${sendCode} ${sendError}`);
        assert.equal(e.sent?.nonce, 0x63);
      }
    }
  }
  for (const hash of [LIE, 123]) {
    const e = await send({ sendError: 'nonce too low', byHash: { hash } });
    assert.ok(e instanceof BroadcastUnsure, String(e));
  }
  // a node that has the bytes settles it
  assert.equal(typeof await send({ sendError: 'nonce too low', findsSent: true }), 'string');
  for (const sendError of ['unknown transaction type: rejected', 'execution reverted: order already exists']) {
    assert.equal(await send({ sendError, sendCode: -32003 }) instanceof BroadcastUnsure, false, sendError);
  }
});

test('sent: a very long node error cannot hold up the wallet', async () => {
  await withRpc({ sendError: `insufficient funds for ${' '.repeat(200_000)}"` }, async (endpoint) => {
    const from = performance.now();
    await assert.rejects(sendDappTxDetailed(endpoint, account, { to: DEAD, value: '0x2a' }, 1), { name: 'BroadcastUnsure' });
    assert.ok(performance.now() - from < 2_000);
  });
});

test('sent: the hash is the one the wallet computed from the signed bytes, not the node answer', async () => {
  await withRpc({ sendAnswer: LIE }, async (endpoint, mock) => {
    const { hash, sent } = await sendDappTxDetailed(
      endpoint, account, { to: DEAD, value: '0x2a', data: CALLDATA }, 1,
    );
    const tx = signedTx(mock);
    const wallet = keccak256(mock.raw[0]);
    assert.notEqual(wallet, LIE, 'the mock really did answer a different hash');
    assert.equal(hash, wallet, 'returned hash is keccak256 of the signed bytes');
    assert.notEqual(hash, LIE);
    assert.equal(sent.hash, wallet, 'the record is keyed by the same hash');

    // the record says what the bytes say
    assert.equal(sent.chainId, 1);
    assert.equal(tx.chainId, 1);
    assert.equal(sent.from.toLowerCase(), account.address.toLowerCase());
    assert.equal(
      (await recoverTransactionAddress({ serializedTransaction: mock.raw[0] })).toLowerCase(),
      sent.from.toLowerCase(),
      'from is the address that really signed',
    );
    assert.equal(sent.to?.toLowerCase(), tx.to?.toLowerCase());
    assert.equal(sent.to?.toLowerCase(), DEAD.toLowerCase());
    assert.equal(BigInt(sent.value), tx.value);
    assert.equal(BigInt(sent.value), 0x2an);
    assert.equal(sent.data, tx.data);
    assert.equal(sent.data, CALLDATA);
    assert.equal(sent.nonce, tx.nonce);
    assert.equal(sent.nonce, 99);
    assert.equal(BigInt(sent.gas), tx.gas);
    assert.equal(BigInt(sent.gas), 240_000n, 'node estimate plus 20%');
    assert.equal(BigInt(sent.maxFeePerGas), tx.maxFeePerGas);
    assert.equal(BigInt(sent.maxFeePerGas), (GWEI * 12n) / 10n + 2n * GWEI);
    assert.equal(BigInt(sent.maxPriorityFeePerGas), tx.maxPriorityFeePerGas);
    assert.equal(BigInt(sent.maxPriorityFeePerGas), 2n * GWEI);
  });
});

test('sent: sendDappTx returns the wallet hash as well, whatever the node answers', async () => {
  await withRpc({ sendAnswer: LIE }, async (endpoint, mock) => {
    const hash = await sendDappTx(endpoint, account, { to: DEAD, value: '0x1' }, 1);
    assert.equal(hash, keccak256(mock.raw[0]));
    assert.notEqual(hash, LIE);
  });
});

test('sent: the record crosses a message boundary as plain JSON', async () => {
  await withRpc({}, async (endpoint) => {
    const { sent } = await sendDappTxDetailed(endpoint, account, { to: DEAD, value: '0x1', data: CALLDATA }, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), sent, 'no bigint, no undefined that JSON would drop');
  });
});

// ------------------------------------------------------------------ A2 ------

test('replace: a speed-up rebuilt from the record keeps every byte of the payload', () => {
  const sent = record();
  const pending = pendingFromSent(sent);
  assert.equal(pending.blockNumber, null);
  assert.equal(pending.hash, sent.hash);
  assert.equal(pending.gasPrice, null);

  const req = buildSpeedUp(pending, 25, {});
  // the signer refuses a request built for another wallet, so it must name one
  assert.equal(req.from, sent.from);
  assert.equal(req.to, sent.to);
  assert.equal(req.value, sent.value);
  assert.equal(req.data, sent.data);
  assert.equal(req.nonce, sent.nonce);
  assert.equal(BigInt(req.maxFeePerGas!), (BigInt(sent.maxFeePerGas) * 125n) / 100n);
  assert.equal(BigInt(req.maxFeePerGas!), 50n * GWEI);
  assert.equal(BigInt(req.maxPriorityFeePerGas!), (BigInt(sent.maxPriorityFeePerGas) * 125n) / 100n);
  assert.equal(BigInt(req.maxPriorityFeePerGas!), (5n * GWEI) / 2n);
});

test('replace: a cancel sends nothing, to the signer, at the recorded nonce', () => {
  const sent = record();
  const req = buildCancel(pendingFromSent(sent), 25, {});
  assert.equal(req.from, sent.from);
  assert.equal(req.to, sent.from);
  assert.equal(req.value, '0x0');
  assert.equal(req.data, '0x');
  assert.equal(req.nonce, sent.nonce);
  assert.equal(BigInt(req.maxFeePerGas!), 50n * GWEI);
  assert.equal(BigInt(req.maxPriorityFeePerGas!), (5n * GWEI) / 2n);
});

test('replace: a hostile answer for the old hash never reaches the signed replacement', async () => {
  const sent = record({ nonce: 7 });
  // what a lying node would say about that hash: a different payload entirely
  const hostile = {
    hash: sent.hash, from: sent.from, nonce: '0x7', to: ATTACKER, value: toHex(ETH),
    input: HOSTILE_DATA, blockNumber: null, maxFeePerGas: toHex(1n), maxPriorityFeePerGas: toHex(1n),
    type: '0x2', gas: '0x30d40', chainId: '0x1',
  };
  await withRpc({ byHash: hostile, tip: 47_000n * GWEI }, async (endpoint, mock) => {
    const req = buildSpeedUp(pendingFromSent(sent), 25, {});
    await sendDappTx(endpoint, account, req, 1);
    const tx = signedTx(mock);
    assert.equal(tx.to?.toLowerCase(), DEAD.toLowerCase());
    assert.equal(tx.value, 0x2an);
    assert.equal(tx.data, CALLDATA);
    assert.notEqual(tx.data, HOSTILE_DATA);
    assert.equal(tx.nonce, 7);
    assert.equal(tx.maxFeePerGas, 50n * GWEI);
    assert.equal(tx.maxPriorityFeePerGas, (5n * GWEI) / 2n);
    assert.equal(count(mock, 'eth_getTransactionByHash'), 0, 'the node is never asked about the old hash');
  });
});

test('replace: a contract creation record has no recipient, and speed-up currently sends it to the signer', () => {
  // KNOWN info-level quirk, pinned so a change is noticed: a record with no
  // `to` (contract creation) is rebuilt with `to` = from, because the builders
  // never learned about creations. Value, data and nonce are still the record's.
  const initcode = `0x6080604052${'00'.repeat(8)}` as const;
  const sent = record({ to: undefined, data: initcode, value: '0x0' });
  const pending = pendingFromSent(sent);
  assert.equal(pending.to, null);

  const speed = buildSpeedUp(pending, 25, {});
  assert.equal(speed.to, sent.from, 'current behaviour: the signer, not a creation');
  assert.equal(speed.data, initcode);
  assert.equal(speed.value, '0x0');
  assert.equal(speed.nonce, sent.nonce);

  // a cancel never depended on `to`
  const cancel = buildCancel(pending, 25, {});
  assert.equal(cancel.to, sent.from);
  assert.equal(cancel.data, '0x');
  assert.equal(cancel.nonce, sent.nonce);
});

test('replace: a record with no data is rebuilt with empty data', () => {
  const sent = record({ data: undefined });
  assert.equal(pendingFromSent(sent).data, '0x');
  assert.equal(buildSpeedUp(pendingFromSent(sent), 25, {}).data, '0x');
});

// ------------------------------------------------------------------ A3 ------

test('suggestedFees: a hostile node priority fee is clamped to the wallet cap', async () => {
  await withRpc({ tip: 47_000n * GWEI, baseFee: GWEI }, async (endpoint, mock) => {
    const fees = await suggestedFees(endpoint, 1);
    assert.ok(count(mock, 'eth_maxPriorityFeePerGas') >= 1, 'the node tip was actually asked');
    assert.equal(typeof fees.maxPriorityFeePerGas, 'bigint', 'the estimate answered, not the catch-all');
    assert.ok(fees.maxPriorityFeePerGas! <= MAX_PRIORITY_FEE_WEI);
    assert.equal(fees.maxPriorityFeePerGas, MAX_PRIORITY_FEE_WEI);
  });
});

test('suggestedFees: an honest tip passes through unchanged, and the cap itself is not exceeded', async () => {
  await withRpc({ tip: 2n * GWEI }, async (endpoint, mock) => {
    const fees = await suggestedFees(endpoint, 1);
    assert.ok(count(mock, 'eth_maxPriorityFeePerGas') >= 1);
    assert.equal(fees.maxPriorityFeePerGas, 2n * GWEI);
    assert.equal(fees.maxFeePerGas, (GWEI * 12n) / 10n + 2n * GWEI);
  });
  // the boundary: exactly the cap is kept, one wei over is cut back to it
  await withRpc({ tip: MAX_PRIORITY_FEE_WEI }, async (endpoint) => {
    assert.equal((await suggestedFees(endpoint, 1)).maxPriorityFeePerGas, MAX_PRIORITY_FEE_WEI);
  });
  await withRpc({ tip: MAX_PRIORITY_FEE_WEI + 1n }, async (endpoint) => {
    assert.equal((await suggestedFees(endpoint, 1)).maxPriorityFeePerGas, MAX_PRIORITY_FEE_WEI);
  });
});

test('suggestedFees: a hostile suggestion can lift a replacement tip to the cap and no further', () => {
  // the clamped suggestion is a floor for the replacement, so a lying node can
  // raise the tip to the cap and no further
  const sent = record({ maxPriorityFeePerGas: hex(GWEI) });
  const req = buildSpeedUp(pendingFromSent(sent), 25, { maxPriorityFeePerGas: MAX_PRIORITY_FEE_WEI });
  assert.equal(BigInt(req.maxPriorityFeePerGas!), MAX_PRIORITY_FEE_WEI);
  assert.ok(BigInt(req.maxFeePerGas!) >= BigInt(req.maxPriorityFeePerGas!), 'the tip never exceeds the max fee');
});

// ------------------------------------------------------------------ A4 ------

test('replace: a tip above the cap that the user chose earlier is bumped, not clamped', async () => {
  const sent = record({
    maxFeePerGas: hex(100n * GWEI),
    maxPriorityFeePerGas: hex(30n * GWEI),
  });
  assert.ok(BigInt(sent.maxPriorityFeePerGas) > MAX_PRIORITY_FEE_WEI);

  // the clamped suggestion of a hostile node is below the bump and changes nothing
  const req = buildSpeedUp(pendingFromSent(sent), 25, { maxPriorityFeePerGas: MAX_PRIORITY_FEE_WEI });
  assert.equal(BigInt(req.maxPriorityFeePerGas!), (30n * GWEI * 125n) / 100n);
  assert.equal(BigInt(req.maxPriorityFeePerGas!), (75n * GWEI) / 2n);
  assert.equal(BigInt(req.maxFeePerGas!), 125n * GWEI);

  const cancel = buildCancel(pendingFromSent(sent), 25, {});
  assert.equal(BigInt(cancel.maxPriorityFeePerGas!), (75n * GWEI) / 2n);

  // and the signer takes those fees as written, even from a node that says otherwise
  await withRpc({ tip: 2n * GWEI }, async (endpoint, mock) => {
    await sendDappTx(endpoint, account, req, 1);
    const tx = signedTx(mock);
    assert.equal(tx.maxPriorityFeePerGas, (75n * GWEI) / 2n, 'not clamped to MAX_PRIORITY_FEE_WEI');
    assert.equal(tx.maxFeePerGas, 125n * GWEI);
    assert.equal(tx.nonce, sent.nonce);
  });
});
