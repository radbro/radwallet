/**
 * Local transaction history. Stored on-device only — the wallet remembers
 * what IT signed; it never asks an indexer API about you. Status comes from
 * your own RPC via getTransactionReceipt when you open the screen.
 */
import { maybeSentHash } from '@radwallet/core';
import { kv } from './storage.js';

export interface HistoryEntry {
  hash: string;
  chainId: number;
  kind: 'send' | 'swap' | 'dapp' | 'stealth';
  to?: string;
  origin?: string;
  ts: number;
  status: 'pending' | 'confirmed' | 'failed' | 'demo';
}

const KEY = 'history';
const MAX = 100;

async function load(): Promise<HistoryEntry[]> {
  const raw = await kv.get(KEY);
  try {
    return raw ? (JSON.parse(raw) as HistoryEntry[]) : [];
  } catch {
    return [];
  }
}

async function save(list: HistoryEntry[]): Promise<void> {
  await kv.set(KEY, JSON.stringify(list.slice(0, MAX)));
}

export async function recordTx(entry: Omit<HistoryEntry, 'ts' | 'status'> & { status?: HistoryEntry['status'] }): Promise<void> {
  const list = await load();
  // the background records a send too, so a popup that closed early loses nothing
  if (list.some((e) => e.hash === entry.hash)) return;
  list.unshift({ ts: Date.now(), status: entry.status ?? 'pending', ...entry });
  await save(list);
}

/**
 * A broadcast that ended without a clear answer is a transaction that may be on
 * its way, so a screen keeps its hash and records it, and never offers the same
 * payment again as if nothing had left. Any other failure still throws.
 */
export async function settleBroadcast(
  send: Promise<`0x${string}`>,
): Promise<{ hash: `0x${string}`; unsure: boolean }> {
  try {
    return { hash: await send, unsure: false };
  } catch (e) {
    const hash = maybeSentHash(e);
    if (!hash) throw e;
    return { hash, unsure: true };
  }
}

export const UNSURE_TEXT = 'the node gave no clear answer. the transaction may be on its way. check it in ACTIVITY before you send again.';

export async function listHistory(): Promise<HistoryEntry[]> {
  return load();
}

export async function updateStatus(hash: string, status: HistoryEntry['status']): Promise<void> {
  const list = await load();
  const hit = list.find((e) => e.hash === hash);
  if (hit && hit.status !== status) {
    hit.status = status;
    await save(list);
  }
}
