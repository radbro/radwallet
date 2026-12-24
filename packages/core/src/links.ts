/**
 * Links built from text that someone else wrote onto a chain.
 *
 * A tokenURI is chosen by the contract's deployer, so an `<a href>` made from
 * it is a link the attacker picked. In the Android shell, target="_blank" loads
 * in the same WebView, and the app's own origin is https://localhost: a link to
 * that origin (or to any host on the device or the local network) is a page the
 * attacker can aim at the wallet's bridge. So only a public https: or ipfs: URL
 * becomes a link. Anything else stays as text.
 *
 * Explorer links come from the chain registry, not from the chain. They do not
 * need this.
 */

/** An IPv4 address in dotted form, as `URL.hostname` writes it. Null if it is not one. */
function ipv4Octets(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
}

/** Loopback, private, link-local, shared (CGNAT), unspecified, multicast and reserved IPv4. */
function blockedIpv4([a, b, c]: number[]): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && c === 0)
    || (a === 198 && (b === 18 || b === 19));
}

/** `host` is what sits between the brackets, already normalised by `URL` (lowercase, `::` kept). */
function blockedIpv6(host: string): boolean {
  // Expand `::` into zero groups. An embedded dotted tail never survives URL
  // normalisation (it becomes two hex groups), so every group is plain hex.
  const [head, tail, extra] = host.split('::');
  if (extra !== undefined) return true;
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(Math.max(fill, 0)).fill('0'), ...right].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g))) return true;

  // ::, ::1, and the deprecated IPv4-compatible block ::/96
  if (groups.slice(0, 6).every((g) => g === 0)) return true;
  // fc00::/7 unique local, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast
  if ((groups[0] & 0xfe00) === 0xfc00 || (groups[0] & 0xffc0) === 0xfe80
    || (groups[0] & 0xffc0) === 0xfec0 || (groups[0] & 0xff00) === 0xff00) return true;
  // 2002::/16 (6to4) carries an IPv4 address too; 2001:0::/32 (Teredo) hides one
  if (groups[0] === 0x2002) return blockedIpv4([groups[1] >> 8, groups[1] & 0xff, groups[2] >> 8, groups[2] & 0xff]);
  if (groups[0] === 0x2001 && groups[1] === 0) return true;
  // 64:ff9b:1::/48, NAT64 for a local network
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return true;
  // ::ffff:a.b.c.d (mapped) and 64:ff9b::a.b.c.d (NAT64) carry an IPv4 address
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  if (mapped || nat64) {
    return blockedIpv4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }
  return false;
}

/** True when the host names this device, a local network, or cannot be read. */
function blockedHost(hostname: string, cid = false): boolean {
  let host = hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) return blockedIpv6(host.slice(1, -1));
  host = host.replace(/\.+$/, ''); // `localhost.` is still localhost
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return true;
  const octets = ipv4Octets(host);
  if (octets !== null) return blockedIpv4(octets);
  // names that only a local network answers: `router`, `nas.local`
  return !cid && (!host.includes('.') || /\.(local|internal|intranet|lan|home|corp|private|home\.arpa)$/.test(host));
}

/**
 * The URL to put in an `<a href>`, or null when the text must not become a link.
 * Accepts `https:` and `ipfs:` only. Refuses localhost and its subdomains,
 * loopback and private IP literals, and any URL that carries a username or
 * password. The result is the parsed, normalised form.
 */
export function safeExternalUrl(uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'ipfs:') return null;
  if (url.username !== '' || url.password !== '') return null;

  // An https host is normalised by URL (0x7f.1 and 2130706433 both become
  // 127.0.0.1). An ipfs host is opaque and is not, so read it as an https host
  // to check it the same way. A CID is a plain alphanumeric name and passes.
  let hostname = url.hostname;
  if (url.protocol === 'ipfs:' && hostname !== '') {
    try {
      hostname = new URL(`https://${hostname}`).hostname;
    } catch {
      return null;
    }
  }
  if (hostname !== '' && blockedHost(hostname, url.protocol === 'ipfs:')) return null;
  return url.href;
}

/**
 * The site a sign-in message says it is for (EIP-4361), or null when the text
 * is not one. Signing a message made for another site logs whoever holds the
 * signature in there as you.
 */
export function signInDomain(message: string): string | null {
  const m = /^\s*(?:[a-z][a-z0-9+.-]*:\/\/)?(\S+) wants you to sign in with your ethereum account/i.exec(message);
  return m ? m[1].toLowerCase() : null;
}

/** Is that the site asking? The port only counts when the message names one. */
export function isSignInFor(domain: string, origin: string): boolean {
  try {
    const u = new URL(origin);
    return domain === u.host || domain === u.hostname;
  } catch {
    return false;
  }
}
