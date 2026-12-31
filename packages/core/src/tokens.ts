/**
 * Balance sweep + ENS. All reads go through the account's own pool endpoint.
 * The token list is bundled (chains.ts) — no token-list API, no logo CDN.
 */
import { createPublicClient, http, erc20Abi, formatEther, formatUnits, getAddress } from 'viem';
import { normalize } from 'viem/ens';
import type { PublicClient } from 'viem';
import { COLLECTIONS, chainInfo, TOKENS, SCAN_CHAIN_IDS, normalizeContract, type KnownToken } from './chains.js';
import { RAD_TOKEN, type TokenBalance } from './chain.js';
import { agreedAnswer } from './agree.js';

const RAD_KEY = RAD_TOKEN.address.toLowerCase();

/**
 * `timeout` is generous by default because a multicall carrying hundreds of
 * balanceOf calls is a much bigger request than the single eth_call viem sizes
 * its 10s default for, and public endpoints are slow under load.
 */
export function chainClient(endpoint: string, chainId: number, timeout = 8_000): PublicClient {
  return createPublicClient({
    chain: chainInfo(chainId).chain,
    ccipRead: false,
    // retryCount 0 on purpose: the RPC POOL is the retry. Retrying the same
    // unresponsive host just doubles the wait before we try one that works.
    transport: http(endpoint, { timeout, retryCount: 0 }),
  });
}

/** viem nests transport failures under contract/action wrappers when allowFailure is on. */
export function isRpcTransportError(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const named = current as { name?: string; cause?: unknown };
    if (named.name === 'HttpRequestError' || named.name === 'TimeoutError') return true;
    current = named.cause;
  }
  return false;
}

/**
 * Did the CONTRACT refuse, or did the NODE? A plain ERC-20 reverts on
 * `launchFactory()` and an EOA returns no data — both are the contract
 * answering, and "no" is the right reading. A throttled or unreachable
 * endpoint is neither: viem folds that into the same per-call failure shape
 * under allowFailure, and a 429 that carries a JSON-RPC body arrives as an
 * RpcRequestError, not an HttpRequestError, so isRpcTransportError misses it.
 * Measured live: the public Robinhood node answers 429 mid-quote under
 * modest load.
 */
export function isContractRefusal(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && depth < 8; depth++) {
    const name = (cur as { name?: string }).name ?? '';
    if (name === 'ContractFunctionRevertedError' || name === 'ContractFunctionZeroDataError'
      || name === 'RawContractError' || name === 'AbiDecodingZeroDataError') return true;
    if (name === 'HttpRequestError' || name === 'RpcRequestError' || name === 'TimeoutError'
      || name === 'LimitExceededRpcError' || name === 'InternalRpcError') return false;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** the node refused the call for its size, not for its rate or its health */
export function isGasCapRefusal(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8; depth++) {
    const { details, shortMessage, cause } = cur as { details?: unknown; shortMessage?: unknown; cause?: unknown };
    if (/out of gas|gas required exceeds/i.test(`${details ?? ''} ${shortMessage ?? ''}`)) return true;
    cur = cause;
  }
  return false;
}

export type MulticallAnswer = { status: 'success' | 'failure'; result?: unknown; error?: unknown };

/**
 * Quoter reads through multicall3, where the NODE's limits cannot pass for
 * the market's answer.
 *
 * Under allowFailure a refused call comes back as the same failure copied onto
 * every entry, which looks exactly like a quoter that found no pool. Two
 * refusals do that, both measured 2026-10-26 on publicnode and drpc. One is
 * the gas cap: one empty 1bp pool walks its whole tick range for 36–40M gas,
 * so a route search holding one is refused whole at 50M ("out of gas: gas
 * required exceeds: 50000000"). Those entries are asked again, half as many
 * per call, and an entry that does not fit alone stays a failure — a route
 * that costs more than a node's cap to quote is no route to sign anyway. The
 * other is a rate limit or an outage, which throws: the caller's endpoint
 * pool is the retry, and "no pool" is not something a throttled node said.
 *
 * Measured over 51 answered mainnet pairs, a call the node accepts loses no
 * entries to gas, so the common case stays one round trip.
 */
