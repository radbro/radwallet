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
  /** a placeholder row: no node has reported this balance, and `raw` is not a fact */
  unread?: true;
}

export interface TxPreview {
  out: { asset: string; amount: string; usd?: string }[];
  in_: { asset: string; amount: string; usd?: string }[];
  gasEth: string;
  gasWei: bigint;
  /** the gas limit this preview priced; hand it to the signer as `gasSeen` */
  gasLimit?: `0x${string}`;
  /**
   * The most the fees can come to: the gas limit at twice the current price.
   * It is shown, and it binds: hand it to the signer as `feeSeen`.
   */
  maxFeeWei?: `0x${string}`;
  maxFeeEth?: string;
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

/** geth's and reth's words for a balance that cannot pay; viem knows neither */
const CANNOT_PAY = /gas required exceeds allowance|EVM error: OutOfFunds/i;
/** geth says the same when a call burns the node's whole gas cap, so neither is ruled out */
export const CANNOT_PAY_TEXT = 'this wallet does not hold enough for the amount and the gas, or the call needs more gas than a node allows.';

/**
 * An HTTP failure is the provider speaking, whatever its words: a billing page
 * may also say "insufficient funds".
 */
export function isHttpFailure(error: unknown): boolean {
  for (let cur = error as { name?: string; cause?: unknown } | undefined, i = 0; cur && i < 8; i++) {
    if (cur.name === 'HttpRequestError') return true;
    cur = cur.cause as typeof cur;
  }
  return false;
}

/**
 * Did the CHAIN answer "no", or did the NODE fail to answer? viem maps a
 * revert (RPC code 3, or a node saying "execution reverted") and an
 * unaffordable transaction onto these errors, wrapped OUTSIDE whatever request
 * error carried them; a timeout, a 429 or an unsupported method is none of them.
 */
export function isChainVerdict(error: unknown): boolean {
  if (isHttpFailure(error)) return false;
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8; depth++) {
    const name = (cur as { name?: string }).name ?? '';
    if (name === 'ExecutionRevertedError' || name === 'ContractFunctionRevertedError'
      || name === 'RawContractError' || name === 'InsufficientFundsError') return true;
    if (CANNOT_PAY.test((cur as { message?: string }).message ?? '')) return true;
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
  /**
   * WALLET-INTERNAL: the gas limit the user was shown. The signer asks a node
   * for a fresh estimate, and refuses if that is far above this one.
   */
  gasSeen?: `0x${string}`;
  /**
   * WALLET-INTERNAL: the most this could cost in fees, in wei, as the user was
   * shown it (`TxPreview.maxFeeWei`). Fees are asked again at signing, and an
   * answer that would cost more than this is refused, whoever gives it.
   */
  feeSeen?: `0x${string}`;
}

/**
 * Strip the fields only the wallet itself may set. Everything a dapp sends
 * goes through here before it reaches a signer.
 */
export function sanitizeDappTx(tx: DappTxRequest): DappTxRequest {
  const { nonce, maxFeePerGas, maxPriorityFeePerGas, gasSeen, feeSeen, ...safe } = tx;
  void nonce; void gasSeen; void feeSeen; void maxFeePerGas; void maxPriorityFeePerGas;
  return safe;
}

function txValue(v: DappTxRequest['value']): bigint {
  if (v === undefined) return 0n;
  return typeof v === 'bigint' ? v : BigInt(v);
}

/** The conditions a simulation has to run under to look like the real thing. */
export interface SimConditions {
  /** what the call offers: EIP-1559 caps, or one price on a chain with no base fee */
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { gasPrice: bigint };
  /** overrides for eth_simulateV1, whose block is otherwise built with zeros */
  block: Partial<Record<
    'baseFeePerGas' | 'prevRandao' | 'feeRecipient' | 'blobBaseFee' | 'beaconRoot', `0x${string}`>>;
}

/**
 * Real fees and real block values for a simulation.
 *
 * A node fills whatever a simulated call leaves out with ZERO: gas price 0,
 * base fee 0, prevrandao 0, and on Ethereum blob base fee 0 and no beacon
 * root (EIP-4788). No mined transaction looks like that, so a
 * contract could check for it, pay out while it was being previewed, and keep
 * the money on chain. Measured on every default endpoint that can simulate:
 * with these set, a contract reads the live values.
 *
 * This removes the zeros that were found, not every possible difference, and
 * state can still change between the preview and the block. The window says so.
 */
export async function simConditions(
  request: (args: { method: string; params: unknown[] }) => Promise<unknown>,
  chainId: number,
): Promise<SimConditions> {
  const [head, tipHex] = await Promise.all([
    request({ method: 'eth_getBlockByNumber', params: ['latest', false] }) as Promise<{
      baseFeePerGas?: `0x${string}`; mixHash?: `0x${string}`; miner?: `0x${string}`;
      excessBlobGas?: `0x${string}`; parentBeaconBlockRoot?: `0x${string}`;
    } | null>,
    request({ method: 'eth_maxPriorityFeePerGas', params: [] }).catch(() => null) as Promise<`0x${string}` | null>,
  ]);
  if (!head || typeof head !== 'object') throw new Error('that node did not answer with a block.');
  const block: SimConditions['block'] = {};
  if (/^0x[0-9a-f]{64}$/i.test(head.mixHash ?? '')) block.prevRandao = head.mixHash;
  if (/^0x[0-9a-f]{40}$/i.test(head.miner ?? '')) block.feeRecipient = head.miner;
  if (head.parentBeaconBlockRoot) {
    // Fresh bytes, not the head's own root: on Ethereum every block has a new
    // root, so a copy of the previous one marks the block as simulated.
    block.beaconRoot = `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  if (head.excessBlobGas) {
    // Read with the opcode itself, as a one-line contract that returns
    // BLOBBASEFEE: several default nodes refuse eth_blobBaseFee.
    const fee = await request({ method: 'eth_call', params: [{ data: '0x4a60005260206000f3' }, 'latest'] });
    block.blobBaseFee = hexQty(BigInt(fee as `0x${string}`));
  }
  if (!head.baseFeePerGas) {
    // see completeDappTx: only a network its owner added can be without one
    if (isBundledChain(chainId)) throw new Error('that node answered a block with no base fee, but this chain has one.');
    const quoted = BigInt(await request({ method: 'eth_gasPrice', params: [] }) as `0x${string}`);
    return { fees: { gasPrice: quoted > MAX_LEGACY_GAS_PRICE_WEI ? MAX_LEGACY_GAS_PRICE_WEI : quoted }, block };
  }
  block.baseFeePerGas = head.baseFeePerGas;
  const wanted = /^0x[0-9a-f]+$/i.test(tipHex ?? '') ? BigInt(tipHex!) : FALLBACK_PRIORITY_FEE_WEI;
  const tip = wanted > MAX_PRIORITY_FEE_WEI ? MAX_PRIORITY_FEE_WEI : wanted;
  return {
    fees: { maxFeePerGas: (BigInt(head.baseFeePerGas) * 12n) / 10n + tip, maxPriorityFeePerGas: tip },
    block,
  };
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
  const call = { account: from, to: tx.to, value, data: tx.data };
  try {
    const { fees: usual, block } = await simConditions((args) => c.request(args as never), chainId);
    // A sweep, a speed-up and a cancel fix their gas and fees. A sweep leaves
    // nothing over, so checked at any other price it could not pay for itself.
    const fixed = tx.gas && tx.maxFeePerGas ? {
      gas: BigInt(tx.gas), maxFeePerGas: BigInt(tx.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas ?? 0),
    } : null;
    // A cap under today's base fee is not refused by the chain, it waits. A
    // node will not simulate at it, so that check uses today's price.
    const fees = fixed && fixed.maxFeePerGas >= BigInt(block.baseFeePerGas ?? 0)
      ? { maxFeePerGas: fixed.maxFeePerGas, maxPriorityFeePerGas: fixed.maxPriorityFeePerGas } : usual;
    let gas: bigint;
    try {
      gas = await c.estimateGas({ ...call, ...fees } as Parameters<typeof c.estimateGas>[0]);
    } catch (e) {
      // eth_call surfaces reverts with reasons that estimateGas hides
      if (isChainVerdict(e)) await c.call(call);
      throw e;
    }
    // the limit it will be signed with (completeDappTx), so the balance check
    // is the real one and not a check against a whole block of gas
    const limit = fixed?.gas ?? (gas * 12n) / 10n;
    await c.call({ ...call, ...fees, gas: limit } as Parameters<typeof c.call>[0]);
    // Both figures come from the same bounded prices the signer uses, never
    // from eth_gasPrice, which a node can set to anything.
    const { now, most } = 'gasPrice' in usual
      ? { now: usual.gasPrice, most: usual.gasPrice * 2n }
      : {
        now: BigInt(block.baseFeePerGas!) + usual.maxPriorityFeePerGas,
        most: (BigInt(block.baseFeePerGas!) + usual.maxPriorityFeePerGas) * 2n,
      };
    const gasWei = gas * now;
    const maxFee = fixed ? fixed.gas * fixed.maxFeePerGas : (tx.gas ? BigInt(tx.gas) : limit) * most;
    const out = [];
    if (value > 0n) out.push({ asset: 'ETH', amount: formatEther(value) });
    return {
      out,
      in_: tx.to
        ? [{ asset: `call → ${tx.to.slice(0, 6)}…${tx.to.slice(-4)}${tx.data ? ` (${tx.data.length / 2 - 1} bytes)` : ''}`, amount: '' }]
        : [{ asset: 'contract deployment', amount: '' }],
      gasEth: formatEther(gasWei),
      gasWei,
      gasLimit: hexQty(limit),
      maxFeeWei: hexQty(maxFee),
      maxFeeEth: formatEther(maxFee),
      ok: true,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      out: [],
      in_: [],
      gasEth: '0',
      gasWei: 0n,
      ok: false,
      error: CANNOT_PAY.test(message)
        ? CANNOT_PAY_TEXT : message.split('\n')[0],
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

/**
 * The signed bytes left the wallet and no clear answer came back: a reply that
 * is not a hash, silence, or a connection that broke. The node may still have
 * passed them on, so this must never read as "nothing was sent": a second
 * attempt signs the NEXT nonce and pays twice. `sentHash` names the
 * transaction. It is a plain field, so it survives the extension's messages.
 */
export class BroadcastUnsure extends Error {
  readonly code = -32603;
  /** what was signed, for the wallet's own record */
  sent?: SentTx;
  constructor(readonly sentHash: `0x${string}`, why: string) {
    super(`${why} The transaction may be on its way. Check the chain before retrying. ${sentHash}`);
    this.name = 'BroadcastUnsure';
  }
}

/** the hash of a transaction that may be on its way, from an error on either side of a message */
export function maybeSentHash(e: unknown): `0x${string}` | null {
  const hash = (e as { sentHash?: unknown } | null)?.sentHash;
  return typeof hash === 'string' && /^0x[0-9a-f]{64}$/i.test(hash) ? hash as `0x${string}` : null;
}

/** codes that mean the request itself was turned away: malformed, unsupported, rejected, not permitted, rate limited */
const REFUSED_CODES = new Set([-32600, -32601, -32602, -32003, -32004, -32005, -32006, -32007, 429]);
/** the same in plain HTTP. 408, 499 and others can follow a request that was already passed on */
const REFUSED_STATUS = new Set([400, 401, 402, 403, 404, 405, 413, 415, 422, 429]);
/**
 * How nodes word a refusal by the transaction pool, which has no code of its
 * own. Each entry is a whole sentence, read from the sources of geth, reth,
 * erigon, nethermind and besu, and must run from the first word to the end or to
 * the punctuation before the details. Loose words such as "fee" or "balance"
 * also turn up in a gateway's own trouble, which refuses nothing.
 */
const REFUSED_WORDS = new RegExp(`^(?:(?:err|error|internal_error|fee_too_low|invalid): ?)?(?:${[
  // price
  '(?:(?:replacement )?transaction )?underpriced', 'transaction gas price below minimum', 'gas price too low', 'gas ?price below (?:configured minimum gas price|current base fee)', 'gasprice is less than the current basefee',
  'fee too low', 'max fee per gas (?:less than block base fee|higher than 2\\^256-1)', 'max priority fee per gas (?:higher than max fee per gas|higher than 2\\^256-1|exceeds max fee per gas)',
  'transaction priority fee below minimum required priority fee \\d+', 'insufficient gas price to replace existing transaction', 'could not replace existing tx',
  'tx fee \\([^)]*\\) exceeds the configured cap', 'transaction fee cap exceeded',
  // funds
  'insufficient funds(?: for (?:transfer|gas(?: \\* (?:gas )?price)?(?: \\+ value)?))?', 'insufficientfunds', 'insufficient balance(?: for transfer)?', 'not enough funds', 'upfront (?:gas )?cost exceeds account balance', 'transaction overdraws from account', 'transaction cost overflow',
  // nonce
  'nonce too (?:high|far in future)', 'nonce has max value', 'nonce gap(?: too large)?', 'transaction nonce is too distant from current sender nonce', 'an invalid transaction with a lower nonce exists', 'gapped-nonce (?:tx|transaction) from delegated accounts?', 'delegation nonce gap',
  // gas and size
  'intrinsic ?gas(?: too (?:low|high)| exceeds gas limit)?', 'insufficient gas for floor data gas cost', 'exceeds (?:block|max transaction) gas limit', 'gas limit (?:reached|overflow|(?:is )?too (?:low|high))', 'transaction gas limit (?:too high|exceeds block gas limit|cap exceeded)', 'gas ?uint(?:64 )?overflow',
  'max initcode size exceeded', 'initcode too large', 'oversized data', 'rlptoolong', 'transaction too large', 'transaction size exceeds the maximum allowed size', 'negative value',
  // sender, signature, type and chain
  'invalid (?:sender|signature|transaction|transaction signature|transaction type|tx)', 'transaction invalid', 'failed to recover sender', 'sender (?:is )?not an eoa', 'sender account not authorized to send transactions', 'transaction sender is not on the whitelist',
  'transaction type not (?:supported|allowed)', 'unsupported transaction type', '(?:rpc )?method (?:is )?not (?:supported|allowed|whitelisted)', '(?:invalid|wrong) chain ?id(?: for signer)?', 'chainid (?:not supported|is required)', 'only replay-protected \\(eip-155\\) transactions allowed over rpc',
  // the pool
  '(?:txpool|transaction pool|mempool|pending sub-pool|basefee sub-pool|queued sub-pool) is full', 'account limit exceeded', 'future transaction tries to replace pending', 'in-flight transaction limit reached for delegated accounts?', '(?:address|authority) already reserved', 'node is syncing',
  '(?:transaction|tx) (?:was |is )?rejected', 'execution reverted', '(?:over )?rate limit(?: exceeded| reached)?', 'too many requests',
].join('|')})(?=$|[:;,.(!]| \\()`, 'i');

/**
 * Did the node clearly turn the bytes away? Only what is known to be a refusal
 * counts. Everything else stays in doubt: a gateway's internal error, a broken
 * reply. A false doubt costs a look at ACTIVITY; a false refusal, a second payment.
 */
function clearlyRefused(e: unknown): boolean {
  for (let at = e as any, i = 0; at && i < 8; at = at.cause, i++) {
    if (at.name === 'HttpRequestError') return REFUSED_STATUS.has(at.status);
    // `details` is the node's own sentence; `message` also quotes the request
    if (at.name === 'RpcRequestError') return REFUSED_CODES.has(at.code) || REFUSED_WORDS.test(String(at.details ?? '').slice(0, 300).trim());
  }
  return false;
}

/** answers that these same bytes cause when they have already arrived: a used nonce, or a known transaction */
const MAYBE_THESE_BYTES = /nonce[ _]?(?:is |\d+ )?(?:too[ _]?low|lower|already)|invalid nonce|\bold ?nonce|\bknown transaction|already ?known|already (?:exists|in )/i;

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
  let unsure = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      // The hash is the one WE computed from the signed bytes. A node's answer
      // names a transaction too, and a lying node can name any one it likes;
      // history and speed-up are keyed by this hash, so it is never taken
      // from the node. (Success still means the node accepted these bytes.)
      const reply = await wc.sendRawTransaction({ serializedTransaction: raw });
      if (typeof reply !== 'string' || !/^0x[0-9a-f]{64}$/i.test(reply)) {
        throw new BroadcastUnsure(hash, 'RPC returned no valid transaction hash.');
      }
      return hash;
    } catch (e) {
      if (e instanceof BroadcastUnsure) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      if (/already known|already imported|same hash/i.test(msg)) return hash;
      // These very bytes can be what the node complains about: a gateway sends
      // them, asks a second node and passes on its answer. A lookup that finds
      // them settles it. One that does not may only be late, so this is never a
      // refusal, whatever code it carries and whoever chose the nonce.
      if (MAYBE_THESE_BYTES.test(msg) && !/execution reverted/i.test(msg)) {
        const found = await wc.request({
          method: 'eth_getTransactionByHash',
          params: [hash],
        } as never).catch(() => null) as { hash?: unknown } | null;
        if (typeof found?.hash === 'string' && found.hash.toLowerCase() === hash.toLowerCase()) return hash;
        throw new BroadcastUnsure(hash, 'The node says this nonce is already used, maybe by this transaction.');
      }
      const slow = /took too long|timed out|timeout/i.test(msg);
      // once one attempt is in doubt, a later refusal does not settle it
      unsure ||= slow || !clearlyRefused(e);
      if (slow) continue;
      if (!unsure) throw e;
      break;
    }
  }
  throw new BroadcastUnsure(hash, 'The node gave no clear answer.');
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

/**
 * sendDappTx, plus the record of exactly what was signed. A BroadcastUnsure
 * carries the same record, and every caller must keep it.
 */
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
  if (tx.from && tx.from.toLowerCase() !== account.address.toLowerCase()) {
    // the window that built this held an older wallet list than the signer
    throw new Error('that transaction was built for another wallet. nothing was signed. look again.');
  }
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
  const sent: SentTx = {
    hash: keccak256(raw),
    chainId,
    from: account.address,
    to: complete.to,
    value: hexQty(txValue(complete.value)),
    data: complete.data,
    nonce: complete.nonce,
    gas: complete.gas,
    maxFeePerGas: complete.maxFeePerGas,
    maxPriorityFeePerGas: complete.maxPriorityFeePerGas,
  };
  try {
    return { hash: await broadcastRawDappTx(endpoint, raw, chainId), sent };
  } catch (e) {
    if (e instanceof BroadcastUnsure) e.sent = sent;
    throw e;
  }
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
export const FALLBACK_PRIORITY_FEE_WEI = 1_000_000_000n;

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
    // The estimate at signing is a second answer from a node. State moves a
    // little between the two; it does not double. A contract that turned
    // expensive after the preview, or a node inflating the figure, stops here.
    if (tx.gasSeen !== undefined && gas * 2n > BigInt(tx.gasSeen) * 3n) {
      throw new Error('this now needs far more gas than the preview showed. nothing was signed. look at a fresh preview.');
    }
  }
  if (gas < 21_000n) throw new Error('the node estimated less gas than any transaction needs, so it was not signed');
  if (gas > GAS_LIMIT_CEILING) throw new Error('that transaction asks for more gas than a block can hold');
  if (tx.feeSeen !== undefined && gas * maxFee > BigInt(tx.feeSeen)) {
    // A tip that moved is cut back to what was shown. A base fee that no longer
    // fits under it means the figure on the screen was wrong: stop.
    const most = BigInt(tx.feeSeen) / gas;
    const base = block?.baseFeePerGas ?? null;
    if (base !== null && most >= (base * 11n) / 10n) {
      maxFee = most;
      if (tip > maxFee) tip = maxFee;
    } else throw new Error('the network fee is now above the maximum you were shown. nothing was signed. look at a fresh preview.');
  }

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
