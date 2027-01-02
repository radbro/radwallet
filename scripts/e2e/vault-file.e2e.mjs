/**
 * Offline checks against npm run build, with disposable profiles and no screenshots.
 * Set VAULT_FILE_EXTENSION=1 to test the Chromium background worker.
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { preview } from 'vite';
import { chromium, firefox } from 'playwright-core';

const extension = process.env.VAULT_FILE_EXTENSION === '1';
const server = extension ? null : await preview({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  preview: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
});
const browser = extension ? null : process.env.E2E_BROWSER === 'firefox'
  ? await firefox.launch() : await chromium.launch({ channel: 'chromium' });
const path = fileURLToPath(new URL('../../apps/extension/dist', import.meta.url));
const password = 'local recovery fixture password';
const original = 'test test test test test test test test test test test junk';
const button = (page, name) => page.getByRole('button', { name, exact: true });
const contexts = [];
const errors = [];
async function welcome() {
  const ctx = browser ? await browser.newContext({ serviceWorkers: 'block' }) :
    await chromium.launchPersistentContext('', {
      channel: 'chromium',
      args: ['--disable-extensions-except=' + path, '--load-extension=' + path],
    });
  contexts.push(ctx);
  const worker = extension && (ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker'));
  const url = worker ? new URL('index.html', worker.url()).href : server.resolvedUrls.local[0];
  await ctx.route(/^https?:/, route => {
    if (route.request().url().startsWith(url)) return route.continue();
    // The home screen and drawer read prices and balances after unlock.
    // Abort all traffic. Fail on any unexpected request, including writes.
    try {
      const body = route.request().postDataJSON();
      for (const rpc of [body].flat()) {
        if (!['eth_call', 'eth_getBalance', 'eth_chainId', 'eth_blockNumber'].includes(rpc?.method)) {
          errors.push('Unexpected external request: ' + rpc?.method);
        }
      }
    } catch { errors.push('Unexpected non-RPC request'); }
    return route.abort();
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(45_000);
  page.on('pageerror', () => errors.push('Unexpected page error'));
  await page.goto(url);
  const risk = page.locator('.riskack input');
  await risk.waitFor();
  assert.equal(await button(page, 'RESTORE VAULT FILE').isDisabled(), true);
  await risk.check();
  return page;
}

try {
  if (browser) {
    for (const missing of ['indexedDB', 'locks']) {
      const ctx = await browser.newContext({ serviceWorkers: 'block' });
      contexts.push(ctx);
      await ctx.addInitScript(key => {
        Object.defineProperty(key === 'locks' ? navigator : window, key, { value: undefined });
      }, missing);
      const url = server.resolvedUrls.local[0];
      await ctx.route(/^https?:/, r => r.request().url().startsWith(url) ? r.continue() : r.abort());
      const page = await ctx.newPage();
      await page.goto(url);
      await page.locator('.riskack input').check();
      assert.equal(await button(page, 'RESTORE VAULT FILE').count(), 0);
      await page.close();
    }
    console.log('PASS unavailable with localStorage fallback or missing Web Locks');
  }
  const src = await welcome();
  await button(src, 'I ALREADY HAVE ONE').click();
  await src.locator('#import-secret').fill(original);
  await src.locator('input[name=password]').fill(password);
  await button(src, 'IMPORT').click();
  await src.locator('.acctbar button.who').click();
  const address = await src.locator('.walletrow .addr').first().textContent();
  assert.ok(address);
  await button(src, 'BACK UP SEED PHRASES & KEYS').click();
  await button(src, 'EXPORT VAULT FILE').click();
  await src.getByLabel('Vault file password').fill('wrong');
  await button(src, 'DOWNLOAD').click();
  await src.getByText(/Export failed/).waitFor();
  assert.equal(await src.getByLabel('Vault file password').inputValue(), '');
  // IndexedDB migration left old accountCount values in localStorage.
  if (!extension) {
    await src.evaluate(() => localStorage.setItem('accountCount', '2'));
  }
  await src.getByLabel('Vault file password').fill(password);
  const pending = src.waitForEvent('download');
  await button(src, 'DOWNLOAD').click();
  const download = await pending;
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  await download.delete();
  const bytes = Buffer.concat(chunks);
  assert.ok(!bytes.includes(original) && !bytes.includes(password));
  assert.deepEqual(Object.keys(JSON.parse(bytes.toString())).sort(), ['ct', 'iters', 'iv', 'kdf', 'salt', 'v']);
  console.log('PASS encrypted export and password recheck');

  const dest = await welcome();
  if (!extension) await dest.evaluate(() => {
    Object.defineProperties(navigator.storage, {
      persisted: { value: async () => false },
      persist: { value: async () => {
        sessionStorage.setItem('persistenceRequested', 'yes');
        return false;
      } },
    });
  });
  await button(dest, 'RESTORE VAULT FILE').click();
  const select = buffer => dest.getByLabel('Encrypted vault file').setInputFiles({
    name: 'vault.json', mimeType: 'application/json', buffer,
  });
  const attempt = async pw => {
    await dest.getByLabel('Vault file password').fill(pw);
    await button(dest, 'RESTORE').click();
  };
  await select(Buffer.alloc(1024 * 1024 + 1));
  await attempt(password);
  await dest.getByText(/up to 1 MiB/).waitFor();
  await select(bytes);
  await attempt('wrong');
  await dest.getByText(/Restore failed/).waitFor();
  if (!extension) {
    await dest.evaluate(() => localStorage.setItem('vaultPrev', 'damaged'));
    await attempt(password);
    await dest.getByText(/Wallet data already exists/).waitFor();
    assert.equal(await dest.evaluate(() => localStorage.getItem('vaultPrev')), 'damaged');
    await dest.evaluate(() => localStorage.removeItem('vaultPrev'));
  }
  await attempt(password);
  await button(dest, 'UNLOCK').waitFor();
  if (!extension) assert.equal(await dest.evaluate(() => sessionStorage.getItem('persistenceRequested')), 'yes');
  assert.equal(await dest.locator('.acctbar').count(), 0);
  await dest.locator('input[name=password]').fill(password);
  await button(dest, 'UNLOCK').click();
  await dest.locator('.acctbar button.who').click();
  assert.equal(await dest.locator('.walletrow .addr').first().textContent(), address);
  assert.equal(await dest.locator('.walletrow').count(), extension ? 1 : 2);
  assert.deepEqual(errors, []);
  console.log('PASS size and password checks, locked restore, unlock and same signer');
} finally {
  for (const c of contexts) await c.close();
  await browser?.close();
  await server?.close();
}
