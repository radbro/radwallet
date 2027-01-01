import { maxUint256, parseAbi } from 'viem';
import { chainClient, normalizeContract, type WalletAccount } from '@radwallet/core';
import { kv } from './storage.js';

// The atlas has eight columns. Each collection takes three rows of 96px
// tiles. The first two sets use the IDs below.
// The other sets use IDs 1 through 24. See portraits.md for provenance.
const collections = ['Radbro', 'Radcat', 'SchizoPoster', 'Radbro Satoshis Vision', 'Radcats on Sol'];
const tokenIds = [
  [1, 2, 3, 7, 9, 14, 15, 22, 24, 26, 27, 29, 30, 34, 46, 48, 53, 61, 71, 78, 81, 83, 89, 98],
  [5, 7, 18, 47, 137, 154, 162, 178, 218, 240, 241, 246, 581, 624, 811, 840, 882, 1117, 1223, 1247, 1265, 1279, 1653, 1712],
];

export function defaultPortrait(wallet: WalletAccount, accounts: WalletAccount[]) {
  // Drawer order and labels are editable. Use the vault's stable group
  // number and the path within it, never the global account position.
  const seed = /^seed-(\d+)$/.exec(wallet.groupId);
  const group = Math.max(0, seed ? Number(seed[1]) - 1 : wallet.kind === 'imported' ? 4
    : [...new Set(accounts.map(a => a.groupId))].sort().indexOf(wallet.groupId));
  const collection = group % collections.length;
  const index = wallet.hdIndex >= 0 ? wallet.hdIndex
    : accounts.filter(a => a.groupId === wallet.groupId && a.index < wallet.index).length;
  const slot = (index + Math.floor(group / collections.length)) % 24;
  const id = tokenIds[collection]?.[slot] ?? slot + 1;
  return { tile: collection * 24 + slot, name: `${collections[collection]} #${id}`, index };
}

const abi = parseAbi(['function tokenURI(uint256) view returns (string)', 'function uri(uint256) view returns (string)']);

/** Any ERC-721 or ERC-1155. No connected address, balance or owner query. */
export async function portraitTokenUri(
  endpoint: string, network: number, collection: string, token: string, signal: AbortSignal,
): Promise<string> {
  const address = normalizeContract(collection);
  if (!address) throw new Error('Check the collection address and checksum.');
  if (!/^\d{1,78}$/.test(token.trim()) || BigInt(token) > maxUint256) throw new Error('Enter a valid token ID.');
  const id = BigInt(token);
  const rpc = chainClient(endpoint, network);
  for (const functionName of ['tokenURI', 'uri'] as const) {
    signal.throwIfAborted();
    const uri = await rpc.readContract({ address, abi, functionName, args: [id] }).catch(() => null);
    if (uri) return uri.replaceAll('{id}', id.toString(16).padStart(64, '0'));
  }
  throw new Error('No metadata. Check the network, collection and token ID.');
}

const KEY = 'walletPortraits';
type Portraits = Record<string, string>;

async function read(): Promise<Portraits> {
  const map = JSON.parse(await kv.get(KEY) || '{}');
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('Invalid portrait storage.');
  return map;
}

export async function savedPortrait(address: string): Promise<string | null> {
  const value = (await read())[address.toLowerCase()];
  // Never render a remote resource from storage, even if the data changed.
  return typeof value === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(value) ? value : null;
}

async function update(change: (map: Portraits) => void) {
  async function write() {
    const portraits = await read();
    const before = JSON.stringify(portraits);
    change(portraits);
    const after = JSON.stringify(portraits);
    if (before !== after) await kv.set(KEY, after);
  }
  if (navigator.locks?.request) return navigator.locks.request('radwallet:portraits', write);
  return write();
}

export function savePortrait(address: string, image: string | null) {
  return update(map => {
    if (image) map[address.toLowerCase()] = image;
    else delete map[address.toLowerCase()];
  });
}

export function prunePortraits(accounts: WalletAccount[]) {
  const keep = new Set(accounts.map(a => a.address.toLowerCase()));
  return update(map => {
    for (const key of Object.keys(map)) if (!keep.has(key)) delete map[key];
  });
}
