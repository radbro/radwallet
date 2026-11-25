import { test } from 'node:test';
import assert from 'node:assert/strict';
import { english, generateMnemonic } from 'viem/accounts';
import {
  newMnemonic, validateMnemonic, normalizeMnemonic, newSecret, addSeedGroup, listAccounts,
  deriveAccount,
} from '../src/keyring.js';

// viem's mnemonicToAccount derives an address from ANY string, so a wallet that
// only asks "does viem throw" opens a different, empty wallet for a mistyped
// phrase. These tests pin the real BIP-39 rule: count, wordlist, checksum.

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const ABANDON_ADDR0 = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const OTHER_MNEMONIC = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const OTHER_ADDR0 = '0x58A57ed9d8d624cBD12e2C467D34787555bB1b25';

const repeat = (word: string, n: number) => Array(n).fill(word).join(' ');

test('mnemonic: the standard vectors are valid', () => {
  assert.equal(validateMnemonic(ABANDON), true);
  assert.equal(validateMnemonic(TEST_MNEMONIC), true);
  assert.equal(validateMnemonic(OTHER_MNEMONIC), true);
  assert.equal(deriveAccount(ABANDON, 0).address, ABANDON_ADDR0);
});

test('mnemonic: generated phrases of every BIP-39 length validate', () => {
  assert.equal(newMnemonic().split(' ').length, 12);
  assert.equal(validateMnemonic(newMnemonic()), true);
  for (const [strength, words] of [[128, 12], [160, 15], [192, 18], [224, 21], [256, 24]] as const) {
    const m = generateMnemonic(english, strength);
    assert.equal(m.split(' ').length, words);
    assert.equal(validateMnemonic(m), true, `${words} words`);
  }
});

test('mnemonic: a repeated word and a bad checksum are refused', () => {
  assert.equal(validateMnemonic(repeat('test', 12)), false);
  assert.equal(validateMnemonic(repeat('abandon', 12)), false);
  // eleven valid words and a valid twelfth word that does not match the checksum
  assert.equal(validateMnemonic(`${repeat('abandon', 11)} ability`), false);
  // the standard vector with its first word swapped for another list word
  assert.equal(validateMnemonic(ABANDON.replace('abandon', 'ability')), false);
});

test('mnemonic: one wrong word is caught by the checksum, not waved through', () => {
  let invalid = 0;
  const trials = 200;
  for (let t = 0; t < trials; t++) {
    const phrase = newMnemonic().split(' ');
    const at = Math.floor(Math.random() * phrase.length);
    let swap = phrase[at];
    while (swap === phrase[at]) swap = english[Math.floor(Math.random() * english.length)];
    phrase[at] = swap;
    if (!validateMnemonic(phrase.join(' '))) invalid++;
  }
  // a wrong word still passes the checksum 1 time in 16 for 12 words, so not every
  // trial can fail. The old validator accepted all 200.
  assert.ok(invalid > 0, `no swapped phrase was refused in ${trials} trials`);
  assert.ok(invalid > trials / 2, `only ${invalid} of ${trials} swapped phrases were refused`);
});

test('mnemonic: words outside the English list are refused', () => {
  assert.equal(validateMnemonic(repeat('zzzz', 12)), false);
  assert.equal(validateMnemonic(ABANDON.replace('about', 'zzzz')), false);
  assert.equal(validateMnemonic(ABANDON.replace('abandon', 'radbro')), false);
  assert.equal(validateMnemonic(''), false);
  assert.equal(validateMnemonic('   '), false);
});

test('mnemonic: only 12, 15, 18, 21 and 24 words are accepted', () => {
  for (const n of [1, 6, 11, 13, 25]) {
    assert.equal(validateMnemonic(repeat('abandon', n)), false, `${n} words`);
  }
  // a phrase with the right words and one dropped is refused as well
  assert.equal(validateMnemonic(ABANDON.split(' ').slice(1).join(' ')), false);
});

test('mnemonic: case, edge space, double spaces, tabs and newlines all normalize to one string', () => {
  const nbsp = '\u00a0';
  const variants = [
    ABANDON,
    ABANDON.toUpperCase(),
    `   ${ABANDON}   `,
    ABANDON.replace(/ /g, '  '),
    ABANDON.replace(/ /g, '\t'),
    ABANDON.replace(/ /g, '\n'),
    ABANDON.replace(/ /g, '\r\n'),
    ABANDON.replace(/ /g, nbsp),
    `\n${ABANDON.split(' ').map((w, i) => (i % 2 ? w.toUpperCase() : w)).join(' \t ')}\n`,
  ];
  for (const v of variants) {
    assert.equal(normalizeMnemonic(v), ABANDON, JSON.stringify(v));
    assert.equal(validateMnemonic(v), true, JSON.stringify(v));
  }
});

test('mnemonic: addSeedGroup refuses a bad checksum and stores the normalized phrase', () => {
  const s = newSecret(TEST_MNEMONIC);
  assert.throws(() => addSeedGroup(s, `${repeat('abandon', 11)} ability`), /valid seed phrase/);
  assert.throws(() => addSeedGroup(s, repeat('test', 12)), /valid seed phrase/);
  assert.throws(() => addSeedGroup(s, `${repeat('abandon', 11)}`), /valid seed phrase/);

  const messy = `  ${OTHER_MNEMONIC.toUpperCase().replace(/ /g, '\n')}\n`;
  const tidy = addSeedGroup(s, OTHER_MNEMONIC);
  const pasted = addSeedGroup(s, messy);

  // what is stored is the single-spaced string, and so is what the address comes from
  assert.equal(pasted.seeds[1].mnemonic, OTHER_MNEMONIC);
  assert.deepEqual(pasted.seeds[1], tidy.seeds[1]);
  const first = listAccounts(pasted)[1].address;
  assert.equal(first, listAccounts(tidy)[1].address);
  assert.equal(first, OTHER_ADDR0);

  // the same phrase written another way is still the same phrase
  assert.throws(() => addSeedGroup(pasted, OTHER_MNEMONIC), /already/);
  assert.throws(() => addSeedGroup(tidy, messy), /already/);
});
