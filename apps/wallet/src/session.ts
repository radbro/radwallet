/**
 * The session keyring boundary.
 *
 * Extension: decrypted keys live ONLY in the background service worker. UI
 * pages (popup, approval windows) never see any mnemonic or private key — they
 * send signing requests over intra-extension messages and get back
 * signatures/hashes. An opaque browser-session envelope lets a replacement
 * worker resume until auto-lock; plaintext key material never enters the UI or
 * storage.session. Unlock once; the background auto-locks after a timer.
 *
 * PWA / demo: no background exists, so LocalSession keeps the unlocked
 * secret in page memory with the same interface and the same auto-lock.
 *
 * The session also owns the vault KEY (see core/vault.ts). Anything that
 * mutates the vault — adding a wallet, renaming one, editing labels — happens
 * behind this boundary, which also writes the vault. The page is told what
 * changed and never writes a vault itself. The password itself never lives anywhere but the unlock call.
 */
import {
  type VaultSecret,
  type WalletAccount,
  type AccountMeta,
  type DappTxRequest,
  type KnownToken,
  type VaultBlob,
  type VaultKey,
  openVault,
  openVaultWithKey,
  currentIndex,
  currentGroup,
  newVaultKey,
  resealVault,
  normalizeSecret,
  normalizeMnemonic,
  validateMnemonic,
  listAccounts,
  allLabels,
  accountAt,
  seedOf,
  privateKeyAt,
  mnemonicOfGroup,
  addHdAccount,
  addSeedGroup,
  addImportedKey,
  editAccount,
  renameGroup,
  removeSeedGroup,
  removeImported,
  sendDappTxDetailed,
  BroadcastUnsure,
  deriveStealthKeys,
  sweepStealth,
  type StealthSweepPlan,
  scanStealthRange,
  findStealthPayments,
  chainClient,
  withFailover,
  type StealthKeys,
  type StealthPayment,
  announceStealthPlan as coreAnnounceStealthPlan,
  confirmStealthAnnouncement as coreConfirmStealthAnnouncement,
  transferStealthPlan as coreTransferStealthPlan,
  validateStealthSendPlan,
  type SentTx,
  type StealthSendPlan,
} from '@radwallet/core';
import { toHex } from 'viem';
import { ext, IS_EXTENSION, call as extCall, onWalletSession } from './ext.js';
import {
  backend, kv, openStoredVault, readVault, sealedVaultOnDisk, withVaultLock, writeVault, VAULT_EXISTS,
} from './storage.js';
import { runVaultFile, type VaultFileRequest } from './session-vault-file.js';
import { wordsMatch, type BackupAttempt, type BackupTarget } from './backup-check.js';
import { rememberSent } from './sent.js';
import { withWindowLock } from './shared.js';

export interface SessionStatus {
  locked: boolean;
  accounts: WalletAccount[];
  /** ERC-5564 stealth meta-address per seed group; loose keys have none */
  stealthMetas: Record<string, string>;
  /** Counts let the UI request any position without requesting the phrase. */
  seedLengths?: Record<string, number>;
  /** every label in use, for the wallet picker's filter row */
  labels: string[];
}

/** a status plus the re-sealed vault, already on disk */
export interface SessionWrite {
  status: SessionStatus;
  vault: VaultBlob;
}

/** what a brand-new vault is built around: exactly one of these */
export type VaultInit = { mnemonic: string } | { privateKey: string };

/** JSON-safe on the wire, and the only place a fresh secret is shaped */
export function secretFrom(init: VaultInit): VaultSecret {
  if ('mnemonic' in init) {
    // The session is the boundary key material crosses, so the phrase is
    // checked here too, not only on the screen that collected it.
    const phrase = normalizeMnemonic(init.mnemonic);
    if (!validateMnemonic(phrase)) throw new Error('that is not a valid seed phrase, bro');
    return normalizeSecret({ mnemonic: phrase, accountCount: 1 });
  }
  return addImportedKey({ seeds: [], imported: [] }, init.privateKey);
}

/** bigint-free stealth payment shape, safe to cross the message boundary */
export interface StealthPaymentWire {
  stealthAddress: `0x${string}`;
  ephemeralPubKey: `0x${string}`;
  blockNumber: string;
}

/** one scanned stretch; block numbers are decimal strings */
export interface StealthScanWire {
  payments: StealthPaymentWire[];
  read: Array<[string, string]>;
  failed: Array<{ from: string; to: string; error: string }>;
}

