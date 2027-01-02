import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentIndex, generateStealthAddress, listAccounts, planStealthSweep, normalizeSecret, openVault, removeImported, sealVault, type VaultSecret } from '@radwallet/core';

// two tabs of the web app: one storage, two sessions
const disk = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { value: {
  getItem: (k: string) => disk.get(k) ?? null,
  setItem: (k: string, v: string) => { disk.set(k, v); },
  removeItem: (k: string) => { disk.delete(k); },
} });
const { LocalSession } = await import('../src/session.js');
const { openStoredVault, writeVault } = await import('../src/storage.js');

const PASSWORD = 'correct horse battery staple';
const PHRASE = 'test test test test test test test test test test test junk';
const KEY = `0x${'11'.repeat(32)}`;
const KEY2 = `0x${'22'.repeat(32)}`;
const blob = () => JSON.parse(disk.get('vault')!);
const onDisk = async () => listAccounts(normalizeSecret(await openVault<VaultSecret>(blob(), PASSWORD))).map((a) => a.address);
const settle = () => new Promise((done) => setTimeout(done, 60));

async function twoTabs() {
  disk.clear();
  const a = new LocalSession();
  const b = new LocalSession();
  await a.create({ mnemonic: PHRASE }, PASSWORD, 15);
  await b.unlock(blob(), PASSWORD, 15);
  return { a, b };
}

test('two tabs: an edit in the older tab keeps a key the other tab imported', async () => {
  const { a, b } = await twoTabs();
  const imported = (await a.importKey(KEY)).status.accounts[1].address;
  await b.renameGroup('s1', 'one').catch(async () => b.editAccount(0, { nick: 'one' }));
  await b.editAccount(0, { nick: 'two' });
  assert.ok((await onDisk()).includes(imported));
});

test('two tabs: edits at the same moment are both kept', async () => {
  const { a, b } = await twoTabs();
  await Promise.all([a.importKey(KEY), b.importKey(KEY2)]);
  assert.equal((await onDisk()).length, 3);
});

test('two tabs: the other tab learns of a change, and of a lock', async () => {
  const { a, b } = await twoTabs();
  let seen = 0; let locked = 0;
  b.onChanged = (st) => { seen = st.accounts.length; };
  b.onLockedElsewhere = () => { locked++; };
  await a.importKey(KEY);
  await settle();
  assert.equal(seen, 2);
  await a.lock();
  await settle();
  assert.equal(locked, 1);
  assert.equal((await b.status()).locked, true);
  await assert.rejects(b.signMessage(0, 'hi'), /locked/);
});

test('a stale list never forgets somebody else\'s key', async () => {
  const { a, b } = await twoTabs();
  await a.importKey(KEY);
  const list = (await a.importKey(KEY2)).status.accounts;
  await a.forgetAccount(1, list[1].address);
  // tab b still thinks index 1 is the key that is gone
  await assert.rejects(b.forgetAccount(1, list[1].address), /changed in another window/);
  assert.ok((await onDisk()).includes(list[2].address));
  await b.editAccount(2, { nick: 'found' }, list[2].address);
  assert.equal((await b.status()).accounts[1].label, 'found');
});

test('the session ends at its deadline even if the timer never ran', async (t) => {
  const { a } = await twoTabs();
  let told = 0;
  a.onAutoLock = () => { told++; };
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 16 * 60_000);
  await assert.rejects(a.signMessage(0, 'hi'), /locked/);
  assert.equal((await a.status()).locked, true);
  assert.equal(told, 1);
});

test('a lock during an edit wins, and the vault stays as it was', async () => {
  const { a } = await twoTabs();
  const edit = a.importKey(KEY);
  await a.lock();
  await assert.rejects(edit, /locked/);
  assert.equal((await a.status()).locked, true);
  assert.equal((await onDisk()).length, 1);
});

