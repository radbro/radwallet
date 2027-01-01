import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { CHAINS, CHAIN_IDS, portraitArtwork } from '@radwallet/core';
import { account, accounts, chainId, DEMO, endpointForChain, say } from './state.js';
import { torOn } from './tor.js';
import { ChoicePicker, networkChoices } from './choice-picker.js';
import { defaultPortrait, portraitTokenUri, savedPortrait, savePortrait } from './portrait-data.js';
import './wallet-portrait.css';

type DefaultPicture = ReturnType<typeof defaultPortrait>;

function Picture({ image, fallback }: { image: string | null; fallback: DefaultPicture }) {
  if (image) return <img src={image} alt="" />;
  const { tile, index } = fallback;
  return <span class="portrait-tile" aria-hidden="true" style={{
    backgroundPosition: `${(tile % 8) * 100 / 7}% ${Math.floor(tile / 8) * 100 / 14}%`,
  }}>
    {index >= 24 && <span class="portrait-number">{index + 1}</span>}
  </span>;
}

// Decode as an image only. Keep a small, flat copy. Discard the source,
// any embedded metadata, and the original URL (which can contain secrets).
async function thumbnail(blob: Blob) {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 112;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#000';
    context.fillRect(0, 0, 112, 112);
    const scale = 112 / Math.max(image.naturalWidth, image.naturalHeight);
    const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
    context.drawImage(image, (112 - w) / 2, (112 - h) / 2, w, h);
    return canvas.toDataURL('image/jpeg', 0.9);
  } finally {
    URL.revokeObjectURL(url);
  }
}

interface EditorProps {
  address: string;
  label: string;
  fallback: DefaultPicture;
  saved: string | null;
  dismiss: () => void;
  onSaved: (image: string | null) => void;
}