export interface SendTxOptions {
  /** the ACTIVITY row, which the background writes even if the popup that asked has closed */
  record?: { kind: 'send' | 'swap'; to?: string; replacement?: 'speed-up' | 'cancel' };
  trackOnSuccess?: Array<KnownToken & { recipient?: `0x${string}` }>;
}

interface DappTxWire {
  from?: `0x${string}`;
  to?: `0x${string}`;
  value?: `0x${string}`;
  data?: `0x${string}`;
  gas?: `0x${string}`;
  nonce?: number;
  maxFeePerGas?: `0x${string}`;
  maxPriorityFeePerGas?: `0x${string}`;
  gasSeen?: `0x${string}`;
  feeSeen?: `0x${string}`;
}

export interface StealthSendPlanWire {
  chainId: 1;
  from?: `0x${string}`;
  stealthAddress: `0x${string}`;
  ephemeralPubKey: `0x${string}`;
  viewTag: number;
  valueWei: string;
  transfer: DappTxWire;
  announce: DappTxWire;
  transferGas: string;
  announceGas: string;
  gasPriceWei: string;
  totalMaxWei: string;
}

export type StoredStealthSendStatus = 'prepared' | 'announce_sent' | 'transfer_failed' | 'transfer_sent';

export interface StoredStealthSend {
  id: string;
  from: `0x${string}`;
  amountEth: string;
  createdAt: number;
  status: StoredStealthSendStatus;
  plan: StealthSendPlanWire;
  announceHash?: `0x${string}`;
  /** an announcement that a node gave no clear answer about. It is sent again, byte for byte. */
  announceDoubt?: `0x${string}`;
  transferHash?: `0x${string}`;
  transferError?: string;
}

export interface WalletSession {
  status(): Promise<SessionStatus>;
  unlock(vault: VaultBlob, password: string, autoLockMin: number): Promise<SessionStatus>;
  /** seal a brand-new vault around one seed phrase or one private key */
  create(init: VaultInit, password: string, autoLockMin: number): Promise<SessionWrite>;
  lock(): Promise<void>;
  /** Restart the unlocked session's timer with a newly saved interval. */
  setAutoLock(minutes: number): Promise<void>;
  /** reveal the next BIP-44 account inside one seed group */
  addAccount(groupId: string, address?: string): Promise<SessionWrite>;
  /** add another seed phrase as its own group */
  addSeed(mnemonic: string, nick?: string): Promise<SessionWrite>;
  /** import a raw private key as a loose key */
  importKey(privateKey: string, nick?: string): Promise<SessionWrite>;
  /*
    `address` names the wallet (or one wallet of the group) that the window was
    showing. The session finds it again by that, because the index or group id
    may have moved since the window last read the list.
  */
  /** nickname and/or labels for one account */
  editAccount(index: number, patch: AccountMeta, address?: string): Promise<SessionWrite>;
  renameGroup(groupId: string, nick: string, address?: string): Promise<SessionWrite>;
  /** forget a whole seed group (never the last one) */
  forgetGroup(groupId: string, address?: string): Promise<SessionWrite>;
  /** forget one loose key */
  forgetAccount(index: number, address?: string): Promise<SessionWrite>;
  /**
   * REVEAL A SECRET — the private key behind one wallet, or a seed group's
   * phrase. Both take the password and the sealed vault, and both open THAT
   * rather than reading the unlocked session: a reveal is the one thing that
   * must never ride on a session someone else left unlocked, and a wrong
   * password has to fail as a wrong password rather than as a permission.
   */
  revealKey(vault: VaultBlob, password: string, index: number, address?: string): Promise<`0x${string}`>;
  revealPhrase(vault: VaultBlob, password: string, groupId: string, address?: string): Promise<string>;
  verifyBackup(salt: string, target: BackupTarget, password: string, attempt: BackupAttempt): Promise<boolean>;
  signMessage(index: number, message: string): Promise<`0x${string}`>;
  signTypedData(index: number, typedJson: string): Promise<`0x${string}`>;
  sendTx(
    index: number,
    endpoint: string,
    chainId: number,
    tx: DappTxRequest,
    options?: SendTxOptions,
  ): Promise<`0x${string}`>;
  /** read ONE stretch of announcements; the screen walks the chain */
  scanStealth(index: number, endpoints: string[], from: string, to: string): Promise<StealthScanWire>;
  /** the payments announced in one transaction */
  findStealth(index: number, endpoints: string[], hash: `0x${string}`): Promise<StealthPaymentWire[]>;
  /** signs exactly the plan that was shown (planStealthSweep) */
  sweepStealth(index: number, endpoint: string, plan: StealthSweepPlan):
    Promise<`0x${string}`>;
  announceStealthPlan(index: number, endpoint: string, plan: StealthSendPlanWire): Promise<`0x${string}`>;
  confirmStealthAnnouncement(
    endpoints: string[], announceHash: `0x${string}`, plan: StealthSendPlanWire,
  ): Promise<void>;
  transferStealthPlan(
    index: number, endpoints: string[], plan: StealthSendPlanWire, announceHash: `0x${string}`,
  ): Promise<`0x${string}`>;
  /**
   * Connect, switch or disconnect a site from inside the wallet. Returns the
   * new connection map. PWA builds have no tabs to notify, so LocalSession
   * refuses rather than pretending.
   */
  setConnection(origin: string, addresses: string[]): Promise<Record<string, string[]>>;
  /** fires in LocalSession when the auto-lock deadline passes */
  onAutoLock?: () => void;
  /** another window changed the vault: these are the wallets now */
  onChanged?: (status: SessionStatus) => void;
  /** another window locked the wallet */
  onLockedElsewhere?: () => void;
}

