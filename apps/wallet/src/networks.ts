/**
 * Several wallet windows edit one stored list of custom networks.
 *
 * Each window used to save its whole list with every preference change, so a
 * window opened earlier erased a network that another had just added, or
 * brought back one that another had removed.
 */
import { parseCustomChains, type CustomChainConfig } from '@radwallet/core';

const same = (a: CustomChainConfig, b: CustomChainConfig): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * `mine` is this window's list, `base` is what it last read or wrote, `disk` is
 * what is stored now. A network this window changed since `base` is taken from
 * `mine`, every other one from `disk`. A removal wins over an edit: a node its
 * owner removed must not come back because another window switched it on or off.
 */
export function mergeNetworks(
  mine: CustomChainConfig[], base: CustomChainConfig[], disk: CustomChainConfig[],
): CustomChainConfig[] {
  const find = (list: CustomChainConfig[], id: number) => list.find((n) => n.id === id);
  const out: CustomChainConfig[] = [];
  for (const id of new Set([...disk, ...mine].map((n) => n.id))) {
    const m = find(mine, id);
    const b = find(base, id);
    const d = find(disk, id);
    if (b && (!m || !d)) continue;
    const pick = m && d && b && same(m, b) ? d : m ?? d;
    if (pick) out.push(pick);
  }
  return out;
}

export function parseNetworks(raw: string | null): CustomChainConfig[] {
  try { return parseCustomChains(JSON.parse(raw ?? '[]')); } catch { return []; }
}
