import { createHash } from 'node:crypto';

/** The placeholder in public/sw.js that the build replaces with the stamp. */
export const STAMP_PLACEHOLDER = '__BUILD_STAMP__';

/**
 * `radwallet-<version>-<first 12 hex of sha256 over the sorted emitted file
 * names, each followed by a newline>`. Names only: no mtimes, no paths, no
 * clock, so two builds of the same sources produce the same stamp.
 */
export function computeBuildStamp(version: string, fileNames: readonly string[]): string {
  const hash = createHash('sha256');
  for (const name of [...fileNames].sort()) hash.update(name + '\n');
  return `radwallet-${version}-${hash.digest('hex').slice(0, 12)}`;
}

/** Replace every placeholder in the service worker source. Throws if there is none. */
export function stampServiceWorker(source: string, stamp: string): string {
  // the stamp lands inside a JS string literal, so keep it to plain characters
  if (!/^[A-Za-z0-9._-]+$/.test(stamp)) throw new Error(`unsafe service worker stamp: ${stamp}`);
  if (!source.includes(STAMP_PLACEHOLDER)) {
    throw new Error(`service worker source has no ${STAMP_PLACEHOLDER} placeholder`);
  }
  return source.split(STAMP_PLACEHOLDER).join(stamp);
}
