/**
 * Chain client: balances, transaction preview (local simulation), send.
 * All reads go through the account's own pool endpoint (see rpc.ts).
 * A transaction is never signed before the user has seen the simulated
 * IN/OUT effect — "check the chain" is a UI guarantee, not a slogan.
 */
import {
  createPublicClient,
  createWalletClient,
  http,
  formatEther,
  parseEther,
  erc20Abi,
  formatUnits,
  keccak256,
  type PublicClient,
} from 'viem';
import { mainnet } from 'viem/chains';
import type { SignerAccount } from './keyring.js';
import { chainInfo, isBundledChain } from './chains.js';

export interface TokenBalance {
  symbol: string;
  name: string;
  amount: string;
  raw: bigint;
  decimals: number;
  address?: `0x${string}`;
  /** which chain this balance was read from, for the multi-chain sweep */
  chainId?: number;
}

export interface TxPreview {
  out: { asset: string; amount: string; usd?: string }[];
  in_: { asset: string; amount: string; usd?: string }[];
  gasEth: string;
  gasWei: bigint;
  ok: boolean;
  error?: string;
  /**
   * Why a failed preview failed: 'revert' is the chain's own answer (a revert,
   * or a sender who cannot afford it) and every node would say the same;
   * 'node' is one node not answering — "could not look", never "this fails".
   */
  failure?: 'revert' | 'node';
}

/** $RAD — Radcoin, the ecosystem token. Bundled locally, not fetched. */
export const RAD_TOKEN = {
  address: '0xdDc6625FEcA10438857DD8660C021Cd1088806FB' as `0x${string}`,
  symbol: '$RAD',
  name: 'Radcoin',
  decimals: 18,
};

export function client(endpoint: string): PublicClient {
  return createPublicClient({ chain: mainnet, transport: http(endpoint), ccipRead: false });
}

/**
 * Ask an endpoint which chain it is actually on. Null = it did not answer.
 *
 * An endpoint in the wrong chain's pool does not look broken, it looks like a
 * wallet with the wrong balances in it — and a transaction built against those
 * numbers gets signed for the wrong network. So a user-added endpoint is asked
 * before it is trusted, on its own, with no retry: this runs while someone is
 * waiting on a button.
 */
export async function probeChainId(endpoint: string, timeoutMs = 6000): Promise<number | null> {
  try {
    const c = createPublicClient({
      transport: http(endpoint, { timeout: timeoutMs, retryCount: 0 }),
      ccipRead: false,
    });
    return await c.getChainId();
  } catch {
    return null;
  }
}

export async function nativeBalance(endpoint: string, address: `0x${string}`): Promise<TokenBalance> {
  const raw = await client(endpoint).getBalance({ address });
  return { symbol: 'ETH', name: 'Ether', amount: trim(formatEther(raw)), raw, decimals: 18 };
}

export async function radBalance(endpoint: string, address: `0x${string}`): Promise<TokenBalance> {
  const raw = await client(endpoint).readContract({
    address: RAD_TOKEN.address,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [address],
  });
  return {
    symbol: RAD_TOKEN.symbol,
    name: RAD_TOKEN.name,
    amount: trim(formatUnits(raw, RAD_TOKEN.decimals)),
    raw,
    decimals: RAD_TOKEN.decimals,
    address: RAD_TOKEN.address,
  };
}

/**
 * Did the CHAIN answer "no", or did the NODE fail to answer? viem maps a
 * revert (RPC code 3, or a node saying "execution reverted") and an
 * unaffordable transaction onto these errors, wrapped OUTSIDE whatever request
 * error carried them; a timeout, a 429 or an unsupported method is none of them.
 */
