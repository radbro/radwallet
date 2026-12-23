import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFunctionData, parseAbi, maxUint160, maxUint256 } from 'viem';
import { decodeGrant, describeTypedGrant, decodeApprove, readTypedData, scanGrants } from '../src/allowance.js';
import { grantNotices } from '../src/notices.js';
import { canonicalizeTypedData } from '../src/request.js';

const TOKEN = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' as const;
const BAYC = '0xBC4CA0EdA7647A8aB7C2061c2E118A18a936f13D' as const;
const SPENDER = '0x00000000000000000000000000000000000a77Ac' as const;
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as const;
const R = `0x${'11'.repeat(32)}` as const;

const abi = parseAbi([
  'function increaseAllowance(address spender, uint256 addedValue)',
  'function setApprovalForAll(address operator, bool approved)',
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  'function permit(address holder, address spender, uint256 nonce, uint256 expiry, bool allowed, uint8 v, bytes32 r, bytes32 s)',
]);

test('grant: increaseAllowance is decoded, and an unlimited one is marked', () => {
  const data = encodeFunctionData({ abi, functionName: 'increaseAllowance', args: [SPENDER, maxUint256 / 2n] });
  const g = decodeGrant(TOKEN, data)!;
  assert.equal(g.kind, 'increaseAllowance');
  assert.equal(g.spender, SPENDER);
  assert.equal(g.unlimited, true);
  const small = encodeFunctionData({ abi, functionName: 'increaseAllowance', args: [SPENDER, 1_000_000n] });
  assert.equal(decodeGrant(TOKEN, small)!.unlimited, false);
  assert.equal(decodeGrant(TOKEN, small)!.amount, 1_000_000n);
});

test('grant: setApprovalForAll(true) is a grant over everything, false is a revoke and is not', () => {
  const on = encodeFunctionData({ abi, functionName: 'setApprovalForAll', args: [SPENDER, true] });
  const g = decodeGrant(BAYC, on)!;
  assert.equal(g.kind, 'setApprovalForAll');
  assert.equal(g.amount, null);
  assert.equal(g.unlimited, true);
  const off = encodeFunctionData({ abi, functionName: 'setApprovalForAll', args: [SPENDER, false] });
  assert.equal(decodeGrant(BAYC, off), null);
});

test('grant: the four-argument Permit2 approve names its own token', () => {
  const data = encodeFunctionData({ abi, functionName: 'approve', args: [TOKEN, SPENDER, maxUint160, 281474976710655] });
  const g = decodeGrant('0x000000000022D473030F116dDEE9F6B43aC78BA3', data)!;
  assert.equal(g.kind, 'permit2Approve');
  assert.equal(g.token, TOKEN);
  assert.equal(g.spender, SPENDER);
  assert.equal(g.unlimited, true);
});

test('grant: ERC-20 approve stays decodeApprove\'s, and is not decoded twice', () => {
  const data = encodeFunctionData({ abi: parseAbi(['function approve(address spender, uint256 amount)']), functionName: 'approve', args: [SPENDER, 5n] });
  assert.equal(decodeGrant(TOKEN, data), null);
  assert.ok(decodeApprove(TOKEN, data));
});

test('grant: EIP-2612 permit and DAI-style permit calls', () => {
  const p = encodeFunctionData({ abi, functionName: 'permit', args: [OWNER, SPENDER, maxUint256, 9999999999n, 27, R, R] });
  const g = decodeGrant(TOKEN, p)!;
  assert.equal(g.kind, 'permit');
  assert.equal(g.unlimited, true);
  const dai = encodeFunctionData({ abi, functionName: 'permit', args: [OWNER, SPENDER, 0n, 9999999999n, true, 27, R, R] });
  assert.equal(decodeGrant(TOKEN, dai)!.kind, 'daiPermit');
  const daiOff = encodeFunctionData({ abi, functionName: 'permit', args: [OWNER, SPENDER, 0n, 9999999999n, false, 27, R, R] });
  assert.equal(decodeGrant(TOKEN, daiOff), null);
});

