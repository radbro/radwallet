/**
 * One stored value that several open wallet windows edit.
 *
 * Each window keeps its own copy. Saving that copy whole erased what another
 * window had stored since, so a save here reads storage again, keeps only what
 * THIS window changed since it last read or wrote, and tells the others.
 */
import type { KnownToken } from '@radwallet/core';

/** one window, or the background worker, at a time reads, merges and writes */
export function withWindowLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : (navigator as unknown as {
    locks?: { request<R>(name: string, run: () => Promise<R>): Promise<R> };
  }).locks;
  return locks?.request ? locks.request(name, fn) : fn();
}

export interface SharedValue<T> {
  /** store this window's changes, and take the ones other windows stored */
  save(): Promise<void>;
  /** say what this window has just read from storage */
  setBase(base: T): void;
}

export function sharedValue<T>(key: string, storage: {
  get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void>;
}, o: {
  base: T;
  parse(raw: string | null): T;
  mine(): T;
  merge(mine: T, base: T, disk: T): T;
  /** called only when the merged value differs from this window's own */
  adopt(next: T): void;
  /** false keeps this window on the copy it opened with */
  follows?: boolean;
}): SharedValue<T> {
  const name = `radwallet:${key}`;
  const same = (a: T, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(name);
  let base = o.base;
  let queue: Promise<unknown> = Promise.resolve();

  function take(disk: T): void {
    if (o.follows === false) return;
    // an edit made while storage was read or written is still this window's own
    const next = o.merge(o.mine(), base, disk);
    base = disk;
    if (!same(next, o.mine())) o.adopt(next);
  }
  function enqueue(run: () => Promise<void>): Promise<void> {
    const result = queue.then(run);
    queue = result.catch(() => undefined);
    return result;
  }
  if (channel) {
    channel.onmessage = () => {
      void enqueue(async () => take(o.parse(await storage.get(key)))).catch(() => undefined);
    };
    // node only: an open channel must not keep a test process alive
    (channel as unknown as { unref?: () => void }).unref?.();
  }
  return {
    setBase(next) { base = next; },
    save: () => enqueue(() => withWindowLock(name, async () => {
      const disk = o.parse(await storage.get(key));
      const next = o.merge(o.mine(), base, disk);
      const changed = !same(next, disk);
      if (changed) await storage.set(key, JSON.stringify(next));
      take(next);
      if (changed) channel?.postMessage('changed');
    })),
  };
}

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Settings, field by field: one this window changed since `base` comes from
 * `mine`, every other one from `disk`. Nested groups are merged the same way,
 * so adding an indexer key here cannot switch the indexer back on after another
 * window switched it off.
 */
export function mergeFields<T extends object>(mine: T, base: T, disk: T): T {
  const [m, b, d] = [mine, base, disk] as Fields[];
  const out: Fields = {};
  for (const key of new Set([...Object.keys(d), ...Object.keys(m)])) {
    if (isFields(m[key]) && isFields(b[key]) && isFields(d[key])) {
      out[key] = mergeFields(m[key], b[key], d[key]);
    } else {
      out[key] = !(key in d) || JSON.stringify(m[key]) !== JSON.stringify(b[key]) ? m[key] : d[key];
    }
  }
  return out as T;
}

export type ByChain<T> = Record<number, T[]>;

/** Added tokens and collections are never removed, so every window's are kept. */
export function mergeAdded<T extends Pick<KnownToken, 'address'>>(
  mine: ByChain<T>, _base: ByChain<T>, disk: ByChain<T>,
): ByChain<T> {
  const out: ByChain<T> = {};
  for (const key of new Set([...Object.keys(disk), ...Object.keys(mine)])) {
    const id = Number(key);
    const list = [...(disk[id] ?? [])];
    for (const item of mine[id] ?? []) {
      if (!list.some((t) => t.address.toLowerCase() === item.address.toLowerCase())) list.push(item);
    }
    out[id] = list;
  }
  return out;
}

export function parseAdded<T extends Pick<KnownToken, 'address'>>(raw: string | null): ByChain<T> {
  try {
    const all: unknown = JSON.parse(raw ?? '{}');
    if (!isFields(all)) return {};
    return Object.fromEntries(Object.entries(all)
      .filter(([, list]) => Array.isArray(list))
      .map(([id, list]) => [id, (list as T[]).filter((t) => typeof t?.address === 'string')]));
  } catch {
    return {};
  }
}
