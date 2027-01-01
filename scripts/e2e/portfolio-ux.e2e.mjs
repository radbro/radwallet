/** Run with E2E_BROWSER=firefox for Gecko. Offline demo accounts only. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium, firefox } from 'playwright-core';

process.env.VITE_DEMO = '1';
const server = await createServer({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
});
await server.listen();
const origin = server.resolvedUrls.local[0];
const browser = process.env.E2E_BROWSER === 'firefox' ? await firefox.launch() : await chromium.launch({ channel: 'chromium' });
try {
  const page = await browser.newPage({ viewport: { width: 372, height: 600 }, serviceWorkers: 'block' });
  const shot = async name => {
    if (process.env.PORTFOLIO_SHOTS) await page.screenshot({ path: process.env.PORTFOLIO_SHOTS + '/' + name + '.png' });
  };
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
  await page.goto(origin);
  await page.locator('.creed').waitFor();
  await page.evaluate(async () => {
    const s = await import('/src/state.ts');
    if (!s.DEMO) throw new Error('Demo build required');
    const library = await import('/src/portfolio-settings.ts');
    s.accounts.value = ['Alice', 'Bob'].map((label, index) => ({
      index, label, address: '0x' + String(index + 1).repeat(40), groupId: 'a', groupLabel: 'Seed 1', labels: [], kind: 'hd',
    }));
    await library.saveWatch('0x' + '3'.repeat(40), 'Treasury', s.accounts.value, false, '');
    await library.savePortfolio('', 'Shared', s.portfolioWallets.value.map(a => a.address));
    s.usdRate.value = 1881;
    s.prefs.value = { ...s.prefs.value, uiScale: 1.8 };
    s.screen.value = 'portfolio';
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const click = (name) => dialog.getByRole('button', { name, exact: true }).click();
  const search = (query) => dialog.locator('input.search').fill(query);
  const total = page.locator('.portfolio-total');
  await page.locator('.portfolio-row').first().waitFor();
  await page.locator('body[data-ui-scale=large]').waitFor();
  for (const [width, height] of [[372, 600], [320, 480]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => Math.abs(document.querySelector('#app').getBoundingClientRect().width - innerWidth) < 1);
    const box = await total.boundingBox();
    assert.match(await total.textContent(), /^\$/);
    assert.ok(box.y >= 0 && box.y + box.height < height && box.x >= 0 && box.x + box.width <= width, JSON.stringify(box));
    assert.ok(box.y < (await button('Manage portfolios').boundingBox()).y);
    assert.equal(await page.locator('.portfolio-page').evaluate(el => el.scrollTop), 0);
    await shot('portfolio-large-' + width);
    console.log('PASS visible total at 180%', width, height, box.y);
  }
  await page.evaluate(async () => {
    const s = await import('/src/state.ts');
    s.portfolioErrors.value = { [s.accounts.value[0].address + ':1']: 'offline' };
  });
  await page.getByText('PARTIAL TOTAL', { exact: true }).waitFor();
  await page.evaluate(async () => {
    const s = await import('/src/state.ts');
    s.portfolioUpdatedAt.value = null;
    s.valuingWallets.value = true;
  });
  await page.getByText('LOADING', { exact: true }).waitFor();
  assert.equal(await total.textContent(), '—');
  await page.evaluate(async () => {
    const s = await import('/src/state.ts');
    s.valuingWallets.value = false;
    await s.valueAllWallets('portfolio');
  });
  const filters = button('FILTERS');
  assert.equal(await filters.getAttribute('data-tip'), 'Filters');
  await filters.press('Enter');
  await dialog.waitFor();
  assert.equal(await page.locator('.portfolio-funnel').getAttribute('aria-expanded'), 'true');
  const group = dialog.getByRole('checkbox', { name: 'Include Seed 1', exact: true });
  const wallets = dialog.locator('.portfolio-filter-members input');
  const selected = rows => rows.evaluateAll(nodes => nodes.map(node => node.checked));
  await search('Alice');
  await shot('portfolio-match');
  await click('Clear 1');
  await dialog.locator('.portfolio-filter-members input:not(:checked)').waitFor();
  await search('');
  assert.deepEqual(await selected(wallets), [false, true, true]);
  assert.equal(await group.evaluate(el => el.indeterminate), true);
  await search('Bob');
  assert.equal(await group.evaluate(el => el.indeterminate), false);
  assert.equal(await group.isChecked(), true);
  await group.click();
  await dialog.locator('.portfolio-filter-members input:not(:checked)').waitFor();
  await click('Select 1');
  await dialog.locator('.portfolio-filter-members input:checked').waitFor();
  await search('');
  assert.deepEqual(await selected(wallets), [false, true, true]);
  await search('missing');
  assert.ok(await button('Clear 0').isDisabled() && await button('Select 0').isDisabled());
  console.log('PASS matching group state, group actions and zero results');
  for (const [tab, query] of [['Assets', 'USDC'], ['Networks', 'Ethereum']]) {
    await click(tab);
    const rows = dialog.locator('.portfolio-check input');
    const before = await selected(rows);
    assert.ok(before.length > 1 && before.every(Boolean));
    await search(query);
    await click('Clear 1');
    await dialog.locator('.portfolio-check input:not(:checked)').waitFor();
    await search('');
    assert.equal((await selected(rows)).filter(value => !value).length, 1);
    await click('Clear selection');
    await page.waitForFunction(() => !document.querySelector('.portfolio-check input:checked'));
    await search(query);
    await click('Select 1');
    await dialog.locator('.portfolio-check input:checked').waitFor();
    await search('');
    assert.equal((await selected(rows)).filter(Boolean).length, 1);
    console.log('PASS hidden selections survive both actions', tab);
  }
  await click('Done');
  await page.getByText('FILTERED', { exact: true }).waitFor();
  assert.equal(await filters.getAttribute('data-tip'), 'Filters active');
  await filters.click();
  await click('Networks');
  await search('Ethereum');
  await click('Reset filters');
  await click('Done');
  await page.getByText('3 wallets · 5 assets').waitFor();
  await button('Manage portfolios').click();
  await button('Edit Shared').press('Enter');
  await search('Treasury');
  await click('Clear 1');
  await search('');
  assert.deepEqual(await selected(wallets), [true, true, false]);
  await search('Bob');
  await group.click();
  await search('Treasury');
  await click('Select 1');
  await click('Save');
  await page.locator('.portfolio-scope').filter({ hasText: '2 wallets' }).waitFor();
  await button('FILTERS').click();
  await dialog.locator('.portfolio-filter-members input').first().waitFor();
  assert.deepEqual(await dialog.locator('.portfolio-filter-members b').allTextContents(), ['Alice', 'Treasury']);
  await click('Done');
  assert.deepEqual(errors, []);
  console.log('PASS Reset filters and search-scoped named portfolio membership with watch-only wallet');
} finally {
  await browser.close();
  await server.close();
}
