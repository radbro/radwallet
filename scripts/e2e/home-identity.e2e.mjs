/** Local-only wallet fixture. Exercise the header without keys, signing or RPC calls. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium, firefox } from 'playwright-core';
import { pickChoice } from './choice-helpers.cjs';

const server = await createServer({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
  define: { 'import.meta.env.VITE_DEMO': JSON.stringify('1') },
});
await server.listen();
const origin = server.resolvedUrls.local[0];
const browser = process.env.E2E_BROWSER === 'firefox'
  ? await firefox.launch() : await chromium.launch({ channel: 'chromium' });
const address = '0x' + '1'.repeat(40);
const errors = [];

try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const url = route.request().url();
    if (url.startsWith(origin)) return route.continue();
    errors.push('unexpected request to ' + new URL(url).origin);
    await route.abort();
  });
  await page.addInitScript(address => {
    const stored = {};
    const accounts = [
      { address, kind: 'hd', label: 'Mint wallet', index: 0, groupId: 'seed-1', groupLabel: 'Seed #1' },
      { address: '0x' + '2'.repeat(40), kind: 'imported', label: 'Cold storage', index: 1,
        groupId: 'imported', groupLabel: 'imported keys' },
    ].map(item => ({ ...item, named: true, labels: [] }));
    window.events = [];
    window.site = { origin: 'https://market.example', dapp: 'rpc' };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText(value) { window.copied = value; } } });
    const chrome = window.chrome ?? {};
    chrome.runtime = {
      id: 'home-identity', onMessage: { addListener() {}, removeListener() {} },
      sendMessage(message, done) {
        if (message.t === 'sess.status') return done({ locked: false, accounts, labels: [], stealthMetas: {} });
        if (message.t === 'sess.setConnection') {
          window.events.push([message.origin, message.addresses]);
          const connections = { [message.origin]: message.addresses };
          stored.connections = JSON.stringify(connections);
          return done({ connections });
        }
        if (message.type === 'wallet-select-chain') window.events.push(message.chainId);
        done?.(null);
      },
    };
    chrome.tabs = {
      query(options, done) { done([{ id: 1 }]); },
      sendMessage(id, message, done) { done(window.site); },
    };
    chrome.storage = { local: {
      get(key, done) { done({ [key]: stored[key] }); },
      set(items, done) { Object.assign(stored, items); done?.(); },
    } };
    window.chrome = chrome;
  }, address);
  await page.goto(origin + '?panel=1');
  await page.locator('.sitebar').waitFor({ timeout: 15000 });
  const site = page.locator('.sitebar');
  const dismissToast = async () => { if (await page.locator('.toast').isVisible()) await page.locator('.toast').click(); };
  const filter = page.getByLabel('filter the asset list by network', { exact: true });
  const network = page.getByLabel('change active network', { exact: true });
  const capture = async (width, state, zoom = 1.2) => {
    await page.setViewportSize({ width, height: width === 520 ? 900 : width === 390 ? 640 : 600 });
    await page.waitForFunction(([w, zoom]) => Math.abs(parseFloat(getComputedStyle(document.documentElement)
      .getPropertyValue('--ui-layout-width')) * zoom - w) < 2, [width, zoom]);
    const bad = await page.evaluate(() => [...document.querySelectorAll(
      '.acctbar button,.acctbar a,.sitebar button,.active-network',
    )].filter(b => {
      const r = b.getBoundingClientRect();
      return r.left < 0 || r.right > innerWidth + 1 || r.height < 44 || r.width < 44;
    }).map(b => b.className));
    if (process.env.HOME_SHOTS) await page.screenshot({ path: process.env.HOME_SHOTS + '/' + state + '-' + width + '.png' });
    assert.deepEqual(bad, [], 'header controls must fit the viewport and remain easy to tap');
  };
  for (const width of [320, 390, 520]) await capture(width, 'home');
  const labels = ['.acctsub', '.acctname', '.addrcopy', '.sitebar', '.active-network'];
  const y = await page.evaluate(selectors =>
    selectors.map(s => document.querySelector(s).getBoundingClientRect().y), labels);
  assert.ok(y.every((v, i) => !i || v > y[i - 1]));
  assert.equal(await page.textContent('.acctsub'), 'Seed #1');
  for (const selector of ['.addrcopy', '.addrex', '.acctrefresh', '.sitebar .refresh']) {
    const item = page.locator(selector);
    await item.focus();
    assert.ok(await item.evaluate(el => el.getAttribute('aria-label') && el.dataset.tip &&
      getComputedStyle(el, '::after').display !== 'none'), 'keyboard focus shows an action tip');
  }
  await page.keyboard.press('Tab');
  await page.click('.addrcopy');
  assert.equal(await page.evaluate(() => window.copied), address);
  await page.getByRole('button', { name: /Wallet log.*Messages 1,/ }).waitFor();
  await site.getByRole('button', { name: 'connect', exact: true }).click();
  await site.getByText('disconnect', { exact: true }).waitFor();
  await dismissToast();
  await capture(390, 'connected');
  const add = page.locator('.asset-bar .lbmanage');
  const unobscured = () => add.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return rect.bottom < document.querySelector('.tabbar').getBoundingClientRect().top
      && button.contains(document.elementFromPoint(rect.left + 4, rect.bottom - 3));
  });
  assert.ok(await unobscured(), 'Add Asset must clear the bottom tabs at 390×640');
  await capture(320, 'connected');
  assert.ok(await unobscured(), 'Add Asset must clear the bottom tabs at 320×600');
  assert.ok(await page.locator('.tabbar .lb').evaluateAll(labels =>
    labels.every(el => el.scrollWidth <= el.clientWidth)), 'tab labels should fit at 320px');
  await page.locator('.actions .tile').last().focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  assert.ok(await add.evaluate(button => button === document.activeElement));
  assert.ok(await unobscured(), 'tabbing to Add Asset must reveal it above the sticky bar');
  await page.keyboard.press('Enter');
  await page.getByRole('dialog', { name: 'token list' }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog', { name: 'token list' }).waitFor({ state: 'detached' });
  await page.evaluate(() => scrollTo(0, 0));
  await page.getByLabel('next wallet').click();
  await page.getByText(/seed phrase cannot restore/).waitFor();
  for (const width of [390, 320]) {
    await capture(width, 'mismatch');
    const changeSite = await site.locator('.site-action').boundingBox();
    const changeView = await site.locator('.switch-wallet').boundingBox();
    assert.ok(changeSite.y + changeSite.height <= changeView.y, 'site and local actions have separate rows');
  }
  await site.locator('.switch-wallet').click();
  await site.getByText('disconnect', { exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.events), [
    ['https://market.example', [address]], ['https://market.example', []],
  ]);
  await page.locator('.acctnetwork').click({ position: { x: 5, y: 10 } });
  await page.getByRole('dialog', { name: 'ACTIVE NETWORK' }).waitFor();
  await page.keyboard.press('Escape');
  await pickChoice(network, '8453');
  assert.equal(await filter.getAttribute('value'), 'all');
  assert.equal(await page.evaluate(() => window.events.at(-1)), 8453);
  assert.match(await page.getAttribute('.addrex', 'href'), /basescan.org/);
  const count = page.locator('.asset-bar .lbmeta');
  await dismissToast();
  await count.evaluate(el => el.scrollIntoView({ block: 'center' }));
  const bounds = await count.boundingBox();
  await page.mouse.click(bounds.x + 6, bounds.y + 6);
  await page.getByRole('dialog', { name: 'NETWORKS', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await pickChoice(filter, '1');
  assert.equal(await network.getAttribute('value'), '8453');
  assert.equal(await page.evaluate(() => window.events.at(-1)), 8453);
  // Receiving follows the active wallet chain. Adding a contract follows the
  // filtered list. Neither sheet should publish a network change to the site.
  await dismissToast();
  await page.locator('.actions .tile', { hasText: 'RECEIVE' }).click();
  const receive = page.getByRole('dialog', { name: 'receive' });
  await receive.waitFor();
  assert.match(await receive.locator('.receive-network').innerText(), /Active network · Base/);
  await page.keyboard.press('Escape');
  await receive.waitFor({ state: 'detached' });
  await add.click();
  const list = page.getByRole('dialog', { name: 'token list' });
  assert.equal(await list.locator('.asset-network').getAttribute('value'), '1');
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.events.filter(x => typeof x === 'number')), [8453]);
  await pickChoice(network, '46630');
  assert.equal(await filter.getAttribute('value'), '1');
  await page.evaluate(() => { window.site = { origin: 'https://plain.example', dapp: null }; });
  await site.locator('.refresh').click();
  await site.getByText('plain.example').waitFor();
  assert.equal(await site.getByRole('button', { name: 'connect', exact: true }).count(), 0);
  await dismissToast();
  await page.evaluate(async () => {
    const { prefs } = await import('/src/state.ts');
    prefs.value = { ...prefs.value, uiScale: 1.8 };
  });
  await capture(320, 'large', 1.8 * 1.2);
  await network.scrollIntoViewIfNeeded();
  const lines = await network.locator('.choicevalue').evaluate(el =>
    el.clientHeight / parseFloat(getComputedStyle(el).lineHeight));
  assert.ok(lines <= 2.1, 'Robinhood Testnet must remain readable at 180%');
  if (process.env.HOME_SHOTS) await page.screenshot({ path: process.env.HOME_SHOTS + '/large-network.png' });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 600 });
    await filter.focus();
    assert.ok(await page.locator('.actions .tile').evaluateAll(tiles => tiles.every(el =>
      el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth + 1)));
    await filter.evaluate(el => el.scrollIntoView({ block: 'center' }));
    assert.ok(await filter.evaluate(el => el.getBoundingClientRect().height >= 44 &&
      el.parentElement.scrollWidth <= el.parentElement.clientWidth + 1));
    await page.keyboard.press('Tab');
    assert.ok(await add.evaluate(el => document.activeElement === el));
    if (process.env.HOME_SHOTS) await page.screenshot({ path: process.env.HOME_SHOTS + '/filter-large-' + width + '.png' });
  }
  assert.deepEqual(errors, []);
  console.log('PASS identity, clipboard, site switching, network selection and asset filter');
} finally {
  await browser.close();
  await server.close();
}
