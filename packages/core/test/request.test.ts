import test from 'node:test';
import assert from 'node:assert/strict';
import { hashTypedData } from 'viem';
import { canonicalizeDappTx, canonicalizeTypedData, InvalidRequest, INVALID_PARAMS } from '../src/request.js';

const TO = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const FROM = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

test('request: a padded or non-hex value is refused, so the simulator and the signer cannot disagree', () => {
  for (const value of [' 0x0', '0x0 ', '\n0', '0', '1000', '0xZZ', '0x0\n', 5, {}, []]) {
    assert.throws(
      () => canonicalizeDappTx({ to: TO, value }, 1),
      (e: unknown) => e instanceof InvalidRequest && e.code === INVALID_PARAMS,
      `value ${JSON.stringify(value)} must be refused`,
    );
  }
});

test('request: every accepted spelling of a quantity becomes one canonical form', () => {
  assert.equal(canonicalizeDappTx({ to: TO, value: '0x0' }, 1).value, '0x0');
  assert.equal(canonicalizeDappTx({ to: TO, value: '0x00' }, 1).value, '0x0');
  assert.equal(canonicalizeDappTx({ to: TO, value: '0X0' }, 1).value, '0x0');
  assert.equal(canonicalizeDappTx({ to: TO, value: '0x' }, 1).value, '0x0');
  assert.equal(canonicalizeDappTx({ to: TO, value: '0x0DE0B6B3A7640000' }, 1).value, '0xde0b6b3a7640000');
  assert.equal(canonicalizeDappTx({ to: TO }, 1).value, undefined);
});

test('request: data must be even-length hex, and is lower-cased with a 0x prefix', () => {
  assert.equal(canonicalizeDappTx({ to: TO, data: '0XA9059CBB' }, 1).data, '0xa9059cbb');
  assert.equal(canonicalizeDappTx({ to: TO, data: '0x' }, 1).data, '0x');
  for (const data of ['0xabc', 'abcd', '0xgg', ' 0xab', '0xab ', 12]) {
    assert.throws(() => canonicalizeDappTx({ to: TO, data }, 1), InvalidRequest, `data ${JSON.stringify(data)}`);
  }
});

test('request: input is the same field as data; two different ones are refused', () => {
  assert.equal(canonicalizeDappTx({ to: TO, input: '0xabcd' }, 1).data, '0xabcd');
  assert.equal(canonicalizeDappTx({ to: TO, data: '0xabcd', input: '0xABCD' }, 1).data, '0xabcd');
  assert.throws(() => canonicalizeDappTx({ to: TO, data: '0xabcd', input: '0xabce' }, 1), /differ/);
});

test('request: addresses must be 20-byte hex; a missing to is a deployment', () => {
  assert.equal(canonicalizeDappTx({ from: FROM, to: TO }, 1).to, TO);
  assert.equal(canonicalizeDappTx({ from: FROM }, 1).to, undefined);
  for (const to of ['0x1234', TO + '00', ' ' + TO, '', 'vitalik.eth']) {
    assert.throws(() => canonicalizeDappTx({ to }, 1), InvalidRequest, `to ${JSON.stringify(to)}`);
  }
  assert.throws(() => canonicalizeDappTx({ from: '0xnothex' }, 1), /from/);
});

test('request: the site\'s gas, nonce, fees, type and access list never survive', () => {
  const out = canonicalizeDappTx({
    from: FROM, to: TO, value: '0x1', data: '0x', gas: '0x1c9c380', nonce: '0x7',
    maxFeePerGas: '0xffffffffff', maxPriorityFeePerGas: '0xffffffffff', gasPrice: '0x1',
    type: '0x4', accessList: [], authorizationList: [{}],
  }, 1);
  assert.deepEqual(Object.keys(out).sort(), ['data', 'from', 'to', 'value']);
});

test('request: a chainId inside the transaction must match the chain of the approval', () => {
  assert.equal(canonicalizeDappTx({ to: TO, chainId: '0x1' }, 1).to, TO);
  assert.throws(() => canonicalizeDappTx({ to: TO, chainId: '0x2105' }, 1), /chain 8453/);
  assert.throws(() => canonicalizeDappTx({ to: TO, chainId: 1 }, 1), InvalidRequest, 'a bare number is not a hex quantity');
});

