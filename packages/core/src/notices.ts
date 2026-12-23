/**
 * The red lines above WHAT MOVES: who gets power over this wallet's assets.
 *
 * Two sources answer that. Calldata names a grant before anything runs; the
 * simulation's approval events are what the contracts really wrote. They are
 * MERGED, widest first, because either one alone can be made to understate: a
 * batch can put approve(S, 1) in front of approve(S, MAX), and a contract can
 * grant something its calldata never mentions.
 */
import type { ApproveCall, GrantScan } from './allowance.js';
import type { SimApproval } from './simulate.js';

export interface GrantNotice {
  spender: string;
  token: string;
  /** completes "THIS CALL LETS <spender> …" */
  what: string;
}

/** an amount this large is not a budget, whatever the token's decimals */
const UNLIMITED_RAW = 1n << 159n;

export function grantNotices(
  scan: GrantScan,
  approvals: SimApproval[],
  /**
   * The bare ERC-20 approve that already has its own spending-limit panel, with
   * the amount that will really be signed. An event for more than that is news.
   */
  handled: ApproveCall | null,
): GrantNotice[] {
  const found = new Map<string, GrantNotice & { amount: bigint | null }>();
  const pair = (spender: string, token: string): string => `${spender}|${token}`.toLowerCase();
  const add = (group: string, spender: string, token: string, amount: bigint | null, what: string): void => {
    const key = `${group}|${pair(spender, token)}`;
    const seen = found.get(key);
    if (!seen) found.set(key, { spender, token, amount, what });
    else if (seen.amount !== null && (amount === null || amount > seen.amount)) {
      seen.amount = amount;
      seen.what = what;
    }
  };
  const spend = (amount: bigint): string => (amount >= UNLIMITED_RAW
    ? 'SPEND ANY AMOUNT OF THIS TOKEN'
    : `SPEND ${amount.toString()} (raw units) OF THIS TOKEN`);

  for (const g of scan.grants) {
    if (g.kind === 'setApprovalForAll') {
      add('all', g.spender, g.token, null, 'MOVE EVERY TOKEN YOU HOLD IN THIS COLLECTION');
    } else if (g.amount === null) {
      add('spend', g.spender, g.token, null, 'SPEND YOUR WHOLE BALANCE OF THIS TOKEN');
    } else if (g.kind === 'approve' && g.amount < UNLIMITED_RAW) {
      // approve(address,uint256) is an amount on a token and an id on an NFT.
      // Only the event says which, so without one both readings are given.
      const events = approvals.filter((a) => pair(a.spender, a.token) === pair(g.spender, g.token));
      if (events.some((a) => a.kind === 'nft' && a.tokenId === g.amount!.toString())) continue;
      add('spend', g.spender, g.token, g.amount, events.some((a) => a.kind === 'erc20')
        ? spend(g.amount) : `${spend(g.amount)}, OR MOVE NFT #${g.amount}`);
    } else {
      add('spend', g.spender, g.token, g.amount, spend(g.amount));
    }
  }
  for (const a of approvals) {
    if (a.kind === 'all') add('all', a.spender, a.token, null, 'MOVE EVERY TOKEN YOU HOLD IN THIS COLLECTION');
    else if (a.kind === 'nft') add(`nft ${a.tokenId}`, a.spender, a.token, null, `MOVE NFT #${a.tokenId}`);
    else {
      const amount = a.amount ?? UNLIMITED_RAW;
      if (handled && amount <= handled.amount
        && pair(a.spender, a.token) === pair(handled.spender, handled.token)) continue;
      add('spend', a.spender, a.token, amount, spend(amount));
    }
  }
  const rank = (n: bigint | null): bigint => n ?? 1n << 256n;
  return [...found.values()]
    .sort((a, b) => (rank(a.amount) === rank(b.amount) ? 0 : rank(a.amount) > rank(b.amount) ? -1 : 1))
    .map(({ spender, token, what }) => ({ spender, token, what }));
}
