import { decodeFunctionData, encodeFunctionData, parseAbi, type Hex } from 'viem';

const inkFactory = '0x008ebccae39d001200c3003c3225ce0a00690066';
const cloneAbi = parseAbi(['function createClone(string name, string symbol, bytes32 salt)']);

/** Only attribute a call when the chain, destination and selector all match. */
export function inspectCalldata(chainId: number, to: string | undefined, data: Hex = '0x') {
  if (typeof data !== 'string' || data.length % 2 || !/^0x[0-9a-fA-F]*$/.test(data)) return null;
  const bytes = (data.length - 2) / 2;
  const selector = bytes >= 4 ? data.slice(0, 10) : null;
  const raw = { bytes, selector };
  if (chainId !== 57073 || typeof to !== 'string' || to.toLowerCase() !== inkFactory
    || selector?.toLowerCase() !== '0x7e734c5a') return { ...raw, kind: 'generic' as const };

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
