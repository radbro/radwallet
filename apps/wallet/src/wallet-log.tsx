import { useState } from 'preact/hooks';
import { chainErrors, customNetworks, nftError } from './state.js';
import { currentIssues, logCounts, recentMessages } from './wallet-log-data.js';
import './wallet-log.css';

// Different silhouettes keep all three counts readable without color.
const symbols = {
  log: <><circle cx="8" cy="8" r="6.5" /><path d="M8 7v5M8 4v1.5" /></>,
  warn: <path d="M8 1.5 15 14H1Z M8 6v4M8 11v1.5" />,
  error: <path d="M5 1h6l4 4v6l-4 4H5l-4-4V5Z M5 5l6 6M5 11l6-6" />,
};

export function WalletLog() {
  const [open, setOpen] = useState(false);
  const issues = currentIssues(chainErrors.value, customNetworks.value, nftError.value);
  const entries = [...issues, ...recentMessages.value];
  const counts = logCounts(entries);
  const stale = chainErrors.value.length > 0;
  const summary = `Wallet log. Messages ${counts.log}, warnings ${counts.warn}, errors ${counts.error}.`;
  return (
    <div class="wallet-log">
      <button type="button" aria-label={stale ? `${summary} Balances may be stale.` : summary}
        aria-expanded={open} aria-controls="wallet-log-list" onClick={() => setOpen(!open)}>
        <span><span aria-hidden="true">{open ? '▾' : '▸'}</span> LOG</span>
        {(['log', 'warn', 'error'] as const).map(level => (
          <span key={level} class={`log-count ${counts[level] ? level : ''}`} title={level.toUpperCase()}>
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none"
              stroke="currentColor" stroke-width="1.6">{symbols[level]}</svg>
            <b>{counts[level]}</b>
          </span>
        ))}
        {stale && <span class="stale">Balances may be stale.</span>}
      </button>
      <div id="wallet-log-list" hidden={!open}>
        {open && (entries.length ? (
          <ol aria-label="Wallet log" tabIndex={0}>
            {entries.map(({ level, text, time }) => (
              <li>
                <strong class={level}>{level.toUpperCase()}</strong>
                <span>{time ? new Date(time).toTimeString().slice(0, 8) : 'CURRENT'}</span>
                <div>{text}</div>
              </li>
            ))}
          </ol>
        ) : <p class="note">No messages this session.</p>)}
      </div>
    </div>
  );
}
