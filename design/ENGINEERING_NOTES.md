# RADWALLET engineering notes

These notes describe boundaries in the current wallet. Verify mutable chain
and third-party behavior before changing an integration.

## Wallet and session

- The vault uses AES-256-GCM with PBKDF2 at 600,000 iterations.
- Keep signing wallet labels and names inside the encrypted vault.
- Only portfolio views can include watched addresses. A watch has no signer
  index. Keep watched addresses out of the wallet drawer and its totals.
  Portfolio membership uses addresses. Invalidate a pending balance read
  when the member list changes. Its length alone can stay the same.
- The demo assigns each wallet a balance by its position in the full list.
  Keep that position when a portfolio selects a subset.
- Imported keys cannot be restored from a seed phrase.
- A screen must not derive keys or re-seal a vault.
- Secret reveal requires a fresh password check.
- Extension worker recovery uses an authenticated encrypted session envelope.
- Browser restart clears memory-only session storage.
- A recovered session can sign while vault mutation requires a fresh unlock.
- A locked session response must return the UI to unlock.
- Every page starts on the loading screen. Preact paints the first render
  before `boot` reads storage. A WELCOME first render tells a vault owner to
  create a wallet.
- A boot failure stays on the loading screen with its reason. Never fall
  through to WELCOME, which offers a new wallet over an existing vault.
- WELCOME keeps both buttons disabled until the alpha risk box
  (`label.riskack`) is ticked. The tick lives for the page, not in storage.
  WELCOME renders only while no vault is stored, so the box gates every
  first wallet and never shows again.
- Every E2E path through WELCOME ticks `label.riskack input[type=checkbox]`
  first. A missed tick shows up as a click timeout, not a failed assertion.

## Browser behavior

- Open each choice list with `showModal()`. Handle Escape and Tab in the list.
  Otherwise the wallet drawer can act on the same key. Keep the chain ID below
  the name at large text sizes. A separate column split Sepolia across three
  lines in a 372 px popup at 180% text.

- Use wallet extension APIs only through `src/ext.ts`.
- Callback-style APIs preserve Firefox compatibility.
- Start sidebar opening inside the initiating user gesture.
- Filter account events by the receiving content script's origin.
- Preserve numeric EIP-1193 error codes across message boundaries.
- JSON runtime messages cannot carry bigint values.
- Playwright's bundled Chromium loads the extension test target.
- A stale E2E server can hold the test port after a failed run.
- Size Firefox test pages with `setContentViewport`, never by outer window
  size. A sidebar takes window width without notice. An outer 390 px window
  once left a 179 px page beside a 280 px sidebar.
- Firefox will not size a browser window below 500 px. The suite opens the
  bookmarks sidebar as a spacer to fit a 372 px popup page. Do not rely on
  the wallet's own sidebar for that space.

## Chain reads and signing

- Probe the chain ID before accepting a new RPC endpoint.
- A custom network switched off leaves the registry but keeps its record
  and RPC pool. `replaceCustomChains` must still return off records, or boot
  deletes them. A screen that keeps its own chain ID must fall back at
  render when that chain leaves the registry.
- Token decimals must come from chain reads.
- Reject excess decimal precision before preview and encoding.
- Use integer values for quantities and accepted swap minimums.
- Bind asynchronous previews to the current request and asset metadata.
- Preserve `batchSize: 16_384` in token balance multicalls.
- An NFT scan failure must not appear as an empty ownership result.
- Hosted swap calldata is untrusted until decoded and checked.
- A successful receipt must confirm a positive transfer before tracking a
  newly purchased token.
- Gas is not deducted from route-output comparisons.
- A failed ETH/USD rate read keeps the last good rate. A superseded refresh
  still publishes a good rate, because the rate does not depend on the
  wallet. `readUsdRate` falls back to Base's ETH/USDC pool.
- Name a failed endpoint by host and status code only. A full RPC URL can
  carry an API key.
- A node failure inside the balance multicall must throw, so the pool moves
  on. Some nodes answer `eth_getBalance` and refuse `eth_call`. A token that
  reverts is the token answering: drop it, do not rotate.
- Two classifiers, two defaults. `isContractRefusal` defaults to "the node
  failed", so the sweep and the quoter rotate on anything unknown.
  `isNodeFailure` defaults to "the contract answered", so a bytes32
  `symbol()` (MKR) stays "not a token" instead of walking the pool.