export async function multicallUnderGasCap(
  c: PublicClient,
  contracts: readonly unknown[],
): Promise<MulticallAnswer[]> {
  if (!contracts.length) return [];
  const answered = (await c.multicall({
    allowFailure: true,
    // the whole list in one eth_call unless the node refuses it; viem's own
    // 1KB chunking would split it before the node had a say
    batchSize: 16_384,
    contracts: contracts as never,
  })) as MulticallAnswer[];
  // A missing pool makes the quoter revert; anything else is the node.
  const nodeFailure = answered.find((r) => (
    r.status === 'failure' && !isContractRefusal(r.error) && !isGasCapRefusal(r.error)
  ));
  if (nodeFailure) throw nodeFailure.error;
  const tooBig = answered.flatMap((r, i) => (r.status === 'failure' && isGasCapRefusal(r.error) ? [i] : []));
  if (!tooBig.length || contracts.length === 1) return answered;
  const again = tooBig.map((i) => contracts[i]);
  const half = Math.ceil(again.length / 2);
  const [first, second] = await Promise.all([
    multicallUnderGasCap(c, again.slice(0, half)),
    multicallUnderGasCap(c, again.slice(half)),
  ]);
  [...first, ...second].forEach((r, n) => { answered[tooBig[n]] = r; });
  return answered;
}

/**
 * The NODE failed, positively identified — the other half of the question
 * above, for callers where an unrecognised failure must stay the contract's
 * answer. A token whose symbol() is bytes32 fails to DECODE as a string, and
 * that is the contract answering oddly, not the node going away; only a
 * transport error or a JSON-RPC error from the node itself counts here.
 */