const isExtension = IS_EXTENSION;

/** tabs of the web app tell each other about locks and vault changes here */
function openTabChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    return new BroadcastChannel('radwallet:session');
  } catch {
    return null;
  }
}

export function checkedAutoLockMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 240) {
    throw new Error('auto-lock must be a whole number from 1 to 240 minutes');
  }
  return value;
}

/** shared by both session implementations so status shape can never diverge */
export function statusOf(secret: VaultSecret | null): SessionStatus {
  if (!secret) return { locked: true, accounts: [], stealthMetas: {}, labels: [] };
  const metas: Record<string, string> = {};
  const seedLengths: Record<string, number> = {};
  for (const seed of secret.seeds) {
    metas[seed.id] = deriveStealthKeys(seed.mnemonic).metaAddress;
    seedLengths[seed.id] = seed.mnemonic.split(' ').length;
  }
  return { locked: false, accounts: listAccounts(secret), stealthMetas: metas, seedLengths, labels: allLabels(secret) };
}

/** Always require a fresh password. The page receives only a match result. */
export async function verifyStoredBackup(
  salt: string, target: BackupTarget, password: string, attempt: BackupAttempt,
): Promise<boolean> {
  const blob = await sealedVaultOnDisk();
  if (blob.salt !== salt) throw new Error('Wallet changed. Reopen Backups.');
  const secret = normalizeSecret(await openVault<VaultSecret>(blob, password));
  const wallet = listAccounts(secret).find(a => a.kind === target.kind &&
    a.address.toLowerCase() === target.address.toLowerCase());
  if (!wallet) throw new Error('Wallet changed. Reopen Backups.');
  if (wallet.kind === 'imported') {
    return 'full' in attempt && '0x' + attempt.full.trim().toLowerCase().replace(/^0x/, '') ===
      privateKeyAt(secret, wallet.index).toLowerCase();
  }
  const phrase = mnemonicOfGroup(secret, wallet.groupId);
  if (!phrase || wallet.hdIndex !== 0 || !validateMnemonic(phrase)) {
    throw new Error('This phrase cannot be checked. Keep the original backup.');
  }
  return wordsMatch(phrase, attempt);
}

// ---------------------------------------------------------------- local ----
type TabNews = { type: 'locked' } | { type: 'vault-changed' };

export class LocalSession implements WalletSession {
  private secret: VaultSecret | null = null;
  private vaultKey: VaultKey | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lockMin = 15;
  /** wall-clock end of the session: a timer sleeps when the computer does */
  private expiresAt = 0;
  /** moves on every lock and unlock, so a slow write cannot revive a session */
  private generation = 0;
  /** moves on every lock, even one that finds nothing open (see LOCKED_WHILE_OPENING) */
  private locks = 0;
  private readonly tabs: BroadcastChannel | null;
  onAutoLock?: () => void;
  onChanged?: (status: SessionStatus) => void;
  onLockedElsewhere?: () => void;

  constructor() {
    this.tabs = openTabChannel();
    if (this.tabs) {
      this.tabs.onmessage = (e: MessageEvent<TabNews>) => { void this.hear(e.data); };
      // node only: an open channel would keep a test run alive
      (this.tabs as unknown as { unref?: () => void }).unref?.();
    }
  }

  private tell(news: TabNews): void {
    try { this.tabs?.postMessage(news); } catch { /* the disk is still right; only the news is lost */ }
  }