test('grant: plain transfers, empty data and garbage are not grants', () => {
  assert.equal(decodeGrant(TOKEN, '0x'), null);
  assert.equal(decodeGrant(TOKEN, undefined), null);
  assert.equal(decodeGrant(undefined, '0xa22cb465'), null);
  assert.equal(decodeGrant(TOKEN, '0xa22cb465deadbeef'), null);
  assert.equal(decodeGrant(TOKEN, '0xa9059cbb' + '00'.repeat(64) as `0x${string}`), null);
});

test('typed grant: EIP-2612 Permit with an unlimited value', () => {
  const g = describeTypedGrant({
    primaryType: 'Permit',
    message: { owner: OWNER, spender: SPENDER, value: maxUint256.toString(), nonce: '0', deadline: '9999999999' },
  })!;
  assert.equal(g.spender, SPENDER);
  assert.equal(g.unlimited, true);
});

test('typed grant: a small Permit is named but not unlimited', () => {
  const g = describeTypedGrant({ primaryType: 'Permit', message: { spender: SPENDER, value: '1000000' } })!;
  assert.equal(g.amount, 1_000_000n);
  assert.equal(g.unlimited, false);
});

test('typed grant: DAI-style Permit allowed=true is a grant over the whole balance, allowed=false is not', () => {
  assert.equal(describeTypedGrant({ primaryType: 'Permit', message: { holder: OWNER, spender: SPENDER, nonce: 0, expiry: 1, allowed: true } })!.unlimited, true);
  assert.equal(describeTypedGrant({ primaryType: 'Permit', message: { holder: OWNER, spender: SPENDER, nonce: 0, expiry: 1, allowed: false } }), null);
});

test('typed grant: Permit2 PermitSingle and PermitBatch name the token and the largest amount', () => {
  const single = describeTypedGrant({
    primaryType: 'PermitSingle',
    message: { details: { token: TOKEN, amount: maxUint160.toString(), expiration: '281474976710655', nonce: '0' }, spender: SPENDER, sigDeadline: '1' },
  })!;
  assert.equal(single.token, TOKEN);
  assert.equal(single.unlimited, true);
  const batch = describeTypedGrant({
    primaryType: 'PermitBatch',
    message: { details: [{ token: TOKEN, amount: '5' }, { token: BAYC, amount: '70' }], spender: SPENDER },
  })!;
  assert.equal(batch.amount, 70n);
  assert.equal(batch.unlimited, false);
});

test('typed grant: Permit2 signature-transfer messages count too', () => {
  const g = describeTypedGrant({
    primaryType: 'PermitTransferFrom',
    message: { permitted: { token: TOKEN, amount: '1000' }, spender: SPENDER, nonce: '1', deadline: '1' },
  })!;
  assert.equal(g.spender, SPENDER);
  assert.equal(g.token, TOKEN);
  assert.equal(g.amount, 1000n);
});

test('typed grant: ordinary typed data and malformed input are not grants', () => {
  assert.equal(describeTypedGrant({ primaryType: 'Mail', message: { from: OWNER, to: SPENDER, contents: 'hi' } }), null);
  assert.equal(describeTypedGrant({ primaryType: 'Permit', message: { spender: 'not an address', value: '1' } }), null);
  assert.equal(describeTypedGrant(null), null);
  assert.equal(describeTypedGrant({ primaryType: 'Permit' }), null);
  assert.equal(describeTypedGrant('x'), null);
});

// ---------------------------------------------------------------------------
// Bypasses found after the first pass: a bool word the strict decoder refuses,
// a grant hidden inside a multicall, and typed data whose type name or field
// names are not the ones the first check looked for.
// ---------------------------------------------------------------------------

