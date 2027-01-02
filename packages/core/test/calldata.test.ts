import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAbiParameters, encodeFunctionData, erc20Abi, maxUint160, maxUint256, parseAbi, type Hex } from 'viem';
import { inspectCalldata } from '../src/calldata.js';

const factory = '0x008EbCCaE39d001200c3003c3225ce0A00690066';
const salt = `0x${'00'.repeat(31)}ab` as Hex;
function clone(name: string, symbol: string, suffix = ''): Hex {
  const args = encodeAbiParameters([{ type: 'string' }, { type: 'string' }, { type: 'bytes32' }],
    [name, symbol, salt]);
  return `0x7e734c5a${args.slice(2)}${suffix}`;
}
const example = clone('InkTest', 'INKTEST', '00aAbb01');

test('Ink clone inspection preserves the four-byte suffix and leading salt zeros', () => {
  assert.deepEqual(inspectCalldata(57073, factory, example), {
    kind: 'clone', bytes: 232, selector: '0x7e734c5a', name: 'InkTest',
    symbol: 'INKTEST', salt, trailing: '0x00aAbb01',
  });
});

test('the suffix starts after both padded strings, even for empty or multibyte strings', () => {
  const name = '字'.repeat(22);
  for (const suffix of ['', '00', '01'.repeat(35)]) {
    const call = inspectCalldata(57073, factory.toLowerCase(), clone(name, '', suffix));
    assert.equal(call?.kind, 'clone');
    assert.equal(call.name, name);
    assert.equal(call.symbol, '');
    assert.equal(call.trailing, '0x' + suffix);
  }
});

test('a different chain, address or selector cannot identify the factory', () => {
  assert.equal(inspectCalldata(1, factory, example)?.kind, 'generic');
  assert.equal(inspectCalldata(57073, factory.slice(0, -1) + '7', example)?.kind, 'generic');
  assert.equal(inspectCalldata(57073, undefined, example)?.kind, 'generic');
  assert.equal(inspectCalldata(57073, factory, '0x12345678')?.kind, 'generic');
});

test('truncated data, invalid UTF-8, aliased offsets and dirty padding have no decoded fields', () => {
  for (const data of [
    '0x7e734c5a', example.slice(0, -10), example.replace('496e6b', 'ff6e6b'),
    example.replace('a0' + salt.slice(2), '60' + salt.slice(2)), example.slice(0, -10) + '01',
  ]) {
    const result = inspectCalldata(57073, factory, data as Hex);
    assert.equal(result?.kind, 'undecoded');
    assert.ok(!('name' in result));
  }
});

test('generic data counts only whole bytes and needs four bytes for a selector', () => {
  for (const data of [undefined, '0x', '0x12', '0x123456'] as const) {
    assert.deepEqual(inspectCalldata(57073, factory, data), {
      kind: 'generic', bytes: data ? (data.length - 2) / 2 : 0, selector: null,
    });
  }
  assert.equal(inspectCalldata(57073, factory, '0x123'), null);
  assert.equal(inspectCalldata(57073, factory, '0xgg'), null);
});

const usdc = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const nft = '0xABCDB5710B88f456fED1e99025379e2969F29610';
const who = '0x1111111111111111111111111111111111111111';
const other = '0x2222222222222222222222222222222222222222';

function read(data: Hex, target: string = other, chain = 1) {
  const result = inspectCalldata(chain, target, data);
  assert.equal(result?.kind, 'decoded');
  return result.summary;
}

const transfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [who, 1_234_567n] });

test('transfers use exact local token units only for the matching chain and address', () => {
  assert.deepEqual(read(transfer, usdc).fields, [['Recipient', who], ['Amount', '1.234567 USDC']]);
  assert.equal(read(transfer, usdc, 8453).fields[1][1], '1234567 raw units');
  assert.equal(read(('0x' + transfer.slice(2).toUpperCase()) as Hex).action, 'Transfer tokens');
  assert.equal(inspectCalldata(1, undefined, transfer)?.kind, 'generic', 'init code is not a function call');
  assert.equal(inspectCalldata(1, '0xff', transfer)?.kind, 'generic');
});