test('request: the transaction itself must be an object', () => {
  for (const raw of [null, undefined, 'x', 7, [], [{}]]) {
    assert.throws(() => canonicalizeDappTx(raw, 1), InvalidRequest);
  }
});

const PERMIT = {
  types: {
    EIP712Domain: [
      { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' },
    ],
    Permit: [
      { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' },
      { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
    ],
  },
  primaryType: 'Permit',
  domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  message: { owner: FROM, spender: TO, value: '1', nonce: '0', deadline: '9999999999' },
};

function digest(doc: any): string {
  return hashTypedData({ domain: doc.domain, types: doc.types, primaryType: doc.primaryType, message: doc.message });
}

test('typed data: a domain chainId for another chain is refused', () => {
  assert.throws(() => canonicalizeTypedData(JSON.stringify(PERMIT), 1), /chain 8453/);
  assert.doesNotThrow(() => canonicalizeTypedData(JSON.stringify(PERMIT), 8453));
});

test('typed data: chainId may be a number, a decimal string or a hex string, and is rewritten as a number', () => {
  for (const chainId of [8453, '8453', '0x2105', '0X2105']) {
    const doc = { ...PERMIT, domain: { ...PERMIT.domain, chainId } };
    const out = JSON.parse(canonicalizeTypedData(JSON.stringify(doc), 8453));
    assert.equal(out.domain.chainId, 8453, `chainId ${chainId} becomes the number 8453`);
  }
  for (const chainId of ['abc', '', -1, 1.5, null, {}, '8453 ', ' 8453']) {
    assert.throws(
      () => canonicalizeTypedData(JSON.stringify({ ...PERMIT, domain: { ...PERMIT.domain, chainId } }), 8453),
      InvalidRequest,
      `chainId ${JSON.stringify(chainId)}`,
    );
  }
});

test('typed data: a site whose declared domain type matches its domain signs the SAME digest it always did', () => {
  for (const chainId of [8453, '8453', '0x2105']) {
    const doc = { ...PERMIT, domain: { ...PERMIT.domain, chainId } };
    const out = JSON.parse(canonicalizeTypedData(JSON.stringify(doc), 8453));
    assert.deepEqual(out.types.EIP712Domain, PERMIT.types.EIP712Domain, 'the declared type is left alone');
    assert.equal(digest(out), digest(doc), `digest unchanged for chainId ${JSON.stringify(chainId)}`);
  }
  // a different field order and an empty-string version keep working too
  const odd = {
    ...PERMIT,
    types: { ...PERMIT.types, EIP712Domain: [
      { name: 'verifyingContract', type: 'address' }, { name: 'version', type: 'string' },
      { name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' },
    ] },
    domain: { ...PERMIT.domain, version: '' },
  };
  assert.equal(digest(JSON.parse(canonicalizeTypedData(JSON.stringify(odd), 8453))), digest(odd));
});

test('typed data: a declared domain type that lists fewer fields than the domain is refused', () => {
  const doc = {
    ...PERMIT,
    types: { ...PERMIT.types, EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }] },
  };
  assert.throws(() => canonicalizeTypedData(JSON.stringify(doc), 8453), /does not match its domain/);
});

test('typed data: a declared domain type that lists a field the domain lacks is refused', () => {
  const doc = { ...PERMIT, domain: { name: 'USD Coin', version: '2', chainId: 8453 } };
  assert.throws(() => canonicalizeTypedData(JSON.stringify(doc), 8453), /does not match its domain/);
  const dup = {
    ...PERMIT,
    types: { ...PERMIT.types, EIP712Domain: [...PERMIT.types.EIP712Domain, { name: 'name', type: 'string' }] },
  };
  assert.throws(() => canonicalizeTypedData(JSON.stringify(dup), 8453), InvalidRequest);
});

test('typed data: with no declared domain type, a string chainId still reaches the digest (as a number)', () => {
  const { EIP712Domain, ...typesNoDomain } = PERMIT.types;
  void EIP712Domain;
  const doc = { ...PERMIT, types: typesNoDomain, domain: { ...PERMIT.domain, chainId: '8453' } };
  const out = JSON.parse(canonicalizeTypedData(JSON.stringify(doc), 8453));
  assert.equal(out.domain.chainId, 8453);
  const withoutChain = { ...out, domain: { ...out.domain } };
  delete withoutChain.domain.chainId;
  assert.notEqual(digest(out), digest(withoutChain), 'the derived domain type includes the chainId, so the digest names the chain');
});

test('typed data: only the five domain fields, with their standard types, are allowed', () => {
  assert.throws(() => canonicalizeTypedData(JSON.stringify({ ...PERMIT, domain: { ...PERMIT.domain, extra: 1 } }), 8453), /unknown field/);
  assert.throws(() => canonicalizeTypedData(JSON.stringify({ ...PERMIT, domain: { ...PERMIT.domain, name: 5 } }), 8453), /name is not a string/);
  assert.throws(() => canonicalizeTypedData(JSON.stringify({ ...PERMIT, domain: { ...PERMIT.domain, version: null } }), 8453), /version is not a string/);
  assert.throws(() => canonicalizeTypedData(JSON.stringify({ ...PERMIT, domain: { ...PERMIT.domain, verifyingContract: '0x12' } }), 8453), /verifyingContract/);
  assert.throws(() => canonicalizeTypedData(JSON.stringify({ ...PERMIT, domain: { ...PERMIT.domain, salt: '0x12' } }), 8453), /salt/);
  assert.throws(() => canonicalizeTypedData(JSON.stringify({ ...PERMIT, domain: [] }), 8453), /domain is not an object/);
});

test('typed data: an object is accepted as well as a JSON string, bad JSON is refused', () => {
  assert.equal(typeof canonicalizeTypedData(PERMIT, 8453), 'string');
  assert.throws(() => canonicalizeTypedData('{not json', 1), InvalidRequest);
  assert.throws(() => canonicalizeTypedData('[]', 1), InvalidRequest);
  assert.throws(() => canonicalizeTypedData(null, 1), InvalidRequest);
});

test('typed data: a domain with no chainId is allowed (the window says the network is not named)', () => {
  const doc = {
    ...PERMIT,
    types: { ...PERMIT.types, EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }] },
    domain: { name: 'X', version: '1' },
  };
  const out = JSON.parse(canonicalizeTypedData(JSON.stringify(doc), 1));
  assert.equal('chainId' in out.domain, false);
  assert.equal(digest(out), digest(doc));
});

