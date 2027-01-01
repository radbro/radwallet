/** The same list serves Home and Collectibles. Only the chosen RPC checks a pasted contract. */
import { useRef, useState } from 'preact/hooks';
import {
  closeSheet, addContract, say, chainId, customTokens, customCollections,
  screen, viewChain, removeAssetTarget, refresh,
} from '../state.js';
import { CHAINS, CHAIN_IDS } from '@radwallet/core';
import { ChoicePicker, networkChoices } from '../choice-picker.js';
import { IconBtn, useModalDialog } from '../bits.js';
import { hiddenAssets, removeAsset, showAsset, type AssetItem } from '../asset-list.js';

function ContractLabel({ item }: { item: AssetItem }) {
  const { chainId: id, name, address } = item;
  return (
    <span class="asset-label">
      <bdi class="white">{name}</bdi> · {CHAINS[id]?.name ?? id}
      {address && <span class="asset-contract">{address}</span>}
    </span>
  );
}

export function TokenListSheet() {
  const box = useRef<HTMLDivElement>(null);
  const [addr, setAddr] = useState('');
  // A pasted contract must never switch the chain used for signing.
  const [target, setTarget] = useState(screen.value === 'home' ? viewChain.value ?? chainId.value : chainId.value);
  const [removing, setRemoving] = useState(removeAssetTarget.value);
  const [working, setWorking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  useModalDialog(box, closeSheet);

  const added: AssetItem[] = CHAIN_IDS.flatMap((id) => [
    ...(customTokens.value[id] ?? []).map(t => ({ chainId: id, name: t.symbol, address: t.address })),
    ...(customCollections.value[id] ?? []).map(c => ({
      chainId: id, name: c.name, address: c.address, collection: true,
    })),
  ]);
  const hidden = Object.values(hiddenAssets.value).filter(item => CHAIN_IDS.includes(item.chainId));

  async function save(action: () => Promise<string>) {
    if (working) return;
    setWorking(true);
    setFailed(null);
    try {
      const message = await action();
      // A late read must not close an unrelated sheet opened after this one.
      if (!box.current) return;
      say(message);
      closeSheet();
      if (removing && screen.value === 'home') {
        requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.lbmanage')?.focus({ preventScroll: true }));
      }
    } catch (e) {
      setFailed((e as Error).message.split('\n')[0]);
    } finally {
      setWorking(false);
    }
  }

  const tracked = removing && added.some(item => item.chainId === removing.chainId
    && item.address?.toLowerCase() === removing.address?.toLowerCase() && !!item.collection === !!removing.collection);

  function confirmRemoval() {
    if (!removing) return;
    void save(async () => {
      const untracked = await removeAsset(removing);
      if (untracked) void refresh();
      return untracked ? 'Removed from tracked contracts.' : 'Hidden on Home.';
    });
  }

  return (
    <div class={`drawer${removing ? ' asset-confirm' : ''}`} onMouseDown={(e) => {
      if (e.target === e.currentTarget) closeSheet();
    }}>
      <div
        class="drawerbox" ref={box} role="dialog" aria-modal="true"
        aria-label={removing ? 'remove asset' : 'token list'} tabIndex={-1}
      >
        <div class="drawerhead">
          <h2 class="simhead">{removing ? '[ REMOVE ASSET ]' : '[ ADD ASSET ]'}</h2>
          <button class="x" title="close (esc)" onClick={closeSheet}>[X]</button>
        </div>

        <div class="drawerbody">
          {failed && <div role="alert" class="note red">{failed}</div>}
          {removing ? (
            <div class="asset-question">
              <strong>Remove this {removing.collection ? 'collection' : 'asset'} for all wallets on this device?</strong>
              <ContractLabel item={removing} />
              <p>Your funds and history stay intact.</p>
              <p class="note">{removing.collection
                ? 'Tracking stops. Automatic discovery may still show this collection.'
                : tracked
                  ? 'Tracking stops. Home hides this asset. Totals may change. Restore via ADD ASSET.'
                  : 'Hidden on Home. Still in totals. Restore via ADD ASSET.'}</p>
            </div>
          ) : (
            <>
              <ChoicePicker className="asset-network" title="NETWORKS" label={CHAINS[target]?.name ?? 'network'}
                choices={networkChoices(CHAIN_IDS)} value={String(target)} disabled={working}
                onChange={(id) => { setTarget(Number(id)); setFailed(null); }} />
              <label>
                <span class="testhead">CONTRACT ADDRESS</span>
                <input
                  class="field" placeholder="0x…" value={addr} disabled={working}
                  autoCapitalize="off" spellcheck={false}
                  onInput={(e) => { setAddr(e.currentTarget.value); setFailed(null); }}
                />
              </label>
              <div class="note">
                Checks ERC-20 and ERC-721 balances on {CHAINS[target]?.name} at refresh.
                Verify safety and authenticity yourself.
              </div>
              {hidden.length > 0 && (
                <>
                  <div class="testhead">HIDDEN ON HOME</div>
                  {hidden.map(item => (
                    <div class="asset-entry" key={`${item.chainId}-${item.address}`}>
                      <ContractLabel item={item} />
                      <button class="btn ghost" disabled={working}
                        onClick={() => void save(async () => {
                          if (item.tracked && item.address) return addContract(item.chainId, item.address);
                          await showAsset(item);
                          return 'Visible on Home when held.';
                        })}>{item.tracked ? 'RE-ADD' : 'RESTORE'}</button>
                    </div>
                  ))}
                  {hidden.some(item => item.tracked) && (
                    <div class="note">RE-ADD checks the contract and resumes tracking.</div>
                  )}
                </>
              )}
              {added.length > 0 && (
                <>
                  <div class="testhead">TRACKED</div>
                  {added.map(item => (
                    <div class="asset-entry" key={`${item.chainId}-${item.address}`}>
                      <ContractLabel item={item} />
                      <IconBtn glyph="⊖" tip="remove from list" disabled={working}
                        label={`Remove ${item.name} on ${CHAINS[item.chainId]?.name ?? item.chainId} · ${item.address}`}
                        onClick={() => {
                          setFailed(null);
                          setRemoving(item);
                          requestAnimationFrame(() => box.current?.querySelector<HTMLButtonElement>('[data-autofocus]')?.focus());
                        }} />
                    </div>
                  ))}
                </>
              )}
            </>
          )}
        </div>

        <div class="drawerfoot">
          {removing ? (
            <div class="asset-decisions">
              <button class="btn ghost" data-autofocus disabled={working}
                onClick={() => removeAssetTarget.value ? closeSheet() : setRemoving(null)}>CANCEL</button>
              <button class="btn danger" disabled={working} onClick={confirmRemoval}>REMOVE</button>
            </div>
          ) : (
            <button class="btn block" disabled={working || addr.trim().length < 42}
              onClick={() => void save(() => addContract(target, addr.trim()))}>
              {working ? '[ CHECKING ]' : 'ADD IT'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
