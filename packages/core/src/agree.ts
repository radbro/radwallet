/**
 * Facts that decide where money goes are not taken from one node's word.
 *
 * A pool is a list of strangers. One of them can answer a wrong address for a
 * name, or 18 decimals for a token that has 6, and a spending limit of "100"
 * then allows a hundred trillion. So the question goes to every host in the
 * pool and the first answer that two of them give is the one used. A pool with
 * one host in it has nobody else to ask, and the caller is told so. The same
 * goes for a pool where every other host does not offer the call at all
 * (rpc.flashbots.net refuses eth_call); a host that is only slow, throttled or
 * down still counts, so a lone answer beside it is not enough.
 */
export interface Agreed<T> {
  value: T;
  /** how many hosts gave this answer: 1 only when one host can answer at all */
  nodes: number;
  /** every answer that was equal, for a figure outside the comparison */
  votes: T[];
}

export class NoAgreement extends Error {}

const RETRY_MS = 1_500;

/** JSON-RPC -32601, and flashbots' own words for it */
function doesNotOffer(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8; depth++) {
    const { code, details, cause } = cur as Record<string, unknown>;
    if (code === -32601 || /method is not whitelisted/i.test(String(details ?? ''))) return true;
    cur = cause;
  }
  return false;
}

export async function agreedAnswer<T>(
  endpoints: string[],
  ask: (endpoint: string) => Promise<T>,
  /** two answers with the same key are the same answer */
  keyOf: (value: T) => string,
): Promise<Agreed<T>> {
  const byHost = new Map<string, string>();
  for (const endpoint of endpoints) {
    const { host } = new URL(endpoint);
    if (!byHost.has(host)) byHost.set(host, endpoint);
  }
  if (!byHost.size) throw new NoAgreement('no RPC endpoint configured');
  const needed = Math.min(2, byHost.size);
  return new Promise((resolve, reject) => {
    const votes = new Map<string, T[]>();
    let open = byHost.size;
    let able = byHost.size;
    const settle = (): void => {
      open -= 1;
      if (open > 0) return;
      const [only] = votes.values();
      if (able === 1 && votes.size === 1) { resolve({ value: only[0], nodes: 1, votes: only }); return; }
      reject(new NoAgreement(votes.size > 1
        ? 'your nodes do not agree'
        : votes.size === 1 ? 'only one of your nodes answered, and two must agree' : 'no node answered'));
    };
    for (const endpoint of byHost.values()) {
      // Asked once more after a pause: most lone failures are a rate limit, and
      // with two hosts to agree there is often no third to take its place.
      ask(endpoint).catch(async (e) => {
        if (doesNotOffer(e)) throw e;
        await new Promise((r) => { setTimeout(r, RETRY_MS); });
        return ask(endpoint);
      }).then((value) => {
        const key = keyOf(value);
        const same = [...(votes.get(key) ?? []), value];
        votes.set(key, same);
        if (same.length >= needed) resolve({ value, nodes: same.length, votes: same });
        settle();
      }, (e) => { if (doesNotOffer(e)) able -= 1; settle(); });
    }
  });
}
