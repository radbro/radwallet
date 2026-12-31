/**
 * WHAT THIS TRANSACTION ACTUALLY MOVES.
 *
 * `previewDappTx` answers "does it revert, and what does it cost" — which is
 * necessary and not sufficient. A swap looks like `call → 0x8876…0904 (1518
 * bytes)` and tells you nothing about the two assets changing hands. This
 * module answers the question people actually have before signing: what leaves
 * this wallet, and what arrives.
 *
 * HOW, WITHOUT A SERVER. `eth_simulateV1` executes the call against the real
 * head state and hands back the LOGS it would emit. Every ERC-20 and ERC-721
 * movement is a `Transfer` event, and with `traceTransfers: true` the node
 * synthesises the same shape for native ETH under the sentinel address
 * 0xeee…eee. So one round trip yields the complete picture, decoded here, with
 * nobody's API key and nobody's server.
 *
 * Measured support across the endpoints this wallet ships (the method is
 * recent, and older nodes simply do not have it):
 *
 *   ethereum-rpc.publicnode.com      YES      eth.drpc.org        no
 *   base-rpc.publicnode.com          YES      base.drpc.org       no
 *   mainnet.base.org                 YES      rpc.flashbots.net   no
 *   arbitrum-one-rpc.publicnode.com  YES
 *   rpc.mainnet.chain.robinhood.com  YES
 *
 * At least one endpoint per chain can do it, which is why callers should reach
 * this through the pool's failover rather than the pinned endpoint alone. When
 * nothing can, this returns null — never an empty move list, because "nothing
 * moves" and "we could not find out" must not look the same to someone about
 * to sign.
 *
 * These are the transfers the CURRENT state produces. A transaction is not a
 * promise: state can change before it lands, and a contract can behave
 * differently when it does. The UI says so rather than presenting this as a
 * guarantee.
 */
import { decodeAbiParameters, formatUnits, getAddress } from 'viem';
import { CANNOT_PAY_TEXT, isChainVerdict, isHttpFailure, simConditions, type DappTxRequest } from './chain.js';
import { chainClient } from './tokens.js';
import { PERMIT2 } from './swapv4.js';
import { CHAINS, COLLECTIONS, TOKENS, normalizeContract, type KnownToken } from './chains.js';

/** keccak256('Transfer(address,address,uint256)') */
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
/** keccak256('Approval(address,address,uint256)') */
const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
/** WETH9: keccak256('Deposit(address,uint256)') and keccak256('Withdrawal(address,uint256)') */
const WETH_DEPOSIT = '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c';
const WETH_WITHDRAWAL = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';
/** Permit2's Approval(owner, token, spender, uint160, uint48) and Permit(… , uint48 nonce) */
const PERMIT2_GRANTS = [
  '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b',
  '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec',
];
/** keccak256('ApprovalForAll(address,address,bool)') */
const APPROVAL_FOR_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';
/** keccak256('TransferSingle(address,address,address,uint256,uint256)') */
const TRANSFER_SINGLE = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62';
/** keccak256('TransferBatch(address,address,address,uint256[],uint256[])') */
const TRANSFER_BATCH = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb';

/**
 * The address `eth_simulateV1` reports native ETH movement under when
 * traceTransfers is on. It is not a contract; it is a sentinel.
 */
const NATIVE_SENTINEL = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

export interface AssetMove {
  kind: 'native' | 'erc20' | 'erc721' | 'erc1155';
  /** null for native */
  address: `0x${string}` | null;
  symbol: string;
  name: string;
  decimals: number;
  /** signed and netted: negative leaves this wallet, positive arrives */
  raw: bigint;
  /** formatted, unsigned — the sign is `raw` and the UI draws an arrow */
  amount: string;
  /** for ERC-721 and ERC-1155, the ids that moved, all in the direction of `raw` */
  tokenIds: string[];
  /** for ERC-1155, how many of each id, in the order of `tokenIds` */
  quantities?: string[];
  /**
   * The contract is on the wallet's bundled list. Everything else named itself:
   * anyone can deploy a token whose symbol() is "USDC".
   */
  verified?: boolean;
  /** not verified, and it carries the name of something that is */
  lookalike?: boolean;
}

/**
 * Spending power this transaction hands out, read from the approval EVENTS the
 * simulation emitted for the signing wallet. Calldata can hide a grant (a
 * non-canonical bool, a multicall wrapper, a contract that approves as a side
 * effect); an event cannot, because the token itself writes it.
 */