export function isNodeFailure(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8; depth++) {
    const name = (cur as { name?: string }).name ?? '';
    if (/Revert|ZeroData|^RawContractError$|^AbiDecoding/.test(name)) return false;
    if (name === 'HttpRequestError' || name === 'TimeoutError' || /RpcError$/.test(name)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Native + token balances for one chain, batched where the chain supports it.
 *
 * Every bundled token uses multicall3, so the list can grow to hundreds
 * without turning a refresh into hundreds of requests. An owner-added network
 * has no promised Multicall3 deployment, so its owner-added contracts fall
 * back to bounded direct reads. Zero balances drop out; $RAD keeps its row on
 * mainnet because it is the house token.
 */
/** keep only well-formed, unique token entries; see scanCollections for why */
export function usableTokens(list: KnownToken[]): KnownToken[] {
  const seen = new Set<string>();
  const out: KnownToken[] = [];
  for (const t of list) {
    if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 36) continue;
    const addr = normalizeContract(t?.address);
    if (!addr) continue;
    if (seen.has(addr.toLowerCase())) continue;
    seen.add(addr.toLowerCase());
    out.push({ ...t, address: addr });
  }
  return out;
}

/** A contract read that can be served either by Multicall3 or directly. */
export interface ContractRead {
  address: `0x${string}`;
  abi: readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
}

export type ContractReadResult =
  | { status: 'success'; result: unknown }
  | { status: 'failure'; result?: undefined; error?: unknown };

/**
 * Read contracts through a configured Multicall3, or directly when a custom
 * chain has no declared deployment. `defineChain` deliberately does not guess
 * a Multicall3 address for an owner-supplied chain: an absent deployment must
 * not make every manually added asset appear to have a zero balance.
 */
export async function readContracts(
  c: PublicClient,
  chainId: number,
  contracts: readonly ContractRead[],
  batchSize?: number,
): Promise<ContractReadResult[]> {
  if (chainInfo(chainId).chain.contracts?.multicall3?.address) {
    return c.multicall({
      allowFailure: true,
      ...(batchSize !== undefined ? { batchSize } : {}),
      contracts: contracts as never,
    }) as Promise<ContractReadResult[]>;
  }

  const results: ContractReadResult[] = [];
  // A manually tracked list can still be long. Bound parallel requests so an
  // owner-operated node is not flooded just because it has no Multicall3.
  for (let start = 0; start < contracts.length; start += 16) {
    const batch = await Promise.all(contracts.slice(start, start + 16).map(async (contract) => {
      try {
        return { status: 'success' as const, result: await c.readContract(contract as never) };
      } catch (error) {
        return { status: 'failure' as const, error };
      }
    }));
    results.push(...batch);
  }
  return results;
}

/**
 * Keep the house token visible before its balance is known. A sweep that reads
 * Ethereum always returns this row, a zero included, so a missing one means no
 * node has answered yet: the placeholder says "—", never 0, and a later sweep
 * replaces it with the balance the contract returns.
 *
 * Match the canonical contract, never the symbol. Anyone can deploy a token
 * called `$RAD`; its label must not earn the house-token treatment.
 */
export function withRadBalance(rows: TokenBalance[]): TokenBalance[] {
  const found = rows.findIndex((b) =>
    (b.chainId ?? 1) === 1 && b.address?.toLowerCase() === RAD_KEY,
  );
  if (found >= 0) {
    const canonical = rows[found];
    const normalized: TokenBalance = {
      ...canonical,
      symbol: RAD_TOKEN.symbol,
      name: RAD_TOKEN.name,
      decimals: RAD_TOKEN.decimals,
      address: RAD_TOKEN.address,
      chainId: 1,
    };
    return [...rows.slice(0, found), normalized, ...rows.slice(found + 1)];
  }

  const placeholder: TokenBalance = {
    ...RAD_TOKEN,
    amount: '—',
    raw: 0n,
    chainId: 1,
    unread: true,
  };
  const mainnetNative = rows.findIndex((b) => (b.chainId ?? 1) === 1 && !b.address);
  const at = mainnetNative >= 0 ? mainnetNative + 1 : rows.length;
  return [...rows.slice(0, at), placeholder, ...rows.slice(at)];
}

export async function sweepBalances(
  endpoint: string,
  chainId: number,
  address: `0x${string}`,
  extra: KnownToken[] = [],
  /** told the native balance even when the token read then fails the sweep */
  onNative?: (row: TokenBalance) => void,
): Promise<TokenBalance[]> {
  const c = chainClient(endpoint, chainId);
  const info = chainInfo(chainId);
  // one malformed address fails the entire multicall batch, taking every other
  // balance with it — so bad entries are dropped, not trusted
  const list = usableTokens([...(TOKENS[chainId] ?? []), ...extra]);

  const [native, balances] = await Promise.all([
    c.getBalance({ address }),
    list.length
      ? readContracts(c, chainId, list.map((t) => ({
        address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [address],
      })),
        // viem chunks multicall calldata at 1KB by default, which is about 25
        // balanceOf calls — so the bundled list quietly became 16 round trips
        // per refresh once it grew. Measured on every endpoint we ship: 396
        // tokens go through as ONE eth_call at this size, and faster.
        16_384)
      : Promise.resolve([]),
  ]);
  const nativeRow: TokenBalance = {
    symbol: info.nativeSymbol,
    name: 'Ether',
    amount: formatAmount(formatEther(native)),
    raw: native,
    decimals: 18,
    chainId,
  };
  onNative?.(nativeRow);
  // A token that reverts is the token answering; anything else is the node.
  // allowFailure copies a node's refusal onto every token, and dropping them
  // showed the wallet as holding only ETH: rpc.flashbots.net answers
  // eth_getBalance and refuses eth_call, so every wallet pinned to it lost its
  // tokens without a word. Hand the chain to the next endpoint instead.
  for (const r of balances) {
    if (r.status === 'failure' && !isContractRefusal(r.error)) throw r.error;
  }

  const out: TokenBalance[] = [nativeRow];
  balances.forEach((r, i) => {
    if (r.status !== 'success') return;
    const t = list[i];
    const raw = r.result as bigint;
    if (raw === 0n && !(chainId === 1 && t.address.toLowerCase() === RAD_KEY)) return;
    out.push({
      symbol: t.symbol,
      name: t.name,
      amount: formatAmount(formatUnits(raw, t.decimals)),
      raw,
      decimals: t.decimals,
      address: t.address,
      chainId,
    });
  });
  return out;
}

/** one chain's slice of a multi-chain sweep, including how it failed */
export interface ChainSweep {
  chainId: number;
  balances: TokenBalance[];
  error?: string;
  /**
   * The native balance of a chain whose TOKENS no node would read. Kept apart
   * from `balances`, which stays empty beside an error: a caller that keeps the
   * chain's earlier rows must replace the old native row, not add to it. Use
   * `sweptRows` and `mergeSweeps`.
   */
  native?: TokenBalance;
}

/** what a sweep did read on its chain, the native balance of a failed one included */
export function sweptRows(sweep: ChainSweep): TokenBalance[] {
  if (sweep.error === undefined) return sweep.balances;
  return sweep.native ? [sweep.native] : [];
}

/** did this sweep leave an earlier row unread, so that the row must stay? */
export function rowUnread(
  sweep: ChainSweep | undefined,
  row: { address?: string },
): boolean {
  return sweep?.error !== undefined && !(sweep.native && !row.address);
}

/** the new rows, plus the earlier ones the sweep could not read again */
export function mergeSweeps(sweeps: ChainSweep[], previous: TokenBalance[]): TokenBalance[] {
  const byChain = new Map(sweeps.map((s) => [s.chainId, s]));
  return [
    ...sweeps.flatMap(sweptRows),
    ...previous.filter((b) => rowUnread(byChain.get(b.chainId ?? 1), b)),
  ];
}

/** per chain, the start number of the newest sweep that read its native coin, read its tokens, or landed at all */
export type SweepClock = Record<number, { native: number; tokens: number; tried: number }>;

/**
 * What a sweep still has to say by the time it lands.
 *
 * Two sweeps can overlap, and the one that asked first can be answered last.
 * `started` numbers sweeps in the order they asked. A part of a chain that a
 * later sweep has read keeps the later answer, taken from `current`; a part
 * the later sweep failed to read still takes this one, because an attempt is
 * not a read. A chain this sweep has nothing newer for is LEFT OUT: the caller
 * must keep that chain's rows and its error. Records what landed in `clock`.
 */
export function landSweeps(
  sweeps: ChainSweep[],
  started: number,
  clock: SweepClock,
  current: TokenBalance[],
): ChainSweep[] {
  return sweeps.flatMap((sweep) => {
    const id = sweep.chainId;
    const at = clock[id] ?? { native: 0, tokens: 0, tried: 0 };
    const read = sweep.error === undefined;
    const nativeIsNews = (read || !!sweep.native) && at.native <= started;
    clock[id] = {
      native: nativeIsNews ? started : at.native,
      tokens: read ? Math.max(at.tokens, started) : at.tokens,
      tried: Math.max(at.tried, started),
    };
    if (at.tokens > started) return [];
    if (!read) return nativeIsNews || at.tried <= started ? [sweep] : [];
    const native = nativeIsNews ? undefined : current.find((b) => (b.chainId ?? 1) === id && !b.address);
    return [native ? { chainId: id, balances: [native, ...sweep.balances.filter((b) => b.address)] } : sweep];
  });
}

/**
 * Sweep several chains at once, each through its OWN endpoint.
 *
 * Splitting the read across chains is not just for coverage: no single
 * endpoint gets to see your whole footprint. A chain that fails comes back
 * carrying its error rather than taking the others down — a dead RPC on one
 * chain must never blank the balances you do have.
 */
export async function sweepChains(
  endpointsFor: (chainId: number) => string[],
  address: `0x${string}`,
  chainIds: number[] = SCAN_CHAIN_IDS,
  extra: Record<number, KnownToken[]> = {},
): Promise<ChainSweep[]> {
  // every endpoint's own answer, so a chain that did not answer names who
  // said what instead of only the last of them
  const failed: Record<number, string[]> = {};
  const native: Record<number, TokenBalance> = {};
  const results = await Promise.allSettled(
    chainIds.map((id) => withFailover(endpointsFor(id), async (ep) => {
      try {
        return await sweepBalances(ep, id, address, extra[id] ?? [], (row) => { native[id] = row; });
      } catch (error) {
        (failed[id] ??= []).push(describeEndpointFailure(ep, error));
        throw error;
      }
    })),
  );
  return chainIds.map((chainId, i) => {
    const r = results[i];
    return r.status === 'fulfilled'
      ? { chainId, balances: r.value }
      : {
        chainId,
        balances: [],
        error: failed[chainId]?.join(' · ') || (r.reason as Error).message.split('\n')[0],
        ...(native[chainId] ? { native: native[chainId] } : {}),
      };
  });
}

/**
 * One endpoint's failure, short enough for a banner: the host and the HTTP
 * status or JSON-RPC error code, else the first line of the error. Never the
 * full URL — a user's own endpoint can carry an API key in its path.
 */
export function describeEndpointFailure(endpoint: string, error: unknown): string {
  let host = endpoint;
  try { host = new URL(endpoint).host; } catch { /* keep it as configured */ }
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    const { status, code, cause } = current as { status?: unknown; code?: unknown; cause?: unknown };
    if (typeof status === 'number') return `${host}: HTTP ${status}`;
    if (typeof code === 'number') return `${host}: RPC error ${code}`;
    current = cause;
  }
  return `${host}: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`;
}

