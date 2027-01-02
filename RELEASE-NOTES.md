# Release notes

## Unreleased

- Expand an Activity entry to compare the original transaction, speed-ups
  and cancellations. The wallet groups attempts with the same network,
  sender and nonce when it has the signing records. If it cannot identify
  the replacement, check the recipient and amount before paying again.
- Open Transaction Details to read supported token transfers, approvals,
  swaps and batches. These details describe the request. Use the simulation
  to check the expected result. The original transaction data stays visible.
- Check three random words against your written backup. Open Wallets and
  select Back Up Seed Phrases & Keys. You can check each full phrase and
  each imported key separately, offline.
  Matching three words does not verify the full backup.
- In the browser extension or the full web wallet, select Export Vault File
  on the same screen. Keep the encrypted file and its password
  separate. Keep your seed phrases and imported keys backed up as well.
  To restore, use a clean profile and select Restore Vault File on the
  welcome screen. Unlock with the original password. The file includes
  your seed groups, imported keys and wallet labels. It excludes settings,
  site permissions, transaction history and pending transactions.
  The file can hold up to 256 accounts and must be 1 MiB or smaller.
  The web wallet requires IndexedDB and Web Locks for this feature.

## v0.11.0 — public source alpha, not released yet

- Add Ink (57073) and Ink Sepolia (763373).
- Sweep Ink balances on every refresh, with Ethereum, Base and Robinhood.
  Ink's RPC nodes now see each wallet address on every refresh.
- Fix the native balance when no node of a network reads its tokens. The wallet
  showed an old balance or 0. It now shows the balance that a node reported,
  and says that the tokens were not read.
- Fix more balance faults. A $RAD balance that no node has read shows as a dash,
  not 0, and an open asset sheet updates once it is read. A slow refresh no
  longer replaces balances, values or errors that are newer. A PORTFOLIO refresh
  no longer removes Arbitrum, test networks and other networks that it does not
  read from the home screen. Removing the open wallet clears its balances at
  once.
- Fix Tor routing on Chrome 148 and later. The switch failed there because the
  wallet took Chrome for Firefox.
- Replace the extension description. It claimed "no fees", but pool fees and
  gas apply.
- Add extension icons from 16 to 128 px that show on light and dark toolbars.
- Add a privacy policy and link it from SETTINGS → ABOUT.
- Fix eight faults in the site approval window. An AI-assisted review found
  them. It was not an independent audit. The window now:
  - ignores typed-data fields that the signature does not cover, and refuses
    values that do not fit their declared type;
  - shows ERC-1155 transfers, and separates NFTs that leave from NFTs that arrive;
  - finds permissions inside nested multicalls, and names single-NFT approvals;
  - marks a token as unverified, with its address, when it is not on the
    wallet's list;
  - simulates with real fees and block values, so a contract cannot find the
    simulation by reading zeros;
  - names a failed asset simulation and keeps SIGN off;
  - warns about signed transfers, trade orders and relayed calls, lists every
    token in a batch, and says when it does not recognise a signature;
  - shows the largest permission for each address, and shows every permission.
- Fix fourteen more findings from the same review.
  - Vault: a change in one wallet window no longer undoes a change made in
    another. The wallet keeps the last wallet in the vault. Rename, reveal and
    forget act on the address you chose, even if the list changed. An emptied
    vault gets its last good copy back at unlock, before any other change.
  - Session: auto-lock in the web app uses the clock, so sleep counts. A lock
    in one tab locks the others.
  - Stealth: a scan covers the full range, shows its progress, and lists each
    range that no node answered. You can also look up one announcement by its
    transaction hash. The wallet releases ETH only after two different nodes
    confirm the announcement. A network with one node host needs one. A node
    that is behind does not count as a complete read, and you can read every
    block again.
  - Stealth: an unfinished send, a speed-up and a cancel show the destination,
    the amount, the largest fee and a simulation before they sign.
  - Swaps: every direct swap now has a review step with REFUSE and SIGN & SEND.
    Uniswap v3 swaps carry a 20-minute deadline. A review expires after 60 seconds.
  - Swaps: a swap that needs WETH waits for each transaction before it signs the
    next one. The unwrap covers only the WETH that the swap paid.
  - Gas: the wallet refuses to sign if the gas limit rose above 1.5 times the
    previewed limit.
  - Tor: the proxy rule follows changes to your nodes. The embedded chart and
    artwork from other hosts do not load while Tor routing is on. Wallet windows
    share node changes, so one window no longer erases a node added in another.
  - Settings: a second wallet window no longer switches an optional service back
    on after you switched it off, or drops a token or collection you added.
    Open windows follow each other's settings.
  - Custom networks: a second wallet window no longer brings back a network you
    removed, switches one back on, or erases one you added. ACTIVITY opens when
    it lists a transaction on a removed network.
  - Artwork: the wallet loads only public `https` and `ipfs` artwork, without
    cookies or a referrer. It refuses private addresses and local network names.
    It cannot check where a public name or a redirect leads.
  - Sites: the approval window reads shortened approval data as the chain reads
    it, warns when a sign-in message names another site, and keeps the sign
    button off for 0.7 seconds after it opens. One site can hold three requests
    open. Only connected sites hear about a network change.
  - Sending: the wallet warns when an ENS name gives an Ethereum address and you
    send on another network.
