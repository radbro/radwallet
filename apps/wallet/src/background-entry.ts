/**
 * RADWALLET background worker (bundled by vite).
 *
 * Chrome loads this as a module service worker, Firefox as a non-persistent
 * event page — both can be torn down at any time, which is why durable state
 * lives in `storage.local` and the unlocked keyring stays memory-only.
 *
 * Holds the ONLY unlocked copy of the keyring in extension mode. UI pages
 * and approval windows talk to it over intra-extension messages; content
 * scripts route dapp RPC here. Auto-locks after a timer. Talks to nothing
 * but the user's own RPC pool — we have no server.
 */
import {
  type VaultSecret,
  type VaultKey,
  type VaultBlob,
  type DappTxRequest,
  type KnownToken,
  openVault,
  currentIndex,
  currentGroup,
  newVaultKey,
  resealVault,
  normalizeSecret,
  listAccounts,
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
  type SentTx,
  maybeSentHash,
  sanitizeDappTx,
  canonicalizeDappTx,
  canonicalizeTypedData,
  canonicalizePersonalSign,
  dropSiteGas,
  deriveStealthKeys,
  sweepStealth,
  CHAINS,
  CHAIN_IDS,
  isBundledChain,
  replaceCustomChains,
  TOKENS,
  mergeTrackedTokens,
  chainClient,
  withFailover,
} from '@radwallet/core';
import { statusOf, verifyStoredBackup, secretFrom, scanStealthWire, findStealthWire, STEALTH_REFUSAL, LOCKED_WHILE_OPENING, checkedAutoLockMinutes } from './session.js';
import { ext, call, store, showBrowserNotification } from './ext.js';
import { writeVault, readVault, openStoredVault, sealedVaultOnDisk, VAULT_EXISTS } from './storage.js';
import { runVaultFile } from './session-vault-file.js';
import { rememberSent } from './sent.js';
import { observeReplacement, receiptStatus, recordTx, updateStatus } from './history.js';
import { withWindowLock } from './shared.js';
import {
  confirmationWatchKey,
  mergeConfirmationWatches,
  normalizeConfirmationWatch,
  normalizeSwapTrackTokens,
  trackTokensForSettledReceipt,
  type ConfirmationWatchShape,
} from './swaptrack.js';

/**
 * Read out of the registry, never typed by hand: this string used to say
 * "Ethereum, Base, Arbitrum" while the wallet had shipped Robinhood Chain for
 * weeks, so a site was told to its face that a chain we support does not exist.
 * Bundled chains only: the names of networks the owner added are nobody's business.
 */
function knownChains(): string {
  return `we do ${CHAIN_IDS.filter(isBundledChain).map((id) => CHAINS[id].name).join(', ')}.`;
}

/**
 * A service worker can wake after the settings page that registered a custom
 * network has gone away. Rebuild only from the owner's local setting, never a
 * page's wallet_addEthereumChain payload, before deciding whether a chain is
 * available for a proxy call, approval, or receipt watch.
 */
let customNetworksRaw: string | undefined | null = null;
async function syncCustomNetworks(): Promise<void> {
  const raw = await store.get<string>('customNetworks');
  if (raw === customNetworksRaw) return;
  customNetworksRaw = raw;
  try { replaceCustomChains(raw ? JSON.parse(raw) : []); } catch { replaceCustomChains([]); }
}

async function supportsChain(id: number): Promise<boolean> {
  await syncCustomNetworks();
  return CHAIN_IDS.includes(id);
}

// ---------------------------------------------------------------- session --
let secret: VaultSecret | null = null;
/**
 * Moves on every lock, including one that finds nothing open. Deriving the key
 * takes a moment, and a LOCK pressed in that moment used to be lost: the
 * session opened after it.
 */
let lockCount = 0;
function refuseIfLockedSince(count: number): void {
  if (count !== lockCount) throw new Error(LOCKED_WHILE_OPENING);
}
/** derived AES key, so metadata edits can re-seal without the password */
let vaultKey: VaultKey | null = null;
/**
 * Counts how many times this worker has forgotten its session. A vault write
 * awaits the disk; a LOCK (or the auto-lock alarm) that lands during that wait
 * used to be undone when the write finished and put the secret back.
 */
let sessionGen = 0;
let autoLockMin = 15;
let sessionExpiresAt = 0;

/**
 * WHY THE SESSION OUTLIVES THIS WORKER WITHOUT PUTTING A SEED IN STORAGE.
 *
 * Losing focus closes a toolbar popup. Once no wallet view is open, Chrome
 * evicts an idle MV3 worker after roughly 30 seconds and Firefox may unload its
 * event page too. If the decrypted keyring exists only in that heap, a normal
 * context switch becomes a surprise lock long before the user's auto-lock
 * deadline.
 *
 * `storage.session` is the right lifetime (memory-only, browser-session-only,
 * and not exposed to content scripts), but it must not contain a plaintext
 * VaultSecret. It carries only an AES-GCM envelope. The random wrapping key is
 * non-extractable and structured-cloned into extension-origin IndexedDB, which
 * both MV3 workers can use. On explicit lock the envelope and key are deleted;
 * on browser restart session storage drops the envelope, leaving an orphan key
 * that is cleared at the next worker start. The password-derived vaultKey is
 * NEVER cached: after a worker restart, signing survives but a vault mutation
 * still requires a fresh unlock so the sealed vault cannot be opened from disk.
 */
const LIVE = 'liveSessionEnvelope';
const LEGACY_LIVE = 'liveSessionMetadata';
const SESSION_DB = 'radwallet-session';
const SESSION_STORE = 'wrapping-keys';
const CONFIRMATION_WATCHES = 'confirmationWatches';
const CONFIRMATION_ALARM = 'radtx-confirmations';
const CONFIRMATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

interface LiveSession {
  version: 1;
  keyId: string;
  /** epoch ms after which this is dead, mirroring the alarm */
  expiresAt: number;
  autoLockMin: number;
  iv: string;
  sealed: string;
}

interface LiveSessionPayloadV2 {
  version: 2;
  secret: VaultSecret;
}

let sessionKey: CryptoKey | null = null;
let sessionKeyId: string | null = null;
let sessionCacheQueue: Promise<void> = Promise.resolve();

/** Serialize envelope/key updates so an earlier activity cannot overwrite lock. */
function queueSessionCache(work: () => Promise<void>): Promise<void> {
  const next = sessionCacheQueue.then(work, work);
  sessionCacheQueue = next.catch(() => {});
  return next;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('session key store request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('session key store transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('session key store transaction aborted'));
  });
}

function openSessionDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(SESSION_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(SESSION_STORE)) {
        request.result.createObjectStore(SESSION_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('session key store unavailable'));
    request.onblocked = () => reject(new Error('session key store blocked'));
  });
}

