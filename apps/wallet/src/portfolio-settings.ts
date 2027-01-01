import { computed, signal } from '@preact/signals';
import {
  CHAIN_IDS, normalizeContract, portfolioAddress,
  type PortfolioFilters, type PortfolioGrouping, type WalletAccount,
} from '@radwallet/core';
import { kv } from './storage.js';

export type PortfolioWallet = Pick<WalletAccount, 'address' | 'label' | 'groupId' | 'groupLabel' | 'labels'>;
export type Watch = Pick<PortfolioWallet, 'address' | 'label'>;
export interface NamedPortfolio extends PortfolioFilters {
  name: string;
  members: string[];
}

interface ViewSettings {
  active: boolean;
  currency: 'usd' | 'eth';
  groupBy: PortfolioGrouping;
}

interface PortfolioSettings extends ViewSettings, PortfolioFilters {
  watches: Watch[];
  portfolios: NamedPortfolio[];
  selected: string;
}

export const ALL_WALLETS = 'All wallets';
export const EMPTY_FILTERS: PortfolioFilters = { excludedWallets: [], excludedAssets: [], excludedChains: [] };

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim().toLowerCase()).filter(Boolean))];
}

function filters(p: Partial<PortfolioFilters>): PortfolioFilters {
  return {
    excludedWallets: strings(p.excludedWallets),
    excludedAssets: strings(p.excludedAssets),
    excludedChains: Array.isArray(p.excludedChains)
      ? [...new Set(p.excludedChains.map(Number).filter((id) => CHAIN_IDS.includes(id)))] : [],
  };
}

function label(raw: unknown): string {
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(raw)) return '';
  return raw.trim().slice(0, 48);
}

export function cleanPortfolioSettings(raw: unknown): PortfolioSettings {
  const p = raw && typeof raw === 'object' ? raw as Partial<PortfolioSettings> : {};
  const watches: Watch[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(p.watches) ? p.watches : []) {
    const address = normalizeContract(item?.address);
    if (!address || seen.has(address)) continue;
    seen.add(address);
    watches.push({ address, label: label(item.label) });
  }
  const portfolios: NamedPortfolio[] = [];
  const names = new Set([ALL_WALLETS.toLowerCase()]);
  for (const item of Array.isArray(p.portfolios) ? p.portfolios : []) {
    const name = label(item?.name);
    if (!name || names.has(name.toLowerCase()) || !Array.isArray(item.members)) continue;
    names.add(name.toLowerCase());
    const members = strings(item.members.filter((a: string) => normalizeContract(a)));
    portfolios.push({ name, members, ...filters(item) });
  }
  return {
    active: p.active === true,
    currency: p.currency === 'eth' ? 'eth' : 'usd',
    groupBy: p.groupBy === 'wallets' || p.groupBy === 'groups' ? p.groupBy : 'assets',
    ...filters(p), watches, portfolios,
    selected: portfolios.find((item) => item.name === p.selected)?.name ?? '',
  };
}

export const portfolioSettings = signal(cleanPortfolioSettings(null));
export const selectedPortfolio = computed(() => {
  const { selected, portfolios } = portfolioSettings.value;
  return portfolios.find((item) => item.name === selected);
});
export const portfolioFilters = computed(() => selectedPortfolio.value ?? portfolioSettings.value);

export function trackedWallets(owned: WalletAccount[], watches: Watch[]): PortfolioWallet[] {
  // A later vault import takes precedence over a watch for the same address.
  const wallets = new Map<string, PortfolioWallet>();
  for (const a of owned) {
    if (!wallets.has(a.address.toLowerCase())) wallets.set(a.address.toLowerCase(), a);
  }
  for (const watch of watches) {
    const id = watch.address.toLowerCase();
    if (wallets.has(id)) continue;
    wallets.set(id, {
      address: watch.address, label: watch.label || `${watch.address.slice(0, 6)}…${watch.address.slice(-4)}`,
      groupId: 'watch', groupLabel: 'Watch only', labels: [],
    });
  }
  return [...wallets.values()];
}

// A popup and sidebar can both edit the library. Merge each change into the
// latest saved copy under the same lock, including ordinary filter changes.
let pending = Promise.resolve();
type Change = (current: PortfolioSettings) => PortfolioSettings;
function update(change?: Change): Promise<void> {
  const run = async () => {
    const raw = await kv.get('portfolioSettings');
    let parsed: unknown;
    try { parsed = raw && JSON.parse(raw); } catch { /* invalid preferences */ }
    const current = cleanPortfolioSettings(parsed);
    const next = change ? change(current) : current;
    if (change) await kv.set('portfolioSettings', JSON.stringify(next));
    portfolioSettings.value = next;
  };
  const result = pending.then(async () => {
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      await navigator.locks.request('radwallet:portfolio', run);
    } else await run();
  });
  pending = result.catch(() => {});
  return result;
}