- Fix the findings of a second AI-assisted security review. It was not an
  independent audit either. Where two nodes must agree, one answer is enough if
  no other host on your list can answer.
  - Fees: the approval window, sends and swaps show the largest network fee, and
    the wallet signs nothing above it. A swap approval shows its spender and its
    largest fee before you can sign it. Each later step of a swap in several
    steps is held to its own check, which the window does not show. Base and
    Ink add a small data charge that this limit does not cover.
  - Broadcasts: a node can take a transaction and give no clear answer. The
    wallet now shows its hash, records it in ACTIVITY and does not offer the
    same send again. A second tap could pay twice. This cannot help if a node
    takes a transaction and says that it refused it.
    A "nonce too low" answer now counts as unclear too, because the transaction
    itself may have used the nonce.
  - ACTIVITY: two wallet windows that save a transaction at the same moment now
    keep both. A failed save no longer makes a sent transaction look failed.
  - ACTIVITY shows REPLACED when another transaction used the same nonce.
    Check the replacement before paying again. If the network cannot report
    finality, check again after 30 minutes. A failed lookup cannot erase
    evidence that a node still has the transaction. Rows older than 30 days
    keep their status.
  - The wallet checks a replaced stealth send again before removing it.
    It keeps the plan if another window changed it, a receipt settled the
    transaction, or Activity could not save the result.
  - Approvals: a contract name in TRANSACTION DETAILS now shows the invisible
    characters in it.
  - Stealth: moving a received payment first shows the amount, the largest fee,
    the destination and a simulation. Two nodes must give the same balance.
  - Stealth: ACTIVITY no longer offers speed up or cancel for one half of a
    stealth send. The two transactions belong together.
  - Sending: two nodes must give the same address for an ENS name.
  - Approvals: the decimals of a token come from the wallet's list, or from two
    nodes that agree. If they do not agree, you can only refuse or sign the raw
    number. The window shows the exact base units, and warns when a limit is
    more than you hold. You can remove a permission without the decimals.
  - Speed up and cancel now name their wallet. If the wallet list changed in
    another window, the signer refuses them.
  - Vault: a damaged vault no longer replaces the good backup copy.
  - Session: a lock that arrives while the wallet opens now wins.
  - Sites: a site that is not connected can no longer test for networks you
    added. It can still read the network that the wallet uses now.
  - Prices: a pool must be able to pay 0.02 ETH before it sets a price. Some
    small tokens now show no price. A balance shown as `<0.0001` counts at its
    true size.
  - Swaps: the wallet sets an old USDT limit to 0 before it sets a new one. USDT
    on Ethereum refuses any other order. The review names a pool's hook contract.
  - Simulation: wrapped and unwrapped ETH and Permit2 permissions now show.
  - Artwork: pictures now load without cookies too. Before, only the token's data
    did. Some hosts refuse this, and their pictures no longer show.
- Correct the privacy policy to match this behavior. It now also names the site
  kept with a transaction, the checks for a sent transaction, the clipboard read
  before a secret is cleared, and what one node can link.
- Correct the approval window for a plain token approval. It said that the
  simulation saw no approval. It now says that the request sets a spending limit.
- Stop breaking words in the middle in the transaction panels.

## v0.10.1 — public source alpha, released 2026-12-05

> [!WARNING]
> **No independent security audit has been completed. Use RADWALLET at your own risk.**
>
> **Do not use RADWALLET to hold a significant amount of funds until an independent
> security audit has passed and its findings have been resolved.**
>
> This is a public source alpha. Defects can expose keys or cause permanent loss
> of funds. Use test wallets and small amounts while evaluating it.

