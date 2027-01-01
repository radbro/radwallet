/** Source-level browser regression; isolated Vite server, public fixture accounts, no signing. */
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, erc20Abi, multicall3Abi, parseAbi, parseUnits } from 'viem';
import { fileURLToPath } from 'node:url';

const owner = '0x1111111111111111111111111111111111111111';
const recipient = '0x2222222222222222222222222222222222222222';
const otherRecipient = '0x4444444444444444444444444444444444444444';
const token = '0x3333333333333333333333333333333333333333';
const rad = '0xdDc6625FEcA10438857DD8660C021Cd1088806FB';
const server = await createServer({
  root: fileURLToPath(new URL('../../apps/wallet', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error',
});
await server.listen();
const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
const browser = await chromium.launch({ channel: process.env.E2E_CHANNEL || 'chromium', headless: true });
const context = await browser.newContext({ serviceWorkers: 'block' });
const errors = [];
const rpc = [];
let releaseOld;
let oldPreviewArrived;
const oldPreview = new Promise((resolve) => { oldPreviewArrived = resolve; });
const oldGate = new Promise((resolve) => { releaseOld = resolve; });
let quoteOut = parseUnits('9007199254740993.000000000000000001', 18);
const initialQuoteOut = quoteOut;
// a node that reads ETH and refuses every contract call, as a relay or a node under load does
let refuseCalls = false;
let nodeDown = false;
// $RAD in the wallet, once set: the node then answers multicall3 like a real one
let radWei = null;
// what the quoter pays for one $RAD, once set
let radPrice = null;
// while set, an answer is fixed when its request arrives and delivered when this resolves
let hold = null;
let heldCount = 0;
// narrows `hold` to some requests
let holdOnly = null;
let nativeWei = 0n;
try {
  await context.addInitScript(({ owner, origin }) => {
    const stored = {
      chainId: '1', pools: JSON.stringify(Object.fromEntries([1, 8453, 42161, 4663, 57073, 11155111, 84532, 46630]
        .map((chain) => [chain, { endpoints: [`${origin}/quantity-rpc`], epoch: 0 }]))),
    };
    window.__sends = [];
    window.__stored = stored;
    const status = { locked: false, accounts: [{ index: 0, address: owner,
      label: 'Wallet 1', groupId: 'fixture', groupLabel: 'Fixture', kind: 'hd', pathIndex: 0, labels: [],
    }], stealthMetas: {}, labels: [] };
    const chrome = window.chrome ?? {};
    chrome.runtime = { id: 'quantity-fixture', onMessage: { addListener() {}, removeListener() {} },
      sendMessage(message, callback) {
        if (message.t === 'sess.status') callback(status);
        else if (message.t === 'sess.sendTx') {
          window.__sends.push(message);
          callback(window.__unsure
            ? { error: 'RPC returned no valid transaction hash.', sentHash: `0x${'c'.repeat(64)}` }
            : { hash: `0x${'a'.repeat(64)}` });
        } else callback?.(null);
      },
    };
    chrome.storage = { local: {
      get(key, callback) { callback({ [key]: stored[key] }); },
      set(items, callback) { Object.assign(stored, items); callback?.(); },
    } };
    window.chrome = chrome;
  }, { owner, origin });
  await context.route('**/*', async (route) => {
    if (new URL(route.request().url()).origin === origin) return route.fallback();
    errors.push(`Unexpected external network request: ${new URL(route.request().url()).host}`);
    await route.abort();
  });
  await context.route('**/quantity-rpc', async (route) => {
    const body = route.request().postDataJSON();
    rpc.push(body);
    let result = '0x';
    const gate = hold && (!holdOnly || holdOnly(body)) ? hold : null;
    const fulfill = async (response) => {
      if (gate) { heldCount++; await gate; }
      await route.fulfill(response).catch(() => {/* the page gave up on it */});
    };
    if (nodeDown) { await fulfill({ status: 503, body: 'down' }); return; }
    if (refuseCalls && body.method === 'eth_call') {
      await fulfill({ contentType: 'application/json', body: JSON.stringify({
        jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'rpc method is not whitelisted' } }) });
      return;
    }
    if (body.method === 'eth_call') {
      const call = body.params[0];
      if (radWei !== null && call.data?.startsWith('0x82ad56cb')) {
        const [calls] = decodeFunctionData({ abi: multicall3Abi, data: call.data }).args;
        result = encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls.map((c) =>
          (c.callData.startsWith('0x70a08231')
            ? { success: true, returnData: encodeAbiParameters([{ type: 'uint256' }], [c.target.toLowerCase() === rad.toLowerCase() ? radWei : 0n]) }
            : radPrice !== null && c.callData.toLowerCase().includes(rad.slice(2).toLowerCase())
              ? { success: true, returnData: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint160' }, { type: 'uint32' }, { type: 'uint256' }], [radPrice * BigInt(`0x${c.callData.slice(138, 202)}`) / 10n ** 18n, 0n, 0, 50000n]) }
              : { success: false, returnData: '0x' })) });
      } else if (call.data?.startsWith('0xa9059cbb')) {
        const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
        if (decoded.args[1] === 1_000_001n && decoded.args[0].toLowerCase() === recipient) {
          oldPreviewArrived(); await oldGate;
        }
      } else if (call.to?.toLowerCase() === '0x1f98431c8ad98523631ae4a59f267346ea31f984') {
        result = `0x${'0'.repeat(24)}5555555555555555555555555555555555555555`;
      } else if (call.to?.toLowerCase() === '0x61ffe014ba17989e743c5f6cb21bf9697530b21e') {
        result = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint160' }, { type: 'uint32' }, { type: 'uint256' }], [quoteOut, 0n, 0, 50000n]);
      }
    } else if (body.method === 'eth_estimateGas') result = '0xc350';
    else if (body.method === 'eth_gasPrice') result = '0x1';
    else if (body.method === 'eth_blockNumber') result = '0x123';
    else if (body.method === 'eth_getTransactionReceipt') result = null;
    else if (body.method === 'eth_getBalance') result = `0x${nativeWei.toString(16)}`;
    else if (body.method === 'eth_getBlockByNumber') result = { number: '0x123', timestamp: '0x1234567', transactions: [], baseFeePerGas: '0x1' };
    await fulfill({ contentType: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) });
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${origin}/?approve=quantity-fixture`);
  await page.getByText('This approval has expired.').waitFor({ timeout: 15000 }).catch(async (error) => { console.error('INITIAL UI', await page.locator('body').innerText(), 'RUNTIME', errors); throw error; });
  await page.evaluate(async ({ token }) => {
    const state = await import('/src/state.ts');
    window.__state = state;
    state.balances.value = [{ symbol: 'USDC', name: 'USD Coin', address: token, chainId: 8453,
      decimals: 6, amount: '100', raw: 100_000_000n }];
    state.openSend({ kind: 'erc20', chainId: 8453, address: token, symbol: 'USDC', name: 'USD Coin',
      decimals: 6, balance: '100', balanceRaw: 100_000_000n });
  }, { token });
  const amount = page.getByPlaceholder('amount in USDC');
  const destination = page.getByPlaceholder('0x… or name.eth');
  const simulate = page.getByRole('button', { name: 'SIMULATE', exact: true });
  await destination.fill(recipient);
  await amount.fill('1.0000009');
  assert.equal(await simulate.isEnabled(), false, 'unrepresentable send amount must be refused');
  await amount.fill('1.000001');
  await simulate.click();
  await oldPreview;
  await amount.fill('2.000002');
  await destination.fill(otherRecipient);
  releaseOld();
  await page.waitForTimeout(200);
  assert.equal(await page.getByRole('button', { name: 'SIGN & SEND', exact: true }).count(), 0, 'old preview must not authorize edited input');
  await simulate.click();
  await page.getByRole('button', { name: 'SIGN & SEND', exact: true }).click();
  const [send] = await page.evaluate(() => window.__sends);
  const sent = decodeFunctionData({ abi: erc20Abi, data: send.tx.data });
  assert.equal(sent.args[0].toLowerCase(), otherRecipient);
  assert.equal(sent.args[1], 2_000_002n);
  assert.equal(send.chainId, 8453);
  assert.ok(rpc.some((call) => call.method === 'eth_call' && call.params[0].data === send.tx.data), 'sent bytes must be the checked bytes');
  console.log('PASS SEND: excess precision blocked; stale response ignored; captured exact recipient/amount/chain');
  await page.getByRole('button', { name: 'DONE', exact: true }).click();
  await page.evaluate(({ token }) => {
    window.__state.openSend({ kind: 'erc20', chainId: 8453, address: token, symbol: 'USDC', name: 'USD Coin',
      decimals: 6, balance: '100', balanceRaw: 100_000_000n });
  }, { token });
  await destination.fill(otherRecipient);
  await amount.fill('1.000001');
  await simulate.click();
  await page.getByRole('button', { name: 'SIGN & SEND', exact: true }).waitFor();
  await page.evaluate(({ token }) => {
    window.__state.balances.value = [{ symbol: 'USDC', name: 'USD Coin', address: token, chainId: 8453,
      decimals: 18, amount: '100', raw: 100n * 10n ** 18n }];
  }, { token });
  await page.getByRole('button', { name: 'SIGN & SEND', exact: true }).waitFor({ state: 'detached' });
  await amount.fill('1.000000000000000001');
  await simulate.click();
  await page.getByRole('button', { name: 'SIGN & SEND', exact: true }).click();
  const [, changedSend] = await page.evaluate(() => window.__sends);
  assert.equal(decodeFunctionData({ abi: erc20Abi, data: changedSend.tx.data }).args[1], 1_000_000_000_000_000_001n);
  console.log('PASS SEND METADATA: changed decimals invalidate prior preview; 18-decimal amount encoded exactly');
  await page.getByRole('button', { name: 'DONE', exact: true }).click();
  await page.evaluate(async () => {
    const s = window.__state;
    s.chainId.value = 1;
    s.balances.value = [{ symbol: 'ETH', name: 'Ether', chainId: 1, decimals: 18, amount: '1', raw: 10n ** 18n }];
    s.screen.value = 'swap';
  });
  const minRow = page.locator('tr').filter({ hasText: 'Minimum you receive' });
  await minRow.waitFor();
  const exactMinimum = initialQuoteOut * 9900n / 10000n;
  const minString = `${exactMinimum / 10n ** 18n}`.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    + '.' + `${exactMinimum % 10n ** 18n}`.padStart(18, '0').replace(/0+$/, '');
  assert.ok((await minRow.textContent()).includes(minString), 'displayed minimum must retain exact token units');
  const slippage = page.getByRole('textbox', { name: 'maximum slippage percent' });
  await slippage.fill('0.005');
  assert.equal(await page.getByRole('button', { name: 'REVIEW SWAP', exact: true }).isEnabled(), false, 'slippage must not silently round to a basis point');
  await slippage.fill('1.0');
  await minRow.waitFor();
  quoteOut = 1n; // a fresh quote would now be much worse
  await page.getByRole('button', { name: 'REVIEW SWAP', exact: true }).click();
  const review = page.locator('.swapreview.direct');
  await review.waitFor();
  assert.ok((await review.textContent()).includes(minString), 'the review shows the exact minimum');
  assert.equal(await page.evaluate(() => window.__sends.length), 2, 'a review signs nothing');
  await review.getByRole('button', { name: 'SIGN & SEND', exact: true }).click();
  await page.waitForFunction(() => window.__sends.length === 3);
  const [, , swap] = await page.evaluate(() => window.__sends);
  const outer = decodeFunctionData({ abi: parseAbi(['function multicall(uint256 deadline, bytes[] data) payable']), data: swap.tx.data });
  assert.ok(outer.args[0] > 0n, 'the swap carries a deadline');
  const swapDecoded = decodeFunctionData({ abi: parseAbi([
    'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns(uint256)',
  ]), data: outer.args[1][0] });
  assert.equal(swapDecoded.args[0].amountOutMinimum, exactMinimum, 'signing must preserve displayed minOut instead of re-quoting');
  assert.equal(swapDecoded.args[0].amountIn, parseUnits('0.10', 18));
  assert.equal(swapDecoded.args[0].tokenOut.toLowerCase(), rad.toLowerCase());
  console.log('PASS SWAP: exact minimum displayed and encoded; unsupported slippage refused; signing preserves displayed quote');
  // A node that took the bytes and gave no clear answer: the payment is kept and not offered again.
  const before = await page.evaluate(() => window.__sends.length);
  await page.evaluate(({ token }) => {
    window.__unsure = true;
    window.__state.openSend({ kind: 'erc20', chainId: 8453, address: token, symbol: 'USDC', name: 'USD Coin',
      decimals: 6, balance: '100', balanceRaw: 100_000_000n });
  }, { token });
  await destination.fill(otherRecipient);
  await amount.fill('3');
  await simulate.click();
  await page.getByRole('button', { name: 'SIGN & SEND', exact: true }).click();
  const doubt = page.getByRole('dialog').filter({ hasText: 'NO CLEAR ANSWER FROM THE NODE' });
  await doubt.waitFor();
  assert.equal(await doubt.locator('.broadcasts .hd').innerText(), 'TRANSACTION STATUS');
  assert.ok((await doubt.innerText()).includes('c'.repeat(64)), 'the hash is on screen');
  assert.equal(await page.getByRole('button', { name: 'SIGN & SEND', exact: true }).count(), 0, 'the same payment is not offered again');
  assert.equal(await page.evaluate(() => window.__sends.length), before + 1);
  await page.waitForFunction(() => window.__stored.history?.includes('c'.repeat(64)));
  await page.evaluate(() => { window.__unsure = false; });
  await page.getByRole('button', { name: 'DONE', exact: true }).click();
  console.log('PASS SEND IN DOUBT: hash shown and recorded; no second signature offered');
  // Token reads that fail on every node must not hide the ETH the same nodes reported.
  refuseCalls = true;
  nativeWei = 10n * 10n ** 18n;
  const sweep = (how, clear) => page.evaluate(async ({ how, clear, token }) => {
    const s = window.__state;
    if (clear) {
      s.balances.value = []; s.assetEth.value = {}; s.portfolioEth.value = null;
      s.portfolioHoldings.value = []; s.walletValues.value = {};
    } else if (how === 'seed') {
      s.assetEth.value = { [s.assetKey(8453)]: 1, [s.assetKey(8453, token)]: 0.05 };
      s.balances.value = [
        { symbol: 'ETH', name: 'Ether', chainId: 8453, decimals: 18, amount: '1', raw: 10n ** 18n },
        { symbol: 'USDC', name: 'USD Coin', address: token, chainId: 8453, decimals: 6, amount: '100', raw: 100_000_000n },
      ];
    }
    if (how === 'all') await s.valueAllWallets();
    else {
      // refresh() prices in a second pass; the total it writes is the end of it
      s.portfolioEth.value = -1;
      await s.refresh();
      for (let i = 0; i < 100 && s.portfolioEth.value === -1; i++) await new Promise((r) => setTimeout(r, 100));
    }
    s.viewChain.value = 8453;
    const viewEth = s.viewChainEth.value;
    s.viewChain.value = null;
    const base = s.balances.value.filter((b) => b.chainId === 8453);
    return {
      native: base.filter((b) => !b.address).map((b) => b.raw.toString()),
      tokens: base.filter((b) => b.address).map((b) => b.raw.toString()),
      walletEth: Object.values(s.walletValues.value)[0] ?? null,
      portfolioNative: s.portfolioHoldings.value.filter((h) => h.chainId === 8453 && !h.address).map((h) => h.raw.toString()),
      errors: s.chainErrors.value.length,
      nativeEth: s.assetEth.value[s.assetKey(8453)],
      totalEth: s.portfolioEth.value, viewEth,
      portfolioError: Object.values(s.portfolioErrors.value)[0] ?? '',
      toast: s.toast.value,
    };
  }, { how, clear, token });
  const tenEth = (10n * 10n ** 18n).toString();
  const empty = await sweep('refresh', true);
  assert.deepEqual(empty.native, [tenEth], 'a first sweep shows the ETH a node reported');
  assert.ok(empty.errors > 0, 'the chain still says its tokens were not read');
  for (const how of ['seed', 'refresh', 'all', 'all', 'refresh']) {
    const seen = await sweep(how, false);
    assert.deepEqual(seen.native, [tenEth], `${how}: one ETH row with the new amount, never the old one or both`);
    assert.deepEqual(seen.tokens, ['100000000'], `${how}: the token row that could not be read again stays`);
    assert.equal(seen.nativeEth, 10, `${how}: the ETH value follows the ETH amount`);
    assert.equal(seen.totalEth, 40.05, `${how}: the total is the new ETH plus the kept token value, every time`);
    assert.equal(seen.viewEth, 10.05, `${how}: the one-chain total adds up its rows`);
    if (how === 'all') {
      assert.match(seen.portfolioError, / tokens: /, 'PORTFOLIO says which read failed');
      assert.deepEqual(seen.portfolioNative, [tenEth], 'PORTFOLIO holds one ETH row for the chain');
      assert.equal(seen.walletEth, 40, 'ten ETH on each of the four swept chains, counted once');
    }
  }
  nativeWei = 7n * 10n ** 18n;
  assert.deepEqual((await sweep('refresh', false)).native, ['7000000000000000000'], 'a lower ETH balance replaces the higher one');
  nativeWei = 0n;
  const drained = await sweep('refresh', false);
  assert.equal(drained.nativeEth, 0, 'a drained ETH row has no value left');
  assert.equal(drained.totalEth, 0.05, 'and the total drops to the kept token');
  await page.evaluate(() => { window.__state.screen.value = 'home'; });
  const log = page.getByRole('button', { name: /^Wallet log.*Balances may be stale/ });
  await log.click();
  assert.match(await page.locator('#wallet-log-list').textContent(), /Base token refresh failed/,
    'HOME names the network and the read that failed');
  assert.doesNotMatch(String(drained.toast ?? ''), /no node answered on any chain/, 'the nodes did answer');
  for (const how of ['refresh', 'all']) {
    const unknown = await sweep(how, true);
    assert.equal(unknown.totalEth, null, `${how}: zero ETH and unread tokens is an unknown total, not zero`);
    assert.equal(unknown.walletEth, null, `${how}: the wallet drawer shows no figure`);
  }
  // with a dollar rate, or every value would be a dash for want of one
  await page.evaluate(() => { window.__state.usdRate.value = 2000; window.__state.screen.value = 'portfolio'; });
  const total = page.locator('.portfolio-total');
  await total.waitFor();
  await page.waitForFunction(() => !window.__state.valuingWallets.value);
  assert.match(await total.textContent(), /—/, 'PORTFOLIO shows no figure for an unknown total');
  // the native zero kept from that run must not bring a $0 back when the nodes go down
  nodeDown = true;
  const down = await sweep('all', false);
  assert.equal(down.walletEth, null, 'a kept zero is still not a known total in the drawer');
  assert.equal(down.totalEth, null, 'nor on HOME');
  nodeDown = false;
  refuseCalls = false;
  for (const how of ['refresh', 'all']) {
    const read = await sweep(how, true);
    assert.equal(read.errors, 0, `${how}: every chain was read`);
    assert.equal(read.totalEth, 0, `${how}: an empty wallet that was read shows zero`);
    if (how === 'all') assert.equal(read.walletEth, 0);
  }
  console.log('PASS SWEEP: ETH stays current when every node refuses the token read; no double count across refreshes');
  // ---- the house token is not zero until Ethereum says so ----
  await page.evaluate(() => { window.__state.screen.value = 'home'; });
  const radRow = page.locator('.tokrow').filter({ hasText: 'Radcoin' });
  refuseCalls = true;
  nativeWei = 10n ** 18n;
  await sweep('refresh', true);
  await radRow.waitFor();
  assert.match(await radRow.locator('.amtnum').textContent(), /^—/, 'an unread $RAD balance is not shown as 0');
  await radRow.locator('.toksend').click();
  assert.equal(await page.locator('.sendasset .bal').textContent(), 'not scanned $RAD', 'SEND sets no limit from it');
  const closeSheets = () => page.evaluate(() => { window.__state.sendIntent.value = null; window.__state.sheet.value = null; });
  await closeSheets();
  await radRow.locator('.tokpick').click();
  await page.locator('.drawerfoot').getByRole('button', { name: /SEND/ }).click();
  assert.equal(await page.locator('.sendasset .bal').textContent(), 'not scanned $RAD', 'nor from the asset sheet');
  await closeSheets();
  await page.evaluate((address) => {
    const s = window.__state;
    s.swapIntent.value = { chainId: 1, address, symbol: '$RAD', decimals: 18 };
    s.screen.value = 'swap';
  }, rad);
  await page.getByRole('textbox', { name: 'amount in $RAD' }).waitFor();
  assert.equal(await page.locator('.act.pct').count(), 0, 'SWAP offers no share of a balance nobody read');
  await page.evaluate(() => { window.__state.screen.value = 'home'; });
  await radRow.locator('.tokpick').click();
  assert.match(await page.locator('.abal').textContent(), /^— /);
  refuseCalls = false;
  radWei = 5n * 10n ** 18n;
  await sweep('refresh', false);
  assert.match(await page.locator('.abal').textContent(), /^5 /, 'an open sheet shows the balance once it is read');
  await page.evaluate(() => { window.__state.openAsset.value = null; });
  radWei = 0n;
  await sweep('refresh', true);
  assert.match(await radRow.locator('.amtnum').textContent(), /^0 /, 'a $RAD balance that was read as zero is 0');
  console.log('PASS RAD: unread is a dash, read is a number');

  // ---- an older refresh that lands late ----
  const homeRows = () => page.evaluate((rad) => {
    const s = window.__state;
    const at = (id) => s.balances.value.filter((b) => b.chainId === id);
    return {
      base: at(8453).filter((b) => !b.address).map((b) => b.raw.toString()),
      eth: at(1).filter((b) => !b.address).map((b) => b.raw.toString()),
      rad: at(1).filter((b) => b.address?.toLowerCase() === rad).map((b) => b.raw.toString()),
      arb: at(42161).filter((b) => !b.address).map((b) => b.raw.toString()),
      errors: s.chainErrors.value.map((c) => c.chainId),
      busy: s.busy.value,
    };
  }, rad.toLowerCase());
  const setNode = (n) => {
    nativeWei = BigInt(n.eth) * 10n ** 18n; radWei = BigInt(n.rad) * 10n ** 18n;
    refuseCalls = !!n.refuse; nodeDown = !!n.down;
  };
  /**
   * At least `least` requests wait, and no more are coming. The count alone is
   * not enough: a leftover request of an earlier step can be among them, and
   * changing the node then would answer the last chain from the wrong state.
   */
  const allHeld = async (least) => {
    for (let i = 0, quiet = 0, seen = -1; i < 100 && (heldCount < least || quiet < 10); i++) {
      quiet = heldCount === seen ? quiet + 1 : 0;
      seen = heldCount;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  /** refresh() asks first and is answered last; valueAllWallets() runs whole in between */
  const lateRefresh = async (older, newer) => {
    await page.evaluate(() => { window.__state.balances.value = []; window.__state.assetEth.value = {}; });
    let release;
    heldCount = 0;
    hold = new Promise((resolve) => { release = resolve; });
    setNode(older);
    await page.evaluate(() => { window.__late = window.__state.refresh(); });
    await allHeld(8);
    assert.ok(heldCount >= 8, `the older refresh is on the wire (${heldCount} held)`);
    hold = null;
    setNode(newer);
    await page.evaluate(() => window.__state.valueAllWallets());
    const between = await homeRows();
    release();
    await page.evaluate(() => window.__late);
    return { between, after: await homeRows() };
  };
  const wei = (n) => [(BigInt(n) * 10n ** 18n).toString()];
  let late = await lateRefresh({ eth: 10, rad: 5 }, { eth: 7, rad: 3 });
  assert.deepEqual([late.between.base, late.between.rad], [wei(7), wei(3)], 'control: the newer read is on screen');
  assert.deepEqual([late.after.base, late.after.eth, late.after.rad], [wei(7), wei(7), wei(3)], 'a late, older read replaces nothing newer');
  assert.equal(late.after.busy, null, 'the late refresh still clears its spinner');
  late = await lateRefresh({ eth: 10, rad: 5, refuse: true }, { eth: 7, rad: 3 });
  assert.deepEqual([late.after.base, late.after.eth, late.after.rad], [wei(7), wei(7), wei(3)], 'nor does a late native-only read');
  assert.deepEqual(late.after.errors, [], 'and its error does not cover a chain that was read since');
  late = await lateRefresh({ eth: 10, rad: 5 }, { eth: 7, rad: 3, refuse: true });
  assert.deepEqual([late.after.base, late.after.eth], [wei(7), wei(7)], 'a newer native-only read keeps its ETH');
  assert.deepEqual(late.after.rad, wei(5), 'while the tokens it could not read come from the older refresh');
  assert.deepEqual(late.after.errors, [], 'so nothing is unread any more');
  late = await lateRefresh({ eth: 10, rad: 5 }, { eth: 7, rad: 3, down: true });
  assert.deepEqual([late.after.base, late.after.rad], [wei(10), wei(5)], 'a newer read that failed does not block an older one that worked');
  assert.deepEqual(late.after.errors, []);
  const saysNoNode = () => page.evaluate(() => /no node answered on any chain/.test(window.__state.toast.value ?? ''));
  const hushed = () => page.evaluate(() => { window.__state.toast.value = null; });
  await hushed();
  late = await lateRefresh({ eth: 10, rad: 5, down: true }, { eth: 7, rad: 3, refuse: true });
  assert.deepEqual([late.after.base, late.after.errors.length], [wei(7), 4], 'control: the ETH was read, the tokens were not');
  assert.equal(await saysNoNode(), false, 'a late failure does not say that no node answered when a newer read got the ETH');
  setNode({ eth: 7, rad: 3, down: true });
  await page.evaluate(() => window.__state.refresh());
  assert.equal(await saysNoNode(), true, 'control: it says so when the newest read got nothing');
  await hushed();
  // the same race one step later: the older refresh has landed and waits for a $RAD price
  let releasePrice;
  heldCount = 0;
  const pricesRad = (body) => body.method === 'eth_call' && !!body.params[0].data?.startsWith('0x82ad56cb')
    && decodeFunctionData({ abi: multicall3Abi, data: body.params[0].data }).args[0]
      .some((c) => !c.callData.startsWith('0x70a08231') && c.callData.toLowerCase().includes(rad.slice(2).toLowerCase()));
  holdOnly = pricesRad;
  hold = new Promise((resolve) => { releasePrice = resolve; });
  setNode({ eth: 10, rad: 5 });
  radPrice = 10n ** 15n; // the late answer has a price; the newer read finds none
  await page.evaluate(() => window.__state.refresh());
  await allHeld(1);
  assert.ok(heldCount >= 1, 'the $RAD price is on the wire');
  assert.deepEqual((await homeRows()).eth, wei(10), 'control: the older amounts are on screen');
  hold = null; holdOnly = null;
  radPrice = null;
  setNode({ eth: 7, rad: 3 });
  await page.evaluate(() => window.__state.valueAllWallets());
  releasePrice();
  await page.waitForTimeout(1500);
  const values = await page.evaluate((rad) => {
    const s = window.__state;
    return { eth: s.assetEth.value[s.assetKey(1)], base: s.assetEth.value[s.assetKey(8453)], total: s.portfolioEth.value,
      rad: s.assetEth.value[s.assetKey(1, rad)] ?? null };
  }, rad);
  assert.deepEqual(values, { eth: 7, base: 7, total: 28, rad: null }, 'a late price does not put an old value beside a new amount');
  // the usual case: the amount is the same in both, and only the price moved
  radPrice = 10n ** 15n;
  heldCount = 0;
  holdOnly = pricesRad;
  hold = new Promise((resolve) => { releasePrice = resolve; });
  setNode({ eth: 1, rad: 5 });
  await page.evaluate(() => window.__state.refresh());
  await allHeld(1);
  assert.ok(heldCount >= 1);
  hold = null; holdOnly = null;
  radPrice = 2n * 10n ** 15n;
  await page.evaluate(() => window.__state.valueAllWallets());
  const radValue = () => page.evaluate((rad) => {
    const s = window.__state;
    return [s.assetEth.value[s.assetKey(1, rad)], s.portfolioEth.value];
  }, rad);
  assert.deepEqual(await radValue(), [0.01, 4.01], 'control: the newer price is on screen');
  releasePrice();
  await page.waitForTimeout(1500);
  assert.deepEqual(await radValue(), [0.01, 4.01], 'a late price does not replace a newer one');
  await sweep('refresh', false);
  assert.deepEqual(await radValue(), [0.01, 4.01]);
  radPrice = 3n * 10n ** 15n;
  await sweep('refresh', false);
  assert.deepEqual((await radValue())[0], 0.015, 'the next refresh prices it again');
  radPrice = null;

  // slow refresh, then a PORTFOLIO read, then a PORTFOLIO failure: the failure is the news
  {
    let release;
    heldCount = 0;
    hold = new Promise((resolve) => { release = resolve; });
    setNode({ eth: 10, rad: 5 });
    await page.evaluate(() => { window.__late = window.__state.refresh(); });
    await allHeld(8);
    hold = null;
    setNode({ eth: 7, rad: 3 });
    await page.evaluate(() => window.__state.valueAllWallets());
    setNode({ eth: 7, rad: 3, down: true });
    await page.evaluate(() => window.__state.valueAllWallets());
    assert.equal((await homeRows()).errors.length, 4, 'control: HOME says the last read failed');
    release();
    await page.evaluate(() => window.__late);
    const rows = await homeRows();
    assert.equal(rows.errors.length, 4, 'a late refresh does not clear a newer error');
    assert.deepEqual([rows.base, rows.rad], [wei(7), wei(3)]);
  }
  setNode({ eth: 4, rad: 2 });
  await sweep('refresh', false);
  assert.deepEqual((await homeRows()).base, wei(4), 'the next refresh is newer than all of them');
  console.log('PASS ORDER: a late refresh never replaces a newer read');

  // ---- a chain PORTFOLIO does not value keeps its rows on HOME ----
  await page.evaluate(() => { window.__state.chainId.value = 42161; });
  await sweep('refresh', false);
  assert.deepEqual((await homeRows()).arb, wei(4), 'control: the selected chain is on HOME');
  const kept = await sweep('all', false);
  assert.deepEqual((await homeRows()).arb, wei(4), 'and stays there after PORTFOLIO refreshes');
  assert.equal(kept.totalEth, 20, 'and in the HOME total: four ETH on five chains');
  // its error stays as well, with what kind it was
  setNode({ eth: 4, rad: 2, refuse: true });
  await sweep('refresh', false);
  setNode({ eth: 4, rad: 2 });
  await sweep('all', false);
  assert.deepEqual(await page.evaluate(() => window.__state.chainErrors.value.map((c) => [c.chainId, c.nativeOnly])),
    [[42161, true]], 'PORTFOLIO clears the errors of the chains it read, and only those');
  await page.evaluate(() => { window.__state.chainId.value = 1; });
  await sweep('all', false);
  assert.deepEqual((await homeRows()).arb, [], 'it leaves once it is not scanned');
  // the open wallet is removed in another window: its rows do not pass to the next one
  await page.evaluate(() => { window.__state.chainId.value = 42161; });
  await sweep('refresh', false);
  assert.deepEqual((await homeRows()).arb, wei(4));
  setNode({ eth: 4, rad: 2, down: true });
  await page.evaluate(async (address) => {
    const { session } = await import('/src/session.ts');
    const now = window.__state.accounts.value[0];
    session.onChanged({ locked: false, accounts: [{ ...now, address }], stealthMetas: {}, labels: [] });
    await window.__state.valueAllWallets();
  }, otherRecipient);
  const next = await homeRows();
  assert.deepEqual([next.base, next.eth, next.rad, next.arb], [[], [], [], []], 'the next wallet starts with nothing of the last');
  console.log('PASS KEPT: PORTFOLIO leaves the chains it does not read alone');
  assert.deepEqual(errors, [], 'real source UI must have no runtime errors');
} finally {
  releaseOld?.();
  await context.close();
  await browser.close();
  await server.close();
}
