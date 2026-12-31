/**
 * Allowance rewriting — the billboard with teeth.
 * When a dapp transaction is an ERC-20 approve() asking for an unlimited
 * (or absurdly large) allowance, RADWALLET rewrites the amount before
 * signing. Billboards don't get to decide.
 */
import { decodeFunctionData, encodeFunctionData, erc20Abi, formatUnits, getAddress, parseAbi } from 'viem';
import { parseTokenAmount } from './amounts.js';

export interface ApproveCall {
  token: `0x${string}`;
  spender: `0x${string}`;
  amount: bigint;
}

const APPROVE_SELECTOR = '0x095ea7b3';

/**
 * The EVM reads calldata past its end as zeros, so an approve() with its last
 * bytes cut off is still an approve() to a contract that does not check the
 * length. A strict decoder called it "not an approval". Read it as the EVM does.
 */
function zeroPadded(data: string, words: number): `0x${string}` {
  return data.padEnd(10 + 64 * words, '0') as `0x${string}`;
}

/** 2^256 - 1 — the classic "trust me forever" allowance */
export const MAX_UINT256 = (1n << 256n) - 1n;

/** One billion whole tokens is treated as an unusually large allowance. */
const UNLIMITED_TOKEN_THRESHOLD = 1_000_000_000n;

/** Decode tx calldata as an ERC-20 approve, or null if it isn't one. */
export function decodeApprove(
  to: `0x${string}` | undefined,
  data: `0x${string}` | undefined,
): ApproveCall | null {
  if (!to || !data || !data.toLowerCase().startsWith(APPROVE_SELECTOR)) return null;
  try {
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data: zeroPadded(data, 2) });
    if (functionName !== 'approve') return null;
    const [spender, amount] = args as readonly [`0x${string}`, bigint];
    return { token: to, spender, amount };
  } catch {
    return null;
  }
}

const PERMIT2_APPROVE = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);

/** who an approval lets move the token: an ERC-20 approve, or Permit2's own */
export function approvalSpender(data: `0x${string}`): `0x${string}` | null {
  try {
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
    return functionName === 'approve' ? args[0] : null;
  } catch {
    try { return decodeFunctionData({ abi: PERMIT2_APPROVE, data }).args[1]; } catch { return null; }
  }
}

export function isUnlimitedAllowance(amount: bigint, decimals = 18): boolean {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new Error('Token decimals are unavailable.');
  }
  return amount === MAX_UINT256 || amount >= UNLIMITED_TOKEN_THRESHOLD * 10n ** BigInt(decimals);
}

/** Re-encode the approve with a bounded amount. */
export function rewriteApprove(call: ApproveCall, newAmount: bigint): `0x${string}` {
  return encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [call.spender, newAmount],
  });
}

export function formatAllowance(amount: bigint, decimals = 18): string {
  if (amount >= MAX_UINT256 / 2n) return 'UNLIMITED';
  const s = formatUnits(amount, decimals);
  const [i, f = ''] = s.split('.');
  const ff = f.slice(0, 4).replace(/0+$/, '');
  return ff ? `${i}.${ff}` : i;
}

export function parseAllowance(human: string, decimals: number): bigint {
  return parseTokenAmount(human, decimals);
}

/**
 * Every other way a transaction can hand someone spending power over this
 * wallet's assets. `decodeApprove` knows one selector; the window used to say
 * "no assets leave or enter this wallet" for all of these, because nothing
 * MOVES at the moment of signing, which is exactly what makes them dangerous.
 *
 * Calldata is a hint, not proof: a contract can accept input this decoder
 * refuses, or hide a call inside a wrapper. The simulation's approval events
 * (`SimResult.approvals`) are the backstop; this decoder names the common
 * shapes so the window can say who gets the power before the simulation lands.
 */
const GRANT_ABI = parseAbi([
  'function increaseAllowance(address spender, uint256 addedValue)',
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  'function permit(address holder, address spender, uint256 nonce, uint256 expiry, bool allowed, uint8 v, bytes32 r, bytes32 s)',
]);

/** The three multicall shapes in use: Multicall, SwapRouter02, and V3 periphery. */
const MULTICALL_SELECTORS = new Set(['0xac9650d8', '0x5ae401dc', '0x1f0464d1']);
const SET_APPROVAL_FOR_ALL_SELECTOR = '0xa22cb465';

