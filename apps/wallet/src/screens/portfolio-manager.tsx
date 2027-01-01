import { useRef, useState } from 'preact/hooks';
import { portfolioAddress } from '@radwallet/core';
import { IconBtn, useModalDialog } from '../bits.js';
import { accounts, portfolioWallets } from '../state.js';
import {
  ALL_WALLETS, deletePortfolio, portfolioSettings, removeWallets, savePortfolio, saveWatch,
  selectPortfolio, updateSelection, type NamedPortfolio, type PortfolioWallet, type Watch,
} from '../portfolio-settings.js';

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

export function CheckRow({ label, title, detail, checked, mixed, onChange }: {
  label: string; title: string; detail?: string; checked: boolean; mixed?: boolean; onChange: () => void;
}) {
  return <label class="portfolio-check">
    <input type="checkbox" aria-label={label} checked={checked}
      ref={(node) => { if (node) node.indeterminate = !!mixed; }} onChange={onChange} />
    <span><b>{title}</b>{detail && <small>{detail}</small>}</span>
  </label>;
}

export function matchingWallets(wallets: PortfolioWallet[], query: string) {
  return wallets.filter((a) => `${a.groupLabel} ${a.label} ${a.address} ${a.labels.join(' ')}`.toLowerCase().includes(query));
}

export function SelectionActions({ count, searching, select }: {
  count: number; searching: boolean; select: (all: boolean) => void;
}) {
  return <div class="portfolio-filter-actions">
    <button disabled={!count} onClick={() => select(true)}>{searching ? `Select ${count}` : 'Select all'}</button>
    <button disabled={!count} onClick={() => select(false)}>{searching ? `Clear ${count}` : 'Clear selection'}</button>
  </div>;
}

export function WalletChecks({ wallets, included, toggle }: {
  wallets: PortfolioWallet[]; included: (id: string) => boolean; toggle: (ids: string[]) => void;
}) {
  const groups = new Map<string, PortfolioWallet[]>();
  for (const wallet of wallets) {
    if (!groups.has(wallet.groupId)) groups.set(wallet.groupId, []);
    groups.get(wallet.groupId)!.push(wallet);
  }
  return <>{[...groups].map(([id, group]) => {
    const title = group[0].groupLabel;
    const ids = group.map((a) => a.address.toLowerCase());
    const count = ids.filter(included).length;
    return <section class="portfolio-filter-group" key={id}>
      <CheckRow label={`Include ${title}`} title={title}
        detail={`${count}/${ids.length} wallet${ids.length === 1 ? '' : 's'}${id === 'imported' ? ' · imported keys' : ''}`}
        checked={count === ids.length} mixed={count > 0 && count < ids.length} onChange={() => toggle(ids)} />
      <div class="portfolio-filter-members">{group.map((a) => <CheckRow key={a.address}
        label={`Include wallet ${a.label} ${short(a.address)}`} title={a.label} detail={short(a.address)}
        checked={included(a.address.toLowerCase())} onChange={() => toggle([a.address.toLowerCase()])} />)}</div>
    </section>;
  })}</>;
}

type Editor = { kind: 'portfolio'; item?: NamedPortfolio } | { kind: 'watch'; item?: Watch };

