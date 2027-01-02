import { normalizeMnemonic, type WalletAccount } from '@radwallet/core';
import { kv, sealedVaultOnDisk, withVaultLock } from './storage.js';

export type BackupTarget = Pick<WalletAccount, 'kind' | 'address'>;
export type BackupAttempt = { positions: number[]; words: string[] } | { full: string };
export type BackupMark = 'sample' | 'full';
type Checks = Record<string, BackupMark>;

/** Positions are zero-based. Sample without replacement across the entire phrase. */
export function wordPositions(count: number): number[] {
  if (![12, 15, 18, 21, 24].includes(count)) throw new Error('Invalid seed length.');
  const available = Array.from({ length: count }, (_, i) => i);
  return Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) =>
    available.splice(Math.floor(n / 2 ** 32 * available.length), 1)[0]).sort((a, b) => a - b);
}

export function wordsMatch(phrase: string, attempt: BackupAttempt): boolean {
  if ('full' in attempt) return normalizeMnemonic(attempt.full) === phrase;
  const words = phrase.split(' ');
  const { positions, words: supplied } = attempt;
  return positions.length === 3 && supplied.length === 3 && new Set(positions).size === 3 &&
    positions.every((i, j) => Number.isInteger(i) && i >= 0 && i < words.length &&
      normalizeMnemonic(supplied[j]) === words[i]);
}

// Group IDs and indices can be reused. A seed is represented by its first
// derived wallet. A loose key for that same address needs a separate check.
export function backupId(target: BackupTarget): string {
  return target.kind + ':' + target.address.toLowerCase();
}

/** This optional reminder is scoped to one vault. It never authorizes access. */
export async function readBackupChecks(salt: string): Promise<Checks> {
  const raw = await kv.get('backupChecks');
  try {
    const saved = JSON.parse(raw ?? 'null');
    if (saved?.salt !== salt) return {};
    return Object.fromEntries(Object.entries(saved.checks).filter(([key, mark]) =>
      (/^hd:0x[0-9a-f]{40}$/.test(key) && (mark === 'sample' || mark === 'full')) ||
      (/^imported:0x[0-9a-f]{40}$/.test(key) && mark === 'full'))) as Checks;
  } catch {
    return {};
  }
}

export function updateBackupChecks(salt: string, targets: BackupTarget[], mark?: BackupMark): Promise<Checks> {
  return withVaultLock(async () => {
    if ((await sealedVaultOnDisk()).salt !== salt) throw new Error('Wallet changed. Reopen Backups.');
    const checks = await readBackupChecks(salt);
    for (const target of targets) {
      const key = backupId(target);
      if (!mark) delete checks[key];
      else if (checks[key] !== 'full') checks[key] = mark;
    }
    if (Object.keys(checks).length) await kv.set('backupChecks', JSON.stringify({ salt, checks }));
    else await kv.del('backupChecks');
    return checks;
  });
}