export type GrantKind =
  | 'increaseAllowance' | 'setApprovalForAll' | 'permit2Approve' | 'permit' | 'daiPermit'
  /** an ERC-20 approve(address,uint256) found INSIDE a multicall; a bare one is decodeApprove's */
  | 'approve';

export interface Grant {
  kind: GrantKind;
  /** the contract the call is sent to */
  contract: `0x${string}`;
  /** who gets the power */
  spender: `0x${string}`;
  /** the token the power is over, when the call names one (Permit2); otherwise `contract` */
  token: `0x${string}`;
  /** null means "everything the contract holds for you": an NFT collection, or a DAI-style permit */
  amount: bigint | null;
  unlimited: boolean;
}

/** an amount this large is not a budget, whatever the token's decimals */
const UNLIMITED_RAW = 1n << 159n;

/**
 * setApprovalForAll(address,bool) read by hand. viem refuses a bool word other
 * than 0 or 1, but a contract that does not validate it treats ANY nonzero word
 * as true (measured with eth_simulateV1: a word of 2 sets isApprovedForAll), so
 * a strict decoder here is a bypass. Trailing bytes are ignored, as the EVM does.
 */
function decodeSetApprovalForAll(to: `0x${string}`, data: string): Grant | null {
  data = zeroPadded(data, 2);
  if (!/^0x[0-9a-f]+$/.test(data)) return null;
  const operatorWord = data.slice(10, 74);
  const approvedWord = data.slice(74, 138);
  // an address word with bits above 160 set would revert; it grants nothing
  if (/[^0]/.test(operatorWord.slice(0, 24))) return null;
  // a zero word is a revoke
  if (!/[^0]/.test(approvedWord)) return null;
  return {
    kind: 'setApprovalForAll', contract: to, spender: getAddress(`0x${operatorWord.slice(24)}`),
    token: to, amount: null, unlimited: true,
  };
}

/** One call, no wrappers. ERC-20 approve is deliberately absent: it is decodeApprove's. */
/** permit(holder, spender, nonce, expiry, allowed, v, r, s), and where `allowed` sits */
const DAI_PERMIT_SELECTOR = '0x8fcbaf0c';
const ALLOWED_WORD = 10 + 64 * 4;

function decodeDirectGrant(to: `0x${string}`, data: string): Grant | null {
  if (data.length < 10) return null;
  data = zeroPadded(data, 8);
  if (data.startsWith(SET_APPROVAL_FOR_ALL_SELECTOR)) return decodeSetApprovalForAll(to, data);
  if (data.startsWith(DAI_PERMIT_SELECTOR) && /[1-9a-f]/.test(data.slice(ALLOWED_WORD, ALLOWED_WORD + 64))) {
    // any nonzero word is "true" to an older contract, and viem refuses all but 1
    data = `${data.slice(0, ALLOWED_WORD)}${'1'.padStart(64, '0')}${data.slice(ALLOWED_WORD + 64)}`;
  }
  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi: GRANT_ABI, data: data as `0x${string}` }) as typeof decoded;
  } catch {
    return null;
  }
  const a = decoded.args ?? [];
  switch (decoded.functionName) {
    case 'increaseAllowance': {
      const amount = a[1] as bigint;
      return { kind: 'increaseAllowance', contract: to, spender: a[0] as `0x${string}`, token: to, amount, unlimited: amount >= UNLIMITED_RAW };
    }
    case 'approve': {
      // only the 4-argument Permit2 shape reaches here; ERC-20 approve is decodeApprove's
      const amount = a[2] as bigint;
      return { kind: 'permit2Approve', contract: to, spender: a[1] as `0x${string}`, token: a[0] as `0x${string}`, amount, unlimited: amount >= UNLIMITED_RAW };
    }
    case 'permit': {
      if (a.length === 8) {
        // DAI-style: `allowed` is a switch for the whole balance
        return a[4] === true
          ? { kind: 'daiPermit', contract: to, spender: a[1] as `0x${string}`, token: to, amount: null, unlimited: true }
          : null;
      }
      const amount = a[2] as bigint;
      return { kind: 'permit', contract: to, spender: a[1] as `0x${string}`, token: to, amount, unlimited: amount >= UNLIMITED_RAW };
    }
    default:
      return null;
  }
}