export function PortfolioManager({ onClose }: { onClose: () => void }) {
  const [editor, edit] = useState<Editor | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  useModalDialog(dialog, onClose);
  const { portfolios, selected, watches } = portfolioSettings.value;
  const title = !editor ? 'Portfolios' : editor.kind === 'portfolio'
    ? editor.item ? 'Edit portfolio' : 'New portfolio'
    : editor.item ? 'Edit watch' : 'Track wallet';
  const save = async (action: Promise<void>) => {
    setBusy(true);
    try { await action; onClose(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <div class="drawer portfolio-filters portfolio-manager" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div class="drawerbox" ref={dialog} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
      <div class="drawerhead"><h2 class="simhead">{title}</h2>
        <button class="x" aria-label="Close manager" onClick={onClose}>[X]</button>
      </div>
      {editor ? <EditorForm editor={editor} cancel={() => { edit(null); setError(''); }} save={save} busy={busy} />
        : <div class="drawerbody">
          {[{ name: '', members: portfolioWallets.value }, ...portfolios].map((row) =>
            <div class="portfolio-choice" key={row.name}>
              <button class="portfolio-open" aria-pressed={row.name === selected} disabled={busy}
                onClick={() => save(selectPortfolio(row.name))}>
                <b>{row.name || ALL_WALLETS}{row.name === selected && <span aria-hidden="true"> ✓</span>}</b>
                <small>{row.members.length} wallet{row.members.length === 1 ? '' : 's'}</small>
              </button>
              {row.name && <IconBtn glyph="✎" tip="Edit portfolio" label={`Edit ${row.name}`}
                onClick={() => edit({ kind: 'portfolio', item: portfolios.find((p) => p.name === row.name) })} />}
            </div>)}
          <button class="btn ghost block" onClick={() => edit({ kind: 'portfolio' })}>+ New portfolio</button>
          <h3>Watch only</h3>
          <p class="note">No signing access.</p>
          {watches.map((watch) => <div class="portfolio-choice" key={watch.address}>
            <button class="portfolio-open portfolio-watch" aria-label={`Edit watch ${watch.label || short(watch.address)}`}
              title="Edit watch" onClick={() => edit({ kind: 'watch', item: watch })}>
              <span><b>{watch.label || short(watch.address)}</b><small>{watch.address}</small></span>
              <span aria-hidden="true">✎</span>
            </button>
          </div>)}
          <button class="btn ghost block" onClick={() => edit({ kind: 'watch' })}>+ Track wallet</button>
        </div>}
      {error && <p class="portfolio-warning" role="alert">{error}</p>}
    </div>
  </div>;
}

function EditorForm({ editor, cancel, save, busy }: {
  editor: Editor; cancel: () => void; save: (action: Promise<void>) => void; busy: boolean;
}) {
  const { selected } = portfolioSettings.value;
  const [name, setName] = useState(editor.kind === 'portfolio' ? editor.item?.name ?? '' : editor.item?.label ?? '');
  const [members, setMembers] = useState(editor.kind === 'portfolio' ? editor.item?.members ?? [] : []);
  const [input, setInput] = useState(editor.kind === 'watch' ? editor.item?.address ?? '' : '');
  const [add, setAdd] = useState(true);
  const [search, setSearch] = useState('');
  const [confirm, setConfirm] = useState(false);
  const address = portfolioAddress(input);
  const owned = accounts.value.some((a) => a.address.toLowerCase() === address?.toLowerCase());
  const query = search.trim().toLowerCase();
  const matches = matchingWallets(portfolioWallets.value, query);
  const toggle = (ids: string[], include = !ids.every((id) => members.includes(id))) => {
    setMembers(updateSelection(members, ids, include));
  };
  const submit = () => {
    if (editor.kind === 'portfolio') {
      save(savePortfolio(editor.item?.name ?? '', name, members));
    } else {
      save(saveWatch(input, name, accounts.value, !!editor.item, !editor.item && add ? selected : ''));
    }
  };
  const remove = () => {
    if (editor.kind === 'portfolio' && editor.item) save(deletePortfolio(editor.item.name));
    if (editor.kind === 'watch' && editor.item) save(removeWallets([editor.item.address], accounts.value));
  };
  const nameField = <label>{editor.kind === 'portfolio' ? 'Portfolio name' : 'Label (optional)'}
    <input class="field" maxLength={48} value={name} autoComplete="off" onInput={(e) => setName(e.currentTarget.value)} />
  </label>;
  return <>
    <div class="drawerbody" key="editor">
      {editor.kind === 'portfolio' ? <>
        {nameField}
        <input class="field search" aria-label="Search wallets" placeholder="Search wallets" value={search}
          onInput={(e) => setSearch(e.currentTarget.value)} />
        <SelectionActions count={matches.length} searching={!!query}
          select={(all) => toggle(matches.map((a) => a.address.toLowerCase()), all)} />
        {query && !matches.length && <p class="empty note">No matches.</p>}
        <WalletChecks wallets={matches}
          included={(id) => members.includes(id)} toggle={toggle} />
      </> : <>
        {!editor.item && <>
          <p class="note">Never enter a private key or seed phrase.</p>
          <label>EVM address or public key
            <textarea class="field" rows={2} value={input} autoComplete="off" spellcheck={false}
              onInput={(e) => setInput(e.currentTarget.value)} />
          </label>
          <p class="note">Use hex. Both public key formats work.</p>
        </>}
        {address && <p class="portfolio-address">{address}</p>}
        {nameField}
        {!editor.item && selected && <CheckRow label={`Add to ${selected}`} title={`Add to ${selected}`}
          checked={add} onChange={() => setAdd(!add)} />}
        <p class="note">This device saves the address and label. RPC nodes see the address.</p>
      </>}
      {editor.item && <button class="redlink" onClick={() => setConfirm(true)}>
        {editor.kind === 'portfolio' ? 'Delete portfolio' : 'Stop tracking'}
      </button>}
    </div>
    <div class="drawerfoot">
      {confirm ? <>
        <p class="note">{editor.kind === 'portfolio' ? 'Delete this portfolio? All wallets will stay tracked.'
          : owned ? 'Remove this watch? Your wallet will stay in its portfolios.'
          : 'Remove this watch from all portfolios?'}</p>
        <div class="btnrow"><button class="btn ghost" onClick={() => setConfirm(false)}>Cancel</button>
          <button class="btn danger" disabled={busy} onClick={remove}>Confirm</button></div>
      </> : <>
        {editor.kind === 'portfolio' && <div class="portfolio-filter-summary">{members.length} selected</div>}
        <div class="btnrow"><button class="btn ghost" onClick={cancel}>Cancel</button>
          <button class="btn" disabled={busy} onClick={submit}>{editor.kind === 'watch' && !editor.item ? 'Track wallet' : 'Save'}</button></div>
      </>}
    </div>
  </>;
}
