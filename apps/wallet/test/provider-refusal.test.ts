import assert from 'node:assert/strict';
import test from 'node:test';

type Handler = (message: unknown, sender: unknown, reply: (value: any) => void) => boolean;
let handler!: Handler;
let connect!: (port: unknown) => void;
let created: ((win: { id: number }) => void) | undefined;
const removed: number[] = [];
let approvalWindows = 0;
const extensionId = 'wallet-fixture';
const extensionUrl = `chrome-extension://${extensionId}/`;

// Use the callback API that both supported browsers expose.
(globalThis as any).chrome = {
  runtime: {
    id: extensionId,
    getURL: (path: string) => extensionUrl + path,
    onConnect: { addListener: (listener: typeof connect) => { connect = listener; } },
    onMessage: { addListener: (listener: Handler) => { handler = listener; } },
  },
  storage: { local: { get: (_key: unknown, reply: (value: object) => void) => reply({}) } },
  alarms: { onAlarm: { addListener: () => {} } },
  windows: {
    onRemoved: { addListener: () => {} },
    create: (_opts: unknown, callback: typeof created) => { approvalWindows++; created = callback; },
    remove: (id: number, done: () => void) => { removed.push(id); done(); },
  },
};
await import('../src/background-entry.js');

function openPort(sender: unknown, postMessage: (reply: unknown) => void) {
  let send!: (message: unknown) => void;
  let disconnect!: () => void;
  connect({
    name: 'radwallet-rpc', sender, postMessage,
    onMessage: { addListener: (listener: typeof send) => { send = listener; } },
    onDisconnect: { addListener: (listener: typeof disconnect) => { disconnect = listener; } },
  });
  return { send, disconnect };
}

function request(message: { type?: string; t?: string; method?: string; params?: unknown[] }, sender: unknown): Promise<any> {
  if (message.type === 'rpc-request') return new Promise((resolve) => openPort(sender, resolve).send(message));
  return new Promise((resolve) => handler(message, sender, resolve));
}
const site = { origin: 'https://dapp.example', url: 'https://dapp.example/' };
const wallet = { id: extensionId, url: extensionUrl + 'index.html' };

test('unsupported wallet RPC methods return 4200 without an approval window', async () => {
  for (const method of ['wallet_sendCalls', 'wallet_getCallsStatus']) {
    const response = await request({ type: 'rpc-request', method, params: [] }, site);
    assert.equal(response.code, 4200);
    assert.match(response.error, /not supported/);
  }
  assert.equal(approvalWindows, 0);
});

test('unknown internal session calls fail closed', async () => {
  const response = await request({ t: 'sess.unsupported' }, wallet);
  assert.match(response.error, /unknown session call/);
  assert.equal(response.result, undefined);
  assert.equal(approvalWindows, 0);
});

test('web pages cannot call the internal session API', async () => {
  const response = await request({ t: 'sess.status' }, site);
  assert.equal(response.error, 'session API is wallet-internal');
  assert.equal(response.accounts, undefined);
});

const FROM = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const TO = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

test('a request that is not exact EIP-1193 is refused with -32602 before any window opens', async () => {
  const before = approvalWindows;
  const bad: Array<[string, unknown[]]> = [
    ['eth_sendTransaction', [{ from: FROM, to: TO, value: ' 0x0' }]],
    ['eth_sendTransaction', [{ from: FROM, to: TO, value: '0x0 ' }]],
    ['eth_sendTransaction', [{ from: FROM, to: TO, value: '\n0' }]],
    ['eth_sendTransaction', [{ from: FROM, to: TO, value: '1000' }]],
    ['eth_sendTransaction', [{ from: FROM, to: TO, data: '0xabc' }]],
    ['eth_sendTransaction', [{ from: FROM, to: TO, data: '0xab', input: '0xcd' }]],
    ['eth_sendTransaction', [{ from: FROM, to: TO, chainId: '0x2105' }]],
    ['eth_sendTransaction', ['not an object']],
    ['personal_sign', ['0xabc', FROM]],
    ['personal_sign', ['0xZZ', FROM]],
    ['eth_signTypedData_v4', [FROM, JSON.stringify({ domain: { chainId: 8453 }, types: {}, primaryType: 'X', message: {} })]],
    ['eth_signTypedData_v4', [FROM, '{not json']],
  ];
  for (const [method, params] of bad) {
    const response = await request({ type: 'rpc-request', method, params }, site);
    assert.equal(response.code, -32602, `${method} ${JSON.stringify(params)} must be refused as invalid params`);
  }
  assert.equal(approvalWindows, before, 'no approval window opened for any of them');
});

test('a well-formed request from a site that is not connected is still refused as not connected', async () => {
  const before = approvalWindows;
  const response = await request({
    type: 'rpc-request', method: 'eth_sendTransaction', params: [{ from: FROM, to: TO, value: '0x0' }],
  }, site);
  assert.equal(response.code, 4100);
  assert.equal(approvalWindows, before);
});

test('a port owns at most one prompt and leaving the page removes it even during creation', async () => {
  const request = { type: 'rpc-request', method: 'eth_requestAccounts', params: [] };
  const replies: unknown[] = [];
  for (const [id, leaveEarly] of [[11, true], [12, false]] as const) {
    const before = approvalWindows;
    const port = openPort(site, reply => replies.push(reply));
    port.send(request);
    port.send({ type: 'waiting' });
    port.send(request);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(approvalWindows, before + 1);
    if (leaveEarly) port.disconnect();
    created!({ id });
    if (!leaveEarly) port.disconnect();
  }
  assert.deepEqual(removed, [11, 12]);
  assert.deepEqual(replies, []);
});
