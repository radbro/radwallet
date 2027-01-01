import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  erc20Abi,
  type Hex,
} from 'viem';
import {
  CHAINS,
  SCAN_CHAIN_IDS,
  type PortfolioHolding,
  type WalletAccount,
} from '@radwallet/core';
import {
  accounts,
  allWalletsEth,
  assetEth,
  balances,
  customTokens,
  markPortfolioStale,
  poolsAll,
  portfolioErrors,
  portfolioEth,
  portfolioHoldings,
  portfolioMembers,
  portfolioWallets,
  portfolioStale,
  portfolioUpdatedAt,
  usdRate,
  valuingWallets,
  valueAllWallets,
  walletValueProgress,
  walletValues,
} from '../src/state.ts';
import {
  cleanPortfolioSettings, deletePortfolio, hydratePortfolioSettings, portfolioFilters,
  portfolioSettings, removeWallets, savePortfolio, saveWatch, selectPortfolio, setFilters, updateSelection,
} from '../src/portfolio-settings.js';
import { kv } from '../src/storage.js';

const ADDRESS = '0x00000000000000000000000000000000000000a1' as const;
const TOKEN = '0x00000000000000000000000000000000000000b0' as const;
const ONE_ETH = 1_000_000_000_000_000_000n;
const multicall3Abi = [{
  type: 'function',
  name: 'aggregate3',
  stateMutability: 'payable',
  inputs: [{
    name: 'calls',
    type: 'tuple[]',
    components: [
      { name: 'target', type: 'address' },
      { name: 'allowFailure', type: 'bool' },
      { name: 'callData', type: 'bytes' },
    ],
  }],
  outputs: [{
    name: 'returnData',
    type: 'tuple[]',
    components: [
      { name: 'success', type: 'bool' },
      { name: 'returnData', type: 'bytes' },
    ],
  }],
}] as const;

type RpcRequest = {
  id?: number | string | null;
  method: string;
  params?: unknown[];
};

function account(): WalletAccount {
  return {
    index: 0,
    address: ADDRESS,
    label: 'wallet 1',
    named: false,
    kind: 'hd',
    groupId: 'seed-1',
    groupLabel: 'seed #1',
    hdIndex: 0,
    labels: [],
  };
}

function oldHolding(): PortfolioHolding {
  return {
    symbol: 'ETH',
    name: 'Ether',
    amount: '7',
    raw: 7n * ONE_ETH,
    decimals: 18,
    chainId: 1,
    walletAddress: ADDRESS,
    walletLabel: 'wallet 1',
    groupId: 'seed-1',
    groupLabel: 'seed #1',
    ethValue: 7,
  };
}

function hexQuantity(value: bigint): Hex {
  return `0x${value.toString(16)}` as Hex;
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function timeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function slowPricingRpc(): Promise<{
  url: string;
  pricingRequested: Promise<void>;
  releasePricing(): void;
  close(): Promise<void>;
}> {
  const pricingRequested = deferred();
  const pricingReleased = deferred();
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      void (async () => {
        const request = JSON.parse(body) as RpcRequest | RpcRequest[];
        const payload = Array.isArray(request)
          ? await Promise.all(request.map((item) => answerRpc(item, pricingRequested, pricingReleased.promise)))
          : await answerRpc(request, pricingRequested, pricingReleased.promise);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      })().catch((error) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: (error as Error).message }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    pricingRequested: pricingRequested.promise,
    releasePricing: () => pricingReleased.resolve(),
    close: () => closeServer(server),
  };
}

async function answerRpc(
  request: RpcRequest,
  pricingRequested: ReturnType<typeof deferred>,
  pricingReleased: Promise<void>,
): Promise<{ jsonrpc: '2.0'; id: RpcRequest['id']; result: unknown }> {
  if (request.method === 'eth_chainId') return rpcResult(request, '0x1');
  if (request.method === 'net_version') return rpcResult(request, '1');
  if (request.method === 'eth_getBalance') return rpcResult(request, hexQuantity(ONE_ETH));
  if (request.method === 'eth_call') {
    const call = request.params?.[0] as { data?: Hex } | undefined;
    return rpcResult(request, await answerMulticall(call?.data ?? '0x', pricingRequested, pricingReleased));
  }
  return rpcResult(request, '0x');
}

function rpcResult(request: RpcRequest, result: unknown): { jsonrpc: '2.0'; id: RpcRequest['id']; result: unknown } {
  return { jsonrpc: '2.0', id: request.id ?? null, result };
}

