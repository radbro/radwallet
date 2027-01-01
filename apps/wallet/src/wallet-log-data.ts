import { signal } from '@preact/signals';

type Level = 'log' | 'warn' | 'error';
type LogEntry = { level: Level; text: string; time?: number };

// Only these fixed summaries enter the session log. Toasts can include a
// contract, an RPC URL, a site name or a full error returned by a node.
const events = {
  network: ['log', 'Network changed.'],
  copied: ['log', 'Address copied.'],
  confirmed: ['log', 'Transaction confirmed. See Activity.'],
  failed: ['error', 'Transaction failed. See Activity.'],
  indexer: ['warn', 'Discovery failed. Only bundled and manually added assets appear.'],
  rotate: ['log', 'RPC assignments rotated.'],
  oneNode: ['warn', 'Add another RPC endpoint before rotating.'],
  action: ['error', 'Wallet action failed.'],
} as const;
export type LogEvent = keyof typeof events;

export const recentMessages = signal<LogEntry[]>([]);

export function recordEvent(event: LogEvent): void {
  const [level, text] = events[event];
  const recent = recentMessages.peek();
  const time = Date.now();
  const last = recent[0];
  // The confirmation handler already deduplicates by transaction hash. Two
  // transactions can settle at once and must still count separately.
  if (event !== 'confirmed' && event !== 'failed' && last?.text === text
    && last.time !== undefined && time - last.time < 5000) return;
  recentMessages.value = [{ level, text, time }, ...recent.slice(0, 29)];
}

// Current issues follow the latest scan. A retry replaces the issue, and a
// successful scan removes it. Never retain node text or endpoint names.
export function currentIssues(
  errors: { chainId: number; name: string; error: string; nativeOnly?: boolean }[],
  custom: { id: number }[],
  nftError: string | null,
): LogEntry[] {
  const issues: LogEntry[] = errors.map(({ chainId, name, error, nativeOnly }) => {
    const network = custom.some(c => c.id === chainId) ? `Chain ${chainId}` : name;
    const codes = [...new Set(error.match(/\b(?:HTTP [45]\d\d|RPC error -?\d{1,5})\b/g))].slice(0, 3);
    const reason = codes.length ? codes.join(', ') : 'no response';
    return { level: 'error', text: `${network}${nativeOnly ? ' token' : ''} refresh failed (${reason}). Check Settings → Networks.` };
  });
  if (nftError) issues.push({ level: 'warn', text: 'Collectible scan incomplete. Refresh to try again.' });
  return issues;
}

export function logCounts(entries: LogEntry[]) {
  const counts = { log: 0, warn: 0, error: 0 };
  for (const { level } of entries) counts[level]++;
  return counts;
}
