/** Asset preferences apply to all wallets on this device. Never change a balance to hide a row. */
import { signal, type Signal } from '@preact/signals';
import { mergeTrackedTokens, TOKENS, type KnownToken, type KnownCollection } from '@radwallet/core';
import { parseAdded } from './shared.js';
import { kv, withAssetListLock } from './storage.js';

export type AssetItem = {
  chainId: number;
  address: `0x${string}` | null;
  name: string;
  collection?: boolean;
};

type HiddenAsset = AssetItem & { tracked: boolean };
type Contracts<T> = Record<number, T[]>;
export const customTokens = signal<Contracts<KnownToken>>({});
export const customCollections = signal<Contracts<KnownCollection>>({});
export const hiddenAssets = signal<Record<string, HiddenAsset>>({});

export function assetKey(chainId: number, address?: `0x${string}` | null): string {
  return `${chainId}:${address ? address.toLowerCase() : 'native'}`;
}

const CHANNEL = 'radwallet:asset-list';

async function readMap<T extends object>(key: string): Promise<T> {
  const value = JSON.parse((await kv.get(key)) || '{}');
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Cannot read the saved asset list.');
  }
  return value;
}

export function loadAssetList() {
  return withAssetListLock(async () => {
    const [tokens, collections, hidden] = await Promise.all([
      kv.get('customTokens').then(parseAdded<KnownToken>),
      kv.get('customCollections').then(parseAdded<KnownCollection>),
      readMap<Record<string, HiddenAsset>>('hiddenAssets'),
    ]);
    const changed = JSON.stringify(customTokens.peek()) !== JSON.stringify(tokens)
      || JSON.stringify(customCollections.peek()) !== JSON.stringify(collections);
    customTokens.value = tokens;
    customCollections.value = collections;
    hiddenAssets.value = hidden;
    return changed;
  });
}

function assetChannel() {
  try { return new BroadcastChannel(CHANNEL); }
  catch { return null; } // Disabled cross-window updates must not block local storage.
}

export function watchAssetList(onTargetsChanged: () => void) {
  const channel = assetChannel();
  if (!channel) return;
  channel.onmessage = () => void loadAssetList().then(changed => {
    if (changed) onTargetsChanged();
  }).catch(() => {});
  return () => channel.close();
}

function notify() {
  const channel = assetChannel();
  channel?.postMessage('changed');
  channel?.close();
}

async function setHidden(item: AssetItem, hidden: boolean, tracked = false) {
  const key = assetKey(item.chainId, item.address);
  const all = await readMap<Record<string, HiddenAsset>>('hiddenAssets');
  if (hidden || all[key]) {
    if (hidden) all[key] = { ...item, tracked: tracked || !!all[key]?.tracked };
    else delete all[key];
    await kv.set('hiddenAssets', JSON.stringify(all));
  }
  hiddenAssets.value = all;
}

export async function showAsset(item: AssetItem) {
  await withAssetListLock(() => setHidden(item, false));
  notify();
}

/** Delete the chain key with its last entry. A key alone opts that chain into scans. */
async function untrack<T extends KnownCollection>(
  key: 'customTokens' | 'customCollections', item: AssetItem, entries: Signal<Contracts<T>>,
) {
  const all = await readMap<Contracts<T>>(key);
  const before = all[item.chainId] ?? [];
  const after = before.filter(t => t.address.toLowerCase() !== item.address?.toLowerCase());
  const tracked = before.length !== after.length;
  if (tracked) {
    if (after.length) all[item.chainId] = after;
    else delete all[item.chainId];
    await kv.set(key, JSON.stringify(all));
  }
  entries.value = all;
  return tracked;
}

export async function removeAsset(item: AssetItem) {
  const removed = await withAssetListLock(async () => {
    if (item.collection) return untrack<KnownCollection>('customCollections', item, customCollections);
    const tracked = item.address ? await untrack<KnownToken>('customTokens', item, customTokens) : false;
    // Discovery, a bundled list or a cached snapshot can still supply this token.
    await setHidden(item, true, tracked);
    return tracked;
  });
  notify();
  return removed;
}

export async function trackCollection(id: number, collection: KnownCollection) {
  await withAssetListLock(async () => {
    const all = await readMap<Contracts<KnownCollection>>('customCollections');
    const have = all[id] ?? [];
    if (!have.some(c => c.address.toLowerCase() === collection.address.toLowerCase())) {
      all[id] = [...have, collection];
      await kv.set('customCollections', JSON.stringify(all));
    }
    customCollections.value = all;
  });
  notify();
}

/** Only a deliberate add should undo a hidden row. Swap discoveries respect that choice. */
export async function trackTokens(id: number, tokens: KnownToken[], manual = false) {
  const added = await withAssetListLock(async () => {
    const all = await readMap<Contracts<KnownToken>>('customTokens');
    const have = all[id] ?? [];
    const next = manual ? [...have] : mergeTrackedTokens(have, tokens, TOKENS[id] ?? []);
    if (manual) {
      const token = tokens[0];
      if (!have.some(t => t.address.toLowerCase() === token.address.toLowerCase())) next.push(token);
      await setHidden({ chainId: id, name: token.symbol, address: token.address }, false);
    }
    if (next.length > have.length) {
      all[id] = next;
      await kv.set('customTokens', JSON.stringify(all));
    }
    customTokens.value = all;
    return next.slice(have.length);
  });
  if (manual || added.length) notify();
  return added;
}
