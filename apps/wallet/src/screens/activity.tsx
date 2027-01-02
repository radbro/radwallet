import { useEffect, useRef, useState } from 'preact/hooks';
import { formatEther } from 'viem';
import {
  endpointForChain, endpointsForChain, account, say, sayError, DEMO, stealthMeta,
} from '../state.js';
import { listPendingStealthSends, planFromWire, session, type StoredStealthSend } from '../session.js';
import {
  findStealthByHash, runStealthSend, scanForStealth, type FoundPayment, type ScanOutcome,
} from '../stealthflow.js';
import {
  listHistory, updateStatus, recordTx, settleBroadcast, UNSURE_TEXT, type HistoryEntry,
} from '../history.js';
import { onWalletTransactionConfirmed } from '../ext.js';
import { HashActions, readReceipt } from './broadcast.js';
import { findSent, listSent } from '../sent.js';
import { activityGroups, activityRows, type Attempt } from '../activity-groups.js';
import './activity.css';
import { checkReplaced, removeReplacedStealth, stealthReplaced } from '../replaced.js';
import { LabeledAddress, QuickAddAddress } from '../addressbook-ui.js';
import {
  chainClient, withFailover, chainInfo, CHAINS, fetchTx, isReplaceable, buildSpeedUp, buildCancel,
  suggestedFees, pendingFromSent, previewDappTxAcross, planStealthSweep, type StealthSweepPlan, type DappTxRequest, type TxPreview,
} from '@radwallet/core';

