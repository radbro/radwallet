/** Browser regression with canned holdings and an isolated PWA store. No keys or external RPC. */
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium, firefox } from 'playwright-core';
import { fileURLToPath } from 'node:url';
import { pickChoice } from './choice-helpers.cjs';

process.env.VITE_DEMO = '1';
const server = await createServer({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
});
await server.listen();
const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = process.env.E2E_BROWSER === 'firefox' ? await firefox.launch() : await chromium.launch({ channel: 'chromium' });
const errors = [];
try {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 320, height: 600 } });
  await context.route('**/*', async route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push(route.request().url());
    await route.abort();
  });
  const home = async () => {
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin);
    await page.evaluate(async () => {
      const state = window.fixture = await import('/src/state.ts');
      if (!state.DEMO) throw new Error('expected offline mode');
      while (state.screen.value === 'loading') await new Promise(resolve => setTimeout(resolve, 20));
      state.accounts.value = [{ address: '0x1111111111111111111111111111111111111111',
        label: 'Wallet 1', groupId: 'seed', groupLabel: 'Seed 1', kind: 'hd', pathIndex: 0,
        index: 0, labels: [] }];
      await state.refresh();
      state.screen.value = 'home';
    });
    await page.locator('.lbmanage').waitFor();
    return page;
  };
  const page = await home();
  const add = page.getByRole('button', { name: /ADD ASSET/ });
  const baseEth = page.getByRole('button', { name: 'remove ETH on Base from the asset list' });
  const dialog = page.getByRole('dialog');
  const remove = dialog.getByRole('button', { name: 'REMOVE', exact: true });
  const cancel = dialog.getByRole('button', { name: 'CANCEL' });
  const layout = async () => assert.deepEqual(await page.evaluate(() =>
    [...document.querySelectorAll('.asset-bar, .asset-row, .tokpick, .drawerbody, .asset-entry')]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)), []);
  const total = await page.locator('.balance .big').innerText();
  for (const width of [320, 390, 520]) {
    await page.setViewportSize({ width, height: 600 });
    await page.locator('.asset-bar').evaluate(el => el.scrollIntoView());
    await layout();
    assert.equal(await page.locator('.asset-row .tokname').evaluateAll(els =>
      els.every(el => el.scrollWidth <= el.clientWidth + 1 && el.clientWidth > 30)), true);
    if (process.env.ASSET_SHOTS) await page.screenshot({ path: `${process.env.ASSET_SHOTS}-${width}.png` });
  }
  await page.setViewportSize({ width: 320, height: 600 });
  await baseEth.focus();
  await page.keyboard.press('Enter');
  await cancel.waitFor();
  assert.match(await dialog.innerText(), /ETH · Base/);
  assert.match(await dialog.innerText(), /funds and history stay intact/);
  assert.equal(await cancel.evaluate(el => el === document.activeElement), true);
  if (process.env.ASSET_SHOTS) await page.screenshot({ path: `${process.env.ASSET_SHOTS}-remove.png` });
  await cancel.click();
  await baseEth.waitFor();
  await baseEth.click();
  await remove.click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await baseEth.count(), 0);
  assert.equal(await page.getByRole('button', { name: 'remove ETH on Ethereum from the asset list' }).count(), 1);
  assert.equal(await page.locator('.balance .big').innerText(), total);
  assert.equal(await page.evaluate(() => window.fixture.balances.value.length), 5);
  const other = await home();
  assert.equal(await other.locator('[aria-label="remove ETH on Base from the asset list"]').count(), 0);
  await add.click();
  await dialog.getByText('RESTORE', { exact: true }).click();
  await baseEth.waitFor();
  await other.locator('[aria-label="remove ETH on Base from the asset list"]').waitFor();
  await other.close();
  console.log('PASS cancel, confirm, persisted hide, restore across windows, balance and network isolation');

  await page.evaluate(async () => {
    const { trackTokens, trackCollection } = await import('/src/asset-list.ts');
    const token = { address: '0x2222222222222222222222222222222222222222', symbol: 'FIX', name: 'Fixture', decimals: 6 };
    await trackTokens(8453, [token], true);
    await trackTokens(1, [token], true);
    await trackCollection(11155111, { ...token, name: 'Demo Collection' });
    window.fixture.viewChain.value = 8453;
    window.fixture.balances.value = [];
  });
  assert.equal(await page.locator('.asset-row').count(), 0);
  await add.click();
  const network = dialog.locator('.asset-network');
  assert.equal(await network.getAttribute('value'), '8453');
  await pickChoice(network, '1');
  assert.equal(await page.evaluate(() => window.fixture.chainId.value), 1);
  await pickChoice(network, '8453');
  await page.evaluate(() => window.fixture.hush());
  if (process.env.ASSET_SHOTS) await page.screenshot({ path: `${process.env.ASSET_SHOTS}-add.png` });
  await layout();
  const base = dialog.locator('.asset-entry').filter({ hasText: 'FIX · Base' });
  await base.getByRole('button', { name: /Remove FIX on Base/ }).click();
  await cancel.click();
  await base.getByRole('button', { name: /Remove FIX on Base/ }).click();
  await remove.click();
  await dialog.waitFor({ state: 'detached' });
  await page.evaluate(() => window.fixture.persistPrefs());
  const stored = await page.evaluate(async () => {
    const { kv } = await import('/src/storage.ts');
    return [JSON.parse(await kv.get('customTokens')), window.fixture.chainId.value];
  });
  assert.deepEqual(Object.keys(stored[0]), ['1']);
  assert.equal(stored[1], 1);
  await add.click();
  await dialog.getByRole('button', { name: /Remove Demo Collection on Sepolia/ }).click();
  await remove.click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.fixture.scanChains.value.includes(11155111)), false);
  await page.evaluate(() => { window.fixture.prefs.value = { ...window.fixture.prefs.value, uiScale: 1.8 }; });
  await page.locator('body[data-ui-scale=large]').waitFor();
  await layout();
  console.log('PASS empty state, filtered network, remove token/collection, last scan target, narrow layouts');

  // A confirmed swap in another window must not overwrite a removal on Home.
  const watcher = await home();
  const added = '0x3333333333333333333333333333333333333333';
  const removed = '0x2222222222222222222222222222222222222222';
  await Promise.all([
    watcher.evaluate(address => window.fixture.trackSwapTokens(1, [
      { address, symbol: 'SWAP', name: 'Swap receipt', decimals: 18 },
    ]), added),
    page.evaluate(async address => {
      const { removeAsset } = await import('/src/asset-list.ts');
      await removeAsset({ chainId: 1, address, name: 'FIX' });
    }, removed),
  ]);
  for (const tab of [page, watcher]) {
    await tab.waitForFunction(address => {
      const tokens = window.fixture.customTokens.value[1] ?? [];
      return tokens.length === 1 && tokens[0].address === address;
    }, added);
  }
  const saved = await watcher.evaluate(async () => {
    const { kv } = await import('/src/storage.ts');
    return [JSON.parse(await kv.get('customTokens')), JSON.parse(await kv.get('hiddenAssets'))];
  });
  assert.deepEqual(saved[0][1].map(t => t.address), [added]);
  for (const id of [1, 8453]) assert.equal(saved[1][id + ':' + removed].tracked, true);
  await watcher.close();
  assert.deepEqual(errors, []);
  console.log('PASS concurrent removal and swap tracking preserve both changes in both windows');
} finally {
  await browser.close();
  await server.close();
}
