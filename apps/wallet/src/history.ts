/**
 * Local transaction history. Stored on-device only — the wallet remembers
 * what IT signed; it never asks an indexer API about you. Status comes from
 * your own RPC via getTransactionReceipt when you open the screen.
 */
import type { ReplacementReturnType } from 'viem';
import { findSent } from './sent.js';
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
  /** Recorded by the rescue UI. A zero-value self-send alone does not prove intent. */
  replacement?: 'speed-up' | 'cancel';
  /** First time this wallet saw a receipt for this exact hash, not a block timestamp. */
  receiptAt?: number;
  observedReplacement?: { hash: string; status: 'confirmed' | 'failed'; seenAt: number };
}

// A replacement can resolve the original viem receipt wait. Never apply that
// receipt to the original hash, even if the replacement succeeded.
export function receiptStatus(hash: string, receipt: { transactionHash: string; status: string }) {
  if (typeof receipt?.transactionHash !== 'string' || receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) return 'unavailable';
  return receipt.status === 'success' ? 'confirmed' : receipt.status === 'reverted' ? 'failed' : 'unavailable';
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
    if (!hit || (hit.status === status && hit.receiptAt)) return false;
    hit.status = status;
    if (status === 'confirmed' || status === 'failed') {
      hit.receiptAt = Date.now();
      delete hit.observedReplacement;
    } else delete hit.receiptAt;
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

/**
 * A node can see a replacement the wallet did not sign. Keep only the observed
 * hash and receipt result. This must never settle the original or become a
 * signing record. checkReplaced still requires independent nonce evidence.
 */
export async function observeReplacement(chainId: number, hash: string, event: ReplacementReturnType): Promise<void> {
  const original = await findSent(hash).catch(() => null);
  const { transaction: tx, transactionReceipt: receipt, replacedTransaction: old } = event;
  if (!original || original.chainId !== chainId || tx.chainId !== chainId ||
    !Number.isSafeInteger(original.nonce) || original.nonce < 0 ||
    old.hash?.toLowerCase() !== hash.toLowerCase() || !/^0x[\da-f]{64}$/i.test(tx.hash) ||
    tx.hash.toLowerCase() === hash.toLowerCase() || !/^0x[\da-f]{40}$/i.test(original.from) ||
    tx.from?.toLowerCase() !== original.from.toLowerCase() || receipt.from?.toLowerCase() !== original.from.toLowerCase() ||
    tx.nonce !== original.nonce || !/^0x[\da-f]{64}$/i.test(tx.blockHash ?? '') ||
    tx.blockHash !== receipt.blockHash || tx.blockNumber == null || tx.blockNumber !== receipt.blockNumber) return;
  const status = receiptStatus(tx.hash, receipt);
  if (status === 'unavailable') return;
  await editRow(hash, row => {
    if (row.chainId !== chainId || row.kind === 'stealth' || (row.status !== 'pending' && row.status !== 'replaced')) return;
    row.observedReplacement = { hash: tx.hash, status, seenAt: Date.now() };
  });
}
