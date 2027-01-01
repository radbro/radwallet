/**
 * A plain local Anvil proves the custom-network boundary without a fork or
 * public RPC: Settings probes its actual id, persists the wallet-owned record,
 * and the injected provider recognises that record while refusing a page's
 * replacement RPC URL.
 *
 * Needs: `anvil` on PATH and Playwright's bundled Chromium.
 */
const { chromium } = (() => { try { return require('playwright'); } catch { return require('playwright-core'); } })();
const { spawn, spawnSync } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { openChoices, pickChoice } = require('./choice-helpers.cjs');

function networkFilter(page) {
  return page.getByLabel('filter the asset list by network', { exact: true });
}

async function networkValues(page) {
  const dialog = await openChoices(networkFilter(page));
  const values = await dialog.locator('.choicerow').evaluateAll((rows) => rows.map((row) => row.value));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  return values;
}

const PORT = Number(process.env.CUSTOM_NETWORK_ANVIL_PORT || 18546);
const DAPP_PORT = PORT + 1000;
const NODE_URL = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 31337;
const PROFILE = path.join(os.tmpdir(), `radwallet-e2e-custom-network-${PORT}`);
const LOG = path.join(os.tmpdir(), `radwallet-e2e-custom-network-${PORT}.log`);
const SEED = 'test test test test test test test test test test test junk';
const PASSWORD = 'hunter2hunter2rad';
const ANVIL_ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const FIXTURE_ROOT = path.join(__dirname, 'fixtures/custom-assets');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function rpc(method, params = []) {
  const response = await fetch(NODE_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/** Playwright's waitForFunction takes the promise of an async test for a yes, so poll here. */
async function waitForStored(page, test, arg, { timeout }) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(50)) {
    if (await page.evaluate(test, arg)) return;
  }
  throw new Error(`storage did not reach ${JSON.stringify(arg)}`);
}

async function startAnvil() {
  if (spawnSync('anvil', ['--version'], { encoding: 'utf8' }).status !== 0) {
    throw new Error('anvil not on PATH — install Foundry with foundryup');
  }
  const log = fs.openSync(LOG, 'w');
  const proc = spawn('anvil', ['--chain-id', String(CHAIN_ID), '--port', String(PORT), '--silent'], {
    stdio: ['ignore', log, log],
  });
  for (let attempt = 0; attempt < 80; attempt++) {
    try { await rpc('eth_chainId'); return proc; } catch { await sleep(250); }
  }
  proc.kill();
  throw new Error(`anvil never answered on ${NODE_URL}`);
}

/** Deploy contracts owned by Anvil's public development account, never a user key. */
function deployFixture(contract) {
  const deployed = spawnSync('forge', [
    'create', `${contract}.sol:${contract}`, '--root', FIXTURE_ROOT,
    '--rpc-url', NODE_URL, '--unlocked', '--from', ANVIL_ACCOUNT, '--broadcast', '--json',
  ], { encoding: 'utf8' });
  if (deployed.status !== 0) throw new Error(`could not deploy ${contract}: ${deployed.stderr || deployed.stdout}`);
  let receipt;
  try { receipt = JSON.parse(deployed.stdout); } catch { throw new Error(`could not parse ${contract} deployment`); }
  if (!/^0x[0-9a-fA-F]{40}$/.test(receipt.deployedTo || '')) {
    throw new Error(`${contract} deployment did not return an address`);
  }
  return receipt.deployedTo;
}

