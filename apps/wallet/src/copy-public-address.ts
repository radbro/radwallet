import { say } from './state.js';

/** Public receive addresses only. Secret exports use SecretClipboard. */
export async function copyPublicAddress(address: string, kind: 'wallet' | 'stealth'): Promise<void> {
  const label = kind === 'stealth' ? 'Stealth address' : 'Wallet address';
  try {
    await navigator.clipboard.writeText(address);
    say(`${label} copied.`, 'copied');
  } catch {
    // A blocked clipboard can reject the write or be missing altogether.
    say(`${label} was not copied. Allow clipboard access and try again.`, 'action');
  }
}