const MAX_WORD = 'f'.repeat(64);
const pad = (hex: string): string => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
/** setApprovalForAll with a hand-built bool word, bypassing viem's strict encoder */
const sfaRaw = (operator: string, boolWord: string): `0x${string}` =>
  `0xa22cb465${pad(operator)}${boolWord}` as `0x${string}`;

const erc20ApproveAbi = parseAbi(['function approve(address spender, uint256 amount)']);
const approveData = (amount: bigint) =>
  encodeFunctionData({ abi: erc20ApproveAbi, functionName: 'approve', args: [SPENDER, amount] });
const transferData = encodeFunctionData({
  abi: parseAbi(['function transfer(address to, uint256 amount)']), functionName: 'transfer', args: [SPENDER, 5n],
});
const sfaData = (approved: boolean) =>
  encodeFunctionData({ abi, functionName: 'setApprovalForAll', args: [SPENDER, approved] });

const multicallAbis = {
  plain: parseAbi(['function multicall(bytes[] data)']),
  deadline: parseAbi(['function multicall(uint256 deadline, bytes[] data)']),
  blockhash: parseAbi(['function multicall(bytes32 previousBlockhash, bytes[] data)']),
};
const SELECTORS = { plain: '0xac9650d8', deadline: '0x5ae401dc', blockhash: '0x1f0464d1' } as const;
const wrap = (shape: keyof typeof multicallAbis, inner: `0x${string}`[]): `0x${string}` => {
  switch (shape) {
    case 'plain':
      return encodeFunctionData({ abi: multicallAbis.plain, functionName: 'multicall', args: [inner] });
    case 'deadline':
      return encodeFunctionData({ abi: multicallAbis.deadline, functionName: 'multicall', args: [9999999999n, inner] });
    case 'blockhash':
      return encodeFunctionData({ abi: multicallAbis.blockhash, functionName: 'multicall', args: [R, inner] });
  }
};
const shapes = ['plain', 'deadline', 'blockhash'] as const;

test('grant: setApprovalForAll with a bool word of 2 is still a grant (a lax contract reads it as true)', () => {
  const g = decodeGrant(BAYC, sfaRaw(SPENDER, `${'0'.repeat(63)}2`))!;
  assert.equal(g.kind, 'setApprovalForAll');
  assert.equal(g.spender, SPENDER);
  assert.equal(g.contract, BAYC);
  assert.equal(g.token, BAYC);
  assert.equal(g.amount, null);
  assert.equal(g.unlimited, true);
  // any nonzero bit counts, including the highest
  assert.equal(decodeGrant(BAYC, sfaRaw(SPENDER, MAX_WORD))!.kind, 'setApprovalForAll');
  assert.equal(decodeGrant(BAYC, sfaRaw(SPENDER, `8${'0'.repeat(63)}`))!.kind, 'setApprovalForAll');
});

test('grant: a bool word of 1 decodes as before, through the hand parser', () => {
  const g = decodeGrant(BAYC, sfaData(true))!;
  assert.equal(g.spender, SPENDER);
  assert.equal(g.unlimited, true);
});

test('grant: setApprovalForAll with a zero word is a revoke, however it is built', () => {
  assert.equal(decodeGrant(BAYC, sfaRaw(SPENDER, '0'.repeat(64))), null);
});

test('grant: setApprovalForAll with bits above the address in the operator word is malformed and null', () => {
  // it would revert in the contract, so it grants nothing
  const dirty = `0xa22cb465${'1' + '0'.repeat(23)}${SPENDER.slice(2).toLowerCase()}${'0'.repeat(63)}1` as `0x${string}`;
  assert.equal(dirty.length, 2 + 8 + 128);
  assert.equal(decodeGrant(BAYC, dirty), null);
  // the same call with a clean operator word is a grant, so the bits above are what changed the answer
  assert.equal(decodeGrant(BAYC, dirty.replace(`a22cb465${'1' + '0'.repeat(23)}`, `a22cb465${'0'.repeat(24)}`) as `0x${string}`)!.kind, 'setApprovalForAll');
  assert.equal(decodeGrant(BAYC, `0xa22cb465${MAX_WORD}${'0'.repeat(63)}1` as `0x${string}`), null);
});

