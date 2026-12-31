/**
 * Approval window for dapp requests. The window never touches keys — on
 * approve it tells the background to perform the operation; the background
 * validates the signer and signs inside the service worker.
 * Handles: connect · chain switch · personal_sign · eth_signTypedData_v3/v4
 * · eth_sendTransaction (with unlimited-allowance rewriting).
 */
import { useEffect, useState } from 'preact/hooks';
import { formatUnits } from 'viem';
import {
  account, accounts, groups, endpoint, say, DEMO, chainId, simulateMoves, endpointsForChain,
} from '../state.js';
import type { SimResult, AssetMove, TypedRisk } from '@radwallet/core';
import type { ApprovalRequest, ApprovalOverride } from '../approval-types.js';
import {
  previewDappTxAcross,
  demoPreviewSend,
  decodeApprove,
  scanGrants,
  grantNotices,
  readTypedData,
  isUnlimitedAllowance,
  MAX_UINT256,
  rewriteApprove,
  parseAllowance,
  sanitizeDappTx,
  dropSiteGas,
  readApprovalUnits,
  NoAgreement,
  type ApprovalUnits,
  swapOutputTokens,
  signInDomain,
  isSignInFor,
  type DappTxRequest,
  type TxPreview,
  CHAINS,
} from '@radwallet/core';
import { LabeledAddress, QuickAddAddress } from '../addressbook-ui.js';
import { ChainIcon, FooterRing, MaxFee } from '../bits.js';
import { TransactionDetails } from './transaction-details.js';
import { call, ext } from '../ext.js';

export const approveId: string | null =
  typeof location !== 'undefined' ? new URLSearchParams(location.search).get('approve') : null;

/**
 * Characters that change how text reads, or do not draw at all: every format
 * (Cf) and control (Cc) character, which covers direction overrides, zero
 * width characters, soft hyphens and the tag block, plus the blank-looking
 * letters outside those classes and the variation selectors used to hide data.
 * Shown as their code points so a message cannot say one thing and sign another.
 */
const HIDDEN_CHARS = /[\p{Cf}\p{Cc}\u2028\u2029\u2800\u3164\u115F\u1160\u17B4\u17B5\u034F\uFE00-\uFE0E\u{E0100}-\u{E01EF}]/gu;

function visible(s: string): string {
  return s.replace(HIDDEN_CHARS, (c) => (c === '\n' || c === '\r' || c === '\t'
    ? c
    : `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`));
}

/**
 * What a personal_sign message says, read by the SAME rule the signer uses
 * (background-entry.ts): a lowercase 0x prefix means these are bytes, and
 * anything else is the literal text. The window used to decode hex without a
 * prefix into words while the signature was over the hex characters, so the
 * user read one message and signed another.
 */