test('personal_sign: a 0x message must be whole bytes, anything else is literal text', async () => {
  const { canonicalizePersonalSign } = await import('../src/request.js');
  assert.equal(canonicalizePersonalSign('hello'), 'hello');
  assert.equal(canonicalizePersonalSign('0x'), '0x');
  assert.equal(canonicalizePersonalSign('0x68656c6c6f'), '0x68656c6c6f');
  assert.equal(canonicalizePersonalSign('0X6869'), '0X6869', 'an uppercase 0X is literal text, shown and signed as typed');
  assert.equal(canonicalizePersonalSign('68656c6c6f'), '68656c6c6f', 'hex without a prefix is literal text');
  for (const bad of ['0xabc', '0xZZ', '0x68656c6c6', '0x 68', '0xgg11']) {
    assert.throws(() => canonicalizePersonalSign(bad), InvalidRequest, bad);
  }
  for (const bad of [undefined, null, 5, {}, []]) {
    assert.throws(() => canonicalizePersonalSign(bad), InvalidRequest);
  }
});

const nestedDoc = {
  types: {
    Order: [
      { name: 'maker', type: 'Party' }, { name: 'legs', type: 'Leg[]' }, { name: 'pair', type: 'int64[2]' },
      { name: 'ok', type: 'bool' }, { name: 'memo', type: 'string' }, { name: 'blob', type: 'bytes' }, { name: 'tag', type: 'bytes4' },
    ],
    Party: [{ name: 'wallet', type: 'address' }],
    Leg: [{ name: 'amount', type: 'uint256' }, { name: 'grid', type: 'uint8[][]' }],
  },
  primaryType: 'Order',
  domain: { name: 'X', version: '1', chainId: 1 },
  message: {
    maker: { wallet: FROM }, legs: [{ amount: '0xff', grid: [[1, 2], []] }, { amount: 1e21, grid: [] }],
    pair: [-5, '7'], ok: true, memo: 'hi', blob: '0x', tag: '0x12345678',
  },
};