test('grant: setApprovalForAll shorter than two words is null, trailing bytes are ignored like the EVM does', () => {
  assert.equal(decodeGrant(BAYC, `0xa22cb465${pad(SPENDER)}` as `0x${string}`), null);
  assert.equal(decodeGrant(BAYC, `${sfaData(true)}deadbeef` as `0x${string}`)!.kind, 'setApprovalForAll');
  assert.equal(decodeGrant(BAYC, `0xa22cb465${'zz'.repeat(64)}` as `0x${string}`), null, 'non-hex is not a grant');
});

test('grant: upper-case calldata is read the same way', () => {
  const upper = sfaRaw(SPENDER, `${'0'.repeat(63)}2`).toUpperCase().replace('0X', '0x') as `0x${string}`;
  assert.equal(decodeGrant(BAYC, upper)!.kind, 'setApprovalForAll');
});

for (const shape of shapes) {
  test(`grant: multicall (${shape}, ${SELECTORS[shape]}) wrapping approve(MAX) is a grant on the OUTER contract`, () => {
    const data = wrap(shape, [approveData(maxUint256)]);
    assert.ok(data.startsWith(SELECTORS[shape]));
    const g = decodeGrant(TOKEN, data)!;
    assert.equal(g.kind, 'approve');
    assert.equal(g.contract, TOKEN);
    assert.equal(g.token, TOKEN);
    assert.equal(g.spender, SPENDER);
    assert.equal(g.amount, maxUint256);
    assert.equal(g.unlimited, true);
  });

  test(`grant: multicall (${shape}) wrapping a bounded approve names the amount and is not unlimited`, () => {
    const g = decodeGrant(TOKEN, wrap(shape, [approveData(1_000_000n)]))!;
    assert.equal(g.kind, 'approve');
    assert.equal(g.amount, 1_000_000n);
    assert.equal(g.unlimited, false);
  });

  test(`grant: multicall (${shape}) wrapping setApprovalForAll(true), canonical or word 2, is a grant`, () => {
    const g = decodeGrant(BAYC, wrap(shape, [sfaData(true)]))!;
    assert.equal(g.kind, 'setApprovalForAll');
    assert.equal(g.contract, BAYC);
    assert.equal(g.amount, null);
    const lax = decodeGrant(BAYC, wrap(shape, [sfaRaw(SPENDER, `${'0'.repeat(63)}2`)]))!;
    assert.equal(lax.kind, 'setApprovalForAll');
    assert.equal(lax.spender, SPENDER);
  });

  test(`grant: multicall (${shape}) finds a grant that is not the first inner call`, () => {
    const g = decodeGrant(TOKEN, wrap(shape, [transferData, '0x', approveData(maxUint256)]))!;
    assert.equal(g.kind, 'approve');
  });

  test(`grant: multicall (${shape}) with only a transfer, a revoke or nothing is null`, () => {
    assert.equal(decodeGrant(TOKEN, wrap(shape, [transferData])), null);
    assert.equal(decodeGrant(TOKEN, wrap(shape, [approveData(0n)])), null, 'approve(0) is a revoke');
    assert.equal(decodeGrant(BAYC, wrap(shape, [sfaData(false)])), null);
    assert.equal(decodeGrant(TOKEN, wrap(shape, [])), null);
  });

  test(`grant: a multicall (${shape}) nested inside a multicall IS searched`, () => {
    const inner = wrap(shape, [approveData(maxUint256)]);
    assert.equal(decodeGrant(TOKEN, wrap(shape, [inner]))!.amount, maxUint256);
    assert.equal(decodeGrant(BAYC, wrap('plain', [wrap(shape, [sfaData(true)])]))!.kind, 'setApprovalForAll');
    // a small grant beside the nested wrapper does not stand in for the large one
    assert.equal(decodeGrant(TOKEN, wrap(shape, [approveData(7n), inner]))!.amount, maxUint256);
    assert.equal(scanGrants(TOKEN, wrap(shape, [approveData(7n), inner])).grants.length, 2);
  });
}

