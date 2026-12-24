import assert from 'node:assert/strict';
import test from 'node:test';
import { safeExternalUrl } from '@radwallet/core';

test('safeExternalUrl accepts public https and ipfs URLs', () => {
  assert.equal(safeExternalUrl('https://example.com/meta/1.json'), 'https://example.com/meta/1.json');
  assert.equal(safeExternalUrl('https://example.com'), 'https://example.com/');
  assert.equal(safeExternalUrl('https://ipfs.io/ipfs/QmeSjSinHpPnmXmspMjwiXyN6zS4E9zccariGR3jxcaWtq/1'),
    'https://ipfs.io/ipfs/QmeSjSinHpPnmXmspMjwiXyN6zS4E9zccariGR3jxcaWtq/1');
  // a CID is case-sensitive: the returned string must keep it
  assert.equal(safeExternalUrl('ipfs://QmeSjSinHpPnmXmspMjwiXyN6zS4E9zccariGR3jxcaWtq/1'),
    'ipfs://QmeSjSinHpPnmXmspMjwiXyN6zS4E9zccariGR3jxcaWtq/1');
  assert.equal(safeExternalUrl('https://8.8.8.8/x'), 'https://8.8.8.8/x');
  assert.equal(safeExternalUrl('https://[2606:4700:4700::1111]/x'), 'https://[2606:4700:4700::1111]/x');
});

test('safeExternalUrl accepts an uppercase scheme and returns the normalised form', () => {
  assert.equal(safeExternalUrl('HTTPS://example.com'), 'https://example.com/');
  assert.equal(safeExternalUrl('HTTPS://EXAMPLE.com/Path'), 'https://example.com/Path');
  assert.equal(safeExternalUrl('IPFS://QmeSjSinHpPnmXmspMjwiXyN6zS4E9zccariGR3jxcaWtq/1'),
    'ipfs://QmeSjSinHpPnmXmspMjwiXyN6zS4E9zccariGR3jxcaWtq/1');
});

test('safeExternalUrl refuses http and every other scheme', () => {
  for (const uri of [
    'http://example.com/x',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'intent://scan/#Intent;scheme=zxing;end',
    'blob:https://example.com/3b5d1f5e-0000-4000-8000-000000000000',
    'capacitor://localhost/index.html',
    'ftp://example.com/x',
    'ws://example.com/x',
    'ipfs-gateway://example.com/x',
  ]) {
    assert.equal(safeExternalUrl(uri), null, uri);
  }
});

test('safeExternalUrl refuses the Capacitor HTTP interceptor path at the app origin (BUILD-01)', () => {
  assert.equal(
    safeExternalUrl('https://localhost/_capacitor_http_interceptor_?u=https://evil.example/x'),
    null,
  );
  assert.equal(
    safeExternalUrl('https://localhost:443/_capacitor_http_interceptor_?u=https://evil.example/x'),
    null,
  );
  assert.equal(
    safeExternalUrl('https://LOCALHOST/_capacitor_http_interceptor_?u=https://evil.example/x'),
    null,
  );
});

test('safeExternalUrl refuses localhost, its subdomains and local or private IP literals', () => {
  for (const uri of [
    'https://localhost/x',
    'https://localhost./x',
    'https://foo.localhost/x',
    'https://a.b.localhost/x',
    'https://127.0.0.1/x',
    'https://127.1.2.3/x',
    'https://[::1]/x',
    'https://[::]/x',
    'https://0.0.0.0/x',
    'https://10.0.0.5/x',
    'https://10.0.2.2/x',
    'https://192.168.1.1/x',
    'https://172.16.0.1/x',
    'https://172.31.255.255/x',
    'https://169.254.1.1/x',
    'https://100.64.0.1/x',
    'https://[fe80::1]/x',
    'https://[fd00::1]/x',
    'https://[fc00::1]/x',
    'https://[::ffff:127.0.0.1]/x',
    'https://[::ffff:10.0.0.5]/x',
    'https://[64:ff9b::192.168.1.1]/x',
    'ipfs://localhost/x',
    'ipfs://127.0.0.1/x',
    'ipfs://[::1]/x',
  ]) {
    assert.equal(safeExternalUrl(uri), null, uri);
  }
});

test('safeExternalUrl refuses an IPv4 address written in another base or as one number', () => {
  // URL rewrites these to 127.0.0.1 before the host is looked at
  for (const uri of ['https://0x7f.1/x', 'https://2130706433/x', 'https://017700000001/x', 'https://127.1/x']) {
    assert.equal(safeExternalUrl(uri), null, uri);
  }
});

test('safeExternalUrl keeps addresses next to the private ranges', () => {
  for (const uri of [
    'https://172.15.255.255/x',
    'https://172.32.0.1/x',
    'https://100.63.255.255/x',
    'https://100.128.0.1/x',
    'https://169.255.0.1/x',
    'https://192.169.0.1/x',
    'https://11.0.0.1/x',
    'https://localhost.example.com/x',
    'https://notlocalhost.example/x',
  ]) {
    assert.equal(safeExternalUrl(uri), uri, uri);
  }
});

test('safeExternalUrl refuses a URL that carries a username or a password', () => {
  assert.equal(safeExternalUrl('https://user:pass@example.com/x'), null);
  assert.equal(safeExternalUrl('https://user@example.com/x'), null);
  assert.equal(safeExternalUrl('https://:pass@example.com/x'), null);
  // the classic disguise: the real host is after the @
  assert.equal(safeExternalUrl('https://example.com@localhost/x'), null);
  assert.equal(safeExternalUrl('ipfs://user:pass@QmeSjSinHpPnmXmspMjwiXyN6zS4E9zccariGR3jxcaWtq/1'), null);
});

test('safeExternalUrl returns null for empty and garbage strings', () => {
  for (const uri of ['', ' ', 'not a url', '://', 'https://', 'https:', '////', 'example.com/x', '\u0000']) {
    assert.equal(safeExternalUrl(uri), null, JSON.stringify(uri));
  }
});

test('safeExternalUrl refuses names that only a local network answers', () => {
  for (const bad of ['https://router/', 'https://nas.local/', 'https://x.home.arpa/', 'https://[2002:7f00:1::]/', 'https://[2001:0:1::]/',
    'https://192.0.0.1/', 'https://198.18.0.1/', 'https://[64:ff9b:1::7f00:1]/']) {
    assert.equal(safeExternalUrl(bad), null, bad);
  }
  assert.ok(safeExternalUrl('https://local.example/'));
  assert.ok(safeExternalUrl('https://[2001:4860::8888]/'));
});