  /** another tab locked the wallet, or changed the vault under this one */
  private async hear(news: TabNews | undefined): Promise<void> {
    if (!this.secret) {
      // this tab may be deriving its key right now
      if (news?.type === 'locked') this.locks += 1;
      return;
    }
    if (news?.type === 'locked') {
      this.drop();
      this.onLockedElsewhere?.();
    } else if (news?.type === 'vault-changed') {
      const generation = this.generation;
      try {
        const now = await this.readDisk();
        if (generation !== this.generation) return;
        this.secret = now;
        this.onChanged?.(statusOf(now));
      } catch { /* the next edit reads the disk itself and says what is wrong */ }
    }
  }

  private drop(): void {
    this.generation += 1;
    this.locks += 1;
    this.secret = null;
    this.vaultKey = null;
    this.expiresAt = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private expire(): void {
    if (!this.secret || Date.now() < this.expiresAt) return;
    this.drop();
    this.onAutoLock?.();
  }

  private arm(minutes: number): void {
    this.lockMin = minutes;
    this.expiresAt = Date.now() + minutes * 60_000;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.expire(), minutes * 60_000 + 5);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  /** what the vault on disk holds now, read with the key this session keeps */
  private async readDisk(): Promise<VaultSecret> {
    if (!this.vaultKey) throw new Error('locked');
    return normalizeSecret(await openVaultWithKey<VaultSecret>(await sealedVaultOnDisk(), this.vaultKey));
  }

  async status(): Promise<SessionStatus> {
    this.expire();
    return statusOf(this.secret);
  }

  unlock(_vault: VaultBlob, password: string, autoLockMin: number): Promise<SessionStatus> {
    const minutes = checkedAutoLockMinutes(autoLockMin);
    // the vault on disk, not the page's copy (see sealedVaultOnDisk), and with
    // no edit from another tab landing between the read and the session
    const { locks } = this;
    return withVaultLock(async () => {
      const opened = await openStoredVault(password);
      if (locks !== this.locks) throw new Error(LOCKED_WHILE_OPENING);
      this.generation += 1;
      this.secret = opened.secret;
      this.vaultKey = opened.vaultKey;
      this.arm(minutes);
      return statusOf(this.secret);
    });
  }

  create(init: VaultInit, password: string, autoLockMin: number): Promise<SessionWrite> {
    const minutes = checkedAutoLockMinutes(autoLockMin);
    const { locks } = this;
    return withVaultLock(async () => {
      // a second tab left on the welcome screen must not replace a vault made since
      if ((await readVault()).blob) throw new Error(VAULT_EXISTS);
      const secret = secretFrom(init);
      const vaultKey = await newVaultKey(password);
      const vault = await resealVault(secret, vaultKey);
      // nothing is on disk yet, so a lock that arrived meanwhile costs nothing
      if (locks !== this.locks) throw new Error(LOCKED_WHILE_OPENING);
      // open BEFORE the write: a lock during it then closes the session as usual
      this.generation += 1;
      this.secret = secret;
      this.vaultKey = vaultKey;
      this.arm(minutes);
      try { await writeVault(vault); } catch (e) { this.drop(); throw e; }
      if (locks !== this.locks) throw new Error(LOCKED_WHILE_OPENING);
      return { status: statusOf(secret), vault };
    });
  }

  async lock(): Promise<void> {
    this.drop();
    this.tell({ type: 'locked' });
  }

  async setAutoLock(minutes: number): Promise<void> {
    const interval = checkedAutoLockMinutes(minutes);
    void this.open;
    this.arm(interval);
  }

  /**
   * Every vault edit. The change is applied to the vault ON DISK, inside a lock
   * that every tab shares, never to this tab's copy: two unlocked tabs each
   * kept their own, and a rename in the older one erased a key the other had
   * just imported.
   */
  private edit(change: (current: VaultSecret) => VaultSecret): Promise<SessionWrite> {
    return withVaultLock(async () => {
      void this.open;
      const generation = this.generation;
      let current: VaultSecret;
      try {
        current = await this.readDisk();
      } catch (e) {
        if (!(e instanceof Error) || e.message !== 'VAULT_CHANGED') throw e;
        this.drop();
        this.onLockedElsewhere?.();
        throw new Error('locked');
      }
      const next = change(current);
      const vault = await resealVault(next, this.vaultKey!);
      // a lock that arrived meanwhile wins, and nothing has been written yet
      if (generation !== this.generation) throw new Error('locked');
      await writeVault(vault);
      this.tell({ type: 'vault-changed' });
      if (generation !== this.generation) throw new Error('locked');
      this.secret = next;
      this.arm(this.lockMin);
      return { status: statusOf(next), vault };
    });
  }

  private get open(): VaultSecret {
    this.expire();
    if (!this.secret) throw new Error('locked');
    return this.secret;
  }

  addAccount(groupId: string, address?: string): Promise<SessionWrite> {
    return this.edit((s) => addHdAccount(s, currentGroup(s, groupId, address)));
  }
  addSeed(mnemonic: string, nick?: string): Promise<SessionWrite> {
    return this.edit((s) => addSeedGroup(s, mnemonic, nick));
  }
  importKey(privateKey: string, nick?: string): Promise<SessionWrite> {
    return this.edit((s) => addImportedKey(s, privateKey, nick));
  }
  editAccount(index: number, patch: AccountMeta, address?: string): Promise<SessionWrite> {
    return this.edit((s) => editAccount(s, currentIndex(s, index, address), patch));
  }
  renameGroup(groupId: string, nick: string, address?: string): Promise<SessionWrite> {
    return this.edit((s) => renameGroup(s, currentGroup(s, groupId, address), nick));
  }
  forgetGroup(groupId: string, address?: string): Promise<SessionWrite> {
    return this.edit((s) => removeSeedGroup(s, currentGroup(s, groupId, address)));
  }
  forgetAccount(index: number, address?: string): Promise<SessionWrite> {
    return this.edit((s) => removeImported(s, currentIndex(s, index, address)));
  }

  async revealKey(_vault: VaultBlob, password: string, index: number, address?: string): Promise<`0x${string}`> {
    const secret = normalizeSecret(await openVault<VaultSecret>(await sealedVaultOnDisk(), password));
    return privateKeyAt(secret, currentIndex(secret, index, address));
  }

  async revealPhrase(_vault: VaultBlob, password: string, groupId: string, address?: string): Promise<string> {
    const secret = normalizeSecret(await openVault<VaultSecret>(await sealedVaultOnDisk(), password));
    const m = mnemonicOfGroup(secret, currentGroup(secret, groupId, address));
    if (!m) throw new Error('that group has no seed phrase');
    return m;
  }

  verifyBackup = verifyStoredBackup;

  async setConnection(): Promise<Record<string, string[]>> {
    throw new Error('connecting to a site needs the extension build');
  }

  private signer(index: number) {
    const s = this.open;
    this.arm(this.lockMin);
    return accountAt(s, index);
  }

  async signMessage(index: number, message: string): Promise<`0x${string}`> {
    const m = message.startsWith('0x') ? { raw: message as `0x${string}` } : message;
    return this.signer(index).signMessage({ message: m });
  }

  async signTypedData(index: number, typedJson: string): Promise<`0x${string}`> {
    return this.signer(index).signTypedData(JSON.parse(typedJson));
  }

  async sendTx(index: number, endpoint: string, chainId: number, tx: DappTxRequest): Promise<`0x${string}`> {
    return this.keep(sendDappTxDetailed(endpoint, this.signer(index), tx, chainId));
  }

  /** record what was signed, also when the broadcast is in doubt */
  private async keep(send: Promise<{ hash: `0x${string}`; sent: SentTx }>): Promise<`0x${string}`> {
    try {
      const { hash, sent } = await send;
      await rememberSent(sent).catch(() => undefined);
      return hash;
    } catch (e) {
      if (e instanceof BroadcastUnsure && e.sent) await rememberSent(e.sent).catch(() => undefined);
      throw e;
    }
  }


  private stealthKeys(index: number) {
    const seed = seedOf(this.open, index);
    if (!seed) throw new Error(STEALTH_REFUSAL);
    this.arm(this.lockMin);
    return deriveStealthKeys(seed.mnemonic);
  }

  async scanStealth(index: number, endpoints: string[], from: string, to: string): Promise<StealthScanWire> {
    return scanStealthWire(this.stealthKeys(index), endpoints, from, to);
  }

  async findStealth(index: number, endpoints: string[], hash: `0x${string}`): Promise<StealthPaymentWire[]> {
    return findStealthWire(this.stealthKeys(index), endpoints, hash);
  }

  async sweepStealth(index: number, endpoint: string, plan: StealthSweepPlan): Promise<`0x${string}`> {
    return this.keep(sweepStealth(endpoint, this.stealthKeys(index), plan));
  }

  async announceStealthPlan(index: number, endpoint: string, plan: StealthSendPlanWire): Promise<`0x${string}`> {
    return this.keep(coreAnnounceStealthPlan(endpoint, this.signer(index), planFromWire(plan)));
  }

  confirmStealthAnnouncement(
    endpoints: string[], announceHash: `0x${string}`, plan: StealthSendPlanWire,
  ): Promise<void> {
    return coreConfirmStealthAnnouncement(endpoints, announceHash, planFromWire(plan));
  }

  async transferStealthPlan(
    index: number, endpoints: string[], plan: StealthSendPlanWire, announceHash: `0x${string}`,
  ): Promise<`0x${string}`> {
    return this.keep(coreTransferStealthPlan(endpoints, this.signer(index), planFromWire(plan), announceHash));
  }
}

export const STEALTH_REFUSAL =
  'imported keys have no stealth address. use a wallet from a seed phrase.';

function wirePayments(found: StealthPayment[]): StealthPaymentWire[] {
  return found.map((f) => ({ ...f, blockNumber: String(f.blockNumber) }));
}

/** both sessions scan through these; only the keys live in different places */
export async function scanStealthWire(
  keys: StealthKeys, endpoints: string[], from: string, to: string,
): Promise<StealthScanWire> {
  const r = await scanStealthRange(
    endpoints.map((e) => chainClient(e, 1, 30_000)), keys, { fromBlock: BigInt(from), toBlock: BigInt(to) },
  );
  return {
    payments: wirePayments(r.payments),
    read: r.read.map((x) => [String(x.fromBlock), String(x.toBlock)]),
    failed: r.failed.map((x) => ({ from: String(x.fromBlock), to: String(x.toBlock), error: x.error })),
  };
}

export async function findStealthWire(
  keys: StealthKeys, endpoints: string[], hash: `0x${string}`,
): Promise<StealthPaymentWire[]> {
  return wirePayments(await withFailover(endpoints, (e) => findStealthPayments(chainClient(e, 1, 30_000), keys, hash)));
}

function txToWire(tx: DappTxRequest): DappTxWire {
  return {
    from: tx.from,
    to: tx.to,
    value: tx.value === undefined ? undefined : typeof tx.value === 'bigint' ? toHex(tx.value) : tx.value,
    data: tx.data,
    gas: tx.gas,
    nonce: tx.nonce,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
  };
}

function txFromWire(tx: DappTxWire): DappTxRequest {
  return {
    from: tx.from,
    to: tx.to,
    value: tx.value,
    data: tx.data,
    gas: tx.gas,
    nonce: tx.nonce,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
  };
}

export function planToWire(plan: StealthSendPlan): StealthSendPlanWire {
  return {
    chainId: plan.chainId,
    from: plan.from,
    stealthAddress: plan.stealthAddress,
    ephemeralPubKey: plan.ephemeralPubKey,
    viewTag: plan.viewTag,
    valueWei: String(plan.valueWei),
    transfer: txToWire(plan.transfer),
    announce: txToWire(plan.announce),
    transferGas: String(plan.transferGas),
    announceGas: String(plan.announceGas),
    gasPriceWei: String(plan.gasPriceWei),
    totalMaxWei: String(plan.totalMaxWei),
  };
}

export function planFromWire(plan: StealthSendPlanWire): StealthSendPlan {
  return {
    chainId: 1,
    from: plan.from,
    stealthAddress: plan.stealthAddress,
    ephemeralPubKey: plan.ephemeralPubKey,
    viewTag: plan.viewTag,
    valueWei: BigInt(plan.valueWei),
    transfer: txFromWire(plan.transfer),
    announce: txFromWire(plan.announce),
    transferGas: BigInt(plan.transferGas),
    announceGas: BigInt(plan.announceGas),
    gasPriceWei: BigInt(plan.gasPriceWei),
    totalMaxWei: BigInt(plan.totalMaxWei),
  };
}

function validateWirePlanSender(plan: StealthSendPlanWire, from: `0x${string}`): void {
  validateStealthSendPlan(planFromWire(plan), from);
}

const PENDING_STEALTH_KEY = 'stealthPending';

export async function listPendingStealthSends(): Promise<StoredStealthSend[]> {
  const raw = await kv.get(PENDING_STEALTH_KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as StoredStealthSend[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function savePendingStealthSend(entry: StoredStealthSend): Promise<void> {
  return withWindowLock('radwallet:stealthPending', async () => {
    const list = (await listPendingStealthSends()).filter((x) => x.id !== entry.id);
    list.unshift(entry);
    await kv.set(PENDING_STEALTH_KEY, JSON.stringify(list.slice(0, 100)));
  });
}

/** Check the stored plan under the same lock as a send that saves its progress. */
export function removePendingStealthSend(
  id: string, canRemove?: (current: StoredStealthSend) => Promise<boolean>,
): Promise<boolean> {
  return withWindowLock('radwallet:stealthPending', async () => {
    const list = await listPendingStealthSends();
    const current = list.find((x) => x.id === id);
    if (!current || (canRemove && !await canRemove(current))) return false;
    await kv.set(PENDING_STEALTH_KEY, JSON.stringify(list.filter((x) => x.id !== id)));
    return true;
  });
}

// --------------------------------------------------------------- remote ----
/**
 * The background holds the decrypted keys. Browsers tear that process down
 * whenever they feel like it — MV3 idles a service worker out after ~30s and
 * Firefox unloads event pages — so the replacement worker first authenticates
 * and decrypts the browser-session envelope. If that envelope is missing,
 * corrupt or expired, every call answers 'locked' while a long-lived page may
 * still look open. Treat that answer as the lock event it is.
 */
const LOCKED = 'locked';

/** a lock that lands while a vault is being opened wins, and the screen says so */
export const LOCKED_WHILE_OPENING = 'the wallet was locked while it was opening. try again.';
let lockedListener: (() => void) | undefined;

/** register the one handler that drops the UI back to the unlock screen */
export function onRemoteLocked(fn: () => void): void {
  lockedListener = fn;
}

/** one background round trip; a 'locked' answer also drops the UI to unlock */
function sessionCall<T>(msg: Record<string, unknown>): Promise<T> {
  return extCall<any>((cb) => ext.runtime.sendMessage(msg, cb)).then((resp) => {
    if (resp && resp.error) {
      if (resp.error === LOCKED) lockedListener?.();
      throw Object.assign(new Error(resp.error), resp.sentHash ? { sentHash: resp.sentHash } : {});
    }
    return resp as T;
  });
}

class RemoteSession implements WalletSession {
  onChanged?: (status: SessionStatus) => void;
  onLockedElsewhere?: () => void;

  constructor() {
    onWalletSession((news) => {
      if (news === 'locked') { this.onLockedElsewhere?.(); return; }
      void this.status().then((st) => { if (!st.locked) this.onChanged?.(st); }).catch(() => {});
    });
  }

  status(): Promise<SessionStatus> {
    return sessionCall({ t: 'sess.status' });
  }
  unlock(vault: VaultBlob, password: string, autoLockMin: number): Promise<SessionStatus> {
    return sessionCall({ t: 'sess.unlock', vault, password, autoLockMin });
  }
  create(init: VaultInit, password: string, autoLockMin: number): Promise<SessionWrite> {
    return sessionCall({ t: 'sess.create', init, password, autoLockMin });
  }
  lock(): Promise<void> {
    return sessionCall({ t: 'sess.lock' });
  }
  setAutoLock(minutes: number): Promise<void> {
    return sessionCall({ t: 'sess.setAutoLock', minutes });
  }
  addAccount(groupId: string, address?: string): Promise<SessionWrite> {
    return sessionCall({ t: 'sess.addAccount', groupId, address });
  }
  addSeed(mnemonic: string, nick?: string): Promise<SessionWrite> {
    return sessionCall({ t: 'sess.addSeed', mnemonic, nick });
  }
  importKey(privateKey: string, nick?: string): Promise<SessionWrite> {
    return sessionCall({ t: 'sess.importKey', privateKey, nick });
  }
  editAccount(index: number, patch: AccountMeta, address?: string): Promise<SessionWrite> {
    return sessionCall({ t: 'sess.editAccount', index, patch, address });
  }
  renameGroup(groupId: string, nick: string, address?: string): Promise<SessionWrite> {
    return sessionCall({ t: 'sess.renameGroup', groupId, nick, address });
  }
  forgetGroup(groupId: string, address?: string): Promise<SessionWrite> {
    return sessionCall({ t: 'sess.forgetGroup', groupId, address });
  }
  forgetAccount(index: number, address?: string): Promise<SessionWrite> {
    return sessionCall({ t: 'sess.forgetAccount', index, address });
  }
  revealKey(vault: VaultBlob, password: string, index: number, address?: string): Promise<`0x${string}`> {
    return sessionCall<{ secret: `0x${string}` }>({ t: 'sess.revealKey', vault, password, index, address })
      .then((r) => r.secret);
  }
  revealPhrase(vault: VaultBlob, password: string, groupId: string, address?: string): Promise<string> {
    return sessionCall<{ secret: string }>({ t: 'sess.revealPhrase', vault, password, groupId, address })
      .then((r) => r.secret);
  }
  verifyBackup(salt: string, target: BackupTarget, password: string, attempt: BackupAttempt): Promise<boolean> {
    return sessionCall<{ matches: boolean }>({ t: 'sess.verifyBackup', salt, target, password, attempt })
      .then((r) => r.matches === true);
  }
  signMessage(index: number, message: string): Promise<`0x${string}`> {
    return sessionCall<{ sig: `0x${string}` }>({ t: 'sess.signMessage', index, message }).then((r) => r.sig);
  }
  signTypedData(index: number, typedJson: string): Promise<`0x${string}`> {
    return sessionCall<{ sig: `0x${string}` }>({ t: 'sess.signTypedData', index, typedJson }).then((r) => r.sig);
  }
  setConnection(origin: string, addresses: string[]): Promise<Record<string, string[]>> {
    return sessionCall<{ connections: Record<string, string[]> }>({ t: 'sess.setConnection', origin, addresses })
      .then((r) => r.connections);
  }

  sendTx(
    index: number,
    endpoint: string,
    chainId: number,
    tx: DappTxRequest,
    options?: SendTxOptions,
  ): Promise<`0x${string}`> {
    return sessionCall<{ hash: `0x${string}` }>({
      t: 'sess.sendTx',
      index,
      endpoint,
      chainId,
      tx,
      trackOnSuccess: options?.trackOnSuccess,
      record: options?.record,
    }).then((r) => r.hash);
  }
  scanStealth(index: number, endpoints: string[], from: string, to: string): Promise<StealthScanWire> {
    return sessionCall({ t: 'sess.scanStealth', index, endpoints, from, to });
  }
  findStealth(index: number, endpoints: string[], hash: `0x${string}`): Promise<StealthPaymentWire[]> {
    return sessionCall<{ payments: StealthPaymentWire[] }>({ t: 'sess.findStealth', index, endpoints, hash })
      .then((r) => r.payments);
  }
  sweepStealth(index: number, endpoint: string, plan: StealthSweepPlan): Promise<`0x${string}`> {
    return sessionCall<{ hash: `0x${string}` }>({ t: 'sess.sweepStealth', index, endpoint, plan })
      .then((r) => r.hash);
  }
  private async accountAddress(index: number): Promise<`0x${string}`> {
    const acct = (await this.status()).accounts[index];
    if (!acct) throw new Error('wallet not found');
    return acct.address;
  }
  async announceStealthPlan(index: number, endpoint: string, plan: StealthSendPlanWire): Promise<`0x${string}`> {
    const from = await this.accountAddress(index);
    validateWirePlanSender(plan, from);
    return this.sendTx(index, endpoint, 1, txFromWire(plan.announce));
  }
  confirmStealthAnnouncement(
    endpoints: string[], announceHash: `0x${string}`, plan: StealthSendPlanWire,
  ): Promise<void> {
    return coreConfirmStealthAnnouncement(endpoints, announceHash, planFromWire(plan));
  }
  async transferStealthPlan(
    index: number, endpoints: string[], plan: StealthSendPlanWire, announceHash: `0x${string}`,
  ): Promise<`0x${string}`> {
    const from = await this.accountAddress(index);
    validateWirePlanSender(plan, from);
    await coreConfirmStealthAnnouncement(endpoints, announceHash, planFromWire(plan));
    return this.sendTx(index, endpoints[0], 1, txFromWire(plan.transfer));
  }
}

const local = isExtension ? null : new LocalSession();
export const session: WalletSession = local ?? new RemoteSession();
export const SESSION_IS_REMOTE = isExtension;

// The extension serializes writes in its background worker. Browser tabs
// need a shared lock and durable storage. Native downloads need a native UI.
export function vaultFilesAvailable(): boolean {
  // The hosted demo shares its origin with the live PWA but displays sample balances.
  if (import.meta.env?.VITE_DEMO === '1') return false;
  return isExtension || (backend() === 'indexeddb' && typeof indexedDB !== 'undefined'
    && typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function');
}

/** Transfer only ciphertext. Restoring a file never opens a signing session. */
export async function vaultFile(request: VaultFileRequest): Promise<{ file?: string; restored?: boolean }> {
  if (!local) return sessionCall(request);
  return withVaultLock(async () => {
    await kv.get('vault'); // resolve the underlying storage before trusting its availability
    if (!vaultFilesAvailable()) {
      throw new Error('This browser cannot guarantee exclusive access to the wallet.');
    }
    return runVaultFile(request, async () => !(await local.status()).locked);
  });
}
