/**
 * Speeding up and cancelling a transaction that is stuck in the mempool.
 *
 * Both are the same trick: send ANOTHER transaction with the same nonce and a
 * higher fee, so miners prefer it and the original becomes unmineable. There
 * is no "cancel" opcode — a cancellation is just a replacement that does
 * nothing (0 ETH to yourself).
 *
 * The wallet does not store nonces or gas prices, and it does not need to:
 * `eth_getTransactionByHash` returns everything required, from the same RPC
 * pool as everything else. No indexer, no mempool service.
 *
 * The bump is not cosmetic. Geth requires a replacement to beat the original
 * by at least 10% on BOTH fee fields or it rejects it outright with
 * "replacement transaction underpriced", so the default here is 25% — enough
 * to clear the threshold and to actually change the odds, since a 10.1% bump
 * on a fee that was already too low just gets you stuck slightly faster.
 */
import { chainClient } from './tokens.js';
import { MAX_PRIORITY_FEE_WEI, type DappTxRequest, type SentTx } from './chain.js';

/** what the chain knows about a transaction we are trying to replace */
export interface PendingTx {
  hash: `0x${string}`;
  nonce: number;
  from: `0x${string}`;
  to: `0x${string}` | null;
  value: bigint;
  data: `0x${string}`;
  /** null while it is still pending — which is the only time this is useful */
  blockNumber: bigint | null;
  maxFeePerGas: bigint | null;
  maxPriorityFeePerGas: bigint | null;
  /** pre-1559 transactions only carry this one */
  gasPrice: bigint | null;
  /** the gas limit, when the wallet recorded it (never taken from a node) */
  gas?: bigint;
}

export const MIN_BUMP_PCT = 10;
export const DEFAULT_BUMP_PCT = 25;

/** read a transaction back off the chain so we can replace it */
export async function fetchTx(
  endpoint: string,
  chainId: number,
  hash: `0x${string}`,
): Promise<PendingTx | null> {
  const client = chainClient(endpoint, chainId);
  const tx = await client.getTransaction({ hash }).catch(() => null);
  if (!tx) return null;
  return {
    hash,
    nonce: tx.nonce,
    from: tx.from,
    to: tx.to ?? null,
    value: tx.value,
    data: (tx.input ?? '0x') as `0x${string}`,
    blockNumber: tx.blockNumber ?? null,
    maxFeePerGas: tx.maxFeePerGas ?? null,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? null,
    gasPrice: tx.gasPrice ?? null,
  };
}

/** a transaction already in a block cannot be replaced, only regretted */
export function isReplaceable(tx: PendingTx): boolean {
  return tx.blockNumber === null;
}

function bump(value: bigint, pct: number): bigint {
  return (value * BigInt(100 + Math.max(MIN_BUMP_PCT, Math.round(pct)))) / 100n;
}

/**
 * The fees a replacement needs: the original's, raised past the node's
 * rejection threshold, and never below what the network is asking now.
 */
