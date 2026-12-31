import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAbiParameters, type Hex } from 'viem';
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
