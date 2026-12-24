import test from 'node:test';
import assert from 'node:assert/strict';
import { mergePools, parsePools } from '../src/pools.js';

const pool = (...endpoints: string[]) => ({ endpoints, epoch: 0 });

test('pools: a window that changed nothing keeps the node another window added', () => {
  const base = { 1: pool('a'), 8453: pool('b') };
  assert.deepEqual(mergePools(base, base, { 1: pool('a', 'new'), 8453: pool('b') }),
    { 1: pool('a', 'new'), 8453: pool('b') });
});

test('pools: each window wins on the chain it changed, removals included', () => {
  const base = { 1: pool('a', 'x'), 8453: pool('b'), 9: pool('gone') };
  const mine = { 1: pool('a'), 8453: pool('b') };
  assert.deepEqual(mergePools(mine, base, { 1: pool('a', 'x'), 8453: pool('b', 'y'), 9: pool('gone') }),
    { 1: pool('a'), 8453: pool('b', 'y') });
});

test('pools: stored junk is dropped', () => {
  assert.deepEqual(parsePools('nope'), {});
  assert.deepEqual(parsePools('{"1":{"endpoints":["a"],"epoch":0},"2":null,"3":5}'), { 1: pool('a') });
});
