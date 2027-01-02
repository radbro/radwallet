/** Session only. A backup contains exactly one encrypted vault, never a copy of browser storage. */
import {
  isVaultBlob, listAccounts, normalizeMnemonic, normalizePrivateKey, normalizeSecret,
  openVault, sealVault, validateMnemonic, type VaultBlob, type VaultSecret,
} from '@radwallet/core';
import { kv, legacyWalletValue, VAULT_EXISTS, writeVault } from './storage.js';

export const VAULT_FILE_LIMIT = 1024 * 1024;
// Bound derivations too. A tiny legacy accountCount can request a large allocation.
const MAX_WALLETS = 256;
const INVALID = 'Invalid or unsupported wallet backup.';
const AUTH_FAILED = 'Wrong password or damaged wallet backup.';

export type VaultFileRequest =
  | { t: 'sess.exportVaultFile'; password: string }
  | { t: 'sess.restoreVaultFile'; password: string; file: string };

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error(INVALID);
}

function record(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  check(Object.keys(value).every(k => keys.includes(k)));
}

function parseBlob(file: string): VaultBlob {
  check(typeof file === 'string' && file.length <= VAULT_FILE_LIMIT);
  let b: unknown;
  try { b = JSON.parse(file); } catch { throw new Error(INVALID); }
  record(b, ['v', 'kdf', 'iters', 'salt', 'iv', 'ct']);
  check(isVaultBlob(b) && b.v === 1 && b.kdf === 'PBKDF2-SHA256' && b.iters === 600_000);
  // Accept only the format the wallet writes. Reject duplicate JSON fields,
  // noncanonical base64 and unbounded KDF work before opening the vault.
  check(JSON.stringify(b) === file.trim());
  try {
    for (const s of [b.salt, b.iv, b.ct]) check(btoa(atob(s)) === s);
    check(atob(b.salt).length === 16 && atob(b.iv).length === 12 && atob(b.ct).length > 16);
  } catch { throw new Error(INVALID); }
  return b;
}

function metadata(row: Record<string, unknown>) {
  check(row.nick === undefined || typeof row.nick === 'string');
  check(row.labels === undefined || (Array.isArray(row.labels) && row.labels.every(l => typeof l === 'string')));
}

// normalizeSecret deliberately repairs incomplete records on a normal unlock.
// Never let that behavior silently drop a key from a backup.
function checkedSecret(value: unknown, savedCount: number): VaultSecret {
  record(value, ['mnemonic', 'accountCount', 'seeds', 'imported']);
  if ('mnemonic' in value) {
    check(!('seeds' in value) && !('imported' in value));
    const count = 'accountCount' in value ? value.accountCount : 1;
    check(typeof count === 'number' && Number.isInteger(count) && count > 0 && count <= MAX_WALLETS);
    value = { seeds: [{ id: 'seed-1', mnemonic: value.mnemonic, accounts: Array.from({ length: count }, () => ({})) }], imported: [] };
  }
  record(value, ['seeds', 'imported']);
  check(Array.isArray(value.seeds) && Array.isArray(value.imported));
  const ids = new Set<string>();
  let count = value.imported.length;
  check(count <= MAX_WALLETS);
  for (const seed of value.seeds) {
    record(seed, ['id', 'mnemonic', 'accounts', 'nick']);
    check(typeof seed.id === 'string' && /^seed-[1-9]\d*$/.test(seed.id) && !ids.has(seed.id));
    ids.add(seed.id);
    check(typeof seed.mnemonic === 'string' && seed.mnemonic === normalizeMnemonic(seed.mnemonic)
      && validateMnemonic(seed.mnemonic));
    metadata(seed);
    check(Array.isArray(seed.accounts) && seed.accounts.length > 0);
    count += seed.accounts.length;
    check(count <= MAX_WALLETS);
    for (const account of seed.accounts) {
      record(account, ['nick', 'labels']);
      metadata(account);
    }
  }
  for (const key of value.imported) {
    record(key, ['id', 'privateKey', 'nick', 'labels']);
    check(typeof key.id === 'string' && /^key-[1-9]\d*$/.test(key.id) && !ids.has(key.id));
    ids.add(key.id);
    check(typeof key.privateKey === 'string' && key.privateKey === normalizePrivateKey(key.privateKey));
    metadata(key);
  }
  check(count > 0);
  const secret = normalizeSecret(value);
  const first = secret.seeds[0];
  check(Number.isInteger(savedCount) && savedCount >= 0 && savedCount <= MAX_WALLETS);
  // Old extension builds kept extra derived wallets only in accountCount.
  if (first && savedCount > first.accounts.length) {
    check(count + savedCount - first.accounts.length <= MAX_WALLETS);
    while (first.accounts.length < savedCount) first.accounts.push({ labels: [] });
  }
  // An imported key can also belong to a seed that the owner added later.
  const identities = listAccounts(secret).map(a => a.kind + ':' + a.address.toLowerCase());
  check(new Set(identities).size === identities.length);
  return secret;
}

async function requireEmpty() {
  // A torn or damaged write is not proof that no wallet exists. Do not
  // attach a new vault to permissions or verification state from an old one.
  const keys = ['vault', 'vaultPrev', 'connections', 'bio', 'backupChecks', 'backupPending', 'accountCount'];
  const values = await Promise.all(keys.map(k => kv.get(k)));
  // The extension encodes deleted metadata as an empty string. Even an
  // empty string in a vault slot, however, can indicate a damaged vault.
  if (values.some((v, i) => v !== null && (i < 2 || v !== '')) ||
      keys.some(k => legacyWalletValue(k) !== null)) throw new Error(VAULT_EXISTS);
}

/** Caller holds the worker's vault queue or the PWA's cross-window vault lock. */
export async function runVaultFile(request: VaultFileRequest, unlocked: () => Promise<boolean>) {
  const { password } = request;
  check(typeof password === 'string' && password.length > 0);
  const exporting = request.t === 'sess.exportVaultFile';
  if (exporting) {
    if (!await unlocked()) throw new Error('locked');
  } else {
    check(request.t === 'sess.restoreVaultFile');
    if (await unlocked()) throw new Error(VAULT_EXISTS);
    await requireEmpty();
  }
  // Never export a recovered, older vault as if it were a complete backup.
  const file = exporting ? await kv.get('vault') : request.file;
  check(file);
  const blob = parseBlob(file);
  const raw = await openVault(blob, password).catch(() => { throw new Error(AUTH_FAILED); });
  let legacyCount = 0;
  if (exporting) {
    check(legacyWalletValue('vault') === null && legacyWalletValue('vaultPrev') === null);
    const saved = await kv.get('accountCount');
    const old = legacyWalletValue('accountCount');
    check(saved === null || old === null || old === saved);
    const count = saved ?? old ?? '0';
    check(/^(0|[1-9]\d*)$/.test(count));
    legacyCount = Number(count);
  }
  let secret: VaultSecret;
  try { secret = checkedSecret(raw, legacyCount); }
  catch { throw new Error(INVALID); } // Never return decoder errors containing user input.
  // Generate a fresh salt and IV. Keep the password and the established file format.
  const sealed = await sealVault(secret, password);
  const text = JSON.stringify(sealed);
  check(text.length <= VAULT_FILE_LIMIT);
  if (exporting) {
    if (!await unlocked()) throw new Error('locked');
    return { file: text };
  }
  await requireEmpty();
  await writeVault(sealed);
  if (await kv.get('vault') !== text) throw new Error('Could not verify the saved backup. Keep your file and reopen the wallet.');
  return { restored: true };
}
