/**
 * The two long stealth jobs that a screen starts and may not live to finish:
 * sending (announce, wait for finality, transfer) and looking for payments.
 *
 * SEND and the inbox in ACTIVITY both send through `runStealthSend`, so the
 * recovery record is written at the same points whichever one is open.
 */
import {
  ANNOUNCER_DEPLOY_BLOCK, chainClient, confirmStealthTransfer, maybeSentHash, withFailover, type BlockRange,
} from '@radwallet/core';
import {
  planFromWire, removePendingStealthSend, savePendingStealthSend, session,
  type StealthPaymentWire, type StoredStealthSend,
} from './session.js';
import { recordTx } from './history.js';
import { kv } from './storage.js';

const line = (e: unknown): string => (e instanceof Error ? e.message.split('\n')[0] : String(e));

export interface StealthSendOutcome {
  hash: `0x${string}`;
  /** false: the ETH is on its way, but no two nodes have seen it in a block yet */
  confirmed: boolean;
}

/**
 * Take one stored send as far as it will go. Every step is safe to repeat: the
 * nonces and fees are fixed in the plan, so a second run signs the same bytes.
 * The record goes only when two nodes have the transfer in a block. Until then
 * it is the one thing on this device that can finish the payment.
 */
export async function runStealthSend(
  start: StoredStealthSend,
  index: number,
  endpoints: string[],
  onStage: (stage: 'announced' | 'transferred') => void,
  onHash?: (step: 'ANNOUNCEMENT' | 'TRANSFER', hash: `0x${string}`, unsure?: boolean) => void,
): Promise<StealthSendOutcome> {
  const { plan } = start;
  if (!plan.from || plan.from.toLowerCase() !== start.from.toLowerCase()) {
    throw new Error('stealth recovery plan is not bound to its stored sender');
  }
  let entry = start;
  const save = async (patch: Partial<StoredStealthSend>): Promise<void> => {
    entry = { ...entry, ...patch };
    await savePendingStealthSend(entry);
  };
  const settle = async (hash: `0x${string}`, timeout: number): Promise<boolean> => {
    try {
      await confirmStealthTransfer(endpoints, hash, planFromWire(plan), timeout);
    } catch {
      return false;
    }
    await removePendingStealthSend(entry.id);
    return true;
  };

  if (entry.transferHash && await settle(entry.transferHash, 15_000)) {
    return { hash: entry.transferHash, confirmed: true };
  }
  await save({});
  if (!entry.announceHash) {
    let announceHash: `0x${string}`;
    try {
      announceHash = await session.announceStealthPlan(index, endpoints[0], plan);
    } catch (e) {
      const announceDoubt = maybeSentHash(e);
      if (announceDoubt) await save({ announceDoubt });
      throw e;
    }
    onHash?.('ANNOUNCEMENT', announceHash);
    await save({ status: 'announce_sent', announceHash });
    await recordTx({ hash: announceHash, chainId: 1, kind: 'stealth', to: 'announcer' });
  }
  onStage('announced');
  let hash: `0x${string}`;
  try {
    // refuses to sign until two nodes have the announcement finalized
    hash = await session.transferStealthPlan(index, endpoints, plan, entry.announceHash!);
  } catch (e) {
    // no clear answer: the transfer may be on its way, so from here it is looked
    // up first, and at most sent again byte for byte
    const sentHash = maybeSentHash(e);
    if (sentHash) onHash?.('TRANSFER', sentHash, true);
    await save({ transferError: line(e), ...(sentHash ? { status: 'transfer_sent', transferHash: sentHash } : {}) });
    if (sentHash) await recordTx({ hash: sentHash, chainId: 1, kind: 'stealth', to: plan.stealthAddress });
    throw e;
  }
  onHash?.('TRANSFER', hash);
  await save({ status: 'transfer_sent', transferHash: hash, transferError: undefined });
  await recordTx({ hash, chainId: 1, kind: 'stealth', to: plan.stealthAddress });
  onStage('transferred');
  return { hash, confirmed: await settle(hash, 3 * 60_000) };
}

// ---------------------------------------------------------------- scan ----
const SCAN_KEY = 'stealthScan';
/** blocks this close to the head can still be replaced, so they are read again next time */
const REORG_MARGIN = 64n;
const FIRST_STEP = 10_000n;
const LARGEST_STEP = 200_000n;
const GIVE_UP_AFTER = 3;

export interface FoundPayment extends StealthPaymentWire { balanceEth: string; balanceWei: string }

interface ScanRecord { read: BlockRange[]; payments: StealthPaymentWire[] }

/** sorted and joined, so what is left to read is the gaps between them */
export function mergeRanges(ranges: BlockRange[]): BlockRange[] {
  const out: BlockRange[] = [];
  for (const r of [...ranges].sort((a, b) => (a.fromBlock < b.fromBlock ? -1 : 1))) {
    const last = out[out.length - 1];
    if (last && r.fromBlock <= last.toBlock + 1n) {
      if (r.toBlock > last.toBlock) last.toBlock = r.toBlock;
    } else out.push({ ...r });
  }
  return out;
}

/** what is still unread in [floor, head], newest first */
export function unreadRanges(read: BlockRange[], floor: bigint, head: bigint): BlockRange[] {
  const out: BlockRange[] = [];
  let at = floor;
  for (const r of mergeRanges(read)) {
    if (r.fromBlock > at) out.unshift({ fromBlock: at, toBlock: r.fromBlock - 1n < head ? r.fromBlock - 1n : head });
    if (r.toBlock + 1n > at) at = r.toBlock + 1n;
    if (at > head) return out;
  }
  if (at <= head) out.unshift({ fromBlock: at, toBlock: head });
  return out;
}