/**
 * Try each endpoint in turn until one answers.
 *
 * Accounts are pinned to an endpoint by address hash so that no single node
 * sees your whole address set — but that pinning meant one slow endpoint made
 * one wallet permanently look broken while its neighbours were fine (switching
 * accounts appeared to "fix" it, because it moved you to a different node).
 * The pool is there to be failed over to; this is where that happens.
 */
export async function withFailover<T>(
  endpoints: string[],
  run: (endpoint: string) => Promise<T>,
): Promise<T> {
  const list = endpoints.length ? endpoints : [''];
  let last: unknown;
  for (const ep of list) {
    try {
      return await run(ep);
    } catch (e) {
      last = e;
    }
  }
  const msg = last instanceof Error ? last.message.split('\n')[0] : String(last);
  throw new Error(
    list.length > 1 ? `all ${list.length} endpoints failed — last said: ${msg}` : msg,
  );
}

/**
 * Identify an ERC-20 the user pasted in, so it can join the bundled list.
 * Refuses anything that cannot answer the three questions that make a token a
 * token — a contract that will not say its own decimals cannot be shown as a
 * balance without lying about the amount.
 */
export async function probeToken(
  endpoint: string,
  chainId: number,
  address: string,
  owner: `0x${string}`,
): Promise<{ token: KnownToken; balance: TokenBalance } | null> {
  const addr = normalizeContract(address);
  if (!addr) throw new Error('that is not a valid address, bro — check the checksum');
  const c = chainClient(endpoint, chainId);
  const [sym, name, dec, bal] = await readContracts(c, chainId, [
    { address: addr, abi: erc20Abi, functionName: 'symbol' },
    { address: addr, abi: erc20Abi, functionName: 'name' },
    { address: addr, abi: erc20Abi, functionName: 'decimals' },
    { address: addr, abi: erc20Abi, functionName: 'balanceOf', args: [owner] },
  ]);
  // a node that did not answer is not a contract that refused: throw, so the
  // caller's pool asks the next node instead of reporting "not a token"
  const nodeDown = [sym, name, dec, bal].find((r) => r.status === 'failure' && isNodeFailure(r.error));
  if (nodeDown?.status === 'failure') throw nodeDown.error;
  if (sym.status !== 'success' || dec.status !== 'success' || bal.status !== 'success') return null;
  const decimals = Number(dec.result);
  const raw = bal.result as bigint;
  const token: KnownToken = {
    address: addr,
    symbol: sym.result as string,
    name: name.status === 'success' ? (name.result as string) : (sym.result as string),
    decimals,
  };
  return {
    token,
    balance: {
      ...token, amount: formatAmount(formatUnits(raw, decimals)), raw, chainId,
    },
  };
}