export interface SimApproval {
  /** 'erc20' is an allowance; 'all' is ApprovalForAll; 'nft' is one ERC-721 token */
  kind: 'erc20' | 'all' | 'nft';
  /** the contract that emitted the event */
  token: `0x${string}`;
  spender: `0x${string}`;
  /** the allowance; null means everything (ApprovalForAll), or one whole NFT */
  amount: bigint | null;
  /** the token an 'nft' approval is for */
  tokenId?: string;
}

export interface SimResult {
  ok: boolean;
  /** the revert reason, when the call fails */
  reverted?: string;
  gasUsed: bigint;
  /** netted per asset, biggest movement first; empty means nothing moved */
  moves: AssetMove[];
  /**
   * Nonzero allowances and ApprovalForAll grants made BY the simulated wallet,
   * in order of appearance. Empty means none were emitted, not that the node
   * could not tell: a node that cannot simulate returns null instead.
   */
  approvals: SimApproval[];
}

export interface SimLog { address: string; topics: string[]; data: string }

export interface NetSlot {
  raw: bigint;
  ids: Map<string, bigint>;
  erc721: boolean;
  erc1155?: boolean;
}

const erc20Meta = [
  { name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { name: 'name', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const;

const addrFromTopic = (t: string): string => `0x${t.slice(-40)}`.toLowerCase();

const ZERO = `0x${'0'.repeat(40)}`;
const MASK_160 = (1n << 160n) - 1n;

interface Movement { from: string; to: string; items: { id: bigint | null; amount: bigint }[] }

/** One log as a movement of assets, or null when it is not one. */
function readMovement(log: SimLog): { kind: 'erc20' | 'erc721' | 'erc1155'; move: Movement } | null {
  const t = log.topics ?? [];
  const topic0 = t[0]?.toLowerCase();
  try {
    if (topic0 === TRANSFER) {
      // Older NFTs (CryptoKitties) index nothing: from, to and the id are all data.
      if (t.length === 1) {
        const [from, to, id] = decodeAbiParameters(
          [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], log.data as `0x${string}`,
        );
        const addr = (w: bigint): string => `0x${(w & MASK_160).toString(16).padStart(40, '0')}`;
        return { kind: 'erc721', move: { from: addr(from), to: addr(to), items: [{ id, amount: 1n }] } };
      }
      // 3 topics => ERC-20 (amount in data); 4 => ERC-721 (id indexed)
      const from = addrFromTopic(t[1] ?? '');
      const to = addrFromTopic(t[2] ?? '');
      if (t.length === 4) return { kind: 'erc721', move: { from, to, items: [{ id: BigInt(t[3]), amount: 1n }] } };
      return {
        kind: 'erc20',
        move: { from, to, items: [{ id: null, amount: log.data && log.data !== '0x' ? BigInt(log.data) : 0n }] },
      };
    }
    // topics are operator, from, to
    if ((topic0 === TRANSFER_SINGLE || topic0 === TRANSFER_BATCH) && t.length === 4) {
      const from = addrFromTopic(t[2]);
      const to = addrFromTopic(t[3]);
      if (topic0 === TRANSFER_SINGLE) {
        const [id, amount] = decodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], log.data as `0x${string}`);
        return { kind: 'erc1155', move: { from, to, items: [{ id, amount }] } };
      }
      const [ids, amounts] = decodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], log.data as `0x${string}`);
      return { kind: 'erc1155', move: { from, to, items: ids.map((id, i) => ({ id, amount: amounts[i] ?? 0n })) } };
    }
  } catch { /* not the shape its topic claims */ }
  return null;
}

/** WETH9's own mint and burn, as a movement from or to nobody */
function readWrap(log: SimLog): ReturnType<typeof readMovement> {
  const topic0 = log.topics?.[0]?.toLowerCase();
  if ((topic0 !== WETH_DEPOSIT && topic0 !== WETH_WITHDRAWAL) || log.topics.length !== 2) return null;
  try {
    const who = addrFromTopic(log.topics[1]);
    const items = [{ id: null, amount: BigInt(log.data) }];
    return {
      kind: 'erc20',
      move: topic0 === WETH_DEPOSIT ? { from: ZERO, to: who, items } : { from: who, to: ZERO, items },
    };
  } catch {
    return null;
  }
}