function isChainVerdict(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8; depth++) {
    const name = (cur as { name?: string }).name ?? '';
    if (name === 'ExecutionRevertedError' || name === 'ContractFunctionRevertedError'
      || name === 'RawContractError' || name === 'InsufficientFundsError') return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** Simulate a plain ETH transfer locally before anything is signed. */
export async function previewSend(
  endpoint: string,
  from: `0x${string}`,
  to: `0x${string}`,
  ethAmount: string,
): Promise<TxPreview> {
  const c = client(endpoint);
  try {
    const value = parseEther(ethAmount);
    const [gas, gasPrice] = await Promise.all([
      c.estimateGas({ account: from, to, value }),
      c.getGasPrice(),
    ]);
    const gasWei = gas * gasPrice;
    return {
      out: [{ asset: 'ETH', amount: ethAmount }],
      in_: [{ asset: `ETH → ${to.slice(0, 6)}…${to.slice(-4)}`, amount: ethAmount }],
      gasEth: trim(formatEther(gasWei)),
      gasWei,
      ok: true,
    };
  } catch (e) {
    return {
      out: [],
      in_: [],
      gasEth: '0',
      gasWei: 0n,
      ok: false,
      error: e instanceof Error ? e.message.split('\n')[0] : String(e),
      failure: isChainVerdict(e) ? 'revert' : 'node',
    };
  }
}

export async function sendEth(
  endpoint: string,
  account: SignerAccount,
  to: `0x${string}`,
  ethAmount: string,
): Promise<`0x${string}`> {
  return sendDappTx(endpoint, account, { to, value: parseEther(ethAmount) }, 1);
}

/** A dapp-supplied transaction request (EIP-1193 eth_sendTransaction param). */
export interface DappTxRequest {
  from?: `0x${string}`;
  to?: `0x${string}`;
  value?: `0x${string}` | bigint;
  data?: `0x${string}`;
  gas?: `0x${string}`;
  /**
   * Replacement fields, for speeding up or cancelling a stuck transaction.
   *
   * These are WALLET-INTERNAL. A dapp that could pick its own nonce could
   * replace a transaction you already signed — quietly swapping a send for
   * something else at the same nonce — so `sanitizeDappTx` strips them from
   * anything arriving over the provider. Hex strings, not bigints, because
   * these cross the extension's message boundary.
   */
  nonce?: number;
  maxFeePerGas?: `0x${string}`;
  maxPriorityFeePerGas?: `0x${string}`;
}

/**
 * Strip the fields only the wallet itself may set. Everything a dapp sends
 * goes through here before it reaches a signer.
 */
export function sanitizeDappTx(tx: DappTxRequest): DappTxRequest {
  const { nonce, maxFeePerGas, maxPriorityFeePerGas, ...safe } = tx;
  void nonce; void maxFeePerGas; void maxPriorityFeePerGas;
  return safe;
}

function txValue(v: DappTxRequest['value']): bigint {
  if (v === undefined) return 0n;
  return typeof v === 'bigint' ? v : BigInt(v);
}

/** Simulate an arbitrary dapp transaction before the user signs anything. */
export async function previewDappTx(
  endpoint: string,
  from: `0x${string}`,
  tx: DappTxRequest,
  chainId = 1,
): Promise<TxPreview> {
  const c = createPublicClient({ chain: chainInfo(chainId).chain, transport: http(endpoint), ccipRead: false });
  const value = txValue(tx.value);
  try {
    // eth_call first: surfaces reverts with reasons that estimateGas hides
    await c.call({ account: from, to: tx.to, value, data: tx.data });
    const [gas, gasPrice] = await Promise.all([
      c.estimateGas({ account: from, to: tx.to, value, data: tx.data }),
      c.getGasPrice(),
    ]);
    const gasWei = gas * gasPrice;
    const out = [];
    if (value > 0n) out.push({ asset: 'ETH', amount: formatEther(value) });
    return {
      out,
      in_: tx.to
        ? [{ asset: `call → ${tx.to.slice(0, 6)}…${tx.to.slice(-4)}${tx.data ? ` (${tx.data.length / 2 - 1} bytes)` : ''}`, amount: '' }]
        : [{ asset: 'contract deployment', amount: '' }],
      gasEth: formatEther(gasWei),
      gasWei,
      ok: true,
    };
  } catch (e) {
    return {
      out: [],
      in_: [],
      gasEth: '0',
      gasWei: 0n,
      ok: false,
      error: e instanceof Error ? e.message.split('\n')[0] : String(e),
      failure: isChainVerdict(e) ? 'revert' : 'node',
    };
  }
}

/**
 * previewDappTx across an endpoint pool, first endpoint first. A revert is the
 * chain's answer and ends the walk, because every node would give it; a node
 * that did not answer hands the question to the next. Only when no node
 * answered does the preview fail as 'node'. Simulation is still required —
 * this changes who is asked, never whether SIGN waits for an answer.
 */
export async function previewDappTxAcross(
  endpoints: string[],
  from: `0x${string}`,
  tx: DappTxRequest,
  chainId = 1,
): Promise<TxPreview> {
  let last: TxPreview | null = null;
  for (const endpoint of endpoints) {
    const preview = await previewDappTx(endpoint, from, tx, chainId);
    if (preview.ok || preview.failure === 'revert') return preview;
    last = preview;
  }
  return last ?? {
    out: [], in_: [], gasEth: '0', gasWei: 0n, ok: false, error: 'no RPC endpoint configured', failure: 'node',
  };
}

async function broadcastRawDappTx(
  endpoint: string,
  raw: `0x${string}`,
  chainId: number,
): Promise<`0x${string}`> {
  const wc = createWalletClient({
    chain: chainInfo(chainId).chain,
    transport: http(endpoint, { timeout: 30_000 }),
  });
  const hash = keccak256(raw);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      // The hash is the one WE computed from the signed bytes. A node's answer
      // names a transaction too, and a lying node can name any one it likes;
      // history and speed-up are keyed by this hash, so it is never taken
      // from the node. (Success still means the node accepted these bytes.)
      await wc.sendRawTransaction({ serializedTransaction: raw });
      return hash;
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (/already known|already imported|same hash/i.test(msg)) return hash;
      if (/nonce too low/i.test(msg)) {
        const found = await wc.request({
          method: 'eth_getTransactionByHash',
          params: [hash],
        } as never).catch(() => null) as { hash?: string } | null;
        if (found?.hash?.toLowerCase() === hash.toLowerCase()) return hash;
        throw e;
      }
      if (!/took too long|timed out|timeout/i.test(msg)) throw e;
    }
  }
  throw lastErr;
}