- The approval simulation walks the pool (`previewDappTxAcross`). A revert or
  an unaffordable send is the chain's answer and ends the walk. Only "no node
  answered" offers TRY AGAIN. SIGN waits in both cases.
- The app sets `--ui-layout-width` in a `resize` listener. A test that
  measures right after a viewport change must wait for that listener.
- Ink (57073) and Ink Sepolia (763373) are bundled. Ink is swept by default.
  Before that, ether on Ink showed only while Ink was the selected network.
  Ink's source token list has 10 entries, so the token-floor test gives Ink
  its own floor. The swap and amounts fixtures fail on requests to real hosts,
  so both give Ink a local pool. No Ink node answers a full-range `eth_getLogs`. v4 pool discovery uses the
  standard tiers there.
- Uniswap's deployment feed (`developers.uniswap.org/deployments.json`)
  lists the Ink v3 router, quoter and factory. Look there first. The bundled
  v3 router and quoter also report that factory on chain.
- Ink has more than one Universal Router, with different v4 swap structs.
  The bundled one is `0x1129…1fa0` (legacy struct). The feed lists
  `0x661E…F08d` (reads `minHopPriceX36`) and a 2.2 at `0x315e…38Ae`, which was
  not measured. The router address and `LEGACY_V4_STRUCT` are one decision.
  Change both or neither.
- A v4 pool with native ETH as currency0 accepts either struct shape. Test a
  struct change with an ERC-20 currency0.
- A one-token v3 quote has no depth check. A dust pool can price a token far
  too low. kBTC on Ink is one example.
- `npm run tokens` takes every chain to the newest list. Add one chain with
  `node scripts/gen-tokens.mjs --only=<chain id>`. Any other argument throws.
- The indexer settings rows wrap at words. The Moralis row used to push a
  372px popup to 410px.

## Browser detection

Chrome 148 and later define `browser` next to `chrome`. The presence of
`browser` does not identify Firefox. `ext.ts` checks for
`browser.runtime.getBrowserInfo`, which only Firefox has. The old check sent
Chrome a Firefox proxy request, so the Tor switch failed. The Chrome extension
suite now drives the switch and reads the proxy setting back from the browser.

The extension icons in `apps/extension/static/icons/` use the head from
`icon-512.png`, brightened, on a `#FFE000` square. The 128 px file keeps the
16 px transparent margin that the Chrome Web Store asks for. `lint:firefox`
checks each icon's real size and the 132-character description limit.

## What the approval window can trust

Firefox can drop a one-time response while the user unlocks the wallet or
reads a prompt. Give each request its own port. Send a waiting message every
10 seconds until the request ends. A waiting message cannot create another
request or reset the wallet lock timer. Close an unanswered prompt when its
page disconnects. Never replay the request on another port.

Check that the node returns a 32-byte hash after a broadcast. Use the hash
computed from the signed bytes for the site and for Activity. A missing reply
leaves the outcome uncertain. Check the chain before you retry.

Treat a broadcast error as a refusal only when it is a whole sentence of a
known node. Words such as "fee" or "balance" also occur in gateway errors. An
unknown sentence leaves the outcome uncertain. HTTP 408 and 499 do too.
The text comes from the node. Cut it short and use no nested repeats.

"Nonce too low" and "known transaction" can be about the wallet's own bytes: a
gateway sends them, asks a second node and returns its answer. If a lookup does
not find the hash, the outcome stays uncertain. This also holds where the caller
fixed the nonce. A stealth transfer that landed must not read as still to send.

Check that the node returned a string before you compare hashes. Calling
`toLowerCase()` on a number throws and can hide the local transaction hash.

`nonceOutcome` decides later if another transaction took the nonce. A wrong
"replaced" invites a second payment, so a missing receipt is no proof. Measured
on 2027-01-01: two of three default Ethereum nodes had dropped receipts that
were 29 days old. Every node that answered still found the transactions, on all
chains. Ask for both. Robinhood's node and some Arbitrum nodes refuse state at
the `finalized` block. Two checks 30 minutes apart, by block time, replace it there. The longest
finality lag measured was 25 minutes. A reply that is not null or an object is no
answer. The `replaced` status is not terminal: a receipt or a node that finds the
transaction changes the row again. Ask every host: one that has the transaction
outweighs all the others. A stealth send without a saved transfer hash is not
judged by its transfer nonce, because its own transfer could have used it.