/**
 * Net every transfer in `logs` that touches `owner`, per asset contract:
 * ERC-20, ERC-721, and ERC-1155 single and batch. Keyed by contract; a contract
 * that emits a second kind gets a second slot, `address#kind`, because an
 * amount and a count of ids cannot share one total.
 * Canned logs test this pure calculation without a live node.
 *
 * `wrapped` is the chain's own wrapped-native contract. WETH9 mints and burns
 * with Deposit and Withdrawal and no Transfer, so an unwrap showed ETH arriving
 * and nothing leaving. Only that one contract is believed about those events.
 */
export function netTransfers(logs: SimLog[], owner: string, wrapped?: string): Map<string, NetSlot> {
  const me = owner.toLowerCase();
  const weth = wrapped?.toLowerCase();
  const netted = new Map<string, NetSlot>();
  // some deployments emit the Transfer to or from zero as well: count it once
  const minted = new Map<string, number>();
  if (weth) {
    for (const log of logs) {
      if (log.address.toLowerCase() !== weth || log.topics?.[0]?.toLowerCase() !== TRANSFER) continue;
      const m = readMovement(log)?.move;
      if (!m || (m.from !== ZERO && m.to !== ZERO)) continue;
      const key = `${m.from}|${m.to}|${m.items[0].amount}`;
      minted.set(key, (minted.get(key) ?? 0) + 1);
    }
  }
  for (const log of logs) {
    let read = readMovement(log);
    if (!read && weth && log.address.toLowerCase() === weth) {
      read = readWrap(log);
      const m = read?.move;
      const key = m ? `${m.from}|${m.to}|${m.items[0].amount}` : '';
      const twin = minted.get(key) ?? 0;
      if (twin > 0) { minted.set(key, twin - 1); continue; }
    }
    if (!read) continue;
    const { from, to, items } = read.move;
    if (from !== me && to !== me) continue;
    if (from === me && to === me) continue; // to yourself: nothing changes

    const kindOf = (s: NetSlot): string => (s.erc1155 ? 'erc1155' : s.erc721 ? 'erc721' : 'erc20');
    let key = log.address.toLowerCase();
    const first = netted.get(key);
    if (first && kindOf(first) !== read.kind) key = `${key}#${read.kind}`;
    const slot = netted.get(key) ?? {
      raw: 0n, ids: new Map<string, bigint>(), erc721: read.kind === 'erc721',
      ...(read.kind === 'erc1155' ? { erc1155: true } : {}),
    };
    const sign = from === me ? -1n : 1n;
    for (const { id, amount } of items) {
      slot.raw += sign * amount;
      if (id !== null) slot.ids.set(id.toString(), (slot.ids.get(id.toString()) ?? 0n) + sign * amount);
    }
    netted.set(key, slot);
  }
  return netted;
}

/**
 * Every allowance or ApprovalForAll the simulation emitted for `owner`.
 *
 * This reads EVENTS, not calldata, on purpose. A grant can be dressed up in
 * calldata a decoder will not recognise (a bool word of 2, a multicall wrapper,
 * a router that approves as a side effect), but whatever the token accepted it
 * has to announce. The ApprovalForAll data word is read as "any nonzero bit
 * means approved" because that is how a contract without a strict bool check
 * treats it, and a strict decoder here would reopen the bypass.
 *
 * Counts only: owner === wallet (case-insensitive), a nonzero ERC-20 amount, or
 * an approved ApprovalForAll. A 4-topic Approval is power over ONE ERC-721
 * token, unless it approves the zero address, which clears it. Order of first
 * appearance; identical (kind, token, spender) collapse to the largest amount.
 * Pure, like `netTransfers`, so it is tested with canned logs.
 */
