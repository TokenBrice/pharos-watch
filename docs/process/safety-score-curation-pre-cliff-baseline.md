# Safety Score curation baseline for December 18, 2026

## October–December 2027 expiries

The active cause `C` classifications due in this period number **865 for Backing, 657 for Control and 319 for Exit**. These counts measure classifications, not distinct assets. Use the [weekly expiry sweep](./safety-score-curation-expiry-sweep.md#4b-renew-before-the-boundary-then-check-and-book-the-ledger-sentinels) to recheck each scope against current evidence before renewal.

## Supply attribution checks on December 18, 2026

The [review registry](../../shared/data/safety-score-v9/supply-attribution-reviews-v1.json) remains unchanged. Both review timestamps enter the canonical plan digest and therefore the inventory digest pinned by `ECONOMIC_PARTITION_V1`. A date edit alone would produce an inventory mismatch in the [partition audit](../../worker/src/lib/safety-score-v9/economic-partition-audit.ts). These observations do not extend admission.

| Asset | Observed blocks by chain | Finding |
| --- | --- | --- |
| xgld-unitas | Ethereum 26656027, BSC 140032842, Base 71959864, Mantle 104726017 | Four runtimes and 12 reciprocal peer bindings matched. No new PeerSet events. |
| witry-brix | Ethereum 26656027, MegaETH 34785338, Robinhood 140985336 | Vault, adapter and endpoint hashes and six peer bindings matched. No new PeerSet events. |
| sdola-inverse-finance | Ethereum 26655966, Base 71956230, Optimism 160991422, Arbitrum 534410807, Berachain 30283452 | Remote supply matched escrow at 21234567891234939 raw units. All five pools reported no supported chains. Replace the Chainlink Router.sol citation returning HTTP 404 before renewal. |
| srusd-reservoir | Ethereum 26655966, Berachain 30283452 | Adapter balance and remote supply matched at 6446493124000000000000 raw units. No additional deployment surfaced. |
| susdat-saturn | Ethereum 26655968, BSC 140031291, Monad 131818566, X Layer 78812612 | All 12 active CCIP 2.0.0 lanes matched the 26-lane plan. Remote supply matched escrow exactly. Preserve inFlightSource at the December 27 expiry. |
| syrupusdt-maple | Ethereum 26655968, BSC 140031291, Plasma 40605969, Mantle 104725668, Ink 64083238, X Layer 78812612 | **Blocked** under [#2325](https://github.com/TokenBrice/pharos-watch/issues/2325). X Layer adds a sixth deployment and CCIP 2.0.0 moves escrow to a new Ethereum lockbox. Keep aggregate-only coverage pending review and replay of the expanded plan. |

## Outstanding decisions

- **gldt-gold-dao** moved to [ORIGYN DAO](https://gldt.org/) under proposals 317, 403 and 406. The old Bity help host returned NXDOMAIN. The [December 19 review](redemption-route-evidence.md#gold-dao-redemption-review-on-december-19-2026) withdrew the physical-to-USD model due December 30 under [#2700](https://github.com/TokenBrice/pharos-watch/issues/2700). Only the NFT swap terms could be verified.
- **luausd-lumi-finance** remains quarantined for review by January 17, 2027. CoinGecko deactivated the asset, lumi.finance returned HTTP 404 and [tracked DEX reserves](https://api.geckoterminal.com/api/v2/networks/arbitrum/tokens/0x1dd6b5f9281c6b4f043c02a83a46c2772024636c) fell to about $58 with no 24-hour volume. Evaluate freezing or cemetery listing under the [lifecycle policy](../listing-policy.md#lifecycle-policy).