test('typed data: rebuilding the message from its types never changes the digest', () => {
  for (const [doc, chain] of [[nestedDoc, 1], [PERMIT, 8453]] as const) {
    const out = JSON.parse(canonicalizeTypedData(JSON.stringify(doc), chain));
    assert.equal(digest(out), digest(doc));
  }
  const out = JSON.parse(canonicalizeTypedData(nestedDoc, 1));
  assert.equal(out.message.legs[0].amount, '255', 'an integer is shown as the number that is signed');
  assert.equal(out.message.legs[1].amount, '1000000000000000000000');
});

test('typed data: fields the types do not declare are dropped at every level, with the digest unchanged', () => {
  const doc = {
    ...nestedDoc, extra: 1,
    message: { ...nestedDoc.message, details: { amount: '0' }, maker: { wallet: FROM, spender: TO }, legs: nestedDoc.message.legs.map((l) => ({ ...l, note: 'free' })) },
  };
  const out = canonicalizeTypedData(JSON.stringify(doc), 1);
  assert.equal(out, canonicalizeTypedData(JSON.stringify(nestedDoc), 1));
  assert.equal(digest(JSON.parse(out)), digest(doc));
});

test('typed data: a value that does not fit its declared type is refused', () => {
  const set = (patch: object) => () => canonicalizeTypedData({ ...nestedDoc, message: { ...nestedDoc.message, ...patch } }, 1);
  assert.doesNotThrow(set({}));
  for (const patch of [
    { maker: [{ wallet: FROM }] }, { maker: null }, { maker: { wallet: [FROM] } }, { maker: { wallet: '0x12' } },
    { legs: {} }, { legs: [{ amount: ['1'], grid: [] }] }, { legs: [{ amount: true, grid: [] }] }, { legs: [{ amount: ' 1', grid: [] }] },
    { legs: [{ amount: '', grid: [] }] }, { legs: [{ amount: -1, grid: [] }] }, { legs: [{ amount: 1.5, grid: [] }] }, { legs: [{ amount: null, grid: [] }] },
    { legs: [{ amount: 1, grid: [[256]] }] }, { pair: [1] }, { pair: [1, 2, 3] }, { ok: 'false' }, { ok: 0 }, { memo: 5 },
    { blob: 'hi' }, { blob: '0x1' }, { tag: '0x12' }, { memo: undefined },
  ]) assert.throws(set(patch), InvalidRequest, JSON.stringify(patch));
  const { memo, ...missing } = nestedDoc.message;
  void memo;
  assert.throws(() => canonicalizeTypedData({ ...nestedDoc, message: missing }, 1), /memo is missing/);
});

test('typed data: types that could be read two ways are refused', () => {
  const doc = (types: unknown, primaryType: unknown = 'M', message: unknown = { a: '1' }) => () =>
    canonicalizeTypedData({ types, primaryType, domain: { name: 'X' }, message }, 1);
  assert.doesNotThrow(doc({ M: [{ name: 'a', type: 'uint256' }] }));
  assert.doesNotThrow(doc({ 'App:Send': [{ name: 'a', type: 'uint256' }] }, 'App:Send'), 'a colon is used by real apps');
  for (const bad of [
    doc({ M: [{ name: 'a', type: 'uint256' }], uint256: [] }),
    doc({ M: [{ name: 'a', type: 'uint256[]' }], 'uint256[]': [] }),
    doc({ M: [{ name: 'a,address spender', type: 'uint256' }] }, 'M', { 'a,address spender': '1' }),
    doc({ M: [{ name: 'a', type: 'uint256' }, { name: 'a', type: 'uint256' }] }),
    doc({ M: [{ name: 'a', type: 'constructor' }] }),
    doc({ M: [{ name: 'a', type: 'uint' }] }), doc({ M: [{ name: 'a', type: 'uint7' }] }), doc({ M: [{ name: 'a', type: 'Nope' }] }),
    doc({ M: 'x' }), doc({ M: [null] }), doc(undefined), doc([]),
    doc({ M: [{ name: 'a', type: 'uint256' }] }, 'toString'), doc({ M: [] }, null), doc({ M: [{ name: 'a', type: 'uint256' }] }, 'M', null),
    doc({ M: [], EIP712Domain: [{ name: 'name', type: 'string' }] }, 'EIP712Domain'),
  ]) assert.throws(bad, InvalidRequest);
  let deep: unknown = {};
  for (let i = 0; i < 50; i++) deep = { n: [deep] };
  assert.throws(doc({ M: [{ name: 'n', type: 'M[]' }] }, 'M', deep), /nested too deeply/);
});