test('grant: other grants inside a multicall are found too (increaseAllowance, Permit2 approve, permit)', () => {
  const inc = encodeFunctionData({ abi, functionName: 'increaseAllowance', args: [SPENDER, 5n] });
  assert.equal(decodeGrant(TOKEN, wrap('plain', [inc]))!.kind, 'increaseAllowance');
  const p2 = encodeFunctionData({ abi, functionName: 'approve', args: [TOKEN, SPENDER, maxUint160, 281474976710655] });
  const g = decodeGrant('0x000000000022D473030F116dDEE9F6B43aC78BA3', wrap('deadline', [p2]))!;
  assert.equal(g.kind, 'permit2Approve');
  assert.equal(g.token, TOKEN);
  const permit = encodeFunctionData({ abi, functionName: 'permit', args: [OWNER, SPENDER, maxUint256, 9999999999n, 27, R, R] });
  assert.equal(decodeGrant(TOKEN, wrap('blockhash', [permit]))!.kind, 'permit');
});

test('grant: a bare ERC-20 approve is still decodeApprove\'s, only the wrapped one is a grant', () => {
  assert.equal(decodeGrant(TOKEN, approveData(maxUint256)), null);
  assert.ok(decodeApprove(TOKEN, approveData(maxUint256)));
});

test('grant: a malformed multicall body is null, not a throw', () => {
  assert.equal(decodeGrant(TOKEN, '0xac9650d8deadbeef'), null);
  assert.equal(decodeGrant(TOKEN, `0x5ae401dc${'00'.repeat(40)}` as `0x${string}`), null);
});

test('typed grant: primary types other than "Permit*" are caught by the shape of the message', () => {
  for (const primaryType of ['ERC20Permit', 'Approve', 'Allowance', 'SetAllowance', 'Whatever']) {
    const g = describeTypedGrant({
      primaryType,
      message: { owner: OWNER, spender: SPENDER, value: maxUint256.toString(), nonce: '0', deadline: '9999999999' },
    })!;
    assert.ok(g, `${primaryType} with a spender and a value is a grant`);
    assert.equal(g.primaryType, primaryType);
    assert.equal(g.spender, SPENDER);
    assert.equal(g.unlimited, true);
  }
});

test('typed grant: a type named for permitting or approving is a grant with a spender and no amount field', () => {
  for (const primaryType of ['Approve', 'ERC20Permit', 'Allowance', 'ApprovalRequest']) {
    const g = describeTypedGrant({ primaryType, message: { owner: OWNER, spender: SPENDER, nonce: '3' } })!;
    assert.ok(g, primaryType);
    assert.equal(g.amount, null);
  }
  // but an unrelated type with a spender field and nothing to spend is not
  assert.equal(describeTypedGrant({ primaryType: 'Greeting', message: { spender: SPENDER, note: 'hi' } }), null);
});

test('typed grant: `operator`, `delegate` and `delegatee` are read as the spender', () => {
  const op = describeTypedGrant({ primaryType: 'Authorize', message: { owner: OWNER, operator: SPENDER, amount: '12' } })!;
  assert.equal(op.spender, SPENDER);
  assert.equal(op.amount, 12n);
  assert.equal(describeTypedGrant({ primaryType: 'X', message: { delegate: SPENDER, allowance: '7' } })!.amount, 7n);
  assert.equal(describeTypedGrant({ primaryType: 'X', message: { delegatee: SPENDER, value: maxUint256.toString() } })!.unlimited, true);
  const all = describeTypedGrant({ primaryType: 'ApprovalForAll', message: { operator: SPENDER, approved: true } })!;
  assert.equal(all.unlimited, true);
  assert.equal(all.amount, null);
  assert.equal(describeTypedGrant({ primaryType: 'ApprovalForAll', message: { operator: SPENDER, approved: false } }), null);
  assert.equal(describeTypedGrant({ primaryType: 'Permit', message: { operator: 'not an address', value: '1' } }), null);
});

