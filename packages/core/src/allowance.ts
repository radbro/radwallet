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
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
    if (functionName !== 'approve') return null;
    const [spender, amount] = args as readonly [`0x${string}`, bigint];
    return { token: to, spender, amount };
  } catch {
    return null;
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
const MULTICALL_ABI = parseAbi([
  'function multicall(bytes[] data)',
  'function multicall(uint256 deadline, bytes[] data)',
  'function multicall(bytes32 previousBlockhash, bytes[] data)',
]);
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
  if (!/^0x[0-9a-f]+$/.test(data) || data.length < 10 + 128) return null;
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
function decodeDirectGrant(to: `0x${string}`, data: string): Grant | null {
  if (data.startsWith(SET_APPROVAL_FOR_ALL_SELECTOR)) return decodeSetApprovalForAll(to, data);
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

/** The calls inside a multicall(...) wrapper, or null when `data` is not one. */
function multicallInner(data: string): `0x${string}`[] | null {
  if (!MULTICALL_SELECTORS.has(data.slice(0, 10))) return null;
  try {
    const { args } = decodeFunctionData({ abi: MULTICALL_ABI, data: data as `0x${string}` });
    const calls = args?.[args.length - 1];
    return Array.isArray(calls) ? (calls as `0x${string}`[]) : null;
  } catch {
    return null;
  }
}

/**
 * Decode calldata as a grant of spending power other than a bare ERC-20
 * approve(), or null. Looks through ONE multicall wrapper (the router sends
 * the inner calls to itself), where an ERC-20 approve also counts as a grant;
 * a multicall inside a multicall is not searched.
 */
export function decodeGrant(
  to: `0x${string}` | undefined,
  data: `0x${string}` | undefined,
): Grant | null {
  if (!to || !data || data.length < 10) return null;
  const hex = data.toLowerCase();
  const direct = decodeDirectGrant(to, hex);
  if (direct) return direct;
  for (const call of multicallInner(hex) ?? []) {
    const inner = call.toLowerCase();
    const grant = decodeDirectGrant(to, inner);
    if (grant) return grant;
    const approve = decodeApprove(to, inner as `0x${string}`);
    // approve(spender, 0) is a revoke and gives nobody anything
    if (approve && approve.amount > 0n) {
      return {
        kind: 'approve', contract: to, spender: approve.spender, token: to,
        amount: approve.amount, unlimited: approve.amount >= UNLIMITED_RAW,
      };
    }
  }
  return null;
}

export interface TypedGrant {
  primaryType: string;
  spender: `0x${string}`;
  /** the token named in the message, when it names one */
  token?: `0x${string}`;
  /** null when the message gives no amount (DAI-style allowed=true) */
  amount: bigint | null;
  unlimited: boolean;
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

  // Permit2 PermitSingle / PermitBatch: details is one entry or a list
  const detailList = Array.isArray(m.details) ? m.details : m.details ? [m.details] : [];
  // Permit2 signature transfers: permitted is one entry or a list
  const permittedList = Array.isArray(m.permitted) ? m.permitted : m.permitted ? [m.permitted] : [];
  const entries = [...detailList, ...permittedList] as Array<Record<string, unknown>>;
  const hasAmount = entries.length > 0
    || AMOUNT_FIELDS.some((f) => m[f] !== undefined && m[f] !== null)
    || m.allowed === true || m.approved === true;
  if (!hasAmount && !GRANT_TYPE_RE.test(primaryType)) return null;

  // DAI-style `allowed` and ApprovalForAll-style `approved` are switches for
  // the whole balance. Only an ON switch is decisive: an OFF one beside a real
  // amount must not cancel it, because a contract that ignores the flag would
  // still spend the amount.
  if (m.allowed === true || m.approved === true) {
    return { primaryType, spender, amount: null, unlimited: true };
  }
  if (entries.length > 0) {
    let best: bigint | null = null;
    for (const e of entries) {
      const amt = asBig(e?.amount);
      if (amt !== null && (best === null || amt > best)) best = amt;
    }
    return {
      primaryType, spender, token: asAddress(entries[0]?.token),
      amount: best, unlimited: best !== null && best >= UNLIMITED_RAW,
    };
  }
  const amount = asBig(m.value ?? m.amount ?? m.allowance);
  // switched off and nothing to spend: a revoke, which grants nobody anything
  if (amount === null && ('allowed' in m || 'approved' in m)) return null;
  return { primaryType, spender, amount, unlimited: amount !== null && amount >= UNLIMITED_RAW };
}
