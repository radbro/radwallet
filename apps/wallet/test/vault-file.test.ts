import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addImportedKey, addSeedGroup, listAccounts, newSecret, openVault, privateKeyAt, sealVault } from '@radwallet/core';
import { runVaultFile, VAULT_FILE_LIMIT } from '../src/session-vault-file.js';
import { withVaultLock } from '../src/storage.js';
import { vaultFile, vaultFilesAvailable } from '../src/session.js';

const disk = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { value: {
  getItem: (key: string) => disk.get(key) ?? null,
  setItem: (key: string, value: string) => disk.set(key, value),
  removeItem: (key: string) => disk.delete(key),
} });

const password = 'test vault file password';
const phrase = 'test test test test test test test test test test test junk';
const second = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const key = '0x' + '11'.repeat(32);
const save = (pw = password, unlocked = true) =>
  withVaultLock(() => runVaultFile({ t: 'sess.exportVaultFile', password: pw }, async () => unlocked));
const restore = (file: string, pw = password) =>
  withVaultLock(() => runVaultFile({ t: 'sess.restoreVaultFile', password: pw, file }, async () => false));
const encrypt = async (raw: unknown) => JSON.stringify(await sealVault(raw, password));
const read = async () => openVault<ReturnType<typeof newSecret>>(JSON.parse(disk.get('vault')!), password);

test('localStorage fallback cannot export or restore a wallet', async () => {
  disk.clear();
  assert.equal(vaultFilesAvailable(), false);
  await assert.rejects(vaultFile({ t: 'sess.exportVaultFile', password }), /exclusive access/);
  const file = await encrypt(newSecret(phrase));
  await assert.rejects(vaultFile({ t: 'sess.restoreVaultFile', file, password }), /exclusive access/);
  assert.equal(disk.size, 0);
});

test('round trip preserves every signer and label, excludes settings and permissions, and requires the password', async () => {
  disk.clear();
  const mixed = addImportedKey(addSeedGroup(newSecret(phrase), second, 'second seed'), key, 'loose');
  mixed.seeds[0].accounts.push({ nick: 'savings', labels: ['one', 'two'] });
  mixed.imported[0].labels = ['import'];
  const original = await encrypt(mixed);
  disk.set('vault', original);
  disk.set('prefs', 'private setting');
  disk.set('connections', 'site grants');
  await assert.rejects(save('wrong password'), /Wrong password/);
  await assert.rejects(save(password, false), /locked/);
  const file = (await save()).file!;
  assert.deepEqual(Object.keys(JSON.parse(file)).sort(), ['ct', 'iters', 'iv', 'kdf', 'salt', 'v']);
  for (const secret of [password, phrase, key, 'savings', 'private setting', 'site grants']) assert.ok(!file.includes(secret));
  assert.equal(disk.get('vault'), original);
  disk.clear();
  await assert.rejects(restore(file, 'wrong password'), /Wrong password/);
  assert.equal(disk.size, 0);
  assert.deepEqual(await restore(file), { restored: true });
  assert.deepEqual([...disk.keys()], ['vault']);
  assert.notEqual(JSON.parse(disk.get('vault')!).salt, JSON.parse(file).salt);
  const restored = await read();
  assert.deepEqual(restored, mixed);
  assert.deepEqual(listAccounts(restored), listAccounts(mixed));
});

test('legacy seed phrases preserve the larger saved account count and imported-only wallets work', async () => {
  disk.clear();
  disk.set('vault', await encrypt({ mnemonic: phrase, accountCount: 2 }));
  disk.set('accountCount', '3');
  const backup = (await save()).file!;
  disk.clear();
  await restore(backup);
  assert.equal(listAccounts(await read()).length, 3);
  disk.clear();
  await restore(await encrypt({ mnemonic: phrase }));
  assert.equal(listAccounts(await read()).length, 1);
  disk.clear();
  await restore(await encrypt(addImportedKey({ seeds: [], imported: [] }, key)));
  assert.equal(listAccounts(await read())[0].kind, 'imported');
});

test('a key imported before its seed keeps both account records', async () => {
  disk.clear();
  const first = addImportedKey({ seeds: [], imported: [] }, privateKeyAt(newSecret(phrase), 0), 'loose');
  const mixed = addSeedGroup(first, phrase, 'seed');
  disk.set('vault', await encrypt(mixed));
  const { file } = await save();
  assert.ok(file);
  disk.clear();
  await restore(file);
  const accounts = listAccounts(await read());
  assert.deepEqual(accounts.map(a => a.kind), ['hd', 'imported']);
  assert.equal(accounts[0].address, accounts[1].address);
  disk.clear();
  const copy = { ...first.imported[0], id: 'key-2' };
  await assert.rejects(restore(await encrypt({ ...first, imported: [...first.imported, copy] })), /Invalid/);
  assert.equal(disk.size, 0);
});

test('invalid files fail before writing, even with authenticated but malformed contents', async () => {
  disk.clear();
  const wallet = newSecret(phrase);
  const good = JSON.parse(await encrypt(wallet));
  for (const file of ['{', 'x'.repeat(VAULT_FILE_LIMIT + 1),
    JSON.stringify({ ...good, ct: good.ct.slice(0, -4) }),
    JSON.stringify({ ...good, v: 2 }), JSON.stringify({ ...good, iters: 1 }),
    JSON.stringify({ ...good, iv: 'AAAA' }), JSON.stringify({ ...good, connections: {} }),
    await encrypt({ mnemonic: phrase, accountCount: 1e9 }),
    await encrypt({ seeds: [], imported: [] }),
    await encrypt({ ...wallet, prefs: {} }),
    await encrypt({ ...wallet, seeds: [{ ...wallet.seeds[0], accounts: [null] }] }),
    await encrypt({ ...wallet, seeds: [wallet.seeds[0], wallet.seeds[0]] }),
    await encrypt({ ...wallet, imported: [{ id: 'key-1', privateKey: 'bad key' }] }),
    await encrypt({ mnemonic: 'wrong words' })]) {
    await assert.rejects(restore(file), /Invalid|damaged/);
    assert.equal(disk.size, 0);
  }
});

test('never overwrite damaged storage, fall back to an old export or attach prior site grants', async () => {
  const backup = await encrypt(newSecret(phrase));
  disk.clear();
  for (const k of ['vault', 'vaultPrev', 'connections', 'backupChecks', 'bio', 'accountCount']) {
    disk.set(k, 'damaged');
    await assert.rejects(restore(backup), /already exists/);
    assert.equal(disk.get(k), 'damaged');
    disk.clear();
  }
  disk.set('vault', '');
  await assert.rejects(restore(backup), /already exists/);
  disk.set('vault', 'broken');
  disk.set('vaultPrev', backup);
  await assert.rejects(save(), /Invalid/);
  disk.clear();
  disk.set('backupChecks', '');
  const [a, b] = await Promise.allSettled([restore(backup), restore(backup)]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  assert.equal(disk.has('vaultPrev'), false);
});
