/**
 * Deterministic approval UI regression. Run after npm run build.
 * Loads the real built wallet with a public-account-only extension bridge and
 * intercepted RPC replies. Captures the approval message; no keys or signing.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, firefox } = (() => { try { return require('playwright'); } catch { return require('playwright-core'); } })();
const {
  decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, erc20Abi, maxUint160, maxUint256,
  multicall3Abi, pad, parseAbi, parseUnits, toEventSelector, toHex,
} = require('viem');

// Exercise the packaged Firefox UI without installing an add-on.
const FIREFOX = process.env.E2E_BROWSER === 'firefox';
const dist = process.env.ALLOWANCE_DIST_DIR
  ? path.resolve(process.env.ALLOWANCE_DIST_DIR)
  : path.resolve(__dirname, FIREFOX ? '../../apps/extension/dist-firefox' : '../../apps/wallet/dist');
const origin = 'http://127.0.0.1:18931';
const owner = '0x1111111111111111111111111111111111111111';
const token = '0x2222222222222222222222222222222222222222';
const repeatOwner = '0x5555555555555555555555555555555555555555';
const replacementToken = '0x4444444444444444444444444444444444444444';
const spender = '0x3333333333333333333333333333333333333333';
const approve = (amount) => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function openApproval(browser, decimals, options = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 430, height: 900 } });
  const rpc = [];
  const unexpected = [];
  const errors = [];
  const metadata = deferred();
  const heldPreview = deferred();
  const request = {
    id: `allowance-${decimals}`, origin: 'https://allowance-fixture.invalid',
    method: options.typed ? 'eth_signTypedData_v4' : 'eth_sendTransaction',
    params: options.typed ? [owner, options.typed] : [options.transaction ?? { from: owner, to: token, data: approve(options.requestedAmount ?? maxUint256) }],
    // The selected wallet remains on Ethereum; token units must come from
    // the approval's endpoint, never the selected network's endpoint.
    chainId: options.chainId ?? 8453, endpoint: `${origin}/request-rpc`,
  };
  await context.addInitScript(({ request, owner, origin, secondNode, repeatOwner, duplicateName, gecko }) => {
    const storage = {
      chainId: '1',
      pools: JSON.stringify({
        1: { endpoints: [`${origin}/selected-rpc`], epoch: 0 },
        [request.chainId]: { endpoints: [`${origin}/approval-pool-rpc`, ...(secondNode ? [`${origin}/second-pool-rpc`] : [])], epoch: 0 },
      }),
    };
    const status = { locked: false, accounts: [{
      index: 0, address: owner, label: 'Wallet 1', groupId: 'fixture',
      groupLabel: 'Fixture', kind: 'hd', pathIndex: 0, labels: [],
    }], stealthMetas: {}, labels: [] };
    if (duplicateName) status.accounts.push({
      ...status.accounts[0], index: 1, address: repeatOwner, groupId: 'cold', groupLabel: 'Cold vault',
    });
    window.__resolved = [];
    window.__setApproval = null;
    window.close = () => {};
    const chrome = window.chrome ?? {};
    chrome.runtime = {
      id: 'allowance-fixture',
      onMessage: { addListener() {}, removeListener() {} },
      sendMessage(message, callback) {
        if (message.t === 'sess.status') callback(status);
        else if (message.type === 'get-approval') {
          window.__setApproval = callback;
          callback(request);
        } else if (message.type === 'resolve-approval') {
          window.__resolved.push(message);
          callback({ ok: true, result: `0x${'b'.repeat(64)}` });
        } else callback?.(null);
      },
    };
    chrome.storage = { local: {
      get(key, callback) { callback({ [key]: storage[key] }); },
      set(items, callback) { Object.assign(storage, items); callback?.(); },
    } };
    window.chrome = chrome;
    if (gecko) window.browser = { runtime: { id: chrome.runtime.id, async getBrowserInfo() { return { name: 'Firefox' }; } } };
    Object.defineProperty(navigator, 'clipboard', {
      value: { async writeText(text) { window.__copied = text; } },
    });
  }, { request, owner, origin, repeatOwner, duplicateName: options.duplicateName, secondNode: Boolean(options.secondNode), gecko: FIREFOX });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      unexpected.push(url.href);
      await route.abort();
      return;
    }
    if (url.pathname.endsWith('-rpc')) {
      const body = route.request().postDataJSON();
      rpc.push({ url: url.href, ...body });
      // a throttled node: the request's own endpoint, or (allDown) every one.
      // Read at call time, so a scenario can bring the nodes back mid-test.
      if (options.allDown || (options.requestDown && url.pathname === '/request-rpc')) {
        await route.fulfill({ status: 429, contentType: 'text/plain', body: 'too many requests' });
        return;
      }
      let result;
      let error;
      if (body.method === 'eth_call' && body.params[0].data === '0x313ce567') {
        const replacement = body.params[0].to === replacementToken;
        if (!replacement) await metadata.promise;
        const tokenDecimals = replacement ? options.replacementDecimals : decimals;
        if (tokenDecimals === null) result = '0x';
        else result = `0x${tokenDecimals.toString(16).padStart(64, '0')}`;
      } else if (body.method === 'eth_call' && options.nft && body.params[0].data.startsWith('0x01ffc9a7')) result = pad('0x1');
      else if (body.method === 'eth_call' && options.balance && body.params[0].data.startsWith('0x70a08231')) result = pad(toHex(options.balance));
      else if (body.method === 'eth_call') {
        if (options.holdAmount !== undefined && body.params[0].data === approve(options.holdAmount)) {
          await heldPreview.promise;
          error = { code: 3, message: 'execution reverted: stale preview' };
        } else if (options.symbol && body.params[0].data.startsWith('0x82ad56cb')) {
          // aggregate3: the unknown token answers symbol, name, decimals
          const text = encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: options.symbol });
          result = encodeFunctionResult({
            abi: multicall3Abi, functionName: 'aggregate3',
            result: [text, text, pad('0x6')].map((returnData) => ({ success: true, returnData })),
          });
        } else result = '0x';
      } else if (body.method === 'eth_estimateGas') result = '0xc350';
      else if (body.method === 'eth_gasPrice') result = '0x3b9aca00';
      else if (body.method === 'eth_blockNumber') result = '0x123';
      else if (body.method === 'eth_getTransactionCount') result = '0x0';
      else if (body.method === 'eth_getBlockByNumber') result = { number: '0x123', baseFeePerGas: '0x3b9aca00', transactions: [] };
      else if (body.method === 'eth_maxPriorityFeePerGas') result = '0x1';
      else if (body.method === 'eth_simulateV1') {
        const sim = options.sim ?? {};
        if (sim.unsupported) error = { code: -32601, message: 'the method eth_simulateV1 does not exist' };
        else result = [{ calls: [{ status: url.pathname === '/second-pool-rpc' ? '0x1' : sim.status ?? '0x1', gasUsed: '0xc350', logs: sim.logs ?? [] }] }];
      }
      else {
        unexpected.push(body.method);
        error = { code: -32601, message: 'Fixture has no signing or broadcast method' };
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: body.id, ...(error ? { error } : { result }) }) });
      return;
    }
    const file = path.resolve(dist, `.${url.pathname === '/' ? '/index.html' : url.pathname}`);
    assert.ok(file.startsWith(`${dist}/`), 'asset path must stay in the built wallet');
    if (!fs.existsSync(file)) { await route.fulfill({ status: 404, body: '' }); return; }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' }[path.extname(file)] ?? 'application/octet-stream';
    await route.fulfill({ contentType: type, body: fs.readFileSync(file) });
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${origin}/index.html?approve=${request.id}`);
  const input = page.getByRole('textbox', { name: 'Token spending limit' });
  const sign = page.getByRole('button', { name: options.finite ? 'SIGN IT' : 'SIGN REWRITTEN', exact: true });
  try {
    if (options.finite || options.requestedAmount !== undefined) {
      await page.getByRole('region', { name: 'Request details' }).getByText('SITE', { exact: true }).waitFor();
    } else {
      await input.waitFor();
      await page.getByRole('status').filter({ hasText: "Checking the token's decimals" }).waitFor();
      assert.equal(await sign.isEnabled(), false, 'signing must wait for token metadata');
    }
  } catch (error) {
    console.error({ pageErrors: errors, unexpected, body: await page.locator('body').innerText() });
    throw error;
  }
  return {
    page, input, sign, rpc, request, metadata, heldPreview,
    async close() {
      metadata.resolve(); heldPreview.resolve();
      await context.close();
      assert.deepEqual(errors, [], 'built UI must not throw');
      assert.deepEqual(unexpected, [], 'fixture must make no external or signing request');
    },
  };
}

async function waitEnabled(page, button) {
  await button.waitFor();
  await page.waitForFunction((element) => !element.disabled, await button.elementHandle());
  assert.equal(await button.isEnabled(), true);
}

/**
 * The eight approval-window findings of the 2026-12 security review, each as
 * the page a user would see. Typed requests go through the background's own
 * canonicalizer first, exactly as background-entry.ts does.
 */