test('shared approve and transferFrom selectors do not guess whether the number is an NFT ID', () => {
  for (const data of [
    encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [who, 42n] }),
    encodeFunctionData({ abi: erc20Abi, functionName: 'transferFrom', args: [who, other, 42n] }),
  ]) {
    assert.deepEqual(read(data).fields.at(-1), ['Raw amount or NFT ID', '42']);
    assert.deepEqual(read(data, nft).fields.at(-1), ['NFT ID', '42']);
    assert.equal(read(data, usdc).fields.at(-1)?.[1], '0.000042 USDC');
  }
});

test('highlight unlimited and zero limits without presenting NFT IDs as amounts', () => {
  for (const revoke of [true, false]) {
    const value = revoke ? 0n : maxUint256;
    const label = revoke ? '0 · revoke' : 'Unlimited';
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [who, value] });
    assert.deepEqual(read(approve, usdc).fields[1], ['Limit', label]);
    assert.deepEqual(read(approve, nft).fields[1], ['NFT ID', String(value)]);
    assert.deepEqual(read(approve).fields[1], ['Raw amount or NFT ID', String(value)]);
    const permit = encodeFunctionData({ abi: parseAbi(['function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)']),
      functionName: 'permit', args: [who, other, value, 123n, 27, salt, salt] });
    assert.deepEqual(read(permit).fields[2], ['Limit', label]);
    const permit2 = encodeFunctionData({ abi: parseAbi(['function approve(address,address,uint160,uint48)']),
      functionName: 'approve', args: [usdc, who, revoke ? 0n : maxUint160, 123] });
    assert.deepEqual(read(permit2).fields[2], ['Limit', label]);
  }
});

test('collection permissions distinguish a grant from a revocation and reject noncanonical booleans', () => {
  const abi = parseAbi(['function setApprovalForAll(address,bool)']);
  const data = encodeFunctionData({ abi, functionName: 'setApprovalForAll', args: [who, true] });
  assert.match(read(data).action, /entire collection/);
  assert.match(read(encodeFunctionData({ abi, functionName: 'setApprovalForAll', args: [who, false] })).action, /Revoke/);
  assert.equal(inspectCalldata(1, other, (data.slice(0, -1) + '2') as Hex)?.kind, 'undecoded');
});

test('safe transfers show ERC-721 IDs and ERC-1155 quantities separately', () => {
  const common = [who, other, 91n] as const;
  const erc721 = encodeFunctionData({ abi: parseAbi(['function safeTransferFrom(address,address,uint256)']),
    functionName: 'safeTransferFrom', args: common });
  const erc1155 = encodeFunctionData({ abi: parseAbi(['function safeTransferFrom(address,address,uint256,uint256,bytes)']),
    functionName: 'safeTransferFrom', args: [...common, 3n, '0xabcd'] });
  assert.deepEqual(read(erc721).fields, [['From', who], ['Recipient', other], ['Token ID', '91']]);
  assert.deepEqual(read(erc1155).fields.slice(2), [['Token ID', '91'], ['Quantity', '3'], ['Extra data', '2 bytes']]);
});

test('permit amounts, expiry and DAI-style switches are distinct', () => {
  const permit = encodeFunctionData({ abi: parseAbi(['function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)']),
    functionName: 'permit', args: [who, other, 2_000_000n, 9999n, 27, salt, salt] });
  assert.deepEqual(read(permit, usdc).fields, [
    ['Owner', who], ['Spender', other], ['Limit', '2 USDC'], ['Deadline (Unix)', '9999'],
  ]);
  for (const enabled of [false, true]) {
    const data = encodeFunctionData({ abi: parseAbi(['function permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)']),
      functionName: 'permit', args: [who, other, 1n, 123n, enabled, 27, salt, salt] });
    assert.deepEqual(read(data).fields[2], ['Limit', enabled ? 'Unlimited' : 'Revoke']);
  }
  const permit2 = encodeFunctionData({ abi: parseAbi(['function approve(address,address,uint160,uint48)']),
    functionName: 'approve', args: [usdc, who, 3_000_000n, 123] });
  assert.deepEqual(read(permit2).fields.slice(1), [['Spender', who], ['Limit', '3 USDC'], ['Expiry (Unix)', '123']]);
});

