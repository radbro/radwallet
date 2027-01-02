import type { SentTx } from '@radwallet/core';
import type { HistoryEntry } from './history.js';

export type Attempt = HistoryEntry & { signed?: SentTx };

export function activityRows(entries: HistoryEntry[], signed: SentTx[]): Attempt[] {
  const byHash = new Map<string, SentTx>();
  for (const tx of signed) {
    if (!tx || !/^0x[\da-f]{64}$/i.test(tx.hash) || !/^0x[\da-f]{40}$/i.test(tx.from)
      || !Number.isSafeInteger(tx.nonce) || tx.nonce < 0 || !/^0x[\da-f]{1,64}$/i.test(tx.value)
      || (tx.to !== undefined && !/^0x[\da-f]{40}$/i.test(tx.to))) continue;
    byHash.set(tx.hash.toLowerCase(), tx);
  }
  return entries.map(entry => {
    const tx = byHash.get(entry.hash.toLowerCase());
    // Do not expose the relationship between stealth accounts and ordinary sends.
    if (entry.status === 'demo' || entry.kind === 'stealth' || !tx || tx.chainId !== entry.chainId) return entry;
    return { ...entry, signed: tx };
  });
}

/** History is newest first. Grouping is read-only and never settles a sibling. */
export function activityGroups(entries: Attempt[]) {
  const groups = new Map<string, Attempt[]>();
  for (const entry of entries) {
    const tx = entry.signed;
    const key = tx ? `${tx.chainId}:${tx.from.toLowerCase()}:${tx.nonce}` : `${entry.chainId}:${entry.hash}`;
    const rows = groups.get(key);
    if (rows) rows.push(entry);
    else groups.set(key, [entry]);
  }
  return Array.from(groups, ([key, rows]) => {
    const mined = rows.filter(row => row.status === 'confirmed' || row.status === 'failed');
    // Older versions could apply a replacement receipt to the original. Never
    // pick a winner on that evidence alone or if two receipts disagree.
    const winner = mined.length === 1 && mined[0].receiptAt ? mined[0] : undefined;
    const pending = rows.find(row => row.status === 'pending');
    return { key, rows, winner, pending, conflict: mined.length > 0 && !winner };
  });
}
