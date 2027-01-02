/** Disposable offline wallet. No screenshots, traces, clipboard access or secret values in assertions. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from 'playwright-core';
import { createServer } from 'vite';

process.env.VITE_DEMO = '1';
const server = await createServer({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
});
await server.listen();
const origin = new URL(server.resolvedUrls.local[0]).origin;
const browser = process.env.E2E_BROWSER === 'firefox' ? await firefox.launch() : await chromium.launch({ channel: 'chromium' });
try {
  const context = await browser.newContext({ viewport: { width: 372, height: 600 }, serviceWorkers: 'block' });
  let externalRequests = 0;
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    externalRequests++;
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.name));
  page.setDefaultTimeout(20000);
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const el = s => page.locator(s);
  const pw = 'backup regression passphrase';
  const key = '0x' + randomBytes(32).toString('hex');
  const check = el('.backup-check');
  const inputs = check.locator('input');
  const submit = async values => {
    assert.equal(await inputs.count(), values.length);
    assert.ok(await inputs.evaluateAll(nodes => nodes.every(n => n.type === 'password' &&
      n.autocomplete === 'off' && !n.spellcheck && !n.form && n.getAttribute('autocorrect') === 'off')));
    // Keep test secrets out of Playwright's fill() action log.
    await inputs.evaluateAll((nodes, answers) => nodes.forEach((n, i) => { n.value = answers[i]; }), values);
    await button('VERIFY', check).click();
  };
  const openBackups = async () => {
    await el('.acctbar button.who').click();
    await button('BACK UP SEED PHRASES & KEYS').click();
    await el('.backup-group').first().waitFor();
  };
  const close = () => el('.drawerbox .drawerhead .x').click();
  const status = (scope, label) => scope.getByRole('status').filter({ hasText: label }).waitFor();
  const seedGroup = el('.backup-group').first();
  const imported = el('.backup-key');
  await page.goto(origin);
  await el('label.riskack input').check();
  await button('MAKE A NEW WALLET').click();
  await el('input[name=password]').fill(pw);
  await el('input[name=password-confirm]').fill(pw);
  await button('GENERATE SEED').click();
  const seed = await el('.seedbox').evaluate(box =>
    [...box.querySelectorAll('span')].map(n => n.textContent.replace(/^[0-9]+\s*/, "").trim()));
  assert.ok(seed.length === 12 && seed.every(w => /^[a-z]+$/.test(w)));
  assert.ok(await button('ENTER THE WEBRING').isDisabled());
  assert.ok(await button('CHECK 3 WORDS').isDisabled());
  await el('label.row input[type=checkbox]').check();
  await button('CHECK 3 WORDS').click();
  await check.waitFor();
  assert.equal(await el('.seedbox').count(), 0);
  // Model a sibling window replacing the group while the quiz is open. A
  // changed salt must invalidate it even if the new vault has the same seed.
  for (const change of ['address', 'salt']) {
    await page.evaluate(async mode => {
      const state = await import('/src/state.ts');
      if (mode === 'salt') state.vaultBlob.value = { ...state.vaultBlob.value, salt: 'new-vault' };
      else state.accounts.value = [{ ...state.accounts.value[0], address: '0x' + '1'.repeat(40) }];
    }, change);
    await page.getByRole('alert').filter({ hasText: 'Wallet changed' }).waitFor();
    assert.equal(await check.count(), 0);
    assert.equal(await el('.seedbox').count(), 0);
    assert.ok(await page.evaluate(async () => {
      const { kv } = await import('/src/storage.ts');
      return await kv.get('backupPending') === '1' && !await kv.get('backupChecks');
    }));
    await page.reload();
    await el('input[name=password]').fill(pw);
    await button('UNLOCK').click();
    await button('SHOW SEED PHRASE').waitFor();
    await el('input[name=password]').fill(pw);
    await button('SHOW SEED PHRASE').click();
    await el('.seedbox').waitFor();
    await el('label.row input[type=checkbox]').check();
    await button('CHECK 3 WORDS').click();
    await check.waitFor();
  }
  console.log('PASS stale group or vault cancels the quiz and preserves the written-backup gate');
  const positions = await check.locator('label').evaluateAll(ns => ns.map(n => Number(n.textContent.split(' ')[1]) - 1));
  assert.ok(new Set(positions).size === 3 && positions.every(n => n >= 0 && n < seed.length));
  await submit(['wrong', 'wrong', 'wrong']);
  await check.getByRole('alert').filter({ hasText: 'No match' }).waitFor();
  assert.ok(await inputs.evaluateAll(ns => ns.every(n => !n.value)));
  await submit(positions.map(i => seed[i]));
  await status(page, '3 words matched');
  await button('ENTER THE WEBRING').click();
  await openBackups();
  await status(seedGroup, 'full phrase unchecked');
  await close();
  console.log('PASS mandatory acknowledgement, hidden random challenge, mismatch, partial status');

  await page.evaluate(async k => {
    const state = await import('/src/state.ts');
    await state.importPrivateKey(k);
    await state.addSeed('legal winner thank year wave sausage worth useful legal winner thank yellow');
    state.hush();
  }, key);
  await openBackups();
  const second = el('.backup-group').nth(1);
  await status(second, 'Unverified');
  await status(imported, 'Unverified');
  await button('CHECK 3 WORDS', second).click();
  await check.waitFor();
  await inputs.first().fill('wrong');
  await button('CHECK FULL PHRASE', seedGroup).click();
  assert.ok(await inputs.evaluateAll(ns => ns.every(n => !n.value)));
  await submit([seed.join(' '), 'wrong']);
  await check.getByRole('alert').filter({ hasText: 'password' }).waitFor();
  await submit(['incorrect phrase', pw]);
  await check.getByRole('alert').filter({ hasText: 'No match' }).waitFor();
  await status(seedGroup, 'Unverified');
  await submit([seed.join(' '), pw]);
  await status(seedGroup, 'Backup verified');
  await status(second, 'Unverified');
  await status(imported, 'Unverified');
  await button('CHECK KEY', imported).click();
  await submit(['0'.repeat(64), pw]);
  await check.getByRole('alert').filter({ hasText: 'No match' }).waitFor();
  await status(imported, 'Unverified');
  await submit([key, pw]);
  await status(imported, 'Backup verified');
  await button('CHECK FULL PHRASE', second).click();
  await inputs.first().fill('unsaved');
  await close();
  await openBackups();
  await button('CHECK FULL PHRASE', second).click();
  assert.ok(await inputs.evaluateAll(ns => ns.every(n => !n.value)));
  await page.evaluate(async () => (await import('/src/state.ts')).lock());
  await check.waitFor({ state: 'detached' });
  await page.reload();
  await el('input[name=password]').fill(pw);
  await button('UNLOCK').click();
  await openBackups();
  await status(seedGroup, 'Backup verified');
  await status(second, 'Unverified');
  await status(imported, 'Backup verified');
  await page.evaluate(async () => {
    const state = await import('/src/state.ts');
    state.vaultBlob.value = { ...state.vaultBlob.value, salt: 'new-vault' };
  });
  await status(seedGroup, 'Unverified');
  await status(imported, 'Unverified');
  const valid = await page.evaluate(async () => {
    const { kv } = await import('/src/storage.ts');
    const saved = JSON.parse(await kv.get('backupChecks'));
    return Object.keys(saved).sort().join(',') === 'checks,salt' && Object.keys(saved.checks).length === 2 &&
      Object.values(saved.checks).every(mark => mark === 'full');
  });
  assert.ok(valid);
  assert.equal(externalRequests, 0);
  assert.deepEqual(errors, []);
  console.log('PASS independent seed/key checks, password, cleanup, lock, offline persistence');
} finally {
  await browser.close();
  await server.close();
}