export function approvalsFromLogs(logs: SimLog[], owner: string): SimApproval[] {
  const me = owner.toLowerCase();
  const found = new Map<string, SimApproval>();
  for (const log of logs) {
    const topic0 = log.topics?.[0]?.toLowerCase();
    // Permit2 keeps its own list of who may spend what, and announces it itself
    if (PERMIT2_GRANTS.includes(topic0) && log.topics.length === 4
      && log.address.toLowerCase() === PERMIT2.toLowerCase() && addrFromTopic(log.topics[1]) === me) {
      try {
        const amount = BigInt(log.data.slice(0, 66));
        if (amount === 0n) continue;
        const token = getAddress(addrFromTopic(log.topics[2]));
        const spender = getAddress(addrFromTopic(log.topics[3]));
        const key = `permit2:${token}:${spender}`;
        const seen = found.get(key);
        if (!seen || seen.amount! < amount) found.set(key, { kind: 'erc20', token, spender, amount });
      } catch { /* malformed */ }
      continue;
    }
    if (topic0 !== APPROVAL && topic0 !== APPROVAL_FOR_ALL) continue;
    if (topic0 === APPROVAL && log.topics.length === 4) {
      if (addrFromTopic(log.topics[1]) !== me || addrFromTopic(log.topics[2]) === ZERO) continue;
      try {
        const token = getAddress(log.address);
        const spender = getAddress(addrFromTopic(log.topics[2]));
        const tokenId = BigInt(log.topics[3]).toString();
        found.set(`nft:${tokenId}:${token}:${spender}`, { kind: 'nft', token, spender, amount: null, tokenId });
      } catch { /* malformed */ }
      continue;
    }
    if (log.topics.length !== 3) continue;
    if (addrFromTopic(log.topics[1] ?? '') !== me) continue;
    let word: bigint;
    try {
      word = log.data && log.data !== '0x' ? BigInt(log.data) : 0n;
    } catch {
      continue;
    }
    if (word === 0n) continue; // a revoke, or an ApprovalForAll(false)
    let token: `0x${string}`;
    let spender: `0x${string}`;
    try {
      token = getAddress(log.address);
      spender = getAddress(addrFromTopic(log.topics[2] ?? ''));
    } catch {
      continue;
    }
    const kind = topic0 === APPROVAL ? 'erc20' : 'all';
    const amount = kind === 'erc20' ? word : null;
    const key = `${kind}:${token.toLowerCase()}:${spender.toLowerCase()}`;
    const seen = found.get(key);
    if (!seen) found.set(key, { kind, token, spender, amount });
    else if (seen.amount !== null && amount !== null && amount > seen.amount) seen.amount = amount;
  }
  return [...found.values()];
}

/**
 * Run the transaction against head state and net every asset that moves for
 * `owner`. Returns null when this endpoint cannot simulate.
 */
