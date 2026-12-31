import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoted, visible } from '../src/visible.js';

// one of each kind that draws as nothing or reorders the text around it
const HIDDEN = [
  0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x180b, 0x180e, 0x200b, 0x200d, 0x200f,
  0x2028, 0x2029, 0x202e, 0x2060, 0x2066, 0x2800, 0x3164, 0xfe00, 0xfeff, 0xffa0, 0x7f, 0x9f,
  0x1d159, 0x13441, 0xe0001, 0xe0041, 0xe007f, 0xe0100,
];
const ascii = /^[\x20-\x7e]*$/;

test('a quoted name leaves no invisible or blank character in it', () => {
  for (const code of [...HIDDEN, 0x00a0, 0x2003, 0x3000, 0xfe0f]) {
    const c = String.fromCodePoint(code);
    const out = quoted(`USD${c}C`);
    assert.match(out, ascii, code.toString(16));
    assert.notEqual(out, quoted('USDC'));
    assert.ok(out.includes(code.toString(16)), out);
  }
});

test('a quoted name keeps ordinary text, and an escape in it cannot pass for a real one', () => {
  assert.equal(quoted('Rad Bro №1 日本'), '"Rad Bro №1 日本"');
  assert.equal(quoted('a\u200bb'), '"a\\u200bb"');
  assert.equal(quoted('a\\u200bb'), '"a\\\\u200bb"');
});

test('a message shows hidden characters and keeps its line breaks and emoji', () => {
  for (const code of HIDDEN) assert.match(visible(`a${String.fromCodePoint(code)}b`), /^a<U\+[0-9A-F]{4,6}>b$/);
  assert.equal(visible('one\r\n\ttwo \u2764\uFE0F'), 'one\r\n\ttwo \u2764\uFE0F');
});
