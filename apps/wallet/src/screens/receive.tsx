/**
 * RECEIVE, as a sheet: the address to give out, and nothing else.
 *
 * It used to carry the stealth SCAN and SWEEP as well, which is a different
 * job wearing the same heading — scanning for payments and sweeping them home
 * is an inbox, not a step in handing someone your address. That half lives on
 * ACTIVITY now, where the money that arrives already goes.
 */
import { useMemo, useRef } from 'preact/hooks';
import qrcode from 'qrcode-generator';
import { screen, account, chainId, CHAINS, stealthMeta, closeSheet } from '../state.js';
import { useModalDialog } from '../bits.js';
import { copyPublicAddress } from '../copy-public-address.js';
import './receive.css';

/** QR rendered locally as an SVG — no image service, obviously. */
function qrSvg(text: string): string {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let rects = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) rects += `<rect x="${c}" y="${r}" width="1" height="1"/>`;
    }
  }
  return `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><g fill="#000">${rects}</g></svg>`,
  )}`;
}

export function ReceiveSheet() {
  const acct = account.value;
  const box = useRef<HTMLDivElement>(null);
  const qr = useMemo(() => (acct ? qrSvg(acct.address) : ''), [acct?.address]);
  useModalDialog(box, closeSheet);

  if (!acct) return null;
  const network = CHAINS[chainId.value];
  const stealth = stealthMeta.value;

  return (
    <div class="drawer" onMouseDown={(e) => {
      if ((e.target as HTMLElement).classList.contains('drawer')) closeSheet();
    }}>
      <div
        class="drawerbox receive-sheet" ref={box} role="dialog" aria-modal="true"
        aria-label="receive" tabIndex={-1}
      >
        <div class="drawerhead">
          <div class="receive-wallet">
            <h2 class="simhead">RECEIVE<span class="receive-dot"> · </span><span class="receive-name">{acct.label.toUpperCase()}</span></h2>
            <div class="count">{acct.groupLabel}</div>
          </div>
          <button class="x" title="close (esc)" aria-label="Close receive" onClick={closeSheet}>[X]</button>
        </div>

        <div class="drawerbody">
          <section class="receive-standard center" aria-label="Standard wallet address">
            <div class="receive-network">
              Active network · <strong>{network.name}</strong>{network.testnet && ' · TESTNET'}
            </div>
            <img class="qr" src={qr} width={150} height={150} alt={`QR code for ${acct.address}`} />
            <div class="addr">{acct.address}</div>
            <button class="btn block" onClick={() => void copyPublicAddress(acct.address, 'wallet')}>
              <span aria-hidden="true">⧉ </span>COPY ADDRESS
            </button>
            <div class="note">
              QR has only the address. Confirm the network with the sender.
            </div>
          </section>

          <section class="panel" aria-label="Stealth receive on Ethereum">
            <div class="hd">STEALTH RECEIVE · ETHEREUM</div>
            {stealth ? (
              <>
                <div class="note">
                  ETH only. One stealth address per seed group.
                  The sender needs an ERC-5564 wallet and sees a new address per payment.
                  Transactions stay public.
                </div>
                <div class="addr">{stealth}</div>
                <button class="btn ghost block" onClick={() => void copyPublicAddress(stealth, 'stealth')}>
                  <span aria-hidden="true">⧉ </span>COPY STEALTH ADDRESS
                </button>
                <button class="act block center" onClick={() => { closeSheet(); screen.value = 'activity'; }}>
                  CHECK FOR PAYMENTS
                </button>
              </>
            ) : (
              <div class="note">
                {acct.kind === 'imported'
                  ? 'No stealth address because this wallet uses an imported private key. Switch to a seed wallet.'
                  : 'No stealth address for this seed group.'}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