export async function simulateTx(
  endpoint: string,
  chainId: number,
  owner: `0x${string}`,
  tx: DappTxRequest,
): Promise<SimResult | null> {
  const c = chainClient(endpoint, chainId, 20_000);
  // a dapp may hand `value` over as a bigint or as hex; the node wants hex
  const hexValue = typeof tx.value === 'bigint'
    ? `0x${tx.value.toString(16)}`
    : tx.value;
  const call: Record<string, string> = { from: tx.from ?? owner };
  if (tx.to) call.to = tx.to;
  if (tx.data) call.data = tx.data;
  if (hexValue && hexValue !== '0x0' && hexValue !== '0x') call.value = hexValue;

  // Run it under the fees and block values it would really meet, so a contract
  // cannot tell this from the real thing by reading zeros (see simConditions).
  const request = (args: { method: string; params: unknown[] }): Promise<any> => (c as any).request(args);
  let block: Record<string, string>;
  try {
    const conditions = await simConditions(request, chainId);
    block = conditions.block as Record<string, string>;
    for (const [k, v] of Object.entries(conditions.fees)) call[k] = `0x${v.toString(16)}`;
  } catch {
    return null;
  }
  try {
    const gas = BigInt(await request({ method: 'eth_estimateGas', params: [call] }));
    // without a limit the node assumes a whole block of gas at that price, and
    // almost no wallet could pay for it; this is the limit that gets signed
    call.gas = `0x${((gas * 12n) / 10n).toString(16)}`;
  } catch (e) {
    return refused(e);
  }

  let res: any;
  try {
    res = await (c as any).request({
      method: 'eth_simulateV1',
      params: [
        {
          blockStateCalls: [{ blockOverrides: block, calls: [call] }],
          traceTransfers: true,
          // no nonce or signature is supplied, so the node must not ask for one
          validation: false,
        },
        'latest',
      ],
    });
  } catch (e) {
    return refused(e); // null when the method is absent: the caller keeps the old preview
  }

  const first = res?.[0]?.calls?.[0];
  if (!first) return null;
  const ok = first.status === '0x1';
  const gasUsed = BigInt(first.gasUsed ?? '0x0');
  if (!ok) {
    return { ok, gasUsed, reverted: decodeRevert(first), moves: [], approvals: [] };
  }

  // ---- net every Transfer for the signer --------------------------------
  const logs = (first.logs ?? []) as SimLog[];
  const netted = netTransfers(logs, owner, CHAINS[chainId]?.wrappedNative);

  // ---- name what moved --------------------------------------------------
  const known = new Map(
    (TOKENS[chainId] ?? []).map((t) => [t.address.toLowerCase(), t]),
  );
  const collections = new Map(
    (COLLECTIONS[chainId] ?? []).map((t) => [t.address.toLowerCase(), t]),
  );
  const nativeSymbol = CHAINS[chainId]?.nativeSymbol ?? 'ETH';
  const listed = new Set(
    [nativeSymbol, ...[...known.values(), ...collections.values()].map((t) => t.symbol)].map(plainSymbol),
  );
  const unknown = [...new Set([...netted.keys()].map(contractOf))].filter(
    (a) => a !== NATIVE_SENTINEL && !known.has(a) && !collections.has(a),
  );
  const fetched = new Map<string, { symbol: string; name: string; decimals: number }>();
  if (unknown.length) {
    const usable = unknown.map((a) => normalizeContract(a)).filter(Boolean) as `0x${string}`[];
    const reads = await c.multicall({
      allowFailure: true,
      batchSize: 16_384,
      contracts: usable.flatMap((address) => [
        { address, abi: erc20Meta, functionName: 'symbol' } as const,
        { address, abi: erc20Meta, functionName: 'name' } as const,
        { address, abi: erc20Meta, functionName: 'decimals' } as const,
      ]),
    }).catch(() => []);
    usable.forEach((address, i) => {
      const sym = reads[i * 3];
      const name = reads[i * 3 + 1];
      const dec = reads[i * 3 + 2];
      const symbol = sym?.status === 'success' ? String(sym.result) : '???';
      fetched.set(address.toLowerCase(), {
        symbol,
        name: name?.status === 'success' ? String(name.result) : symbol,
        // an NFT has no decimals(); 0 is the right scale for a token id anyway
        decimals: dec?.status === 'success' ? Number(dec.result) : 0,
      });
    });
  }

  const build = (net: Map<string, NetSlot>): AssetMove[] => {
    const moves: AssetMove[] = [];
    for (const [key, slot] of net) {
      const address = contractOf(key);
      if (address === NATIVE_SENTINEL) {
        if (slot.raw === 0n) continue; // in and out cancelled exactly
        moves.push({
          kind: 'native', address: null, symbol: nativeSymbol, name: nativeSymbol, decimals: 18,
          raw: slot.raw, amount: formatUnits(abs(slot.raw), 18), tokenIds: [], verified: true,
        });
        continue;
      }
      const listing = known.get(address) ?? collections.get(address);
      const meta = known.get(address) ?? fetched.get(address);
      const symbol = listing?.symbol ?? meta?.symbol ?? '???';
      const identity = {
        address: getAddress(address), symbol, name: listing?.name ?? meta?.name ?? symbol,
        verified: Boolean(listing),
        ...(!listing && listed.has(plainSymbol(symbol)) ? { lookalike: true } : {}),
      };
      if (slot.erc721 || slot.erc1155) {
        // One id can leave while another arrives. They are two rows: a netted
        // count of zero used to draw both as arriving.
        for (const sign of [-1n, 1n]) {
          const ids = [...slot.ids.entries()].filter(([, n]) => n * sign > 0n);
          if (!ids.length) continue;
          const total = ids.reduce((sum, [, n]) => sum + abs(n), 0n);
          moves.push({
            kind: slot.erc1155 ? 'erc1155' : 'erc721', ...identity, decimals: 0,
            raw: sign * total, amount: total.toString(), tokenIds: ids.map(([id]) => id),
            ...(slot.erc1155 ? { quantities: ids.map(([, n]) => abs(n).toString()) } : {}),
          });
        }
        continue;
      }
      if (slot.raw === 0n) continue; // in and out cancelled exactly
      moves.push({
        kind: 'erc20', ...identity, decimals: meta?.decimals ?? 18,
        raw: slot.raw, amount: formatUnits(abs(slot.raw), meta?.decimals ?? 18), tokenIds: [],
      });
    }
    // what leaves first, then what arrives: the order people read a trade in
    moves.sort((a, b) => (a.raw < 0n && b.raw >= 0n ? -1 : a.raw >= 0n && b.raw < 0n ? 1 : 0));
    return moves;
  };

  return { ok, gasUsed, moves: build(netted), approvals: approvalsFromLogs(logs, owner) };
}

