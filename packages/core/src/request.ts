/**
 * Strict intake for what a website hands the wallet.
 *
 * The approval window previews a request, simulates it, and the background
 * later signs it. Those three used to read the SAME site-supplied strings
 * through three different parsers. A value of " 0x0" (a leading space) is
 * refused by every node's simulator but accepted by `BigInt()`, so the window
 * lost its WHAT MOVES panel and still signed a token transfer. Here the
 * request is read ONCE, refused if it is not exactly what EIP-1193 allows,
 * and rewritten in one canonical form that every later step uses.
 *
 * Nothing in this file talks to a node.
 */
import type { DappTxRequest } from './chain.js';

/** EIP-1193 / JSON-RPC "invalid params" */
export const INVALID_PARAMS = -32602;

export class InvalidRequest extends Error {
  code = INVALID_PARAMS;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRequest';
  }
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0[xX][0-9a-fA-F]*$/;
const BYTES = /^0[xX](?:[0-9a-fA-F]{2})*$/;

function optionalAddress(field: string, v: unknown): `0x${string}` | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !ADDRESS.test(v)) {
    throw new InvalidRequest(`${field} is not a 20-byte hex address. refused.`);
  }
  return v as `0x${string}`;
}

/** "0x" and "0X" prefixes both mean zero or more hex digits; anything else is refused */
function quantity(field: string, v: unknown): `0x${string}` | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !QUANTITY.test(v)) {
    throw new InvalidRequest(`${field} is not a hex quantity. refused.`);
  }
  const digits = v.slice(2);
  const n = digits === '' ? 0n : BigInt(`0x${digits}`);
  return `0x${n.toString(16)}`;
}

function bytes(field: string, v: unknown): `0x${string}` | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !BYTES.test(v)) {
    throw new InvalidRequest(`${field} is not even-length hex data. refused.`);
  }
  return `0x${v.slice(2).toLowerCase()}`;
}

/**
 * The one reading of an eth_sendTransaction parameter.
 *
 * Kept: from, to, value, data. `input` is accepted as the same field as `data`
 * (some libraries send it) but a request that sends both with different
 * contents is refused. A chainId inside the transaction must match the chain
 * the approval is for. Everything else is dropped here: the site's gas limit,
 * nonce and fee fields, access lists, type, authorization lists. The wallet
 * chooses those itself (see completeDappTx).
 */
export function canonicalizeDappTx(raw: unknown, requestChainId: number): DappTxRequest {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidRequest('the transaction is not an object. refused.');
  }
  const r = raw as Record<string, unknown>;
  const dataField = bytes('data', r.data);
  const inputField = bytes('input', r.input);
  if (dataField !== undefined && inputField !== undefined && dataField !== inputField) {
    throw new InvalidRequest('data and input differ. refused.');
  }
  const siteChain = quantity('chainId', r.chainId);
  if (siteChain !== undefined && BigInt(siteChain) !== BigInt(requestChainId)) {
    throw new InvalidRequest(`the transaction names chain ${BigInt(siteChain)}, but this request is for chain ${requestChainId}. refused.`);
  }
  const out: DappTxRequest = {};
  const from = optionalAddress('from', r.from);
  const to = optionalAddress('to', r.to);
  const value = quantity('value', r.value);
  const data = dataField ?? inputField;
  if (from) out.from = from;
  if (to) out.to = to;
  if (value !== undefined) out.value = value;
  if (data !== undefined) out.data = data;
  return out;
}

/**
 * The one reading of a personal_sign message. The signer treats a string that
 * starts with a lowercase 0x as BYTES and anything else as literal text, so a
 * message that starts with 0x but is not whole bytes ("0xabc", "0xZZ") would be
 * signed as something other than what any window could display. It is refused.
 */
export function canonicalizePersonalSign(message: unknown): string {
  if (typeof message !== 'string') {
    throw new InvalidRequest('the message is not a string. refused.');
  }
  if (message.startsWith('0x') && !/^0x(?:[0-9a-fA-F]{2})*$/.test(message)) {
    throw new InvalidRequest('the message starts with 0x but is not whole bytes of hex. refused.');
  }
  return message;
}