async function approvalWindowFindings(browser) {
  const load = (p) => require('tsx/cjs/api').require(p, __filename);
  const { canonicalizeTypedData } = load('../../packages/core/src/request.ts');
  const other = '0x5555555555555555555555555555555555555555';
  const topic = (a) => pad(a);
  const uints = (...ns) => encodeAbiParameters(ns.map(() => ({ type: 'uint256' })), ns);
  const abi = parseAbi(['function multicall(bytes[])', 'function safeTransferFrom(address,address,uint256,uint256,bytes)']);
  const multicall = (...calls) => encodeFunctionData({ abi, functionName: 'multicall', args: [calls] });
  const transferTopic = toEventSelector('Transfer(address,address,uint256)');
  const approvalTopic = toEventSelector('Approval(address,address,uint256)');
  const call = (data) => ({ from: owner, to: token, data });
  const show = async (options, check) => {
    const w = await openApproval(browser, 6, { finite: true, ...options });
    try {
      const text = async () => (await w.page.textContent('.content')).replace(/\s+/g, ' ');
      if (options.typed) await w.page.getByText('TYPED DATA', { exact: false }).waitFor();
      else await w.page.waitForFunction(() => !document.body.textContent.includes('Simulating…'));
      await check(await text(), w, text);
    } finally { await w.close(); }
  };

  // 1. undeclared fields beside an unlimited permit
  const permit = (extra) => canonicalizeTypedData({
    types: { Permit: ['owner', 'spender'].map((name) => ({ name, type: 'address' })).concat(['value', 'nonce', 'deadline'].map((name) => ({ name, type: 'uint256' }))) },
    primaryType: 'Permit',
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: token },
    message: { owner, spender, value: maxUint256.toString(), nonce: 0, deadline: 9, ...extra },
  }, 8453);
  for (const extra of [{}, { details: { token: other, amount: '0' } }, { allowed: false }]) {
    await show({ typed: permit(extra) }, (body) => {
      assert.ok(body.includes(`THIS SIGNATURE LETS ${spender} SPEND ANY AMOUNT OF ${token}`), body);
      assert.equal(body.includes('SPEND 0'), false);
      assert.equal(body.includes(other), false, 'a field nobody signs must not be shown');
    });
  }
  console.log('PASS finding 1: undeclared permit fields change nothing in the window');

  // 2. ERC-1155
  await show({
    transaction: call(encodeFunctionData({ abi, functionName: 'safeTransferFrom', args: [owner, other, 7n, 5n, '0x'] })),
    symbol: 'ITEMS',
    sim: { logs: [{ address: token, topics: [toEventSelector('TransferSingle(address,address,address,uint256,uint256)'), topic(owner), topic(owner), topic(other)], data: uints(7n, 5n) }] },
  }, (body) => {
    assert.match(body, /− OUTITEMS 5 × #7/);
    assert.equal(body.includes('no transfer'), false);
  });
  console.log('PASS finding 2: an ERC-1155 transfer is shown leaving');

  // a plain approval moves nothing, but it must not be described as nothing
  const plain = await openApproval(browser, 6, {
    finite: true, transaction: call(approve(5_000_000n)),
    sim: { logs: [{ address: token, topics: [approvalTopic, topic(owner), topic(spender)], data: uints(5_000_000n) }] },
  });
  try {
    plain.metadata.resolve();
    await plain.page.getByText('This sets the spending limit below').waitFor();
    assert.equal((await plain.page.textContent('.content')).includes('no transfer or approval'), false);
  } finally { await plain.close(); }
  console.log('PASS a plain approval is not described as no approval');

  // 3. an NFT approval two multicalls deep
  await show({
    transaction: call(multicall(multicall(approve(874n)))),
    sim: { logs: [{ address: token, topics: [approvalTopic, topic(owner), topic(spender), toHex(874n, { size: 32 })], data: '0x' }] },
  }, (body) => assert.ok(body.includes(`THIS CALL LETS ${spender} MOVE NFT #874`), body));
  console.log('PASS finding 3: an NFT approval inside nested multicalls is named');

  // 4. a token that calls itself USDC
  await show({
    transaction: call('0x12345678'), symbol: 'USDC',
    sim: { logs: [{ address: other, topics: [transferTopic, topic(spender), topic(owner)], data: uints(5_000_000_000n) }] },
  }, async (body, w) => {
    assert.match(body, /\+ IN5000 USDC/);
    assert.ok(body.includes('UNVERIFIED: USES THE NAME OF A KNOWN ASSET') && body.includes(other), body);
    await w.page.screenshot({ path: process.env.FINDINGS_SHOT || path.join(require('node:os').tmpdir(), 'radwallet-unverified.png'), fullPage: true });
  });
  console.log('PASS finding 4: a token with a listed name is marked unverified, with its address');

  // 5. the simulation runs with real fees and block values
  await show({ transaction: call('0x12345678') }, (_body, w) => {
    const sent = w.rpc.find((c) => c.method === 'eth_simulateV1').params[0].blockStateCalls[0];
    assert.equal(sent.blockOverrides.baseFeePerGas, '0x3b9aca00');
    assert.ok(BigInt(sent.calls[0].maxFeePerGas) > 0n);
    const plain = w.rpc.find((c) => c.method === 'eth_call' && c.params[0].data === '0x12345678');
    assert.ok(BigInt(plain.params[0].maxFeePerGas) > 0n);
  });
  console.log('PASS finding 5: no simulated call runs at gas price zero');

  // 6. the asset simulation reverts, or cannot run
  const failing = { transaction: call('0x12345678'), sim: { status: '0x0' } };
  await show(failing, async (body, w, text) => {
    assert.ok(body.includes('THE ASSET SIMULATION FAILED'), body);
    assert.equal(await w.sign.isEnabled(), false, 'SIGN stays off');
    failing.sim.status = '0x1';
    await w.page.getByRole('button', { name: 'TRY AGAIN', exact: true }).click();
    await waitEnabled(w.page, w.sign);
    assert.equal((await text()).includes('THE ASSET SIMULATION FAILED'), false);
  });
  await show({ transaction: call('0x12345678'), sim: { status: '0x0' }, secondNode: true }, async (body, w) => {
    assert.equal(body.includes('THE ASSET SIMULATION FAILED'), false, 'one node behind the others must not decide');
    await waitEnabled(w.page, w.sign);
  });
  await show({ transaction: call('0x12345678'), sim: { unsupported: true } }, async (body, w) => {
    assert.ok(body.includes('WHAT MOVES IS UNKNOWN'), body);
    await waitEnabled(w.page, w.sign);
  });
  console.log('PASS finding 6: a failed asset simulation is named and keeps SIGN off');

  // 7. signatures that move assets
  const typed = (types, primaryType, message) => canonicalizeTypedData({
    types, primaryType, domain: { name: 'X', chainId: 8453, verifyingContract: token }, message,
  }, 8453);
  const f = (type, name) => ({ type, name });
  await show({ typed: typed({ TransferWithAuthorization: [f('address', 'from'), f('address', 'to'), f('uint256', 'value'), f('uint256', 'validBefore')] },
    'TransferWithAuthorization', { from: owner, to: other, value: 5, validBefore: 9 }) },
  (body) => assert.ok(body.includes(`THIS SIGNATURE SENDS 5 (raw units) OF ${token} TO ${other}`), body));
  await show({ typed: typed({ PermitBatch: [f('D[]', 'details'), f('address', 'spender')], D: [f('address', 'token'), f('uint160', 'amount')] },
    'PermitBatch', { spender, details: [{ token: other, amount: 1 }, { token: replacementToken, amount: maxUint160.toString() }] }) },
  (body) => assert.ok(body.includes(`1 (raw units) OF ${other}`) && body.includes(`ANY AMOUNT OF ${replacementToken}`), body));
  await show({ typed: typed({ OrderComponents: [f('address', 'offerer'), f('uint256[]', 'offer')] }, 'OrderComponents', { offerer: owner, offer: [1] }) },
    (body) => assert.ok(body.includes('THIS SIGNATURE IS A TRADE ORDER'), body));
  await show({ typed: typed({ Mail: [f('string', 'contents')] }, 'Mail', { contents: 'hi\u202Eevil' }) }, (body) => {
    assert.ok(body.includes('does not recognise this signature'), body);
    assert.ok(body.includes('<U+202E>'), 'hidden characters in a typed message are spelled out');
  });
  console.log('PASS finding 7: transfers, batches, orders and unknown signatures are named');

  // 8. a small approve in front of a large one, and many in front of one
  await show({ transaction: call(multicall(approve(1n), approve(maxUint256))) }, (body) => {
    assert.ok(body.includes(`THIS CALL LETS ${spender} SPEND ANY AMOUNT`), body);
    assert.equal(body.includes('SPEND 1 '), false);
  });
  const crowd = [1n, 2n, 3n, 4n].map((n) => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [pad(toHex(n), { size: 20 }), 1n] }));
  await show({ transaction: call(multicall(...crowd, approve(maxUint256))) },
    (body) => assert.ok(body.includes(`THIS CALL LETS ${spender} SPEND ANY AMOUNT`), 'no permission may be folded away'));
  console.log('PASS finding 8: the largest permission is the one shown');
}