async function replaceSessionKey(id: string, key: CryptoKey): Promise<void> {
  const db = await openSessionDb();
  try {
    const tx = db.transaction(SESSION_STORE, 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore(SESSION_STORE);
    store.clear();
    store.put(key, id);
    await done;
  } finally {
    db.close();
  }
}

async function readSessionKey(id: string): Promise<CryptoKey | null> {
  const db = await openSessionDb();
  try {
    const tx = db.transaction(SESSION_STORE, 'readonly');
    const done = transactionDone(tx);
    const found = await requestResult(tx.objectStore(SESSION_STORE).get(id));
    await done;
    return found && (found as CryptoKey).type === 'secret' ? found as CryptoKey : null;
  } finally {
    db.close();
  }
}

async function clearSessionKeys(): Promise<void> {
  const db = await openSessionDb();
  try {
    const tx = db.transaction(SESSION_STORE, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(SESSION_STORE).clear();
    await done;
  } finally {
    db.close();
  }
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function unbase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sessionAad(
  live: Pick<LiveSession, 'version' | 'keyId' | 'expiresAt' | 'autoLockMin'>,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${live.version}:${live.keyId}:${live.expiresAt}:${live.autoLockMin}`);
}

function newSessionKeyId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function beginSessionCache(): Promise<void> {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
  const id = newSessionKeyId();
  await queueSessionCache(async () => {
    await replaceSessionKey(id, key);
    sessionKey = key;
    sessionKeyId = id;
  });
}

async function rememberSession(expiresAt: number): Promise<void> {
  if (!ext.storage?.session || !secret || !sessionKey || !sessionKeyId) return;
  const key = sessionKey;
  const payload: LiveSessionPayloadV2 = { version: 2, secret };
  const serialized = JSON.stringify(payload);
  const live: LiveSession = {
    version: 1,
    keyId: sessionKeyId,
    expiresAt,
    autoLockMin,
    iv: '',
    sealed: '',
  };
  await queueSessionCache(async () => {
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: sessionAad(live) },
      key,
      new TextEncoder().encode(serialized),
    );
    live.iv = base64(iv);
    live.sealed = base64(new Uint8Array(sealed));
    await call<void>((cb) => ext.storage.session.set({ [LIVE]: live }, cb));
    await call<void>((cb) => ext.storage.session.remove(LEGACY_LIVE, cb)).catch(() => {});
  });
}

function validLiveSession(value: unknown): value is LiveSession {
  const live = value as Partial<LiveSession> | null;
  return live?.version === 1
    && typeof live.keyId === 'string' && /^[0-9a-f]{32}$/.test(live.keyId)
    && typeof live.expiresAt === 'number' && Number.isSafeInteger(live.expiresAt)
    && typeof live.autoLockMin === 'number' && Number.isInteger(live.autoLockMin)
    && live.autoLockMin >= 1 && live.autoLockMin <= 240
    && typeof live.iv === 'string' && /^[A-Za-z0-9+/]{16}$/.test(live.iv)
    && typeof live.sealed === 'string' && live.sealed.length >= 24 && live.sealed.length <= 1_000_000
    && /^[A-Za-z0-9+/]+={0,2}$/.test(live.sealed);
}

async function restoreSession(): Promise<void> {
  if (secret || !ext.storage?.session) return;
  const live = await call<Record<string, unknown>>(
    (cb) => ext.storage.session.get([LIVE, LEGACY_LIVE], cb),
  ).then((r) => r?.[LIVE]).catch(() => undefined);
  if (!validLiveSession(live)) {
    // Browser restart clears the envelope but IndexedDB intentionally survives;
    // the leftover non-extractable key has nothing to decrypt and is retired.
    await call<void>((cb) => ext.storage.session.remove([LIVE, LEGACY_LIVE], cb)).catch(() => {});
    await clearSessionKeys().catch(() => {});
    return;
  }
  if (Date.now() >= live.expiresAt) {
    await forgetSession();
    return;
  }
  try {
    const key = await readSessionKey(live.keyId);
    if (!key) throw new Error('session wrapping key is gone');
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unbase64(live.iv), additionalData: sessionAad(live) },
      key,
      unbase64(live.sealed),
    );
    const parsed = JSON.parse(new TextDecoder().decode(opened)) as VaultSecret | LiveSessionPayloadV2;
    if (parsed && typeof parsed === 'object' && 'version' in parsed && parsed.version === 2 && 'secret' in parsed) {
      secret = normalizeSecret(parsed.secret);
    } else {
      // Accept the original payload shape for existing unlocked sessions.
      secret = normalizeSecret(parsed as VaultSecret);
    }
    sessionKey = key;
    sessionKeyId = live.keyId;
    autoLockMin = live.autoLockMin;
    sessionExpiresAt = live.expiresAt;
    ext.alarms.clear('radlock');
    if (autoLockMin > 0) ext.alarms.create('radlock', { when: live.expiresAt });
  } catch {
    // Corrupt, substituted or half-written session state never becomes keys.
    await forgetSession();
  }
}

/** one restore attempt per worker start, awaited by everything that needs keys */
const ready: Promise<void> = restoreSession().catch(() => {});

function armAutoLock(): Promise<void> {
  ext.alarms.clear('radlock');
  if (autoLockMin > 0) ext.alarms.create('radlock', { delayInMinutes: autoLockMin });
  const expiresAt = autoLockMin > 0
    ? Date.now() + autoLockMin * 60_000
    : Number.MAX_SAFE_INTEGER;
  sessionExpiresAt = expiresAt;
  return rememberSession(expiresAt);
}

/** open wallet windows follow the session: a revealed secret must not outlive it */
function tellWalletPages(news: 'locked' | 'vault-changed'): void {
  ext.runtime.sendMessage({ type: 'wallet-session', news }, () => void ext.runtime.lastError);
}

/** `announce` is off for an unlock or a create that never became a session */
async function forgetSession(announce = true): Promise<void> {
  if (announce && secret) tellWalletPages('locked');
  sessionGen += 1;
  lockCount += 1;
  secret = null;
  vaultKey = null;
  sessionKey = null;
  sessionKeyId = null;
  sessionExpiresAt = 0;
  await queueSessionCache(async () => {
    if (ext.storage?.session) {
      await call<void>((cb) => ext.storage.session.remove([LIVE, LEGACY_LIVE], cb)).catch(() => {});
    }
    await clearSessionKeys().catch(() => {});
  });
}

function forget(): void {
  void forgetSession();
}

ext.alarms.onAlarm.addListener((a: { name: string }) => {
  if (a.name === 'radlock') {
    // told even when this worker just woke with nothing in memory: the windows
    // that are still open cannot know that
    tellWalletPages('locked');
    void forgetSession(false);
  }
  if (a.name === CONFIRMATION_ALARM) void checkConfirmationWatches();
});

// ---- docking ---------------------------------------------------------------
// Chrome only: whether the toolbar button opens the side panel or the popup is
// browser state, not page state, so re-assert the user's choice every time the
// worker spins up. Firefox needs none of this — its sidebar has its own button.
void (async () => {
  if (!ext.sidePanel?.setPanelBehavior) return;
  try {
    const raw = await store.get<string>('prefs');
    const docked = raw ? JSON.parse(raw).docked === true : false;
    ext.sidePanel.setPanelBehavior({ openPanelOnActionClick: docked });
  } catch { /* no prefs yet: leave the default popup behavior */ }
})();

/** the alarm can be late (a computer asleep, a busy browser), so the clock decides */
function expire(): void {
  if (secret && Date.now() >= sessionExpiresAt) forget();
}

function sessionStatus() {
  expire();
  return statusOf(secret);
}

/** the open secret, or a refusal */
function open(): VaultSecret {
  expire();
  if (!secret) throw new Error('locked');
  return secret;
}

/**
 * Commit a mutated secret: re-seal it under the key we already hold and write
 * it. This is the only writer; the UI gets the blob back to show, not to store.
 * The password is never kept for this.
 */
async function write(next: VaultSecret): Promise<{ status: ReturnType<typeof statusOf>; vault: VaultBlob }> {
  if (!vaultKey) throw new Error('locked');
  const gen = sessionGen;
  const vault = await resealVault(next, vaultKey);
  // Through the boundary, never `store.set` directly: it is what rotates the
  // previous copy into `vaultPrev`.
  await writeVault(vault);
  // A lock that arrived while the disk was busy wins: the vault on disk has the
  // change, and the next unlock reads it from there, but this session is over.
  if (gen !== sessionGen) throw new Error('locked');
  // Only make the new secret recoverable after its sealed vault is durable.
  // Otherwise a failed write followed by worker eviction could resurrect a
  // wallet/import that the vault on disk never received.
  secret = next;
  await armAutoLock();
  tellWalletPages('vault-changed');
  return { status: statusOf(next), vault };
}

/**
 * Every vault edit goes through here, one at a time. Each edit reads the open
 * secret, changes it and writes it back, so two edits that overlapped (a double
 * click, two wallet windows) both started from the same secret and the second
 * write erased the first: both replies said success, one wallet was gone.
 */
let vaultEdits: Promise<unknown> = Promise.resolve();
/**
 * Unlock and create take their turn here too. Both read the disk and then spend
 * a second deriving a key, and an edit that landed in that second was missing
 * from the session that followed.
 */
function inVaultQueue<T>(work: () => Promise<T>): Promise<T> {
  const run = vaultEdits.then(work, work);
  vaultEdits = run.catch(() => undefined);
  return run;
}
function editVault(change: (current: VaultSecret) => VaultSecret): Promise<{ status: ReturnType<typeof statusOf>; vault: VaultBlob }> {
  return inVaultQueue(async () => write(change(open())));
}

function stealthKeys(index: number) {
  const seed = seedOf(open(), index);
  if (!seed) throw new Error(STEALTH_REFUSAL);
  void armAutoLock().catch(() => {});
  return deriveStealthKeys(seed.mnemonic);
}

function signer(index: number) {
  const s = open();
  void armAutoLock().catch(() => {}); // signing activity extends the session
  return accountAt(s, index);
}

// ----------------------------------------------------------- dapp routing --
const pending = new Map<string, { request: any; sendResponse: (r: any) => void; windowId: number | null }>();

const READONLY = new Set([
  'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_gasPrice',
  'eth_getBalance', 'eth_getCode', 'eth_getLogs', 'eth_getStorageAt',
  'eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_getTransactionReceipt',
  'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_feeHistory',
  'eth_maxPriorityFeePerGas', 'net_version', 'eth_chainId',
]);

const DISCOVERY_READONLY = new Set(['eth_chainId', 'net_version']);

const APPROVAL_METHODS = new Set([
  'eth_requestAccounts', 'personal_sign', 'eth_sendTransaction',
  'eth_signTypedData_v4', 'eth_signTypedData_v3',
]);

class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function hexAddr(v: unknown): `0x${string}` | null {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? v as `0x${string}` : null;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function originFromSender(sender: any): string {
  const raw = sender.origin || (sender.url ? new URL(sender.url).origin : '');
  if (!/^https?:\/\//.test(raw)) throw new RpcError(4100, 'request origin is not a web origin');
  return raw;
}

/** Only a wallet-owned extension page may use internal session/approval APIs. */
function isWalletPageSender(sender: any): boolean {
  return sender.id === ext.runtime.id
    && typeof sender.url === 'string'
    && sender.url.startsWith(ext.runtime.getURL(''));
}

async function selectedChain(): Promise<number> {
  const id = Number((await store.get<string>('chainId')) ?? 1);
  return await supportsChain(id) ? id : 1;
}

async function poolEndpoint(chainId?: number): Promise<string> {
  const id = chainId ?? (await selectedChain());
  if (!(await supportsChain(id))) throw new Error(`unknown chain ${id}`);
  const pools = await store.get<string>('pools');
  try {
    const all = pools ? JSON.parse(pools) : null;
    const p = all?.[id];
    if (p?.endpoints?.length) return p.endpoints[p.epoch % p.endpoints.length];
  } catch { /* fall through to defaults */ }
  return CHAINS[id].defaultEndpoints[0];
}

type ConfirmationWatch = ConfirmationWatchShape;

let confirmationQueueWrite: Promise<void> = Promise.resolve();
let notificationWrite: Promise<void> = Promise.resolve();
let confirmationCheck: Promise<void> | null = null;
const immediateConfirmationWatches = new Set<string>();
const settlingConfirmations = new Set<string>();

async function readConfirmationWatches(): Promise<ConfirmationWatch[]> {
  await syncCustomNetworks();
  const raw = await store.get<string>(CONFIRMATION_WATCHES);
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const unique = new Map<string, ConfirmationWatch>();
    for (const value of parsed) {
      const watch = normalizeConfirmationWatch(value, CHAIN_IDS);
      if (!watch) continue;
      unique.set(confirmationWatchKey(watch), watch);
    }
    return [...unique.values()];
  } catch {
    return [];
  }
}

async function mutateConfirmationWatches(
  mutate: (current: ConfirmationWatch[]) => ConfirmationWatch[],
): Promise<ConfirmationWatch[]> {
  let next: ConfirmationWatch[] = [];
  const write = confirmationQueueWrite.then(async () => {
    next = mutate(await readConfirmationWatches());
    await store.set({ [CONFIRMATION_WATCHES]: JSON.stringify(next) });
  });
  confirmationQueueWrite = write.catch(() => {});
  await write;
  return next;
}

function armConfirmationAlarm(watches?: ConfirmationWatch[]): void {
  // Keep the first ten minutes responsive, then back off hashes that may have
  // been dropped or replaced. This is a one-shot alarm: every check schedules
  // the next one, and Chromium's minimum delay is 30 seconds.
  const ages = (watches ?? []).map((watch) => Math.max(0, Date.now() - watch.queuedAt));
  const delayInMinutes = ages.length === 0 || ages.some((age) => age < 10 * 60_000)
    ? 0.5
    : ages.some((age) => age < 24 * 60 * 60_000) ? 5 : 60;
  ext.alarms.create(CONFIRMATION_ALARM, { delayInMinutes });
}

async function confirmationEndpoints(chainId: number): Promise<string[]> {
  const fallback = [...CHAINS[chainId].defaultEndpoints];
  const raw = await store.get<string>('pools');
  try {
    const pool = raw ? JSON.parse(raw)?.[chainId] : null;
    const endpoints = Array.isArray(pool?.endpoints)
      ? pool.endpoints.filter((endpoint: unknown): endpoint is string => typeof endpoint === 'string')
      : [];
    if (!endpoints.length) return fallback;
    const start = ((Number(pool.epoch) || 0) % endpoints.length + endpoints.length) % endpoints.length;
    return [...endpoints.slice(start), ...endpoints.slice(0, start)];
  } catch {
    return fallback;
  }
}

async function settleConfirmation(
  watch: ConfirmationWatch,
  receipt: {
    transactionHash: string;
    status: 'success' | 'reverted';
    logs: readonly { address: string; data: `0x${string}`; topics: readonly `0x${string}`[] }[];
  },
): Promise<void> {
  const key = confirmationWatchKey(watch);
  const status = receiptStatus(watch.hash, receipt);
  if (status === 'unavailable' || settlingConfirmations.has(key)) return;
  settlingConfirmations.add(key);
  try {
    await confirmationQueueWrite;
    const queued = (await readConfirmationWatches()).find((entry) => confirmationWatchKey(entry) === key);
    if (!queued) return;
    await updateStatus(watch.hash, status);
    if (status === 'confirmed') {
      await rememberTrackedTokens(
        queued.chainId,
        trackTokensForSettledReceipt(receipt.status, queued.trackOnSuccess, receipt.logs),
      ).catch(() => []);
    }
    const network = CHAINS[watch.chainId]?.name ?? `chain ${watch.chainId}`;
    const shortHash = `${watch.hash.slice(0, 10)}…${watch.hash.slice(-6)}`;
    const notify = notificationWrite.then(async () => {
      await showBrowserNotification(
        `radtx:${key}`,
        status === 'confirmed' ? 'RADWALLET · TX CONFIRMED' : 'RADWALLET · TX FAILED',
        `${network} · ${shortHash}`,
      );
      // Firefox can discard notifications created in a tight burst. Keep one
      // per transaction, but space the browser calls rather than aggregating.
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    notificationWrite = notify.catch(() => {});
    await notify;
    const remaining = await mutateConfirmationWatches((current) =>
      current.filter((entry) => confirmationWatchKey(entry) !== key));
    ext.runtime.sendMessage(
      { type: 'wallet-transaction-confirmed', chainId: watch.chainId, hash: watch.hash, status },
      () => void ext.runtime.lastError,
    );
    if (remaining.length === 0) ext.alarms.clear(CONFIRMATION_ALARM);
  } finally {
    settlingConfirmations.delete(key);
  }
}

async function watchConfirmationImmediately(watch: ConfirmationWatch, endpointHint?: string): Promise<void> {
  const key = confirmationWatchKey(watch);
  if (immediateConfirmationWatches.has(key)) return;
  immediateConfirmationWatches.add(key);
  try {
    const endpoints = await confirmationEndpoints(watch.chainId);
    const endpoint = endpointHint || endpoints[0];
    const receipt = await chainClient(endpoint, watch.chainId, 15_000)
      .waitForTransactionReceipt({
        hash: watch.hash, timeout: 120_000, confirmations: 1,
        onReplaced: event => { void observeReplacement(watch.chainId, watch.hash, event).catch(() => {}); },
      });
    await settleConfirmation(watch, receipt);
  } catch {
    // The durable alarm retries every endpoint even if this worker disappears.
  } finally {
    immediateConfirmationWatches.delete(key);
  }
}

async function checkConfirmationWatches(): Promise<void> {
  if (confirmationCheck) return confirmationCheck;
  const check = (async () => {
    await confirmationQueueWrite;
    const watches = await mutateConfirmationWatches((current) => current.filter((watch) =>
      Date.now() - watch.queuedAt <= CONFIRMATION_MAX_AGE_MS));
    for (const watch of watches) {
      try {
        const receipt = await withFailover(
          await confirmationEndpoints(watch.chainId),
          (endpoint) => chainClient(endpoint, watch.chainId, 15_000)
            .getTransactionReceipt({ hash: watch.hash }),
        );
        await settleConfirmation(watch, receipt);
      } catch {
        // A missing receipt or unreachable pool stays queued for the next alarm.
      }
    }
    const remaining = await readConfirmationWatches();
    if (remaining.length > 0) armConfirmationAlarm(remaining);
    else ext.alarms.clear(CONFIRMATION_ALARM);
  })();
  confirmationCheck = check.finally(() => { confirmationCheck = null; });
  return confirmationCheck;
}

async function enqueueConfirmation(
  chainId: number,
  hash: string,
  endpointHint?: string,
  trackOnSuccess?: unknown,
): Promise<void> {
  if (!(await supportsChain(chainId)) || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return;
  const tokens = normalizeSwapTrackTokens(trackOnSuccess);
  const watch: ConfirmationWatch = {
    chainId, hash: hash as `0x${string}`, queuedAt: Date.now(),
    ...(tokens.length ? { trackOnSuccess: tokens } : {}),
  };
  await mutateConfirmationWatches((current) => mergeConfirmationWatches(current, watch));
  armConfirmationAlarm();
  void watchConfirmationImmediately(watch, endpointHint);
}

// Recreate the alarm after browser startup: browsers may clear alarms on restart.
void (async () => {
  await confirmationQueueWrite;
  const queued = await readConfirmationWatches().catch(() => []);
  if (queued.length > 0) {
    armConfirmationAlarm();
    void checkConfirmationWatches();
  }
})();

/**
 * The result of a broadcast, with one that ended without a clear answer handed
 * back beside its hash: it is recorded and watched like any other, and then
 * reported as the failure it is.
 */
async function keepUnsure(
  send: Promise<{ hash: `0x${string}`; sent?: SentTx }>,
): Promise<{ hash: `0x${string}`; sent?: SentTx; unsure?: BroadcastUnsure }> {
  try {
    return await send;
  } catch (e) {
    if (!(e instanceof BroadcastUnsure)) throw e;
    return { hash: e.sentHash, sent: e.sent, unsure: e };
  }
}

async function recordDappTx(
  hash: string,
  chainId: number,
  origin: string,
  endpoint?: string,
  trackOnSuccess?: unknown,
): Promise<void> {
  await recordTx({ hash, chainId, kind: 'dapp', origin });
  await broadcastWalletTransaction(chainId, hash, endpoint, trackOnSuccess);
}

let trackedTokenWrite: Promise<void> = Promise.resolve();

/**
 * Merge swap outputs into the same on-device custom-token list the manual
 * ADD TOKEN flow uses. Serializing the read-modify-write prevents two approved
 * swaps landing together from erasing each other's new contract.
 */
async function rememberTrackedTokens(chainId: number, raw: unknown): Promise<KnownToken[]> {
  const candidates = Array.isArray(raw)
    ? raw.filter((token): token is KnownToken => Boolean(
      token && typeof token === 'object'
      && typeof token.address === 'string'
      && typeof token.symbol === 'string'
      && typeof token.name === 'string'
      && Number.isInteger(token.decimals),
    ))
    : [];
  if (!candidates.length) return [];
  let added: KnownToken[] = [];
  const write = trackedTokenWrite.then(() => withWindowLock('radwallet:customTokens', async () => {
    const stored = await store.get<string>('customTokens');
    let all: Record<number, KnownToken[]> = {};
    try { all = stored ? JSON.parse(stored) : {}; } catch { /* start from a valid map */ }
    const have = Array.isArray(all[chainId]) ? all[chainId] : [];
    const next = mergeTrackedTokens(have, candidates, TOKENS[chainId] ?? []);
    if (next.length === have.length) return;
    added = next.slice(have.length);
    all = { ...all, [chainId]: next };
    await store.set({ customTokens: JSON.stringify(all) });
  }));
  trackedTokenWrite = write.catch(() => {});
  await write;
  if (added.length) {
    ext.runtime.sendMessage(
      { type: 'wallet-tokens-tracked', chainId, tokens: added },
      () => void ext.runtime.lastError,
    );
  }
  return added;
}

/**
 * Tell one origin's tabs that its account set changed.
 *
 * EIP-1193 says a provider emits `accountsChanged` whenever the exposed
 * accounts change — including when the change came from the wallet rather
 * than from the page. Connecting from inside the wallet, or switching which
 * wallet a site sees, is exactly that case.
 */
function broadcastAccounts(origin: string, accounts: string[]): void {
  // The message carries the origin and EVERY tab gets it; each content script
  // then drops it unless it is that origin. Filtering here instead would need
  // the `tabs` permission to read tab URLs — that is permission to see every
  // page you have open, forever, and a content script already knows its own
  // origin for free. Telling site B about site A's accounts is exactly the
  // leak this ordering prevents.
  ext.tabs.query({}, (tabs: Array<{ id?: number }>) => {
    for (const t of tabs) {
      if (t.id === undefined) continue;
      ext.tabs.sendMessage(
        t.id, { type: 'accounts-changed', origin, accounts }, () => void ext.runtime.lastError,
      );
    }
  });
}

/**
 * Only connected sites hear about a switch. Every other open page would learn
 * that this browser has a wallet and what its user is doing in it. As with
 * accounts, the message names the origin and each content script checks it.
 * A site whose own switch request was approved is told too, connected or not.
 */
async function broadcastChainChanged(hexId: string, asked?: string): Promise<void> {
  const stored = await store.get<string>('connections');
  let map: Record<string, string[]> = {};
  try { map = stored ? JSON.parse(stored) : {}; } catch { /* nobody is connected */ }
  const origins = new Set(Object.keys(map).filter((o) => map[o]?.length));
  if (asked) origins.add(asked);
  if (!origins.size) return;
  const tabs = await new Promise<Array<{ id?: number }>>((resolve) => ext.tabs.query({}, resolve));
  for (const t of tabs) {
    if (t.id === undefined) continue;
    for (const origin of origins) {
      ext.tabs.sendMessage(t.id, { type: 'chain-changed', origin, chainId: hexId }, () => void ext.runtime.lastError);
    }
  }
}

/** Persist the receipt watch, then tell open wallet pages about the broadcast. */
async function broadcastWalletTransaction(
  chainId: number,
  hash: string,
  endpoint?: string,
  trackOnSuccess?: unknown,
): Promise<void> {
  // A notification failure must never turn an already-accepted transaction
  // into a signing error. The open page still gets its own receipt watcher.
  await enqueueConfirmation(chainId, hash, endpoint, trackOnSuccess).catch(() => {});
  ext.runtime.sendMessage(
    { type: 'wallet-transaction-broadcast', chainId, hash },
    () => void ext.runtime.lastError,
  );
}

async function proxyRpc(method: string, params: unknown[]): Promise<unknown> {
  const chainId = await selectedChain();
  if (method === 'eth_chainId') return '0x' + chainId.toString(16);
  if (method === 'net_version') return String(chainId);
  const res = await fetch(await poolEndpoint(chainId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params ?? [] }),
  });
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}

async function connectedAccounts(origin: string): Promise<string[]> {
  const connections = await store.get<string>('connections');
  const map = connections ? JSON.parse(connections) : {};
  return map[origin] ?? [];
}

async function isConnected(origin: string, address: string): Promise<boolean> {
  const exposed = await connectedAccounts(origin);
  return exposed.some((a) => sameAddress(a, address));
}

async function rememberConnection(origin: string, addresses: string[]): Promise<void> {
  const connections = await store.get<string>('connections');
  const map = connections ? JSON.parse(connections) : {};
  map[origin] = addresses;
  await store.set({ connections: JSON.stringify(map) });
}

function openApproval(id: string): void {
  ext.windows.create(
    { url: ext.runtime.getURL(`index.html?approve=${id}`), type: 'popup', width: 390, height: 680 },
    (win?: { id: number }) => {
      const error = ext.runtime.lastError;
      const entry = pending.get(id);
      if (!entry) {
        if (win) ext.windows.remove(win.id, () => void ext.runtime.lastError);
        return;
      }
      if (win && !error) { entry.windowId = win.id; return; }
      // no window means nobody can answer, and a request left here counts
      // against the site's limit for as long as this worker lives
      pending.delete(id);
      entry.sendResponse({ code: -32603, error: 'the browser did not open the approval window. try again.' });
    },
  );
}

/**
 * A page can ask in a loop, and each request opens a window. -32002 is the
 * provider error for "one of these is already open"; a dapp waits on it.
 */
const MAX_PENDING_PER_ORIGIN = 3;
const MAX_PENDING = 12;
function assertRoomForApproval(origin: string): void {
  let mine = 0;
  for (const entry of pending.values()) if (entry.request.origin === origin) mine += 1;
  if (mine >= MAX_PENDING_PER_ORIGIN || pending.size >= MAX_PENDING) {
    throw new RpcError(-32002, 'too many requests are already open. answer those first.');
  }
}

ext.windows.onRemoved.addListener((windowId: number) => {
  for (const [id, entry] of pending) {
    if (entry.windowId !== windowId) continue;
    // Closing the browser window is a user decision, just like REFUSE. Delete
    // first so a simultaneous resolve message cannot answer the dapp twice.
    pending.delete(id);
    entry.sendResponse({ code: 4001, error: 'approval window closed. user refused.' });
    return;
  }
});

/**
 * Resolve the exact account that signs for this request.
 * No default signer exists for dapps: a missing `from`/address used to fall
 * through to wallet 0, which is precisely the wrong fail-open behavior.
 */
function resolveSigner(from: unknown) {
  const held = open();
  const addr = hexAddr(from);
  if (!addr) throw new RpcError(4100, 'request did not name an explicit signer address. refused.');
  const hit = listAccounts(held).find((a) => sameAddress(a.address, addr));
  if (!hit) throw new RpcError(4100, `signer ${addr} is not one of your wallets. refused.`);
  return hit;
}

async function resolveConnectedSigner(origin: string, from: unknown) {
  const hit = resolveSigner(from);
  if (!(await isConnected(origin, hit.address))) {
    throw new RpcError(4100, `site is not connected to signer ${hit.address}. refused.`);
  }
  return hit;
}

function requestedSigner(method: string, params: unknown[]): `0x${string}` | null {
  if (method === 'personal_sign') return hexAddr(params?.[1]);
  if (method === 'eth_signTypedData_v4' || method === 'eth_signTypedData_v3') return hexAddr(params?.[0]);
  if (method === 'eth_sendTransaction') return hexAddr((params?.[0] as DappTxRequest | undefined)?.from);
  return null;
}

/**
 * The single strict reading of a request's params (see core/request.ts).
 * Only the two shapes whose contents decide what gets signed are rewritten;
 * a refusal travels back to the site as -32602.
 */
function canonicalRequestParams(method: string, params: unknown[], chainId: number): unknown[] {
  if (method === 'eth_sendTransaction') {
    return [canonicalizeDappTx(params[0], chainId)];
  }
  if (method === 'eth_signTypedData_v4' || method === 'eth_signTypedData_v3') {
    return [params[0], canonicalizeTypedData(params[1], chainId)];
  }
  if (method === 'personal_sign') {
    return [canonicalizePersonalSign(params[0]), ...params.slice(1)];
  }
  return params;
}

async function assertApprovalRequestAllowed(origin: string, method: string, params: unknown[]): Promise<void> {
  if (method === 'eth_requestAccounts') return;
  const addr = requestedSigner(method, params);
  if (!addr) throw new RpcError(4100, `${method} requires an explicit connected signer address`);
  if (!(await isConnected(origin, addr))) {
    throw new RpcError(4100, `site is not connected to signer ${addr}. refused.`);
  }
}

async function approvalChain(request: any): Promise<number> {
  const chainId = Number(request.chainId);
  if (!(await supportsChain(chainId))) throw new Error('approval was created for an unknown chain');
  return chainId;
}

async function assertChainUnchanged(request: any): Promise<number> {
  const chainId = await approvalChain(request);
  const now = await selectedChain();
  if (now !== chainId) {
    throw new RpcError(4001, `chain changed after approval opened (${chainId} -> ${now}). refused.`);
  }
  return chainId;
}

/** Perform the signing operation for an approved dapp request. */
async function performApproved(
  request: any,
  override?: {
    tx?: DappTxRequest;
    address?: string;
  },
  autoTrack?: unknown,
  gasSeen?: unknown,
  feeSeen?: unknown,
): Promise<unknown> {
  const method = request.method as string;
  if (method === 'wallet_switchEthereumChain') {
    if ((await connectedAccounts(request.origin)).length === 0) {
      throw new RpcError(4100, 'site is no longer connected, so it cannot switch chains');
    }
    const wanted = parseInt(request.params?.[0]?.chainId ?? '0x0', 16);
    if (!(await supportsChain(wanted))) throw new RpcError(4902, `chain ${wanted} not supported. ${knownChains()}`);
    if ((await selectedChain()) === wanted) return null;
    await store.set({ chainId: String(wanted) });
    const hexId = `0x${wanted.toString(16)}`;
    // before the answer, so the site hears both in order
    await broadcastChainChanged(hexId, request.origin);
    ext.runtime.sendMessage({ type: 'wallet-chain-changed', chainId: wanted }, () => void ext.runtime.lastError);
    return null;
  }
  if (method === 'eth_requestAccounts') {
    const accounts = listAccounts(open());
    const wanted = override?.address ? hexAddr(override.address) : accounts[0]?.address;
    if (!wanted) throw new RpcError(4100, 'connect did not name one of your wallets. refused.');
    const hit = accounts.find((a) => sameAddress(a.address, wanted));
    if (!hit) throw new RpcError(4100, `connect address ${wanted} is not one of your wallets. refused.`);
    await rememberConnection(request.origin, [hit.address]);
    return [hit.address];
  }
  if (method === 'personal_sign') {
    // params: [message, address]
    const [message, addr] = request.params as [string, string | undefined];
    const account = await resolveConnectedSigner(request.origin, addr);
    const m = message.startsWith('0x') ? { raw: message as `0x${string}` } : message;
    return signer(account.index).signMessage({ message: m });
  }
  if (method === 'eth_signTypedData_v4' || method === 'eth_signTypedData_v3') {
    // params: [address, typedDataJson]
    const [addr, typedJson] = request.params as [string | undefined, string];
    const account = await resolveConnectedSigner(request.origin, addr);
    return signer(account.index).signTypedData(JSON.parse(typedJson));
  }
  if (method === 'eth_sendTransaction') {
    const original = (request.params?.[0] ?? {}) as DappTxRequest;
    // Strip site-supplied nonce and fees from both the request and the override.
    // A site's own gas limit never reaches the signer when the request came from
    // the site itself: the preview priced the node's estimate, so the limit is
    // chosen from that estimate too.
    const tx: DappTxRequest = override?.tx
      ? sanitizeDappTx(override.tx)
      : dropSiteGas(sanitizeDappTx(original));
    // from OUR window, after everything the site sent has been stripped
    if (typeof gasSeen === 'string' && /^0x[0-9a-f]+$/i.test(gasSeen)) tx.gasSeen = gasSeen as `0x${string}`;
    if (typeof feeSeen === 'string' && /^0x[0-9a-f]+$/i.test(feeSeen)) tx.feeSeen = feeSeen as `0x${string}`;
    const account = await resolveConnectedSigner(request.origin, original.from);
    const chainId = await assertChainUnchanged(request);
    // a dapp does not get to choose the nonce or the fees: picking a nonce
    // lets a site replace a transaction you already signed
    const endpoint = typeof request.endpoint === 'string' ? request.endpoint : await poolEndpoint(chainId);
    const send = sendDappTxDetailed(endpoint, signer(account.index), tx, chainId);
    const { hash, sent, unsure } = await keepUnsure(send);
    if (sent) await rememberSent(sent).catch(() => undefined);
    // The simulation named these as positive ERC-20 outputs of a trade. Track
    // them only after the durable receipt watcher sees this hash succeed.
    await recordDappTx(
      hash,
      chainId,
      request.origin,
      endpoint,
      normalizeSwapTrackTokens(autoTrack, account.address, 'bind'),
    ).catch(() => {}); // A local history error must not hide an accepted hash.
    // recorded either way; the site still hears that the node did not confirm it
    if (unsure) throw unsure;
    return hash;
  }
  throw new Error(`cannot perform ${method}`);
}

// --------------------------------------------------------------- messages --
ext.runtime.onMessage.addListener((msg: any, sender: any, sendResponse: (r: any) => void) => {
  // ---- owner-selected network (from our own wallet UI only) ----
  // A direct Settings/Home switch updates the provider just as a dapp-approved
  // EIP-3326 switch does. Without this bridge, an already-open site retained
  // the previous `eth_chainId` until it reloaded, even though the wallet had
  // moved to a valid local network such as Anvil 31337.
  if (msg?.type === 'wallet-select-chain') {
    if (!isWalletPageSender(sender)) {
      sendResponse({ error: 'network selection is wallet-internal' });
      return false;
    }
    (async () => {
      try {
        const wanted = Number(msg.chainId);
        if (!Number.isSafeInteger(wanted) || !(await supportsChain(wanted))) {
          throw new Error('that network is not configured in RADWALLET');
        }
        await store.set({ chainId: String(wanted) });
        const hexId = `0x${wanted.toString(16)}`;
        void broadcastChainChanged(hexId);
        ext.runtime.sendMessage({ type: 'wallet-chain-changed', chainId: wanted }, () => void ext.runtime.lastError);
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ error: error instanceof Error ? error.message : String(error) });
      }
    })();
    return true;
  }

  // ---- session API (from our own UI pages only) ----
  if (typeof msg?.t === 'string' && msg.t.startsWith('sess.')) {
    if (!isWalletPageSender(sender)) {
      sendResponse({ error: 'session API is wallet-internal' });
      return false;
    }
    (async () => {
      try {
        // A worker that just woke up authenticates and decrypts the opaque
        // browser-session envelope before it answers any session call.
        await ready;
        if (msg.t === 'sess.exportVaultFile' || msg.t === 'sess.restoreVaultFile') {
          sendResponse(await inVaultQueue(() => runVaultFile(msg, async () => !sessionStatus().locked)));
          return;
        }
        switch (msg.t) {
          case 'sess.status':
            sendResponse(sessionStatus());
            break;
          case 'sess.unlock': { const locks = lockCount; await inVaultQueue(async () => {
            const minutes = checkedAutoLockMinutes(msg.autoLockMin ?? 15);
            // The vault is read from storage, never taken from the page. A page
            // reads its copy once at boot; a second wallet window that imported
            // a key in the meantime made that copy stale, and unlocking with it
            // produced a session without the key, whose next edit re-sealed the
            // stale secret over the newer vault (measured in a real extension).
            const opened = await openStoredVault(msg.password);
            refuseIfLockedSince(locks);
            sessionGen += 1;
            sessionExpiresAt = Date.now() + minutes * 60_000;
            secret = opened.secret;
            vaultKey = opened.vaultKey;
            // pre-multi-wallet installs mirrored the account count in plaintext
            // storage; fold it in once, then let the vault carry it
            const saved = Number((await store.get<string>('accountCount')) ?? '0');
            const first = opened.secret.seeds[0];
            while (first && saved > first.accounts.length) first.accounts.push({ labels: [] });
            autoLockMin = minutes;
            try {
              await beginSessionCache();
              await armAutoLock();
            } catch {
              await forgetSession(false);
              throw new Error('unlock failed: this browser blocked the wallet\'s storage. restart the browser and try again.');
            }
            // the envelope can have been written after the lock cleared it
            if (locks !== lockCount) await forgetSession(false);
            refuseIfLockedSince(locks);
            sendResponse(sessionStatus());
          }); }
            break;
          case 'sess.create': { const locks = lockCount; await inVaultQueue(async () => {
            const minutes = checkedAutoLockMinutes(msg.autoLockMin ?? 15);
            // A wallet window left open on the welcome screen does not know a
            // vault has been made since. Creating over it replaced the vault,
            // and the first wallet could no longer be opened with its password.
            if ((await readVault()).blob) {
              throw new Error(VAULT_EXISTS);
            }
            try {
              const derived = await newVaultKey(msg.password);
              refuseIfLockedSince(locks);
              vaultKey = derived;
              sessionExpiresAt = Date.now() + minutes * 60_000;
              secret = secretFrom(msg.init);
              autoLockMin = minutes;
              try {
                await beginSessionCache();
              } catch {
                throw new Error('wallet not created: this browser blocked the wallet\'s storage. nothing was saved.');
              }
              refuseIfLockedSince(locks);
              sendResponse(await write(secret));
            } catch (e) {
              // A create that failed must not leave an unlocked session with an
              // address and no vault on disk: it would look like a wallet until
              // the worker is evicted and then be gone.
              await forgetSession(false);
              throw e;
            }
          }); }
            break;
          case 'sess.setConnection': {
            // wallet-initiated connect / switch / disconnect. The sender check
            // above already refused anything that is not our own UI.
            const origin = String(msg.origin ?? '');
            if (!/^https?:\/\//.test(origin)) throw new Error('that is not a site');
            const raw = await store.get<string>('connections');
            const map = raw ? JSON.parse(raw) : {};
            const next: string[] = Array.isArray(msg.addresses) ? msg.addresses : [];
            if (next.length) map[origin] = next;
            else delete map[origin];
            await store.set({ connections: JSON.stringify(map) });
            broadcastAccounts(origin, next);
            sendResponse({ ok: true, connections: map });
            break;
          }
          case 'sess.lock':
            ext.alarms.clear('radlock');
            await forgetSession();
            sendResponse({});
            break;
          case 'sess.setAutoLock': {
            const minutes = checkedAutoLockMinutes(msg.minutes);
            open();
            autoLockMin = minutes;
            await armAutoLock();
            sendResponse({});
            break;
          }
          case 'sess.addAccount':
            sendResponse(await editVault((s) => addHdAccount(s, currentGroup(s, msg.groupId, msg.address))));
            break;
          case 'sess.addSeed':
            sendResponse(await editVault((s) => addSeedGroup(s, msg.mnemonic, msg.nick)));
            break;
          case 'sess.importKey':
            sendResponse(await editVault((s) => addImportedKey(s, msg.privateKey, msg.nick)));
            break;
          case 'sess.editAccount':
            sendResponse(await editVault((s) => editAccount(s, currentIndex(s, msg.index, msg.address), msg.patch)));
            break;
          case 'sess.renameGroup':
            sendResponse(await editVault((s) => renameGroup(s, currentGroup(s, msg.groupId, msg.address), msg.nick)));
            break;
          case 'sess.forgetGroup':
            sendResponse(await editVault((s) => removeSeedGroup(s, currentGroup(s, msg.groupId, msg.address))));
            break;
          case 'sess.forgetAccount':
            sendResponse(await editVault((s) => removeImported(s, currentIndex(s, msg.index, msg.address))));
            break;
          /*
            REVEALS. These deliberately do NOT read the unlocked session: they
            open the sealed vault with the password typed a moment ago, so a
            wallet someone else left unlocked still cannot be exported by
            walking up to it, and a wrong password fails as a wrong password.
            Nothing is cached, logged, or kept — the secret is returned once
            and this worker forgets it the moment the message is answered.
            The sealed vault is read from storage here, not taken from the page:
            a page's copy can be older than the disk's.
          */
          case 'sess.revealKey': {
            const secret = normalizeSecret(await openVault<VaultSecret>(await sealedVaultOnDisk(), msg.password));
            sendResponse({ secret: privateKeyAt(secret, currentIndex(secret, msg.index, msg.address)) });
            break;
          }
          case 'sess.revealPhrase': {
            const secret = normalizeSecret(await openVault<VaultSecret>(await sealedVaultOnDisk(), msg.password));
            const m = mnemonicOfGroup(secret, currentGroup(secret, msg.groupId, msg.address));
            if (!m) throw new Error('that group has no seed phrase');
            sendResponse({ secret: m });
            break;
          }
          case 'sess.verifyBackup':
            sendResponse({ matches: await verifyStoredBackup(msg.salt, msg.target, msg.password, msg.attempt) });
            break;
          case 'sess.signMessage': {
            const m = (msg.message as string).startsWith('0x')
              ? { raw: msg.message as `0x${string}` }
              : (msg.message as string);
            sendResponse({ sig: await signer(msg.index).signMessage({ message: m }) });
            break;
          }
          case 'sess.signTypedData':
            sendResponse({ sig: await signer(msg.index).signTypedData(JSON.parse(msg.typedJson)) });
            break;
          case 'sess.sendTx': {
            const account = signer(msg.index);
            const { hash, sent, unsure } = await keepUnsure(
              sendDappTxDetailed(msg.endpoint, account, msg.tx, msg.chainId));
            if (sent) await rememberSent(sent).catch(() => undefined);
            if (msg.record) {
              await recordTx({
                hash, chainId: msg.chainId, kind: msg.record.kind === 'swap' ? 'swap' : 'send',
                ...(typeof msg.record.to === 'string' ? { to: msg.record.to } : {}),
                ...(msg.record.replacement === 'speed-up' || msg.record.replacement === 'cancel'
                  ? { replacement: msg.record.replacement } : {}),
              }).catch(() => undefined);
            }
            await broadcastWalletTransaction(
              msg.chainId,
              hash,
              msg.endpoint,
              normalizeSwapTrackTokens(msg.trackOnSuccess, account.address, 'bind'),
            );
            if (unsure) throw unsure;
            sendResponse({ hash });
            break;
          }
          case 'sess.scanStealth': {
            sendResponse(await scanStealthWire(stealthKeys(msg.index), msg.endpoints, msg.from, msg.to));
            break;
          }
          case 'sess.findStealth': {
            sendResponse({ payments: await findStealthWire(stealthKeys(msg.index), msg.endpoints, msg.hash) });
            break;
          }
          case 'sess.sweepStealth': {
            const { hash, sent, unsure } = await keepUnsure(
              sweepStealth(msg.endpoint, stealthKeys(msg.index), msg.plan));
            if (sent) await rememberSent(sent).catch(() => undefined);
            await recordTx({ hash, chainId: 1, kind: 'stealth', to: msg.plan.tx.to }).catch(() => undefined);
            await broadcastWalletTransaction(1, hash, msg.endpoint);
            if (unsure) throw unsure;
            sendResponse({ hash });
            break;
          }
          default:
            sendResponse({ error: `unknown session call ${msg.t}` });
        }
      } catch (e) {
        const sentHash = maybeSentHash(e);
        sendResponse({ error: e instanceof Error ? e.message : String(e), ...(sentHash ? { sentHash } : {}) });
      }
    })();
    return true;
  }

  // ---- approval UI handshake ----
  if (msg?.type === 'get-approval') {
    if (!isWalletPageSender(sender)) {
      sendResponse({ error: 'approval API is wallet-internal' });
      return false;
    }
    const entry = pending.get(msg.id);
    sendResponse(entry ? entry.request : null);
    return false;
  }
  if (msg?.type === 'resolve-approval') {
    if (!isWalletPageSender(sender)) {
      sendResponse({ error: 'approval API is wallet-internal' });
      return false;
    }
    const entry = pending.get(msg.id);
    if (!entry) {
      sendResponse({ ok: false, code: 4900, error: 'This approval has expired. Check activity before retrying.' });
      return false;
    }
    pending.delete(msg.id);
    (async () => {
      let outcome: {
        ok: boolean;
        result?: unknown;
        error?: string;
        code?: number;
      } = { ok: false };
      try {
        if (msg.refuse) {
          // 4001 is EIP-1193 for "the user said no". Dapps use it to stop
          // retrying and put their connect button back, instead of showing a
          // spinner over an error they can't classify.
          outcome = { ok: false, code: 4001, error: msg.reason ?? 'user refused. rad.' };
          entry.sendResponse(outcome);
        } else {
          await ready;
          const result = await performApproved(entry.request, msg.override, msg.autoTrack, msg.gasSeen, msg.feeSeen);
          entry.sendResponse({ result });
          outcome = { ok: true, result };
        }
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        const code = (e as any)?.code;
        entry.sendResponse({ code, error });
        outcome = { ok: false, code, error };
      }
      sendResponse(outcome);
    })();
    return true;
  }

  return false;
});

// A one-shot response callback can disappear while the user is reading the
// prompt. A port ties the pending request to its document. Heartbeats have no
// authority to create a new request, extend auto-lock, or repeat an action.
ext.runtime.onConnect.addListener((port: any) => {
  if (port.name !== 'radwallet-rpc') return;
  let started = false;
  let finished = false;
  let approvalId: string | undefined;
  port.onDisconnect.addListener(() => {
    finished = true;
    if (!approvalId) return;
    const entry = pending.get(approvalId);
    pending.delete(approvalId);
    if (entry?.windowId != null) ext.windows.remove(entry.windowId, () => void ext.runtime.lastError);
  });
  function sendResponse(reply: unknown) {
    if (finished) return;
    finished = true;
    try { port.postMessage(reply); } catch { /* the document left */ }
  }
  port.onMessage.addListener((msg: any) => {
    if (started || finished || msg?.type !== 'rpc-request') return;
    started = true;
    const sender = port.sender;
    const { method, params } = msg;
    function prompt(origin: string, params: unknown[], chainId: number, endpoint: string) {
      if (finished) return;
      const id = approvalId = crypto.randomUUID();
      pending.set(id, {
        request: { id, origin, method, params, chainId, endpoint }, sendResponse, windowId: null,
      });
      openApproval(id);
    }
    (async () => {
      try {
        const origin = originFromSender(sender);
        if (READONLY.has(method)) {
          if (!DISCOVERY_READONLY.has(method) && (await connectedAccounts(origin)).length === 0) {
            throw new RpcError(4100, `${method} is only available after this site is connected`);
          }
          sendResponse({ result: await proxyRpc(method, params) });
          return;
        }
        if (method === 'eth_accounts') {
          sendResponse({ result: await connectedAccounts(origin) });
          return;
        }
        // EIP-3326 / EIP-3085. Unknown chains still get 4902 and page-supplied
        // RPC URLs are never adopted. A site-requested chain switch gets its own
        // wallet approval; silently changing the chain underneath an open
        // signing prompt would change what that prompt means.
        if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') {
          const wanted = parseInt((params?.[0] as any)?.chainId ?? '0x0', 16);
          // A site that is not connected gets the same answer for a network the
          // owner added as for one that does not exist, or it could ask for
          // chain ids one by one and learn which private networks are set up.
          const connected = (await connectedAccounts(origin)).length > 0;
          if (!(await supportsChain(wanted)) || (!connected && !isBundledChain(wanted))) {
            sendResponse({
              // 4902 tells a dapp "unrecognised chain" — the standard cue to
              // offer wallet_addEthereumChain, which we answer the same way.
              code: 4902,
              error: method === 'wallet_addEthereumChain'
                ? `chain ${wanted} is not configured in RADWALLET, and RADWALLET does not take RPC endpoints from a website. ${knownChains()}`
                : `chain ${wanted} not supported. ${knownChains()}`,
            });
            return;
          }
          if (!connected) {
            throw new RpcError(4100, 'site is not connected, so it cannot ask to switch chains');
          }
          // addChain is only acknowledgement for chains already bundled by
          // the wallet. We deliberately ignore the website's RPC URLs.
          if (method === 'wallet_addEthereumChain') {
            sendResponse({ result: null });
            return;
          }
          const current = await selectedChain();
          if (current === wanted) {
            sendResponse({ result: null });
            return;
          }
          const endpoint = await poolEndpoint(current);
          // after the last await, so a burst cannot all pass at once
          if (pending.size > 0) {
            throw new RpcError(4001, 'finish or refuse the open wallet request before switching chains');
          }
          prompt(origin, params, current, endpoint);
          return;
        }
        if (APPROVAL_METHODS.has(method)) {
          if (method === 'eth_requestAccounts') {
            const existing = await connectedAccounts(origin);
            if (existing.length) {
              sendResponse({ result: existing });
              return;
            }
          }
          const chainId = await selectedChain();
          // The request is read ONCE, here, and refused if it is not exactly
          // what EIP-1193 allows. The window previews it, the simulator runs
          // it and the signer signs it, all from this one canonical copy.
          const canonicalParams = canonicalRequestParams(method, params ?? [], chainId);
          if (method !== 'eth_requestAccounts') {
            await assertApprovalRequestAllowed(origin, method, canonicalParams);
          }
          const endpoint = await poolEndpoint(chainId);
          // after the last await, so a burst cannot all pass at once
          assertRoomForApproval(origin);
          prompt(origin, canonicalParams, chainId, endpoint);
          return;
        }
        // 4200: EIP-1193's "the wallet does not do this method"
        sendResponse({ code: 4200, error: `method ${method} not supported (yet)` });
      } catch (e) {
        sendResponse({ code: (e as any)?.code, error: e instanceof Error ? e.message : String(e) });
      }
    })();
  });
});
