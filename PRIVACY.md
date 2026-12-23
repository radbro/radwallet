# RADWALLET privacy policy

Last updated: 2026-12-23.

RADWALLET is a self-custody wallet for EVM blockchains. Radbro Webring
Corporation develops it. The source is public under GPL-3.0 at
<https://github.com/radbro/radwallet>. This policy covers the Chrome and
Firefox extension. The installable web app and the Android build use the same
wallet engine and contact the same services.

## Short version

- The developer runs no server for the wallet and receives no data from it.
- The wallet has no telemetry, analytics, crash reports, or accounts.
- Your seed phrases and private keys stay on your device in an encrypted vault.
- Blockchain RPC nodes see your wallet addresses, your requests, and your IP address.
- Every other outside service is off until you turn it on.

This is a public alpha. No independent security audit has been completed.

## Data stored on your device

The extension keeps this data in your browser's extension storage. Removing the
extension deletes it. Save your seed phrases and imported keys first.

| Data | How the wallet stores it |
|---|---|
| Seed phrases, imported private keys, wallet names, and labels | In one vault encrypted with AES-256-GCM. The key comes from your password through PBKDF2 with 600,000 iterations. The wallet does not store your password. |
| Unlocked session | In the extension's background process. An encrypted copy in memory-only session storage lets the session survive a restart of that process. Its key is non-extractable and stays in the extension's own IndexedDB. Locking the wallet deletes both. A browser restart clears the encrypted copy. |
| Settings | Networks, RPC nodes, display choices, auto-lock time, privacy choices, and custom tokens and collections. This data is not encrypted by the wallet. |
| Optional indexer API keys | With the settings. They are outside the encrypted vault. |
| Address book | The names and addresses you save. |
| Connected sites | Each site you connected and the wallet addresses it can see. |
| Activity | Transactions you sent, recent balances, and transactions that wait for confirmation. |

The wallet asks for your password each time you reveal a seed phrase or key.

## Data sent to RPC nodes

A wallet must read and write a blockchain. The wallet sends requests to RPC
nodes for balances, prices, ENS names, simulations, and transactions. These
requests can contain your wallet addresses, token and contract addresses, ENS
names, and signed transactions. Each node also sees your IP address. After you
connect a site, its blockchain requests also go through these nodes.

The wallet checks balances on Ethereum, Base, Robinhood, and Ink by default. It
contacts another network when you select it, turn on testnet scans, or add a
token there. These are the default nodes:

| Network | Default hosts |
|---|---|
| Ethereum | `ethereum-rpc.publicnode.com`, `eth.drpc.org`, `rpc.flashbots.net` |
| Base | `base-rpc.publicnode.com`, `base.drpc.org`, `mainnet.base.org` |
| Robinhood | `rpc.mainnet.chain.robinhood.com` |
| Ink | `rpc-gel.inkonchain.com`, `rpc-qnd.inkonchain.com`, `ink-rpc.publicnode.com` |
| Arbitrum | `arbitrum-one-rpc.publicnode.com`, `arbitrum.drpc.org`, `arb1.arbitrum.io` |
| Sepolia | `ethereum-sepolia-rpc.publicnode.com`, `1rpc.io` |
| Base Sepolia | `base-sepolia-rpc.publicnode.com`, `sepolia.base.org`, `base-sepolia.drpc.org` |
| Robinhood Testnet | `rpc.testnet.chain.robinhood.com` |
| Ink Sepolia | `rpc-gel-sepolia.inkonchain.com`, `rpc-qnd-sepolia.inkonchain.com`, `ink-sepolia.drpc.org` |

You can change the node list for each network in SETTINGS → NETWORKS. You can
use a node on your own computer. The wallet assigns each address to one node and
tries the others if that node fails. This does not make requests anonymous.

## Optional services

These services are off by default. The wallet states what each one receives
before you turn it on. Each service also sees your IP address.

| Service | What it receives | Hosts |
|---|---|---|
| Asset indexer | Your wallet addresses, and your own API key for Alchemy or Moralis | Blockscout: `eth`, `base`, `arbitrum`, `eth-sepolia`, `base-sepolia`, and `robinhoodchain` at `blockscout.com`, `explorer.testnet.chain.robinhood.com`, `explorer.inkonchain.com`, and `explorer-sepolia.inkonchain.com`. Alchemy: `g.alchemy.com`. Moralis: `deep-index.moralis.io`. |
| NFT artwork | The token whose artwork the wallet loads | `ipfs.io`, and any host that the token's metadata names |
| Price history | The token contract, network, and time range | `api.coingecko.com` |
| Embedded chart | The token contract and network. The host runs its own code in a sandboxed frame and can set its own cookies. | `www.geckoterminal.com` |
| KyberSwap quotes | The token pair, amount, and wallet address. Every request also carries the same fixed label, `RADWALLET`. | `aggregator-api.kyberswap.com` |

Current dollar values do not use a price service. The wallet reads them from
Uniswap pools through your RPC nodes.

Each node operator and service has its own privacy policy.

## Tor routing

Tor routing is optional and off by default. It needs Tor on your computer at
`127.0.0.1:9050`. When you turn it on, the wallet sets a browser proxy rule
that sends requests for the wallet's own service hosts through Tor. Other
requests go direct. The rule replaces any other proxy setting in the browser
until you turn it off. NFT artwork can load from hosts outside the rule.

## Web pages

The extension adds a wallet provider to `http` and `https` pages. This lets a
site ask to connect. The provider notes when a page uses it, so the wallet can
offer to connect. That note stays on your device. The extension does not
collect page content, browsing history, cookies, or form data.

A site sees your wallet address only after you approve a connection. A site can
detect that the extension is installed.

## Sharing and use

The developer receives no user data, so it has none to sell, share, or use for
advertising or credit decisions. The wallet sends data to the nodes and services
above only to provide the wallet features you use.

RADWALLET's use of information complies with the
[Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq),
including the Limited Use requirements.

Blockchain transactions are public and permanent. This policy cannot change
that. Stealth addresses do not hide the transactions that fund or spend them.

## Children

RADWALLET is not directed at children.

## Changes and contact

The release notes will describe a change in data handling. The date at the top
of this page shows the last update. The repository keeps every earlier version.

Ask privacy questions in the
[issue tracker](https://github.com/radbro/radwallet/issues). Issues are public,
so do not include personal data. Report security problems privately as
described in [SECURITY.md](SECURITY.md).