/**
 * The calls inside a multicall(...) wrapper, or null when they cannot be read.
 *
 * Read by hand, as slices of the calldata. A decoder that copies each element
 * can be made to exhaust memory: thousands of offsets may all point at one
 * large element, and the site chooses them.
 */
function multicallInner(data: string): string[] | null {
  const word = (at: number): number | null => {
    const hex = data.slice(at, at + 64);
    if (!/^[0-9a-f]{64}$/.test(hex)) return null;
    const n = BigInt(`0x${hex}`);
    return n > BigInt(data.length) ? null : Number(n);
  };
  const head = 10;
  // bytes[] is the only argument, or the second one
  const offset = word(data.startsWith('0xac9650d8') ? head : head + 64);
  if (offset === null) return null;
  const list = head + offset * 2;
  const count = word(list);
  if (count === null || count > MAX_MULTICALL_CALLS) return null;
  const calls: string[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const at = word(list + 64 + i * 64);
    if (at === null) return null;
    const start = list + 64 + at * 2;
    const size = word(start);
    if (size === null || start + 64 + size * 2 > data.length) return null;
    // elements that overlap add up to more than the calldata that holds them
    total += size * 2;
    if (total > data.length) return null;
    calls.push(`0x${data.slice(start + 64, start + 64 + size * 2)}`);
  }
  return calls;
}

/** a real batch is one or two levels deep; past this the window says it did not look */
const MAX_MULTICALL_DEPTH = 6;
const MAX_MULTICALL_CALLS = 500;

export interface GrantScan {
  /** every grant found, in call order; the same spender can appear more than once */
  grants: Grant[];
  /** part of a multicall was not read: too deep, too long, or not decodable */
  unread: boolean;
}

/**
 * Every grant of spending power in calldata, other than a bare ERC-20
 * approve(). Looks through multicalls inside multicalls (the router sends the
 * inner calls to itself), where an ERC-20 approve also counts. It returns ALL
 * of them, because stopping at the first let approve(S, 1) stand in front of
 * approve(S, MAX) in the same batch.
 */
export function scanGrants(
  to: `0x${string}` | undefined,
  data: `0x${string}` | undefined,
): GrantScan {
  const scan: GrantScan = { grants: [], unread: false };
  if (!to || !data || data.length < 10) return scan;
  let calls = 0;
  const visit = (hex: string, depth: number): void => {
    if (++calls > MAX_MULTICALL_CALLS) { scan.unread = true; return; }
    // no grant shape has more than eight words, so nothing longer is decoded
    const call = hex.slice(0, 10 + 64 * 8);
    const direct = decodeDirectGrant(to, call);
    if (direct) { scan.grants.push(direct); return; }
    if (MULTICALL_SELECTORS.has(hex.slice(0, 10))) {
      const inner = depth < MAX_MULTICALL_DEPTH ? multicallInner(hex) : null;
      if (!inner) { scan.unread = true; return; }
      for (const one of inner) visit(one, depth + 1);
      return;
    }
    if (depth === 0) return; // a bare approve is decodeApprove's
    const approve = decodeApprove(to, call as `0x${string}`);
    // approve(spender, 0) is a revoke and gives nobody anything
    if (approve && approve.amount > 0n) {
      scan.grants.push({
        kind: 'approve', contract: to, spender: approve.spender, token: to,
        amount: approve.amount, unlimited: approve.amount >= UNLIMITED_RAW,
      });
    }
  };
  visit(data.toLowerCase(), 0);
  return scan;
}

/** The widest single grant in the calldata, or null. */
export function decodeGrant(
  to: `0x${string}` | undefined,
  data: `0x${string}` | undefined,
): Grant | null {
  let widest: Grant | null = null;
  for (const g of scanGrants(to, data).grants) {
    if (!widest || (widest.amount !== null && (g.amount === null || g.amount > widest.amount))) widest = g;
  }
  return widest;
}

export interface TypedGrantItem {
  /** the token, when the message names one; otherwise it is the domain's contract */
  token?: `0x${string}`;
  /** null when no amount limits it */
  amount: bigint | null;
}

