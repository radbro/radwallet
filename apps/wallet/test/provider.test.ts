import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function provider() {
  const page = new EventTarget() as EventTarget & {
    ethereum: { request(args: { method: string }): Promise<unknown> };
    postMessage(data: unknown): void;
  };
  page.postMessage = (data) => page.dispatchEvent(Object.assign(new Event('message'), { source: page, data }));
  runInNewContext(readFileSync(new URL('../../extension/static/inpage.js', import.meta.url), 'utf8'),
    { window: page, CustomEvent, btoa, crypto });
  return (method: string, reply: object) => {
    const result = page.ethereum.request({ method });
    page.postMessage({ target: 'radwallet-inpage', id: 1, ...reply });
    return result;
  };
}

test('eth_sendTransaction rejects a missing or malformed hash', async () => {
  for (const result of [undefined, null, '', '0x1234', {}, '0x' + 'z'.repeat(64)]) {
    await assert.rejects(provider()('eth_sendTransaction', { result }), { code: -32603 });
  }
});

test('the provider preserves hashes, explicit refusals and legitimate null replies', async () => {
  const hash = '0x' + 'ab'.repeat(32);
  assert.equal(await provider()('eth_sendTransaction', { result: hash }), hash);
  await assert.rejects(provider()('eth_sendTransaction', { error: 'refused', code: 4001 }), { code: 4001 });
  assert.equal(await provider()('wallet_switchEthereumChain', { result: null }), null);
});

test('a disconnected port rejects once, stops waiting and never resends the request', () => {
  const page = new EventTarget();
  const sent: string[] = [];
  const replies: Array<{ code: number; id: number }> = [];
  let tick: () => void;
  let disconnect: () => void;
  let reply: (message: object) => void;
  let stopped = false;
  const port = {
    onMessage: { addListener(cb: typeof reply) { reply = cb; } },
    onDisconnect: { addListener(cb: typeof disconnect) { disconnect = cb; } },
    postMessage(message: { type: string }) { sent.push(message.type); },
    disconnect() {},
  };
  const runtime = { connect: () => port, getURL: () => '', onMessage: { addListener() {} } };
  runInNewContext(readFileSync(new URL('../../extension/static/content.js', import.meta.url), 'utf8'), {
    window: Object.assign(page, { postMessage: (value: typeof replies[number]) => replies.push(value) }),
    document: { createElement: () => ({}), head: { appendChild() {} } },
    chrome: { runtime },
    setInterval(cb: typeof tick) { tick = cb; return 1; },
    clearInterval() { stopped = true; },
  });
  page.dispatchEvent(Object.assign(new Event('message'), {
    source: page, data: { target: 'radwallet-content', method: 'eth_sendTransaction', id: 7 },
  }));
  tick!();
  tick!();
  disconnect!();
  reply!({ result: '0x' + 'ab'.repeat(32) });
  assert.equal(stopped, true);
  assert.deepEqual(sent, ['rpc-request', 'waiting', 'waiting']);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 7);
  assert.equal(replies[0].code, 4900);
});
