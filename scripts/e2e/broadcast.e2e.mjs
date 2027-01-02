/** No keys or live network. Use an isolated popup with a fake signer and a controlled swap plan. */
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium, firefox } from 'playwright-core';
import { fileURLToPath } from 'node:url';

const recipient = '0x2222222222222222222222222222222222222222';
const txHash = n => '0x' + String(n).repeat(64);
const server = await createServer({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
  plugins: [{
    name: 'fixture-plan', enforce: 'pre',
    transform(source, id) {
      if (id.endsWith('/screens/swap.tsx')) return source
        .replace('Date.now() + 180_000', 'Date.now() + (window.fixture.outcome === "timeout" ? 0 : 180_000)')
        .replace("from '@radwallet/core'", "from 'virtual:fixture-plan'");
    },
    resolveId(id) { if (id === 'virtual:fixture-plan') return '\0' + id; },
    load(id) {
      if (id !== '\0virtual:fixture-plan') return;
      return `
        export * from '@radwallet/core';
        export const quoteSwap = async () => ({ amountOut: 1000n, minOut: 900n, protocol: 'v4', fees: [] });
        export const describeRoute = () => 'fixture route';
        const step = tag => ({ tx: { to: '${recipient}', data: tag } });
        const weth = '0x' + '9'.repeat(40);
        export const previewDappTx = async () => ({ ok: true, gasLimit: '0x5208', maxFeeWei: '0x1', gasWei: 1n, gasEth: '0', out: [], in_: [] });
        export const planSwap = async () => ({
          approvals: [], swap: step('0xbb'),
          wrap: window.fixture.wrap ? step('0xaa') : undefined,
          unwrap: window.fixture.wrap ? undefined : { label: 'unwrap', weth, build: () => step('0xcc').tx },
        });
        export const chainClient = () => ({
          getTransactionReceipt: async ({ hash }) => {
            const status = window.fixture.outcome;
            if (status === 'timeout') throw Error('timeout');
            const logs = [{ address: weth, topics: [
              '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
              '0x' + '0'.repeat(24) + '9'.repeat(40), '0x' + '0'.repeat(24) + '1'.repeat(40),
            ], data: '0x3e8' }];
            return { logs, transactionHash: status === 'replacement' ? '0x00' : hash, status };
          }
        });
      `;
    },
  }],
});
await server.listen();
const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = process.env.E2E_BROWSER === 'firefox' ? await firefox.launch() : await chromium.launch({ channel: 'chromium' });
const errors = [];
try {
  const context = await browser.newContext({ viewport: { width: 372, height: 600 }, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    const fixture = window.fixture = {
      tag: '1', sends: [], copied: '', historyMode: 'hold', outcome: 'success', wrap: false,
    };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async hash => { fixture.copied = hash; } } });
    const status = { locked: false, accounts: [{ index: 0, address: '0x' + '1'.repeat(40), label: 'Wallet 1',
      groupId: 'fixture', groupLabel: 'Fixture', kind: 'hd', pathIndex: 0, labels: [] }], stealthMetas: {}, labels: [] };
    const chrome = window.chrome ?? {};
    const listeners = new Set();
    fixture.emit = msg => listeners.forEach(listener => listener(msg));
    chrome.runtime = { id: 'broadcast-fixture', onMessage: {
      addListener(fn) { listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); },
    },
      sendMessage(message, callback) {
        if (message.t === 'sess.status') callback(status);
        else if (message.t === 'sess.sendTx') {
          fixture.sends.push(message.tx.data);
          if (message.tx.data && message.tx.data === fixture.reject) callback({ error: 'fixture rejected step' });
          else callback({ hash: '0x' + (fixture.sends.length === 1 ? fixture.tag : 'f').repeat(64) });
        } else callback?.(null);
      },
    };
    const stored = { chainId: '1', pools: JSON.stringify(Object.fromEntries(
      [1, 8453, 4663, 42161, 57073, 11155111, 84532, 46630, 763373].map(id => [id, { endpoints: [location.origin + '/mock-rpc'], epoch: 0 }]))) };
    chrome.storage = { local: {
      get(key, callback) { callback({ [key]: stored[key] }); },
      set(items, callback) {
        if (items.history && fixture.historyMode !== 'ok') {
          const fail = () => {
            chrome.runtime.lastError = { message: 'fixture storage full' };
            callback();
            delete chrome.runtime.lastError;
          };
          if (fixture.historyMode === 'hold') fixture.fail = fail;
          else fail();
          return;
        }
        Object.assign(stored, items);
        callback?.();
      },
    } };
    window.chrome = chrome;
  });
  let online = false;
  let receipt = null;
  let knownHash = null;
  let finalNonce = '0x5';
  const requests = [];
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      errors.push(url.host);
      return route.abort();
    }
    if (url.pathname !== '/mock-rpc') return route.continue();
    const { id, method, params } = route.request().postDataJSON();
    requests.push(method);
    let result = '0x';
    if (method === 'eth_getTransactionReceipt') {
      result = receipt ? { transactionHash: params[0], status: receipt, logs: [] } : null;
    } else if (method === 'eth_estimateGas') result = '0x5208';
    else if (method === 'eth_gasPrice') result = '0x1';
    else if (method === 'eth_getBalance') result = '0x1bc16d674ec80000';
    else if (method === 'eth_blockNumber') result = '0x123';
    else if (method === 'eth_getTransactionCount') result = params[1] === 'finalized' ? finalNonce : '0x6';
    else if (method === 'eth_getTransactionByHash') result = knownHash && params[0] === knownHash ? { hash: knownHash } : null;
    else if (method === 'eth_getBlockByNumber') result = { number: '0x123', timestamp: '0x1234567', transactions: [], baseFeePerGas: '0x1' };
    const response = online ? { result } : { error: { code: -32603, message: 'fixture unavailable' } };
    return route.fulfill({ json: { id, jsonrpc: '2.0', ...response } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + '/?approve=broadcast-fixture');
  await page.getByText('This approval has expired.').waitFor();
  const button = name => page.getByRole('button', { name, exact: true });
  const shots = async name => {
    await page.evaluate(() => window.fixture.state.hush());
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.broadcast-row,.hash-actions,.broadcasts')]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)), []);
    if (process.env.BROADCAST_SHOTS) await page.screenshot({ path: process.env.BROADCAST_SHOTS + '-' + name + '.png' });
  };
  await page.evaluate(async () => {
    const s = window.fixture.state = await import('/src/state.ts');
    s.balances.value = [{ symbol: 'ETH', name: 'Ether', chainId: 1, decimals: 18, amount: '2', raw: 2n * 10n ** 18n }];
    s.openSend({ kind: 'native', chainId: 1 });
  });
  const address = page.getByPlaceholder('0x… or name.eth');
  const amount = page.getByPlaceholder('amount in ETH');
  await address.fill(recipient);
  await amount.fill('0.5');
  await button('SIMULATE').press('Enter');
  await button('RETRY SIMULATION').waitFor();
  await shots('retry');
  assert.equal(await button('SIGN & SEND').count(), 0);
  online = true;
  await button('RETRY SIMULATION').click();
  await button('SIGN & SEND').waitFor();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 600 });
    const refuse = await button('REFUSE').boundingBox();
    const sign = await button('SIGN & SEND').boundingBox();
    assert.ok(Math.abs(refuse.width - sign.width) < 1 && Math.abs(refuse.height - sign.height) < 1,
      'Send and refusal controls must remain equal at ' + width);
  }
  await page.setViewportSize({ width: 372, height: 600 });
  assert.equal(await address.inputValue(), recipient);
  assert.equal(await amount.inputValue(), '0.5');
  assert.equal(await page.evaluate(() => fixture.sends.length), 0);
  const doubleClick = control => control.evaluate(node => { node.click(); node.click(); });
  await doubleClick(button('SIGN & SEND'));
  const hash = page.locator('.broadcast-row .txlink');
  await hash.waitFor();
  assert.equal(await hash.innerText(), txHash(1));
  await page.evaluate(() => fixture.fail());
  await page.getByText(/Activity save failed/).waitFor();
  const copy = button('Copy hash 0x1111…1111 on Ethereum');
  assert.equal(await copy.getAttribute('data-tip'), 'Copy hash');
  await copy.press('Enter');
  assert.ok(await copy.evaluate(el => {
    const warning = el.closest('.broadcast-row').querySelector('[role=alert]');
    return warning.textContent.includes('Do not resend') &&
      warning.getBoundingClientRect().top >= el.getBoundingClientRect().bottom;
  }), 'the focused copy tooltip must not hide the resend warning');
  assert.equal(await page.evaluate(() => fixture.copied), txHash(1));
  assert.equal(await button('SIGN & SEND').count(), 0);
  assert.equal(await page.evaluate(() => fixture.sends.length), 1);
  await shots('send');
  await button('DONE').click();
  console.log('PASS send simulation outage, retry, same inputs, one accepted hash before failed history, clipboard');

  await page.evaluate(async hash => {
    fixture.historyMode = 'ok';
    const { recordTx } = await import('/src/history.ts');
    await recordTx({ hash, chainId: 1, kind: 'send' });
    fixture.state.screen.value = 'activity';
  }, txHash(1));
  const checks = requests.length;
  await page.getByText(/No receipt yet/).waitFor();
  online = false;
  const recheck = button('Recheck status for 0x1111…1111 on Ethereum');
  assert.equal(await recheck.getAttribute('data-tip'), 'Recheck status');
  const link = page.getByRole('link', { name: 'Open explorer for 0x1111…1111 on Ethereum' });
  assert.equal(await link.getAttribute('href'), 'https://etherscan.io/tx/' + txHash(1));
  assert.equal(await link.getAttribute('data-tip'), 'Open explorer');
  await recheck.press('Enter');
  await page.getByText(/No usable network response/).waitFor();
  await shots('activity');
  const elapsed = page.getByText(/^\d+[smhd] ago$/);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 600 });
    assert.ok(await elapsed.evaluate(el => el.offsetHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1),
      'Time stays on one line at ' + width);
  }
  await page.setViewportSize({ width: 372, height: 600 });
  online = true;
  receipt = '0x1';
  await recheck.press('Space');
  await page.getByText(/CONFIRMED/).waitFor();
  assert.equal(await recheck.count(), 0);
  assert.equal(await page.evaluate(() => fixture.sends.length), 1);
  assert(requests.slice(checks).every(method => method === 'eth_getTransactionReceipt'));
  console.log('PASS Activity missing receipt, RPC unavailable, read-only recheck to confirmed while open');

  let scenario = 1;
  const swap = async (options, expected, note) => {
    const tag = (++scenario).toString(16);
    await page.evaluate(opts => {
      Object.assign(fixture, opts);
      fixture.sends = [];
      const s = fixture.state;
      s.chainId.value = 8453;
      s.balances.value = [{ symbol: 'ETH', name: 'Ether', chainId: 8453, decimals: 18, amount: '2', raw: 2n * 10n ** 18n }];
      s.screen.value = 'swap';
    }, { ...options, tag });
    const control = button('REVIEW SWAP');
    await control.click();
    await doubleClick(button('SIGN & SEND'));
    await page.getByText(note).first().waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => !b.disabled && b.innerText === 'NEW SWAP'));
    assert.deepEqual(await page.evaluate(() => fixture.sends), expected);
    assert.equal(await control.count(), 0);
    const hashes = [txHash(tag)];
    if (expected.length === 2 && !options.reject) hashes.push(txHash('f'));
    assert.deepEqual(await hash.allInnerTexts(), hashes);
    await shots(options.wrap ? 'wrap' : options.reject ? 'unwrap-failed' : 'swap-' + options.outcome);
    if (options.outcome === 'timeout') {
      receipt = '0x1';
      await button(`Recheck status for 0x${tag.repeat(4)}…${tag.repeat(4)} on Base`).click();
      await page.locator('.broadcast-row').getByText('CONFIRMED').waitFor();
      assert.deepEqual(await page.evaluate(() => fixture.sends), expected, 'status check must not resume signing');
      receipt = null;
    }
    await page.evaluate(() => { fixture.state.screen.value = 'activity'; });
    await page.locator('.swaphead').waitFor({ state: 'detached' });
  };
  await swap({ wrap: false, outcome: 'success', reject: '0xcc', historyMode: 'fail' }, ['0xbb', '0xcc'], /Unwrap incomplete/);
  await swap({ wrap: true, outcome: 'success', reject: '0xbb', historyMode: 'ok' }, ['0xaa', '0xbb'], /Swap incomplete/);
  await swap({ wrap: false, outcome: 'reverted', reject: null }, ['0xbb'], 'REVERTED');
  await swap({ wrap: false, outcome: 'replacement' }, ['0xbb'], 'STATUS UNAVAILABLE');
  receipt = null;
  await swap({ wrap: false, outcome: 'timeout' }, ['0xbb'], 'PENDING');
  await swap({ wrap: false, outcome: 'success' }, ['0xbb', '0xcc'], /UNWRAP · Base/);
  console.log('PASS wrap and swap failure, unwrap failure, revert, replacement, pending, complete swap, no duplicates');

  // Keep the fixed plan and surface the hash even if the post-transfer recovery write fails.
  const stealth = await page.evaluate(async () => {
    const { kv } = await import('/src/storage.ts');
    const { session, savePendingStealthSend, listPendingStealthSends } = await import('/src/session.ts');
    const { runStealthSend } = await import('/src/stealthflow.ts');
    const from = fixture.state.account.value.address;
    const pending = { id: 'fixture', status: 'prepared', from,
      plan: { from, stealthAddress: '0x' + '9'.repeat(40) } };
    await savePendingStealthSend(pending);
    const set = kv.set;
    kv.set = async (key, value) => {
      if (key === 'stealthPending' && JSON.parse(value)[0]?.transferHash) throw Error('full');
      return set(key, value);
    };
    const hashes = [];
    let announces = 0;
    let transfers = 0;
    session.announceStealthPlan = async () => { announces++; return '0x' + '7'.repeat(64); };
    let confirmed = false;
    session.transferStealthPlan = async () => {
      if (!confirmed) throw Error('not finalized');
      transfers++;
      return '0x' + '8'.repeat(64);
    };
    const run = entry => runStealthSend(entry, 0, ['https://fixture.invalid'], () => {}, (_, hash) => hashes.push(hash))
      .then(() => 'ok', error => error.message);
    const failedConfirmation = await run(pending);
    const beforeConfirmation = transfers;
    const [stored] = await listPendingStealthSends();
    confirmed = true;
    const first = await run(stored);
    kv.set = set;
    const [saved] = await listPendingStealthSends();
    return { announces, transfers, hashes, first, failedConfirmation, beforeConfirmation, stored, saved };
  });
  assert.match(stealth.failedConfirmation, /not finalized/);
  assert.equal(stealth.beforeConfirmation, 0);
  assert.equal(stealth.stored.announceHash, txHash(7));
  assert.equal(stealth.announces, 1);
  assert.equal(stealth.transfers, 1);
  assert.deepEqual(stealth.hashes, [txHash(7), txHash(8)]);
  assert.deepEqual(stealth.saved, stealth.stored);
  assert.match(stealth.first, /full/i);
  console.log('PASS stealth recovery save failure retains the fixed plan and surfaces both accepted hashes');

  const eventHash = txHash(9);
  await page.evaluate(async hash => {
    const { recordTx } = await import('/src/history.ts');
    await recordTx({ hash, chainId: 1, kind: 'send' });
    fixture.state.screen.value = 'swap';
  }, eventHash);
  await page.locator('.swaphead').waitFor();
  await page.evaluate(() => { fixture.state.screen.value = 'activity'; });
  const eventRow = page.locator('.panel').filter({ hasText: eventHash });
  await eventRow.getByText(/No receipt yet/).waitFor();
  await page.evaluate(hash => fixture.emit({ type: 'wallet-transaction-confirmed', chainId: 1,
    hash, status: 'failed' }), eventHash);
  await eventRow.getByText('Transaction reverted.').waitFor();
  assert.equal(await eventRow.getByRole('button', { name: /^Recheck status/ }).count(), 0);
  console.log('PASS Activity consumes a worker revert while open');

  // Another transaction used the nonce: the row waits for finality, then settles and stays settled.
  const lost = txHash('b');
  const reopen = async () => {
    await page.evaluate(() => { fixture.state.screen.value = 'swap'; });
    await page.locator('.swaphead').waitFor();
    await page.evaluate(() => {
      fixture.state.stealthMetas.value = { fixture: 'st:eth:0x' + '2'.repeat(132) };
      fixture.state.screen.value = 'activity';
    });
  };
  await page.evaluate(async hash => {
    const { recordTx } = await import('/src/history.ts');
    const { rememberSent } = await import('/src/sent.ts');
    const { savePendingStealthSend, listPendingStealthSends, removePendingStealthSend } = await import('/src/session.ts');
    const from = fixture.state.account.value.address;
    for (const old of await listPendingStealthSends()) await removePendingStealthSend(old.id);
    await rememberSent({ hash, chainId: 1, from, nonce: 5, value: '0x1', gas: '0x5208', maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' });
    await recordTx({ hash, chainId: 1, kind: 'send' });
    await savePendingStealthSend({ id: 'lost', status: 'transfer_sent', from, createdAt: Date.now(), amountEth: '0.5',
      announceHash: '0x' + '7'.repeat(64), transferHash: '0x' + 'c'.repeat(64),
      plan: { from, stealthAddress: '0x' + '9'.repeat(40), valueWei: '500000000000000000', totalMaxWei: '500000000000000001',
        announce: { nonce: 4 }, transfer: { nonce: 5 } } });
  }, lost);
  await reopen();
  const lostRow = page.locator('.panel').filter({ hasText: lost }).last();
  await lostRow.getByText(/Not final yet/).waitFor();
  await lostRow.getByText('PENDING').waitFor();
  finalNonce = '0x6';
  await lostRow.getByRole('button', { name: /^Recheck status/ }).click();
  await lostRow.getByText('REPLACED').waitFor();
  await lostRow.getByText(/can no longer confirm/).waitFor();
  assert.equal(await lostRow.getByText('speed up').count(), 0);
  await lostRow.scrollIntoViewIfNeeded();
  await shots('replaced');
  await reopen();
  const inbox = page.locator('.stealthinbox');
  await inbox.getByText(/did not go through/).waitFor();
  assert.equal(await inbox.getByRole('button', { name: /^(check|finish|SIGN & SEND)$/ }).count(), 0);
  await inbox.getByText(/did not go through/).scrollIntoViewIfNeeded();
  await shots('stealth-replaced');
  await button('REMOVE FROM LIST').click();
  await inbox.getByText(/did not go through/).waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(async () => (await (await import('/src/session.ts')).listPendingStealthSends()).length), 0);
  online = false;
  await reopen();
  await lostRow.getByText('REPLACED').waitFor();
  await lostRow.getByRole('button', { name: /^Recheck status/ }).click();
  await lostRow.getByText(/UNAVAILABLE/).waitFor();
  online = true;
  await lostRow.getByRole('button', { name: /^Recheck status/ }).click();
  await lostRow.getByText('REPLACED').waitFor();
  console.log('PASS Activity settles a transaction whose nonce another one used, and keeps it settled');
  await lostRow.getByText(/Replacement unknown/).waitFor();
  const original = txHash('a');
  const faster = txHash('d');
  const cancelled = txHash('e');
  const external = txHash(0);
  await page.evaluate(async ({ original, faster, cancelled, lost, external, recipient }) => {
    const { recordTx, observeReplacement, updateStatus } = await import('/src/history.ts');
    const { rememberSent } = await import('/src/sent.ts');
    const from = fixture.state.account.value.address;
    const sent = {
      chainId: 1, from, nonce: 8, value: '0x6f05b59d3b20000', data: '0x', to: recipient,
      gas: '0x5208', maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1',
    };
    const block = { blockNumber: 123n, blockHash: '0x' + '7'.repeat(64) };
    await observeReplacement(1, lost, {
      replacedTransaction: { hash: lost },
      transaction: { ...sent, ...block, hash: external, nonce: 5 },
      transactionReceipt: { ...block, transactionHash: external, status: 'reverted', from },
    });
    for (const [hash, replacement] of [[original, undefined], [faster, 'speed-up'], [cancelled, 'cancel']]) {
      const cancel = replacement === 'cancel';
      const to = cancel ? from : recipient;
      await rememberSent({ ...sent, hash, to, value: cancel ? '0x0' : sent.value });
      await recordTx({ hash, kind: 'send', chainId: 1, to, replacement });
      if (hash !== faster) await updateStatus(hash, 'replaced');
    }
  }, { original, faster, cancelled, lost, external, recipient });
  const sendsBefore = await page.evaluate(() => fixture.sends.length);
  await reopen();
  const group = page.locator('details.tx-attempts');
  const summary = group.locator(':scope > summary');
  await summary.getByText('PENDING').waitFor();
  assert.equal(await group.count(), 1);
  assert.match(await summary.innerText(), /3 attempts · nonce 8/);
  await summary.press('Enter');
  const attempts = group.locator('.tx-attempt');
  assert.deepEqual(await attempts.locator('.tx-identifier').allTextContents(), [original, faster, cancelled]);
  await attempts.nth(1).getByText('Speed-up').waitFor();
  await attempts.last().getByText('Cancellation').waitFor();
  await attempts.nth(1).getByText('No receipt yet.').waitFor();
  receipt = '0x1';
  await attempts.nth(1).getByRole('button', { name: /^Recheck status/ }).click();
  await summary.getByText('CONFIRMED').waitFor();
  const details = attempts.nth(1).locator('summary');
  await details.press('Enter');
  await attempts.nth(1).getByText(/Receipt seen/).waitFor();
  await details.press('Enter');
  assert.match(await summary.innerText(), /0.5 ETH → 0x2222…2222/);
  assert.equal(await group.getByText('speed up').count(), 0);
  assert.equal(await attempts.getByRole('button', { name: /^Copy hash/ }).count(), 3);
  assert.equal(await group.getByText(/Replacement unknown/).count(), 0);
  const externalRow = page.locator('.tx-attempt').filter({ hasText: lost });
  await externalRow.getByText(/Node reported a replacement · failed/).waitFor();
  await externalRow.getByText(external).waitFor();
  assert.equal(await page.evaluate(() => fixture.sends.length), sendsBefore);
  for (const width of [320, 372]) {
    await page.setViewportSize({ width, height: 600 });
    assert.ok(await group.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'group fits ' + width);
  }
  await group.evaluate(el => el.scrollIntoView({ block: 'start' }));
  await page.mouse.move(1, 1);
  await shots('replacement-history');
  await summary.click();
  await attempts.nth(1).getByText('Speed-up').waitFor({ state: 'hidden' });
  await reopen();
  await summary.getByText('CONFIRMED').waitFor();
  assert.equal(await group.getAttribute('open'), null);
  console.log('PASS Activity groups a speed-up and a losing cancellation. External replacement stays separate. No second send.');
  // If a node finds the original, the previous replacement evidence goes
  // away. A second final nonce decision cannot bring that stale hash back.
  receipt = null;
  knownHash = lost;
  const checkLost = externalRow.getByRole('button', { name: /^Recheck status/ });
  await checkLost.click();
  await externalRow.getByText('PENDING').waitFor();
  knownHash = null;
  await checkLost.click();
  await externalRow.getByText(/Replacement unknown/).waitFor();
  assert.equal(await externalRow.getByText(external).count(), 0);
  console.log('PASS reopening a nonce discards the stale observed replacement from Activity');

  const prior = '0x' + 'ab'.repeat(32);
  await page.evaluate(async hash => {
    const { recordTx } = await import('/src/history.ts');
    await recordTx({ hash, kind: 'send', chainId: 1, status: 'confirmed' });
  }, prior);
  await reopen();
  const oldRow = page.locator('.tx-attempt').filter({ hasText: prior });
  const checkOld = oldRow.getByRole('button', { name: /^Recheck status/ });
  await oldRow.getByText('PRIOR RECORD · CONFIRMED').waitFor();
  await checkOld.click();
  await oldRow.getByText(/No matching receipt yet/).waitFor();
  await oldRow.getByText('PRIOR RECORD · CONFIRMED').waitFor();
  receipt = '0x0';
  await checkOld.click();
  await oldRow.getByText('FAILED').waitFor();
  await checkOld.waitFor({ state: 'detached' });
  await reopen();
  await oldRow.getByText('FAILED').waitFor();
  assert.equal(await oldRow.getByText(/PRIOR RECORD/).count(), 0);
  assert.equal(await checkOld.count(), 0);
  assert.equal(await page.evaluate(() => fixture.sends.length), sendsBefore);
  console.log('PASS an older standalone record retains its label until its own receipt is verified');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
}
