/**
 * Collectibles — every NFT you hold, across every scanned chain.
 *
 * They used to be listed on HOME as well, mixed into the token rows — a row
 * you cannot compare with the row above it, in a list sorted by value that a
 * collection has none of. Here they are their own kind of thing, and HOME
 * carries one line pointing at them.
 */
import { nfts, openNft, CHAINS, refresh, nftError, openTokenList } from '../state.js';
import { CHAIN_IDS } from '@radwallet/core';
import { ChainIcon, IconBtn } from '../bits.js';
import './asset-details.css';

export function Nfts() {
  const all = nfts.value;
  const total = all.reduce((n, x) => n + x.count, 0);
  // The tracked collection can be on an owner-added chain, which does not
  // belong to the standing privacy sweep. List every registered chain that
  // actually returned a holding instead of filtering it back out here.
  const chains = CHAIN_IDS.filter((id) => all.some((n) => n.chainId === id));

  return (
    <div class="content collections">
      <div class="collections-head">
        <h1 class="simhead">NFTs{all.length > 0 && ` · ${total}`}</h1>
        {all.length > 0 && <IconBtn glyph="↻" tip="Rescan NFTs" onClick={() => void refresh()} />}
      </div>

      {all.length === 0 && nftError.value && (
        <div class="panel">
          <div class="hd">SCAN FAILED</div>
          <div class="note">
            {nftError.value} — holdings unknown. Check endpoints in SETTINGS → NETWORKS.
          </div>
          <button class="btn ghost block" onClick={() => void refresh()}>TRY AGAIN</button>
        </div>
      )}

      {all.length === 0 && !nftError.value && (
        <div class="panel">
          <div class="hd">NO MATCHES</div>
          <div class="note">
            We scan bundled and added collections. For more, enable an indexer in SETTINGS → PRIVACY.
          </div>
          <button class="btn ghost block" onClick={openTokenList}>
            + ADD BY ADDRESS
          </button>
        </div>
      )}

      {chains.map((id) => (
        <div class="chainblock" key={id}>
          <div class="chainhead">
            <ChainIcon chainId={id} />
            <span class="cname">{CHAINS[id].name}</span>
            {chains.length > 1 && <span class="ccount">
              {all.filter((n) => n.chainId === id).reduce((t, x) => t + x.count, 0)} held
            </span>}
          </div>
          {all.filter((n) => n.chainId === id).map((n) => (
            <button class="nftrow" key={n.address} onClick={() => (openNft.value = n)}>
              <span class="nftwho">
                <span class="nftname">{n.name}</span>
                <span class="nftids">
                  {n.tokenIds.length
                    ? `#${n.tokenIds.slice(0, 3).join(' #')}${n.count > n.tokenIds.length ? ` +${n.count - n.tokenIds.length}` : ''}`
                    : 'IDs unavailable'}
                </span>
              </span>
              <span class="amt">{n.count} ›</span>
            </button>
          ))}
        </div>
      ))}

      {all.length > 0 && (
        <div class="center manage">
          <button class="act" onClick={openTokenList}>+ ADD BY ADDRESS</button>
        </div>
      )}
    </div>
  );
}
