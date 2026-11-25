import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { STAMP_PLACEHOLDER, computeBuildStamp, stampServiceWorker } from '../sw-stamp.js';

const SW_SOURCE = readFileSync(fileURLToPath(new URL('../public/sw.js', import.meta.url)), 'utf8');
const FILES = ['index.html', 'assets/index-AAAA1111.js', 'assets/index-BBBB2222.css'];

test('the same version and files give the same stamp, in any order', () => {
  const a = computeBuildStamp('0.10.0', FILES);
  const b = computeBuildStamp('0.10.0', [...FILES].reverse());
  assert.equal(a, b);
  assert.match(a, /^radwallet-0\.10\.0-[0-9a-f]{12}$/);
});

test('the stamp does not mutate the list it is given', () => {
  const files = [...FILES].reverse();
  const before = [...files];
  computeBuildStamp('0.10.0', files);
  assert.deepEqual(files, before);
});

test('adding an asset changes the stamp', () => {
  const base = computeBuildStamp('0.10.0', FILES);
  assert.notEqual(base, computeBuildStamp('0.10.0', [...FILES, 'assets/extra-CCCC3333.js']));
});

test('renaming an asset changes the stamp (a new content hash is a new build)', () => {
  const base = computeBuildStamp('0.10.0', FILES);
  const renamed = FILES.map((f) => (f === 'assets/index-AAAA1111.js' ? 'assets/index-ZZZZ9999.js' : f));
  assert.notEqual(base, computeBuildStamp('0.10.0', renamed));
});

test('a new version changes the stamp', () => {
  assert.notEqual(computeBuildStamp('0.10.0', FILES), computeBuildStamp('0.10.1', FILES));
});

test('each name is hashed with its own newline, so joined names cannot collide', () => {
  assert.notEqual(computeBuildStamp('1', ['ab', 'c']), computeBuildStamp('1', ['a', 'bc']));
  assert.notEqual(computeBuildStamp('1', ['ab']), computeBuildStamp('1', ['a', 'b']));
});

test('stampServiceWorker replaces every placeholder', () => {
  const source = `const A = '${STAMP_PLACEHOLDER}';\nconst B = "${STAMP_PLACEHOLDER}";\n`;
  const out = stampServiceWorker(source, 'radwallet-0.10.0-0123456789ab');
  assert.equal(out.includes(STAMP_PLACEHOLDER), false);
  assert.equal(out, `const A = 'radwallet-0.10.0-0123456789ab';\nconst B = "radwallet-0.10.0-0123456789ab";\n`);
});

test('stampServiceWorker throws when the source has no placeholder', () => {
  assert.throws(() => stampServiceWorker('const CACHE = "radwallet-v1";', 'radwallet-0.10.0-0123456789ab'), /placeholder/);
});

test('stampServiceWorker refuses a stamp that could break out of the string literal', () => {
  assert.throws(() => stampServiceWorker(`'${STAMP_PLACEHOLDER}'`, "x';evil();'"), /unsafe/);
  assert.throws(() => stampServiceWorker(`'${STAMP_PLACEHOLDER}'`, 'a$&b c'), /unsafe/);
});

test('the real public/sw.js carries the placeholder and stamps cleanly', () => {
  assert.ok(SW_SOURCE.includes(`const CACHE = '${STAMP_PLACEHOLDER}';`));
  const out = stampServiceWorker(SW_SOURCE, computeBuildStamp('0.10.0', FILES));
  assert.equal(out.includes(STAMP_PLACEHOLDER), false);
  assert.match(out, /const CACHE = 'radwallet-0\.10\.0-[0-9a-f]{12}';/);
});

test('the real public/sw.js still has no fetch to a third party', () => {
  assert.doesNotMatch(SW_SOURCE, /fetch\(\s*['"`]https?:/);
  assert.doesNotMatch(SW_SOURCE.replace(/\/\/.*$/gm, ''), /https?:\/\//);
});
