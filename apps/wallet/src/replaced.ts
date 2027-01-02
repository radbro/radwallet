/**
 * Settle a row whose transaction can no longer confirm, because another one
 * used its nonce: a speed-up, a cancel, or a send from a second device.
 */
import { nonceOutcome, type StealthSendPlan } from '@radwallet/core';
import { editRow, type HistoryEntry } from './history.js';
import { findSent } from './sent.js';
import { listPendingStealthSends, removePendingStealthSend, type StoredStealthSend } from './session.js';

/** the longest wait for finality measured on a default chain was 25 minutes */
export const PROOF_MS = 30 * 60_000;
/** a node may drop old transactions, and then "not found" says nothing */
export const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

export type RowOutcome = 'pending' | 'waiting' | 'old' | 'replaced' | 'confirmed' | 'failed';
type Signed = { chainId: number; from: `0x${string}`; nonce: number };

const same = (a: string | undefined, b: string): boolean => a?.toLowerCase() === b.toLowerCase();

function planNonce(plan: { from?: `0x${string}` }, tx: Pick<StealthSendPlan['transfer'], 'nonce'> | undefined): Signed | null {
  return plan.from && typeof tx?.nonce === 'number' ? { chainId: 1, from: plan.from, nonce: tx.nonce } : null;
}

/** who signed this hash, at which nonce: from the wallet's own records, never from a node */
async function signedAs(hash: string): Promise<Signed | null> {
  const sent = await findSent(hash);
  if (sent) return sent;
  for (const { plan, announceHash, transferHash } of await listPendingStealthSends()) {
    if (same(transferHash, hash)) return planNonce(plan, plan.transfer);
    if (same(announceHash, hash)) return planNonce(plan, plan.announce);
  }
  return null;
}

/**
 * Ask about one row that has no receipt, save what is proven, and answer with
 * the status as it is stored. Nodes that fail or differ change nothing.
 */
export async function checkReplaced(
  { hash, chainId }: Pick<HistoryEntry, 'hash' | 'chainId'>, endpoints: string[], now = Date.now(),
): Promise<RowOutcome> {
  const signed = await signedAs(hash);
  const outcome = signed?.chainId === chainId
    ? await nonceOutcome(endpoints, chainId, { ...signed, hash: hash as `0x${string}` }).catch(() => null)
    : null;
  let result: RowOutcome = 'pending';
  await editRow(hash, (row) => {
    if (outcome && (row.status === 'pending' || row.status === 'replaced')) {
      if (outcome.state === 'open') {
        row.status = 'pending';
        delete row.usedSince;
        delete row.observedReplacement;
      } else if (row.status === 'pending') {
        if (now - row.ts > MAX_AGE_MS) { result = 'old'; return; }
        // These nodes cannot say what is final. Two looks far enough apart can.
        if (outcome.state === 'unproven' && !(row.usedSince! <= outcome.latest)) row.usedSince = outcome.latest;
        if (outcome.state === 'replaced'
          || (outcome.state === 'unproven' && outcome.earliest - row.usedSince! >= PROOF_MS)) row.status = 'replaced';
        else { result = 'waiting'; return; }
      }
    }
    result = row.status === 'demo' ? 'pending' : row.status;
  });
  return result;
}

/**
 * The transaction that ended this stealth send, or null while it can still
 * arrive. Another transaction used the nonce of its transfer, or of the
 * announcement that the transfer waits for. A transfer whose hash was never
 * saved is not judged: a used nonce could be that very transfer.
 */
export async function stealthReplaced(
  { plan, createdAt, announceHash, announceDoubt, transferHash }: StoredStealthSend, endpoints: string[], now = Date.now(),
): Promise<`0x${string}` | null> {
  if (now - createdAt > MAX_AGE_MS) return null;
  const [hash, signed] = transferHash
    ? [transferHash, planNonce(plan, plan.transfer)]
    : [announceHash ?? announceDoubt, planNonce(plan, plan.announce)];
  if (!hash || !signed) return null;
  return (await nonceOutcome(endpoints, 1, { ...signed, hash })).state === 'replaced' ? hash : null;
}

/**
 * Forget a send that another transaction ended. The nodes are asked again: what
 * a screen showed can be old, and a node that was down can know the transfer.
 * The plan can be the only record of the nonce, so its row is settled first.
 */
export async function removeReplacedStealth(entry: StoredStealthSend, endpoints: string[]): Promise<boolean> {
  const hash = await stealthReplaced(entry, endpoints);
  if (!hash) return false;
  return removePendingStealthSend(entry.id, async (current) => {
    if (JSON.stringify(current) !== JSON.stringify(entry)) return false;
    // An uncertain announcement can have no row. If a row exists, retain the
    // plan when a receipt already settled it or the status could not be saved.
    let safe = true;
    await editRow(hash, (row) => {
      if (row.status === 'pending') row.status = 'replaced';
      else if (row.status !== 'replaced') safe = false;
    }, () => { safe = false; });
    return safe;
  });
}
