import test from 'node:test';
import assert from 'node:assert/strict';
import { torHosts, torPac } from '../src/tor.js';

const route = (pac: string, url: string): string =>
  new Function(`${pac}; return FindProxyForURL(${JSON.stringify(url)}, new URL(${JSON.stringify(url)}).hostname);`)() as string;

test('the Tor rule names every node given to it and every optional service', () => {
  const hosts = torHosts(['https://my.node.example:8443/key', 'https://eth.drpc.org', 'not a url']);
  for (const h of ['my.node.example:8443', 'eth.drpc.org', 'ipfs.io', 'aggregator-api.kyberswap.com',
    'api.coingecko.com', 'deep-index.moralis.io', 'eth.blockscout.com', 'eth-mainnet.g.alchemy.com']) {
    assert.ok(hosts.includes(h), h);
  }
});

test('the Tor rule matches whole hosts only', () => {
  const pac = torPac(['my.node.example:8443', 'eth.drpc.org']);
  assert.equal(route(pac, 'https://my.node.example:8443/key'), 'SOCKS5 127.0.0.1:9050');
  assert.equal(route(pac, 'https://eth.drpc.org/'), 'SOCKS5 127.0.0.1:9050');
  assert.equal(route(pac, 'https://eth.drpc.org.evil.example/'), 'DIRECT');
  assert.equal(route(pac, 'https://other.example/'), 'DIRECT');
});
