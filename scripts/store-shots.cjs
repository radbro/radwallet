/**
 * Store screenshots, 1280x800, from the real built Chrome extension.
 *
 *   npm run build && node scripts/store-shots.cjs
 *
 * The wallet runs on a local anvil fork of Ethereum mainnet, so every balance,
 * price, simulation and quote is one it read from a chain. The seed
 * phrase is random and is thrown away. The fork's test funds are the only thing invented.
 *
 * Needs: anvil on PATH, Playwright's bundled Chromium, and network.
 */
const { chromium } = (() => { try { return require('playwright'); } catch { return require('playwright-core'); } })();
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 18547;
const NODE_URL = `http://127.0.0.1:${PORT}`;
const FORK_RPC = process.env.FORK_RPC || 'https://ethereum-rpc.publicnode.com';
const OUT = path.join(__dirname, '../design/store');
const EXT = path.join(__dirname, '../apps/extension/dist');
const DAPP = 'https://dapp.example/';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const RAD = '0xdDc6625FEcA10438857DD8660C021Cd1088806FB';
const ROUTER = '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45'; // Uniswap SwapRouter02
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(method, params = []) {
  const res = await fetch(NODE_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

const SHOTS = [];
/** `top` names the text that must sit near the top of the 500x800 picture */
async function shoot(page, file, title, sub, top) {
  // a star beside a comma turns 16,246 into 16;246 in a still picture
  await page.addStyleTag({ content: '.starlayer{display:none} ::-webkit-scrollbar{display:none} .toast{display:none !important}' });
  if (top) {
    await page.evaluate((text) => {
      const hd = [...document.querySelectorAll('.hd')].find((e) => e.textContent.includes(text));
      if (!hd) throw new Error(`no panel called ${text}`);
      hd.closest('.panel').scrollIntoView({ block: 'start' });
    }, top);
  }
  await page.mouse.move(0, 0);
  await sleep(300);
  SHOTS.push({ file, title, sub, png: (await page.screenshot()).toString('base64') });
  console.log('captured', file);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const { generateMnemonic } = await import('@scure/bip39');
  const { wordlist } = await import('@scure/bip39/wordlists/english');
  const { mnemonicToAccount } = await import('viem/accounts');
  const phrase = generateMnemonic(wordlist);
  const anvil = spawn('anvil', ['--fork-url', FORK_RPC, '--port', String(PORT), '--silent'], { stdio: 'ignore' });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'radwallet-store-shots-'));
  let ctx;
  try {
    for (let i = 0; ; i++) {
      try { await rpc('eth_chainId'); break; } catch (e) { if (i > 100) throw e; await sleep(500); }
    }
    ctx = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true, viewport: { width: 500, height: 800 },
      args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
    });
    const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker', { timeout: 15000 });
    const home = `chrome-extension://${new URL(sw.url()).host}/index.html`;
    await ctx.route(`${DAPP}**`, (route) => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><title>example dapp</title>',
    }));

    const page = await ctx.newPage();
    page.setDefaultTimeout(60_000);
    page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
    await page.goto(home);
    await page.locator('label.riskack input[type=checkbox]').check();
    await page.click('text=I ALREADY HAVE ONE');
    await page.fill('textarea.field', phrase);
    await page.fill('input[placeholder="new local password"]', randomBytes(12).toString('hex'));
    await page.click('button:has-text("IMPORT")');
    await page.waitForSelector('.balance .big');
    const { address } = mnemonicToAccount(phrase);
    const shownAddress = await page.textContent('.balance .addrcopy');
    if (!shownAddress.trim().toLowerCase().startsWith(address.slice(0, 6).toLowerCase())) throw new Error('the wallet shows another address');
    await rpc('anvil_setBalance', [address, `0x${(1_840_000_000_000_000_000n).toString(16)}`]);
    await rpc('anvil_dealERC20', [address, USDC, `0x${(2_450_000_000n).toString(16)}`]);
    await rpc('anvil_dealERC20', [address, RAD, `0x${(18_000n * 10n ** 18n).toString(16)}`]);

    // Ethereum through the fork alone; the other chains stay on their own nodes
    await page.click('.tabbar .tab >> text=SETTINGS');
    await page.click('.setrowlink:has-text("NETWORKS")');
    const pool = page.locator('.panel', { hasText: 'RPC POOL' });
    const shipped = await pool.locator('.rpcrow .ep').allTextContents();
    await pool.locator('input.field').fill(NODE_URL);
    await pool.locator('button:has-text("ADD")').click();
    await pool.locator('.rpcrow', { hasText: NODE_URL }).waitFor();
    for (const ep of shipped) {
      await pool.locator('.rpcrow', { hasText: ep }).locator('button.drop').click();
      await sleep(200);
    }

    // a cold fork answers the first sweep slowly, so ask until all three rows price
    const priced = async () => {
      const rows = await page.locator('.tokrow').allTextContents();
      return rows.filter((r) => /\$\d/.test(r) && !/\$0\.00/.test(r)).length;
    };
    let rows = 0;
    for (let i = 0; i < 12 && rows < 3; i++) {
      const t = Date.now();
      await page.goto(home);
      await page.waitForSelector('.balance .big');
      while (Date.now() - t < 25_000 && (rows = await priced()) < 3) await sleep(500);
      console.log(`sweep ${i + 1}: ${rows} rows priced after ${Date.now() - t} ms`);
    }
    if (rows < 3) throw new Error(`only ${rows} rows were priced`);
    if (await page.locator('.chainerr').count()) console.log('CHAIN ERROR:', await page.locator('.chainerr').allTextContents());
    await shoot(page, '1-home.png', 'Your assets in one list', 'Balances and prices are read from blockchain nodes. You choose the nodes.');

    await page.click('.actions .tile >> text=SEND');
    await page.fill('input[placeholder="0x… or name.eth"]', '0x000000000000000000000000000000000000dEaD');
    await page.fill('input[placeholder="amount in ETH"]', '0.25');
    await page.click('button:has-text("SIMULATE FIRST")');
    await page.waitForSelector('text=TRANSACTION PREVIEW');
    await shoot(page, '2-preview.png', 'A preview before you sign', 'See what leaves and what the network fee is. REFUSE is as big as SIGN.', 'TRANSACTION PREVIEW');
    await page.keyboard.press('Escape');

    const dapp = await ctx.newPage();
    await dapp.goto(DAPP);
    let [win] = await Promise.all([ctx.waitForEvent('page'), dapp.evaluate(() => {
      window.connecting = window.ethereum.request({ method: 'eth_requestAccounts' });
    })]);
    await win.getByRole('button', { name: 'CONNECT' }).click();
    const [from] = await dapp.evaluate(() => window.connecting);
    const data = `0x095ea7b3${ROUTER.slice(2).toLowerCase().padStart(64, '0')}${'f'.repeat(64)}`;
    [win] = await Promise.all([ctx.waitForEvent('page'), dapp.evaluate((tx) => {
      window.ethereum.request({ method: 'eth_sendTransaction', params: [tx] }).catch(() => undefined);
    }, { from, to: USDC, data })]);
    await win.setViewportSize({ width: 500, height: 800 });
    await win.waitForSelector('text=UNLIMITED', { timeout: 60_000 });
    await sleep(12_000);
    await shoot(win, '3-allowance.png', 'Unlimited approvals get a limit', 'The wallet rewrites a blank cheque to an amount that you can edit.', 'WHAT MOVES');
    await win.close();
    await dapp.close();

    await page.goto(home);
    await page.waitForSelector('.balance .big');
    await page.click('.actions .tile >> text=SWAP');
    await page.waitForSelector('.payrow input.field');
    await page.fill('.payrow input.field', '0.5');
    await page.waitForFunction(() => /\d/.test([...document.querySelectorAll('.panel')]
      .find((p) => p.textContent.includes('YOU GET'))?.querySelector('.balance .big')?.textContent ?? ''));
    await sleep(2_000);
    await shoot(page, '4-swap.png', 'Swap with no added wallet fee', 'Compares Uniswap routes through the nodes you choose. Pool fees and network gas still apply.', 'YOU PAY');

    await page.click('.tabbar .tab >> text=SETTINGS');
    await page.click('.setrowlink:has-text("PRIVACY")');
    await page.waitForSelector('text=Always load NFT artwork');
    await shoot(page, '5-privacy.png', 'No telemetry. No wallet server.', 'Optional services stay off until you turn them on. Each one says what it receives.');

    // put each screen on the store's canvas
    const canvas = await ctx.newPage();
    await canvas.setViewportSize({ width: 1280, height: 800 });
    const icon = fs.readFileSync(path.join(EXT, 'icons/icon-128.png')).toString('base64');
    for (const { file, title, sub, png } of SHOTS) {
      let seed = 7;
      const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const stars = Array.from({ length: 90 }, () => `<i style="left:${rand() * 780}px;top:${rand() * 800}px;opacity:${0.25 + rand() * 0.6}"></i>`).join('');
      await canvas.setContent(`<style>
        *{margin:0;box-sizing:border-box} body{width:1280px;height:800px;background:#000;color:#ffe000;position:relative;overflow:hidden}
        i{position:absolute;width:2px;height:2px;background:#fff}
        .l{position:absolute;left:70px;top:0;width:640px;height:800px;display:flex;flex-direction:column;justify-content:center}
        .b{display:flex;align-items:center;gap:16px;font:bold 30px 'Courier New',monospace;letter-spacing:2px;margin-bottom:44px}
        h1{font:bold 76px/1.04 'Times New Roman',serif} p{font:bold 27px/1.4 'Courier New',monospace;color:#fff;margin-top:32px}
        small{position:absolute;bottom:44px;font:bold 20px 'Courier New',monospace;color:#b8b8b8}
        img.s{position:absolute;right:0;top:0;width:500px;height:800px;border-left:2px solid #ffe000}
      </style>${stars}<div class="l"><div class="b"><img width="56" src="data:image/png;base64,${icon}">RADWALLET</div>
      <h1>${title}</h1><p>${sub}</p><small>PUBLIC ALPHA · NOT YET AUDITED</small></div>
      <img class="s" src="data:image/png;base64,${png}">`);
      await canvas.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth));
      const buf = await canvas.screenshot({ scale: 'css' });
      const [w, h, type] = [buf.readUInt32BE(16), buf.readUInt32BE(20), buf[25]];
      if (w !== 1280 || h !== 800 || type !== 2) throw new Error(`${file} is ${w}x${h}, colour type ${type}`);
      fs.writeFileSync(path.join(OUT, file), buf);
    }
    console.log(`wrote ${SHOTS.length} screenshots, 1280x800, 24-bit PNG`);
  } finally {
    if (ctx) await ctx.close().catch(() => undefined);
    anvil.kill();
    fs.rmSync(profile, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
