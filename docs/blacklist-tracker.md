# Blacklist Tracker

FreezeWatch tracks observed stablecoin blacklist, freeze, release and destroy events across supported deployments. Scans run every two hours across three shards (six-hour full cycle). Observed history, current control exposure and last-known frozen balances answer different questions; none is a probability of a future freeze.

## Methodology And Ownership

- **Current methodology version:** <!-- GENERATED-START: methodology-version-blacklist-tracker -->`v4.73`<!-- GENERATED-END: methodology-version-blacklist-tracker -->
- **Public changelog:** [Blacklist Tracker history](https://pharos.watch/methodology/blacklist-tracker-changelog/)

## Public Exposure Contract

FreezeWatch uses four reviewed exposure classes: **Yes**, **Possible**, **Upstream**, and **No**. These describe holder-control exposure, not an observed freeze or its likelihood. A direct verdict takes precedence over upstream exposure. Retracting an observed event does not change issuer-control exposure.

### FreezeWatch Decision Procedure

1. **Measure material deployments first.** Use each deployment's share of circulating supply against
   the Safety Score policy’s materiality threshold (currently ≥10%).
   If a share is missing, measure deployment supply against the asset total with pinned observations
   before failing closed. A share that still cannot be established is treated as material and flagged.
   Materiality is per deployment: never sum individually sub-threshold deployments to set a verdict,
   even under one controller. Disclose their controls and combined share without changing the status.
2. **Yes: a current holder-targeted control on a material deployment.** This includes blacklist,
   address freeze, seizure, forced transfer, allowlist-gated transfers, enforced sanctions/denylist
   oracles, active holder-targeted wrapper/savings-share redemption or withdrawal gates, chain-native freeze/clawback/KYC keys,
   and privileged burns from arbitrary holders. Verify the current implementation and at least one
   current, non-renounced authority or role member whose reachable code can target arbitrary holders;
   an empty blacklist or no past exercise does not negate an assigned power. An admin that can grant
   the denylist-state role or set the denylist flag directly on a victim already has that power,
   even if an intermediate blacklist-manager role is empty.
   A wrapper that can impose or reimpose locks on existing balances without holder consent is also
   Yes, including a `wrapAndLock` path that revives persistent locks.
   A Solana/SPL freeze authority or permanent delegate is a current member only when its holder can
   sign today (a keypair, SPL multisig or Squads-style vault). A program PDA qualifies only if the
   current program exposes an admin-callable freeze/seize instruction. Otherwise that authority
   supplies only upgrade exposure: Possible if the program is upgradeable, not an active Yes control.
3. **Possible: no Yes, but a direct holder-facing surface on a material deployment.** This includes
   a global transfer pause without address targeting; any admin- or DAO-upgradeable token
   implementation, regardless of delay; an empty/incapable burner or blacklist-operator role that an
   admin/governor can populate with an arbitrary-holder-capable operator; a dormant configurable
   transfer or wrapper/savings exit gate, or unenforced sanctions oracle with a live setter; an upgradeable canonical
   bridge's holder-burn surface; and qualifying chain-consensus interventions able to halt transfers.
   Chain-consensus Possible is limited to interventions shipped by the issuer, interventions on a
   chain the issuer controls (such as Zephyr or Hive/HBD), or host-chain changes specifically targeting
   the asset or its holders. Generic L1 upgradeability and third-party host-chain-wide rollbacks
   do not count.
   A wrapper/savings share whose own redeem/withdraw path can be globally paused is also Possible,
   on the same footing as a global transfer pause, only when its value is the redemption claim on
   wrapped underlying. This does not extend to a primary stablecoin's redemption rails.
   A current burner whose code reaches only itself, callers or protocol pools is not an arbitrary-holder
   burner. Granting an operator first is Possible; directly assigning a victim's denylist state is Yes.
   The DAO carve-out below applies only to collateral, never to the token's own upgradeability.
4. **Upstream: no direct Yes/Possible, and a qualifying parent or reserve basis.** A holder claim
   inherits a declared parent (`variantOf` or `mintAuthority.inheritedFrom`) whose reviewed status is
   Yes, Possible or Upstream. Full CEX custody of reserves also qualifies. Otherwise, **strictly >50%**
   of measured external backing must terminate in issuer/custodian control under the test below.
5. **No: none of those tests establishes exposure.** Deposit/entry-only gates and caps, permanently
   abdicated setters, mint-only authority, and increase-only rebases are not holder-facing controls.
   While a primary stablecoin transfers freely, its redemption rails (PSMs, issuer redemption desks,
   and CDP/synthetic protocol mint-withdraw paths), protocol-global redemption switches and peripheral
   swap-facility switches are not holder-facing. A bridge/OFT pause that gates only cross-chain
   send/receive is not a transfer pause. An immutable burner set with no arbitrary-holder-capable
   member and a renounced admin supplies no direct control. Unmeasurable reserves never establish
   Upstream. Complete the direct-control review and disclose `UNRESOLVED-RESERVE:` and low confidence
   where reserve exposure remains unresolved. A No verdict can include collateral exposure at or
   below the majority threshold or an unmeasured share.

**Reserve test.** Count issuer-freezable tokens, custodian-pausable wrappers, CEX custody, and
custodial fiat, bank deposits, fund-manager/fund claims, T-bills and allocated physical commodity at
a custodian/vault operator. A collateral slice counts at its full value when its correct Yes,
Possible or Upstream basis terminates in issuer/custodian control; nested exposure is categorical,
not pro-rated by the collateral token's own exposed fraction. DAO/protocol-governance-only collateral
(including DAO-only upgrades/pauses and LSTs such as stETH/wstETH or jitoSOL) does not count.
For CDP/lending coins, weight each market's debt by the qualifying value fraction of its collateral;
reserve-backed coins use published reserve composition. Split LP/basket rows by constituent value.
Exclude the coin and its own wrappers/savings shares from both numerator and denominator: they are
not external backing. Different tokens from the same issuer count at their own status.
State the denominator and qualifying percentage; give pro-rated or alternative-denominator
sensitivities when they would change the >50% result, without substituting them for the primary metric.

**Evidence.** Name the reviewed deployments, supply shares and observation dates; cite verified
source/implementation and pin chain, block, timestamp, call and result for decisive live reads.
Identify role members, reachable holder-targeting paths, upgrade/setter authority and oracle
enforcement, not merely role names or governance labels. Name any parent and claim relationship,
or CEX/custodian and reserve components, metric, denominator and measured percentage. A No review
explicitly addresses direct controls on every material deployment, parent and reserve tests.
Retain peripheral controls and unresolved facts as qualifications; missing/failed reads and
centralized-governance metadata alone prove neither an active Yes control nor reserve-majority exposure.
The detail card's `Not freezable` note and quick answers describe this materiality-scoped verdict,
not an absence of controls on every peripheral deployment.

## Event And Coverage Rules

Event counts describe supported observed history. They are symbol-level counts, not contract-level totals; scan coverage is assessed separately for each deployment. An active listing or reviewed freeze verdict does not itself establish event-tracker coverage. Unsupported or non-emitting deployments cannot establish that no intervention occurred.

Canonical account/log identities count once. Batch events expand to individual affected addresses. Invalid addresses, event fields or identities cannot become default freezes. Tron account spellings normalize to the same validated byte identity; transaction hashes alone never establish execution order.

EVM scans check each log against the requested contract, event family and block range. RPC logs also require a non-removed status and a valid block hash. Equivalent transaction hash and log index spellings count once. Conflicting payloads, positions or block hashes invalidate the scan. Retries cannot clear an identity conflict. An isolated malformed explorer log may stop blocking the cursor once three distinct scans have durably recorded the same payload in quarantine. A cursor ahead of the safe head remains incomplete even when the scanner learns the head only from a fallback provider.

Conflicting Tron effects without proven transaction positions remain ambiguous. They are excluded from confirmed active-state counts and balance-capture candidates until ordering is proved. Same-direction repetition is unambiguous; a later ordered transition may resolve state. Freeze-then-destroy records destroyed funds, not active frozen value.

### Amount evidence

An emitted destroy or seize amount is preferred. Amountless EVM freezes and releases require all affected-account transfers in the event block to reconcile exactly with balances before and after that block. Replaying transfers before the freeze or release log then proves its quantity. Ambiguous log positions, negative intermediate balances or failed reconciliation leave it unavailable. A burn-shaped transfer alone cannot prove a wipe amount. Receipt recovery requires the same transaction, block, semantic log index, contract and account, with no removed logs. For the PAXG and PYUSD event families (including USDP and USDG), the receipt can recover an amountless `FrozenAddressWiped` when `SupplyDecreased` and a transfer to the zero address immediately follow it on the same contract. Both must name the wiped account and carry the same raw amount. Ambiguous or incomplete evidence leaves the amount unavailable.

Confirmed Tron transfer replay can reconstruct an amount only with the exact freeze receipt, unique ordered transfer identities, complete pagination and a ledger reconciling exactly with balances bracketing the same solidified head. Shared-millisecond transfers need proven transaction ordering; negative intermediate balances, duplicate transfers and incomplete evidence are rejected. A provider response timestamp is not proof that indexed history is complete. Amountless Tron release (`unblacklist`) events are not replayed and remain permanently unavailable.

A Tron replay zero additionally requires positive-value pre-freeze activity, nonnegative ordered history and a complete confirmed window excluding every configured destroy family for the affected address. Empty or zero-only histories, matching destroys and missing, stale or malformed windows cannot prove zero.

Circle mirror actions are suppressed only when an emitted event-time zero proves the mirror action. Suppressed rows remain auditable but do not contribute to public events, active records or frozen-value totals. Seize-only BUIDL coverage records destroys without inventing an active blacklist state.

### Coverage and limitations

Coverage advances only through contiguous evidence across every required event family. A bounded scan, incomplete pagination, provider failure or unresolved frontier is not full catch-up. Freshness uses the oldest established deployment's proven full-coverage success while disclosing never-succeeded deployments in `onboardingConfigCount` (unavailable if none have succeeded); rebuilding a summary or finishing a run cannot renew that clock. Observations from other deployments can still contribute to the summary. If a finalized-header read fails while extending a scan, the weekly recap retains the previously verified interval when its generation, contract roster and scan bounds still match. The extension requires fresh header evidence.

EVM scans stop 15 minutes behind the observed chain head. `getEvmSafeHead()` converts that margin to blocks with the reviewed `nominalBlockIntervalSec` in `CHAIN_META` (`shared/types/chain-identity.ts`); unreviewed chains fall back to 2 seconds. Since v4.66, BSC uses its 0.45-second post-Fermi interval, so the margin is 2,000 blocks rather than 300. Base keeps its 2-second canonical block: Flashblocks' 200 ms preconfirmations do not advance block numbers. The interval is head-relative arithmetic only and never dates an event.

The separate USDS status producer reads the proxy's ERC-1967 implementation slot through Etherscan. For an implementation outside the reviewed no-freeze set it calls `isBlocked(address(0))`: a 32-byte ABI boolean (`0` or `1`) proves freeze capability. Only an execution revert with explicit empty data (`0x`) proves absence. All other outcomes preserve the cached status. A missing Etherscan key reports `missing-api-key` without charging the Etherscan circuit.

Tron event scans prefer admitted Dwellir JSON-RPC, with TronGrid fallback. The provider change preserves the configured event families and historical event identities. RPC scans retain the 15-minute indexing margin and cannot pass a validated solidified head no older than ten minutes; stale head evidence cannot certify catch-up. Block hashes bind event timestamps, and complete block-log context proves transaction-local identities and execution order. An emitted destroy amount can resolve that event's quantity, while amountless freezes still require the confirmed transfer-replay evidence above.

RLUSD clawbacks lack a dedicated event in the verified ABI and are not event-covered. USDA role-gated burns do not emit the configured destroy event. Binance-Peg USDT on BSC and legacy bridged USDT on Optimism emit no blacklist events and are not scanned; Optimism's separate USDT0 deployment is scanned. Removing a non-emitting scan preserves recorded history.

Since 2026-12-17, FDUSD's owner on Ethereum and BNB Chain can move a frozen balance to its own address. The contract emits `FrozenFundsRecovered(address,address,uint256)` with the frozen account in `topics[2]`. FreezeWatch records it as a destroy with its emitted amount, as it does for USD1's `FrozenFundsReallocated`: the frozen account loses the tokens, but total supply does not change. FDUSD on Arbitrum still runs the earlier contract without this function.

USDU (Universal), YUSD (Aegis), USDKG, USDCV and ZeUSD have reviewed holder controls outside the event roster. The control reviews alone do not establish the deployment block and complete event layout, including which arguments are indexed, required for historical scans.

Active event-tracker coverage spans 49 stablecoins across 136 EVM and Tron contract configs (`BLACKLIST_CONTRACT_SPECS`: `USDC`, `USDT`, `PAXG`, `XAUT`, `PYUSD`, `USD1`, `USDG`, `RLUSD`, `U`, `USDTB`, `A7A5`, `FDUSD`, `BRZ`, `AUSD`, `EURI`, `USDQ`, `USDO`, `USDX`, `AID`, `tGBP`, `USDP`, `EURC`, `TUSD`, `NUSD`, `EURCV`, `USAT`, `JPYC`, `FRXUSD`, `FIDD`, `BUIDL`, `XUSD`, `XAUm`, `USDf`, `USDGO`, `USD0`, `sUSDe`, `GDLR`, `SDLR`, `STT`, `VBILL`, `USDCV`, `USDai`, `OUSD`, `SOFID`, `PYUSDx`, `USDat`, `BRLA`, `MUSD`, and `COPM`), while retired identities (`USDA`, `AEUR`) retain their recorded ledger history without live scans. Falcon Finance `USDf` (`usdf-falcon`, Ethereum, ledger symbol `USDF`) uses the `falcon-restriction` event family decoding `AddressRestrictionSet(address,bool)` with the indexed account pinned to `topic[1]` (logs missing `topic[1]` are quarantined rather than reading data slot 0) and the boolean restriction flag in data slot 0 (`true` → `blacklist`, `false` → `unblacklist`), advertising both `blacklist` and `unblacklist` in public coverage `eventTypes`. OSL `USDGO` (`usdgo-osl`, Ethereum) reuses the Anchorage `usdtb` batch `AccountsBlocked(address[])` / `AccountsUnblocked(address[])` family. Uncovered non-Ethereum deployments for both Wave-1 pilots (`usdf-falcon` on BSC, Base, XDC, and Solana; `usdgo-osl` on Solana and Morph) are explicitly declared in `DEFERRED_BLACKLIST_COVERAGE_MANIFEST`. Usual `USD0` (`usd0-usual`, Ethereum, `startBlock` 19932960 at contract creation) uses the `usual-blacklist` family: `Blacklist(address)` → `blacklist` and `UnBlacklist(address)` → `unblacklist`, with the unindexed account pinned to data word 0 and no amount; its Arbitrum, Base and BSC deployments are deferred. Ethena `sUSDe` (`susde-ethena`, Ethereum `StakedUSDeV2`, ledger symbol `SUSDE`, `startBlock` 18571359) uses the `ethena-restricted-staker` family with an exact indexed-topic predicate (`topics[1] === keccak256("FULL_RESTRICTED_STAKER_ROLE")`): `RoleGranted(bytes32,address,address)` → `blacklist` and `RoleRevoked(bytes32,address,address)` → `unblacklist`, with the affected account pinned to `topics[2]` and no amount; unrelated AccessControl roles are excluded at both provider-query and local-decode time, two contiguous `bootstrapWindows` cover its 1,078 historical logs through block 26575296, `LockedAmountRedistributed` under `destroy` is intentionally deferred pending owner wording lock (D4), and non-Ethereum OFT deployments (Arbitrum, Avalanche, Base, BSC, Optimism, and Plasma) are declared deferred.

On Ethereum, Doma GDLR and SDLR emit `AddressBlocklisted(address)`, while SilverTimes STT emits `AddressBlocklisted(address,string)`. All three emit `AddressUnblocklisted(address)` for releases. FreezeWatch requires the account in `topics[1]` in both directions, ignores the STT reason and excludes `ForceTransfer` from all event counts. None of these blocklist events carries an amount. Current balances use each token’s own USD quote without metal weight conversion. Only GDLR contributes to the gold count.

A config may declare contiguous `bootstrapWindows` from its `startBlock`: the EVM scan stops at each window end and, between windows, once either the per-config reserve (`minimumConfigWindowMs`) or the subrequest budget is reached. The resumable frontier is the last contiguous block proven for every topic, persisted at config finalization: a hard crash before finalization replays from the prior durable cursor, while a handled provider gap or budget stop after proving a prefix checkpoints that contiguous frontier. USD0's five windows through block 26499592 split blocks 24641012-24642775, whose 2,200 `Blacklist` logs an unbounded explorer scan cannot divide under the 1,000-result cap. Frontend FreezeWatch views resolve live-tracking eligibility by canonical `stablecoinId` from `BLACKLIST_CONTRACT_SPECS` and retain detail-page ledger history and FreezeWatch links for retired archives (`usda-avalon`, `aeur-anchored-coins`) via the canonical ledger-history helper so ticker collisions (`usdf-astherus`, `usdf-flipcash`) never inherit Falcon `USDF` coverage, links, or counts.

The hero address check uses the ledger's address search (`q`). A complete EVM address (`0x` plus 40 hex digits) matches exactly regardless of case. A Tron Base58Check address matches case-sensitively, including lookup against its equivalent canonical hex on Tron. The API returns HTTP 400 for a full-length Tron address with invalid format or checksum. With no conflicting filters, an exact total and a known, non-stale producer timestamp, the check shows the count and latest recorded event or reports that no event was recorded in the scanned history. A loading, failed or stale read, including a missing producer clock, leaves the verdict unverified. Entering a complete address clears conflicting ledger filters, with a scope notice. Deep links with conflicting filters offer a one-click reset. The server-rendered registry block lists reviewed exposure classes and active-coin counts alongside the event-tracked assets.

The curated FreezeWatch route inventory defines the static sub-hub routes, and the [coin sub-hub registry](../src/lib/freezewatch-subhubs.ts) enriches them from the active scan roster. The sub-hubs publish exact scanned contracts, event categories, reviewed issuer and custody facts, and coverage limits. Their Turnstile-gated ledger and address checker hold the route coin fixed, including when narrowing filters are cleared. The main FreezeWatch page provides cross-contract search. The [freeze-free cohort](./stablecoin-taxonomy-pages.md#route-shape) lists active stablecoins with a reviewed No verdict under step 5 and flags low-confidence or unresolved exposure.

## Storage Semantics

For the reviewed Ethereum USDT contract, an address that remains blocked after a wipe can contribute an active balance observed at a finalized block. The balance observation has its own clock and a 12-hour budget. The historical destruction amount and latest-freeze-action count retain their separate ledger semantics.

Event history, the historical freeze ledger and local net-active state are separate views. A release does not erase history or a prior successful ledger observation. A destroy may replace a snapshot with a better emitted seizure/burn amount, without adding destroyed funds to the active frozen total.

### Event History

Historical native amounts retain their evidence source and resolution status. USD-pegged FreezeWatch assets without a separate price-asset lookup (`USDF`, `USDGO`, `USD0`, etc.) value event-time and ledger amounts at 1:1 USD par. Non-USD, gold, and NAV-accruing assets (`sUSDe`, `EURC`, `PAXG`, etc.) value event-time USD via the DEC-08 observed/replay-safe quote window (`±86,400s`, fail-closed `unavailable` when absent), plus bounded automatic D1 backfill (up to 200 rows/run); current freeze-ledger snapshots use fresh coin-specific quotes.

USD aggregates are null when every amount is unpriced. Mixed cohorts retain known and unavailable observation counts. Their known subtotals carry a partial label except on the Tracked frozen total and Total wiped value cards. A successfully observed empty cohort has numeric zero with zero observations; an unavailable read is not an empty cohort. Explicit observed zero stays zero. Small native amounts retain sufficient significant digits to avoid displaying a nonzero observation as zero.

### Freeze Ledger

Tracked frozen totals are contract-scoped, last-known successful balance snapshots, not live balance guarantees. Released addresses, destroy snapshots and old successful observations remain in the historical ledger; their age and provider failures remain visible. They do not reactivate released accounts or turn historical destroyed balances into active frozen value.

A failed refresh preserves the last successful amount, including observed zero, and its original successful-observation clock. A failed first read supplies no successful value. Only PAXG, XAUT and XAUM can substitute a positive event amount after a verified zero balance. The ledger records that substitution explicitly. A failed read cannot trigger it. GDLR reports actual balances, including zero. Fresh coin-specific prices may value current non-USD balances, never historical events.

Tron current-balance reads try JSON-RPC before REST; the REST fallback requires remaining request budget. If an unavailable JSON-RPC read consumes the last allowance, the balance remains unavailable.

### Cursor State

Scan progress uses EVM block numbers or Tron millisecond timestamps. A frontier advances only through contiguous complete evidence; partial progress cannot claim current coverage or renew full-coverage freshness.

An event index can return a complete-looking answer before it has listed a new event. Each explorer or TronGrid event scan therefore also reads the 24 hours before its cursor again. An event found late is added at its own block and time, and stored events do not change. The cursor never moves back. An index that is more than 24 hours behind can still miss an event.

## Exposure Supply And Display

The Active assets denominator includes active stablecoins and tokenized funds. Reviewed registry membership determines exposure bucket counts independently of available runtime supply. View events jumps to the ledger’s address search. Market-cap totals include only observed current circulating supply. Missing or invalid supply is excluded and counted as unavailable, never added as $0; observed zero remains measured zero.

Complete coverage supports full-cohort shares. Partial coverage qualifies shares and totals as observed-only and discloses the excluded-asset count; the share card is withheld. With no observed supply, totals and shares are unavailable while reviewed coin counts remain visible. A bucket with no observed member supply has no value or share; the combined exposed share is also unavailable when no exposed member has observed supply, even if non-freezable supply is known.

An empty chart means no valued ledger snapshots, not no recorded events. The quarterly chart stacks the top five coins by cumulative frozen value plus an `Other` rollup when more than five coins have valued snapshots. The seismograph headline comes from the summary's authoritative `totalEvents`, and its quarterly points aggregate every symbol key in `perCoinQuarterlyEventTypes`, including retired assets. Missing or failed summary reads remain unavailable. Fresh blacklist evidence cannot renew supply evidence: the summary, ledger, and supply reads each retain their own clock, budget and read outcome (optional Safety Grade annotations in the status drilldown do not trigger page-top freshness alarms). CSV exports describe only the currently loaded server page and keep native units separate from USD-at-event values; unavailable amounts remain empty.

Ledger search waits 300 ms after typing and applies to the latest URL filters, preserving unrelated parameters and legacy aliases. Ledger filter changes reset cursor navigation. Browser navigation to a different search cancels pending typing and restores that search in the input.

## Blacklist Sync State Semantics

The [coverage rules](#coverage-and-limitations) and [cursor state](#cursor-state) distinguish proven observation from bounded scan progress. Event counts, ledger valuations and exposure classifications retain their own populations and evidence clocks.
