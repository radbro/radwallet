/**
 * Has another transaction taken this one's place?
 *
 * A nonce is used once. When the chain has used it and this transaction is
 * nowhere, it can never confirm, and a row that says "pending" would wait for
 * ever. The opposite mistake costs money: a payment that DID land and reads as
 * replaced invites a second one. So a missing receipt is never enough.
 * Measured on the default Ethereum nodes: two of three had dropped receipts
 * that were 29 days old, and all three still found the transaction itself.
 *
 * This is not a vote like `agreedAnswer`. Every host that answers is heard, because one that
 * HAS the transaction settles the question against all the others, and one that
 * does not call the nonce final yet is reason enough to wait.
 */
import { NoAgreement } from './agree.js';
import { chainClient } from './tokens.js';

export type NonceOutcome =
  /** the nonce is free, or a node knows the transaction */
  | { state: 'open' }
  /** used and missing, but the block that used it can still be replaced */
  | { state: 'waiting' }
  /**
   * used and missing, and these nodes do not serve finalized state (Robinhood,
   * most of Arbitrum). The times are the chain's own, in ms, as the hosts gave
   * them: a clock on this device can jump, and two looks must really be apart.
   * Count from the latest of one look to the earliest of the next, so that one
   * host with a wrong time cannot shorten the wait.
   */
  | { state: 'unproven'; earliest: number; latest: number }
  /** used in a finalized block, and no host has the transaction */
  | { state: 'replaced' };

type Look = 'free' | 'found' | 'nonfinal' | 'waiting' | 'final' | { at: number };

async function look(
  endpoint: string, chainId: number, tx: { from: `0x${string}`; nonce: number; hash: `0x${string}` },
): Promise<Look> {
  const c = chainClient(endpoint, chainId);
  // The count comes first. A lookup that is asked later must know whatever used it.
  const count = async (tag: 'latest' | 'finalized') => {
    const value = await c.request({ method: 'eth_getTransactionCount', params: [tx.from, tag] }).catch(() => null);
    return typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value) ? BigInt(value) : null;
  };
  const latest = await count('latest');
  const final = latest !== null && latest > tx.nonce ? await count('finalized') : null;
  // A failed read cannot erase evidence from the same host. Only two explicit
  // nulls and a valid count can establish that this host missed the transaction.
  const replies = await Promise.all((['eth_getTransactionByHash', 'eth_getTransactionReceipt'] as const)
    .map((method) => c.request({ method, params: [tx.hash] } as never).catch(() => undefined)));
  if (replies.some((x) => x !== null && typeof x === 'object')) return 'found';
  if (latest === null || replies.some((x) => x !== null)) {
    // A partial answer can veto finality but cannot count as a miss.
    if (final !== null && final <= tx.nonce) return 'nonfinal';
    throw new Error('that node gave no usable answer');
  }
  if (latest <= tx.nonce) return 'free';
  if (final === null) return { at: Number((await c.getBlock({ blockTag: 'latest' })).timestamp) * 1000 };
  return final > tx.nonce ? 'final' : 'waiting';
}

/** Two hosts must miss the transaction, or the only host in the pool. It throws when they do not settle it. */
export async function nonceOutcome(
  endpoints: string[],
  chainId: number,
  tx: { from: `0x${string}`; nonce: number; hash: `0x${string}` },
): Promise<NonceOutcome> {
  const hosts = new Map<string, string>();
  for (const e of endpoints) if (!hosts.has(new URL(e).host)) hosts.set(new URL(e).host, e);
  const looks = (await Promise.allSettled([...hosts.values()].map((e) => look(e, chainId, tx))))
    .flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const needed = Math.min(2, Math.max(1, hosts.size));
  if (looks.includes('found')) return { state: 'open' };
  const gone = looks.filter((x) => x !== 'free' && x !== 'nonfinal');
  if (gone.length < needed) {
    if (looks.filter((x) => x === 'free').length >= needed) return { state: 'open' };
    throw new NoAgreement('your nodes do not settle what happened to this transaction');
  }
  if (looks.includes('nonfinal') || gone.includes('waiting')) return { state: 'waiting' };
  if (gone.includes('final')) return { state: 'replaced' };
  const times = gone.map((x) => (x as { at: number }).at);
  return { state: 'unproven', earliest: Math.min(...times), latest: Math.max(...times) };
}
