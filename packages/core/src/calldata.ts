import {
  decodeFunctionData, encodeAbiParameters, encodeFunctionData, formatUnits,
  maxUint160, maxUint256, parseAbi, toFunctionSelector, type Hex,
} from 'viem';
import { COLLECTIONS, TOKENS } from './chains.js';

const inkFactory = '0x008ebccae39d001200c3003c3225ce0a00690066';
const cloneAbi = parseAbi(['function createClone(string name, string symbol, bytes32 salt)']);

// A selector describes an argument layout. It cannot identify the contract
// or tell us whether the contract will do what those arguments suggest.
const formats = parseAbi([
  'function transfer(address,uint256)',
  'function transferFrom(address,address,uint256)',
  'function approve(address,uint256)',
  'function approve(address,address,uint160,uint48)',
  'function increaseAllowance(address,uint256)',
  'function setApprovalForAll(address,bool)',
  'function safeTransferFrom(address,address,uint256)',
  'function safeTransferFrom(address,address,uint256,bytes)',
  'function safeTransferFrom(address,address,uint256,uint256,bytes)',
  'function permit(address,address,uint256,uint256,uint8,bytes32,bytes32)',
  'function permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)',
  'function swapExactTokensForTokens(uint256,uint256,address[],address,uint256)',
  'function swapExactETHForTokens(uint256,address[],address,uint256)',
  'function swapExactTokensForETH(uint256,uint256,address[],address,uint256)',
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96))',
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96))',
  'function exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum))',
  'function exactInput((bytes path,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum))',
  'function unwrapWETH9(uint256,address)',
  'function multicall(bytes[])',
  'function multicall(uint256,bytes[])',
  'function multicall(bytes32,bytes[])',
]);
const inputsBySelector = new Map(formats.map(fn => [toFunctionSelector(fn), fn.inputs]));
const MAX_BYTES = 16_384;
const MAX_CALLS = 16;
const MAX_DEPTH = 2;
const MAX_ROUTE_TOKENS = 8;

type Field = [label: string, value: string];
export interface CallSummary {
  action: string;
  fields: Field[];
  calls?: CallSummary[];
}

function quantity(chain: number, token: string, amount: bigint) {
  const known = TOKENS[chain]?.find(t => t.address.toLowerCase() === token.toLowerCase());
  return known ? `${formatUnits(amount, known.decimals)} ${known.symbol}` : `${amount} raw units`;
}

function limit(chain: number, token: string, amount: bigint, maximum = maxUint256) {
  if (amount === maximum) return 'Unlimited';
  if (amount === 0n) return '0 · revoke';
  return quantity(chain, token, amount);
}

function swapFields(chain: number, path: readonly string[], input: bigint | undefined, min: bigint,
  recipient: string, deadline?: bigint, nativeOut = false): Field[] {
  if (path.length < 2 || path.length > MAX_ROUTE_TOKENS) throw new Error('Unsupported route length');
  const output = nativeOut ? `${min} wei` : quantity(chain, path[path.length - 1], min);
  const fields: Field[] = [
    ['Input', input === undefined ? 'Native value' : quantity(chain, path[0], input)],
    ['Minimum output', min === 0n ? '0 · no minimum' : output],
    ['Recipient', recipient],
    ['Route', path.join(' → ')],
  ];
  if (deadline !== undefined) fields.push(['Deadline (Unix)', String(deadline)]);
  return fields;
}

// A packed V3 path is a token, then a three-byte fee and another token per hop.
function unpackPath(hex: Hex) {
  if (hex.length < 88 || hex.length > 42 + (MAX_ROUTE_TOKENS - 1) * 46 || (hex.length - 42) % 46 !== 0) {
    throw new Error('Invalid swap path');
  }
  const tokens = [];
  for (let i = 2; i < hex.length; i += 46) tokens.push('0x' + hex.slice(i, i + 40));
  return tokens;
}

