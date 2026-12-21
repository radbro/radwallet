/**
 * Regenerate the bundled token list — packages/core/src/tokenlist.ts.
 *
 * Run: node scripts/gen-tokens.mjs      (needs network; nothing else does)
 *      node scripts/gen-tokens.mjs --only=57073
 *
 * --only=<chain id>[,<chain id>] verifies and rewrites those chains alone and
 * keeps every other chain's block byte for byte. Use it to ADD a chain: a full
 * run also takes every other chain to the newest list, and that is a separate
 * decision — it changes how many tokens each existing chain sweeps.
 *
 * WHY A GENERATOR AND NOT A FETCH. The wallet ships its token list because
 * asking a list server at runtime tells that server your IP every time you
 * open your wallet, and a list server that lies can put a fake USDC in front
 * of you. So the network cost is paid HERE, once, by whoever regenerates it,
 * and the result is committed and reviewable in a diff.
 *
 * WHERE THE ADDRESSES COME FROM. The Uniswap Labs Default list — the same one
 * their interface ships — which covers every mainnet this wallet scans,
 * Robinhood Chain included.
 *
 * WHY IT IS RE-READ FROM THE CHAIN. A list is a claim; the chain is the fact.
 * Every candidate is asked for its own symbol and decimals, and:
 *
 *   - anything that will not answer `decimals()` is dropped. A token whose
 *     decimals we cannot read is a token we would render at the wrong scale,
 *     and a wrong number is worse than a missing row.
 *   - where the list and the chain disagree, THE CHAIN WINS, and the
 *     disagreement is printed so a human can look at it.
 *   - addresses go through the same EIP-55 gate as everything else, because
 *     one malformed entry fails an entire multicall batch and takes every
 *     other balance on that chain down with it.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, getAddress } from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const OUT = join(root, 'packages/core/src/tokenlist.ts');
const SOURCE = 'https://tokens.uniswap.org';

// the chains this wallet can actually sweep, and one endpoint each to verify
// against. Deliberately not read from chains.ts: this script must keep working
// while that file is being edited.
const CHAINS = {
  1: { name: 'Ethereum', rpc: 'https://ethereum-rpc.publicnode.com' },
  8453: { name: 'Base', rpc: 'https://base-rpc.publicnode.com' },
  42161: { name: 'Arbitrum', rpc: 'https://arb1.arbitrum.io/rpc' },
  4663: { name: 'Robinhood', rpc: 'https://rpc.mainnet.chain.robinhood.com' },
  57073: { name: 'Ink', rpc: 'https://rpc-gel.inkonchain.com' },
};
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

const erc20 = [
  { name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
];

/**
 * A symbol we would be willing to put on screen, or null.
 *
 * Some older tokens (MKR is the famous one) declare `symbol()` as bytes32
 * rather than string, so reading it as a string hands back 64 hex characters —
 * `4d4b5200…` is "MKR" wearing a disguise. Decode that back; refuse anything
 * else that is not short printable text, and let the curated list stand.
 */
function sane(sym) {
  if (!sym) return null;
  let s = sym;
  if (/^[0-9a-fA-F]{64}$/.test(s)) {
    s = Buffer.from(s, 'hex').toString('utf8').replace(/\u0000+$/, '');
  }
  s = s.replace(/\u0000/g, '').trim();
  if (!s || s.length > 20) return null;
  // printable ASCII only: a symbol is a label, not a payload
  if (!/^[\x20-\x7E]+$/.test(s)) return null;
  return s;
}

/** the EIP-55 gate, same rule as normalizeContract in chains.ts */
function normalize(address) {
  if (typeof address !== 'string') return null;
  const raw = address.trim();
  const lower = raw.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(lower)) return null;
  const body = raw.slice(2);
  const mixed = /[a-f]/.test(body) && /[A-F]/.test(body);
  const checksummed = getAddress(lower);
  if (mixed && raw !== checksummed) return null;
  return checksummed;
}

// one flag, one spelling. `--only 57073` (a space) or a typo used to be
// ignored, and an ignored flag here is a FULL run: every chain rewritten
// when one was asked for.
const args = process.argv.slice(2);
const strangers = args.filter((a) => !a.startsWith('--only='));
if (strangers.length || args.length > 1) {
  throw new Error(`cannot read "${args.join(' ')}" — the one flag is --only=<chain id>[,<chain id>]`);
}
const onlyArg = args[0];
const ONLY = onlyArg
  ? new Set(onlyArg.slice('--only='.length).split(',').map((id) => Number(id.trim())))
  : null;
if (ONLY) {
  for (const id of ONLY) {
    if (!CHAINS[id]) throw new Error(`--only names chain ${id}, which this script does not know`);
  }
}

const listed = await fetch(SOURCE).then((r) => r.json());
const version = `${listed.version.major}.${listed.version.minor}.${listed.version.patch}`;
console.log(`source: ${listed.name} v${version} — ${listed.tokens.length} tokens\n`);

const out = {};
let totalDropped = 0;