(async () => {
  const anvil = await startAnvil();
  let failures = 0;
  const check = (label, ok, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failures++;
  };
  let context;
  let dappServer;
  try {
    check('the local node reports Anvil chain 31337', parseInt(await rpc('eth_chainId'), 16) === CHAIN_ID);
    const fixtures = {
      token: deployFixture('LocalAnvilToken'),
      collection: deployFixture('LocalAnvilCollection'),
    };
    fs.rmSync(PROFILE, { recursive: true, force: true });
    const extension = path.resolve(__dirname, '../../apps/extension/dist');
    context = await chromium.launchPersistentContext(PROFILE, {
      channel: process.env.E2E_CHANNEL || 'chromium',
      executablePath: process.env.CHROME_PATH || undefined,
      headless: true,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--headless=new'],
      viewport: { width: 390, height: 780 },
    });
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15_000 });
    const extensionId = new URL(worker.url()).host;

    const popup = await context.newPage();
    const pageErrors = [];
    popup.on('pageerror', (error) => pageErrors.push(error.stack || error.message));
    await popup.goto(`chrome-extension://${extensionId}/index.html`);
    // the risk acknowledgement gates both WELCOME buttons
    await popup.locator('label.riskack input[type=checkbox]').check();
    await popup.click('text=I ALREADY HAVE ONE');
    await popup.fill('textarea.field', SEED);
    await popup.fill('input[placeholder="new local password"]', PASSWORD);
    await popup.click('button:has-text("IMPORT")');
    await popup.waitForSelector('.balance .big', { timeout: 30_000 });
    await popup.click('.tabbar .tab >> text=SETTINGS');
    await popup.click('.setrowlink:has-text("NETWORKS")');
    await popup.waitForSelector('text=ADD CUSTOM NETWORK', { timeout: 20_000 });

    await popup.getByLabel('custom network name').fill('Local Anvil');
    await popup.getByLabel('custom network RPC URL').fill(NODE_URL);
    await popup.getByLabel('custom network native symbol').fill('ETH');
    await popup.getByRole('button', { name: 'ADD NETWORK' }).click();
    await popup.waitForSelector(`.rpcrow:has-text("Local Anvil · ${NODE_URL}")`, { timeout: 20_000 });
    await popup.screenshot({ path: path.join(os.tmpdir(), 'radwallet-custom-network.png'), fullPage: true });

    const saved = await worker.evaluate(() => new Promise((resolve) =>
      chrome.storage.local.get(['customNetworks', 'pools', 'chainId'], resolve)));
    const networks = JSON.parse(saved.customNetworks || '[]');
    const pools = JSON.parse(saved.pools || '{}');
    check('Settings saved the owner-configured Anvil identity',
      networks.length === 1 && networks[0].id === CHAIN_ID && networks[0].endpoint === NODE_URL
        && networks[0].testnet === true, JSON.stringify(networks));
    check('the custom network uses only its own endpoint',
      saved.chainId === String(CHAIN_ID) && pools[CHAIN_ID]?.endpoints?.join(',') === NODE_URL,
      JSON.stringify({ chainId: saved.chainId, pool: pools[CHAIN_ID] }));

    await popup.click('.tabbar .tab >> text=HOME');
    await popup.getByLabel('add a token or collection by address').click();
    const list = popup.getByRole('dialog', { name: 'token list' });
    await list.getByRole('button', { name: 'Local Anvil', exact: true }).waitFor({ timeout: 20_000 });
    await list.getByPlaceholder('0x…').fill(fixtures.token);
    await list.getByRole('button', { name: 'ADD IT', exact: true }).click();
    await waitForStored(popup, async ({ address, chainId }) => {
      const saved = await new Promise((resolve) => chrome.storage.local.get('customTokens', resolve));
      return JSON.parse(saved.customTokens || '{}')[chainId]
        ?.some((token) => token.address.toLowerCase() === address.toLowerCase());
    }, { address: fixtures.token, chainId: CHAIN_ID }, { timeout: 20_000 });
    await popup.getByTitle('Local Anvil Token details').waitFor({ timeout: 20_000 });
    check('a custom ERC-20 is probed and shown on its owner-added network', true, fixtures.token);

    await popup.getByLabel('add a token or collection by address').click();
    const collectionList = popup.getByRole('dialog', { name: 'token list' });
    await collectionList.getByPlaceholder('0x…').fill(fixtures.collection);
    await collectionList.getByRole('button', { name: 'ADD IT', exact: true }).click();
    await waitForStored(popup, async ({ address, chainId }) => {
      const saved = await new Promise((resolve) => chrome.storage.local.get('customCollections', resolve));
      return JSON.parse(saved.customCollections || '{}')[chainId]
        ?.some((collection) => collection.address.toLowerCase() === address.toLowerCase());
    }, { address: fixtures.collection, chainId: CHAIN_ID }, { timeout: 20_000 });
    await popup.click('.tabbar .tab >> text=NFTS');
    await popup.getByText('Local Anvil Collection', { exact: true }).waitFor({ timeout: 20_000 });
    await popup.getByText('#7', { exact: true }).waitFor({ timeout: 20_000 });
    await popup.screenshot({ path: path.join(os.tmpdir(), 'radwallet-custom-assets.png'), fullPage: true });
    check('a custom ERC-721 is scanned and rendered on its owner-added network', true, fixtures.collection);

    dappServer = http.createServer((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end('<!doctype html><title>local dapp</title>');
    });
    await new Promise((resolve) => dappServer.listen(DAPP_PORT, '127.0.0.1', resolve));
    const dapp = await context.newPage();
    await dapp.goto(`http://127.0.0.1:${DAPP_PORT}/`);
    const approval = context.waitForEvent('page', { timeout: 20_000 });
    const connect = dapp.evaluate(() => window.ethereum.request({ method: 'eth_requestAccounts' }));
    const approvePage = await approval;
    await approvePage.getByRole('button', { name: 'CONNECT' }).click();
    await connect;
    await dapp.evaluate(() => {
      window.__radChainEvents = [];
      window.ethereum.on('chainChanged', (id) => window.__radChainEvents.push(id));
    });
    await popup.click('.tabbar .tab >> text=HOME');
    const activeNetwork = popup.getByLabel('change active network', { exact: true });
    await pickChoice(networkFilter(popup), '1');
    check('filtering assets leaves the active network and open dapp unchanged',
      await activeNetwork.getAttribute('value') === String(CHAIN_ID)
        && await dapp.evaluate(() => window.__radChainEvents.length === 0));
    await pickChoice(networkFilter(popup), 'all');
    await pickChoice(activeNetwork, '1');
    await dapp.waitForFunction(() => window.__radChainEvents.includes('0x1'), { timeout: 20_000 });
    await pickChoice(activeNetwork, String(CHAIN_ID));
    await dapp.waitForFunction(() => window.__radChainEvents.includes('0x7a69'), { timeout: 20_000 });
    const walletSwitch = await dapp.evaluate(async () => ({
      current: await window.ethereum.request({ method: 'eth_chainId' }),
      events: window.__radChainEvents,
    }));
    check('a wallet-owned network change updates an open dapp',
      walletSwitch.current === '0x7a69'
        && walletSwitch.events.includes('0x1') && walletSwitch.events.includes('0x7a69'),
      JSON.stringify(walletSwitch));
    const dappResult = await dapp.evaluate(async (chainId) => {
      const current = await window.ethereum.request({ method: 'eth_chainId' });
      const added = await window.ethereum.request({
        method: 'wallet_addEthereumChain',
        params: [{ chainId, chainName: 'site says something else', rpcUrls: ['https://site-controlled.example'] }],
      });
      return { current, added };
    }, `0x${CHAIN_ID.toString(16)}`);
    const afterDapp = await worker.evaluate(() => new Promise((resolve) =>
      chrome.storage.local.get(['customNetworks', 'pools'], resolve)));
    check('the service worker reloads the custom chain for the injected provider',
      dappResult.current === `0x${CHAIN_ID.toString(16)}` && dappResult.added === null,
      JSON.stringify(dappResult));
    check('a website cannot replace the custom network RPC URL',
      JSON.parse(afterDapp.pools || '{}')[CHAIN_ID]?.endpoints?.join(',') === NODE_URL,
      afterDapp.pools || '');

    // another origin that never connected: the added network must look like one
    // that does not exist, in the code and in the words
    const stranger = await context.newPage();
    await stranger.goto(`http://localhost:${DAPP_PORT}/`);
    const probe = await stranger.evaluate(async (ids) => {
      const out = [];
      for (const chainId of ids) {
        try { await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] }); out.push('accepted'); }
        catch (e) { out.push(`${e.code} ${e.message.replace(String(parseInt(chainId, 16)), 'N')}`); }
      }
      return out;
    }, [`0x${CHAIN_ID.toString(16)}`, '0xabcdef1', '0x1']);
    await stranger.close();
    check('a site that never connected cannot tell an added network from a missing one',
      probe[0] === probe[1] && probe[0].startsWith('4902') && !probe[0].includes('Local Anvil') && probe[2].startsWith('4100'),
      JSON.stringify(probe));

    // OFF keeps the record and its pool, and takes the chain away from
    // everything else: the wallet, the asset list, and every site.
    const hexId = `0x${CHAIN_ID.toString(16)}`;
    const storedNetwork = (enabled) => waitForStored(popup, async ({ id, enabled }) => {
      const saved = await new Promise((resolve) => chrome.storage.local.get('customNetworks', resolve));
      return JSON.parse(saved.customNetworks || '[]')
        .some((network) => network.id === id && (network.enabled !== false) === enabled);
    }, { id: CHAIN_ID, enabled }, { timeout: 20_000 });
    await dapp.evaluate(() => { window.__radChainEvents = []; });
    await popup.click('.tabbar .tab >> text=SETTINGS');
    await popup.click('.setrowlink:has-text("NETWORKS")');
    await popup.getByLabel('use Local Anvil').uncheck();
    await popup.waitForSelector('.rpcrow.off:has-text("Local Anvil")', { timeout: 20_000 });
    await storedNetwork(false);
    await popup.screenshot({ path: path.join(os.tmpdir(), 'radwallet-custom-network-off.png'), fullPage: true });
    const offSaved = await worker.evaluate(() => new Promise((resolve) =>
      chrome.storage.local.get(['customNetworks', 'pools', 'chainId'], resolve)));
    const offNetworks = JSON.parse(offSaved.customNetworks || '[]');
    check('switching a custom network off keeps its record and its RPC pool',
      offNetworks.length === 1 && offNetworks[0].enabled === false && offNetworks[0].endpoint === NODE_URL
        && JSON.parse(offSaved.pools || '{}')[CHAIN_ID]?.endpoints?.join(',') === NODE_URL,
      JSON.stringify({ networks: offNetworks, pools: offSaved.pools }));

    await dapp.waitForFunction(() => window.__radChainEvents.includes('0x1'), { timeout: 20_000 });
    const offDapp = await dapp.evaluate(async (chainId) => {
      const code = async (method, params) => {
        try { await window.ethereum.request({ method, params }); return 'accepted'; } catch (e) { return e.code; }
      };
      return {
        current: await window.ethereum.request({ method: 'eth_chainId' }),
        events: window.__radChainEvents,
        switched: await code('wallet_switchEthereumChain', [{ chainId }]),
        added: await code('wallet_addEthereumChain', [{
          chainId, chainName: 'site turns it back on', rpcUrls: ['https://site-controlled.example'],
        }]),
      };
    }, hexId);
    check('switching off the selected network moves the wallet to Ethereum and tells the open dapp',
      offSaved.chainId === '1' && offDapp.current === '0x1' && offDapp.events.join(',') === '0x1',
      JSON.stringify({ chainId: offSaved.chainId, ...offDapp }));
    check('a site can neither switch to nor re-add a switched-off network',
      offDapp.switched === 4902 && offDapp.added === 4902, JSON.stringify(offDapp));

    await popup.click('.tabbar .tab >> text=HOME');
    await popup.waitForSelector('.balance .big', { timeout: 30_000 });
    const offOptions = await networkValues(popup);
    const offTokenRows = await popup.getByTitle('Local Anvil Token details').count();
    check('a switched-off network leaves the asset filter and the asset list',
      !offOptions.includes(String(CHAIN_ID)) && offOptions.includes('1') && offTokenRows === 0,
      JSON.stringify({ options: offOptions, tokenRows: offTokenRows }));

    await popup.reload();
    await popup.waitForSelector('.balance .big', { timeout: 30_000 });
    await popup.click('.tabbar .tab >> text=SETTINGS');
    await popup.click('.setrowlink:has-text("NETWORKS")');
    await popup.waitForSelector('.rpcrow:has-text("Local Anvil")', { timeout: 20_000 });
    const reloadedOn = await popup.getByLabel('use Local Anvil').isChecked();
    check('a reload keeps it switched off', !reloadedOn
      && await popup.locator('.rpcrow.off:has-text("Local Anvil")').count() === 1);

    await popup.getByLabel('use Local Anvil').check();
    await storedNetwork(true);
    const onSaved = await worker.evaluate(() => new Promise((resolve) =>
      chrome.storage.local.get(['customNetworks', 'pools'], resolve)));
    check('switching it back on drops the flag and keeps the same pool',
      JSON.parse(onSaved.customNetworks || '[]').every((network) => !('enabled' in network))
        && JSON.parse(onSaved.pools || '{}')[CHAIN_ID]?.endpoints?.join(',') === NODE_URL,
      JSON.stringify(onSaved));
    await popup.click('.tabbar .tab >> text=HOME');
    await popup.getByTitle('Local Anvil Token details').waitFor({ timeout: 20_000 });
    await pickChoice(activeNetwork, String(CHAIN_ID));
    await dapp.waitForFunction((id) => window.__radChainEvents.at(-1) === id, hexId, { timeout: 20_000 });
    check('a switched-on network is back in the asset list and reaches the dapp', true);

    // Two windows edit one stored list. `second` opens now and keeps its own
    // copy, then saves an unrelated preference after each change made in `popup`.
    const second = await context.newPage();
    const crashes = [];
    for (const page of [popup, second]) page.on('pageerror', (error) => crashes.push(error.message));
    await second.goto(`chrome-extension://${extensionId}/index.html`);
    await second.waitForSelector('.balance .big', { timeout: 30_000 });
    const openNetworks = async (page) => {
      await page.click('.tabbar .tab >> text=SETTINGS');
      await page.click('.setrowlink:has-text("NETWORKS")');
      await page.waitForSelector('text=ADD CUSTOM NETWORK', { timeout: 20_000 });
    };
    const stored = async () => {
      const raw = await worker.evaluate(() => new Promise((resolve) =>
        chrome.storage.local.get(['customNetworks', 'pools', 'prefs', 'chainId'], resolve)));
      return {
        networks: JSON.parse(raw.customNetworks || '[]').map((n) => `${n.id}:${n.enabled !== false}`).join(','),
        pool: JSON.parse(raw.pools || '{}')[CHAIN_ID]?.endpoints?.join(',') ?? null,
        testnets: JSON.parse(raw.prefs || '{}').testnets === true, chainId: raw.chainId,
      };
    };
    const savePreference = async (page) => {
      const box = page.locator('label:has-text("Scan testnets") input[type=checkbox]').last();
      await box.click();
      const wanted = await box.isChecked();
      for (let i = 0; i < 40 && (await stored()).testnets !== wanted; i++) await sleep(50);
      await sleep(500);
      if ((await stored()).testnets !== wanted) throw new Error('the second window did not save its preference');
    };
    const ROW = '.rpcrow:has-text("Local Anvil")';

    await openNetworks(second);
    await openNetworks(popup);
    await popup.getByLabel('use Local Anvil').uncheck();
    await storedNetwork(false);
    await second.waitForSelector(`${ROW}.off`, { timeout: 5_000 }).catch(() => undefined);
    const offShown = await second.locator(`${ROW}.off`).count();
    await savePreference(second);
    let now = await stored();
    check('switching a network off reaches a second window, whose next save keeps it off',
      offShown === 1 && now.networks === `${CHAIN_ID}:false` && now.pool === NODE_URL, JSON.stringify({ offShown, ...now }));

    await popup.getByLabel('use Local Anvil').check();
    await storedNetwork(true);
    await second.waitForSelector(`${ROW}:not(.off)`, { timeout: 5_000 }).catch(() => undefined);
    await second.click('.tabbar .tab >> text=HOME');
    await pickChoice(networkFilter(second), String(CHAIN_ID));
    await second.getByTitle('Local Anvil Token details').click({ timeout: 20_000 });
    await second.getByRole('dialog').waitFor({ timeout: 20_000 });
    await popup.getByLabel('remove Local Anvil').click();
    await popup.waitForSelector(ROW, { state: 'detached', timeout: 20_000 });
    await second.getByRole('dialog').waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined);
    const dialogs = await second.getByRole('dialog').count();
    const left = await networkValues(second).catch(() => null);
    check('removing a network closes its token sheet in a second window and leaves that window usable',
      dialogs === 0 && left?.includes('1') && !left.includes(String(CHAIN_ID)), JSON.stringify({ dialogs, left }));
    if (dialogs) await second.keyboard.press('Escape');
    await openNetworks(second);
    await savePreference(second);
    now = await stored();
    check('a second window does not bring a removed network or its nodes back',
      now.networks === '' && now.pool === null && now.chainId === '1', JSON.stringify(now));

    const hashes = ['confirmed', 'pending'].map((status, i) => ({
      hash: `0x${String(i + 1).repeat(64)}`, chainId: CHAIN_ID, kind: 'send', to: ANVIL_ACCOUNT, ts: Date.now(), status,
    }));
    await worker.evaluate((history) => new Promise((resolve) =>
      chrome.storage.local.set({ history: JSON.stringify(history) }, resolve)), hashes);
    await popup.click('.tabbar .tab >> text=ACTIVITY');
    await popup.getByText(hashes[1].hash).waitFor({ timeout: 5_000 }).catch(() => undefined);
    check('ACTIVITY lists transactions on a removed network without an explorer link',
      await popup.getByText(hashes[0].hash).count() === 1 && await popup.getByText(hashes[1].hash).count() === 1
        && await popup.getByRole('link', { name: /Open explorer for/ }).count() === 0);
    await openNetworks(popup);

    await popup.getByLabel('custom network name').fill('Local Anvil');
    await popup.getByLabel('custom network RPC URL').fill(NODE_URL);
    await popup.getByLabel('custom network native symbol').fill('ETH');
    await popup.getByRole('button', { name: 'ADD NETWORK' }).click();
    await popup.waitForSelector(ROW, { timeout: 20_000 });
    await second.waitForSelector(ROW, { timeout: 5_000 }).catch(() => undefined);
    const listed = await second.locator(ROW).count();
    await savePreference(second);
    now = await stored();
    check('a network added in one window is listed in the second and survives its next save',
      listed === 1 && now.networks === `${CHAIN_ID}:true` && now.pool === NODE_URL && now.chainId === String(CHAIN_ID),
      JSON.stringify({ listed, ...now }));

    // the same for preferences and added tokens
    const storedPrefs = async () => JSON.parse((await worker.evaluate(() => new Promise((resolve) =>
      chrome.storage.local.get('prefs', resolve)))).prefs || '{}');
    const openPrivacy = async (page) => {
      await page.click('.tabbar .tab >> text=HOME');
      await page.click('.tabbar .tab >> text=SETTINGS');
      await page.click('.setrowlink:has-text("PRIVACY")');
      await page.waitForSelector('text=Always load NFT artwork', { timeout: 20_000 });
    };
    const box = (page, text) => page.locator(`label:has-text("${text}") input[type=checkbox]`);
    const until = async (test) => {
      for (let i = 0; i < 60; i++) { if (await test()) return true; await sleep(50); }
      return false;
    };
    await openPrivacy(popup);
    await openPrivacy(second);
    await box(popup, 'Always load NFT artwork').click();
    const artShown = await until(() => box(second, 'Always load NFT artwork').isChecked());
    await until(async () => (await storedPrefs()).loadArt === true);
    await box(popup, 'Always load NFT artwork').click();
    await until(async () => (await storedPrefs()).loadArt === false);
    await box(second, 'Compare swaps with KyberSwap').click();
    await until(async () => (await storedPrefs()).aggregator?.enabled === true);
    await sleep(300);
    const kept = await storedPrefs();
    check('a service switched off in one window stays off when a second window saves its own choice',
      artShown && kept.loadArt === false && kept.aggregator.enabled === true
        && !await box(second, 'Always load NFT artwork').isChecked()
        && await until(() => box(popup, 'Compare swaps with KyberSwap').isChecked()),
      JSON.stringify({ artShown, loadArt: kept.loadArt, aggregator: kept.aggregator }));

    const lateToken = deployFixture('LocalAnvilToken').toLowerCase();
    const storedToken = async () => (JSON.parse((await worker.evaluate(() => new Promise((resolve) =>
      chrome.storage.local.get('customTokens', resolve)))).customTokens || '{}')[CHAIN_ID] ?? [])
      .some((token) => token.address.toLowerCase() === lateToken);
    await popup.click('.tabbar .tab >> text=HOME');
    await popup.getByLabel('add a token or collection by address').click();
    const lateList = popup.getByRole('dialog', { name: 'token list' });
    await lateList.getByRole('button', { name: 'Local Anvil', exact: true }).waitFor();
    await lateList.getByPlaceholder('0x…').fill(lateToken);
    await lateList.getByRole('button', { name: 'ADD IT', exact: true }).click();
    const tokenSaved = await until(storedToken);
    await box(second, 'Compare swaps with KyberSwap').click();
    await until(async () => (await storedPrefs()).aggregator?.enabled === false);
    await sleep(300);
    const tokenKept = await storedToken();
    await second.click('.tabbar .tab >> text=HOME');
    const tokenRows = second.getByTitle('Local Anvil Token details');
    const bothShown = await until(async () => await tokenRows.count() === 2);
    check('a token added in one window survives a save in a second, which lists it too',
      tokenSaved && tokenKept && bothShown, JSON.stringify({ tokenSaved, tokenKept, bothShown }));
    check('neither window crashed', crashes.length === 0, crashes.join(' | '));
    check('network and filter changes cause no popup errors', !pageErrors.length, pageErrors.join('\n'));
  } finally {
    if (context) await context.close();
    if (dappServer) await new Promise((resolve) => dappServer.close(resolve));
    anvil.kill();
  }
  if (failures) process.exitCode = 1;
})();