test('the last wallet cannot be forgotten, and an emptied vault opens from its last copy', async () => {
  disk.clear();
  const a = new LocalSession();
  const w = await a.create({ privateKey: KEY }, PASSWORD, 15);
  await assert.rejects(a.forgetAccount(0), /last wallet/);
  assert.throws(() => removeImported({ seeds: [], imported: [{ privateKey: KEY }] } as never, 0), /last wallet/);
  // what an older build left behind
  disk.set('vaultPrev', disk.get('vault')!);
  disk.set('vault', JSON.stringify(await sealVault({ seeds: [], imported: [] }, PASSWORD)));
  const opened = await openStoredVault(PASSWORD);
  assert.equal(listAccounts(opened.secret)[0].address, w.status.accounts[0].address);
  assert.equal(currentIndex(opened.secret, 7, w.status.accounts[0].address), 0);
  // and the next edit must build on the recovered key, not on the empty vault
  const b = new LocalSession();
  await b.unlock({} as never, PASSWORD, 15);
  await b.importKey(`0x${'5'.repeat(64)}`);
  const after = listAccounts((await openStoredVault(PASSWORD)).secret).map((x) => x.address);
  assert.equal(after.length, 2);
  assert.ok(after.includes(w.status.accounts[0].address), 'the recovered key survives an edit');
});

test('a lock that lands while the vault is being opened wins', async () => {
  const { a, b } = await twoTabs();
  await b.lock();
  const opening = b.unlock(blob(), PASSWORD, 15);
  await b.lock();
  await assert.rejects(opening, /locked while it was opening/);
  assert.equal((await b.status()).locked, true);
  // the same from another tab, which this one hears while it holds no secret
  const again = b.unlock(blob(), PASSWORD, 15);
  await a.lock();
  await assert.rejects(again, /locked while it was opening/);
  assert.equal((await b.status()).locked, true);
  await b.unlock(blob(), PASSWORD, 15);
  assert.equal((await b.status()).locked, false);

  disk.clear();
  const c = new LocalSession();
  const making = c.create({ mnemonic: PHRASE }, PASSWORD, 15);
  await c.lock();
  await assert.rejects(making, /locked while it was opening/);
  assert.equal(disk.has('vault'), false, 'a create that lost to a lock leaves no vault');

  // and one that lands during the write to disk
  const d = new LocalSession();
  const set = disk.set.bind(disk);
  disk.set = (k, v) => { if (k === 'vault') void d.lock(); return set(k, v); };
  try { await assert.rejects(d.create({ mnemonic: PHRASE }, PASSWORD, 15), /locked while it was opening/); } finally { disk.set = set; }
  assert.equal((await d.status()).locked, true);
  assert.equal(disk.has('vault'), true);
});

test('a damaged vault never replaces the good backup', async () => {
  const { a } = await twoTabs();
  await a.importKey(KEY);
  const good = disk.get('vaultPrev')!;
  const current = blob();
  for (const junk of ['{"cut off', '{}', 'null']) {
    disk.set('vault', junk);
    await writeVault(current);
    assert.equal(disk.get('vaultPrev'), good);
    assert.deepEqual(blob(), current);
  }
});

test('the web app records what it signed for a stealth sweep, also when the answer is in doubt', async (t) => {
  const { a } = await twoTabs();
  const [meta] = Object.values((await a.status()).stealthMetas);
  const payment = generateStealthAddress(meta);
  let reply: unknown;
  t.mock.method(globalThis, 'fetch', async (_u: unknown, init: { body: string }) => {
    const { id, method } = JSON.parse(init.body);
    const result = ({
      eth_getBalance: '0xde0b6b3a7640000', eth_maxPriorityFeePerGas: '0x1', eth_chainId: '0x1', eth_getTransactionCount: '0x3',
      eth_getBlockByNumber: { number: '0x1', timestamp: '0x1', baseFeePerGas: '0x3b9aca00', transactions: [] },
      eth_sendRawTransaction: reply,
    } as Record<string, unknown>)[method] ?? null;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });
  });
  const plan = await planStealthSweep(['https://node.test'], payment, (await a.status()).accounts[0].address);
  for (reply of [`0x${'11'.repeat(32)}`, 'not a hash']) {
    disk.delete('sentTxs');
    await a.sweepStealth(0, 'https://node.test', plan).catch((e) => assert.ok(e.sentHash));
    const [sent] = JSON.parse(disk.get('sentTxs') ?? '[]');
    assert.deepEqual([sent?.from.toLowerCase(), sent?.nonce], [payment.stealthAddress.toLowerCase(), 3]);
  }
});

