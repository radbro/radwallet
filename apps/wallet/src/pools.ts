/**
 * Several wallet windows edit one stored set of node pools.
 *
 * Each window used to save its whole copy with every preference change, so a
 * window opened earlier erased a node that another had just added.
 */
import type { RpcPoolState } from '@radwallet/core';

export type Pools = Record<number, RpcPoolState>;

const same = (a?: RpcPoolState, b?: RpcPoolState): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * `mine` is this window's copy, `base` is what it last read or wrote, `disk` is
 * what is stored now. A chain this window changed since `base` is taken from
 * `mine`; every other chain is taken from `disk`.
 */
export function mergePools(mine: Pools, base: Pools, disk: Pools): Pools {
  const out: Pools = {};
  for (const key of new Set([...Object.keys(mine), ...Object.keys(disk)])) {
    const id = Number(key);
    const pick = same(mine[id], base[id]) ? disk[id] ?? mine[id] : mine[id];
    if (pick) out[id] = pick;
  }
  return out;
}

export function parsePools(raw: string | null): Pools {
  try {
    const p: unknown = JSON.parse(raw ?? '{}');
    if (!p || typeof p !== 'object') return {};
    return Object.fromEntries(Object.entries(p).filter(([, v]) => Array.isArray((v as RpcPoolState)?.endpoints)));
  } catch {
    return {};
  }
}