async function answerMulticall(
  data: Hex,
  pricingRequested: ReturnType<typeof deferred>,
  pricingReleased: Promise<void>,
): Promise<Hex> {
  const decoded = decodeFunctionData({ abi: multicall3Abi, data });
  const calls = decoded.args[0] as readonly { target: Hex; callData: Hex }[];
  const isPricing = calls.some((call) => !call.callData.startsWith('0x70a08231'));
  if (isPricing) {
    pricingRequested.resolve();
    await pricingReleased;
  }
  const rows = calls.map((call) => ({
    success: true,
    returnData: isPricing
      ? encodeAbiParameters(
        [
          { type: 'uint256' },
          { type: 'uint160' },
          { type: 'uint32' },
          { type: 'uint256' },
        ],
        [1_000_000_000_000_000n, 0n, 0, 0n],
      )
      : encodeFunctionResult({
        abi: erc20Abi,
        functionName: 'balanceOf',
        result: call.target.toLowerCase() === TOKEN.toLowerCase() ? ONE_ETH : 0n,
      }),
  }));
  return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: rows });
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function resetPortfolioState(): void {
  accounts.value = [];
  customTokens.value = {};
  poolsAll.value = {};
  portfolioHoldings.value = [];
  portfolioUpdatedAt.value = null;
  portfolioErrors.value = {};
  portfolioStale.value = true;
  walletValues.value = {};
  balances.value = [];
  assetEth.value = {};
  portfolioEth.value = null;
  usdRate.value = null;
  walletValueProgress.value = null;
  valuingWallets.value = false;
}

test('portfolio state: stale mark during pricing discards that pass, then a fresh pass publishes', async () => {
  const rpc = await slowPricingRpc();
  const prior = oldHolding();
  resetPortfolioState();
  try {
    accounts.value = [account()];
    poolsAll.value = Object.fromEntries(SCAN_CHAIN_IDS.map((id) => [
      id,
      { endpoints: [rpc.url], epoch: 0 },
    ]));
    customTokens.value = {
      1: [{
        chainId: 1,
        address: TOKEN,
        symbol: 'MOCK',
        name: 'Mock Token',
        decimals: 18,
      }],
    };
    portfolioHoldings.value = [prior];
    portfolioUpdatedAt.value = 123;
    portfolioStale.value = false;
    walletValues.value = { [ADDRESS]: 7 };
    balances.value = [prior];
    assetEth.value = { '1:native': 7 };
    portfolioEth.value = 7;
    usdRate.value = 2000;

    const published: unknown[] = [];
    const stopWatching = portfolioHoldings.subscribe((holdings) => {
      if (holdings.length > 0 && holdings[0] !== prior) published.push(holdings);
    });
    const run = valueAllWallets();
    await timeout(rpc.pricingRequested, 2_000, 'pricing multicall was not requested');
    assert.equal(valuingWallets.value, true);
    assert.equal(walletValueProgress.value, 'PRICING');

    markPortfolioStale();
    rpc.releasePricing();
    await timeout(run, 2_000, 'valueAllWallets did not finish after pricing released');
    stopWatching();

    // the stale pass published nothing; the retry is the only publication
    assert.equal(published.length, 1);
    assert.equal(valuingWallets.value, false);
    assert.equal(walletValueProgress.value, null);
    assert.equal(portfolioStale.value, false);
    assert.notEqual(portfolioUpdatedAt.value, 123);
    assert(!portfolioHoldings.value.includes(prior));
    assert.equal(portfolioHoldings.value.find((h) => h.symbol === 'ETH')?.raw, ONE_ETH);
    assert.notEqual(walletValues.value[ADDRESS], 7);
    assert.deepEqual(portfolioErrors.value, {});
  } finally {
    rpc.releasePricing();
    await rpc.close();
    resetPortfolioState();
    poolsAll.value = Object.fromEntries(SCAN_CHAIN_IDS.map((id) => [
      id,
      { endpoints: [...CHAINS[id].defaultEndpoints], epoch: 0 },
    ]));
  }
});

const PUBLIC_KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const WATCH = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';

