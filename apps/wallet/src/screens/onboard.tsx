import { useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import {
  screen, createWallet, importWallet, importKeyAsWallet, unlock, DEMO, sayError,
  bioSealed, bioReady, unlockWithBiometrics, bootFailed, confirmBackup, revealPhrase, groups, vaultBlob, type ShownSeed,
} from '../state.js';
import { NewSeedCheck } from './backup-check.js';
import { LOGO } from '../assets.js';
import { useScreenGuard } from '../bits.js';
import { FooterRing } from '../bits.js';
import { VaultFile } from './vault-file.js';

const MIN_VAULT_PASSWORD_CHARS = 16;
const PASSWORD_HINT = `${MIN_VAULT_PASSWORD_CHARS}+ characters. Use a password manager secret or a long passphrase.`;
const RISK_ACKNOWLEDGEMENT =
  'I understand RADWALLET is alpha software. No independent audit has been done. '
  + 'A bug can lose funds. I will only keep amounts I can afford to lose.';

/**
 * Every page renders this until it knows whether a vault exists. CSS keeps it
 * blank for the first quarter second, so a fast boot shows no flash of text;
 * a slow one (an approval window waiting on a background worker the browser
 * put to sleep) gets the pending line, then the reason.
 */
export function Loading() {
  if (bootFailed.value) {
    return (
      <div class="content">
        <div class="simhead bootfail">[ WALLET DID NOT LOAD ]</div>
        <div class="note center">
          could not read this browser's wallet storage. nothing was changed.
        </div>
        <div class="note center">{bootFailed.value}</div>
        <div style={{ padding: '14px 20px 0' }}>
          <button class="btn block" onClick={() => location.reload()}>TRY AGAIN</button>
        </div>
      </div>
    );
  }
  return (
    <div class="content booting" role="status">
      <div class="simhead">[ LOADING INTENSIFIES ]<span class="bootcursor" aria-hidden="true">█</span></div>
      <div class="note center bootslow">
        still loading. this can take a few seconds.
      </div>
    </div>
  );
}

/**
 * The risk acknowledgement on WELCOME. A user of the zip or the PWA never sees
 * the README, so the alpha status has to land here. It lives for the page, not
 * in storage: WELCOME renders only while no vault is stored (boot and
 * dropToUnlock pick UNLOCK whenever one is, and nothing deletes a stored
 * vault), so the box gates every first wallet and never shows again. It sits
 * outside the component so `← back` from CREATE or IMPORT does not ask twice.
 */
const riskAcknowledged = signal(false);

export function Welcome() {
  const ack = riskAcknowledged.value;
  return (
    <div class="content">
      <img class="boot-logo" src={LOGO} alt="radbro head" />
      <h2 class="serif">RADWALLET</h2>
      <div class="center dim" style={{ fontSize: 12 }}>Open-source EVM wallet</div>
      <div class="creed">
        <b>No signup. No tracking.</b><br />
        Your keys stay on this device.
      </div>
      <hr class="hr-rainbow" />
      <div style={{ padding: '0 20px' }}>
        <label class="row riskack">
          <input
            type="checkbox" checked={ack}
            onChange={(e) => (riskAcknowledged.value = (e.target as HTMLInputElement).checked)} />
          <span>{RISK_ACKNOWLEDGEMENT}</span>
        </label>
        <button class="btn block" style={{ marginBottom: 10 }} disabled={!ack}
          onClick={() => (screen.value = 'create')}>
          MAKE A NEW WALLET
        </button>
        <button class="btn block ghost" disabled={!ack} onClick={() => (screen.value = 'import')}>
          I ALREADY HAVE ONE
        </button>
        <VaultFile restore disabled={!ack} />
      </div>
      <div class="counterline">
        0% RADWALLET swap fee. Network and protocol fees apply.<br />
        BIP-39 seed generated locally. Never transmitted.
        {DEMO && <><br />DEMO MODE: chain data is canned, key generation is real</>}
      </div>
      <FooterRing />
    </div>
  );
}

/**
 * The twelve words, shown once, with the written-backup confirmation. Used by
 * CREATE (first sight) and by BACKUP (a wallet whose backup was never
 * confirmed, because the window closed before the box was ticked).
 */
function SeedView({ seed }: { seed: ShownSeed }) {
  const [ack, setAck] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const current = groups.value.find(g => g.kind === 'seed')?.members[0];
  // A second window can replace a group while the paper copy is being checked.
  // Never attribute the displayed words to the new first group.
  if (seed.salt !== vaultBlob.value?.salt || current?.address !== seed.wallet.address ||
      current.groupId !== seed.wallet.groupId) return (
    <div class="content">
      <p role="alert">Wallet changed. Reopen the wallet to check the current backup.</p>
      <button class="btn block" onClick={() => location.reload()}>REOPEN</button>
    </div>
  );
  if (checking) return (
    <div class="content">
      <NewSeedCheck seed={seed.phrase} wallet={seed.wallet} onCancel={() => setChecking(false)}
        onSuccess={() => { setChecking(false); setChecked(true); }} />
    </div>
  );
  return (
    <div class="content">
      {checked ? <p class="grn" role="status">3 words matched. Check the full phrase in Wallets → Backups.</p> : <>
        <div class="simhead">[ SEED PHRASE INTENSIFIES ]</div>
        <div class="note center">
          write these 12 words down on paper. anyone with them IS you.
        </div>
        <div class="seedbox">
          {seed.phrase.split(' ').map((w, i) => (
            <span key={i}>
              <b>{i + 1}</b> {w}{' '}
            </span>
          ))}
        </div>
        <div class="obey" style={{ fontSize: 14 }}>
          NO SERVER HAS A COPY. THAT IS THE FEATURE.
        </div>
        <label class="row">
          <input type="checkbox" checked={ack} onChange={(e) => setAck((e.target as HTMLInputElement).checked)} />
          <span>I wrote it down. On paper. Like a rad bro.</span>
        </label>
        <button class="btn block" disabled={!ack} onClick={() => setChecking(true)}>CHECK 3 WORDS</button>
        <p class="note center">Unverified. You can check later in Wallets → Backups.</p>
      </>}
      <button class={`btn block${checked ? '' : ' ghost'}`} disabled={!ack} onClick={() => { void confirmBackup().catch(sayError); }}>
        ENTER THE WEBRING
      </button>
      <FooterRing />
    </div>
  );
}

export function Create() {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [seed, setSeed] = useState<ShownSeed | null>(null);
  // the twelve words are the wallet. no screenshot, no screen recorder, and no
  // thumbnail of them in the app switcher
  useScreenGuard(seed !== null);

  if (seed) return <SeedView seed={seed} />;

  return (
    <div class="content">
      <h2 class="serif">New Wallet</h2>
      <div class="note center">Your password encrypts this vault on your device.</div>
      {/*
        A real <form>, because a password manager cannot see anything else.
        Firefox captures on form submission (and Chrome on the same signal), so
        the fields the wallet had before — loose inputs in a screen that never
        submits and never navigates — were invisible to it. Verified in real
        Firefox: the save-login prompt fires for a moz-extension:// page with a
        form, and never fires without one.
        The browser still ASKS before it stores anything, which is the consent
        gate; our job is only to stop hiding the question.
      */}
      <form class="pwform" onSubmit={async (e) => {
        e.preventDefault();
        if (pw.length < MIN_VAULT_PASSWORD_CHARS || pw !== pw2) return;
        try { setSeed(await createWallet(pw)); setPw(''); setPw2(''); } catch (err) { sayError(err); }
      }}>
        <input
          class="field" type="password" name="password" autocomplete="new-password"
          placeholder="password"
          value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
        <input
          class="field" type="password" name="password-confirm" autocomplete="new-password"
          placeholder="password again"
          value={pw2} onInput={(e) => setPw2((e.target as HTMLInputElement).value)} />
        <button class="btn block" type="submit" disabled={pw.length < MIN_VAULT_PASSWORD_CHARS || pw !== pw2}>
          GENERATE SEED
        </button>
      </form>
      {pw.length > 0 && pw.length < MIN_VAULT_PASSWORD_CHARS && <div class="note center">{PASSWORD_HINT}</div>}
      {pw2.length > 0 && pw !== pw2 && <div class="note center" style={{ color: '#ff2a2a' }}>passwords do not match</div>}
      <div class="center" style={{ marginTop: 10 }}>
        <button class="redlink" onClick={() => (screen.value = 'welcome')}>← back</button>
      </div>
      <FooterRing />
    </div>
  );
}

/**
 * A wallet was made here but its seed phrase was never confirmed: the window
 * closed first (a popup closes as soon as it loses focus, which is what happens
 * while someone looks for a pen). The words are not kept anywhere readable, so
 * they are revealed again with the password, and the wallet opens only after
 * the written-backup box is ticked.
 */
export function Backup() {
  const [pw, setPw] = useState('');
  const [seed, setSeed] = useState<ShownSeed | null>(null);
  useScreenGuard(true);
  const group = groups.value.find((g) => g.kind === 'seed');
  if (seed) return <SeedView seed={seed} />;
  return (
    <div class="content">
      <h2 class="serif">Back Up First</h2>
      <div class="note center">
        this wallet was made, but its seed phrase was never confirmed. enter the password to see
        the words again. the wallet opens after you have written them down.
      </div>
      <form class="pwform" onSubmit={async (e) => {
        e.preventDefault();
        const salt = vaultBlob.value?.salt;
        const wallet = group?.members[0];
        if (!group || !wallet || !salt || pw.length === 0) return;
        try {
          const phrase = await revealPhrase(group.id, pw);
          setSeed({ phrase, wallet, salt });
          setPw('');
        } catch (err) { sayError(err); }
      }}>
        <input
          class="field" type="password" name="password" autocomplete="current-password"
          placeholder="password" value={pw}
          onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
        <button class="btn block" type="submit" disabled={!group || pw.length === 0}>
          SHOW SEED PHRASE
        </button>
      </form>
      <FooterRing />
    </div>
  );
}

export function Import() {
  const [pw, setPw] = useState('');
  const [words, setWords] = useState('');
  const [mode, setMode] = useState<'seed' | 'key'>('seed');
  const isSeed = mode === 'seed';
  function selectMode(next: typeof mode) {
    if (next === mode) return;
    setWords('');
    setMode(next);
  }
  // typing a seed phrase or a private key INTO the phone puts the same secret
  // on the same screen — a recorder does not care which direction it moved
  useScreenGuard(true);
  const ready = isSeed ? words.trim().split(/\s+/).length >= 12 : words.trim().length >= 64;
  return (
    <div class="content">
      <h2 class="serif">Import</h2>
      <div class="acctring" style={{ marginBottom: 4 }}>
        <button class={`redlink${isSeed ? ' on' : ''}`} aria-pressed={isSeed} onClick={() => selectMode('seed')}>seed phrase</button>
        {' | '}
        <button class={`redlink${isSeed ? '' : ' on'}`} aria-pressed={!isSeed} onClick={() => selectMode('key')}>private key</button>
      </div>
      <div class="note center">
        {isSeed
          ? '12 or 24 BIP-39 words. Never transmitted.'
          : 'One wallet. No stealth address. Back up the key. No seed phrase can restore it.'}
      </div>
      <label for="import-secret" style={{ marginTop: 10 }}>{isSeed ? 'Seed phrase' : 'Private key'}</label>
      {/* A new field clears Undo. Use autoCorrect so Preact sets the attribute.
          Firefox treats "off" as true on the lowercase DOM property. */}
      <textarea key={mode} id="import-secret" class="field" placeholder={isSeed ? 'seed phrase…' : '0x…'}
        spellcheck={false} autocomplete="off" autoCorrect="off" autocapitalize="off"
        value={words} onInput={(e) => setWords((e.target as HTMLTextAreaElement).value)} />
      <form class="pwform" onSubmit={async (e) => {
        e.preventDefault();
        if (pw.length < MIN_VAULT_PASSWORD_CHARS || !ready) return;
        try {
          if (isSeed) await importWallet(words, pw);
          else await importKeyAsWallet(words, pw);
        } catch (err) { sayError(err); }
      }}>
        <input
          class="field" type="password" name="password" autocomplete="new-password"
          placeholder="new local password"
          value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
        <button class="btn block" type="submit" disabled={pw.length < MIN_VAULT_PASSWORD_CHARS || !ready}>
          IMPORT
        </button>
      </form>
      {pw.length > 0 && pw.length < MIN_VAULT_PASSWORD_CHARS && <div class="note center">{PASSWORD_HINT}</div>}
      <div class="center" style={{ marginTop: 10 }}>
        <button class="redlink" onClick={() => (screen.value = 'welcome')}>← back</button>
      </div>
      <FooterRing />
    </div>
  );
}

export function Unlock() {
  const [pw, setPw] = useState('');
  const bio = bioSealed.value && bioReady.value.available;
  return (
    <div class="content">
      <img class="boot-logo" src={LOGO} alt="" />
      <h2 class="serif">Locked</h2>
      <div class="note center">Your vault is locked on this device.</div>
      {/* submitting a form is also what makes Enter work without a keydown
          handler of our own — the browser has always done that part */}
      <form class="pwform" onSubmit={async (e) => {
        e.preventDefault();
        // sayError says 'wrong password' only for a wrong password: a vault
        // from a newer RADWALLET must not read as a lost wallet
        try { await unlock(pw); } catch (err) { sayError(err); }
      }}>
        <input
          class="field" type="password" name="password" autocomplete="current-password"
          placeholder="password" value={pw}
          onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
        <button class="btn block" type="submit">UNLOCK</button>
      </form>
      {/* the password stays the way in — a phone that will not read your finger
          today (wet hands, a cracked reader) is not a phone that locked you out */}
      {bio && (
        <button
          class="btn block ghost bio"
          onClick={() => { void unlockWithBiometrics().catch(sayError); }}
        >UNLOCK WITH BIOMETRICS</button>
      )}
      <FooterRing />
    </div>
  );
}