export function replacementFees(
  tx: PendingTx,
  pct = DEFAULT_BUMP_PCT,
  suggested?: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint },
): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } {
  // a legacy transaction's single gasPrice stands in for both fields
  const oldMax = tx.maxFeePerGas ?? tx.gasPrice ?? 0n;
  const oldTip = tx.maxPriorityFeePerGas ?? tx.gasPrice ?? 0n;
  // The node's suggestion is NOT capped against the original: a transaction
  // stuck because the base fee rose tenfold needs a cap that much higher. A
  // lying node can ask for a cap no balance can fund, but that only makes the
  // replacement fail (the chain charges the real base fee, never the cap).
  const maxFeePerGas = max(bump(oldMax, pct), suggested?.maxFeePerGas ?? 0n);
  const maxPriorityFeePerGas = max(bump(oldTip, pct), suggested?.maxPriorityFeePerGas ?? 0n);
  // the tip can never exceed the cap, or the node rejects the transaction
  return {
    maxFeePerGas: max(maxFeePerGas, maxPriorityFeePerGas),
    maxPriorityFeePerGas,
  };
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/**
 * Same transaction, same nonce, more money. Everything about what it DOES is
 * copied verbatim — changing the payload while reusing the nonce is how you
 * turn "speed up" into "send something else entirely".
 */
export function buildSpeedUp(
  tx: PendingTx,
  pct = DEFAULT_BUMP_PCT,
  suggested?: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint },
): DappTxRequest {
  const fees = replacementFees(tx, pct, suggested);
  return {
    // the signer refuses a transaction built for another wallet, so a wallet
    // list that changed in another window cannot redirect this one
    from: tx.from,
    to: tx.to ?? tx.from,
    value: `0x${tx.value.toString(16)}`,
    data: tx.data,
    nonce: tx.nonce,
    // the gas limit the original was signed with, when the wallet recorded it,
    // so a node cannot choose a new one
    ...(tx.gas !== undefined ? { gas: `0x${tx.gas.toString(16)}` as `0x${string}` } : {}),
    maxFeePerGas: `0x${fees.maxFeePerGas.toString(16)}`,
    maxPriorityFeePerGas: `0x${fees.maxPriorityFeePerGas.toString(16)}`,
  };
}

/**
 * A do-nothing transaction at the same nonce: 0 ETH to yourself, no calldata.
 * If it lands first, the original can never be mined.
 *
 * It is not free and it is not guaranteed — if the original is already in a
 * block, this is just a wasted fee, so callers check `isReplaceable` first.
 */
export function buildCancel(
  tx: PendingTx,
  pct = DEFAULT_BUMP_PCT,
  suggested?: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint },
): DappTxRequest {
  const fees = replacementFees(tx, pct, suggested);
  return {
    from: tx.from,
    to: tx.from,
    value: '0x0',
    data: '0x',
    nonce: tx.nonce,
    // a plain transfer to yourself costs exactly this much gas
    gas: '0x5208',
    maxFeePerGas: `0x${fees.maxFeePerGas.toString(16)}`,
    maxPriorityFeePerGas: `0x${fees.maxPriorityFeePerGas.toString(16)}`,
  };
}

/** what the network is charging right now, so a replacement is not born stale */
export async function suggestedFees(
  endpoint: string,
  chainId: number,
): Promise<{ maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }> {
  try {
    const client = chainClient(endpoint, chainId);
    const fees = await client.estimateFeesPerGas();
    // The node's figure is a suggestion, not an order: a priority fee beyond
    // what the wallet would ever pick for itself is clamped (see chain.ts).
    const tip = fees.maxPriorityFeePerGas;
    const clampedTip = tip !== undefined && tip > MAX_PRIORITY_FEE_WEI ? MAX_PRIORITY_FEE_WEI : tip;
    // viem prices the cap as 1.2 x base fee PLUS the tip it was given, so
    // clamping the tip alone left a cap that still carried the node's figure
    // (a replacement then needed a balance of gas x that cap to be accepted).
    const clampedMax = fees.maxFeePerGas !== undefined && tip !== undefined && clampedTip !== undefined
      ? fees.maxFeePerGas - (tip - clampedTip)
      : fees.maxFeePerGas;
    return {
      maxFeePerGas: clampedMax,
      maxPriorityFeePerGas: clampedTip,
    };
  } catch {
    return {};
  }
}

/**
 * The transaction the wallet recorded when it signed, shaped like a PendingTx
 * so the builders above can rebuild it. Its payload and fees are the wallet's
 * own, not an RPC's answer; `blockNumber` is null because only a pending
 * transaction is ever rebuilt (the caller still asks the chain whether it has
 * been mined, and a wrong answer there only stops or wastes one replacement).
 */
export function pendingFromSent(sent: SentTx): PendingTx {
  return {
    hash: sent.hash,
    nonce: sent.nonce,
    from: sent.from,
    to: sent.to ?? null,
    value: BigInt(sent.value),
    data: sent.data ?? '0x',
    blockNumber: null,
    maxFeePerGas: BigInt(sent.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(sent.maxPriorityFeePerGas),
    gasPrice: null,
    gas: BigInt(sent.gas),
  };
}