export const hydratePortfolioSettings = () => update();
export const updatePortfolioView = (patch: Partial<ViewSettings>) => update((p) => ({ ...p, ...patch }));

// Only change the matched rows. Hidden selections can also belong to a
// temporarily unavailable asset or network.
export function updateSelection<T>(current: T[], matches: T[], include: boolean): T[] {
  const next = new Set(current);
  for (const id of matches) {
    if (include) next.add(id);
    else next.delete(id);
  }
  return [...next];
}

type FilterChange = Partial<PortfolioFilters> | ((current: PortfolioFilters) => Partial<PortfolioFilters>);

export function setFilters(change: FilterChange): Promise<void> {
  const name = portfolioSettings.value.selected;
  // Merge the visible selection under the storage lock so an earlier edit in
  // another window survives even when this filter sheet predates that edit.
  const patch = (current: PortfolioFilters) => typeof change === 'function' ? change(current) : change;
  return update((p) => !name ? { ...p, ...patch(p) } : {
    ...p, portfolios: p.portfolios.map((item) => item.name === name ? { ...item, ...patch(item) } : item),
  });
}

export function selectPortfolio(name: string): Promise<void> {
  return update((p) => {
    if (name && !p.portfolios.some((item) => item.name === name)) throw new Error('Portfolio no longer exists.');
    return { ...p, selected: name };
  });
}

export function savePortfolio(previous: string, input: string, members: string[]): Promise<void> {
  return update((p) => {
    const name = label(input);
    if (!name) throw new Error('Enter a portfolio name.');
    const item = p.portfolios.find((row) => row.name === previous);
    if (previous && !item) throw new Error('Portfolio no longer exists.');
    const duplicate = (n: string) => n.toLowerCase() === name.toLowerCase();
    if (duplicate(ALL_WALLETS) || p.portfolios.some((row) => row !== item && duplicate(row.name))) {
      throw new Error('Choose a different portfolio name.');
    }
    const ids = strings(members.filter((a) => normalizeContract(a)));
    const saved = { ...(item ?? EMPTY_FILTERS), name, members: ids,
      excludedWallets: item?.excludedWallets.filter((id) => ids.includes(id)) ?? [] };
    return { ...p, selected: name, portfolios: item
      ? p.portfolios.map((row) => row === item ? saved : row) : [...p.portfolios, saved] };
  });
}

export function deletePortfolio(name: string): Promise<void> {
  return update((p) => ({ ...p, selected: p.selected === name ? '' : p.selected,
    portfolios: p.portfolios.filter((item) => item.name !== name) }));
}

export function saveWatch(input: string, nickname: string, owned: WalletAccount[], editing: boolean, addTo: string): Promise<void> {
  const address = portfolioAddress(input);
  if (!address) return Promise.reject(new Error('Enter a valid EVM address or secp256k1 public key.'));
  return update((p) => {
    const id = address.toLowerCase();
    const exists = p.watches.some((w) => w.address === address);
    if (!editing && (exists || owned.some((a) => a.address.toLowerCase() === id))) throw new Error('Wallet already tracked.');
    if (editing && !exists) throw new Error('Wallet no longer tracked.');
    const watch = { address, label: label(nickname) };
    return {
      ...p,
      watches: editing ? p.watches.map((w) => w.address === address ? watch : w) : [...p.watches, watch],
      portfolios: p.portfolios.map((row) => row.name === addTo && !row.members.includes(id)
        ? { ...row, members: [...row.members, id] } : row),
    };
  });
}

export function removeWallets(addresses: string[], remainingOwned?: WalletAccount[]): Promise<void> {
  const removed = new Set(addresses.map((a) => a.toLowerCase()));
  return update((p) => {
    const watches = remainingOwned ? p.watches.filter((w) => !removed.has(w.address.toLowerCase())) : p.watches;
    for (const watch of watches) removed.delete(watch.address.toLowerCase());
    for (const wallet of remainingOwned ?? []) removed.delete(wallet.address.toLowerCase());
    const keep = (id: string) => !removed.has(id);
    return {
      ...p, watches, excludedWallets: p.excludedWallets.filter(keep),
      portfolios: p.portfolios.map((item) => ({ ...item, members: item.members.filter(keep),
        excludedWallets: item.excludedWallets.filter(keep) })),
    };
  });
}