A node can return a transaction even when its receipt lookup fails.
Keep each positive reply. A node that reports a used nonce before finality
can delay settlement even if one lookup fails. Count a miss only when both
lookups return null and the latest nonce count is valid. Require two hosts
to report a miss and a used nonce, or one in a single-host pool.

Recheck the saved stealth plan under the same lock used to save it. Keep
the plan if it changed, if a receipt settled the row, or if the Activity
write failed.

Change the Activity list only through `history.ts`. It holds one lock for all
wallet pages and the background worker. It never throws, because the transaction has
already left.

Transaction Details reads the same transaction as the simulation. Editing an
allowance changes the displayed bytes. Identify the Ink clone factory by chain,
destination and selector. Re-encode the arguments to verify the prefix. Show
any remaining bytes separately. Keep the full calldata available for copying.

Read typed data only after `canonicalizeTypedData`. It rebuilds the message
from the declared types. viem ignores an undeclared field when it signs, so a
site could use one to change a warning. Dropping it keeps the digest.

An amount that cannot be read counts as unlimited. A shape that is not
recognised says so. Do not add a cap to the list of permissions. A site can
fill the visible part with harmless ones.

`approve(address,uint256)` is an amount on a token and an id on an NFT. Only
the event tells them apart. An ERC-721 `Approval` has four topics.

A node fills omitted fields with zero. `eth_simulateV1` then runs with base
fee, gas price and prevrandao at 0, and `eth_call` with the first two at 0.
On Ethereum the blob base fee and the beacon root are also 0 in
`eth_simulateV1`.
`simConditions` supplies the live values. Measured on 2026-12-23: PublicNode,
dRPC, Base, Arbitrum, Robinhood and Ink nodes accept `baseFeePerGas`,
`prevRandao`, `feeRecipient`, `blobBaseFee` and `beaconRoot` as block
overrides. Sepolia rejects the name `parentBeaconBlockRoot`.
Send fresh random bytes as the beacon root. On Ethereum each block has a new
root, so a copy of the previous one also marks a simulation. Flashbots serves neither
call. Send a gas limit with the fees. Without one, a node checks the balance
against a whole block of gas and reports insufficient funds.

Some nodes report an unpayable call as `EVM error: OutOfFunds`, code -32003.
viem does not map it. `isChainVerdict` does.

A contract can still act differently on chain, because state can change after
the preview. Keep the sentence that says so.

## Vault writes and session news

Only the session writes the vault. It reads the stored vault inside the
`radwallet:vault` lock, applies one change, and seals it. A page never writes a
vault that it holds in memory, because another page can hold a newer one.
Wallet indexes shift when a wallet is removed. Edits carry the address, and the
session finds the wallet by address.

## Stealth scans on public nodes

Measured on 2026-12-23 on Ethereum. PublicNode answers the newest 10,000 blocks
and refuses older ranges without an archive token. dRPC refuses more than 100
blocks. Flashbots refuses more than 2,000, reports pruned history for about half
of the older ranges, and rate-limits a long scan. The default nodes cannot
complete a full scan. The scan therefore reports each unread range, and the
announcement hash lookup is the reliable way to find one payment. No tested
range held an announcement, so nobody has checked whether an empty answer from
these nodes is honest.

## Swap sequences

SwapRouter02 has `multicall(uint256 deadline, bytes[])`. Measured on 2026-12-23
on Ethereum, Base, Arbitrum, Robinhood and Ink: it accepts a future deadline and
reverts a past one with `Transaction too old`. `runSwapSteps` owns the order of
wrap, swap and unwrap. `netReceived` sizes the unwrap from the swap receipt.
`gasSeen` is a wallet-only field. `sanitizeDappTx` removes it from site input.

## Tor rule

A proxy script names hosts. It cannot cover a host that the wallet learns from
token metadata or a frame that loads more hosts, so those stay off while the
rule is on. Call `coverWithTor` before the first request to a new node. Read
`levelOfControl` before you claim that the rule is ours.

