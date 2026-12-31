import { useMemo } from 'preact/hooks';
import { formatEther } from 'viem';
import { CHAINS, inspectCalldata, type DappTxRequest } from '@radwallet/core';
import { say } from '../state.js';

function nativeValue(value: DappTxRequest['value'], chainId: number) {
  try {
    const wei = value === undefined ? 0n : BigInt(value);
    return `${formatEther(wei)} ${CHAINS[chainId]?.nativeSymbol ?? 'native'} (${wei} wei)`;
  } catch {
    return 'Invalid value';
  }
}

// Quote untrusted strings. Make invisible direction changes visible.
function quoted(value: string) {
  return JSON.stringify(value).replace(/[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function TransactionDetails({ tx, chainId }: { tx: DappTxRequest; chainId: number }) {
  const { from, to, data = '0x' } = tx;
  const call = useMemo(() => inspectCalldata(chainId, to, data), [chainId, to, data]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(data);
      say('calldata copied');
    } catch {
      say('Copy failed. Select the calldata to copy it manually.');
    }
  }

  return (
    <details class="panel txdetails">
      <summary>TRANSACTION DETAILS</summary>
      <div>FROM <span class="white">{from ?? 'missing'}</span></div>
      <div>TO <span class="white">{to ?? 'contract deployment'}</span></div>
      <div>CHAIN ID <span class="white">{chainId}</span></div>
      <div>VALUE <span class="white">{nativeValue(tx.value, chainId)}</span></div>
      {call && <div>SELECTOR <span class="white">{call.selector ?? 'none'}</span></div>}
      {call?.kind === 'clone' && <>
        <div class="white">OpenSea · ERC721SeaDropCloneFactory</div>
        <div>createClone(string,string,bytes32)</div>
        <div>NAME <bdi class="white">{quoted(call.name)}</bdi></div>
        <div>SYMBOL <bdi class="white">{quoted(call.symbol)}</bdi></div>
        <div>SALT <span class="white">{call.salt}</span></div>
        <div>TRAILING BYTES ({(call.trailing.length - 2) / 2}) <span class="white">{call.trailing}</span></div>
      </>}
      {call?.kind === 'undecoded' && <div>Could not verify the encoded arguments.</div>}
      <div>CALLDATA {call ? `(${call.bytes} ${call.bytes === 1 ? 'byte' : 'bytes'})` : '(invalid hex)'}</div>
      {typeof data === 'string' && <>
        <pre class="white" tabIndex={0}>{data}</pre>
        <button type="button" class="btn ghost block" onClick={copy}>COPY CALLDATA</button>
      </>}
    </details>
  );
}