Read [SECURITY.md](SECURITY.md) for reporting and security limits.
Browser-store submission requires the review in [STORE.md](STORE.md).

These are the changes since `v0.10.0-alpha.1` (2026-10-04).

### Fixes from a security review

An AI-assisted security review of `v0.10.0-alpha.1` found problems. It was
not an independent audit, and none has been completed. These changes fix
the findings that were judged to block a release. Other findings are open
and will be listed here when they are fixed.

- **The wallet chooses the fee.** It now picks the gas limit, the fee caps
  and the nonce of every transaction it signs, bounds the priority fee it
  picks, ignores a gas limit sent by a site, and checks that the endpoint is
  on the chain it signs for. The transaction hash it shows is the one it
  computed from the signed bytes. A network with no base fee signs a legacy
  transaction only if you added that network yourself.
- **Speed up and cancel use a local record.** They rebuild from what this
  wallet signed, not from a node's answer. A transaction sent before this
  release, or from another wallet, has no record: the buttons do not show for
  it. Stealth sends cannot be sped up.
- **The approval window reads each request exactly.** A request that is not
  exact EIP-1193 gets error `-32602` and no window. This includes a padded or
  non-hex `value`, odd-length data, a chain id for another chain, and typed
  data whose domain disagrees with its declared type. A site that sent such a
  request will now see an error.
- **More ways to grant spending power are flagged.** The window warns on
  `increaseAllowance`, `setApprovalForAll`, Permit2 and permit calls and
  signatures, including grants it can only see in the simulation's approval
  events. It shows the network and the full contract of typed data, shows a
  `personal_sign` message the way the signer reads it, and shows hidden or
  direction-changing characters as code points.
- **Seed phrases need a valid checksum.** A phrase with a wrong word is
  refused. Pasted phrases are normalised before they are stored.
- **A new wallet cannot skip its backup.** The wallet opens only after its
  phrase has been shown again and confirmed, even if the window closed
  first. This asks for the password.
- **Two wallet windows cannot overwrite each other.** Unlock and reveal use
  the vault on disk, creating a wallet over an existing one is refused, vault
  edits run one at a time, and a lock during a write wins.
- **The PWA updates.** The service worker is network-first for the page and
  carries a per-build cache name. An installed PWA picks up a new release.
- **Android.** Capacitor is 8.6.2. NFT metadata links open only if they are
  public https or ipfs URLs.

### Safety and licensing

- **WELCOME asks you to accept the risk.** A box says that RADWALLET is alpha
  software, that no independent audit has been done, and that a bug can lose
  funds. MAKE A NEW WALLET and I ALREADY HAVE ONE stay off until you tick
  it. This applies to the extension, the PWA and the demo.
  WELCOME shows only before a wallet exists, so the box does not come back
  after that.
- **Every zip carries its licenses.** Each extension zip now holds `LICENSE`
  (GPL-3.0) and `THIRD-PARTY-NOTICES.txt`. The notices file lists each npm
  package in the shipped JavaScript with its version, its SPDX license and
  its full license text. `npm run notices` writes it. `npm run check:notices`
  fails when it does not match the installed packages.

### Fixes

- **No WELCOME flash over an existing wallet.** The wallet used to paint
  WELCOME ("make a new wallet") until it knew a vault existed. It now starts
  on a loading screen. A boot that fails stays there with the reason
  and TRY AGAIN.
- **Firefox no longer docks the wallet at install.** Firefox opened the
  wallet's sidebar as soon as the add-on was installed. Docking is your
  choice again, as it is in Chrome.
- **Prices for more than ten tokens a chain.** One large price call was
  refused whole by public nodes, so most tokens showed no price. Quotes now go
  four tokens per call, and a call refused for gas is asked again in smaller
  parts. A throttled node (HTTP 429) now hands over to the next node instead
  of reading as "no pool".
- **The dollar rate survives a failed read.** One failed read used to blank a
  good ETH/USD rate on HOME and Portfolio. The last good rate now stays. When
  the Ethereum pool cannot answer, the rate comes from the Base pool. The
  Portfolio notice shows which node failed and how, by host name only.
- **Tokens no longer vanish behind a node that refuses `eth_call`.** A node
  that answers balances but refuses contract calls (rpc.flashbots.net) made
  every token disappear without an error. The sweep now moves to the next
  node. When no node answers, the message names each host and its error.
- **Portfolio refreshes finish.** A focus event or a new transaction could
  cancel the Portfolio valuation and leave old numbers on screen. A
  cancelled pass now starts again.