async function loadScans(): Promise<Record<string, { read: Array<[string, string]>; payments: StealthPaymentWire[] }>> {
  try {
    const parsed = JSON.parse((await kv.get(SCAN_KEY)) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function loadScan(meta: string): Promise<ScanRecord> {
  const saved = (await loadScans())[meta];
  return {
    read: (saved?.read ?? []).map(([a, b]) => ({ fromBlock: BigInt(a), toBlock: BigInt(b) })),
    payments: saved?.payments ?? [],
  };
}

async function saveScan(meta: string, record: ScanRecord): Promise<void> {
  const all = await loadScans();
  all[meta] = {
    read: record.read.map((r) => [String(r.fromBlock), String(r.toBlock)]),
    payments: record.payments,
  };
  await kv.set(SCAN_KEY, JSON.stringify(all));
}

function addPayments(record: ScanRecord, more: StealthPaymentWire[]): void {
  const have = new Set(record.payments.map((p) => p.stealthAddress.toLowerCase()));
  for (const p of more) {
    if (have.has(p.stealthAddress.toLowerCase())) continue;
    have.add(p.stealthAddress.toLowerCase());
    record.payments.push(p);
  }
}

/** the payments that still hold ETH. A balance nobody would read is an error, not a zero. */
async function withBalances(payments: StealthPaymentWire[], endpoints: string[]): Promise<FoundPayment[]> {
  const out: FoundPayment[] = [];
  for (const p of payments) {
    const wei = await withFailover(endpoints, (e) => chainClient(e, 1).getBalance({ address: p.stealthAddress }));
    if (wei > 0n) out.push({ ...p, balanceWei: String(wei), balanceEth: ethText(wei) });
  }
  return out;
}

function ethText(wei: bigint): string {
  const s = wei.toString().padStart(19, '0');
  return `${s.slice(0, -18)}.${s.slice(-18)}`.replace(/\.?0+$/, '');
}

export interface ScanOutcome {
  payments: FoundPayment[];
  unread: BlockRange[];
  /** why the unread part was not read, in a node's words */
  reason: string | null;
}

/**
 * Walk the announcements from the newest block back, in stretches, saving after
 * each one. It stops when several stretches in a row are refused: the free
 * nodes serve only recent history, and asking them six hundred more times
 * changes nothing except how long they block this wallet for.
 */
export async function scanForStealth(opts: {
  index: number;
  meta: string;
  endpoints: string[];
  /** read everything again: a node can have answered wrongly the first time */
  fresh?: boolean;
  onProgress: (unreadBlocks: bigint) => void;
  stopped: () => boolean;
}): Promise<ScanOutcome> {
  const { index, meta, endpoints } = opts;
  const record = await loadScan(meta);
  // the payments stay: only the claim that a range was read is dropped
  if (opts.fresh) record.read = [];
  const head = await withFailover(endpoints, (e) => chainClient(e, 1).getBlockNumber());
  const settled = head - REORG_MARGIN;
  // what this run has read, the unsettled tip included
  let read = record.read;
  let step = FIRST_STEP;
  let growing = true;
  let refusals = 0;
  let reason: string | null = null;
  let skipped: BlockRange[] = [];
  while (!opts.stopped() && refusals < GIVE_UP_AFTER) {
    const next = unreadRanges([...read, ...skipped], ANNOUNCER_DEPLOY_BLOCK, head)[0];
    if (!next) break;
    const from = next.toBlock - step + 1n;
    const r = await session.scanStealth(
      index, endpoints, String(from < next.fromBlock ? next.fromBlock : from), String(next.toBlock),
    );
    const got = r.read.map(([a, b]) => ({ fromBlock: BigInt(a), toBlock: BigInt(b) }));
    read = mergeRanges([...read, ...got]);
    record.read = mergeRanges([...record.read, ...got
      .map((x) => ({ fromBlock: x.fromBlock, toBlock: x.toBlock < settled ? x.toBlock : settled }))
      .filter((x) => x.fromBlock <= x.toBlock)]);
    addPayments(record, r.payments);
    await saveScan(meta, record);
    if (r.failed.length) {
      reason = r.failed[0].error;
      growing = false;
      step = FIRST_STEP;
      skipped = [...skipped, ...r.failed.map((x) => ({ fromBlock: BigInt(x.from), toBlock: BigInt(x.to) }))];
    } else if (growing && step < LARGEST_STEP) step *= 2n;
    refusals = got.length ? 0 : refusals + 1;
    opts.onProgress(unreadRanges(read, ANNOUNCER_DEPLOY_BLOCK, head)
      .reduce((sum, x) => sum + x.toBlock - x.fromBlock + 1n, 0n));
  }
  return {
    payments: await withBalances(record.payments, endpoints),
    unread: unreadRanges(read, ANNOUNCER_DEPLOY_BLOCK, head),
    reason,
  };
}

/** Look inside one announcement transaction, which any node can answer. */
export async function findStealthByHash(
  index: number, meta: string, endpoints: string[], hash: `0x${string}`,
): Promise<{ matched: number; payments: FoundPayment[] }> {
  const found = await session.findStealth(index, endpoints, hash);
  const record = await loadScan(meta);
  addPayments(record, found);
  if (found.length) await saveScan(meta, record);
  return { matched: found.length, payments: await withBalances(record.payments, endpoints) };
}