/**
 * Read a list of discovered token contracts back OFF THE CHAIN.
 *
 * An indexer hands us addresses; this is what turns them into rows. Symbol,
 * name, decimals and the balance all come from the contract itself through the
 * user's own RPC, in one multicall per batch of 50 when the chain has one —
 * so a provider that lies about what you hold produces a contract that answers
 * 0, not a fake balance, and a provider that lies about decimals cannot make
 * 1 USDC read as a million.
 * Anything that will not answer `decimals` and `balanceOf` is dropped: a
 * balance shown without decimals is a wrong number, not a partial one.
 */
export async function readTokens(
  endpoint: string,
  chainId: number,
  owner: `0x${string}`,
  addresses: `0x${string}`[],
): Promise<TokenBalance[]> {
  const list = [...new Set(addresses.map((a) => normalizeContract(a)).filter(Boolean) as `0x${string}`[])];
  if (!list.length) return [];
  const c = chainClient(endpoint, chainId);
  const out: TokenBalance[] = [];
  // batched rather than capped: one multicall per 50 contracts, so a long tail
  // costs more round trips but is never silently truncated
  for (let i = 0; i < list.length; i += 50) {
    const batch = list.slice(i, i + 50);
    const res = await readContracts(c, chainId, batch.flatMap((address) => [
      { address, abi: erc20Abi, functionName: 'symbol' },
      { address, abi: erc20Abi, functionName: 'name' },
      { address, abi: erc20Abi, functionName: 'decimals' },
      { address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] },
    ]));
    batch.forEach((address, j) => {
      const [sym, name, dec, bal] = res.slice(j * 4, j * 4 + 4);
      if (dec.status !== 'success' || bal.status !== 'success') return;
      const raw = bal.result as bigint;
      if (raw === 0n) return;
      const decimals = Number(dec.result);
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return;
      const symbol = sym.status === 'success' ? String(sym.result) : '???';
      out.push({
        symbol,
        name: name.status === 'success' ? String(name.result) : symbol,
        amount: formatAmount(formatUnits(raw, decimals)),
        raw,
        decimals,
        address,
        chainId,
      });
    });
  }
  return out;
}

