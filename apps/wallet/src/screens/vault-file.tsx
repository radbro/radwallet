import { useEffect, useRef, useState } from 'preact/hooks';
import { approveMode } from '../state.js';
import { vaultFile, vaultFilesAvailable } from '../session.js';
import { VAULT_FILE_LIMIT } from '../session-vault-file.js';
import { requestPersistence, VAULT_EXISTS } from '../storage.js';

function download(text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'radwallet-vault.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function VaultFile({ restore = false, disabled = false }: { restore?: boolean; disabled?: boolean }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const password = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => { if (disabled) setArmed(false); }, [disabled]);
  if (approveMode || !vaultFilesAvailable()) return null;

  async function submit() {
    const field = password.current;
    if (disabled || busy || !field?.value) return;
    const pw = field.value;
    field.value = '';
    setBusy(true);
    setError('');
    try {
      if (restore) {
        const file = picker.current?.files?.[0];
        if (!file || !file.size || file.size > VAULT_FILE_LIMIT) {
          setError('Select a wallet backup up to 1 MiB.');
          return;
        }
        const text = await file.text();
        if (!field.isConnected) return;
        const result = await vaultFile({ t: 'sess.restoreVaultFile', file: text, password: pw });
        if (!result?.restored) throw new Error();
        await requestPersistence();
        // Reboot into the normal locked flow. Do not unlock or open a dapp.
        location.reload();
      } else {
        const result = await vaultFile({ t: 'sess.exportVaultFile', password: pw });
        if (!result?.file) throw new Error();
        if (!field.isConnected) return;
        download(result.file);
        setArmed(false);
      }
    } catch (e) {
      // Never surface raw driver or parser errors that may include input.
      setError(e instanceof Error && e.message === VAULT_EXISTS
        ? 'Wallet data already exists. Use a clean profile. Nothing was replaced.'
        : restore ? 'Restore failed. Check your file and password. Keep your backup.'
          : 'Export failed. Check your password and saved wallet.');
    } finally {
      setBusy(false);
    }
  }

  if (!armed || disabled) return (
    <button class="btn block ghost" disabled={disabled} style={{ marginTop: 10 }}
      onClick={() => { setError(''); setArmed(true); }}>
      {restore ? 'RESTORE VAULT FILE' : 'EXPORT VAULT FILE'}
    </button>
  );
  return (
    <form class="panel" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <div class="hd">ENCRYPTED VAULT</div>
      <div class="note">Includes all seed groups, wallets, imported keys and labels. Excludes site permissions, history and settings.</div>
      <div class="note">{restore
        ? 'Use a clean profile. Unlock with the original password after restore.'
        : 'This file uses your existing wallet password. Anyone with both can spend your funds. Store them separately.'}</div>
      <div class="note">Keep your seed and private key backups.</div>
      {restore && <input class="field" type="file" accept=".json" aria-label="Encrypted vault file"
        ref={picker} required disabled={busy} style={{ maxWidth: '100%' }} />}
      <input class="field" type="password" autocomplete="off" required ref={password} disabled={busy}
        aria-label="Vault file password" placeholder={restore ? 'original wallet password' : 'wallet password'} />
      {error && <div class="note red" role="alert">{error}</div>}
      <div class="btnrow">
        <button class="btn" type="button" disabled={busy} onClick={() => setArmed(false)}>CANCEL</button>
        <button class="btn" type="submit" disabled={busy}>{busy ? 'CHECKING…' : restore ? 'RESTORE' : 'DOWNLOAD'}</button>
      </div>
    </form>
  );
}