function PortraitEditor({ address, label, fallback, saved, dismiss, onSaved }: EditorProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [type, setType] = useState<'image' | 'metadata'>('image');
  const [url, setUrl] = useState('');
  const [network, setNetwork] = useState(chainId.value);
  const [contract, setContract] = useState('');
  const [token, setToken] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (error) dialog.current?.querySelector('[role="alert"]')?.scrollIntoView({ block: 'nearest' });
  }, [error]);
  const [busy, setBusy] = useState<'preview' | 'save' | null>(null);

  useLayoutEffect(() => {
    const box = dialog.current!;
    box.showModal();
    return () => { pending.current?.abort(); box.close(); };
  }, []);

  function invalidate() {
    pending.current?.abort();
    setPreview(null);
    setBusy(null);
    setError('');
  }

  // Media hosts cannot be enumerated for the wallet's proxy rule.
  useLayoutEffect(() => { if (torOn.value) invalidate(); }, [torOn.value]);

  async function load() {
    if (busy || DEMO || torOn.value) return;
    const controller = pending.current = new AbortController();
    const { signal } = controller;
    setBusy('preview');
    setError('');
    const timeout = window.setTimeout(() => {
      controller.abort();
      setBusy(null);
      setError('Preview timed out. Try again.');
    }, 20000);
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
    try {
      let source = url.trim();
      if (type === 'metadata') {
        try {
          source = await portraitTokenUri(endpointForChain(network), network, contract, token, signal);
        } catch (e) {
          if (!signal.aborted) setError(e instanceof Error ? e.message : 'Could not read this NFT.');
          return;
        }
      } else if (!/^(https|ipfs):\/\//i.test(source)) {
        setError('Enter a public HTTPS or IPFS image URL.');
        return;
      }
      if (signal.aborted || torOn.value) return;
      const blob = await portraitArtwork(source, type, { allowed: true }, signal);
      if (!blob) throw new Error();
      const next = await thumbnail(blob);
      if (!signal.aborted) {
        setPreview(next);
        dialog.current?.querySelector('.portrait-body')?.scrollTo(0, 0);
      }
    } catch {
      if (!signal.aborted) setError('Cannot load this image. Try a direct HTTPS or IPFS link under 8 MB that allows cross-origin reads.');
    } finally {
      clearTimeout(timeout);
      if (!signal.aborted) setBusy(null);
    }
  }

  async function save(image: string | null) {
    if (busy || account.value?.address !== address) return;
    setBusy('save');
    try {
      await savePortrait(address, image);
      if (dialog.current && account.value?.address === address) {
        onSaved(image);
        say(image ? 'portrait saved on this device' : 'default portrait restored');
      }
    } catch {
      setError('Could not save the portrait on this device.');
      setBusy(null);
    }
  }

  return (
    <dialog ref={dialog} class="choicebox portrait-editor" aria-label="Wallet portrait"
      onCancel={dismiss} onClick={e => { if (e.target === e.currentTarget) dismiss(); }}>
      <div class="drawerhead">
        <h2 class="simhead">[ PORTRAIT ]</h2>
        <button type="button" class="x" aria-label="Close portrait editor" onClick={dismiss}>[X]</button>
      </div>
      <div class="portrait-body">
        <div class="portrait-summary">
          <div class="portrait-view"><Picture image={preview || saved} fallback={fallback} /></div>
          <div>
            <strong class="white">{label}</strong>
            <div>{preview ? 'Preview' : saved ? 'Custom portrait' : fallback.name}</div>
            <div class="note">{address.slice(0, 6)}…{address.slice(-4)}</div>
          </div>
        </div>
        <div class="portrait-options">
          {(['image', 'metadata'] as const).map(mode =>
            <button type="button" class="btn ghost" aria-pressed={type === mode}
              disabled={busy === 'save'} onClick={() => {
                if (mode !== type) { invalidate(); setType(mode); }
              }}>{mode === 'image' ? 'IMAGE URL' : 'NFT'}</button>)}
        </div>
        <div class="note portrait-note">
          {DEMO ? 'Preview is offline in demo mode.' : torOn.value ? 'Portrait previews are off while Tor is on.' : <>
            {type === 'metadata' && <>{CHAINS[network]?.name} RPC sees the contract and ID. </>}
            Preview sends your IP and URL to media hosts or gateways. Only the thumbnail is saved locally.
          </>}
        </div>
        {type === 'image'
          ? <label>
            <input class="field" aria-label="Image URL" type="url" value={url} autoComplete="off" spellcheck={false}
              placeholder="https:// or ipfs://" disabled={busy === 'save'}
              onInput={e => { invalidate(); setUrl(e.currentTarget.value); }} />
          </label>
          : <>
            <ChoicePicker label="NFT network" title="NFT NETWORK" value={String(network)}
              choices={networkChoices(CHAIN_IDS)} disabled={busy === 'save'}
              onChange={id => { invalidate(); setNetwork(Number(id)); }} />
            <label>Collection contract
              <input class="field" value={contract} autoComplete="off" spellcheck={false}
                placeholder="0x…" disabled={busy === 'save'}
                onInput={e => { invalidate(); setContract(e.currentTarget.value); }} />
            </label>
            <label>Token ID
              <input class="field" inputMode="numeric" value={token} placeholder="e.g. 777"
                disabled={busy === 'save'} onInput={e => { invalidate(); setToken(e.currentTarget.value); }} />
            </label>
          </>}
        {error && <div role="alert" class="portrait-error">{error}</div>}
      </div>
      <div class="portrait-actions">
        {saved && <button class="btn ghost" disabled={!!busy} onClick={() => void save(null)}>RESET</button>}
        <button class="btn" disabled={!!busy || DEMO || torOn.value || (type === 'image' ? !url.trim() : !contract.trim() || !token.trim())}
          onClick={() => void (preview ? save(preview) : load())}>
          {busy === 'preview' ? 'LOADING…' : busy === 'save' ? 'SAVING…' : preview ? 'SAVE PORTRAIT' : 'PREVIEW'}
        </button>
      </div>
    </dialog>
  );
}

export function WalletPortrait() {
  const wallet = account.value;
  return wallet && <PortraitButton key={wallet.address} address={wallet.address}
    label={wallet.label} fallback={defaultPortrait(wallet, accounts.value)} />;
}

function PortraitButton({ address, label, fallback }: Pick<EditorProps, 'address' | 'label' | 'fallback'>) {
  const [image, setImage] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let live = true;
    const read = () => { void savedPortrait(address).then(src => { if (live) setImage(src); }).catch(() => {}); };
    read();
    window.addEventListener('focus', read);
    return () => { live = false; window.removeEventListener('focus', read); };
  }, [address]);

  function close() {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  return <>
    <button ref={trigger} type="button" class="wallet-portrait" onClick={() => setOpen(true)}
      title="Change wallet portrait" aria-label="Change wallet portrait" aria-haspopup="dialog" aria-expanded={open}>
      <Picture image={image} fallback={fallback} />
      <span class="portrait-edit" aria-hidden="true">✎</span>
    </button>
    {open && <PortraitEditor address={address} label={label} fallback={fallback} saved={image}
      dismiss={close} onSaved={next => { setImage(next); close(); }} />}
  </>;
}
