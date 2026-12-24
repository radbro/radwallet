/**
 * The Tor switch: a browser proxy rule that names the wallet's hosts.
 *
 * The rule used to be written once, when the switch was turned on. A node added
 * afterwards was then asked directly, with the user's own IP, while the switch
 * still said on. Now the rule follows the node pools, and a host is in the rule
 * BEFORE the first request to it.
 */
import { effect, signal } from '@preact/signals';
import {
  alchemyNftUrl, alchemyRpcUrl, blockscoutUrl, chartUrl, moralisUrl, CHAIN_IDS, DEFAULT_GATEWAY, KYBER_HOST,
} from '@radwallet/core';
import { clearTorPac, HAS_PROXY_API, isTorOn, setTorPac } from './ext.js';
import { poolsAll, setBeforeRequests } from './state.js';
import { parsePools } from './pools.js';
import { kv } from './storage.js';

/** true while this extension's own proxy rule is in force */
export const torOn = signal(false);

const NOBODY = '0x0000000000000000000000000000000000000000';

/**
 * Every host the wallet may ask: all node pools, and the optional services
 * whether or not they are on, so turning one on cannot beat the rule.
 * Artwork and the chart frame reach hosts nobody can list in advance; the
 * wallet does not load those while Tor is on.
 */
export function torHosts(endpoints: string[]): string[] {
  const hosts = new Set<string>([KYBER_HOST]);
  const add = (make: () => string): void => {
    try {
      const u = new URL(make());
      if (u.protocol === 'http:' || u.protocol === 'https:') hosts.add(u.host.toLowerCase());
    } catch { /* a service that does not cover this chain */ }
  };
  for (const e of endpoints) add(() => e);
  add(() => DEFAULT_GATEWAY);
  for (const id of CHAIN_IDS) {
    add(() => blockscoutUrl(id, NOBODY));
    add(() => alchemyNftUrl('k', id, NOBODY));
    add(() => alchemyRpcUrl('k', id));
    add(() => moralisUrl(id, NOBODY, 'erc20'));
    add(() => chartUrl(id, NOBODY, 7));
  }
  return [...hosts].sort();
}

export function torPac(hosts: string[]): string {
  return `function FindProxyForURL(url, host) {
  var targets = ${JSON.stringify(hosts)};
  var m = String(url || "").match(/^[a-z]+:\\/\\/([^\\/]+)/i);
  var urlHost = (m ? m[1].split("@").pop() : String(host || "")).toLowerCase();
  for (var i = 0; i < targets.length; i++) if (urlHost === targets[i]) return "SOCKS5 127.0.0.1:9050";
  return "DIRECT";
}`;
}

const poolEndpoints = (): string[] => Object.values(poolsAll.value).flatMap((p) => p.endpoints);

/** the nodes saved by every wallet window, not only the ones this window read at boot */
async function savedEndpoints(): Promise<string[]> {
  return Object.values(parsePools(await kv.get('pools').catch(() => null))).flatMap((p) => p.endpoints);
}

/** hosts about to be asked for the first time, before they are in a pool */
const extra = new Set<string>();
/** the browser holds ONE rule and several windows can write it, so they tell each other */
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('radwallet:tor');
(channel as unknown as { unref?: () => void } | null)?.unref?.();

async function write(): Promise<number> {
  const hosts = torHosts([...poolEndpoints(), ...await savedEndpoints(), ...extra]);
  await setTorPac(torPac(hosts));
  return hosts.length;
}

/** what the browser says, which another window can have changed */
async function reread(): Promise<boolean> {
  torOn.value = await isTorOn();
  return torOn.value;
}

/** Turn the rule on or off. Answers how many hosts it names. */
export async function setTor(on: boolean): Promise<number> {
  const count = on ? await write() : (await clearTorPac(), 0);
  torOn.value = on;
  channel?.postMessage('changed');
  return count;
}

/** Call before the FIRST request to an endpoint the pools do not have yet. */
export async function coverWithTor(endpoint: string): Promise<void> {
  if (!HAS_PROXY_API || !await reread()) return;
  extra.add(endpoint);
  await write();
}

/**
 * Call before boot(). The rule is brought up to date after the saved pools are
 * read and before the first request, then again after every pool change.
 */
export function startTor(onError: (e: unknown) => void): void {
  if (!HAS_PROXY_API) return;
  const refresh = async (): Promise<void> => {
    try { if (await reread()) await write(); } catch (e) { onError(e); }
  };
  const look = (): void => { void reread().catch(() => undefined); };
  if (channel) channel.onmessage = look;
  window.addEventListener('focus', look);
  setBeforeRequests(async () => {
    // a browser that never answers must not leave the wallet on the loading screen
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([refresh(), new Promise<void>((resolve) => {
      timer = setTimeout(() => { onError(new Error('no answer')); resolve(); }, 5_000);
    })]);
    clearTimeout(timer);
    let first = true;
    effect(() => {
      poolEndpoints();
      if (first) first = false;
      else void refresh();
    });
  });
}
