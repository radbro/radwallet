import assert from 'node:assert/strict';
import { test } from 'node:test';
import { portraitArtwork } from '../src/media.js';

test('portrait requests require an active preview and a public media URL', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('Unexpected request.');
  });
  const active = new AbortController().signal;
  assert.equal(await portraitArtwork('https://example.com/', 'image', { allowed: false }, active), null);
  assert.equal(await portraitArtwork('https://example.com/', 'image', { allowed: true }, AbortSignal.abort()), null);
  assert.equal(await portraitArtwork('https://example.com/', 'image', { allowed: true, gatewayOnly: true }, active), null);
  for (const url of [
    'javascript:alert(1)', 'http://example.com/', 'https://user:pass@example.com/',
    'https://localhost/', 'https://printer.local/', 'https://[::1]/', 'https://127.0.0.1/',
    'https://example.com:8443/', 'file:///tmp/test',
  ]) {
    await assert.rejects(portraitArtwork(url, 'image', { allowed: true }, active));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('portrait metadata supports embedded images and rejects local targets on the second hop', async () => {
  const load = (image: string) => portraitArtwork(
    'data:application/json;base64,' + btoa(JSON.stringify({ image })),
    'metadata', { allowed: true }, new AbortController().signal,
  );
  const art = await load('data:image/png;base64,AQID');
  assert.equal(art?.type, 'image/png');
  assert.equal(art?.size, 3);
  await assert.rejects(load('https://127.0.0.1/image.png'), /public HTTPS/);
});

test('portrait downloads do not redirect or send credentials and have a byte limit', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(1024 * 1024 + 1)));
  await assert.rejects(portraitArtwork('ipfs://sample/metadata', 'metadata', { allowed: true },
    new AbortController().signal), /too large/);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://ipfs.io/ipfs/sample/metadata');
  assert.equal(options?.credentials, 'omit');
  assert.equal(options?.referrerPolicy, 'no-referrer');
  assert.equal(options?.redirect, 'error');
});