Every wallet window shares one rule and one stored set of nodes. A window
saves only the chains that it changed (`mergePools`), then tells the others.
`sharedValue` in `shared.ts` does this for nodes, custom networks and preferences.
Preferences merge field by field. For asset lists, merging all additions would
restore a contract removed in another window. `asset-list.ts` reads the latest
list under the `radwallet:customTokens` lock before each change. It tells other
windows to reload the list. A change in scan targets also triggers a refresh.
A custom network that was removed stays removed. `adoptNetworks` also updates
the chain registry of that window, so any code that awaits must expect
`CHAINS[id]` to be gone. An approval window does not adopt networks. The
background takes the same lock to add tokens.

`boot()` updates the rule before the first request and waits at most five
seconds. If the browser refuses the update, the wallet says so and continues
with the old rule.

## Home and portraits

The Home filter does not change the signing network. Keep the two selectors
separate when testing a dapp's network-change events. A custom portrait uses
a one-time preview. Tor disables the preview and cancels an outstanding request.
Only the thumbnail goes into local storage. The session log uses fixed messages
so a node cannot put private addresses or endpoint credentials in it.

## Broadcasts in doubt

A node can take signed bytes and answer with something that is not a hash,
with silence, or with a broken connection. `BroadcastUnsure` says so and names
the transaction in `sentHash`. Only a known refusal stays a plain error: a 4xx,
or a JSON-RPC error that `clearlyRefused` recognises. Any other error leaves
the transaction in doubt. Screens wrap each send in `settleBroadcast`, record the hash, and
never offer the same payment again as if nothing had left. The background
records the transaction and watches for it before it reports the failure.
The background also writes the ACTIVITY row, because the popup can close first.
A stealth send throws instead: its nonces and fees are fixed in the plan, so a
second run signs the same bytes. A node that takes the bytes and claims to
refuse them cannot be told from an honest refusal.

## Privacy and evidence

Optional external services require consent and disclose their shared data.
RPC rotation does not make queries anonymous. On-device history does not hide
blockchain history. Automatic clipboard cleanup is best effort. Explicit
cleanup must report the browser's result.

Keep unit, fixture, local-fork, live-read, funded-transaction, emulator, and
physical-device evidence separate. Keep build output and source aligned.
Reproducible hashes prove package correspondence, not a security audit.

Each extension zip carries `LICENSE` and `THIRD-PARTY-NOTICES.txt`.
`assemble.mjs` copies both byte for byte and stops if either is missing.
`npm run notices` lists the production dependency closure of `apps/wallet`
and `packages/core`. The closure can name a package the bundle left out,
such as `ws`. Entries sort by code point, so the bytes do not depend on ICU.
`ASSET-LICENSES.md` does not ship. The notices header points to it.

The source inventory checks tracked and unignored paths and SHA-256 hashes.
It catches added files and changed content without an inventory update.
The inventory file cannot hash itself. Review it directly. Review content
and generated screenshots before updating any inventory entry.

## Temporary build dependency override

The wallet does not enable prerendering. We pin `node-html-parser` to
`9.1.0` for `vite-prerender-plugin@0.5.13` only. This version is outside
the plugin's `^6.1.12` range. Both `npm audit` and `npm audit --omit=dev`
reported zero findings with this pin.

Use Node 22 with npm 10.9.4 or 11.21.3 for `npm ls --all`. npm 11.10.0
reports the overridden parser as invalid. When you update the plugin or
enable prerendering, remove or recheck the override. Run `npm audit` and
`npm run build` again.

## Transaction attempts and backup checks

A receipt wait can return a replacement transaction. Compare its hash to
the requested hash before recording success, tracking tokens or advancing
a batch. Activity groups only local signing records with the same chain,
sender and nonce. It keeps stealth records separate. A prior status without
a matching receipt observation needs a recheck.

A three-word match verifies only the sample. Full backup status belongs
to one vault, account kind and address. Never transfer it on file restore.
Check both storage locations before restoring a web wallet. Some older
installations kept the number of derived accounts in localStorage after
the move to IndexedDB. A clean restore starts locked.

Run the browser checks after building. Use disposable profiles.
The file fixture runs against the built web app by default. Set
`VAULT_FILE_EXTENSION=1` to check the Chromium worker. Set
`RADWALLET_SIGNING_ONLY=1` for the short extension signing checks.
