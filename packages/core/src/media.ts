/**
 * NFT artwork. The second — and last — file allowed to touch the network
 * outside the RPC layer, and like the indexer it does nothing until asked.
 *
 * Why it has to exist: `tokenURI` does not point at a picture. It points at a
 * METADATA DOCUMENT, and the picture is a field inside it:
 *
 *   tokenURI(874) -> https://radbro.xyz/api/tokens/metadata/874
 *                    { "name": "Radbro #874", "image": "https://…/da11…f1.png" }
 *
 * So showing art is two hops, not one — which is exactly why pointing an
 * <img src> straight at the tokenURI renders nothing at all.
 *
 * What it costs, and why it is a button rather than a default: both hops tell
 * the host your IP and which token you are looking at, and for an ipfs:// URI
 * the gateway learns the same. That is a small leak next to the indexer's, but
 * it is the same KIND of leak, so it gets the same treatment — off until the
 * user asks, per collection, per session.
 */

import { safeExternalUrl } from './links.js';

/** every entry point takes this, and returns empty without it */
export interface MediaGate {
  /** the user pressed the button. Nothing here runs on `false`. */
  allowed: boolean;
  /** which gateway stands in for ipfs://; the user can point this elsewhere */
  gateway?: string;
  /** while Tor routing is on: only the gateway is in the proxy rule, so only it is asked */
  gatewayOnly?: boolean;
}

export const DEFAULT_GATEWAY = 'https://ipfs.io/ipfs/';

/**
 * Turn an ipfs:// URI into something a browser can load. A public https: URL is
 * kept. Everything else is refused: the contract's deployer chose this text, so
 * plain http, localhost and private addresses would let a token aim a request
 * from this browser at the user's own network.
 */
export function toLoadableUrl(uri: string, gateway = DEFAULT_GATEWAY): string | null {
  const raw = (uri ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('ipfs://')) {
    return gateway + raw.slice('ipfs://'.length).replace(/^ipfs\//, '');
  }
  if (raw.startsWith('data:image/')) return raw; // already inline, no fetch
  // ar://, ipns://, relative paths — not ours to invent
  return /^https:/i.test(raw) ? safeExternalUrl(raw) : null;
}

/** pull the image out of a metadata document without trusting its shape */
export function imageFromMetadata(json: unknown, gateway = DEFAULT_GATEWAY): string | null {
  const doc = json as Record<string, unknown> | null;
  if (!doc || typeof doc !== 'object') return null;
  // `image` is the standard; `image_url` and `imageUrl` show up in the wild
  for (const key of ['image', 'image_url', 'imageUrl']) {
    const v = doc[key];
    if (typeof v === 'string' && v.trim()) return toLoadableUrl(v, gateway);
  }
  return null;
}

/**
 * tokenURI -> a URL an <img> can actually display.
 *
 * Returns null rather than throwing: a broken or slow collection should leave
 * a blank tile, not take down the sheet around it.
 */
export async function resolveArt(tokenUri: string, gate: MediaGate): Promise<string | null> {
  if (!gate.allowed) return null;
  const gateway = gate.gateway ?? DEFAULT_GATEWAY;

  const metaUrl = toLoadableUrl(tokenUri, gateway);
  if (!metaUrl) return null;
  const reachable = (url: string | null): string | null =>
    (url && gate.gatewayOnly && !url.startsWith('data:') && !url.startsWith(gateway) ? null : url);
  if (!reachable(metaUrl)) return null;

  // some collections put a data: image straight in tokenURI (on-chain art);
  // there is nothing to fetch in that case
  if (metaUrl.startsWith('data:image/')) return metaUrl;

  try {
    const res = await fetch(metaUrl, {
      headers: { accept: 'application/json' }, credentials: 'omit', referrerPolicy: 'no-referrer',
    });
    // a public host can redirect to a private one; its answer is not used
    if (!res.ok || (res.url && !safeExternalUrl(res.url))) return null;
    const text = await res.text();
    // base64 data: URIs holding JSON are common for on-chain collections
    return reachable(imageFromMetadata(JSON.parse(text), gateway));
  } catch {
    return null;
  }
}

/**
 * A portrait is fetched once, by PREVIEW. Return bytes so the UI can store
 * just a local thumbnail. Never make the user's saved portrait a tracking URL.
 */
export async function portraitArtwork(
  uri: string, type: 'image' | 'metadata', gate: MediaGate, signal: AbortSignal,
): Promise<Blob | null> {
  if (!gate.allowed || gate.gatewayOnly || signal.aborted) return null;
  async function read(source: string, limit: number): Promise<Blob> {
    const inline = /^data:(?:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)|application\/json)[;,]/i.test(source);
    const href = inline ? source : toLoadableUrl(source, gate.gateway);
    if (!href || href.length > (inline ? 2 * limit : 8192)) throw new Error('Invalid artwork link.');
    const url = new URL(href);
    // Remote metadata is untrusted. Reject credentials, IP literals, local
    // names and redirects. Even a public host could redirect to a local one.
    if (!inline && (url.protocol !== 'https:' || url.username || url.password || url.port
      || !url.hostname.includes('.') || /(?:\.local|\.localhost|\.internal|\.\d+|\.)$/i.test(url.hostname))) {
      throw new Error('Use a public HTTPS or IPFS link.');
    }
    const response = await fetch(href, {
      signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
    });
    if (!response.ok || !response.body) throw new Error('No artwork returned.');
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new Error('Artwork too large.');
      }
      chunks.push(value);
    }
    return new Blob(chunks, { type: response.headers.get('content-type')?.split(';')[0] });
  }

  let src = uri.trim();
  if (type === 'metadata' && !src.startsWith('data:image/')) {
    const metadata = await read(src, 1024 * 1024);
    const image = imageFromMetadata(JSON.parse(await metadata.text()), gate.gateway);
    if (signal.aborted) return null;
    if (!image) throw new Error('Use a public HTTPS or IPFS link.');
    src = image;
  }
  return read(src, 8 * 1024 * 1024);
}