/**
 * Forward ENS: "bro.eth" -> address, by the word of two nodes in the pool.
 *
 * One node used to decide, and the address it gave is where the money goes.
 * `address` is null when the nodes agree that the name has none. It throws when
 * they do not agree or do not answer, which is not the same thing.
 */
export async function resolveEns(
  endpoints: string[], name: string,
): Promise<{ address: `0x${string}` | null; nodes: number }> {
  const normal = normalize(name);
  const { value, nodes } = await agreedAnswer(
    endpoints,
    (endpoint) => chainClient(endpoint, 1).getEnsAddress({ name: normal, strict: true }).catch((e) => {
      if (isContractRefusal(e)) return null;
      throw e;
    }),
    (address) => address?.toLowerCase() ?? 'none',
  );
  return { address: value, nodes };
}

const erc165 = [{
  type: 'function', name: 'supportsInterface', stateMutability: 'view',
  inputs: [{ name: 'id', type: 'bytes4' }], outputs: [{ type: 'bool' }],
}] as const;

/** What an approve(address,uint256) on this contract is measured in. */
export interface ApprovalUnits {
  /** null when the contract does not say: an amount cannot be read as tokens */
  decimals: number | null;
  /** an ERC-721: the number is a token id and not an amount */
  nft: boolean;
  /** where that comes from: the bundled list, or how many nodes agreed */
  nodes: number | 'list';
  /** what `owner` holds now, the LOWEST figure any node gave; null when unread */
  balance: bigint | null;
}

/**
 * Read the units of a token before a spending limit is written in them.
 *
 * The decimals turn "100" into calldata, so a wrong figure is a wrong limit
 * and the window would still show 100. The bundled list was checked against the
 * chain when it was built, so a listed token never asks. For any other, two
 * nodes must give the same answer. 36 is the most a real token has.
 */
