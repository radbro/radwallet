import { useMemo } from 'preact/hooks';
import { formatEther } from 'viem';
import { CHAINS, inspectCalldata, type CallSummary, type DappTxRequest } from '@radwallet/core';
import { IconBtn } from '../bits.js';
import { say } from '../state.js';
import { quoted } from '../visible.js';

function nativeValue(value: DappTxRequest['value'], chainId: number) {
  try {
    const wei = value === undefined ? 0n : BigInt(value);
    return `${formatEther(wei)} ${CHAINS[chainId]?.nativeSymbol ?? 'native'} (${wei} wei)`;
  } catch {
    return 'Invalid value';
  }
}

function CallIntent({ call, number }: { call: CallSummary; number?: string }) {
  return (
    <div>
      <strong>{number && `${number} · `}{call.action}</strong>
      {call.fields.map(([label, value]) => (
        <div>{label} <bdi class={/^0x[0-9a-f]{40}$/i.test(value) ? 'white tx-identifier' : 'white'}>{value}</bdi></div>
      ))}
      {call.calls?.map((child, index) => (
        <CallIntent call={child} number={number ? `${number}.${index + 1}` : String(index + 1)} />
      ))}
    </div>
  );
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
      <div>FROM <span class={from ? 'white tx-identifier' : 'white'}>{from ?? 'missing'}</span></div>
      <div>TO <span class={to ? 'white tx-identifier' : 'white'}>{to ?? 'contract deployment'}</span></div>
      <div>CHAIN ID <span class="white">{chainId}</span></div>
      <div>VALUE <span class="white">{nativeValue(tx.value, chainId)}</span></div>
      {!to && <div class="note">Deploy a contract. The data below is initialization code.</div>}
      {call?.kind === 'decoded' && <>
        <div class="note">Request inferred from calldata. Check the simulation for predicted effects.</div>
        <CallIntent call={call.summary} />
      </>}
      {call && to && <div>SELECTOR <span class="white">{call.selector ?? 'none'}</span></div>}
      {call?.kind === 'clone' && <>
        <div class="white">OpenSea · ERC721SeaDropCloneFactory</div>
        <div>createClone(string,string,bytes32)</div>
        <div>NAME <bdi class="white">{quoted(call.name)}</bdi></div>
        <div>SYMBOL <bdi class="white">{quoted(call.symbol)}</bdi></div>
        <div>SALT <span class="white tx-identifier">{call.salt}</span></div>
        <div>TRAILING BYTES ({(call.trailing.length - 2) / 2}) <span class="white">{call.trailing}</span></div>
      </>}
      {call?.kind === 'limited' && <div>Too much data to decode. Review the raw bytes.</div>}
      {call?.kind === 'undecoded' && <div>Could not verify the encoded arguments.</div>}
      <div class="calldata-header">
        <span>CALLDATA {call ? `(${call.bytes} ${call.bytes === 1 ? 'byte' : 'bytes'})` : '(invalid hex)'}</span>
        {typeof data === 'string' && <IconBtn glyph="⧉" tip="Copy calldata" label="Copy transaction calldata" onClick={copy} />}
      </div>
      {typeof data === 'string' && <pre class="white" tabIndex={0}>{data}</pre>}
    </details>
  );
}
