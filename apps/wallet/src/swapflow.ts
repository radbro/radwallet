/**
 * The order a direct swap is signed in: wrap, swap, unwrap.
 *
 * Each step is simulated just before it is signed and waits for the one before
 * it to be mined. A step that fails stops the rest, and the error says what the
 * wallet holds at that point. The swap used to be signed while the wrap was
 * still pending, and the unwrap took every WETH in the wallet.
 */
import {
  formatTokenAmount, netReceived,
  type DappTxRequest, type SwapPlan, type TxPreview,
} from '@radwallet/core';

/** with three seconds between tries, about half a minute */
const PREVIEW_RETRIES = 10;

export interface SwapReceipt {
  logs: readonly { address: string; topics: readonly string[]; data: string }[];
}

export interface SwapSteps extends Pick<SwapPlan, 'wrap' | 'swap' | 'unwrap'> {
  owner: `0x${string}`;
  /** what goes in, for the message if the swap stops after the wrap */
  amountIn: string;
  /** the preview the user read, for the first step */
  shown: TxPreview;
}

export interface SwapIo {
  preview(tx: DappTxRequest): Promise<TxPreview>;
  send(tx: DappTxRequest, what: 'wrap' | 'swap' | 'unwrap'): Promise<`0x${string}`>;
  /** resolves on success only: a revert or silence throws */
  mined(hash: `0x${string}`, what: string): Promise<SwapReceipt>;
  onStage(stage: string): void;
  /** between two tries of a preview */
  pause(): Promise<void>;
}

/** a stop part-way: `holding` says where the money is */
export class SwapStopped extends Error {
  constructor(readonly holding: string, readonly why: Error) {
    super(why.message);
  }
}

export async function runSwapSteps(steps: SwapSteps, io: SwapIo): Promise<`0x${string}`> {
  const { owner, wrap, swap, unwrap } = steps;
  let holding: string | null = null;
  let shown: TxPreview | null = steps.shown;

  const sign = async (tx: DappTxRequest, what: 'wrap' | 'swap' | 'unwrap'): Promise<`0x${string}`> => {
    let checked = await io.preview(tx);
    // After a mined step the node asked here can still be a block behind the
    // one that had the receipt, and then the next step "would revert".
    for (let i = 0; !checked.ok && !shown && i < PREVIEW_RETRIES; i++) {
      await io.pause();
      checked = await io.preview(tx);
    }
    if (!checked.ok) throw new Error(checked.error ?? 'it would revert.');
    // the first step is held to the gas and fee the user read, the rest to their own preview
    const { gasLimit: gasSeen, maxFeeWei: feeSeen } = shown ?? checked;
    shown = null;
    return io.send({ ...tx, from: owner, gasSeen, feeSeen }, what);
  };

  try {
    if (wrap) {
      const hash = await sign(wrap.tx, 'wrap');
      io.onStage('WAITING FOR THE WRAP');
      holding = `${steps.amountIn} WETH, if the wrap confirms`;
      await io.mined(hash, 'the wrap');
      holding = `${steps.amountIn} WETH`;
    }
    io.onStage('SWAPPING');
    const hash = await sign(swap.tx, 'swap');
    if (unwrap) {
      io.onStage('WAITING FOR THE SWAP');
      holding = 'WETH, if the swap confirms';
      const { logs } = await io.mined(hash, 'the swap');
      const received = netReceived(logs, unwrap.weth, owner);
      if (received <= 0n) {
        holding = null;
        throw new Error('the swap paid no WETH to this wallet.');
      }
      holding = `${formatTokenAmount(received, 18)} WETH`;
      io.onStage('UNWRAPPING');
      await sign(unwrap.build(received), 'unwrap');
    }
    return hash;
  } catch (e) {
    const why = e instanceof Error ? e : new Error(String(e));
    if (holding && why.message !== 'locked') throw new SwapStopped(holding, why);
    throw why;
  }
}
