# Reserve adapters

## Find the owner

- Start with the coin's `liveReservesConfig` in `shared/data/stablecoins/coins/<id>.json`
  for primary input, fallbacks, params, evidence and scoring age budget.
- `shared/types/live-reserve-core.ts` owns adapter keys; `shared/lib/live-reserve-adapter-metadata.ts`
  owns metadata and `shared/lib/live-reserve-params/` owns params schemas (`parseLiveReserveAdapterParams`).
  Metadata edits can rotate the Safety Score evaluation digest.
- `./index.ts` owns lazy fetchers, corroboration roles and the redemption
  watchlist. Set `redemptionInfo` when composition can hide missing redemption data.
- `../reserve-adapter-runner.ts` owns attempt deadlines, shared reads and fallback
  order. A corroborating input must never substitute for the primary.
- `../sync-live-reserves-evaluate.ts` validates warnings and retained readings;
  `../sync-live-reserves-core.ts` owns attempt admission and fenced persistence.

## Preserve evidence

Use `./request.ts` and `./onchain.ts` for bounded reads. Pass the signal and
context, drain bodies and keep sibling I/O under the shared limiter. Use
`ReserveAdapterError` for known categories and keep diagnostics redacted.
Keep missing amounts unavailable, record any observed redemption veto or limit
before another fallible probe, and keep block and source timestamps distinct.

## ERC-4626

Start with `./erc4626-single-asset.ts` for pinning, NAV and composition. Follow
`redemptionLiquidity.source` through `./erc4626/redemption-capacity.ts` and keep
source-specific imports inside the selected branch. Fraxtal uses
`./erc4626/sfrxusd-crosschain-redemption.ts`; Morpho runs the lender census after
ordinary reads with its per-run rate-limit memo in `./erc4626-capacity-morpho.ts`.

## Assurance reports

Read the assurance section in `docs/live-reserves.md`. Author period facts,
conclusion and totals from the report independently of the reviewed manifest.
Keep extraction patterns in `scripts/lib/independent-assurance-profiles/`, use
`bindAssuranceProfile` for Worker bindings and retain issuer-specific discovery,
identity and host checks.

From repo root, run
`node --import tsx scripts/maintenance/refresh-independent-assurance-reports.ts --product USDA --check`
with the relevant product (add `--pdf <path>` to verify extraction from the PDF).

## Verify

Run the adapter, registry and sync Vitest suites, `npm run typecheck:worker`,
`npm run check:cron-connections` and `npm run check:fetch-body-timeouts`.
Observe the first production sync after deployment.
