import { useEffect, useRef, useState } from 'preact/hooks';
import { TransactionReceiptNotFoundError } from 'viem';
import { chainClient, CHAINS } from '@radwallet/core';
import { endpointForChain, say } from '../state.js';
import { recordTx, updateStatus, UNSURE_TEXT } from '../history.js';
import { IconBtn, TxLink } from '../bits.js';
import { onWalletTransactionConfirmed } from '../ext.js';
import './broadcast.css';

type Entry = Parameters<typeof recordTx>[0];
export type ReceiptState = 'pending' | 'confirmed' | 'failed' | 'unavailable';

export function receiptStatus(hash: string, receipt: { transactionHash: string; status: string }): ReceiptState {
  if (receipt.transactionHash?.toLowerCase() !== hash.toLowerCase()) return 'unavailable';
  return receipt.status === 'success' ? 'confirmed' : receipt.status === 'reverted' ? 'failed' : 'unavailable';
}

export async function readReceipt(chainId: number, hash: string): Promise<ReceiptState> {
  try {
    const receipt = await chainClient(endpointForChain(chainId), chainId)
      .getTransactionReceipt({ hash: hash as `0x${string}` });
    return receiptStatus(hash, receipt);
  } catch (error) {
    return error instanceof TransactionReceiptNotFoundError ? 'pending' : 'unavailable';
  }
}

type Submission = Pick<Entry, 'chainId' | 'hash'> & {
  step: string;
  status: ReceiptState;
  unsaved?: boolean;
  unsure?: boolean;
};

/** Once the network accepts a transaction, local storage can never make it sendable again. */
export function useBroadcasts() {
  const [rows, setRows] = useState<Submission[]>([]);
  useEffect(() => {
    if (!rows.length) return;
    return onWalletTransactionConfirmed((chainId, hash, status) => {
      setRows(list => list.map(row => row.chainId === chainId && row.hash === hash ? { ...row, status } : row));
    });
  }, [rows.length > 0]);

  function unsaved(hash: string) {
    setRows(list => list.map(row => row.hash === hash ? { ...row, unsaved: true } : row));
  }
  async function accepted(step: string, entry: Entry, unsure = false) {
    const { chainId, hash } = entry;
    setRows(list => [...list, { step, chainId, hash, status: 'pending', unsure }]);
    await recordTx(entry, () => unsaved(hash));
  }
  async function mark(hash: string, status: ReceiptState) {
    setRows(list => list.map(row =>
      row.hash === hash && (row.status === 'pending' || row.status === 'unavailable') ? { ...row, status } : row));
    if (status === 'confirmed' || status === 'failed') {
      await updateStatus(hash, status, () => unsaved(hash));
    }
  }
  return { rows, accepted, mark, clear: () => setRows([]) };
}

export function HashActions({ hash, chainId, recheck, checking, explorer }: {
  hash: string;
  chainId: number;
  recheck?: () => void;
  checking?: boolean;
  explorer?: string;
}) {
  const transaction = `${hash.slice(0, 6)}…${hash.slice(-4)} on ${CHAINS[chainId]?.name ?? chainId}`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(hash);
      say('Transaction hash copied.');
    } catch {
      say('Copy failed. Select the hash manually.');
    }
  }
  return (
    <div class="hash-actions">
      <IconBtn glyph="⧉" tip="Copy hash" label={`Copy hash ${transaction}`} onClick={copy} />
      {recheck && <IconBtn glyph="↻" tip="Recheck status" disabled={checking}
        label={`Recheck status for ${transaction}`} onClick={recheck} />}
      {explorer && <a class="iconbtn tip" href={`${explorer}${hash}`} target="_blank" rel="noreferrer"
        data-tip="Open explorer" aria-label={`Open explorer for ${transaction}`}>↗</a>}
    </div>
  );
}

function BroadcastRow({ row, mark }: {
  row: Submission; mark: (hash: string, status: ReceiptState) => void;
}) {
  const { chainId, hash, status } = row;
  const [checking, setChecking] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  async function recheck() {
    setChecking(true);
    mark(hash, await readReceipt(chainId, hash));
    setChecking(false);
  }
  return (
    <div class="broadcast-row" ref={box}>
      <div class="broadcast-summary">
        <strong>{row.step} · {CHAINS[chainId]?.name ?? chainId}</strong>
        <span role="status" class={status === 'failed' ? 'red' : status === 'confirmed' ? 'free' : ''}>
          {checking ? 'CHECKING…' : status === 'failed' ? 'REVERTED'
            : status === 'unavailable' ? 'STATUS UNAVAILABLE' : status.toUpperCase()}
        </span>
      </div>
      {row.unsure && (status === 'pending' || status === 'unavailable') &&
        <div role="alert"><b>NO CLEAR ANSWER FROM THE NODE</b><div>{UNSURE_TEXT}</div></div>}
      {CHAINS[chainId] ? <TxLink chainId={chainId} hash={hash}>{hash}</TxLink>
        : <span class="txlink">{hash}</span>}
      <HashActions hash={hash} chainId={chainId} checking={checking}
        recheck={status === 'pending' || status === 'unavailable' ? recheck : undefined} />
      {row.unsaved && <div class="note" role="alert">Activity save failed. Copy the hash. Do not resend.</div>}
    </div>
  );
}

export function Broadcasts({ log, title = 'BROADCAST', note }: {
  log: ReturnType<typeof useBroadcasts>; title?: string; note?: string | null;
}) {
  if (!log.rows.length) return null;
  const uncertain = log.rows.some(row => row.unsure && (row.status === 'pending' || row.status === 'unavailable'));
  return (
    <div class="panel broadcasts">
      <div class="hd">{uncertain ? 'TRANSACTION STATUS' : title}</div>
      {log.rows.map(row => <BroadcastRow key={row.hash} row={row} mark={log.mark} />)}
      {note && <div class="note" role="status">{note}</div>}
    </div>
  );
}