test('V2 and V3 swap summaries use the output token for the minimum and show zero limits', () => {
  const exact = encodeFunctionData({ abi: parseAbi(['function swapExactTokensForTokens(uint256,uint256,address[],address,uint256)']),
    functionName: 'swapExactTokensForTokens', args: [5n, 990_001n, [other, usdc], who, 9999n] });
  assert.deepEqual(read(exact).fields.slice(0, 3), [
    ['Input', '5 raw units'], ['Minimum output', '0.990001 USDC'], ['Recipient', who],
  ]);
  const single = encodeFunctionData({ abi: parseAbi(['function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))']),
    functionName: 'exactInputSingle', args: [[usdc, other, 500, who, 2_000_000n, 0n, 0n]] });
  assert.deepEqual(read(single).fields.slice(0, 2), [['Input', '2 USDC'], ['Minimum output', '0 · no minimum']]);
  const pathCall = (path: Hex) => encodeFunctionData({ abi: parseAbi(['function exactInput((bytes,address,uint256,uint256,uint256))']),
    functionName: 'exactInput', args: [[path, who, 444n, 5n, 1_000_000n]] });
  const packed = read(pathCall(`${other}0001f4${who.slice(2)}0001f4${usdc.slice(2)}`));
  assert.deepEqual(packed.fields[1], ['Minimum output', '1 USDC']);
  assert.equal(packed.fields[3][1], [other, who, usdc.toLowerCase()].join(' → '));
  assert.deepEqual(packed.fields.at(-1), ['Deadline (Unix)', '444']);
  assert.equal(inspectCalldata(1, other, pathCall(`${other}00`))?.kind, 'undecoded');
});

function multi(parts: Hex[]) {
  return encodeFunctionData({ abi: parseAbi(['function multicall(bytes[])']), functionName: 'multicall', args: [parts] });
}

test('multicalls preserve order and unknown children and enforce one depth and count budget', () => {
  const batch = encodeFunctionData({ abi: parseAbi(['function multicall(uint256,bytes[])']),
    functionName: 'multicall', args: [1234n, [multi([transfer]), '0xdeadbeef']] });
  const summary = read(batch);
  assert.deepEqual(summary.fields, [['Deadline (Unix)', '1234']]);
  assert.equal(summary.calls?.[0].calls?.[0].action, 'Transfer tokens');
  assert.deepEqual(summary.calls?.[1], { action: 'Unknown call', fields: [['Selector', '0xdeadbeef']] });
  for (const over of [multi([batch]), multi(Array(17).fill(transfer)),
    multi([multi(Array(8).fill(transfer)), multi(Array(8).fill(transfer))])]) {
    assert.equal(inspectCalldata(1, who, over)?.kind, 'undecoded');
  }
});

test('do not infer intent from clipped, dirty, padded, oversized or overlapping calldata', () => {
  const batch = multi([transfer, transfer]);
  for (const data of [transfer.slice(0, -2), transfer + '00', transfer.slice(0, 10) + 'f' + transfer.slice(11),
    multi([transfer, `${transfer}aa`]), batch.slice(0, 202) + batch.slice(138, 202) + batch.slice(266),
    batch.slice(0, 74) + 'f'.repeat(64) + batch.slice(138)]) {
    assert.equal(inspectCalldata(1, other, data as Hex)?.kind, 'undecoded');
  }
  assert.equal(inspectCalldata(1, other, `${transfer}${'00'.repeat(16_384)}`)?.kind, 'limited');
});