/**
 * ERC-20 contracts a swap-like transaction would deliver to this wallet.
 *
 * A positive token movement alone may be a claim, mint or unsolicited asset;
 * it is not enough to call the transaction a swap. Something else must leave
 * the wallet in the same simulation. The result contains only metadata the
 * token itself answered onchain and is safe to persist as a custom scan target.
 */
export function swapOutputTokens(moves: AssetMove[]): KnownToken[] {
  if (!moves.some((move) => move.raw < 0n)) return [];
  const seen = new Set<string>();
  const tokens: KnownToken[] = [];
  for (const move of moves) {
    if (move.kind !== 'erc20' || move.raw <= 0n || !move.address) continue;
    const address = normalizeContract(move.address);
    const symbol = move.symbol.trim();
    const name = move.name.trim() || symbol;
    if (!address || !symbol || symbol === '???' || !Number.isInteger(move.decimals)
      || move.decimals < 0 || move.decimals > 255) continue;
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push({ address, symbol, name, decimals: move.decimals });
  }
  return tokens;
}

/** Add scan targets without duplicating contracts already tracked or bundled. */
export function mergeTrackedTokens(
  existing: KnownToken[], candidates: KnownToken[], bundled: KnownToken[] = [],
): KnownToken[] {
  const seen = new Set(
    [...existing, ...bundled].map((token) => token.address.toLowerCase()),
  );
  const merged = [...existing];
  for (const candidate of candidates) {
    const address = normalizeContract(candidate.address);
    const symbol = String(candidate.symbol ?? '').trim();
    const name = String(candidate.name ?? '').trim() || symbol;
    const decimals = Number(candidate.decimals);
    if (!address || !symbol || symbol === '???' || !Number.isInteger(decimals)
      || decimals < 0 || decimals > 255) continue;
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ address, symbol, name, decimals });
  }
  return merged;
}

/** the contract part of a netTransfers key */
const contractOf = (key: string): string => key.split('#')[0];

/** a symbol reduced to what an eye compares: "U S D C" and "usdc." are USDC */
const plainSymbol = (s: string): string => s.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toUpperCase();

/** the node ran the call and the chain said no, as opposed to the node failing */
function isRefusal(e: unknown): boolean {
  if (isChainVerdict(e)) return true;
  if (isHttpFailure(e)) return false;
  for (let cur = e as { code?: number; message?: string; cause?: unknown } | undefined, i = 0; cur && i < 8; i++) {
    if (cur.code === 3 || /execution reverted|insufficient funds/i.test(cur.message ?? '')) return true;
    cur = cur.cause as typeof cur;
  }
  return false;
}

/** a failed simulation when the chain said no, null when the node did not answer */
function refused(e: unknown): SimResult | null {
  if (!isRefusal(e)) return null;
  const { message = '', details } = e as { message?: string; details?: string };
  const text = `${message} ${details ?? ''}`;
  return {
    ok: false, gasUsed: 0n, moves: [], approvals: [],
    reverted: /insufficient funds|exceeds the balance|gas required exceeds|OutOfFunds/i.test(text)
      ? CANNOT_PAY_TEXT : (details || message.split('\n')[0]).slice(0, 140),
  };
}

const abs = (n: bigint): bigint => (n < 0n ? -n : n);

/** the revert string, when the node gives one back */
function decodeRevert(call: { returnData?: string; error?: { message?: string } }): string {
  const msg = call.error?.message;
  if (msg) return String(msg).slice(0, 140);
  const data = call.returnData;
  if (!data || data.length < 138) return 'reverted';
  try {
    // Error(string): 0x08c379a0 + offset + length + utf8
    if (!data.startsWith('0x08c379a0')) return 'reverted';
    const len = parseInt(data.slice(74, 138), 16);
    const hex = data.slice(138, 138 + len * 2);
    const text = hex.replace(/../g, (h) => String.fromCharCode(parseInt(h, 16)));
    return text || 'reverted';
  } catch {
    return 'reverted';
  }
}