test('saved portfolios isolate filters and membership, survive reload and remove watches everywhere', async (t) => {
  let stored = JSON.stringify({ currency: 'eth', excludedChains: [1] });
  t.mock.method(kv, 'get', async () => stored);
  t.mock.method(kv, 'set', async (_key: string, value: string) => { stored = value; });
  accounts.value = [account()];
  t.after(() => {
    portfolioSettings.value = cleanPortfolioSettings(null);
    accounts.value = [];
  });
  await hydratePortfolioSettings();
  await saveWatch(PUBLIC_KEY, 'Treasury', accounts.value, false, '');
  assert.ok(!stored.includes(PUBLIC_KEY));
  assert.equal(portfolioSettings.value.currency, 'eth');
  assert.deepEqual(portfolioFilters.value.excludedChains, [1]);
  await assert.rejects(saveWatch(WATCH.toLowerCase(), '', accounts.value, false, ''), /already tracked/);
  await assert.rejects(saveWatch(ADDRESS, '', accounts.value, false, ''), /already tracked/);
  await savePortfolio('', 'Shared', [WATCH, ADDRESS, WATCH.toLowerCase()]);
  await setFilters({ excludedWallets: [ADDRESS] });
  await savePortfolio('', 'Public', [WATCH]);
  await assert.rejects(savePortfolio('', ' shared ', []), /different/);
  await assert.rejects(savePortfolio('', '   ', []), /name/);
  await savePortfolio('Public', 'Treasury', [WATCH]);
  portfolioSettings.value = cleanPortfolioSettings(null);
  await hydratePortfolioSettings();
  assert.equal(portfolioSettings.value.selected, 'Treasury');
  assert.deepEqual(portfolioMembers.value.map((a) => a.address), [WATCH]);
  assert.deepEqual(portfolioFilters.value.excludedWallets, []);
  assert.deepEqual(portfolioFilters.value.excludedChains, []);
  assert.equal('index' in portfolioMembers.value[0], false);
  await selectPortfolio('Shared');
  assert.deepEqual(portfolioFilters.value.excludedWallets, [ADDRESS]);
  assert.deepEqual(portfolioMembers.value.map((a) => a.address), [ADDRESS, WATCH]);
  await removeWallets([WATCH], accounts.value);
  assert.deepEqual(portfolioSettings.value.portfolios.map((p) => p.members), [[ADDRESS], []]);
  await selectPortfolio('Treasury');
  assert.deepEqual(portfolioMembers.value, []);
  await deletePortfolio('Treasury');
  assert.equal(portfolioSettings.value.selected, '');
  assert.deepEqual(portfolioFilters.value.excludedChains, [1]);
  assert.equal(portfolioSettings.value.portfolios.length, 1);
});

test('watch-only RPC results never enter vault totals or HOME, even when membership changes during pricing', async () => {
  const rpc = await slowPricingRpc();
  resetPortfolioState();
  try {
    accounts.value = [account()];
    const configure = (address: string) => {
      portfolioSettings.value = cleanPortfolioSettings({
        selected: 'Watch', portfolios: [{ name: 'Watch', members: [address] }],
        watches: [{ address: WATCH, label: 'Treasury' }, { address: ADDRESS, label: 'Duplicate' }],
      });
    };
    configure(ADDRESS);
    assert.equal(portfolioWallets.value.length, 2);
    assert.equal(portfolioWallets.value[0].label, 'wallet 1');
    poolsAll.value = Object.fromEntries(SCAN_CHAIN_IDS.map((id) => [id, { endpoints: [rpc.url], epoch: 0 }]));
    customTokens.value = { 1: [{ chainId: 1, address: TOKEN, symbol: 'MOCK', name: 'Token', decimals: 18 }] };
    usdRate.value = 2000;
    walletValues.value = { [ADDRESS]: 7 };
    portfolioEth.value = 7;
    const run = valueAllWallets('portfolio');
    await timeout(rpc.pricingRequested, 2000, 'no pricing call');
    configure(WATCH);
    rpc.releasePricing();
    await timeout(run, 3000, 'watch scan did not finish');
    assert.ok(portfolioHoldings.value.length);
    assert.ok(portfolioHoldings.value.every((h) => h.walletAddress === WATCH && h.groupLabel === 'Watch only'));
    assert.deepEqual(walletValues.value, { [ADDRESS]: 7 });
    assert.equal(allWalletsEth.value, 7);
    assert.equal(portfolioEth.value, 7);
    assert.deepEqual(balances.value, []);
    await valueAllWallets();
    assert.ok(portfolioHoldings.value.every((h) => h.walletAddress === ADDRESS));
  } finally {
    rpc.releasePricing();
    await rpc.close();
    portfolioSettings.value = cleanPortfolioSettings(null);
    resetPortfolioState();
  }
});

test('filtered selections merge with newer hidden rows in the saved portfolio', async (t) => {
  let stored = JSON.stringify({ excludedChains: [1] });
  t.mock.method(kv, 'get', async () => stored);
  t.mock.method(kv, 'set', async (_key: string, value: string) => { stored = value; });
  t.after(() => { portfolioSettings.value = cleanPortfolioSettings(null); });
  await hydratePortfolioSettings();
  await savePortfolio('', 'Shared', [ADDRESS, WATCH]);
  // A second window excluded Ethereum and a wallet after this sheet opened.
  const newer = JSON.parse(stored);
  newer.portfolios[0].excludedChains = [1];
  newer.portfolios[0].excludedWallets = [WATCH.toLowerCase()];
  stored = JSON.stringify(newer);
  await setFilters((p) => ({
    excludedChains: updateSelection(p.excludedChains, [8453], true),
    excludedWallets: updateSelection(p.excludedWallets, [ADDRESS], false),
  }));
  assert.deepEqual(portfolioFilters.value.excludedChains, [1, 8453]);
  assert.deepEqual(portfolioFilters.value.excludedWallets, [WATCH.toLowerCase()]);
  await selectPortfolio('');
  assert.deepEqual(portfolioFilters.value.excludedChains, [1]);
  assert.deepEqual(portfolioFilters.value.excludedWallets, []);
});