test('typed grant: an OFF switch beside a real amount does not cancel the amount', () => {
  const g = describeTypedGrant({ primaryType: 'Permit', message: { spender: SPENDER, value: maxUint256.toString(), approved: false } })!;
  assert.equal(g.unlimited, true);
  assert.ok(describeTypedGrant({ primaryType: 'Whatever', message: { spender: SPENDER, amount: '1', allowed: false } }));
});

test('typed grant: Permit2 shapes still work under an unexpected type name', () => {
  const g = describeTypedGrant({
    primaryType: 'Anything',
    message: { details: { token: TOKEN, amount: maxUint160.toString() }, spender: SPENDER },
  })!;
  assert.equal(g.token, TOKEN);
  assert.equal(g.unlimited, true);
  const t = describeTypedGrant({ primaryType: 'Anything', message: { permitted: [{ token: BAYC, amount: '4' }], spender: SPENDER } })!;
  assert.equal(t.token, BAYC);
  assert.equal(t.amount, 4n);
});

test('typed grant: ordinary typed data stays null (Mail, an Order between maker and taker, no recipient field)', () => {
  assert.equal(describeTypedGrant({ primaryType: 'Mail', message: { from: { name: 'A', wallet: OWNER }, to: { name: 'B', wallet: SPENDER }, contents: 'hi' } }), null);
  assert.equal(describeTypedGrant({
    primaryType: 'Order',
    message: { maker: OWNER, taker: SPENDER, makerAmount: '100', takerAmount: '200', amount: '5', value: '5', nonce: '1', expiry: '9999999999' },
  }), null);
  assert.equal(describeTypedGrant({
    primaryType: 'Order', message: { maker: OWNER, taker: SPENDER, tokenId: '874', price: '1000000000000000000' },
  }), null);
  assert.equal(describeTypedGrant({ primaryType: 'Vote', message: { proposal: '12', support: true } }), null);
  assert.equal(describeTypedGrant({ primaryType: 'Greeting', message: { note: 'spender', value: '1' } }), null);
});

test('grant scan: what it cannot read it says it did not read', () => {
  let deep = approveData(maxUint256);
  for (let i = 0; i < 7; i++) deep = wrap('plain', [deep]);
  assert.deepEqual(scanGrants(TOKEN, deep), { grants: [], unread: true });
  assert.equal(scanGrants(TOKEN, '0xac9650d8deadbeef').unread, true);
  assert.equal(scanGrants(TOKEN, wrap('plain', Array(600).fill('0x12345678'))).unread, true);
  assert.equal(scanGrants(TOKEN, wrap('plain', [transferData])).unread, false);
});

test('notices: a small approve in a batch does not hide a larger one to the same spender', () => {
  const scan = scanGrants(TOKEN, wrap('plain', [approveData(1n), approveData(maxUint256)]));
  const fromCalldata = grantNotices(scan, [], null);
  assert.equal(fromCalldata.length, 1);
  assert.match(fromCalldata[0].what, /ANY AMOUNT/);
  // and when only the small one is in calldata, the event is what counts
  const small = scanGrants(TOKEN, wrap('plain', [approveData(1n)]));
  const fromEvent = grantNotices(small, [{ kind: 'erc20', token: TOKEN, spender: SPENDER, amount: maxUint256 }], null);
  assert.deepEqual(fromEvent.map((n) => n.what), ['SPEND ANY AMOUNT OF THIS TOKEN']);
});

