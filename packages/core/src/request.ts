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
 *
 * The MESSAGE gets the same treatment (see canonicalStruct): it is rebuilt from
 * the fields its types declare, because the digest covers those and nothing
 * else. A site could otherwise add `details: { amount: 0 }` to an unlimited
 * Permit: the signer ignored it and the window's warning was read from it.
 */
const DOMAIN_FIELDS = new Set(['name', 'version', 'chainId', 'verifyingContract', 'salt']);

function domainChainId(c: unknown): bigint {
  try {
    if (typeof c === 'number' && Number.isSafeInteger(c) && c >= 0) return BigInt(c);
    if (typeof c === 'string' && /^(0[xX][0-9a-fA-F]+|[0-9]+)$/.test(c)) return BigInt(c);
  } catch { /* fall through */ }
  throw new InvalidRequest('the typed data domain has an unreadable chainId. refused.');
}

interface TypedField { name: string; type: string }

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** names Solidity already uses; a struct with one would be read two ways */
const RESERVED_TYPE = /^(address|bool|string|function|bytes\d*|u?int\d*)$/;
/** characters that have a meaning in the encoded type string */
const TYPE_SYNTAX = /[\s,()[\]]/;
const NAME_SYNTAX = /[,()[\]]/;
const MAX_TYPED_DEPTH = 32;

/** The `types` section, checked: plain names, no duplicates, nothing reserved. */
function canonicalTypes(raw: unknown): Record<string, TypedField[]> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidRequest('the typed data has no types. refused.');
  }
  const out: Record<string, TypedField[]> = {};
  for (const [name, fields] of Object.entries(raw)) {
    if (!name || name === '__proto__' || TYPE_SYNTAX.test(name) || RESERVED_TYPE.test(name)) {
      throw new InvalidRequest(`the typed data has an unusable type name ${JSON.stringify(name)}. refused.`);
    }
    if (!Array.isArray(fields)) throw new InvalidRequest(`the typed data type ${name} is not a list of fields. refused.`);
    const seen = new Set<string>();
    out[name] = fields.map((f) => {
      const field = f as { name?: unknown; type?: unknown } | null;
      if (typeof field?.name !== 'string' || typeof field.type !== 'string' || !field.name
        || field.name === '__proto__' || NAME_SYNTAX.test(field.name) || seen.has(field.name)) {
        throw new InvalidRequest(`the typed data type ${name} has an unreadable field. refused.`);
      }
      seen.add(field.name);
      return { name: field.name, type: field.type };
    });
  }
  return out;
}

/** One value, read exactly as its declared type says, or refused. */
function canonicalValue(
  types: Record<string, TypedField[]>, type: string, v: unknown, path: string, depth: number,
): unknown {
  if (depth > MAX_TYPED_DEPTH) throw new InvalidRequest('the typed data is nested too deeply. refused.');
  const bad = (): never => {
    throw new InvalidRequest(`the typed data field ${path} is not a valid ${type}. refused.`);
  };
  const array = /^(.+)\[(\d*)\]$/.exec(type);
  if (array) {
    if (!Array.isArray(v) || (array[2] !== '' && v.length !== Number(array[2]))) return bad();
    return v.map((item, i) => canonicalValue(types, array[1], item, `${path}[${i}]`, depth + 1));
  }
  if (type === 'string') return typeof v === 'string' ? v : bad();
  if (type === 'bool') return typeof v === 'boolean' ? v : bad();
  if (type === 'address') return typeof v === 'string' && ADDRESS.test(v) ? v : bad();
  if (type === 'bytes') return typeof v === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(v) ? v : bad();
  const fixed = /^bytes([1-9]|[12]\d|3[0-2])$/.exec(type);
  if (fixed) {
    return typeof v === 'string' && /^0x[0-9a-fA-F]*$/.test(v) && v.length === 2 + Number(fixed[1]) * 2 ? v : bad();
  }
  const integer = /^(u?)int(\d+)$/.exec(type);
  if (integer) {
    const bits = Number(integer[2]);
    if (bits < 8 || bits > 256 || bits % 8 !== 0) return bad();
    if (typeof v === 'number' ? !Number.isInteger(v)
      : !(typeof v === 'string' && /^(-?\d+|0x[0-9a-fA-F]+)$/.test(v))) return bad();
    const n = BigInt(v as string | number);
    const [min, max] = integer[1]
      ? [0n, (1n << BigInt(bits)) - 1n]
      : [-(1n << BigInt(bits - 1)), (1n << BigInt(bits - 1)) - 1n];
    // one spelling: what the window prints is the number that is signed
    return n < min || n > max ? bad() : n.toString();
  }
  if (own(types, type)) return canonicalStruct(types, type, v, path, depth + 1);
  throw new InvalidRequest(`the typed data field ${path} has an unknown type ${JSON.stringify(type)}. refused.`);
}

/**
 * A struct rebuilt from its DECLARED fields. Undeclared ones are dropped: the
 * digest does not cover them, so the signature is the same without them, and
 * nothing may be shown (or read by a warning) that is not signed.
 */
function canonicalStruct(
  types: Record<string, TypedField[]>, type: string, v: unknown, path: string, depth: number,
): Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new InvalidRequest(`the typed data ${path} is not an object. refused.`);
  }
  const out: Record<string, unknown> = {};
  for (const field of types[type]) {
    const at = path === 'message' ? field.name : `${path}.${field.name}`;
    if (!own(v, field.name)) throw new InvalidRequest(`the typed data field ${at} is missing. refused.`);
    out[field.name] = canonicalValue(types, field.type, (v as Record<string, unknown>)[field.name], at, depth);
  }
  return out;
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
  const d = doc as { domain?: unknown; types?: unknown; primaryType?: unknown; message?: unknown };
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
  const types = canonicalTypes(d.types);
  if (own(types, 'EIP712Domain')) {
    const declaredSet = new Set(types.EIP712Domain.map((f) => f.name));
    const same = declaredSet.size === present.length
      && present.every((k) => declaredSet.has(k));
    if (!same) {
      throw new InvalidRequest('the typed data declares a domain type that does not match its domain, so what the window shows would not be what is signed. refused.');
    }
  }
  const { primaryType } = d;
  // EIP712Domain as the primary type signs the domain alone, whatever the
  // message says, so the window would show a message nobody signed
  if (typeof primaryType !== 'string' || primaryType === 'EIP712Domain' || !own(types, primaryType)) {
    throw new InvalidRequest('the typed data does not name a type for its message. refused.');
  }
  const message = canonicalStruct(types, primaryType, d.message, 'message', 0);
  return JSON.stringify({ types, primaryType, domain, message });
}
