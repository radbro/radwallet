/** Offline UI regression. Both samples are invalid. Never submit the form. */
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
  const page = await browser.newPage({ viewport: { width: 340, height: 340 }, serviceWorkers: 'block' });
  const shot = async name => {
    if (process.env.IMPORT_SETTINGS_SHOTS) {
      await page.screenshot({ path: process.env.IMPORT_SETTINGS_SHOTS + '/' + name + '.png' });
    }
  };
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push('unexpected external request');
    await route.abort();
  });
  await page.goto(origin);
  const existing = page.getByRole('button', { name: 'I ALREADY HAVE ONE' });
  await existing.waitFor();
  assert.ok(await existing.isDisabled());
  await page.locator('label.riskack input[type=checkbox]').check();
  await existing.click();
  await shot('import-empty');
  const submit = page.getByRole('button', { name: 'IMPORT', exact: true });
  const password = page.locator('input[name=password]');
  for (const [current, next, sample] of [
    ['Seed phrase', 'Private key', 'invalid! '.repeat(12)],
    ['Private key', 'Seed phrase', 'z'.repeat(64)],
  ]) {
    await password.fill('fixture only. do not submit.');
    const input = page.getByRole('textbox', { name: current, exact: true });
    assert.deepEqual(await input.evaluate(el => [
      el.spellcheck, el.autocomplete, el.getAttribute('autocorrect'), el.getAttribute('autocapitalize'),
    ]), [false, 'off', 'off', 'off']);
    await input.fill(sample);
    await page.getByRole('button', { name: current.toLowerCase(), exact: true }).click();
    assert.equal(await input.inputValue(), sample, 'selecting the current mode keeps its input');
    assert.ok(await submit.isEnabled());
    await page.getByRole('button', { name: next.toLowerCase(), exact: true }).press('Enter');
    const changed = page.getByRole('textbox', { name: next, exact: true });
    assert.equal(await changed.inputValue(), '');
    assert.ok(await submit.isDisabled());
    assert.ok(await password.evaluate(el => el.value.length > 0));
    await changed.press('ControlOrMeta+z');
    assert.equal(await changed.inputValue(), '', 'Undo must not restore the previous secret');
    assert.ok(await submit.isDisabled());
  }
  console.log('PASS import: explicit labels, private field settings, mode changes and Undo');
  await page.getByRole('button', { name: '← back' }).click();

  await page.evaluate(async () => {
    const state = await import('/src/state.ts');
    if (!state.DEMO) throw new Error('demo fixture required');
    state.accounts.value = [{
      index: 0, address: '0x1111111111111111111111111111111111111111', label: 'Wallet 1',
      named: false, kind: 'hd', groupId: 'seed-1', groupLabel: 'Seed 1', hdIndex: 0, labels: [],
    }];
    state.screen.value = 'settings';
  });
  const rows = page.locator('.setrowlink');
  const back = page.locator('.sectback');
  const focused = target => target.evaluate(el => document.activeElement === el);
  const scroll = () => page.evaluate(() => [document.documentElement.scrollTop, document.body.scrollTop]);
  await rows.first().focus();
  for (let i = 1; i < await rows.count(); i++) await page.keyboard.press('Tab');
  for (const keyboard of [true, false]) {
    const row = keyboard ? rows.last() : rows.filter({ hasText: 'ADDRESS BOOK' });
    if (keyboard) assert.ok(await focused(row));
    else await row.evaluate(el => el.scrollIntoView({ block: 'center' }));
    const before = await scroll();
    assert.ok(before.some(offset => offset > 0), 'the fixture needs to scroll');
    if (keyboard) await page.keyboard.press('Enter');
    else await row.click();
    await back.waitFor();
    assert.deepEqual(await scroll(), [0, 0]);
    assert.ok(await focused(back));
    if (keyboard) await page.keyboard.press('Space');
    else await back.click();
    await row.waitFor();
    assert.ok(await focused(row));
    assert.deepEqual(await scroll(), before);
    assert.ok(await row.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= document.querySelector('.tabbar').getBoundingClientRect().top;
    }), 'the restored row must be visible above the tab bar');
    if (keyboard) await shot('settings-restored');
    console.log('PASS Settings: restored focus and scroll', keyboard ? 'keyboard' : 'pointer', before);
  }

  await page.setViewportSize({ width: 340, height: 600 });
  await rows.filter({ hasText: 'NETWORKS' }).click();
  const rotation = page.locator('details', { hasText: 'How rotation works' });
  assert.equal(await rotation.evaluate(el => el.open), false);
  await rotation.locator('summary').press('Enter');
  assert.equal(await rotation.evaluate(el => el.open), true);
  await back.click();

  await rows.filter({ hasText: 'DISPLAY' }).click();
  await page.getByRole('slider', { name: 'text size' }).press('End');
  await page.locator('body[data-ui-scale="large"]').waitFor();
  const reset = page.getByRole('button', { name: 'Reset text size to 100%' });
  await page.keyboard.press('Tab');
  assert.ok(await focused(reset));
  assert.ok(await reset.evaluate(el => {
    const r = el.getBoundingClientRect();
    const slider = document.querySelector('.slider').getBoundingClientRect();
    return r.width >= 44 && r.height >= 44 && r.left >= slider.right && r.right <= innerWidth;
  }), 'at 180%, keep Reset beside the slider so its tooltip opens inside the popup');
  await reset.press('Enter');
  assert.equal(await page.locator('.scaleval').innerText(), '100%');
  console.log('PASS Settings: keyboard disclosure and reset at 180% text');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
}