- **SETTINGS no longer crashes when a custom network goes away.**
- **Swap quotes ask in calls a node can answer.** An empty pool can use most
  of a public node's gas cap for `eth_call`. The route search then failed
  whole and read as "no route", or let a single v4 quote win at a bad price.
  The search now splits only the part a node refused for gas. A throttled
  node fails over to the next one.

### Changes

- **"No node answered" is not "no".** A slow or throttled node used to
  decide the answer, and its silence read as a verdict. The approval window
  now asks the other nodes in the chain's pool before it gives up. A revert
  is still the chain's answer. When no node answers, it says NO NODE
  ANSWERED THE SIMULATION and offers TRY AGAIN; SIGN stays off. The asset
  sheet, the token lookup and the swap screen also tell a node failure apart
  from a real "no pool", "not a token" or "no route".
- **Each custom network has an on/off switch** under SETTINGS → NETWORKS.
  Off keeps its details and RPC pool. An off network is not scanned and
  leaves the asset list. A site cannot switch to it or turn it back on.
- **Portfolio ranks wallets by holding** inside each asset row, biggest
  first. The refresh button moves to the top row, next to FILTERS.
- **Messages say what happened.** The unlock screen shows the real reason
  for a failure. "wrong password" is only for a wrong password, and a vault
  from a newer RADWALLET no longer reads as a lost wallet. A lock now says
  "wallet locked". Messages no longer blame a sleeping background worker.
  On Android, biometric unlock that a fingerprint change broke is now really
  switched off. Words such as "background", "worker" and "envelope" are gone from
  what you read.

### Known issues

- After an HTTP 429 on its first log query, a node is marked as "no logs" for
  the session. Hooked Uniswap v4 pools can then be missing from swap routes
  until you reload the wallet.
- There is still no independent audit, no signed Firefox add-on and no
  Android APK in the release.

### Verify

```bash
npm ci
npm test && npx tsc -p apps/wallet/tsconfig.json
npm run build && npm run check:notices
npm run lint:firefox && npm run lint:android
npm run package           # two deterministic zips + release/SHASUMS
```

Each zip now contains `LICENSE` and `THIRD-PARTY-NOTICES.txt` at its root.
A rebuild from the tagged commit on Node 22 must give the same `SHASUMS`.

## v0.10.0 — public source alpha

The independent third-party security audit remains open. This release provides
source for review. Browser-store submission remains gated by [STORE.md](STORE.md).

## Wallet features

The vault supports multiple seed phrases and imported keys. Wallet names and
labels remain encrypted. Secret reveal requires the password for each operation.

Users can send and receive with ENS and QR codes. The wallet shows tokens,
NFTs, portfolio balances, contacts, and local history. Pending transactions can
be replaced. Confirmation alerts remain available across worker restarts.

Supported networks include Ethereum, Base, Arbitrum, Robinhood, testnets, and
custom networks. Each network has an editable RPC pool. Loopback nodes are
supported. Testnet balances remain outside priced totals.

Chrome and Firefox provide dapp connections, chain switching, EIP-1193 and
EIP-6963 discovery, and EIP-712 signing. Transactions use simulation and preview
checks. Unlimited allowances are bounded by default. Both browsers support a
docked wallet view.

## Public-beta features

RADSWAP compares v3 paths, the supported house v4 route, and ordinary
single-wallet Pons V2 curve swaps. Hosted KyberSwap quotes require consent.
The wallet adds no swap fee. Gas and venue fees still apply.

ERC-5564 stealth addresses, desktop extension Tor routing, optional indexers,
NFT artwork, price history, embedded charts, the PWA, and the Android shell
remain public-beta features. Each optional service has a data disclosure.

Android has emulator coverage. Physical-device and biometric acceptance remain
open. Firefox for Android is untested. No automated APK release is provided.

## Packages

The release packages are `radwallet-0.10.0.zip` for Chrome and
`radwallet-0.10.0-firefox.zip` for Firefox. Publish both with `SHASUMS` as a
prerelease. Source builds support Chrome unpacked installation and Firefox
temporary installation. A signed Firefox XPI is not prepared.

The committed Pages output contains the PWA and demo. The demo uses fixture
data. The normal PWA uses live RPC data. Pages hosting needs repository setup.

## Limits

Helios, WalletConnect, hardware wallets, iOS, and encrypted vault export are
not implemented. Source publication, local test results, hosted CI, funded
transactions, and store approval are separate forms of evidence.
