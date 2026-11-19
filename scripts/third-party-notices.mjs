// Third-party notices for the shipped JavaScript: THIRD-PARTY-NOTICES.txt.
//
//   node scripts/third-party-notices.mjs           write the file at the repo root
//   node scripts/third-party-notices.mjs --check   fail if the committed file is stale
//
// The list is the production dependency closure of the two workspaces that
// end up in the bundles: @radwallet/wallet (the UI and the background worker)
// and @radwallet/core (the engine). From each one it follows `dependencies`,
// installed `optionalDependencies` and required `peerDependencies`. Optional
// peers are left out: nothing installs them for the wallet (TypeScript is the
// usual one, and it is a dev tool). Workspace packages are RADWALLET itself,
// under LICENSE, so they are followed but not listed. The closure is a
// superset of what the bundler keeps; listing a package that tree-shaking
// dropped costs a notice, and missing one breaks its license.
//
// Each entry carries the name, the version, the SPDX expression from its
// package.json and the full text of every license and notice file in the
// package. A package without such a file falls back to the license header of
// its main file. A package with neither stops the script, so a person decides.
//
// The output depends only on the installed packages: sorted by name, then
// version, LF line endings, no dates and no absolute paths. Two runs over the
// same node_modules give the same bytes; `--check` is how CI holds it there.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'THIRD-PARTY-NOTICES.txt');
const ROOTS = ['apps/wallet', 'packages/core'];

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const isWorkspace = (dir) => !relative(root, dir).split('/').includes('node_modules');

/** Node's lookup: the nearest node_modules/<name> walking up from `fromDir` */
function resolvePackage(name, fromDir) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(candidate)) return realpathSync(dirname(candidate));
    if (dir === root || dirname(dir) === dir) return null;
  }
}

function edges(pkg) {
  const out = [];
  for (const name of Object.keys(pkg.dependencies ?? {})) out.push({ name, required: true });
  for (const name of Object.keys(pkg.optionalDependencies ?? {})) out.push({ name, required: false });
  for (const name of Object.keys(pkg.peerDependencies ?? {})) {
    if (pkg.peerDependenciesMeta?.[name]?.optional) continue;
    out.push({ name, required: true });
  }
  return out.sort((a, b) => cmp(a.name, b.name));
}

/** code-point order: locale-free, so every machine sorts the same way */
function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** numeric parts compare as numbers, so 1.10.0 sorts after 1.9.0 */
function cmpVersion(a, b) {
  const pa = a.split(/([0-9]+)/);
  const pb = b.split(/([0-9]+)/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '';
    const y = pb[i] ?? '';
    if (x === y) continue;
    const nx = /^[0-9]+$/.test(x);
    const ny = /^[0-9]+$/.test(y);
    if (nx && ny) return Number(x) - Number(y) || cmp(x, y);
    return cmp(x, y);
  }
  return 0;
}

function spdx(pkg, name) {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license?.type) return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type ?? l).join(' OR ');
  throw new Error(`${name} declares no license in package.json`);
}

const clean = (text) => text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([-._].*)?$/i;

/** every license or notice file at the package root, in a fixed order */
function licenseFiles(dir) {
  return readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f) && statSync(join(dir, f)).isFile())
    .sort(cmp)
    .map((f) => ({ file: f, text: clean(readFileSync(join(dir, f), 'utf8')) }));
}

const MIT_TEXT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * No license file: use the license header of the main file. If that header
 * only points at the MIT license, add the MIT text it points at, under the
 * header's own copyright lines.
 */
