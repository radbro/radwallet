# RADWALLET privacy policy

Last updated: 2026-12-31.

RADWALLET is a self-custody wallet for EVM blockchains. 10xdegen, an individual
developer, develops it. The source is public under GPL-3.0 at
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
| Seed phrases, imported private keys, and names and labels for signing wallets | In one vault encrypted with AES-256-GCM. The key comes from your password through PBKDF2 with 600,000 iterations. The wallet does not store your password. |
| Unlocked session | In the extension's background process. An encrypted copy in memory-only session storage lets the session survive a restart of that process. Its key is non-extractable and stays in the extension's own IndexedDB. Locking the wallet deletes both. A browser restart clears the encrypted copy. |
| Settings | Networks, RPC nodes, display choices, auto-lock time, privacy choices, custom tokens and collections, and hidden assets. This data is not encrypted by the wallet. |
| Optional indexer API keys | With the settings. They are outside the encrypted vault. |
| Portfolios | Names, member addresses, watched addresses and their labels, filters, and the selected portfolio. The wallet converts a public key to an address locally. It does not save the public key. |
| Wallet portraits | A custom thumbnail and the wallet address it belongs to. The wallet does not save the source URL or token ID. |
| Address book | The names and addresses you save. |
| Connected sites | Each site you connected and the wallet addresses it can see. |
| Selected wallet | The address of the wallet you last selected. |
| Activity | Transactions you sent, recent balances, and transactions that wait for confirmation. The record of a transaction that a site asked for includes the address of that site. The wallet also keeps the exact contents of transactions it signed, so that you can speed them up or cancel them. |
| Stealth payments | Unfinished stealth sends, the block ranges you scanned, and the stealth payments the scan found. This data links those stealth addresses to your wallet for anyone who can read your browser profile. |

The Home log keeps short status messages in memory. Locking clears them.

The wallet keeps the previous version of the encrypted vault as a backup. It
has the same encryption.

The wallet does not encrypt the data in the rows after the unlocked session.

The wallet asks for your password each time you reveal a seed phrase or key.

## Data sent to RPC nodes

A wallet must read and write a blockchain. The wallet sends requests to RPC
nodes for balances, prices, ENS names, simulations, and transactions. Those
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
use a node on your own computer. The wallet assigns each address to one node for
its own balance checks, and tries the others if that node fails. Other requests
can reach more than one node. These include requests from a connected site,
simulations, and stealth payments. This does not make requests anonymous.

The wallet does not trust one node for some answers. It asks nodes of different
hosts and needs two equal answers. It does this for an ENS name, for the decimals
of a token that is not on its list, for a stealth send, and for the balance of a
stealth payment that you move. Each of those nodes sees the question. If only one
host can answer, as on Robinhood, the wallet uses that one answer.

Portfolio balance checks send the member addresses to RPC nodes. This
includes watched addresses. Display filters do not limit these requests.

One node can learn that several addresses are yours. Two of your addresses can
have the same node. A refresh of all wallets asks about each of them in a short
time, from one IP address.

After you send a transaction, the extension asks the nodes of that network for
its result until it has one, for up to 30 days. It does this in the background
while your browser is open, also while the wallet is locked. Those nodes see your
IP address each time.

A stealth scan reads the public announcements and matches them on your device.
It can ask every node of that network. For each match, the wallet asks a node
for the balance of that stealth address. That node can link those addresses to
each other.

Each seed phrase has one stealth address to give out. All wallets of that seed
phrase share it, so two people who have it can see that they pay the same person.

## Optional services

These services are off by default. The wallet states what each one receives
before you turn it on. Each service also sees your IP address.

| Service | What it receives | Hosts |
|---|---|---|
| Asset indexer | Your wallet addresses, and your own API key for Alchemy or Moralis | Blockscout: `eth`, `base`, `arbitrum`, `eth-sepolia`, `base-sepolia`, and `robinhoodchain` at `blockscout.com`, `explorer.testnet.chain.robinhood.com`, `explorer.inkonchain.com`, and `explorer-sepolia.inkonchain.com`. Alchemy: `g.alchemy.com`. Moralis: `deep-index.moralis.io`. |
| NFT artwork | The token whose artwork the wallet loads. The wallet asks for the token's data and its picture without cookies and without a referrer. It shows no picture if the host refuses that. The host can redirect the request. The wallet refuses private addresses, but it cannot check where a public name or a redirect leads. | `ipfs.io`, and any public `https` host that the token or its metadata names |
| Wallet portrait preview | The image host sees the URL you request. For an NFT, the RPC node sees the contract and token ID. The wallet requests metadata and artwork without cookies or a referrer. It rejects redirects. Bundled portraits need no network requests. | `ipfs.io` or the public HTTPS hosts named by you or the NFT |
| Price history | The token contract, network, and time range | `api.coingecko.com` |
| Embedded chart | The token contract and network. The host runs its own code in a sandboxed frame and can set its own cookies. | `www.geckoterminal.com` |
| KyberSwap quotes | The token pair, amount, wallet address, slippage limit, and the route you chose. Every request also carries the same fixed label, `RADWALLET`. | `aggregator-api.kyberswap.com` |

Current dollar values do not use a price service. The wallet reads them from
Uniswap pools through your RPC nodes.

Each node operator and service has its own privacy policy.

## Tor routing

Tor routing is optional and off by default. It needs Tor on your computer at
`127.0.0.1:9050`. When you turn it on, the wallet sets a browser proxy rule. The
rule sends requests to your RPC nodes and to the optional services above through
Tor. The wallet updates the rule before it asks a node that you add. The rule
applies to the host, so a site that contacts the same host also uses Tor.

The wallet checks the rule each time it opens, before its first request. If the
browser does not answer in 5 seconds, the wallet shows an error and continues.
Requests can then go direct if the rule is missing or old.

The rule replaces any other proxy setting in the browser until you turn it off.
All other requests then go direct. The embedded chart does not load while the
rule is on. NFT artwork loads only from `ipfs.io`. Custom portrait previews
are disabled while the rule is on.

## Web pages

The extension adds a wallet provider to `http` and `https` pages. This lets a
site ask to connect. The provider notes when a page uses it, so the wallet can
offer to connect. That note stays on your device. The extension does not
collect page content, browsing history, cookies, or form data.

A site sees your wallet address only after you approve a connection. A connected
site can read that address while the wallet is locked. Any site can detect that
the extension is installed and read the network that the wallet uses. The wallet
announces a network change only to connected sites and to the site that asked
for the change.

## Clipboard and notifications

The wallet writes to the clipboard when you press a copy button. It tries to
clear a copied secret after a short time. To do that, it first reads the
clipboard, and clears it only if it still holds that secret. The wallet does not
keep or send what it reads. Closing the wallet can prevent this.
Other programs on your device can read the clipboard.

The wallet shows a system notification when a transaction confirms or fails.
The notification shows the network and a short form of the transaction hash. It
does not name the amount, the wallet, or the site.

## Web app

The host of the installable web app sees your IP address and the time of each
load, as with any website. The developer does not run that host.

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
