import test from 'node:test';
import assert from 'node:assert/strict';
import { explorerAddressUrl, explorerTokenUrl, explorerTxUrl } from '@radwallet/core';
import { mergeNetworks, parseNetworks } from '../src/networks.js';

const net = (id: number, extra: object = {}) => ({
  id, name: `Net ${id}`, nativeSymbol: 'ETH', endpoint: `https://n${id}.example/`, testnet: true, ...extra,
});
const [A, B, C] = [net(777001), net(777002), net(777003)];
const off = (n: ReturnType<typeof net>) => ({ ...n, enabled: false });

test('networks: a window that changed nothing takes what another window stored', () => {
  assert.deepEqual(mergeNetworks([A], [A], [A, B]), [A, B]);
  assert.deepEqual(mergeNetworks([A, B], [A, B], [B]), [B]);
  assert.deepEqual(mergeNetworks([A], [A], [off(A)]), [off(A)]);
});

test('networks: changes made in two windows are both kept', () => {
  assert.deepEqual(mergeNetworks([A, C], [A], [A, B]), [A, B, C]);
  assert.deepEqual(mergeNetworks([off(A), B], [A, B], [A, off(B)]), [off(A), off(B)]);
  assert.deepEqual(mergeNetworks([B], [A, B], [A, B, C]), [B, C]);
});

test('networks: a removal wins over a switch made in another window', () => {
  assert.deepEqual(mergeNetworks([off(A)], [A], []), []);
  assert.deepEqual(mergeNetworks([], [A], [off(A)]), []);
});

test('networks: a network removed and then added again is new', () => {
  assert.deepEqual(mergeNetworks([A], [], []), [A]);
});

test('networks: stored junk, duplicates and built-in chains are dropped', () => {
  assert.deepEqual(parseNetworks(null), []);
  assert.deepEqual(parseNetworks('nope'), []);
  assert.deepEqual(parseNetworks('{"id":1}'), []);
  assert.deepEqual(parseNetworks(JSON.stringify([A, null, { ...A, name: 'again' }, net(1), off(B)])).map((n) => [n.id, n.enabled]),
    [[A.id, undefined], [B.id, false]]);
});

test('networks: a transaction on a removed network has no explorer link, and does not throw', () => {
  assert.equal(explorerTxUrl(777001, '0xabc'), null);
  assert.equal(explorerAddressUrl(777001, '0xabc'), null);
  assert.equal(explorerTokenUrl(777001, '0xabc'), null);
});
