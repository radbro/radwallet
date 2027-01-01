/** Offline browser fixture. No key creation, signing or external requests. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium, firefox } from 'playwright-core';
import { encodeAbiParameters } from 'viem';

const server = await createServer({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
});
await server.listen();
const origin = server.resolvedUrls.local[0];
const browser = process.env.E2E_BROWSER === 'firefox'
  ? await firefox.launch() : await chromium.launch({ channel: 'chromium' });
try {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 320, height: 600 } });
  const requests = [], errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => errors.push(e.message));
  const contract = '0x' + 'a'.repeat(40);
  const image = 'https://art.example/portrait.png';
  const meta = 'https://art.example/metadata';
  const headers = { 'Access-Control-Allow-Origin': '*' };
  await page.route('**/*', async route => {
    const req = route.request();
    if (req.url().startsWith(origin)) return route.continue();
    const url = req.url();
    // HOME starts a separate block counter during boot. Keep its request offline.
    if (req.method() === 'POST' && req.postDataJSON().method === 'eth_blockNumber') {
      const { id } = req.postDataJSON();
      return route.fulfill({ headers, json: { jsonrpc: '2.0', id, result: '0x1' } });
    }
    requests.push(url);
    if (url === image || url === meta) {
      assert.ok(!req.headers().referer && !req.headers().cookie);
      if (url === meta) return route.fulfill({ headers, json: { image } });
      return route.fulfill({ headers, contentType: 'image/png',
        path: fileURLToPath(new URL('../../apps/wallet/public/icons/icon-192.png', import.meta.url)) });
    }
    if (url === 'https://node.example/') {
      const call = req.postDataJSON();
      assert.equal(call.method, 'eth_call');
      assert.equal(call.params[0].to.toLowerCase(), contract);
      assert.equal(call.params[0].from, undefined);
      assert.equal(call.params[0].data, '0xc87b56dd' + '7'.padStart(64, '0'));
      const result = encodeAbiParameters([{ type: 'string' }], [meta]);
      return route.fulfill({ headers, json: { id: call.id, jsonrpc: '2.0', result } });
    }
    errors.push('unexpected request ' + url);
    return route.abort();
  });

  async function open() {
    await page.goto(origin + '?panel=1');
    await page.waitForFunction(async () => (await import('/src/state.ts')).screen.value === 'welcome');
    await page.evaluate(async () => {
      const state = await import('/src/state.ts');
      window.fixture = state;
      const hd = (i, g) => ({
        kind: 'hd', index: i, hdIndex: i === 1 ? 1 : 0, address: '0x' + String(i + 1).repeat(40),
        groupId: 'seed-' + g, groupLabel: 'Seed #' + g, label: 'Wallet ' + (i + 1), labels: [],
      });
      state.accounts.value = [hd(0, 1), hd(1, 1), hd(2, 2)];
      state.poolsAll.value = { 1: { endpoints: ['https://node.example/'], epoch: 0 } };
      state.screen.value = 'home';
    });
    await page.locator('.wallet-portrait').waitFor();
  }
  const edit = page.getByRole('button', { name: 'Change wallet portrait' });
  const dialog = page.locator('.portrait-editor');
  const button = name => dialog.getByRole('button', { name, exact: true });
  const urlInput = dialog.getByLabel('Image URL');
  const shot = async name => {
    if (process.env.PORTRAIT_SHOTS) await page.screenshot({ path: process.env.PORTRAIT_SHOTS + '/' + name + '.png' });
  };
  await open();
  const defaults = await page.evaluate(async () => {
    const { defaultPortrait } = await import('/src/portrait-data.ts');
    const wallets = Array.from({ length: 120 }, (_, index) => ({
      ...window.fixture.accounts.value[0], index, hdIndex: index % 24,
      groupId: 'seed-' + (1 + Math.floor(index / 24)),
    }));
    const shuffled = wallets.slice().reverse();
    return wallets.map(wallet => {
      const { tile, name } = defaultPortrait(wallet, wallets);
      const after = defaultPortrait({ ...wallet, label: 'Renamed' }, shuffled);
      return { tile, name, stable: tile === after.tile };
    });
  });
  assert.equal(new Set(defaults.map(x => x.tile)).size, 120);
  assert.equal(new Set(defaults.map(x => x.name)).size, 120);
  assert.ok(defaults.every(x => x.stable));
  assert.deepEqual(defaults.filter(x => x.tile % 24 === 0).map(x => x.name),
    ['Radbro #1', 'Radcat #5', 'SchizoPoster #1', 'Radbro Satoshis Vision #1', 'Radcats on Sol #1']);
  const positions = [];
  for (const i of [0, 1, 2, 0]) {
    await page.evaluate(n => { window.fixture.selected.value = n; }, i);
    await page.getByText('Wallet ' + (i + 1), { exact: true }).first().waitFor();
    positions.push(await edit.locator('span.portrait-tile').evaluate(el => el.style.backgroundPosition));
  }
  assert.equal(new Set(positions).size, 3);
  assert.equal(positions[0], positions[3]);
  assert.ok(await edit.locator('.portrait-tile').evaluate(el => getComputedStyle(el).backgroundImage.includes('data:image/webp')));
  await shot('portrait-home');
  await edit.click();
  await shot('portrait-url');
  await urlInput.fill('javascript:alert(1)');
  await button('PREVIEW').click();
  await dialog.getByRole('alert').waitFor();
  await urlInput.fill(image);
  assert.deepEqual(requests, []);
  await button('PREVIEW').click();
  await button('SAVE PORTRAIT').click();
  await edit.locator('img').waitFor();
  await open();
  await edit.locator('img').waitFor();
  assert.deepEqual(requests, [image], 'the saved portrait must load locally');
  await page.evaluate(() => { window.fixture.selected.value = 1; });
  await edit.locator('.portrait-tile').waitFor();
  await edit.click();
  await button('NFT').click();
  await dialog.getByLabel('Collection contract').fill(contract);
  await dialog.getByLabel('Token ID').fill('7');
  await dialog.getByLabel('NFT network').click();
  await page.keyboard.press('Escape');
  await dialog.waitFor();
  await shot('portrait-nft');
  await button('PREVIEW').click();
  await button('SAVE PORTRAIT').waitFor();
  await shot('portrait-preview');
  assert.deepEqual(requests, [image, 'https://node.example/', meta, image]);
  await dialog.getByLabel('Token ID').fill('8');
  assert.equal(await button('SAVE PORTRAIT').count(), 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await page.evaluate(() => { window.fixture.selected.value = 0; });
  await edit.locator('img').waitFor();
  await edit.click();
  await button('RESET').click();
  await edit.locator('.portrait-tile').waitFor();
  assert.equal(await page.evaluate(async () => {
    const { savedPortrait, savePortrait, prunePortraits } = await import('/src/portrait-data.ts');
    const [a, b] = window.fixture.accounts.value;
    if (await savedPortrait(a.address)) return false;
    const local = 'data:image/jpeg;base64,AABB';
    await savePortrait(a.address, local);
    await savePortrait(b.address, local);
    await prunePortraits([b]);
    return !(await savedPortrait(a.address)) && (await savedPortrait(b.address)) === local;
  }), true, 'reset and account removal delete only the intended portrait');
  assert.deepEqual(errors, []);
  console.log('PASS independent portraits, gated preview, local persistence, NFT reads, nested dialogs and reset');
} finally {
  await browser.close();
  await server.close();
}