test('notices: one NFT is named by its id, and is not called an amount', () => {
  const scan = scanGrants(BAYC, wrap('plain', [wrap('plain', [approveData(874n)])]));
  const nft = { kind: 'nft' as const, token: BAYC, spender: SPENDER, amount: null, tokenId: '874' };
  assert.deepEqual(grantNotices(scan, [nft], null).map((n) => n.what), ['MOVE NFT #874']);
  // with no simulation both readings of approve(address,uint256) are given
  assert.match(grantNotices(scan, [], null)[0].what, /SPEND 874 .* OR MOVE NFT #874/);
});

test('notices: a handled approve hides its own event and nothing more', () => {
  const handled = { token: TOKEN, spender: SPENDER, amount: 100n };
  const none = { grants: [], unread: false };
  const event = (amount: bigint) => ({ kind: 'erc20' as const, token: TOKEN, spender: SPENDER, amount });
  assert.deepEqual(grantNotices(none, [event(100n)], handled), []);
  assert.equal(grantNotices(none, [event(101n)], handled).length, 1);
  assert.equal(grantNotices(none, [{ kind: 'all', token: TOKEN, spender: SPENDER, amount: null }], handled).length, 1);
});

const A = 'address'; const U = 'uint256';
const f = (type: string, name: string) => ({ type, name });
const DOMAIN = { name: 'USD Coin', version: '2', chainId: 1, verifyingContract: TOKEN };
/** what the window reads: the document after canonicalization */
const read = (types: object, primaryType: string, message: object) =>
  readTypedData(JSON.parse(canonicalizeTypedData({ types, primaryType, domain: DOMAIN, message }, 1)));

const PERMIT_TYPES = { Permit: [f(A, 'owner'), f(A, 'spender'), f(U, 'value'), f(U, 'nonce'), f(U, 'deadline')] };
const UNLIMITED_PERMIT = { owner: OWNER, spender: SPENDER, value: maxUint256.toString(), nonce: 0, deadline: 9 };

test('typed reading: undeclared fields cannot change or remove the permit warning', () => {
  const honest = read(PERMIT_TYPES, 'Permit', UNLIMITED_PERMIT);
  assert.equal(honest.risks[0].kind, 'grant');
  for (const decoy of [
    { details: { token: BAYC, amount: '0' } },
    { allowed: false }, { approved: false },
    { permitted: [{ token: BAYC, amount: '1' }] },
    { operator: OWNER },
  ]) {
    assert.deepEqual(read(PERMIT_TYPES, 'Permit', { ...UNLIMITED_PERMIT, ...decoy }), honest, JSON.stringify(decoy));
  }
  // an amount hidden in an array is not a uint256, so there is nothing to sign
  assert.throws(() => read(PERMIT_TYPES, 'Permit', { ...UNLIMITED_PERMIT, value: [maxUint256.toString()], allowed: false }), /value is not a valid uint256/);
});

test('typed reading: an amount that cannot be read counts as unlimited, not as nothing', () => {
  const g = describeTypedGrant({ primaryType: 'Permit', message: { spender: SPENDER, value: ['5'], allowed: false } })!;
  assert.equal(g.amount, null);
});

test('typed reading: every token of a Permit2 batch is listed', () => {
  const r = read({
    PermitBatch: [f('PermitDetails[]', 'details'), f(A, 'spender'), f(U, 'sigDeadline')],
    PermitDetails: [f(A, 'token'), f('uint160', 'amount'), f('uint48', 'expiration'), f('uint48', 'nonce')],
  }, 'PermitBatch', {
    spender: SPENDER, sigDeadline: 9,
    details: [
      { token: BAYC, amount: '1', expiration: 9, nonce: 0 },
      { token: TOKEN, amount: maxUint160.toString(), expiration: 9, nonce: 0 },
    ],
  });
  const [risk] = r.risks;
  assert.ok(risk.kind === 'grant');
  assert.deepEqual(risk.grant.items, [{ token: BAYC, amount: 1n }, { token: TOKEN, amount: maxUint160 }]);
  assert.equal(risk.grant.token, TOKEN, 'the widest item leads');
  assert.equal(risk.grant.unlimited, true);
});

test('typed reading: an EIP-3009 authorization is a transfer to a named address', () => {
  for (const name of ['TransferWithAuthorization', 'ReceiveWithAuthorization']) {
    const r = read({ [name]: [f(A, 'from'), f(A, 'to'), f(U, 'value'), f(U, 'validAfter'), f(U, 'validBefore'), f('bytes32', 'nonce')] },
      name, { from: OWNER, to: SPENDER, value: '5000000', validAfter: 0, validBefore: 9, nonce: R });
    assert.deepEqual(r, { risks: [{ kind: 'transfer', to: SPENDER, token: undefined, amount: 5_000_000n }], unknown: false });
  }
});

test('typed reading: marketplace orders and relayed calls are named, also when nested', () => {
  const seaport = {
    OrderComponents: [f(A, 'offerer'), f('Item[]', 'offer'), f('Item[]', 'consideration')],
    Item: [f(A, 'token'), f(U, 'startAmount')],
  };
  const order = { offerer: OWNER, offer: [{ token: BAYC, startAmount: 1 }], consideration: [] };
  assert.deepEqual(read(seaport, 'OrderComponents', order).risks, [{ kind: 'order' }]);
  assert.deepEqual(read({ ...seaport, BulkOrder: [f('OrderComponents[2]', 'tree')] }, 'BulkOrder', { tree: [order, order] }).risks, [{ kind: 'order' }]);
  assert.deepEqual(read({ Order: [f(A, 'sellToken'), f(A, 'buyToken')] }, 'Order', { sellToken: TOKEN, buyToken: BAYC }).risks, [{ kind: 'order' }]);
  assert.deepEqual(read({ ForwardRequest: [f(A, 'from'), f(A, 'to'), f(U, 'value'), f('bytes', 'data')] }, 'ForwardRequest',
    { from: OWNER, to: TOKEN, value: 0, data: '0x1234' }).risks, [{ kind: 'call', to: TOKEN }]);
});

test('typed reading: a message it does not know is reported as unknown, never as harmless', () => {
  assert.deepEqual(read({ Mail: [f('string', 'contents')] }, 'Mail', { contents: 'hi' }), { risks: [], unknown: true });
});

test('grant scan: thousands of offsets at one large element are not copied', () => {
  const w = (n: number) => n.toString(16).padStart(64, '0');
  const bomb = (count: number) => `0xac9650d8${w(32)}${w(count)}${w(count * 32).repeat(count)}${w(131072)}${'00'.repeat(131072)}` as `0x${string}`;
  const started = Date.now();
  assert.equal(scanGrants(TOKEN, bomb(4000)).unread, true);
  assert.equal(scanGrants(TOKEN, bomb(400)).unread, true);
  assert.ok(Date.now() - started < 1500);
});

test('notices: the widest permission comes first', () => {
  const other = '0x5555555555555555555555555555555555555555' as const;
  const small = encodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), functionName: 'approve', args: [other, 1n] });
  const [first] = grantNotices(scanGrants(TOKEN, wrap('plain', [small, approveData(maxUint256)])), [], null);
  assert.equal(first.spender, SPENDER);
});

test('grant scan: a DAI permit is read when its switch is any nonzero word', () => {
  const abi = parseAbi(['function permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)']);
  const zero = `0x${'0'.repeat(64)}` as const;
  const make = (on: boolean) => encodeFunctionData({ abi, functionName: 'permit', args: [SPENDER, SPENDER, 0n, 0n, on, 27, zero, zero] });
  const at = 10 + 64 * 5;
  const two = `${make(true).slice(0, at - 1)}2${make(true).slice(at)}` as `0x${string}`;
  assert.equal(scanGrants(TOKEN, two).grants[0]?.kind, 'daiPermit');
  assert.equal(scanGrants(TOKEN, make(false)).grants.length, 0);
});
