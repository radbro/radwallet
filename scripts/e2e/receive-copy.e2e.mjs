/** No secrets or external traffic. All account and clipboard data stays in this fixture. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium, firefox } from 'playwright-core';
import qrcode from 'qrcode-generator';

const server = await createServer({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
  define: { 'import.meta.env.VITE_DEMO': JSON.stringify('1') },
});
await server.listen();
const origin = server.resolvedUrls.local[0];
const browser = process.env.E2E_BROWSER === 'firefox'
  ? await firefox.launch() : await chromium.launch({ channel: 'chromium' });
try {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 320, height: 600 } });
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    if (route.request().url().startsWith(origin)) return route.continue();
    errors.push('unexpected request');
    return route.abort();
  });
  const addresses = ['aBcD', 'eF12', '3456'].map(end => '0x' + '0'.repeat(36) + end);
  const stealth = 'st:eth:0x' + 'ab'.repeat(66);
  await page.goto(origin + '?panel=1');
  await page.waitForFunction(async () => (await import('/src/state.ts')).screen.value === 'welcome');
  await page.evaluate(async ({ addresses, stealth }) => {
    const state = window.fixture = await import('/src/state.ts');
    window.writes = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { async writeText(text) {
        if (window.denied) throw new Error('private error details');
        window.writes.push(text);
      } },
    });
    state.accounts.value = addresses.map((address, index) => ({
      address, index, label: 'Wallet 1', named: true, labels: [],
      kind: index === 2 ? 'imported' : 'hd', hdIndex: index === 2 ? -1 : 0,
      groupId: index === 2 ? 'imported' : 'seed-' + (index + 1),
      groupLabel: index === 2 ? 'imported keys' : 'Seed #' + (index + 1),
    }));
    state.walletValues.value = Object.fromEntries(addresses.map(a => [a, 0]));
    state.stealthMetas.value = { 'seed-1': stealth };
    state.chainId.value = 8453;
    state.viewChain.value = 1;
    state.screen.value = 'home';
  }, { addresses, stealth });

  const shot = async name => {
    if (process.env.RECEIVE_SHOTS) await page.screenshot({ path: process.env.RECEIVE_SHOTS + '/' + name + '.png' });
  };
  const button = name => page.getByRole('button', { name, exact: true });
  const writes = () => page.evaluate(() => window.writes);
  async function feedback(text) {
    await page.locator('.toastmsg', { hasText: text }).waitFor();
    assert.doesNotMatch(await page.locator('.toastmsg').innerText(), /private error details/);
    await page.locator('.toast .x').click();
  }
  async function fits(dialog) {
    assert.equal(await dialog.evaluate(box => [box, ...box.querySelectorAll('.drawerbody, .drawerhead')]
      .every(el => el.scrollWidth <= el.clientWidth + 1)), true, 'drawer must fit the narrow viewport');
  }

  const receive = page.locator('.actions .tile', { hasText: 'RECEIVE' });
  const sheet = page.getByRole('dialog', { name: 'receive' });
  await receive.click();
  await sheet.waitFor();
  const standard = sheet.getByRole('region', { name: 'Standard wallet address' });
  const privateReceive = sheet.getByRole('region', { name: 'Stealth receive on Ethereum' });
  assert.equal(await standard.locator('.addr').innerText(), addresses[0]);
  assert.match(await standard.innerText(), /Active network · Base/);
  assert.equal(await privateReceive.locator('.addr').innerText(), stealth);
  const code = qrcode(0, 'M');
  code.addData(addresses[0]);
  code.make();
  const modules = [];
  for (let y = 0; y < code.getModuleCount(); y++) {
    for (let x = 0; x < code.getModuleCount(); x++) if (code.isDark(y, x)) modules.push([x, y]);
  }
  const src = await standard.locator('.qr').getAttribute('src');
  const svg = decodeURIComponent(src.split(',')[1]);
  assert.deepEqual([...svg.matchAll(/<rect x="(\d+)" y="(\d+)"/g)].map(m => [+m[1], +m[2]]), modules);
  await fits(sheet);
  const identifiersFit = async () => {
    const lines = await sheet.locator('.addr').evaluateAll(nodes => nodes.map(el => {
      const range = document.createRange();
      const rows = new Map();
      for (let i = 0; i < el.firstChild.length; i++) {
        range.setStart(el.firstChild, i);
        range.setEnd(el.firstChild, i + 1);
        const y = range.getBoundingClientRect().y;
        rows.set(y, (rows.get(y) ?? 0) + 1);
      }
      return [...rows.values()];
    }));
    assert.deepEqual(lines.map(row => row.reduce((a, b) => a + b, 0)), [addresses[0].length, stealth.length]);
    assert.ok(lines.flat().every(n => n > 5), 'No short fragment at the end of an address: ' + JSON.stringify(lines));
  };
  await identifiersFit();
  await shot('standard');
  // Firefox may put a scrollable region in the tab sequence.
  assert.ok(await button('Close receive').evaluate(el => el === document.activeElement));
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Tab');
    if (await button('COPY ADDRESS').evaluate(el => el === document.activeElement)) break;
  }
  assert.ok(await button('COPY ADDRESS').evaluate(el => el === document.activeElement));
  await page.keyboard.press('Enter');
  await feedback('Wallet address copied.');
  await button('COPY STEALTH ADDRESS').click();
  await feedback('Stealth address copied.');
  assert.deepEqual(await writes(), [addresses[0], stealth]);
  await shot('stealth');
  await page.evaluate(() => { window.denied = true; });
  await button('COPY STEALTH ADDRESS').click();
  await feedback('Stealth address was not copied.');
  await button('COPY ADDRESS').click();
  await feedback('Wallet address was not copied.');
  assert.deepEqual(await writes(), [addresses[0], stealth]);
  await page.evaluate(() => { window.fixture.chainId.value = 11155111; });
  await standard.getByText(/Sepolia.*TESTNET/).waitFor();
  assert.equal(await standard.locator('.qr').getAttribute('src'), src);
  await page.evaluate(() => {
    const s = window.fixture;
    s.prefs.value = { ...s.prefs.value, uiScale: 1.8 };
  });
  await page.locator('body[data-ui-scale="large"]').waitFor();
  await sheet.locator('.drawerbody').evaluate(el => el.scrollTop = 0);
  await identifiersFit();
  await shot('large');
  await fits(sheet);
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement.matches('.actions .tile') && document.activeElement.textContent.includes('RECEIVE'));
  await page.evaluate(() => {
    const s = window.fixture;
    s.prefs.value = { ...s.prefs.value, uiScale: 1 };
    s.selected.value = 2;
    window.denied = false;
  });
  await receive.click();
  await privateReceive.getByText(/this wallet uses an imported private key/).waitFor();
  assert.equal(await button('COPY STEALTH ADDRESS').count(), 0);
  await button('COPY ADDRESS').click();
  await feedback('Wallet address copied.');
  await button('Close receive').click();
  await page.evaluate(() => { window.fixture.selected.value = 0; });
  await page.getByTitle('all your wallets').click();
  const wallets = page.getByRole('dialog', { name: 'wallets' });
  await wallets.waitFor();
  await fits(wallets);
  assert.ok(await wallets.locator('.nick').evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth + 1)));
  await shot('wallets');
  for (const i of [0, 1]) {
    const identity = 'Seed #' + (i + 1) + ' · 0x0000…' + addresses[i].slice(-4);
    const copy = button("copy Wallet 1's address · " + identity);
    const more = button('more for Wallet 1 · ' + identity);
    await copy.click();
    await feedback('Wallet address copied.');
    assert.equal((await writes()).at(-1), addresses[i]);
    await more.click();
    assert.equal(await more.getAttribute('aria-expanded'), 'true');
    await more.click();
    assert.equal(await page.evaluate(() => window.fixture.selected.value), 0);
  }
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await wallets.locator('.copyaddr').first().click();
  await feedback('Wallet address was not copied.');
  assert.deepEqual(await writes(), [addresses[0], stealth, addresses[2], addresses[0], addresses[1]]);
  assert.deepEqual(errors, []);
  console.log('PASS raw QR, active network, both copy formats, denied clipboard, imported keys and duplicate labels at 320px');
} finally {
  await browser.close();
  await server.close();
}