export async function readApprovalUnits(
  endpoints: string[], chainId: number, token: `0x${string}`, owner: `0x${string}` | null,
): Promise<ApprovalUnits> {
  const listed = (TOKENS[chainId] ?? []).find((t) => t.address.toLowerCase() === token.toLowerCase());
  const balanceOf = async (endpoint: string): Promise<bigint | null> => (owner
    ? chainClient(endpoint, chainId).readContract({
      address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner],
    }).catch(() => null)
    : null);
  const lowest = (all: Array<bigint | null>): bigint | null => all
    .reduce((a, b) => (a === null || (b !== null && b < a) ? b : a), null);
  if (listed) {
    const balance = await withFailover(endpoints, async (endpoint) => {
      const read = await balanceOf(endpoint);
      if (read === null) throw new Error('no balance');
      return read;
    }).catch(() => null);
    return { decimals: listed.decimals, nft: false, nodes: 'list', balance };
  }
  if ((COLLECTIONS[chainId] ?? []).some((n) => n.address.toLowerCase() === token.toLowerCase())) {
    return { decimals: null, nft: true, nodes: 'list', balance: null };
  }
  const { nodes, value, votes } = await agreedAnswer(endpoints, async (endpoint) => {
    const c = chainClient(endpoint, chainId);
    // the contract's own refusal is an answer; a node that fails has no vote
    const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch((e) => {
      if (contractHasNoAnswer(e)) return null;
      throw e;
    });
    const [decimals, nft, balance] = await Promise.all([
      orNull(c.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' })),
      orNull(c.readContract({ address: token, abi: erc165, functionName: 'supportsInterface', args: ['0x80ac58cd'] })),
      balanceOf(endpoint),
    ]);
    const usable = decimals !== null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36;
    // A contract with real decimals is a token, whatever else it claims: an
    // amount called "NFT #…" would skip every check on the limit. Some NFT
    // collections answer 0 decimals, so 0 does not decide it.
    const isNft = nft === true && !(usable && decimals > 0);
    return { decimals: usable && !isNft ? decimals : null, nft: isNft, balance };
  }, (v) => `${v.decimals}|${v.nft}`);
  return { decimals: value.decimals, nft: value.nft, nodes, balance: lowest(votes.map((v) => v.balance)) };
}

/**
 * The CONTRACT gave no usable answer, positively identified. Everything else,
 * a throttled node above all, is a node without a vote. Old tokens (EOS, GNT)
 * halt on a function they do not have, and a node reports that as an RPC error.
 */
function contractHasNoAnswer(error: unknown): boolean {
  if (isContractRefusal(error)) return true;
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8; depth++) {
    const { name, details, shortMessage, cause } = cur as Record<string, unknown>;
    if (/^AbiDecoding|^PositionOutOfBounds|^InvalidBytesBoolean/.test(String(name ?? ''))) return true;
    if (/execution reverted|invalid ?(fe)? ?opcode|invalid ?jump|stack ?underflow|out ?of ?gas/i
      .test(`${details ?? ''} ${shortMessage ?? ''}`)) return true;
    cur = cause;
  }
  return false;
}

/** Reverse ENS: address -> primary name, or null. */
export async function lookupEns(endpoint: string, address: `0x${string}`): Promise<string | null> {
  try {
    return await chainClient(endpoint, 1).getEnsName({ address });
  } catch {
    return null;
  }
}

/**
 * Four decimals is plenty for a balance row, but a dust balance must not
 * render as a flat "0" — a row saying you hold zero of something you actually
 * hold is a lie, and it is exactly what a scam airdrop looks like.
 */
export function formatAmount(s: string): string {
  const [i, f = ''] = s.split('.');
  const ff = f.slice(0, 4).replace(/0+$/, '');
  if (!ff) {
    return i === '0' && /[1-9]/.test(f) ? '<0.0001' : i;
  }
  return `${i}.${ff}`;
}