/**
 * The one reading of an eth_signTypedData_v3/v4 parameter, as the JSON string
 * that is both shown and signed.
 *
 * The signature is over the domain the message NAMES, and the window shows
 * that domain, so the two have to be the same thing. Enforced here:
 *   - a domain chainId must equal the chain the approval is for (a permit made
 *     for another chain is not a permit for this one), and is rewritten as a
 *     plain number, because the signing library only puts a chainId in a
 *     DERIVED domain type when it is a number: a string "1" was shown as
 *     "network: Ethereum" while the signed digest named no chain at all;
 *   - only the five EIP-712 domain fields may appear, with the types the
 *     standard gives them, so nothing is displayed that the digest ignores;
 *   - when the site declares its own `types.EIP712Domain`, it must list
 *     EXACTLY the fields the domain has. A type that lists fewer fields than
 *     the domain makes the window show a verifyingContract that is not in the
 *     digest. The declared type is otherwise left alone, because rewriting it
 *     changes the digest the site expects and the signature is rejected.
 */
const DOMAIN_FIELDS = new Set(['name', 'version', 'chainId', 'verifyingContract', 'salt']);

function domainChainId(c: unknown): bigint {
  try {
    if (typeof c === 'number' && Number.isSafeInteger(c) && c >= 0) return BigInt(c);
    if (typeof c === 'string' && /^(0[xX][0-9a-fA-F]+|[0-9]+)$/.test(c)) return BigInt(c);
  } catch { /* fall through */ }
  throw new InvalidRequest('the typed data domain has an unreadable chainId. refused.');
}

export function canonicalizeTypedData(raw: unknown, requestChainId: number): string {
  let doc: unknown;
  try {
    doc = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new InvalidRequest('the typed data is not valid JSON. refused.');
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new InvalidRequest('the typed data is not an object. refused.');
  }
  const d = doc as { domain?: unknown; types?: Record<string, unknown> };
  if (d.domain !== undefined && (d.domain === null || typeof d.domain !== 'object' || Array.isArray(d.domain))) {
    throw new InvalidRequest('the typed data domain is not an object. refused.');
  }
  const domain = { ...((d.domain ?? {}) as Record<string, unknown>) };
  const present = Object.keys(domain);
  for (const key of present) {
    if (!DOMAIN_FIELDS.has(key)) throw new InvalidRequest(`the typed data domain has an unknown field "${key}". refused.`);
  }
  for (const key of ['name', 'version'] as const) {
    if (key in domain && typeof domain[key] !== 'string') {
      throw new InvalidRequest(`the typed data domain ${key} is not a string. refused.`);
    }
  }
  if ('verifyingContract' in domain && !(typeof domain.verifyingContract === 'string' && ADDRESS.test(domain.verifyingContract))) {
    throw new InvalidRequest('the typed data domain verifyingContract is not an address. refused.');
  }
  if ('salt' in domain && !(typeof domain.salt === 'string' && /^0x[0-9a-fA-F]{64}$/.test(domain.salt))) {
    throw new InvalidRequest('the typed data domain salt is not 32 bytes of hex. refused.');
  }
  if ('chainId' in domain) {
    const named = domainChainId(domain.chainId);
    if (named !== BigInt(requestChainId)) {
      throw new InvalidRequest(`the typed data is for chain ${named}, but this request is for chain ${requestChainId}. refused.`);
    }
    domain.chainId = Number(named);
  }
  if (d.types && typeof d.types === 'object' && d.types.EIP712Domain !== undefined) {
    const declared = d.types.EIP712Domain;
    const names = Array.isArray(declared) ? declared.map((f) => (f as { name?: unknown })?.name) : null;
    if (!names || names.some((n) => typeof n !== 'string')) {
      throw new InvalidRequest('the typed data has an unreadable EIP712Domain type. refused.');
    }
    const declaredSet = new Set(names as string[]);
    const same = declaredSet.size === names.length
      && declaredSet.size === present.length
      && present.every((k) => declaredSet.has(k));
    if (!same) {
      throw new InvalidRequest('the typed data declares a domain type that does not match its domain, so what the window shows would not be what is signed. refused.');
    }
  }
  return JSON.stringify({ ...d, domain });
}