function hexToUtf8(msg: string): string {
  if (!msg.startsWith('0x')) return visible(msg);
  const b = msg.slice(2);
  if (b.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(b)) return visible(msg);
  try {
    const bytes = new Uint8Array(b.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(b.slice(i * 2, i * 2 + 2), 16);
    const s = new TextDecoder().decode(bytes);
    return /[\x00-\x08\x0e-\x1f]/.test(s) ? msg : visible(s);
  } catch {
    return msg;
  }
}

function short(a?: string): string {
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '?';
}

/** a chain id named inside a request, as a name when the wallet knows it */
function chainName(id: number): string {
  return Number.isFinite(id) ? (CHAINS[id]?.name ?? 'unknown network') : 'unknown network';
}

/** a name a contract gave itself: hidden characters spelled out, length bounded */
function claimedName(s: string): string {
  const shown = visible(s.replace(/\s+/g, ' '));
  return shown.length > 24 ? `${shown.slice(0, 24)}…` : shown;
}

function moveText(m: AssetMove): string {
  const symbol = claimedName(m.symbol);
  if (m.kind !== 'erc721' && m.kind !== 'erc1155') return `${m.amount} ${symbol}`;
  const ids = m.tokenIds.slice(0, 4).map((id, i) => (m.quantities ? `${m.quantities[i]} × #${id}` : `#${id}`));
  const more = m.tokenIds.length - ids.length;
  return `${symbol} ${ids.join(', ')}${more > 0 ? ` +${more} more` : ''}`;
}

const ADDR = { textTransform: 'none', wordBreak: 'break-all' } as const;

/** One red block per thing a typed signature hands over. */
function TypedWarning({ risk, contract }: { risk: TypedRisk; contract?: string }) {
  // the token is the domain's contract unless the message names another
  const of = (token?: string) => (token ?? contract
    ? <> OF <span style={ADDR}>{token ?? contract}</span></>
    : ' OF THE TOKEN IN THE DOMAIN');
  const amountWords = (n: bigint | null) => (n === null || n >= 1n << 159n
    ? 'ANY AMOUNT' : `${n.toString()} (raw units)`);
  let head;
  let note = 'a signature like this works like an approval and costs no gas. SIGN only if you know this site and this address.';
  if (risk.kind === 'grant') {
    const { spender, items, tokenId } = risk.grant;
    head = <>THIS SIGNATURE LETS <span style={ADDR}>{spender}</span>{' '}
      {tokenId !== undefined ? <>MOVE NFT #{tokenId}{of()}</>
        : items.length === 1 ? <>SPEND {amountWords(items[0].amount)}{of(items[0].token)}</>
          : <>SPEND, FROM {items.length} TOKENS:
            {items.map((item) => <span style={{ display: 'block' }}>{amountWords(item.amount)}{of(item.token)}</span>)}</>}
      .</>;
  } else if (risk.kind === 'transfer') {
    head = <>THIS SIGNATURE SENDS {amountWords(risk.amount)}{of(risk.token)} TO <span style={ADDR}>{risk.to}</span>.</>;
    note = 'whoever holds it can make the transfer without asking again. it costs you no gas.';
  } else if (risk.kind === 'call') {
    head = <>THIS SIGNATURE LETS SOMEONE ELSE SEND A CALL AS YOU{risk.to || contract
      ? <> TO <span style={ADDR}>{risk.to ?? contract}</span></> : ''}.</>;
    note = 'RADWALLET cannot simulate a signature, so what the call does is unknown.';
  } else {
    head = 'THIS SIGNATURE IS A TRADE ORDER.';
    note = 'whoever holds it can take what it offers, on the terms in the message below, without asking again. read the terms.';
  }
  return (
    <div class="obey badver" style={{ fontSize: 13 }}>
      {head}
      <br />
      <span style={{ fontSize: 10, fontWeight: 'normal' }}>{note}</span>
    </div>
  );
}

function paramAddress(v: unknown): `0x${string}` | null {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? v as `0x${string}` : null;
}

export function Approve() {
  const [req, setReq] = useState<ApprovalRequest | null>(null);
  const [prev, setPrev] = useState<TxPreview | null>(null);
  const [moves, setMoves] = useState<SimResult | null>(null);
  const [movesOff, setMovesOff] = useState(false);
  const [allowanceMetadata, setAllowanceMetadata] = useState<{
    request: ApprovalRequest;
    /** null when the nodes could not say; `why` is the reason */
    units: ApprovalUnits | null;
    why?: string;
  } | null>(null);
  const [previewFor, setPreviewFor] = useState<string | null>(null);
  // bumped by TRY AGAIN after no node answered the simulation
  const [previewTry, setPreviewTry] = useState(0);
  const [rewriteAmt, setRewriteAmt] = useState('100');
  const [signUnlimited, setSignUnlimited] = useState(false);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState('');
  // A window that opens under a click or a key press the user aimed at the
  // page must not take it as an answer. REFUSE works at once; SIGN waits.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      setSettled(false);
      clearTimeout(timer);
      timer = setTimeout(() => setSettled(true), 700);
    };
    wait();
    window.addEventListener('focus', wait);
    return () => { clearTimeout(timer); window.removeEventListener('focus', wait); };
  }, []);
  useEffect(() => {
    if (!approveId || !ext?.runtime?.sendMessage) return;
    ext.runtime.sendMessage({ type: 'get-approval', id: approveId }, (request: ApprovalRequest | null) => {
      if (ext.runtime.lastError || !request?.id) setFailure('This approval has expired.');
      else setReq(request);
    });
  }, []);

  const acct = account.value;
  const isTx = req?.method === 'eth_sendTransaction';
  // exactly what the signer keeps of the request: gas and fee fields a site sent
  // are not signed, so they must not reach the simulation or the shown maximum
  const tx = dropSiteGas(sanitizeDappTx((isTx ? req?.params?.[0] ?? {} : {}) as DappTxRequest));
  const isConnect = req?.method === 'eth_requestAccounts';
  const isSwitch = req?.method === 'wallet_switchEthereumChain';
  const switchChainId = isSwitch ? parseInt(String((req?.params?.[0] as any)?.chainId ?? '0x0'), 16) : 0;
  const isTyped = req?.method === 'eth_signTypedData_v4' || req?.method === 'eth_signTypedData_v3';
  const isMsg = req?.method === 'personal_sign';
  const rawMsg = isMsg ? String(req?.params?.[0] ?? '') : '';
  const approvalChainId = req?.chainId ?? chainId.value;
  const approvalEndpoint = req?.endpoint ?? endpoint.value;
  const decodedApprove = isTx ? decodeApprove(tx.to, tx.data) : null;
  const unitsRead = allowanceMetadata?.request === req ? allowanceMetadata : null;
  const units = unitsRead?.units ?? null;
  const allowanceDecimals = units?.decimals ?? null;
  // An NFT approval names a token id, so it needs no decimals. The largest
  // number is never an id, and one node's word is not enough for an id above
  // 2^64: that could hide a huge spending limit behind "NFT #…".
  const isNftApprove = decodedApprove !== null && units?.nft === true && decodedApprove.amount !== MAX_UINT256
    && (units.nodes !== 1 || decodedApprove.amount < 2n ** 64n);
  // approve(spender, 0) takes a limit away, except on an NFT, where 0 is an id
  const isRevoke = decodedApprove?.amount === 0n && !isNftApprove;
  const revokeUnsure = isRevoke && unitsRead !== null && (units === null || (units.nodes === 1 && allowanceDecimals === null));
  const approveCall = decodedApprove && !isNftApprove && (decodedApprove.amount === MAX_UINT256 || (
    allowanceDecimals !== null && isUnlimitedAllowance(decodedApprove.amount, allowanceDecimals)
  )) ? decodedApprove : null;
  let allowanceError: string | null = null;
  let boundedAllowance: bigint | null = null;
  const unitsUnknown = decodedApprove !== null && unitsRead !== null && !isRevoke && !isNftApprove && allowanceDecimals === null;
  if (isRevoke && !unitsRead) allowanceError = 'Checking the token…';
  if (decodedApprove && !signUnlimited && !isRevoke && !isNftApprove) {
    if (allowanceDecimals == null) {
      allowanceError = unitsRead
        ? `Could not read this token's decimals${unitsRead.why ? ` (${unitsRead.why})` : ''}, so the limit cannot be checked. SIGN stays off: REFUSE and retry from the site, or accept the raw number.`
        : 'Checking the token\'s decimals…';
    } else if (approveCall) {
      try { boundedAllowance = parseAllowance(rewriteAmt, allowanceDecimals); }
      catch (e) { allowanceError = e instanceof Error ? e.message : String(e); }
    }
  }
  const previewTx = allowanceError ? null : approveCall && !signUnlimited
    ? boundedAllowance === null ? null : { ...tx, data: rewriteApprove(approveCall, boundedAllowance) }
    : tx;
  const signerAddress = isTx
    ? paramAddress(tx.from)
    : isTyped ? paramAddress(req?.params?.[0])
      : isMsg ? paramAddress(req?.params?.[1])
        : null;
  const signer = signerAddress
    ? accounts.value.find((a) => a.address.toLowerCase() === signerAddress.toLowerCase())
    : isConnect ? acct : null;
  const previewKey = JSON.stringify([
    req?.id, approvalEndpoint, approvalChainId, signer?.address,
    previewTx?.to, previewTx?.data, previewTx?.value,
  ]);
  const missingSigner = Boolean((isTx || isTyped || isMsg) && !signerAddress);
  const unknownSigner = Boolean(signerAddress && !signer);
  const needsSigner = Boolean(isTx || isTyped || isMsg);
  // Token units belong to this request's chain, and one node's word is not
  // enough for them (see readApprovalUnits). A missing or stale metadata
  // response must never become an assumed 18-decimal token.
  useEffect(() => {
    setAllowanceMetadata(null);
    setRewriteAmt('100');
    setSignUnlimited(false);
    if (!req || !decodedApprove) return;
    let alive = true;
    void (async () => {
      try {
        const read = await readApprovalUnits(
          [...new Set([approvalEndpoint, ...endpointsForChain(approvalChainId)])],
          approvalChainId, decodedApprove.token, signerAddress,
        );
        if (alive) setAllowanceMetadata({ request: req, units: read });
      } catch (e) {
        if (alive) setAllowanceMetadata({ request: req, units: null, why: e instanceof NoAgreement ? e.message : undefined });
      }
    })();
    return () => { alive = false; };
  }, [req, approvalEndpoint, approvalChainId, decodedApprove?.token]);

  // Preview the actual spending limit, and discard results for an older
  // amount. SIGN stays disabled until the current calldata has been checked.
  useEffect(() => {
    setPrev(null);
    setPreviewFor(null);
    setMoves(null);
    setMovesOff(false);
    if (!req || !isTx || !signer || !previewTx) return;
    let alive = true;
    void (async () => {
      const p = DEMO
        ? await demoPreviewSend(previewTx.to ?? '0x????', '0')
        // the request's own endpoint first, then the rest of that chain's pool:
        // one node that does not answer must not read as "this would fail"
        : await previewDappTxAcross(
          [approvalEndpoint, ...endpointsForChain(approvalChainId).filter((e) => e !== approvalEndpoint)],
          signer.address, previewTx, approvalChainId,
        );
      if (alive) { setPrev(p); setPreviewFor(previewKey); }
    })();
    // the asset changes are a second, independent question: a node that cannot
    // simulate must not cost us the gas preview
    if (!DEMO) {
      void (async () => {
        const m = await simulateMoves(signer.address, previewTx, approvalChainId);
        if (alive) { if (m) setMoves(m); else setMovesOff(true); }
      })();
    }
    return () => { alive = false; };
  }, [req, signer, previewKey, previewTry]);

  if (failure) {
    return (
      <div class="content">
        <div class="simhead">[ APPROVAL ERROR ]</div>
        <div class="panel" role="alert">{failure}</div>
        <button class="btn block" onClick={() => window.close()}>CLOSE</button>
      </div>
    );
  }
  if (!req) {
    return (
      <div class="content">
        <div class="simhead">[ REQUEST INTENSIFIES ]</div>
        <div class="note center">waiting for the request…</div>
      </div>
    );
  }

  function resolve(refuse: boolean, override?: ApprovalOverride) {
    setWorking(true);
    const lost = 'Could not confirm the result. Check activity before retrying.';
    void call<{ ok: boolean; error?: string; code?: number }>((cb) => ext.runtime.sendMessage(
      {
        type: 'resolve-approval', id: req!.id, refuse,
        reason: 'user refused. rad.', override, gasSeen: prev?.gasLimit, feeSeen: prev?.maxFeeWei,
        autoTrack: !refuse && moves?.ok ? swapOutputTokens(moves.moves) : [],
      },
      cb,
    )).then((outcome) => {
      if (outcome?.ok || (refuse && outcome?.code === 4001)) window.close();
      else setFailure(outcome?.error || lost);
    }).catch(() => setFailure(lost));
  }

  let typed: { domain?: any; primaryType?: string; message?: any } = {};
  if (isTyped) {
    try { typed = JSON.parse(String(req.params?.[1] ?? '{}')); } catch { /* shown raw below */ }
  }
  // Spending power handed out by something other than a plain approve(): the
  // call shapes decodeApprove does not know, and permit-style signatures.
  const scan = scanGrants(isTx ? tx.to : undefined, tx.data);
  const typedReading = isTyped ? readTypedData(typed) : null;
  const signInFor = isMsg ? signInDomain(hexToUtf8(rawMsg)) : null;
  const wrongSite = signInFor !== null && !isSignInFor(signInFor, req.origin);
  const hasCalldata = isTx && Boolean(tx.data && tx.data !== '0x');
  // What the CALLDATA says, plus what the SIMULATION says happened: approval
  // events for this wallet are the ground truth for wrappers and encodings the
  // calldata decoder does not know.
  const notices = isTx ? grantNotices(
    scan,
    [...(moves?.approvals ?? []), ...(decodedApprove && isNftApprove ? [{
      kind: 'nft' as const, token: decodedApprove.token, spender: decodedApprove.spender,
      amount: null, tokenId: decodedApprove.amount.toString(),
    }] : [])],
    // The panel below only stands in for the event when it can say what the
    // number means. Without the units the event is shown as it is, in raw units.
    decodedApprove && allowanceDecimals !== null
      ? { ...decodedApprove, amount: boundedAllowance ?? decodedApprove.amount } : null,
  ) : [];
  const moreThanHeld = decodedApprove !== null && !approveCall && allowanceDecimals !== null
    && units !== null && units.balance !== null && decodedApprove.amount > units.balance;

  function buildOverride(): ApprovalOverride | undefined {
    if (isConnect) return { address: acct?.address };
    if (isTx && approveCall && !signUnlimited) {
      if (allowanceError || boundedAllowance === null || previewFor !== previewKey || !prev?.ok) {
        say(allowanceError ?? 'Wait for the updated spending limit to finish its transaction check.');
        throw new Error('Spending limit has not passed its checks');
      }
      return { tx: { ...dropSiteGas(sanitizeDappTx(tx)), data: rewriteApprove(approveCall, boundedAllowance) } };
    }
    return undefined;
  }

  /*
    OUTCOME FIRST.

    The panels used to run provenance → signer → allowance → gas → WHAT MOVES,
    which put the balance diff — the one thing that decides yes or no — last,
    below the fold of a 600px popup. Every wallet worth copying leads with the
    estimated changes and puts "request from" underneath. So: what is wrong
    with this, then what it does to your money, then what would be rewritten,
    then who asked and who signs, then the raw payload.
  */
  return (
    <div class="content">
      <div class="simhead">
        {isConnect ? '[ SITE WANTS TO SEE YOU ]'
          : isSwitch ? '[ SITE WANTS TO SWITCH NETWORKS ]'
          : isTx ? '[ TRANSACTION INTENSIFIES ]'
          : isTyped ? '[ SITE WANTS A TYPED SIGNATURE ]'
          : '[ SITE WANTS A SIGNATURE ]'}
      </div>

      {isTx && (
        <div class="panel approvalchain">
          <div class="hd">NETWORK</div>
          <div class="simrow">
            <span class="dir"><ChainIcon chainId={approvalChainId} /></span>
            <span class="what">
              {CHAINS[approvalChainId]?.name ?? `Unknown chain`}
              <span class="dim"> · chain {approvalChainId}</span>
            </span>
          </div>
        </div>
      )}

      {/* ---- what is wrong with it, if anything ---- */}
      {missingSigner && (
        <div class="obey badver" style={{ fontSize: 13 }}>
          SITE DID NOT NAME A SIGNER.
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal' }}>
            RADWALLET will not guess which wallet signs.
          </span>
        </div>
      )}
      {unknownSigner && (
        <div class="obey badver" style={{ fontSize: 13 }}>
          SITE WANTS {short(signerAddress ?? undefined)} — NOT ONE OF YOUR WALLETS.
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal' }}>
            RADWALLET signs only for your own wallets connected to this site.
          </span>
        </div>
      )}
      {wrongSite && (
        <div class="obey badver" style={{ fontSize: 13 }}>
          THIS SIGNS YOU IN TO <span style={ADDR}>{signInFor}</span>. THE SITE ASKING IS <span style={ADDR}>{req.origin}</span>.
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal' }}>
            whoever holds this signature can log in there as you. REFUSE unless you know why they differ.
          </span>
        </div>
      )}
      {isTx && approveCall && (
        <div class="obey badver">
          THIS CONTRACT WANTS<br />{approveCall.amount === MAX_UINT256 ? 'UNLIMITED ALLOWANCE' : 'A VERY LARGE SPENDING LIMIT'}
        </div>
      )}
      {isTx && moreThanHeld && (
        <div class="obey badver" style={{ fontSize: 13 }}>
          THIS LIMIT IS MORE THAN YOU HOLD.
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal' }}>
            you hold {formatUnits(units!.balance!, allowanceDecimals!)}. the limit also covers tokens that you receive later.
          </span>
        </div>
      )}
      {isTx && prev && !prev.ok && prev.failure === 'node' && (
        <div class="obey badver" style={{ fontSize: 13 }}>
          NO NODE ANSWERED THE SIMULATION.
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal' }}>{prev.error} SIGN stays off until one does.</span>
          <button class="btn ghost block" style={{ marginTop: 8 }} onClick={() => setPreviewTry((n) => n + 1)}>
            TRY AGAIN
          </button>
        </div>
      )}
      {isTx && prev && !prev.ok && prev.failure !== 'node' && (
        <div class="obey badver" style={{ fontSize: 13 }}>
          SIMULATION FAILED: {prev.error}
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal' }}>it would revert. SIGN stays off: REFUSE.</span>
        </div>
      )}
      {isTx && prev?.ok && moves && !moves.ok && (
        <div class="obey badver" style={{ fontSize: 13 }}>
          THE ASSET SIMULATION FAILED{moves.reverted ? <>: <span style={ADDR}>{claimedName(moves.reverted)}</span></> : ''}.
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal' }}>
            one check passed and this one did not, so what moves is unknown. SIGN stays off until both pass.
          </span>
          <button class="btn ghost block" style={{ marginTop: 8 }} onClick={() => setPreviewTry((n) => n + 1)}>
            TRY AGAIN
          </button>
        </div>
      )}
      {isTx && movesOff && hasCalldata && (
        <div class="obey badver" style={{ fontSize: 13 }}>
          WHAT MOVES IS UNKNOWN.
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal' }}>
            no node on this network could simulate the asset changes. only the revert and gas check ran.
          </span>
        </div>
      )}
      {/* every one of them: a cap here is a place to hide the one that matters */}
      {notices.map((n) => (
        <div class="obey badver" style={{ fontSize: 13 }} key={`${n.spender}|${n.token}|${n.what}`}>
          THIS CALL LETS <span style={{ textTransform: 'none', wordBreak: 'break-all' }}>{n.spender}</span> {n.what}.
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal', wordBreak: 'break-all', textTransform: 'none' }}>
            this permission stays until you revoke it. token: {n.token}. SIGN only if you know this site and this address.
          </span>
        </div>
      ))}
      {scan.unread && (
        <div class="obey badver" style={{ fontSize: 13 }}>
          PART OF THIS CALL COULD NOT BE READ.
          <br />
          <span style={{ fontSize: 10, fontWeight: 'normal' }}>it is packed inside other calls. it can hold permissions that are not listed here.</span>
        </div>
      )}
      {typedReading?.risks.map((risk) => <TypedWarning risk={risk} contract={typed.domain?.verifyingContract} />)}
      {typedReading?.unknown && (
        <div class="note" style={{ fontSize: 12 }}>
          RADWALLET does not recognise {typedReading.risks.length ? 'all of ' : ''}this signature. it cannot tell you what it allows. read the message below.
        </div>
      )}

      {/*
        WHAT MOVES. A swap is 1518 bytes of calldata and two assets changing
        hands, and only one of those is worth reading before signing. Run
        against head state through eth_simulateV1, netted for this wallet.
      */}
      {isTx && (!prev || (!moves && !movesOff)) && (
        <div class="note center">[ SIMULATION INTENSIFIES ] — nothing signed yet</div>
      )}
      {isTx && moves && moves.ok && (
        <div class="panel">
          <div class="hd">WHAT MOVES</div>
          {moves.moves.length === 0 && (
            <div class="simrow"><span class="what dim">
              {notices.length > 0
                ? 'no ETH or token transfer happens now. the permission above is what you are signing.'
                : decodedApprove
                  ? isRevoke ? `no ETH or token transfer happens now.${revokeUnsure ? '' : ' this request takes the spending limit away.'}` : 'no ETH or token transfer happens now. this request sets the token spending limit below.'
                  : hasCalldata
                  ? 'the simulation saw no transfer or approval for this wallet. a contract can change other things that leave no record here.'
                  : 'the simulation found no ETH or token transfers for this wallet'}
            </span></div>
          )}
          {moves.moves.map((m) => (
            <div class={`simrow ${m.raw < 0n ? 'out' : 'in'}`} key={`${m.address ?? 'native'}-${m.kind}-${m.raw < 0n}`}>
              <span class="dir">{m.raw < 0n ? '− OUT' : '+ IN'}</span>
              <span class="what">
                {moveText(m)}
                {m.address && !m.verified && (
                  <span class="unverified">
                    {m.lookalike ? 'UNVERIFIED: USES THE NAME OF A KNOWN ASSET, BUT IT IS A DIFFERENT CONTRACT' : 'UNVERIFIED TOKEN'}
                    <span class="dim"> {m.address}</span>
                  </span>
                )}
              </span>
            </div>
          ))}
          <div class="note dim" style={{ fontSize: 10, marginTop: 6 }}>
            from the chain as it stands right now. it can land differently.
          </div>
        </div>
      )}
      {isTx && movesOff && !hasCalldata && (
        <div class="note dim" style={{ fontSize: 11 }}>
          could not preview asset changes on this network. the revert and gas
          check below still ran.
        </div>
      )}

      {/* the rewrite changes what moves, so it sits with it */}
      {isTx && decodedApprove && (
        <div class="panel">
          <div class="hd">{approveCall && !signUnlimited ? 'REWRITTEN BEFORE SIGNING'
            : isNftApprove ? 'NFT PERMISSION' : 'TOKEN SPENDING LIMIT'}</div>
          <div style={{ fontSize: 12 }}>
            spender <LabeledAddress address={decodedApprove.spender} /> · token{' '}
            <span class="white">{short(decodedApprove.token)}</span>
            <br />asked for: <span class="white">{isNftApprove ? `NFT #${decodedApprove.amount}` : decodedApprove.amount === MAX_UINT256 ? 'UNLIMITED' : allowanceDecimals == null
              ? `${decodedApprove.amount.toString()} base units`
              : `${formatUnits(decodedApprove.amount, allowanceDecimals)} tokens`}</span>
            {approveCall && !signUnlimited && <>
              <br />spending limit:{' '}
              <input class="field" style={{ width: 120, display: 'inline-block', margin: '4px 0', padding: '2px 6px', fontSize: 13 }}
                aria-label="Token spending limit" inputMode="decimal"
                value={rewriteAmt} disabled={working}
                onInput={(e) => setRewriteAmt((e.target as HTMLInputElement).value.trim())} /> tokens
            </>}
            {allowanceDecimals !== null && !isNftApprove && !isRevoke
              && (approveCall && !signUnlimited ? boundedAllowance !== null : decodedApprove.amount !== MAX_UINT256) && (
              <span class="dim" style={{ display: 'block', wordBreak: 'break-all' }}>
                = {(boundedAllowance ?? decodedApprove.amount).toString()} base units at {allowanceDecimals} decimals
              </span>
            )}
          </div>
          {allowanceError && <div class="note" role="status">{allowanceError}</div>}
          {units?.nodes === 1 && (allowanceDecimals !== null || isNftApprove) && !isRevoke && (
            <div class="note">{isNftApprove
              ? 'only one node says that this is an NFT, because no other node on your list can answer. if it is wrong, the number is an amount of tokens.'
              : "only one node gave this token's decimals, because no other node on your list can answer. a wrong answer makes the limit wrong."}</div>
          )}
          {(approveCall || unitsUnknown) && <label class="row" style={{ marginTop: 6 }}>
            <input type="checkbox" checked={signUnlimited} disabled={working}
              onChange={(e) => setSignUnlimited((e.target as HTMLInputElement).checked)} />
            <span class="dim">{decodedApprove.amount === MAX_UINT256
              ? 'allow unlimited spending of this token'
              : unitsUnknown ? 'sign the raw number the site asked for. I do not know how many tokens that is.'
                : "use the site's requested spending limit"}</span>
          </label>}
          <div class="note">{isNftApprove
            ? 'This lets the address move that NFT until you revoke it or the NFT moves.'
            : decodedApprove.amount === MAX_UINT256
            ? 'Unlimited approval lets the approved address spend your current and future token balance until you revoke its allowance.'
            : decodedApprove.amount === 0n
              ? revokeUnsure
                ? 'Your nodes did not say for certain what this contract is. For a token, this takes the spending limit away. For an NFT collection, it lets the address move NFT #0.'
                : 'This revokes the existing spending allowance for this address.'
              : 'This replaces the existing allowance for this address. The approved amount can be spent from your current or future token balance.'}</div>
        </div>
      )}

      {/* ---- who asked, and who would sign ---- */}
      {isTx && typeof tx.to === 'string' && tx.to && (
        <div class="panel">
          <div class="hd">TRANSACTION DESTINATION</div>
          <LabeledAddress address={tx.to} />
          <QuickAddAddress key={tx.to.toLowerCase()} address={tx.to} disabled={working} />
        </div>
      )}
      <div class="panel">
        <div class="hd">WHO IS ASKING</div>
        <div class="white" style={{ fontSize: 13, wordBreak: 'break-all' }}>{req.origin}</div>
      </div>

      {isSwitch && (
        <div class="panel">
          <div class="hd">NETWORK CHANGE</div>
          <div class="simrow">
            <span class="what">{CHAINS[approvalChainId]?.name ?? `chain ${approvalChainId}`}</span>
            <span class="dir">→ {CHAINS[switchChainId]?.name ?? `chain ${switchChainId}`}</span>
          </div>
          <div class="note dim" style={{ fontSize: 10, marginTop: 6 }}>
            this switches the wallet's network, for every connected site too. it signs nothing.
          </div>
        </div>
      )}

      {needsSigner && signer && (
        <div class="panel">
          <div class="hd">SIGNING AS</div>
          <div class="simrow">
            <span class="what">
              {signer.label}
              {/* "wallet 1" of WHICH seed — the label repeats across groups */}
              {(groups.value.length > 1 || signer.kind === 'imported') && (
                <span class="dim"> · {signer.groupLabel}</span>
              )}
            </span>
            <span class="dir">{short(signer.address)}</span>
          </div>
        </div>
      )}


      {isConnect && (
        <div class="panel">
          <div class="hd">WHAT THEY GET</div>
          <div style={{ fontSize: 12 }}>
            your address <span class="white">{acct?.address}</span> and the ability to ask for
            signatures (each one prompts again). The site can look up this address's public
            balances and activity. Your keys and other wallet addresses are not shared.
          </div>
        </div>
      )}

      {isMsg && (
        <div class="panel">
          <div class="hd">MESSAGE (decoded locally)</div>
          <div class="white" style={{ fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
            {hexToUtf8(rawMsg)}
          </div>
        </div>
      )}

      {isTyped && (
        <div class="panel">
          <div class="hd">TYPED DATA (EIP-712, decoded locally)</div>
          <div style={{ fontSize: 11 }}>
            <div>domain: <span class="white">{visible(typed.domain?.name ?? '?')} {visible(typed.domain?.version ?? '')}</span></div>
            <div>network: <span class="white">{typed.domain?.chainId !== undefined
              ? `${chainName(Number(typed.domain.chainId))} (chain ${String(typed.domain.chainId)})`
              : 'not named in this request'}</span></div>
            <div style={{ wordBreak: 'break-all' }}>contract: <span class="white">{typed.domain?.verifyingContract ?? 'not named in this request'}</span></div>
            {typed.domain?.salt !== undefined && (
              <div style={{ wordBreak: 'break-all' }}>salt: <span class="white">{typed.domain.salt}</span></div>
            )}
            <div>type: <span class="white">{visible(typed.primaryType ?? '?')}</span></div>
            <pre class="white" style={{ fontSize: 10, whiteSpace: 'pre-wrap', wordBreak: 'break-all', marginTop: 6, maxHeight: 160, overflow: 'auto' }}>
              {visible(JSON.stringify(typed.message ?? req.params?.[1], null, 1))}
            </pre>
          </div>
        </div>
      )}

      {/* the cost and the revert check — detail, under the decision */}
      {isTx && prev && prev.ok && (
        <div class="panel">
          <div class="hd">TRANSACTION PREVIEW</div>
          {prev.out.map((o) => (
            <div class="simrow out"><span class="dir">− OUT</span><span class="what">{o.amount} {o.asset}</span></div>
          ))}
          {prev.in_.map((i) => (
            <div class="simrow in"><span class="dir">→</span><span class="what">{i.asset}</span></div>
          ))}
          <div class="simrow"><span class="dir">EST. GAS</span><span class="what">{prev.gasEth} {CHAINS[approvalChainId]?.nativeSymbol ?? 'ETH'}</span></div>
          <MaxFee preview={prev} chainId={approvalChainId} />
          <div class="note">{DEMO ? 'Demo preview. No RPC request was made.'
            : 'Checked on your own RPC pool. Results may change before confirmation.'}</div>
        </div>
      )}

      {isTx && previewTx && <TransactionDetails tx={previewTx} chainId={approvalChainId} />}

      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button class="btn danger" style={{ flex: 1 }} disabled={working} onClick={() => resolve(true)}>
          REFUSE
        </button>
        <button
          class="btn"
          style={{ flex: 1 }}
          disabled={
            working || !settled
            || (isConnect && !acct)
            || (needsSigner && (!signer || missingSigner || unknownSigner))
            || (isTx && (!prev || !prev.ok))
            || (isTx && (previewFor !== previewKey || Boolean(allowanceError)))
            || (isTx && (moves ? !moves.ok : !movesOff))
          }
          onClick={() => {
            try {
              const ov = buildOverride();
              resolve(false, ov);
            } catch { /* bad amount, stay open */ }
          }}
        >
          {isConnect ? 'CONNECT'
            : isSwitch ? 'SWITCH'
            : working ? '[ WORKING ]'
            : (approveCall && !signUnlimited ? 'SIGN REWRITTEN' : 'SIGN IT')}
        </button>
      </div>
      <div class="note center" style={{ marginTop: 8 }}>
        REFUSE is always as big as the other button. that is policy.
      </div>
      <FooterRing />
    </div>
  );
}
