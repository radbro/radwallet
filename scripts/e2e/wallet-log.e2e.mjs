/** Offline Home regression. Use the demo with fixture addresses and no vault. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium, firefox } from 'playwright-core';

const server = await createServer({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, hmr: false },
  define: { 'import.meta.env.VITE_DEMO': JSON.stringify('1') },
  logLevel: 'error',
});
await server.listen();
const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
const gecko = process.env.E2E_BROWSER === 'firefox';
const browser = gecko ? await firefox.launch() : await chromium.launch({ channel: 'chromium' });
try {
  const page = await browser.newPage({ viewport: { width: 320, height: 600 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push('unexpected external request');
    await route.abort();
  });
  await page.goto(origin + '/?panel=1');
  await page.getByRole('button', { name: 'MAKE A NEW WALLET' }).waitFor();
  await page.evaluate(async () => {
    const state = await import('/src/state.ts');
    if (!state.DEMO) throw new Error('demo fixture required');
    state.accounts.value = [{
      index: 0, address: '0x1111111111111111111111111111111111111111', label: 'wallet 1',
      named: false, kind: 'hd', groupId: 'seed-1', groupLabel: 'seed #1', hdIndex: 0, labels: [],
    }];
    state.screen.value = 'home';
    await state.refresh();
  });
  const toggle = page.locator('.wallet-log button');
  const log = page.locator('#wallet-log-list');
  const checkCounts = async expected => {
    assert.deepEqual(await toggle.locator('b').allTextContents(), expected);
    const [log, warn, error] = expected;
    const label = await toggle.getAttribute('aria-label');
    assert.ok(label.includes(`Messages ${log}, warnings ${warn}, errors ${error}.`));
    const paths = await toggle.locator('svg path').evaluateAll(icons => icons.map(icon => icon.getAttribute('d')));
    assert.equal(new Set(paths).size, 3, 'the severity indicators must differ without color');
  };
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await checkCounts(['0', '0', '0']);
  await toggle.press('Enter');
  await log.getByText('No messages this session.').waitFor();
  await toggle.press('Space');
  await log.waitFor({ state: 'hidden' });

  await page.evaluate(async () => {
    const state = await import('/src/state.ts');
    state.say('address copied', 'copied');
    state.say('address copied', 'copied');
    state.hush();
    state.sweepErrors.value = { 1: 'node.invalid/private-key: HTTP 429' };
    state.nftError.value = 'access-token';
  });
  await toggle.getByText('Balances may be stale.').waitFor();
  await checkCounts(['1', '1', '1']);
  if (process.env.LOG_SHOT_DIR) {
    await toggle.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: `${process.env.LOG_SHOT_DIR}/log-${gecko ? 'firefox' : 'chromium'}-collapsed.png` });
  }
  await toggle.press('Enter');
  await log.getByText(/Ethereum.*HTTP 429/).waitFor();
  assert.doesNotMatch(await log.innerText(), /private-key|access-token|node.invalid/);
  await page.keyboard.press('Tab');
  assert.ok(await log.locator('ol').evaluate(el => el === document.activeElement));
  for (const [width, scale] of [[320, 1], [390, 1], [320, 1.8]]) {
    await page.setViewportSize({ width, height: 600 });
    await page.evaluate(async uiScale => {
      const { prefs } = await import('/src/state.ts');
      prefs.value = { ...prefs.value, uiScale };
    }, scale);
    await page.waitForFunction(s => document.body.dataset.uiScale === (s > 1 ? 'large' : 'normal'), scale);
    await toggle.evaluate(el => el.scrollIntoView({ block: 'start' }));
    assert.ok(await toggle.evaluate(el => el.getBoundingClientRect().height >= 44 &&
      [el, ...el.parentElement.querySelectorAll('ol, li')].every(e => e.scrollWidth <= e.clientWidth + 1)));
    assert.ok(await toggle.evaluate(el => {
      const [first, , last] = el.querySelectorAll('b');
      return Math.abs(first.getBoundingClientRect().y - last.getBoundingClientRect().y) < 1;
    }), 'severity counts stay aligned');
    assert.ok(await log.evaluate(el => {
      const item = el.querySelector('li').getBoundingClientRect();
      const tabs = document.querySelector('.tabbar').getBoundingClientRect();
      return item.top < tabs.top && el.getBoundingClientRect().bottom <= tabs.top;
    }), 'the log stays above the navigation');
    if (process.env.LOG_SHOT_DIR) {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.screenshot({ path: `${process.env.LOG_SHOT_DIR}/log-${gecko ? 'firefox' : 'chromium'}-${width}-${scale}.png` });
    }
  }
  await page.evaluate(async () => {
    const state = await import('/src/state.ts');
    state.sweepErrors.value = {};
    state.nftError.value = null;
  });
  await log.getByText(/Ethereum/).waitFor({ state: 'hidden' });
  await checkCounts(['1', '0', '0']);
  assert.deepEqual(errors, []);
  console.log('PASS Home log: keyboard, counts, privacy, recovery, 320 and 390 px, 180% text');
} finally {
  await browser.close();
  await server.close();
}