function headerNotice(dir, pkg, license) {
  const main = pkg.main ?? 'index.js';
  const path = join(dir, main);
  if (!existsSync(path)) return null;
  const lines = [];
  for (const line of readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').split('\n')) {
    if (!/^\s*(\/\/|\/\*|\*)/.test(line)) break;
    lines.push(line.replace(/^\s*(\/\/+|\/\*+|\*+\/?)\s?/, '').replace(/\*\/\s*$/, ''));
  }
  const header = clean(lines.filter((l) => !/^-{8,}$/.test(l.trim())).join('\n')).replace(/\n{3,}/g, '\n\n');
  if (!/licen[cs]e/i.test(header)) return null;
  const parts = [{ file: `${main} (header)`, text: header }];
  if (license === 'MIT' && !/Permission is hereby granted/.test(header)) {
    const copyright = header.split('\n').filter((l) => /^Copyright\b/i.test(l.trim())).map((l) => l.trim());
    if (!copyright.length) return null;
    parts.push({ file: 'MIT License text, as referenced by the header', text: `MIT License\n\n${copyright.join('\n')}\n\n${MIT_TEXT}` });
  }
  return parts;
}

// ---- walk the closure -------------------------------------------------------
const seen = new Map(); // real path -> package entry
const queue = ROOTS.map((r) => realpathSync(join(root, r)));
const visited = new Set();
while (queue.length) {
  const dir = queue.shift();
  if (visited.has(dir)) continue;
  visited.add(dir);
  const pkg = readJson(join(dir, 'package.json'));
  if (!isWorkspace(dir)) seen.set(dir, { dir, pkg });
  for (const edge of edges(pkg)) {
    const target = resolvePackage(edge.name, dir);
    if (!target) {
      if (edge.required) throw new Error(`${pkg.name} needs ${edge.name}, which is not installed`);
      continue;
    }
    queue.push(target);
  }
}

const byKey = new Map();
for (const { dir, pkg } of [...seen.values()].sort((a, b) => cmp(relative(root, a.dir), relative(root, b.dir)))) {
  const key = `${pkg.name}@${pkg.version}`;
  if (byKey.has(key)) continue;
  const license = spdx(pkg, key);
  let texts = licenseFiles(dir);
  if (!texts.length) texts = headerNotice(dir, pkg, license) ?? [];
  if (!texts.length) {
    throw new Error(`${key} (${license}) ships no license file and no license header. Decide by hand.`);
  }
  byKey.set(key, { name: pkg.name, version: pkg.version, license, texts });
}
const entries = [...byKey.values()].sort((a, b) => cmp(a.name, b.name) || cmpVersion(a.version, b.version));

// ---- write ------------------------------------------------------------------
const RULE = '='.repeat(78);
const width = Math.max(...entries.map((e) => `${e.name} ${e.version}`.length));
const out = [
  'RADWALLET THIRD-PARTY NOTICES',
  '',
  'RADWALLET is free software under the GNU General Public License, version 3.',
  'The full text is in the LICENSE file next to this one.',
  'The Radbro artwork and branding are CC0-1.0. ASSET-LICENSES.md in the source',
  'repository has the details.',
  '',
  'The RADWALLET JavaScript bundles code from the npm packages listed below.',
  'Each package keeps its own license. Their copyright and license notices',
  'follow in full.',
  '',
  'scripts/third-party-notices.mjs generates this file from the production',
  'dependency closure of @radwallet/wallet and @radwallet/core. The closure can',
  'name a package that the bundler left out. Do not edit this file by hand.',
  '',
  `Packages: ${entries.length}`,
  '',
  ...entries.map((e) => `  ${`${e.name} ${e.version}`.padEnd(width)}  ${e.license}`),
];
for (const e of entries) {
  out.push('', RULE, `${e.name} ${e.version}`, `License: ${e.license}`, RULE);
  for (const t of e.texts) out.push('', `--- ${t.file} ---`, '', t.text);
}
const generated = out.join('\n') + '\n';

if (process.argv.includes('--check')) {
  const committed = existsSync(output) ? readFileSync(output, 'utf8') : '';
  if (committed !== generated) {
    console.error('THIRD-PARTY-NOTICES.txt is stale. Run npm run notices and commit the result.');
    process.exit(1);
  }
  console.log(`THIRD-PARTY-NOTICES.txt is current (${entries.length} packages)`);
} else {
  writeFileSync(output, generated);
  console.log(`wrote THIRD-PARTY-NOTICES.txt: ${entries.length} packages, ${Buffer.byteLength(generated)} bytes`);
}
