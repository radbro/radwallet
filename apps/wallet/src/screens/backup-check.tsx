import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { type BackupAttempt, type BackupTarget, updateBackupChecks, wordPositions, wordsMatch } from '../backup-check.js';
import { useScreenGuard } from '../bits.js';
import { session } from '../session.js';
import { seedLengths, vaultBlob } from '../state.js';
import type { WalletAccount } from '@radwallet/core';

interface CheckProps {
  target: BackupTarget;
  wordCount?: number;
  /** Only for the just-created wallet, while the written-backup gate is open. */
  newSeed?: string;
  onCancel: () => void;
  onChecked: (matched: boolean) => void;
}

/** Never keep user-entered backup material in component state, form history or diagnostics. */
function Check({ target, wordCount, newSeed, onCancel, onChecked }: CheckProps) {
  const [positions] = useState(() => wordCount ? wordPositions(wordCount) : null);
  const [salt] = useState(() => vaultBlob.value?.salt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const checking = useRef(false);
  const live = useRef(true);
  // Create and Backup already guard the screen for the whole onboarding flow.
  useScreenGuard(!newSeed);

  useLayoutEffect(() => {
    const node = box.current!;
    const clear = () => { node.querySelectorAll('input').forEach(field => { field.value = ''; }); };
    node.querySelector('input')?.focus();
    window.addEventListener('pagehide', clear);
    return () => {
      live.current = false;
      clear();
      window.removeEventListener('pagehide', clear);
    };
  }, []);

  async function check() {
    if (!box.current || checking.current) return;
    if (!salt || vaultBlob.value?.salt !== salt) { setError('Wallet changed. Reopen Backups.'); return; }
    const fields = [...box.current.querySelectorAll('input')];
    const missing = fields.find(field => !field.value);
    if (missing) { missing.focus(); setError('Fill in each field.'); return; }
    checking.current = true;
    setBusy(true);
    setError('');
    try {
      const answers = fields.map(field => field.value);
      fields.forEach(field => { field.value = ''; });
      const password = newSeed ? '' : answers.pop()!;
      const attempt: BackupAttempt = positions ? { positions, words: answers } : { full: answers[0] };
      const matched = newSeed
        ? wordsMatch(newSeed, attempt)
        : await session.verifyBackup(salt, target, password, attempt);
      if (!live.current || vaultBlob.value?.salt !== salt) return;
      await updateBackupChecks(salt, [target], matched ? (positions ? 'sample' : 'full') : undefined);
      if (!live.current) return;
      if (!matched) setError('No match. Check your written backup and try again.');
      onChecked(matched);
    } catch {
      if (live.current) setError(newSeed ? 'Could not save the check.' : 'Could not check this backup. Check your password and try again.');
    } finally {
      checking.current = false;
      if (live.current) setBusy(false);
    }
  }

  const labels = positions ? positions.map(i => 'Word ' + (i + 1)) :
    [target.kind === 'hd' ? 'Full seed phrase' : 'Private key'];
  if (!newSeed) labels.push('Vault password');
  return (
    <div class="panel backup-check" ref={box}>
      <div class="hd">CHECK BACKUP</div>
      <div class="note">Use your written copy. This check works offline. Never share these details.</div>
      {labels.map((label, i) => (
        <label key={label}>{label}
          <input class="field" type="password" disabled={busy} autocomplete="off" autoCorrect="off"
            autocapitalize="off" spellcheck={false} maxLength={i === labels.length - 1 && !newSeed ? undefined : positions ? 20 : 512}
            onKeyDown={e => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              if (i === labels.length - 1) void check();
              else box.current?.querySelectorAll('input')[i + 1].focus();
            }} />
        </label>
      ))}
      {error && <p class="note red" role="alert">{error}</p>}
      <div class="btnrow">
        <button class="btn ghost" onClick={onCancel}>{newSeed ? 'BACK' : 'CANCEL'}</button>
        <button class="btn" disabled={busy} onClick={() => void check()}>{busy ? 'CHECKING…' : 'VERIFY'}</button>
      </div>
    </div>
  );
}

export function NewSeedCheck({ seed, wallet, onCancel, onSuccess }: {
  seed: string; wallet: WalletAccount; onCancel: () => void; onSuccess: () => void;
}) {
  return <Check target={{ kind: 'hd', address: wallet.address }} newSeed={seed}
    wordCount={seed.split(' ').length} onCancel={onCancel} onChecked={ok => { if (ok) onSuccess(); }} />;
}

export function BackupCheck({ wallet, armed, setArmed, refresh }: {
  wallet: WalletAccount; armed: string | null; setArmed: (arm: string | null) => void; refresh: () => void;
}) {
  const id = 'check:' + wallet.kind + ':' + wallet.address;
  const sample = armed === id;
  const count = seedLengths.value[wallet.groupId];
  if (sample || armed === id + ':full') {
    return <Check key={armed} target={{ kind: wallet.kind, address: wallet.address }}
      wordCount={sample ? count : undefined} onCancel={() => setArmed(null)}
      onChecked={ok => { refresh(); if (ok) setArmed(null); }} />;
  }
  return (
    <div class="btnrow">
      {wallet.kind === 'hd' && [12, 15, 18, 21, 24].includes(count) &&
        <button class="btn ghost" onClick={() => setArmed(id)}>CHECK 3 WORDS</button>}
      <button class="btn ghost" onClick={() => setArmed(id + ':full')}>
        {wallet.kind === 'hd' ? 'CHECK FULL PHRASE' : 'CHECK KEY'}
      </button>
    </div>
  );
}