(async () => {
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'build the wallet before running allowance.e2e.cjs');
  const browser = FIREFOX ? await firefox.launch() : await chromium.launch({
    channel: process.env.E2E_CHANNEL || 'chromium',
    executablePath: process.env.CHROME_PATH || undefined, headless: true,
  });
  try {
    // The active account and the requested signer are both named Wallet 1.
    const duplicate = await openApproval(browser, 6, {
      duplicateName: true, transaction: { from: repeatOwner, to: token, data: approve(maxUint256) },
    });
    try {
      const { page, sign, input, request } = duplicate;
      duplicate.metadata.resolve();
      await waitEnabled(page, sign);
      const details = page.getByRole('region', { name: 'Request details' });
      const identity = await details.innerText();
      for (const expected of [request.origin, 'Cold vault', 'Wallet 1', repeatOwner, 'Base', 'chain 8453']) {
        assert.ok(identity.includes(expected), 'missing approval identity: ' + expected);
      }
      assert.ok(!identity.includes(owner) && !identity.includes('Fixture'));
      const warning = page.locator('.obey').filter({ hasText: 'UNLIMITED ALLOWANCE' });
      for (const width of [390, 320]) {
        const height = width === 390 ? 680 : 600;
        await page.setViewportSize({ width, height });
        const emptyMoves = page.getByText('No transfer now. This sets the spending limit below.', { exact: true });
        assert.ok(await emptyMoves.evaluate(el => {
          const text = el.firstChild;
          const range = document.createRange();
          range.setStart(text, text.length - 'below.'.length);
          range.setEnd(text, text.length);
          return range.getClientRects().length === 1;
        }), 'the final word in the simulation summary must stay intact');
        if (process.env.APPROVAL_SHOTS) {
          await page.screenshot({ path: path.join(process.env.APPROVAL_SHOTS, `approval-${width}.png`) });
        }
        const refuse = await page.getByRole('button', { name: 'REFUSE', exact: true }).boundingBox();
        const confirm = await sign.boundingBox();
        assert.ok(Math.abs(refuse.width - confirm.width) < 1 && Math.abs(refuse.height - confirm.height) < 1,
          'approval and refusal must remain equal at ' + width);
        const header = await details.boundingBox();
        const risk = await warning.boundingBox();
        const field = await input.boundingBox();
        assert.ok(header.y >= 0 && header.y + header.height <= risk.y, 'show identity before risk');
        assert.ok(risk.y + risk.height <= Math.min(height, field.y), 'keep risk visible above the limit');
        assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
      }

      // Change only the request. Never substitute the active wallet for a missing signer.
      const show = (method, params) => page.evaluate(next => window.__setApproval(next), { ...request, method, params });
      for (const [from, warningText] of [[undefined, 'SITE DID NOT NAME A SIGNER'], [spender, 'NOT ONE OF YOUR WALLETS']]) {
        await show('eth_sendTransaction', [{ from, to: token }]);
        await page.getByText(warningText, { exact: false }).waitFor();
        assert.ok(!(await details.innerText()).includes('SIGNING AS'));
        assert.ok(await page.getByRole('button', { name: 'SIGN IT', exact: true }).isDisabled());
      }
      await show('eth_signTypedData_v4', [repeatOwner, JSON.stringify({ domain: { chainId: 1 } })]);
      await page.getByText('Ethereum (chain 1)').waitFor();
      assert.ok((await details.innerText()).includes(repeatOwner));
      await show('eth_requestAccounts', []);
      await details.getByText('CONNECTING AS').waitFor();
      assert.ok((await details.innerText()).includes(owner));
      await show('wallet_switchEthereumChain', [{ chainId: '0x1' }]);
      await page.getByText('NETWORK CHANGE').waitFor();
      assert.equal(await details.locator('.approval-address').count(), 0);
      assert.equal(await page.evaluate(() => window.__resolved.length), 0);
      console.log('PASS approval identity: duplicate names, narrow prompts, unknown signers, typed data, connect and switch');
    } finally { await duplicate.close(); }

    const factory = '0x008EbCCaE39d001200c3003c3225ce0A00690066';
    const salt = '0x' + 'ab'.repeat(32);
    const data = encodeFunctionData({
      abi: parseAbi(['function createClone(string,string,bytes32)']), functionName: 'createClone',
      args: ['InkTest', 'INKTEST', salt],
    }) + '00dec0de';
    const ink = await openApproval(browser, 0, {
      chainId: 57073, finite: true, transaction: { from: owner, to: factory, value: '0x0', data },
    });
    try {
      const { page, sign } = ink;
      await page.setViewportSize({ width: 360, height: 600 });
      await waitEnabled(page, sign);
      const details = page.locator('.txdetails');
      assert.equal(await details.locator('pre').isVisible(), false);
      await details.locator('summary').click();
      for (const line of [
        'FROM ' + owner, 'TO ' + factory, 'CHAIN ID 57073', 'VALUE 0 ETH (0 wei)',
        'SELECTOR 0x7e734c5a', 'OpenSea · ERC721SeaDropCloneFactory', 'createClone(string,string,bytes32)',
        'NAME "InkTest"', 'SYMBOL "INKTEST"', 'SALT ' + salt, 'TRAILING BYTES (4) 0x00dec0de', 'CALLDATA (232 bytes)',
      ]) assert.ok(await details.getByText(line, { exact: true }).isVisible(), line);
      assert.equal(await details.locator('pre').textContent(), data);
      assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth
        && el.getBoundingClientRect().bottom <= [...document.querySelectorAll('button')]
          .find(b => b.textContent.trim() === 'SIGN IT').getBoundingClientRect().top));
      const copy = details.getByRole('button', { name: 'Copy transaction calldata' });
      assert.equal(await copy.getAttribute('data-tip'), 'Copy calldata');
      await copy.press('Enter');
      assert.equal(await page.evaluate(() => window.__copied), data);
      assert.equal(await page.evaluate(() => window.__resolved.length), 0);
      assert.ok(ink.rpc.some(r => r.method === 'eth_call' && r.params[0].data === data));
      await page.getByRole('button', { name: 'REFUSE' }).click();
      assert.equal(await page.evaluate(() => window.__resolved[0].refuse), true);
      console.log('PASS Ink: 232 bytes, exact clone arguments, suffix, copy and refusal');
    } finally { await ink.close(); }

    for (const [to, input, selector] of [
      [spender, data, '0x7e734c5a'], [factory, '0x7e734c5a00', '0x7e734c5a'],
      [factory, '0x123456', 'none'], [factory, '0xDEADBEEF00', '0xDEADBEEF'],
    ]) {
      const generic = await openApproval(browser, 0, {
        chainId: 57073, finite: true, transaction: { from: owner, to, data: input },
      });
      try {
        await waitEnabled(generic.page, generic.sign);
        const details = generic.page.locator('.txdetails');
        await details.locator('summary').click();
        const text = await details.innerText();
        assert.doesNotMatch(text, /OpenSea|createClone|INKTEST/);
        assert.ok(text.includes('SELECTOR ' + selector));
        assert.ok(text.includes('VALUE 0 ETH (0 wei)'));
        assert.equal(await details.locator('pre').textContent(), input);
      } finally { await generic.close(); }
    }
    console.log('PASS generic inspection: wrong destination, truncated clone, short and unknown calls');

    const usdc = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
    const transfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [spender, 12_345_678n] });
    const batch = encodeFunctionData({ abi: parseAbi(['function multicall(bytes[])']), functionName: 'multicall',
      args: [[encodeFunctionData({
        abi: parseAbi(['function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))']),
        functionName: 'exactInputSingle', args: [[usdc, token, 500, owner, 22_000_000n, 123n, 0n]],
      }), '0xdeadbeef']] });
    for (const [transaction, lines] of [
      [{ from: owner, to: usdc, data: transfer }, ['Transfer tokens', 'Amount 12.345678 USDC', 'Recipient ' + spender]],
      [{ from: owner, to: spender, data: batch }, ['Multicall · 2 calls', '1 · Swap tokens', 'Input 22 USDC',
        'Minimum output 123 raw units', '2 · Unknown call', 'Selector 0xdeadbeef']],
      [{ from: owner, to: usdc, data: transfer + '00' }, ['Could not verify the encoded arguments.']],
      [{ from: owner, data: transfer }, ['contract deployment', 'initialization code']],
    ]) {
      const fixture = await openApproval(browser, 6, { finite: true, transaction });
      try {
        const { page } = fixture;
        await page.setViewportSize({ width: 372, height: 600 });
        const details = page.locator('.txdetails');
        await details.locator('summary').click();
        const text = (await details.innerText()).replace(/\s+/g, ' ');
        for (const line of lines) assert.ok(text.includes(line), 'missing ' + line + ' in ' + text);
        if (!transaction.to || transaction.data === transfer + '00') assert.doesNotMatch(text, /Transfer tokens/);
        assert.equal(await details.locator('pre').textContent(), transaction.data);
        assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth));
        assert.equal(await page.evaluate(() => window.__resolved.length), 0);
      } finally { await fixture.close(); }
    }
    console.log('PASS call details: exact transfer units, bounded swaps, unknown calls, extra bytes and deployment');

    const ordinary = await openApproval(browser, 6, {
      finite: true, transaction: { from: owner, to: spender, value: '0x1', data: '0x' },
    });
    try {
      await waitEnabled(ordinary.page, ordinary.sign);
      assert.ok((await ordinary.page.textContent('.content')).includes('0.000000000000000001 ETH'), 'ordinary approval must show a nonzero exact one-wei value');
      assert.equal(ordinary.rpc.some((call) => call.method === 'eth_call' && call.params[0].data === '0x313ce567'), false, 'ordinary transactions do not need token metadata');
      const details = ordinary.page.locator('.txdetails');
      await details.locator('summary').click();
      assert.equal(await details.locator('pre').textContent(), '0x');
      assert.ok((await details.innerText()).includes('SELECTOR none'));
      assert.ok((await details.innerText()).includes('CALLDATA (0 bytes)'));
      await ordinary.sign.click();
      const [message] = await ordinary.page.evaluate(() => window.__resolved);
      assert.equal(message.override, undefined, 'ordinary transactions remain unchanged');
      assert.ok(ordinary.rpc.some((call) => call.method === 'eth_call' && call.url === ordinary.request.endpoint
        && call.params[0].value === '0x1'), 'ordinary exact value must be simulated on the approval endpoint');
      console.log('PASS ordinary approval: exact native value, request endpoint, no allowance metadata dependency');
    } finally { await ordinary.close(); }

    // one node throttled: the simulation is handed to the next node in the
    // chain's pool instead of reading as a failed transaction
    const failover = await openApproval(browser, 6, {
      finite: true, requestDown: true, transaction: { from: owner, to: spender, value: '0x1', data: '0x' },
    });
    try {
      await waitEnabled(failover.page, failover.sign);
      assert.ok(failover.rpc.some((call) => call.method === 'eth_call' && call.url.endsWith('/approval-pool-rpc')),
        'a throttled request endpoint must hand the simulation to the pool');
      const body = await failover.page.textContent('.content');
      assert.equal(body.includes('NO NODE ANSWERED') || body.includes('SIMULATION FAILED'), false,
        'a node the pool got past must leave no warning behind');
      console.log('PASS simulation failover: a throttled node hands the preview to the next pool endpoint');
    } finally { await failover.close(); }

    // every node down: say THAT, keep SIGN off, and let TRY AGAIN recover
    const outageOptions = {
      finite: true, allDown: true, transaction: { from: owner, to: spender, value: '0x1', data: '0x' },
    };
    const outage = await openApproval(browser, 6, outageOptions);
    try {
      await outage.page.getByText('NO NODE ANSWERED THE SIMULATION.').waitFor();
      assert.equal(await outage.sign.isEnabled(), false, 'SIGN must stay off when no node answered');
      assert.equal((await outage.page.textContent('.content')).includes('SIMULATION FAILED'), false,
        'a node outage must not read as a failed transaction');
      outageOptions.allDown = false;
      await outage.page.getByRole('button', { name: 'TRY AGAIN', exact: true }).click();
      await waitEnabled(outage.page, outage.sign);
      assert.equal((await outage.page.textContent('.content')).includes('NO NODE ANSWERED'), false,
        'a recovered simulation must clear the outage panel');
      console.log('PASS simulation outage: named as no node answering, SIGN stays off, TRY AGAIN recovers');
    } finally { await outage.close(); }

    const finite = await openApproval(browser, 6, { finite: true, requestedAmount: 123_456_789n });
    try {
      assert.equal(await finite.sign.isEnabled(), false, 'finite approvals must wait for verified token units');
      finite.metadata.resolve();
      await finite.page.locator('.panel').filter({ hasText: 'TOKEN SPENDING LIMIT' }).waitFor({ timeout: 1500 });
      await finite.sign.click();
      assert.ok((await finite.page.textContent('.content')).includes('123.456789 tokens'), 'ordinary finite allowance must show its exact token quantity');
      const [message] = await finite.page.evaluate(() => window.__resolved);
      assert.equal(message.override, undefined, 'ordinary finite approval must preserve the requested calldata');
      assert.ok(finite.rpc.some((call) => call.method === 'eth_call' && call.url === finite.request.endpoint
        && call.params[0].data === approve(123_456_789n)), 'ordinary finite approval must preview its displayed amount');
      console.log('PASS finite allowance: verified token units, exact visible quantity, original calldata retained');
    } finally { await finite.close(); }

    for (const decimals of [6, 18]) {
      const fixture = await openApproval(browser, decimals);
      try {
        const { page, input, sign, rpc } = fixture;
        fixture.metadata.resolve();
        await waitEnabled(page, sign);
        assert.equal(await input.inputValue(), '100');
        const details = page.locator('.txdetails');
        await details.locator('summary').click();
        const rewritten = 100n * 10n ** BigInt(decimals);
        assert.equal(await details.locator('pre').textContent(), approve(rewritten));
        assert.ok((await details.innerText()).includes('Raw amount or NFT ID ' + rewritten));
        const unlimited = page.getByRole('checkbox', { name: /allow unlimited spending/ });
        await unlimited.check();
        assert.equal(await details.locator('pre').textContent(), approve(maxUint256));
        assert.ok((await details.innerText()).includes('Raw amount or NFT ID ' + maxUint256));
        await unlimited.uncheck();
        await waitEnabled(page, sign);
        assert.ok(rpc.some((call) => call.method === 'eth_call'
          && call.params[0].data === approve(100n * 10n ** BigInt(decimals))), 'default 100 tokens must use verified token units');
        const metadataCalls = rpc.filter((call) => call.method === 'eth_call' && call.params[0].data === '0x313ce567');
        assert.equal(metadataCalls.length, 1);
        assert.equal(metadataCalls[0].url, fixture.request.endpoint, 'decimals must use the request endpoint');
        assert.equal(metadataCalls[0].params[0].to, token);
        for (const invalid of ['', '-1', '1e3', 'NaN', `0.${'0'.repeat(decimals)}9`]) {
          await input.fill(invalid);
          await page.getByRole('status').waitFor();
          assert.equal(await details.count(), 0, 'do not show a stale limit');
          assert.equal(await sign.isEnabled(), false, `must refuse invalid amount ${invalid}`);
          assert.equal(await page.evaluate(() => window.__resolved.length), 0);
        }
        const exact = `100.${'0'.repeat(decimals - 1)}1`;
        await input.fill(exact);
        await waitEnabled(page, sign);
        await details.locator('summary').click();
        const displayed = await details.locator('pre').innerText();
        await sign.click();
        const [message] = await page.evaluate(() => window.__resolved);
        assert.equal(displayed, message.override.tx.data);
        const decoded = decodeFunctionData({ abi: erc20Abi, data: message.override.tx.data });
        assert.equal(decoded.functionName, 'approve');
        assert.equal(decoded.args[0], spender);
        assert.equal(decoded.args[1], parseUnits(exact, decimals));
        assert.ok(rpc.some((call) => call.method === 'eth_call' && call.url === fixture.request.endpoint
          && call.params[0].data === message.override.tx.data), 'outgoing calldata must have been previewed');
        assert.ok(rpc.some((call) => call.method === 'eth_simulateV1'
          && call.url === `${origin}/approval-pool-rpc`
          && call.params[0].blockStateCalls[0].calls[0].data === message.override.tx.data), 'asset simulation must use the rewritten amount on the approval chain');
        console.log(`PASS ${decimals}-decimal token: pending/invalid amounts blocked; captured exact ${decoded.args[1]} base units and matching simulation`);
      } finally { await fixture.close(); }
    }

    const missing = await openApproval(browser, null);
    try {
      missing.metadata.resolve();
      await missing.page.getByRole('status').filter({ hasText: "Could not read this token's decimals" }).waitFor();
      assert.equal(await missing.sign.isEnabled(), false);
      await missing.input.fill('100');
      assert.equal(await missing.sign.isEnabled(), false, 'missing metadata must never fall back to 18 decimals');
      assert.equal(await missing.page.evaluate(() => window.__resolved.length), 0);
      console.log('PASS missing decimals: exact approval remains blocked');
    } finally { await missing.close(); }

    // no decimals: taking a permission away and a single NFT still work, and a
    // number nobody could put in tokens needs a tick that says so
    const signs = async (page) => {
      const sign = page.getByRole('button', { name: /^SIGN/ });
      await waitEnabled(page, sign);
      await sign.click();
      return (await page.evaluate(() => window.__resolved))[0];
    };
    const revoke = await openApproval(browser, null, { finite: true, requestedAmount: 0n });
    try {
      revoke.metadata.resolve();
      const message = await signs(revoke.page);
      assert.equal(message.override, undefined);
      assert.ok((await revoke.page.textContent('.content')).includes('takes the spending limit away'));
      // 50,000 gas with 20% room, at twice (1 gwei base + 1 wei tip), is the most this can cost
      assert.equal(BigInt(message.feeSeen), 60_000n * 2n * 1_000_000_001n, 'the signer is told the fee that was shown');
      assert.ok((await revoke.page.textContent('.content')).includes('0.00012'), 'and the window shows it');
      console.log('PASS revoke: signable without decimals; the shown maximum fee goes to the signer');
    } finally { await revoke.close(); }

    const nft = await openApproval(browser, null, { finite: true, requestedAmount: 874n, nft: true });
    try {
      nft.metadata.resolve();
      await nft.page.getByText('NFT PERMISSION', { exact: true }).waitFor();
      assert.ok((await nft.page.textContent('.content')).includes('NFT #874'));
      assert.equal((await signs(nft.page)).override, undefined);
      console.log('PASS single NFT approval: named by its id, signable');
    } finally { await nft.close(); }

    // id 0 is an NFT, not a revoke; and no node can turn "unlimited" into an id
    const zero = await openApproval(browser, null, { finite: true, requestedAmount: 0n, nft: true });
    try {
      zero.metadata.resolve();
      await zero.page.getByText('NFT PERMISSION', { exact: true }).waitFor();
      const body = await zero.page.textContent('.content');
      assert.ok(body.includes('NFT #0') && !body.includes('takes the spending limit away') && !body.includes('revokes the existing'), body);
      console.log('PASS NFT #0: a permission, not a revoke');
    } finally { await zero.close(); }
    const claims = await openApproval(browser, null, { nft: true });
    try {
      claims.metadata.resolve();
      await claims.page.getByText(/sign the raw number|allow unlimited spending/).waitFor();
      const body = await claims.page.textContent('.content');
      assert.ok(body.includes('UNLIMITED') && !body.includes('NFT #'), body);
      assert.equal(await claims.page.getByRole('button', { name: /^SIGN/ }).isEnabled(), false);
      console.log('PASS unlimited stays unlimited when a node calls the token an NFT');
    } finally { await claims.close(); }

    // gas and fee fields from a site are never signed, so they are never shown
    const greedy = await openApproval(browser, 6, { finite: true, transaction: {
      from: owner, to: spender, value: '0x1', data: '0x', gas: '0xffffff', maxFeePerGas: '0xffffffffffff', gasPrice: '0xffffffffffff',
    } });
    try {
      assert.equal(BigInt((await signs(greedy.page)).feeSeen), 60_000n * 2n * 1_000_000_001n);
      console.log('PASS site fee fields: ignored in the shown maximum');
    } finally { await greedy.close(); }

    const raw = await openApproval(browser, null, { finite: true, requestedAmount: 12_345n });
    try {
      raw.metadata.resolve();
      const tick = raw.page.getByRole('checkbox', { name: /sign the raw number the site asked for/ });
      await tick.waitFor();
      await raw.page.waitForTimeout(1000);
      assert.equal(await raw.page.getByRole('button', { name: /^SIGN/ }).isEnabled(), false, 'an unknown amount is not signable by default');
      await tick.check();
      assert.equal((await signs(raw.page)).override, undefined);
      console.log('PASS unknown units: SIGN is off until the raw number is accepted');
    } finally { await raw.close(); }

    const over = await openApproval(browser, 6, { finite: true, requestedAmount: 9_000_000n, balance: 8_500_000n });
    try {
      over.metadata.resolve();
      await over.page.getByText('THIS LIMIT IS MORE THAN YOU HOLD.').waitFor();
      const body = await over.page.textContent('.content');
      assert.ok(body.includes('you hold 8.5.'), body);
      assert.ok(body.includes('9000000 base units at 6 decimals'), body);
      assert.ok(body.includes("only one node gave this token's decimals"), body);
      console.log('PASS limit above the balance: warned, with the exact base units and the one-node note');
    } finally { await over.close(); }

    const changed = await openApproval(browser, null, { replacementDecimals: 18 });
    try {
      const replacement = { ...changed.request, id: 'replacement-request',
        endpoint: `${origin}/replacement-rpc`,
        params: [{ from: owner, to: replacementToken, data: approve(maxUint256) }],
      };
      await changed.page.evaluate((request) => window.__setApproval(request), replacement);
      await waitEnabled(changed.page, changed.sign);
      changed.metadata.resolve();
      await changed.page.waitForTimeout(200);
      assert.equal(await changed.sign.isEnabled(), true, 'an old missing-decimals response cannot replace current metadata');
      await changed.sign.click();
      const [message] = await changed.page.evaluate(() => window.__resolved);
      assert.equal(message.id, replacement.id);
      assert.equal(message.override.tx.to, replacementToken);
      assert.equal(decodeFunctionData({ abi: erc20Abi, data: message.override.tx.data }).args[1], 100n * 10n ** 18n);
      console.log('PASS changed request: stale missing metadata ignored; replacement token retains verified units');
    } finally { await changed.close(); }

    const stale = await openApproval(browser, 6, { holdAmount: 100_000_001n, requestedAmount: 10n ** 27n + 1n });
    try {
      stale.metadata.resolve();
      await waitEnabled(stale.page, stale.sign);
      assert.ok((await stale.page.textContent('.content')).includes('1000000000000000000000.000001 tokens'), 'requested allowance must display all six decimal places');
      await stale.input.fill('100.000001');
      await stale.page.waitForTimeout(100);
      assert.equal(await stale.sign.isEnabled(), false, 'signing must wait for this exact preview');
      await stale.input.fill('200.000002');
      await waitEnabled(stale.page, stale.sign);
      stale.heldPreview.resolve();
      await stale.page.waitForTimeout(200);
      assert.equal(await stale.sign.isEnabled(), true, 'an older failed preview cannot overwrite the current successful preview');
      await stale.sign.click();
      const [message] = await stale.page.evaluate(() => window.__resolved);
      assert.equal(decodeFunctionData({ abi: erc20Abi, data: message.override.tx.data }).args[1], 200_000_002n);
      console.log('PASS updated amount: stale simulation ignored; displayed allowance preserves exact precision');
    } finally { await stale.close(); }

    const largeFinite = await openApproval(browser, 6, { finite: true, requestedAmount: 10n ** 15n });
    try {
      largeFinite.metadata.resolve();
      const sign = largeFinite.page.getByRole('button', { name: 'SIGN REWRITTEN', exact: true });
      await waitEnabled(largeFinite.page, sign);
      assert.ok((await largeFinite.page.textContent('.content')).includes('1000000000 tokens'));
      assert.ok((await largeFinite.page.textContent('.content')).includes('A VERY LARGE SPENDING LIMIT'));
      await sign.click();
      const [message] = await largeFinite.page.evaluate(() => window.__resolved);
      assert.equal(decodeFunctionData({ abi: erc20Abi, data: message.override.tx.data }).args[1], 100_000_000n);
      console.log('PASS large finite allowance: six-decimal threshold normalized before rewriting');
    } finally { await largeFinite.close(); }

  await approvalWindowFindings(browser);
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
