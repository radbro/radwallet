/**
 * Local transaction history. Stored on-device only — the wallet remembers
 * what IT signed; it never asks an indexer API about you. Status comes from
 * your own RPC via getTransactionReceipt when you open the screen.
 */
import { maybeSentHash } from '@radwallet/core';
import { withWindowLock } from './shared.js';
import { kv } from './storage.js';

export interface HistoryEntry {
  hash: string;
  chainId: number;
  kind: 'send' | 'swap' | 'dapp' | 'stealth';
  to?: string;
  origin?: string;
  ts: number;
  /** replaced: another transaction used its nonce, so it can never confirm (see replaced.ts) */
  status: 'pending' | 'confirmed' | 'failed' | 'replaced' | 'demo';
  /** the chain time, in ms, at the first look that found the nonce used and this transaction missing */
  usedSince?: number;
}

const KEY = 'history';
const MAX = 100;

async function load(): Promise<HistoryEntry[]> {
  const raw = await kv.get(KEY);
  try {
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list as HistoryEntry[] : [];
  } catch {
    return [];
  }
}

let queue: Promise<void> = Promise.resolve();

/**
 * One change of the list at a time. Two windows that each read it, change it
 * and write it back would lose the first one's row. The lock covers every wallet
 * page and the background; the queue covers a browser without Web Locks.
 *
 * It never throws. A row is written after a transaction has left, so a full disk
 * must not make a payment that was sent look like one that failed.
 */
function change(edit: (list: HistoryEntry[]) => boolean, onFailure?: () => void): Promise<void> {
  const run = queue.then(() => withWindowLock('radwallet:history', async () => {
    const list = await load();
    if (edit(list)) await kv.set(KEY, JSON.stringify(list.slice(0, MAX)));
  })).catch((e) => {
    console.warn('ACTIVITY was not saved', e);
    onFailure?.();
  });
  queue = run;
  return run;
}

export function recordTx(entry: Omit<HistoryEntry, 'ts' | 'status'> & { status?: HistoryEntry['status'] }, onFailure?: () => void): Promise<void> {
  return change((list) => {
    // the background records a send too, so a popup that closed early loses nothing
    if (list.some((e) => e.hash === entry.hash)) return false;
    list.unshift({ ts: Date.now(), status: entry.status ?? 'pending', ...entry });
    return true;
  }, onFailure);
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

export function updateStatus(hash: string, status: HistoryEntry['status'], onFailure?: () => void): Promise<void> {
  return change((list) => {
    const hit = list.find((e) => e.hash === hash);
    if (!hit || hit.status === status) return false;
    hit.status = status;
    return true;
  }, onFailure);
}

/** Change one saved row in place, from what is stored now and not from what a screen read earlier. */
export function editRow(hash: string, edit: (row: HistoryEntry) => void, onFailure?: () => void): Promise<void> {
  return change((list) => {
    const hit = list.find((e) => e.hash === hash);
    if (!hit) return false;
    const before = JSON.stringify(hit);
    edit(hit);
    return JSON.stringify(hit) !== before;
  }, onFailure);
}