for (const [id, chain] of Object.entries(CHAINS)) {
  const chainId = Number(id);
  if (ONLY && !ONLY.has(chainId)) continue;
  const candidates = [];
  let badAddress = 0;
  for (const t of listed.tokens) {
    if (t.chainId !== chainId) continue;
    const address = normalize(t.address);
    if (!address) { badAddress++; continue; }
    candidates.push({ address, symbol: t.symbol, name: t.name, decimals: t.decimals });
  }

  const client = createPublicClient({
    transport: http(chain.rpc, { timeout: 30_000, retryCount: 1 }),
    chain: { id: chainId, name: chain.name, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [chain.rpc] } }, contracts: { multicall3: { address: MULTICALL3 } } },
  });
  const reads = await client.multicall({
    allowFailure: true,
    batchSize: 16_384,
    contracts: candidates.flatMap((t) => [
      { address: t.address, abi: erc20, functionName: 'symbol' },
      { address: t.address, abi: erc20, functionName: 'decimals' },
    ]),
  });

  const kept = [];
  const notes = [];
  candidates.forEach((t, i) => {
    const sym = reads[i * 2];
    const dec = reads[i * 2 + 1];
    if (dec?.status !== 'success') { notes.push(`  DROPPED ${t.symbol} ${t.address} — no decimals()`); return; }
    const onChainDecimals = Number(dec.result);
    const onChainSymbol = sane(sym?.status === 'success' ? String(sym.result) : null);
    if (onChainDecimals !== t.decimals) {
      notes.push(`  decimals: list says ${t.decimals}, chain says ${onChainDecimals} for ${t.symbol} — using the chain`);
    }
    if (onChainSymbol && onChainSymbol !== t.symbol) {
      notes.push(`  symbol: list says ${t.symbol}, chain says ${onChainSymbol} — using the chain`);
    }
    kept.push({
      address: t.address,
      symbol: onChainSymbol || t.symbol,
      name: t.name,
      decimals: onChainDecimals,
    });
  });

  // deterministic order so a regenerated file diffs cleanly
  kept.sort((a, b) => (a.symbol === b.symbol ? a.address.localeCompare(b.address) : a.symbol.localeCompare(b.symbol)));
  out[chainId] = kept;
  const dropped = candidates.length - kept.length + badAddress;
  totalDropped += dropped;
  console.log(`${chain.name.padEnd(10)} ${String(kept.length).padStart(3)} verified · ${dropped} dropped${badAddress ? ` (${badAddress} bad checksum)` : ''}`);
  for (const n of notes.slice(0, 8)) console.log(n);
  if (notes.length > 8) console.log(`  …and ${notes.length - 8} more`);
}

const blocks = new Map(Object.entries(out).map(([id, toks]) => {
  const rows = toks.map((t) => `  { address: '${t.address}', symbol: ${JSON.stringify(t.symbol)}, name: ${JSON.stringify(t.name)}, decimals: ${t.decimals} },`).join('\n');
  return [Number(id), `  ${id}: [\n${rows.split('\n').map((l) => '  ' + l).join('\n')}\n  ],`];
}));

// --only: every chain that was not asked for keeps the block it already has,
// and the header keeps saying which list version those blocks came from
let sourceVersion = `v${version}`;
let keptTokens = 0;
if (ONLY) {
  const previous = readFileSync(OUT, 'utf8');
  const was = previous.match(/Labs Default list \(([^)]*)\)/);
  if (!was) throw new Error('--only needs an existing tokenlist.ts with a version line');
  // one note per chain, so a later run for a different set of chains replaces
  // the notes it owns and leaves the others; nothing stacks
  const [base, ...parts] = was[1].split('; ');
  const notes = new Map();
  for (const part of parts) {
    const m = part.match(/^chain ([\d, ]+) from (v\S+)$/);
    if (!m) throw new Error(`cannot read the version note "${part}" in tokenlist.ts`);
    for (const id of m[1].split(',')) notes.set(Number(id.trim()), m[2]);
  }
  for (const id of ONLY) notes.set(id, `v${version}`);
  sourceVersion = [
    base,
    ...[...notes.entries()]
      .filter(([, from]) => from !== base)
      .sort((a, b) => a[0] - b[0])
      .map(([id, from]) => `chain ${id} from ${from}`),
  ].join('; ');
  for (const m of previous.matchAll(/^  (\d+): \[\n[\s\S]*?\n  \],$/gm)) {
    const chainId = Number(m[1]);
    if (blocks.has(chainId)) continue;
    blocks.set(chainId, m[0]);
    keptTokens += (m[0].match(/address:/g) ?? []).length;
  }
}
const body = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block).join('\n');

writeFileSync(OUT, `/**
 * GENERATED — do not edit by hand. Run \`node scripts/gen-tokens.mjs\`.
 *
 * Bundled token lists, one per chain this wallet sweeps. Source: the Uniswap
 * Labs Default list (${sourceVersion}), with every entry then RE-READ FROM THE CHAIN
 * for its symbol and decimals — the list is a claim, the chain is the fact, and
 * anything that would not answer \`decimals()\` was dropped rather than
 * rendered at a guessed scale.
 *
 * Nothing here is fetched at runtime. Asking a list server when the wallet
 * opens would hand it your IP, and a list server that lies could put a
 * convincing fake USDC in front of you.
 */
import type { KnownToken } from './chains.js';

export const VERIFIED_TOKENS: Record<number, KnownToken[]> = {
${body}
};
`);
const verifiedTokens = Object.values(out).reduce((n, l) => n + l.length, 0);
console.log(`\nwrote ${OUT.replace(root + '/', '')} — ${verifiedTokens} tokens verified, ${totalDropped} dropped${ONLY ? `, ${keptTokens} kept as they were` : ''}`);