test('a backup check needs fresh authorization and matches exactly one source', async () => {
  const { a } = await twoTabs();
  const { vault, status } = await a.importKey(KEY);
  const [hd, key] = status.accounts;
  assert.equal(status.seedLengths?.[hd.groupId], 12);
  const check = (target: typeof hd, full: string) => a.verifyBackup(vault.salt, target, PASSWORD, { full });
  await assert.rejects(a.verifyBackup(vault.salt, hd, 'wrong password', { full: PHRASE }));
  await assert.rejects(a.verifyBackup('different-vault', hd, PASSWORD, { full: PHRASE }), /changed/);
  assert.ok(await check(hd, PHRASE.toUpperCase().replaceAll(' ', '\n')));
  assert.equal(await check(hd, KEY), false);
  assert.equal(await check(key, PHRASE), false);
  assert.equal(await check(key, KEY2), false);
  assert.ok(await check(key, KEY.slice(2)));
  const sample = { positions: [0, 4, 11], words: ['test', 'test', 'junk'] };
  assert.ok(await a.verifyBackup(vault.salt, hd, PASSWORD, sample));
  assert.equal(await a.verifyBackup(vault.salt, key, PASSWORD, sample), false);
  await a.forgetAccount(key.index, key.address);
  await assert.rejects(check(key, KEY), /changed/);
  assert.ok(!JSON.stringify([...disk]).includes(PHRASE));
  assert.ok(!JSON.stringify([...disk]).includes(KEY));
});

test('word challenges use three distinct positions across all supported seed lengths', async t => {
  const { wordPositions, wordsMatch } = await import('../src/backup-check.js');
  t.mock.method(crypto, 'getRandomValues', (xs: Uint32Array) => xs.fill(0xffffffff));
  for (const n of [12, 15, 18, 21, 24]) {
    assert.deepEqual(wordPositions(n), [n - 3, n - 2, n - 1]);
  }
  assert.throws(() => wordPositions(0));
  for (const positions of [[], [1, 1, 1], [1, 2, 12], [-1, 2, 3], [1, 2, 11]]) {
    assert.equal(wordsMatch(PHRASE, { positions, words: ['test', 'test', 'test'] }), false);
  }
});

test('backup marks use vault, first address and key type, never a mutable group index', async () => {
  const { backupId, updateBackupChecks, readBackupChecks } = await import('../src/backup-check.js');
  const { a } = await twoTabs();
  const { vault, status } = await a.importKey(KEY);
  const [hd, key] = status.accounts;
  const salt = vault.salt;
  const sameKey = { kind: 'imported' as const, address: hd.address };
  const wordId = backupId(hd);
  const keyId = backupId(key);
  disk.set('backupChecks', 'malformed');
  assert.deepEqual(await readBackupChecks(salt), {});
  await Promise.all([updateBackupChecks(salt, [hd], 'sample'), updateBackupChecks(salt, [key], 'full')]);
  assert.deepEqual(await readBackupChecks(salt), { [wordId]: 'sample', [keyId]: 'full' });
  assert.equal((await readBackupChecks(salt))[backupId(sameKey)], undefined);
  await updateBackupChecks(salt, [hd], 'full');
  await updateBackupChecks(salt, [hd], 'sample');
  await updateBackupChecks(salt, [key]);
  assert.deepEqual(await readBackupChecks(salt), { [wordId]: 'full' });
  assert.deepEqual(await readBackupChecks('different-vault'), {});
  await assert.rejects(updateBackupChecks('different-vault', [hd], 'full'), /changed/);
  const stored = JSON.parse(disk.get('backupChecks')!);
  assert.deepEqual(stored, { salt, checks: { [wordId]: 'full' } });
});