function ago(ts: number): string {
  const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const STATUS_COLOR: Record<HistoryEntry['status'], string> = {
  pending: '#ffe000', confirmed: '#39ff14', failed: '#ff2a2a', replaced: '#b8b8b8', demo: '#b26bff',
};

/**
 * The status, as a mark rather than only a colour.
 *
 * A log row was carrying its state in the colour of one word and nowhere else,
 * which is the one encoding a colourblind reader cannot use and a greyscale
 * screenshot destroys. This is NOT the glyph-instead-of-word trade the rest of
 * the wallet makes — the word stays. It is the colour getting a second, legible
 * form.
 */
const STATUS_GLYPH: Record<HistoryEntry['status'], string> = {
  pending: '◷', confirmed: '✓', failed: '✗', replaced: '⊘', demo: '◌',
};

/**
 * Speeding up or cancelling a transaction that is still in the mempool.
 *
 * Both send a NEW transaction at the same nonce with a higher fee; whichever
 * lands first makes the other unmineable. Neither is free, and neither is
 * guaranteed — if the original is already in a block the replacement is just a
 * wasted fee, so we re-read the transaction first and say so.
 */
function Rescue({ entry, onDone }: { entry: HistoryEntry; onDone: () => void }) {
  const [busy, setBusy] = useState<'up' | 'cancel' | 'send' | null>(null);
  // the replacement as it would be signed. The record it is built from sits in
  // plain storage on this device, so what it says is SHOWN and simulated before
  // it is signed, like any other transaction.
  const [ready, setReady] = useState<{
    kind: 'up' | 'cancel'; tx: DappTxRequest; preview: TxPreview; endpoint: string; from: string;
  } | null>(null);
  const sending = useRef(false);

  /** the chain is only asked one thing about the original: has it been mined? */
  async function stillPending(ep: string): Promise<boolean> {
    const onChain = await fetchTx(ep, entry.chainId, entry.hash as `0x${string}`);
    if (!onChain) throw new Error('could not find this transaction: it may have been replaced or dropped, or the node did not answer. nothing was sent.');
    if (isReplaceable(onChain)) return true;
    // Inclusion alone cannot tell a successful call from a revert.
    const status = await readReceipt(entry.chainId, entry.hash);
    if (status === 'confirmed' || status === 'failed') await updateStatus(entry.hash, status);
    say('too late — it is already in a block. nothing was sent.');
    onDone();
    return false;
  }

  async function prepare(kind: 'up' | 'cancel') {
    const acct = account.value;
    if (!acct || busy) return;
    setBusy(kind);
    try {
      const ep = endpointForChain(entry.chainId);
      // Rebuild from what THIS wallet signed. Taking the payload from what a
      // node says about the hash let a hostile node turn one tap on "speed up"
      // into a signature on anything it liked, from this wallet's key.
      const sent = await findSent(entry.hash);
      if (!sent || sent.chainId !== entry.chainId) {
        throw new Error('this wallet has no record of signing this transaction, so it will not rebuild it from a node\'s word. nothing was sent.');
      }
      if (sent.from.toLowerCase() !== acct.address.toLowerCase()) {
        throw new Error(`this transaction was sent from ${sent.from.slice(0, 6)}…${sent.from.slice(-4)}. switch to that wallet first. nothing was sent.`);
      }
      if (kind === 'up' && !sent.to) {
        throw new Error('a contract deployment cannot be sped up from here. cancel it instead. nothing was sent.');
      }
      if (!await stillPending(ep)) return;
      const fees = await suggestedFees(ep, entry.chainId);
      const pendingTx = pendingFromSent(sent);
      let tx = kind === 'up' ? buildSpeedUp(pendingTx, 25, fees) : buildCancel(pendingTx, 25, fees);
      const check = (): Promise<TxPreview> => previewDappTxAcross(
        [ep, ...endpointsForChain(entry.chainId).filter((e) => e !== ep)], acct.address, tx, entry.chainId,
      );
      let preview = await check();
      // a transfer to yourself needs more than 21,000 gas where the wallet
      // address runs code, and on chains that bill their data as gas
      if (kind === 'cancel' && !preview.ok) {
        tx = { ...tx, gas: '0x186a0' };
        preview = await check();
      }
      setReady({ kind, tx, preview, endpoint: ep, from: acct.address });
    } catch (e) {
      sayError(e);
    } finally {
      setBusy(null);
    }
  }

  async function send() {
    const acct = account.value;
    if (!acct || busy || sending.current || !ready?.preview.ok) return;
    if (acct.address !== ready.from) { setReady(null); return; }
    sending.current = true;
    setBusy('send');
    try {
      if (!await stillPending(ready.endpoint)) return;
      const record = {
        kind: 'send', to: ready.tx.to,
        replacement: ready.kind === 'cancel' || entry.replacement === 'cancel' ? 'cancel' : 'speed-up',
      } as const;
      const { hash, unsure } = await settleBroadcast(
        session.sendTx(acct.index, ready.endpoint, entry.chainId, ready.tx, { record }));
      await recordTx({ hash, chainId: entry.chainId, ...record });
      say(unsure ? UNSURE_TEXT : ready.kind === 'up'
        ? 'replacement sent with a higher gas fee. waiting for confirmation.'
        : 'cancellation sent. if it confirms first, the original transaction cannot confirm.');
      onDone();
    } catch (e) {
      sayError(e);
    } finally {
      sending.current = false;
      setBusy(null);
      setReady(null);
    }
  }

  if (ready) {
    const { tx, preview } = ready;
    const data = tx.data && tx.data !== '0x' ? tx.data : null;
    const maxFee = BigInt(tx.gas ?? 0) * BigInt(tx.maxFeePerGas ?? 0);
    const coin = chainInfo(entry.chainId).nativeSymbol;
    return (
      <div class="armed rescue">
        <div class="what">
          {ready.kind === 'up'
            ? 'send it again with a higher fee? only one of the two can confirm.'
            : 'cancel it? this replaces it with 0 sent to yourself. cancellation costs gas if confirmed and may lose the race to the original transaction.'}
        </div>
        <div class="simrow"><span class="dir">TO</span><span class="what" style={{ wordBreak: 'break-all' }}>{tx.to}</span></div>
        <div class="simrow"><span class="dir">VALUE</span><span class="what">{formatEther(BigInt(tx.value ?? 0))} {coin}</span></div>
        <div class="simrow"><span class="dir">DATA</span><span class="what">
          {data ? `method ${data.slice(0, 10)} · ${data.length / 2 - 1} bytes` : 'none'}
        </span></div>
        <div class="simrow"><span class="dir">MAX FEE</span><span class="what">{formatEther(maxFee)} {coin}</span></div>
        {!preview.ok && <div class="obey badver" style={{ fontSize: 13 }}>SIMULATION FAILED: {preview.error}</div>}
        <div class="btnrow">
          <button class="btn ghost" onClick={() => setReady(null)}>LEAVE IT</button>
          <button class="btn danger" disabled={!!busy || !preview.ok} onClick={() => void send()}>
            {busy === 'send' ? '[ SENDING ]' : ready.kind === 'up' ? 'SPEED IT UP' : 'CANCEL IT'}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div class="acts">
      <button class="act" disabled={!!busy} onClick={() => void prepare('up')}>
        {busy === 'up' ? '[ CHECKING ]' : 'speed up'}
      </button>
      <span class="sep">·</span>
      <button class="act danger" disabled={!!busy} onClick={() => void prepare('cancel')}>
        {busy === 'cancel' ? '[ CHECKING ]' : 'cancel'}
      </button>
    </div>
  );
}

/** One unfinished stealth send: what it will do, simulated, before it is signed. */
function PendingStealth({ entry, onDone }: { entry: StoredStealthSend; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<TxPreview | null>(null);
  const { plan } = entry;
  const next = entry.announceHash ? plan.transfer : plan.announce;
  // another transaction used its nonce: no amount of finishing can deliver it
  const [dead, setDead] = useState(false);
  useEffect(() => {
    let alive = true;
    void stealthReplaced(entry, endpointsForChain(1)).then((hash) => { if (alive) setDead(!!hash); }, () => undefined);
    return () => { alive = false; };
  }, [entry]);

  async function remove() {
    setBusy(true);
    try {
      if (!await removeReplacedStealth(entry, endpointsForChain(1))) {
        setDead(false);
        say('nothing was removed. check the latest status in ACTIVITY before paying again.');
        return;
      }
      onDone();
    } catch (e) {
      sayError(e);
    } finally {
      setBusy(false);
    }
  }

  async function check() {
    setBusy(true);
    try {
      setPreview(await previewDappTxAcross(endpointsForChain(1), entry.from, planFromWire(plan)[
        entry.announceHash ? 'transfer' : 'announce'], 1));
    } catch (e) {
      sayError(e);
    } finally {
      setBusy(false);
    }
  }

  async function finish() {
    const acct = account.value;
    if (!acct || busy) return;
    setBusy(true);
    try {
      if (entry.from.toLowerCase() !== acct.address.toLowerCase()) {
        throw new Error('this stealth send belongs to a different wallet');
      }
      const { confirmed } = await runStealthSend(entry, acct.index, endpointsForChain(1), (stage) => {
        if (stage === 'announced') {
          say('checking the announcement. ETH moves once Ethereum finalizes it, in about 15 minutes. keep this open.');
        }
      });
      say(confirmed
        ? 'stealth transfer confirmed at the same one-time address.'
        : 'the ETH transfer is broadcast but not confirmed yet. check again later.');
    } catch (e) {
      sayError(e);
    } finally {
      setBusy(false);
      setPreview(null);
      onDone();
    }
  }

  const amount = formatEther(BigInt(plan.valueWei));
  if (dead) {
    return (
      <div class="armed">
        <div class="what">
          this stealth send did not go through. another transaction used its nonce, so it can no longer
          arrive. check whether the replacement paid the {amount} ETH before you send again.
        </div>
        <div class="simrow"><span class="dir">ETH TO</span><span class="what" style={{ wordBreak: 'break-all' }}>{plan.stealthAddress}</span></div>
        <button class="btn ghost block" disabled={busy} onClick={() => void remove()}>REMOVE FROM LIST</button>
      </div>
    );
  }
  return (
    <div class="pendingstealth">
      <div class="simrow">
        <span class="what" style={{ fontSize: 11 }}>
          {entry.transferHash ? 'transfer not confirmed' : entry.announceHash ? 'pending transfer' : 'pending announce'} ·{' '}
          {plan.stealthAddress.slice(0, 10)}… · {amount} ETH
          {entry.transferError ? ` · ${entry.transferError}` : ''}
        </span>
        {/* a transfer already sent is only looked up, and at most sent again byte for byte */}
        {!preview && (
          <button class="redlink" style={{ marginLeft: 'auto' }} disabled={busy}
            onClick={() => void (entry.transferHash ? finish() : check())}>
            {busy ? '[ CHECKING ]' : entry.transferHash ? 'check' : 'finish'}
          </button>
        )}
      </div>
      {preview && (
        <div class="armed">
          <div class="what">
            finish this stealth send? {entry.announceHash ? 'the ETH moves once the announcement is final.' : 'it announces first, then moves the ETH.'}
          </div>
          <div class="simrow"><span class="dir">ETH TO</span><span class="what" style={{ wordBreak: 'break-all' }}>{plan.stealthAddress}</span></div>
          <div class="simrow"><span class="dir">AMOUNT</span><span class="what">{amount} ETH</span></div>
          <div class="simrow"><span class="dir">MAX FEE</span><span class="what">
            {formatEther(BigInt(plan.totalMaxWei) - BigInt(plan.valueWei))} ETH for both transactions
          </span></div>
          {!preview.ok && (
            <div class="obey badver" style={{ fontSize: 13 }}>
              SIMULATION OF THE {next === plan.transfer ? 'TRANSFER' : 'ANNOUNCEMENT'} FAILED: {preview.error}
            </div>
          )}
          <div class="btnrow">
            <button class="btn ghost" disabled={busy} onClick={() => setPreview(null)}>LEAVE IT</button>
            <button class="btn danger" disabled={busy || !preview.ok} onClick={() => void finish()}>
              {busy ? '[ WAITING ]' : 'SIGN & SEND'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** One payment to sweep: the plan is worked out, simulated and shown before it is signed. */
function Sweep({ payment, onDone }: { payment: FoundPayment; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState<{ plan: StealthSweepPlan; preview: TxPreview } | null>(null);

  async function prepare() {
    const acct = account.value;
    if (!acct || busy) return;
    setBusy(true);
    try {
      const plan = await planStealthSweep(endpointsForChain(1), payment, acct.address);
      // the plan pays for a plain transfer and leaves no gas for code to run
      const code = await withFailover(endpointsForChain(1), (e) => chainClient(e, 1).getCode({ address: acct.address }));
      if (code && code !== '0x') {
        throw new Error('this wallet address runs code, so a plain transfer to it fails. nothing was swept. select another wallet.');
      }
      const preview = await previewDappTxAcross(endpointsForChain(1), plan.stealthAddress, plan.tx, 1);
      setReady({ plan, preview });
    } catch (e) {
      sayError(e);
    } finally {
      setBusy(false);
    }
  }

  async function sign() {
    const acct = account.value;
    if (!acct || busy || !ready?.preview.ok) return;
    if (acct.address.toLowerCase() !== ready.plan.tx.to.toLowerCase()) { setReady(null); return; }
    setBusy(true);
    try {
      const { hash, unsure } = await settleBroadcast(
        session.sweepStealth(acct.index, endpointForChain(1), ready.plan));
      await recordTx({ hash, chainId: 1, kind: 'stealth', to: acct.address });
      say(unsure ? UNSURE_TEXT : 'sweep sent. check the chain.');
      onDone();
    } catch (e) {
      sayError(e);
      setReady(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="stealthsweep">
      <div class="simrow">
        <span class="what" style={{ fontSize: 11 }}>{payment.stealthAddress.slice(0, 10)}… · {payment.balanceEth} ETH</span>
        {!ready && (
          <button class="redlink" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => void prepare()}>
            {busy ? '[ CHECKING ]' : 'sweep home'}
          </button>
        )}
      </div>
      {ready && (
        <div class="armed">
          <div class="what">
            sweep this payment to your public wallet? everyone can then see that the one-time
            address belongs to that wallet, and that link is permanent.
          </div>
          <div class="simrow"><span class="dir">FROM</span><span class="what" style={{ wordBreak: 'break-all' }}>{ready.plan.stealthAddress}</span></div>
          <div class="simrow"><span class="dir">TO</span><span class="what" style={{ wordBreak: 'break-all' }}>{ready.plan.tx.to}</span></div>
          <div class="simrow"><span class="dir">AMOUNT</span><span class="what">{formatEther(BigInt(ready.plan.tx.value))} ETH</span></div>
          <div class="simrow"><span class="dir">MAX FEE</span><span class="what">{formatEther(BigInt(ready.plan.maxFeeWei))} ETH</span></div>
          {ready.plan.nodes === 1 && <div class="note">only one node gave this balance, because no other node on your list can answer.</div>}
          {!ready.preview.ok && (
            <div class="obey badver" style={{ fontSize: 13 }}>SIMULATION FAILED: {ready.preview.error}</div>
          )}
          <div class="btnrow">
            <button class="btn ghost" disabled={busy} onClick={() => setReady(null)}>LEAVE IT</button>
            <button class="btn danger" disabled={busy || !ready.preview.ok} onClick={() => void sign()}>
              {busy ? '[ SENDING ]' : 'SIGN & SEND'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The stealth inbox.
 *
 * Scanning for ERC-5564 payments and sweeping them home is not a step in
 * handing someone your address, which is where it used to live — it is money
 * arriving, and money arriving belongs where the rest of it is recorded. The
 * meta-address you give out is still on RECEIVE.
 */
function StealthInbox({ onSettled }: { onSettled: () => void }) {
  const acct = account.value;
  const meta = stealthMeta.value;
  const [busy, setBusy] = useState<'scan' | 'hash' | null>(null);
  const [left, setLeft] = useState<bigint | null>(null);
  const [result, setResult] = useState<ScanOutcome | null>(null);
  const [found, setFound] = useState<FoundPayment[]>([]);
  const [hash, setHash] = useState('');
  const [pending, setPending] = useState<StoredStealthSend[]>([]);
  // one scan at a time, and none after the screen closes or the wallet changes
  const run = useRef(0);

  async function scan(fresh = false) {
    if (DEMO) { say('demo mode: no chain to scan. the math is real though.'); return; }
    const mine = ++run.current;
    const current = () => mine === run.current;
    setBusy('scan');
    setResult(null);
    setLeft(null);
    try {
      const r = await scanForStealth({
        index: acct!.index,
        meta: meta!,
        endpoints: endpointsForChain(1),
        fresh,
        onProgress: (n) => { if (current()) setLeft(n); },
        stopped: () => !current(),
      });
      if (!current()) return;
      setResult(r);
      setFound(r.payments);
    } catch (e) {
      if (current()) sayError(e);
    } finally {
      if (current()) setBusy(null);
    }
  }

  async function lookUp() {
    if (DEMO) { say('demo mode: no chain to read.'); return; }
    const mine = ++run.current;
    setBusy('hash');
    try {
      const r = await findStealthByHash(acct!.index, meta!, endpointsForChain(1), hash as `0x${string}`);
      if (mine !== run.current) return;
      setFound(r.payments);
      say(r.matched ? 'found it. the payment is listed below.' : 'that transaction announces nothing for this wallet.');
      if (r.matched) setHash('');
    } catch (e) {
      if (mine === run.current) sayError(e);
    } finally {
      if (mine === run.current) setBusy(null);
    }
  }

  async function loadPending() {
    const all = acct ? await listPendingStealthSends() : [];
    setPending(all.filter((p) => p.from.toLowerCase() === acct!.address.toLowerCase()));
  }

  useEffect(() => {
    run.current += 1;
    setBusy(null);
    setResult(null);
    setFound([]);
    void loadPending();
    return () => { run.current += 1; };
  }, [acct?.address]);

  if (!acct || !meta) return null;

  const unreadBlocks = (result?.unread ?? []).reduce((n, r) => n + r.toBlock - r.fromBlock + 1n, 0n);
  return (
    <div class="panel stealthinbox">
      <div class="hd">STEALTH INBOX · ETHEREUM</div>
      <div class="note">
        scan for ETH payments on Ethereum sent using your stealth receiving address.
        the sender knows each payment address, and transactions stay public.
        RADWALLET reads announcement logs through your RPC pool, newest first, and
        asks a node for the balance of each address that is yours.
      </div>
      {pending.length > 0 && (
        <div style={{ marginBottom: 8 }}>
          {pending.map((p) => <PendingStealth key={p.id} entry={p} onDone={() => { void loadPending(); onSettled(); }} />)}
        </div>
      )}
      <button class="btn ghost block" disabled={busy === 'hash'} onClick={() => {
        if (busy === 'scan') { run.current += 1; setBusy(null); } else void scan();
      }}>
        {busy === 'scan'
          ? `[ SCANNING${left === null ? '' : ` · ${left.toLocaleString('en-US')} BLOCKS LEFT`} ] STOP`
          : '⌕ SCAN FOR PAYMENTS'}
      </button>
      {result && found.length === 0 && (
        <div class="note" style={{ marginTop: 6 }}>
          {unreadBlocks > 0n ? 'no stealth payments found in the blocks that were read.' : 'no stealth payments found.'}
        </div>
      )}
      {result && unreadBlocks > 0n && (
        <div class="obey badver scanunread" style={{ fontSize: 12 }}>
          NOT READ: {result.unread.slice(0, 3)
            .map((r) => `blocks ${r.fromBlock}–${r.toBlock}`).join(', ')}
          {result.unread.length > 3 ? ` and ${result.unread.length - 3} more ranges` : ''}.
          {result.reason ? ` a node said: ${result.reason.slice(0, 120)}.` : ''}{' '}
          a payment in there would not show. the free nodes serve little history: add a node
          that keeps old logs in SETTINGS → NETWORKS, or look up the announcement transaction below.
        </div>
      )}
      {found.map((p) => (
        <Sweep key={p.stealthAddress} payment={p}
          onDone={() => setFound((all) => all.filter((f) => f.stealthAddress !== p.stealthAddress))} />
      ))}
      {result && busy === null && (
        <button class="act" onClick={() => void scan(true)}>read every block again</button>
      )}
      <div class="note" style={{ marginTop: 8 }}>
        know the payment? ask the sender for the hash of the announcement transaction.
      </div>
      <input class="field" placeholder="announcement transaction hash (0x…)" aria-label="announcement transaction hash"
        value={hash} onInput={(e) => setHash((e.target as HTMLInputElement).value.trim())} />
      <button class="btn ghost block" disabled={busy !== null || !/^0x[0-9a-fA-F]{64}$/.test(hash)}
        onClick={() => void lookUp()}>
        {busy === 'hash' ? '[ LOOKING ]' : 'LOOK UP THAT TRANSACTION'}
      </button>
    </div>
  );
}

const CHECK_NOTES = {
  checking: 'Checking…',
  unavailable: 'No usable network response.',
  pending: 'No receipt yet.',
  failed: 'Transaction reverted.',
  confirmed: '',
  waiting: 'Another transaction used this nonce. Not final yet. Check again in 30 minutes.',
  old: 'Another transaction used this nonce. This row is too old to settle here. Open the explorer.',
  replaced: 'This transaction can no longer confirm. Check before paying again.',
  unsaved: 'Could not save this status locally.',
  unverified: 'No matching receipt yet. Check again before paying.',
};

async function readActivity() {
  const [history, signed] = await Promise.all([listHistory(), listSent().catch(() => [])]);
  return activityRows(history, signed);
}

function Status({ status }: { status: HistoryEntry['status'] }) {
  return <span style={{ color: STATUS_COLOR[status], fontWeight: 'bold' }}>
    <span aria-hidden="true">{STATUS_GLYPH[status]}</span> {status.toUpperCase()}
  </span>;
}

function attemptName(e: Attempt) {
  if (e.replacement === 'cancel') return 'Cancellation';
  if (e.replacement === 'speed-up') return 'Speed-up';
  return e.kind;
}

const shortId = (value: string) => value.slice(0, 6) + '…' + value.slice(-4);

// Display only the native value in the local signing record. A contract call's
// destination and input value are not proof of a token transfer or swap result.
function nativeValue(e: Attempt) {
  const symbol = CHAINS[e.chainId]?.nativeSymbol;
  if (!e.signed || !symbol || (e.signed.data && e.signed.data !== '0x') || !e.signed.to) return null;
  return formatEther(BigInt(e.signed.value)) + ' ' + symbol;
}

export function Activity() {
  const [entries, setEntries] = useState<Attempt[]>([]);
  const [checks, setChecks] = useState<Record<string, keyof typeof CHECK_NOTES>>({});
  const running = useRef(new Set<string>());
  const settled = useRef(new Map<string, { status: 'confirmed' | 'failed'; receiptAt: number }>());
  function showList(list: Attempt[]) {
    // A worker confirmation can arrive during a local history read.
    setEntries(list.map(entry => ({ ...entry, ...settled.current.get(`${entry.chainId}:${entry.hash}`) })));
  }
  const reload = () => { void readActivity().then(showList).catch(sayError); };

  function settle(chainId: number, hash: string, status: 'confirmed' | 'failed') {
    const result = { status, receiptAt: Date.now() };
    settled.current.set(`${chainId}:${hash}`, result);
    setEntries(rows => rows.map(row => row.chainId === chainId && row.hash === hash ? { ...row, ...result } : row));
    setChecks(prev => ({ ...prev, [`${chainId}:${hash}`]: status }));
  }

  async function recheck(row: HistoryEntry) {
    const { hash, chainId } = row;
    const key = `${chainId}:${hash}`;
    if (!CHAINS[chainId] || running.current.has(key) || settled.current.has(key)) return;
    running.current.add(key);
    const note = (value: keyof typeof CHECK_NOTES) => setChecks(prev => ({ ...prev, [key]: value }));
    note('checking');
    try {
      const status = await readReceipt(chainId, hash);
      if (settled.current.has(key)) return;
      if (status === 'pending') {
        if (row.status === 'confirmed' || row.status === 'failed') { note('unverified'); return; }
        const outcome = await checkReplaced(row, endpointsForChain(chainId));
        // Reopening the nonce clears the observed hash. Read the saved row
        // instead of merging the new status into a stale observation.
        const saved = (await listHistory().catch(() => [])).find(e => e.hash === hash && e.chainId === chainId);
        if (settled.current.has(key)) return;
        if (!saved) { note('unsaved'); return; }
        setEntries(rows => rows.map(r => r.chainId === chainId && r.hash === hash
          ? { ...saved, signed: r.signed } : r));
        if (saved.status === 'confirmed' || saved.status === 'failed') note(saved.status);
        else note(saved.status === 'replaced' ? 'replaced' : outcome === 'replaced' ? 'unsaved' : outcome);
      } else if (status === 'unavailable') note(status);
      else {
        settle(chainId, hash, status);
        await updateStatus(hash, status, () => note('unsaved'));
      }
    } finally {
      running.current.delete(key);
    }
  }

  useEffect(() => {
    let active = true;
    const stop = onWalletTransactionConfirmed(settle);
    void readActivity().then(async list => {
      if (!active) return;
      showList(list);
      if (DEMO) return;
      // Keep the initial checks sequential. A user can check a specific row immediately.
      for (const entry of list) {
        if (!active) return;
        if (entry.status === 'pending') await recheck(entry);
      }
    }).catch(sayError);
    return () => { active = false; stop(); };
  }, []);

  function attempt(e: Attempt, group?: ReturnType<typeof activityGroups>[number]) {
    const key = `${e.chainId}:${e.hash}`;
    const value = nativeValue(e);
    const to = value ? e.signed?.to : e.to;
    const replacement = e.status === 'replaced' && e.observedReplacement;
    const external = replacement && !group?.rows.some(r => r.hash.toLowerCase() === replacement.hash.toLowerCase());
    const legacy = !e.receiptAt && (e.status === 'confirmed' || e.status === 'failed');
    const unresolved = e.status === 'pending' || e.status === 'replaced' || legacy;
    const check = checks[key];
    const localWinner = group?.winner && e !== group.winner;
    const details = <>
      {group && <div class="note">Submitted {new Date(e.ts).toLocaleString()}</div>}
      {e.receiptAt && group && <div class="note">Receipt seen {new Date(e.receiptAt).toLocaleString()}</div>}
      <div class="dim tx-identifier">{e.hash}</div>
      {value && <b class="white">{value}</b>}
      {to && <div class="send-recipient">
        <div class="note">TO</div>
        <LabeledAddress address={to} />
        <QuickAddAddress key={to.toLowerCase()} address={to} />
      </div>}
    </>;
    return <div class={group ? 'tx-attempt' : 'panel tx-attempt'} key={key}>
      <div>
        {legacy ? <span class="dim">PRIOR RECORD · {e.status.toUpperCase()}</span> :
          check === 'unavailable' ? '⚠ UNAVAILABLE' : <Status status={e.status} />}
        {' · '}<span class="white">{group && !e.replacement && e === group.rows.at(-1) ? 'Original ' : ''}{attemptName(e)}</span>
        {!group && <> · {CHAINS[e.chainId]?.name ?? e.chainId}</>}{' '}
        <span class="dim tx-age" title={new Date(e.ts).toLocaleString()}>
          {group ? new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : ago(e.ts)}
        </span>
        {e.origin && <span class="dim"> · {e.origin}</span>}
      </div>
      {check && check !== 'replaced' && check !== 'confirmed' &&
        <div class="note" role="status">{CHECK_NOTES[check]}</div>}
      {e.status === 'replaced' && !localWinner && (external ?
        <div class="note">Node reported a replacement · {replacement.status} · {new Date(replacement.seenAt).toLocaleString()}
          <div class="tx-identifier">{replacement.hash}</div>
          <HashActions hash={replacement.hash} chainId={e.chainId} explorer={CHAINS[e.chainId]?.explorerTx} />
          Verify the recipient and amount before paying again.
        </div> :
        <div class="note" role="status">Replacement unknown. {CHECK_NOTES.replaced}</div>)}
      <div class={group ? 'attempt-line' : undefined}>
        {group ? <details class="attempt-details">
          <summary aria-label={`Details for ${e.hash}`}>{shortId(e.hash)}</summary>
          {details}
        </details> : details}
        {e.status !== 'demo' && <HashActions hash={e.hash} chainId={e.chainId}
          explorer={CHAINS[e.chainId]?.explorerTx}
          checking={running.current.has(key)}
          recheck={unresolved && !DEMO && CHAINS[e.chainId] ? () => void recheck(e) : undefined} />}
      </div>
      {e.signed && e.status === 'pending' && !group?.winner && !group?.conflict && !DEMO && CHAINS[e.chainId] &&
        <Rescue entry={e} onDone={reload} />}
    </div>;
  }

  return (
    <div class="content">
      <h1 class="simhead">ACTIVITY</h1>

      <StealthInbox onSettled={reload} />

      <div class="testhead">LAST 100 SENT · THIS DEVICE</div>
      <div class="note">Incoming transfers excluded.</div>

      {entries.length === 0 && (
        <div class="panel" style={{ marginTop: 14 }}>
          <div class="hd">NOTHING YET</div>
        </div>
      )}
      {activityGroups(entries).map(group => {
        const { key, rows, winner, pending, conflict } = group;
        if (rows.length === 1) return attempt(rows[0]);
        const current = winner ?? pending;
        const value = current && nativeValue(current);
        const to = current?.signed?.to;
        const signed = rows[0].signed!;
        return <details class="panel tx-attempts" key={key}>
          <summary>
            {conflict ? '⚠ CHECK RECEIPTS' : current ? <>
              <Status status={current.status} /> · {attemptName(current)}
            </> : 'REPLACED · Check replacement'}
            {!conflict && value && to && <div class="white">{value} → {shortId(to)}</div>}
            <div class="note">{CHAINS[signed.chainId]?.name ?? signed.chainId} · {rows.length} attempts · nonce {signed.nonce}</div>
          </summary>
          <div class="note">FROM <LabeledAddress address={signed.from} /></div>
          {!conflict && value && to && <div class="note">TO <LabeledAddress address={to} /></div>}
          {conflict && <div role="alert">No single verified receipt. Check the hashes before sending again.</div>}
          {rows.slice().reverse().map(row => attempt(row, group))}
        </details>;
      })}
    </div>
  );
}
