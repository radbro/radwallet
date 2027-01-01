import assert from 'node:assert/strict';
import test from 'node:test';
import { accounts, chainErrors, lock, nftError, say, sayError, screen, sweepErrors, toast } from '../src/state.js';
import { session } from '../src/session.js';
import { currentIssues, logCounts, recentMessages, recordEvent } from '../src/wallet-log-data.js';

const privateText = 'https://example.invalid/key?token=private 0x' + 'ab'.repeat(20);

test('the latest scan replaces active issues, with only HTTP and RPC codes exposed', () => {
  const failures = [
    { chainId: 1, name: 'Ethereum', error: privateText + ': HTTP 429 · host: RPC error -32600' },
    { chainId: 77, name: privateText, error: privateText },
  ];
  const scan = () => currentIssues(failures, [{ id: 77 }], privateText);
  assert.deepEqual(logCounts(scan()), { log: 0, warn: 1, error: 2 });
  assert.deepEqual(logCounts(scan()), { log: 0, warn: 1, error: 2 });
  assert.match(scan()[0].text, /Ethereum.*HTTP 429, RPC error -32600/);
  assert.match(scan()[1].text, /Chain 77/);
  assert.doesNotMatch(JSON.stringify(scan()), /https|example|private|0x/);
  assert.deepEqual(logCounts(currentIssues([], [], null)), { log: 0, warn: 0, error: 0 });
});

test('the bounded log coalesces duplicate notices, but counts each settled transaction', () => {
  recentMessages.value = [];
  for (let i = 0; i < 30; i++) recordEvent('confirmed');
  recordEvent('failed');
  recordEvent('failed');
  recordEvent('oneNode');
  recordEvent('oneNode');
  assert.deepEqual(logCounts(recentMessages.value), { log: 27, warn: 1, error: 2 });
  assert.equal(recentMessages.value[0].level, 'warn');
});

test('only safe summaries enter the log and manual or automatic lock clears it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const end of [lock, () => session.onAutoLock?.()]) {
    recentMessages.value = [];
    accounts.value = [{
      index: 0, address: '0x00000000000000000000000000000000000000a1', label: 'wallet 1',
      named: false, kind: 'hd', groupId: 'seed-1', groupLabel: 'seed #1', hdIndex: 0, labels: [],
    }];
    screen.value = 'home';
    sweepErrors.value = { 1: privateText };
    nftError.value = privateText;
    say('address copied', 'copied');
    say(privateText);
    sayError(new Error(privateText));
    assert.equal(toast.value, privateText, 'the immediate toast still works');
    assert.deepEqual(logCounts(recentMessages.value), { log: 1, warn: 0, error: 1 });
    assert.doesNotMatch(JSON.stringify(recentMessages.value), /https|example|private|0x/);
    end();
    sayError('late response');
    assert.equal(recentMessages.value.length, 0);
    assert.equal(chainErrors.value.length, 0);
    assert.equal(nftError.value, null);
  }
});