/** Sign and broadcast a dapp transaction (after the user approved the preview). */
export async function sendDappTx(
  endpoint: string,
  account: SignerAccount,
  tx: DappTxRequest,
  chainId = 1,
): Promise<`0x${string}`> {
  return (await sendDappTxDetailed(endpoint, account, tx, chainId)).hash;
}

/**
 * What the wallet itself signed, whole. A later speed-up or cancel is built
 * from THIS record and never from what an RPC says about the hash, because a
 * node can answer a different payload for the same hash and the wallet would
 * sign it from the user's key (measured: one tap signed approve(attacker, max)).
 * All fields are hex strings and numbers so the record crosses the extension's
 * message boundary and fits storage.
 */
export interface SentTx {
  hash: `0x${string}`;
  chainId: number;
  from: `0x${string}`;
  to?: `0x${string}`;
  value: `0x${string}`;
  data?: `0x${string}`;
  nonce: number;
  gas: `0x${string}`;
  maxFeePerGas: `0x${string}`;
  maxPriorityFeePerGas: `0x${string}`;
}

/** sendDappTx, plus the record of exactly what was signed. */
export async function sendDappTxDetailed(
  endpoint: string,
  account: SignerAccount,
  tx: DappTxRequest,
  chainId = 1,
): Promise<{ hash: `0x${string}`; sent: SentTx }> {
  // Sign once, then broadcast the SAME bytes with patience and retries.
  // viem's transport deliberately never retries eth_sendRawTransaction
  // (verified in a fetch log: one attempt, then the abort) — right for a
  // transport that cannot know two attempts are the same transaction, but
  // here they provably are: identical bytes, identical hash. And the timeout
  // is generous on purpose: an anvil mainnet fork (a first-class endpoint in
  // this wallet) was measured taking ~60 SECONDS to answer a broadcast while
  // its rate-limited upstream stalled the miner — the node was fine, the
  // transaction mined, and the only failure was every client that hung up
  // early. Four 30s attempts outwait that stall with room to spare; a real
  // network answers in milliseconds and never feels the difference. A first
  // attempt whose RESPONSE was the only casualty makes the node call the
  // rebroadcast a duplicate — a success wearing an error message, which is
  // why the hash is computed from the bytes before any attempt.
  // Every field is chosen HERE, by the wallet, and handed to the signer whole.
  // This used to let viem fill whatever was missing, which asks the node again
  // (eth_fillTransaction) and signs the answer: a hostile node could set the
  // priority fee to the whole balance, the gas limit, the nonce, even the
  // transaction type, after the preview had shown something unrelated.
  const complete = await completeDappTx(endpoint, account.address, tx, chainId);
  let raw: `0x${string}`;
  if (complete.legacy) {
    raw = await account.signTransaction({
      chainId,
      type: 'legacy',
      to: complete.to,
      value: txValue(complete.value),
      data: complete.data,
      nonce: complete.nonce,
      gas: BigInt(complete.gas),
      gasPrice: BigInt(complete.maxFeePerGas),
    } as never);
  } else {
    raw = await account.signTransaction({
      chainId,
      type: 'eip1559',
      to: complete.to,
      value: txValue(complete.value),
      data: complete.data,
      nonce: complete.nonce,
      gas: BigInt(complete.gas),
      maxFeePerGas: BigInt(complete.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(complete.maxPriorityFeePerGas),
    } as never);
  }
  const hash = await broadcastRawDappTx(endpoint, raw, chainId);
  return {
    hash,
    sent: {
      hash,
      chainId,
      from: account.address,
      to: complete.to,
      value: hexQty(txValue(complete.value)),
      data: complete.data,
      nonce: complete.nonce,
      gas: complete.gas,
      maxFeePerGas: complete.maxFeePerGas,
      maxPriorityFeePerGas: complete.maxPriorityFeePerGas,
    },
  };
}

/**
 * The most priority fee the wallet will offer when IT has to choose one.
 *
 * The priority fee is the one part of a fee that goes entirely to whoever
 * builds the block, and the node that answers `eth_maxPriorityFeePerGas` is
 * the same node the wallet is about to broadcast through. An unbounded answer
 * turns one approved transaction into the whole balance paid as a tip
 * (measured: a 0.000021 ETH preview signed as ~9.99 ETH). 10 gwei is well
 * above what a mainnet transaction needs on an ordinary day and costs about
 * 0.0015 ETH on a 150k-gas swap if a node lies. Fees a caller sets itself
 * (a replacement, a stealth sweep, a prepared batch) are never clamped here.
 */
export const MAX_PRIORITY_FEE_WEI = 10_000_000_000n;

/** No block on any chain we ship holds more gas than this. */
const GAS_LIMIT_CEILING = 30_000_000n;

/** Used only when a node cannot answer eth_maxPriorityFeePerGas on a 1559 chain. */
const FALLBACK_PRIORITY_FEE_WEI = 1_000_000_000n;

/**
 * The most a single legacy gas price may be when the chain has no base fee.
 * The whole price is paid by the sender, so a node's figure is clamped like a
 * tip is. 100 gwei is far above any chain without a base fee we know of.
 */
export const MAX_LEGACY_GAS_PRICE_WEI = 100_000_000_000n;

export type CompleteDappTx = DappTxRequest & {
  nonce: number;
  gas: `0x${string}`;
  maxFeePerGas: `0x${string}`;
  maxPriorityFeePerGas: `0x${string}`;
  /** set when the chain has no base fee: sign a legacy transaction priced at maxFeePerGas */
  legacy?: true;
};

function hexQty(n: bigint): `0x${string}` {
  return `0x${n.toString(16)}`;
}

/**
 * Fill in whatever a request leaves open — nonce, gas limit, EIP-1559 caps —
 * with explicit, bounded values, and refuse to continue if the endpoint is on
 * a different chain than the one being signed for. A field the caller already
 * set is used exactly as given.
 *
 * What is chosen here: the gas limit is the node's estimate plus 20%, never
 * the site's own number (a site could set a limit far above what the preview
 * showed); the priority fee is the node's estimate clamped to
 * MAX_PRIORITY_FEE_WEI; the max fee is 1.2x the latest base fee plus that tip,
 * which is viem's own default. The nonce is the pending count.
 */
export async function completeDappTx(
  endpoint: string,
  from: `0x${string}`,
  tx: DappTxRequest,
  chainId = 1,
): Promise<CompleteDappTx> {
  // The chain-id check runs even when the request is already complete: the
  // bytes about to be signed name one chain, and the endpoint they are sent to
  // has to be on it.
  const pc = createPublicClient({
    chain: chainInfo(chainId).chain,
    transport: http(endpoint, { timeout: 30_000 }),
    ccipRead: false,
  });
  const value = txValue(tx.value);
  const [remoteChain, block, askedTip, pending, estimate] = await Promise.all([
    pc.getChainId(),
    tx.maxFeePerGas === undefined ? pc.getBlock({ blockTag: 'latest' }) : Promise.resolve(null),
    tx.maxPriorityFeePerGas === undefined ? pc.estimateMaxPriorityFeePerGas().catch(() => null) : Promise.resolve(null),
    tx.nonce === undefined ? pc.getTransactionCount({ address: from, blockTag: 'pending' }) : Promise.resolve(tx.nonce),
    tx.gas === undefined ? pc.estimateGas({ account: from, to: tx.to, value, data: tx.data }) : Promise.resolve(null),
  ]);
  if (remoteChain !== chainId) {
    throw new Error(`that endpoint answers for chain ${remoteChain}, not ${chainId}. nothing was signed.`);
  }

  let tip = tx.maxPriorityFeePerGas !== undefined
    ? BigInt(tx.maxPriorityFeePerGas)
    : (() => {
        const wanted = askedTip ?? FALLBACK_PRIORITY_FEE_WEI;
        return wanted > MAX_PRIORITY_FEE_WEI ? MAX_PRIORITY_FEE_WEI : wanted;
      })();
  let maxFee: bigint;
  let legacy = false;
  if (tx.maxFeePerGas !== undefined) {
    maxFee = BigInt(tx.maxFeePerGas);
  } else {
    const base = block!.baseFeePerGas;
    if (base === null || base === undefined) {
      // Only a network its OWNER added can be one without a base fee. Every
      // bundled chain has one, so on those a block without it is a node lying
      // to steer the wallet onto the legacy path, where the whole gas price is
      // paid by the sender (measured: ~9x the worst case of the EIP-1559 path).
      if (isBundledChain(chainId)) {
        throw new Error('that node answered a block with no base fee, but this chain has one. nothing was signed. try another endpoint.');
      }
      // A custom network with no base fee prices every transaction with one
      // gas price, all of which the sender pays. It is clamped the same way a
      // tip is, and the transaction is signed legacy.
      const quoted = await pc.getGasPrice();
      maxFee = quoted > MAX_LEGACY_GAS_PRICE_WEI ? MAX_LEGACY_GAS_PRICE_WEI : quoted;
      tip = maxFee;
      legacy = true;
    } else {
      maxFee = (base * 12n) / 10n + tip;
    }
  }
  if (tip > maxFee) tip = maxFee;

  let gas: bigint;
  if (tx.gas !== undefined) {
    gas = BigInt(tx.gas);
  } else {
    gas = (estimate! * 12n) / 10n;
  }
  if (gas < 21_000n) throw new Error('the node estimated less gas than any transaction needs, so it was not signed');
  if (gas > GAS_LIMIT_CEILING) throw new Error('that transaction asks for more gas than a block can hold');

  return {
    ...tx,
    nonce: pending as number,
    gas: hexQty(gas),
    maxFeePerGas: hexQty(maxFee),
    maxPriorityFeePerGas: hexQty(tip),
    ...(legacy ? { legacy: true as const } : {}),
  };
}

/**
 * Remove the gas limit a SITE asked for. Everything else a site sends is
 * handled by sanitizeDappTx; the limit is separate because wallet-built
 * requests (a sweep, a prepared batch) set their own on purpose.
 */
export function dropSiteGas(tx: DappTxRequest): DappTxRequest {
  const { gas, ...rest } = tx;
  void gas;
  return rest;
}

function trim(s: string): string {
  const [i, f = ''] = s.split('.');
  const ff = f.slice(0, 4).replace(/0+$/, '');
  return ff ? `${i}.${ff}` : i;
}