function summarize(chain: number, target: string, hex: Hex, budget: { remaining: number }, depth: number): CallSummary {
  const selector = hex.slice(0, 10) as Hex;
  const inputs = inputsBySelector.get(selector);
  if (!inputs) return { action: 'Unknown call', fields: [['Selector', hex.length < 10 ? 'none' : selector]] };

  // The only array formats above have one dynamic argument and one word
  // per argument in the head. Require its canonical offset and cap its count
  // before decoding. Nested batches share a single budget.
  const array = inputs.findIndex(p => p.type.endsWith('[]'));
  if (array !== -1) {
    const word = (i: number) => BigInt('0x' + hex.slice(10 + i * 64, 10 + (i + 1) * 64));
    if (word(array) !== BigInt(inputs.length * 32)) throw new Error('Invalid array offset');
    const count = word(inputs.length);
    if (inputs[array].type === 'bytes[]') {
      if (depth >= MAX_DEPTH || count > budget.remaining) throw new Error('Too many calls');
      budget.remaining -= Number(count);
    } else if (count > MAX_ROUTE_TOKENS) throw new Error('Too many tokens');
  }

  // Reject extra bytes, noncanonical offsets, dirty padding and clipped data.
  // Do not use allowance.ts's intentionally permissive warning decoder here.
  const { functionName, args } = decodeFunctionData({ abi: formats, data: hex });
  if (encodeAbiParameters(inputs, args).slice(2) !== hex.slice(10)) throw new Error('Invalid arguments');
  const units = (value: bigint) => quantity(chain, target, value);
  const amountOrId = (value: bigint): Field => {
    const token = TOKENS[chain]?.some(t => t.address.toLowerCase() === target);
    if (token) return functionName === 'approve'
      ? ['Limit', limit(chain, target, value)] : ['Amount', units(value)];
    const nft = COLLECTIONS[chain]?.some(t => t.address.toLowerCase() === target);
    return [nft ? 'NFT ID' : 'Raw amount or NFT ID', String(value)];
  };

  switch (functionName) {
    case 'transfer':
      return { action: 'Transfer tokens', fields: [['Recipient', args[0]], ['Amount', units(args[1])]] };
    case 'transferFrom':
      return { action: 'Transfer from an account', fields: [['From', args[0]], ['Recipient', args[1]], amountOrId(args[2])] };
    case 'approve':
      if (args.length === 4) return { action: 'Set a spending limit', fields: [
        ['Token', args[0]], ['Spender', args[1]], ['Limit', limit(chain, args[0], args[2], maxUint160)], ['Expiry (Unix)', String(args[3])],
      ] };
      return { action: 'Set an approval', fields: [['Spender', args[0]], amountOrId(args[1])] };
    case 'increaseAllowance':
      return { action: 'Increase a spending limit', fields: [['Spender', args[0]], ['Increase by', units(args[1])]] };
    case 'setApprovalForAll':
      return { action: args[1] ? 'Allow transfers of the entire collection' : 'Revoke collection access', fields: [['Operator', args[0]]] };
    case 'safeTransferFrom': {
      const fields: Field[] = [['From', args[0]], ['Recipient', args[1]], ['Token ID', String(args[2])]];
      if (args.length === 5) fields.push(['Quantity', String(args[3])]);
      const extra = args.length === 5 ? args[4] : args[3];
      if (extra && extra !== '0x') fields.push(['Extra data', `${(extra.length - 2) / 2} bytes`]);
      return { action: args.length === 5 ? 'Transfer ERC-1155 tokens' : 'Transfer an NFT', fields };
    }
    case 'permit':
      return { action: 'Submit a signed permit', fields: [
        ['Owner', args[0]], ['Spender', args[1]],
        ['Limit', args.length === 8 ? (args[4] ? 'Unlimited' : 'Revoke') : limit(chain, target, args[2])],
        ['Deadline (Unix)', String(args[3])],
      ] };
    case 'swapExactTokensForTokens':
    case 'swapExactTokensForETH':
      return { action: functionName === 'swapExactTokensForETH' ? 'Swap tokens for native currency' : 'Swap tokens',
        fields: swapFields(chain, args[2], args[0], args[1], args[3], args[4], functionName === 'swapExactTokensForETH') };
    case 'swapExactETHForTokens':
      return { action: 'Swap native currency for tokens', fields: swapFields(chain, args[1], undefined, args[0], args[2], args[3]) };
    case 'exactInputSingle':
    case 'exactInput': {
      const [swap] = args;
      const path = 'path' in swap ? unpackPath(swap.path) : [swap.tokenIn, swap.tokenOut];
      return { action: 'Swap tokens', fields: swapFields(chain, path, swap.amountIn, swap.amountOutMinimum,
        swap.recipient, 'deadline' in swap ? swap.deadline : undefined) };
    }
    case 'unwrapWETH9':
      return { action: 'Unwrap native currency', fields: [['Minimum output', `${args[0]} wei`], ['Recipient', args[1]]] };
    case 'multicall': {
      const parts = args.length === 1 ? args[0] : args[1];
      const fields: Field[] = [];
      if (args.length === 2) fields.push([typeof args[0] === 'bigint' ? 'Deadline (Unix)' : 'Previous block hash', String(args[0])]);
      return { action: `Multicall · ${parts.length} ${parts.length === 1 ? 'call' : 'calls'}`, fields,
        calls: parts.map(part => summarize(chain, target, part, budget, depth + 1)) };
    }
  }
}

/** Only attribute a call when the chain, destination and selector all match. */
export function inspectCalldata(chainId: number, to: string | undefined, data: Hex = '0x') {
  if (typeof data !== 'string' || data.length % 2 || !/^0x[0-9a-fA-F]*$/.test(data)) return null;
  const bytes = (data.length - 2) / 2;
  const selector = bytes >= 4 ? data.slice(0, 10) : null;
  const raw = { bytes, selector };
  if (!to || !selector || !/^0x[0-9a-f]{40}$/i.test(to)) return { ...raw, kind: 'generic' as const };
  if (bytes > MAX_BYTES) return { ...raw, kind: 'limited' as const };
  if (chainId !== 57073 || to.toLowerCase() !== inkFactory || selector.toLowerCase() !== '0x7e734c5a') {
    if (!inputsBySelector.has(selector.toLowerCase() as Hex)) return { ...raw, kind: 'generic' as const };
    try {
      const summary = summarize(chainId, to.toLowerCase(), data.toLowerCase() as Hex, { remaining: MAX_CALLS }, 0);
      return { ...raw, kind: 'decoded' as const, summary };
    } catch {
      return { ...raw, kind: 'undecoded' as const };
    }
  }

  // The ABI decoder accepts extra bytes. Verify the entire canonical prefix
  // before we trust the strings, offsets, padding or boundary of the suffix.
  const hex = data.toLowerCase() as Hex;
  try {
    const { args } = decodeFunctionData({ abi: cloneAbi, data: hex });
    const prefix = encodeFunctionData({ abi: cloneAbi, functionName: 'createClone', args });
    if (hex.startsWith(prefix)) {
      const [name, symbol, salt] = args;
      const trailing = '0x' + data.slice(prefix.length);
      return { ...raw, kind: 'clone' as const, name, symbol, salt, trailing };
    }
  } catch {
    // Keep the original bytes available even if the ABI cannot be decoded.
  }
  return { ...raw, kind: 'undecoded' as const };
}