export interface TypedGrant {
  primaryType: string;
  spender: `0x${string}`;
  /** the token of the widest item, when the message names one */
  token?: `0x${string}`;
  /** the largest amount; null when nothing limits it (DAI-style allowed=true) */
  amount: bigint | null;
  unlimited: boolean;
  /** everything the signature covers: a Permit2 batch has one item per token */
  items: TypedGrantItem[];
  /** a permit for one NFT names it instead of an amount */
  tokenId?: string;
}

function asBig(v: unknown): bigint | null {
  try {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number' || typeof v === 'string') return BigInt(v);
  } catch { /* fall through */ }
  return null;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
function asAddress(v: unknown): `0x${string}` | undefined {
  return typeof v === 'string' && ADDRESS_RE.test(v) ? (v as `0x${string}`) : undefined;
}

/** message fields that name who receives the power; `operator` etc. map onto `spender` */
const SPENDER_FIELDS = ['spender', 'operator', 'delegate', 'delegatee'] as const;
/** message fields that carry an amount */
const AMOUNT_FIELDS = ['value', 'amount', 'allowance'] as const;
/** a document type whose NAME says it grants something */
const GRANT_TYPE_RE = /permit|approv|allowance/i;

/**
 * Does this EIP-712 document give someone spending power? Covers the shapes in
 * use: EIP-2612 Permit, DAI-style Permit, Permit2 PermitSingle / PermitBatch,
 * and Permit2's signature-transfer family (PermitTransferFrom and friends).
 * A signature of any of these is as good as an approval, and the window used
 * to show them as plain JSON.
 *
 * Detection is by the SHAPE of the message, not by the type's name: a dapp
 * chooses the primary type, so "ERC20Permit" or "Approve" must not slip past a
 * check for names that start with "Permit". A message is a grant when it names
 * a recipient (`spender`, `operator`, `delegate`, `delegatee`) AND carries
 * something to spend (`value`, `amount`, `allowance`, `details`, `permitted`,
 * or a true `allowed` / `approved` switch), or when the type name itself says
 * permit / approve / allowance and a recipient is present. Ordinary typed data
 * (a Mail, an Order between a maker and a taker) names no spender and stays null.
 */
export function describeTypedGrant(typed: unknown): TypedGrant | null {
  if (!typed || typeof typed !== 'object') return null;
  const t = typed as { primaryType?: unknown; message?: Record<string, unknown> };
  const primaryType = typeof t.primaryType === 'string' ? t.primaryType : '';
  const m = t.message;
  if (!m || typeof m !== 'object') return null;
  let spender: `0x${string}` | undefined;
  for (const field of SPENDER_FIELDS) {
    spender = asAddress(m[field]);
    if (spender) break;
  }
  if (!spender) return null;

  // Permit2 PermitSingle / PermitBatch `details`, and signature transfers'
  // `permitted`: one entry or a list
  const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : v ? [v] : []);
  const entries = [...listOf(m.details), ...listOf(m.permitted)] as Array<Record<string, unknown> | null>;
  const amounts = AMOUNT_FIELDS.filter((f) => m[f] !== undefined && m[f] !== null).map((f) => asBig(m[f]));
  // DAI-style `allowed` and ApprovalForAll-style `approved` are switches for
  // the whole balance. Only an ON switch is decisive: an OFF one beside a real
  // amount must not cancel it, because a contract that ignores the flag would
  // still spend the amount.
  const switchedOn = m.allowed === true || m.approved === true;
  const tokenId = asBig(m.tokenId);
  if (!switchedOn && !entries.length && !amounts.length) {
    if (!GRANT_TYPE_RE.test(primaryType)) return null;
    // switched off and nothing to spend: a revoke, which grants nobody anything
    if (tokenId === null && ('allowed' in m || 'approved' in m)) return null;
  }
  // An amount that is present and cannot be read counts as no limit at all:
  // this decides a warning, so what it cannot read it has to assume the worst of.
  const items: TypedGrantItem[] = entries.map((e) => ({ token: asAddress(e?.token), amount: asBig(e?.amount) }));
  for (const amount of amounts) items.push({ amount });
  if (switchedOn || items.length === 0) items.push({ amount: null });
  const widest = items.reduce((a, b) => (a.amount === null || (b.amount !== null && b.amount <= a.amount) ? a : b));
  return {
    primaryType, spender, token: widest.token, amount: widest.amount,
    unlimited: switchedOn || (widest.amount !== null && widest.amount >= UNLIMITED_RAW),
    items,
    ...(tokenId !== null && !amounts.length && !entries.length && !switchedOn ? { tokenId: tokenId.toString() } : {}),
  };
}

