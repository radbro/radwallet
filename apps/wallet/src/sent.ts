/**
 * A record of what this wallet signed, kept on this device.
 *
 * Speeding up or cancelling a stuck transaction means signing a new one at the
 * same nonce. That new one is built from THIS record, never from what an RPC
 * says about the hash: a node can answer a different payload for the same hash
 * and the wallet would sign it from the user's key. If there is no record
 * (the transaction predates it, or came from somewhere else), the wallet says
 * so and sends nothing.
 *
 * Not a secret: it holds public transaction fields only.
 */
import type { SentTx } from '@radwallet/core';
import { kv } from './storage.js';

const KEY = 'sentTxs';
const MAX = 100;
const LOCK_NAME = 'radwallet-sent-txs';

interface LockManagerLike {
  request<T>(name: string, options: { mode: 'exclusive' }, cb: () => Promise<T>): Promise<T>;
}

let localQueue: Promise<unknown> = Promise.resolve();

function withLocalQueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = localQueue.then(fn, fn);
  localQueue = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Two sends close together each read the list, add themselves and write it
 * back; without this the second write erased the first (measured: 1 of 2
 * records kept). Web Locks serialise across the popup, the worker and other
 * wallet pages; the queue covers a runtime without them.
 */
function withSentLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined'
    ? undefined
    : (navigator as Navigator & { locks?: LockManagerLike }).locks;
  if (locks?.request) return locks.request<T>(LOCK_NAME, { mode: 'exclusive' }, () => withLocalQueue(fn));
  return withLocalQueue(fn);
}

export async function listSent(): Promise<SentTx[]> {
  const raw = await kv.get(KEY);
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as SentTx[]) : [];
  } catch {
    return [];
  }
}

export function rememberSent(sent: SentTx): Promise<void> {
  return withSentLock(async () => {
    const list = await listSent();
    const hash = sent.hash.toLowerCase();
    const next = [sent, ...list.filter((s) => s.hash.toLowerCase() !== hash)];
    await kv.set(KEY, JSON.stringify(next.slice(0, MAX)));
  });
}

export async function findSent(hash: string): Promise<SentTx | null> {
  const want = hash.toLowerCase();
  const list = await listSent();
  return list.find((s) => s.hash.toLowerCase() === want) ?? null;
}