export type TypedRisk =
  | { kind: 'grant'; grant: TypedGrant }
  /** EIP-3009 and its relatives: the signature IS the transfer */
  | { kind: 'transfer'; to: `0x${string}`; token?: `0x${string}`; amount: bigint | null }
  /** a relayer sends this call as the signer (forwarders, meta-transactions, Safe) */
  | { kind: 'call'; to?: `0x${string}` }
  /** a marketplace or exchange order: whoever holds it can fill it */
  | { kind: 'order' };

export interface TypedReading {
  risks: TypedRisk[];
  /** nothing recognised, or not all of it read: the window has to say so */
  unknown: boolean;
}

const isBytes = (v: unknown): boolean => typeof v === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(v);

function describeTransfer(primaryType: string, m: Record<string, unknown>): TypedRisk | null {
  const to = asAddress(m.to);
  if (!to || !asAddress(m.from)) return null;
  const amount = m.value ?? m.amount;
  if (amount === undefined) return null;
  if (!('validBefore' in m || 'validAfter' in m) && !/transfer|authoriz/i.test(primaryType)) return null;
  return { kind: 'transfer', to, token: asAddress(m.token), amount: asBig(amount) };
}

function describeCall(m: Record<string, unknown>): TypedRisk | null {
  if (isBytes(m.functionSignature)) return { kind: 'call' };
  const to = asAddress(m.to) ?? asAddress(m.target);
  return to && (isBytes(m.data) || isBytes(m.callData)) ? { kind: 'call', to } : null;
}

function describeOrder(m: Record<string, unknown>): TypedRisk | null {
  const has = (...keys: string[]): boolean => keys.some((k) => k in m);
  const order = (has('offerer') && has('offer', 'consideration'))
    || (has('sellToken') && has('buyToken'))
    || (has('maker', 'signer', 'trader') && has(
      'collection', 'makerAsset', 'makerToken', 'makerAmount', 'makerAssetAmount', 'makingAmount',
      'makerAssetData', 'takerAsset', 'takerToken', 'takerAmount', 'takerAssetAmount', 'takingAmount',
    ));
  return order ? { kind: 'order' } : null;
}

/**
 * What a typed signature hands over, for the shapes in use. Reads nested
 * structs too, because an order can sit inside a bulk-order tree and a permit
 * inside a wrapper. Pass a document from canonicalizeTypedData: only there is
 * every field a signed one.
 */
export function readTypedData(typed: unknown): TypedReading {
  const doc = typed as { primaryType?: unknown; message?: unknown } | null;
  const risks: TypedRisk[] = [];
  let nodes = 0;
  let cut = false;
  const visit = (v: unknown, primaryType: string, depth: number): void => {
    if (!v || typeof v !== 'object') return;
    if (depth > 40 || ++nodes > 5_000) { cut = true; return; }
    if (Array.isArray(v)) { for (const item of v) visit(item, '', depth + 1); return; }
    const m = v as Record<string, unknown>;
    const grant = describeTypedGrant({ primaryType, message: m });
    const risk = grant ? { kind: 'grant' as const, grant }
      : describeTransfer(primaryType, m) ?? describeOrder(m) ?? describeCall(m);
    if (risk && !(risk.kind === 'order' && risks.some((r) => r.kind === 'order'))) risks.push(risk);
    for (const item of Object.values(m)) visit(item, '', depth + 1);
  };
  visit(doc?.message, typeof doc?.primaryType === 'string' ? doc.primaryType : '', 0);
  return { risks, unknown: cut || risks.length === 0 };
}

/** tokens whose approve() refuses to go from one nonzero limit to another */
const RESET_FIRST: Record<number, string[]> = {
  1: ['0xdac17f958d2ee523a2206206994597c13d831ec7'], // USDT
};

/** true when the old limit has to be set to 0 before a new one is accepted */
export function mustResetAllowance(chainId: number, token: string, have: bigint, want: bigint): boolean {
  return have > 0n && have < want && (RESET_FIRST[chainId] ?? []).includes(token.toLowerCase());
}
