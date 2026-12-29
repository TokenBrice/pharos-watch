# Reserve adapters

## Find the owner

- Start with the coin's `liveReservesConfig` in `shared/data/stablecoins/coins/<id>.json`.
  Read the primary input, fallbacks, params, evidence and scoring age budget.
- `shared/types/live-reserve-adapter-declarations.ts` owns the adapter key,
  schema and evidence contract. Parse params through `parseLiveReserveAdapterParams`.
  Changes there can rotate the Safety Score evaluation digest.
- `index.ts` owns lazy fetchers, corroboration roles and the redemption watchlist.
  Set `redemptionInfo` when a successful composition can hide missing redemption data.
- `../reserve-adapter-runner.ts` owns attempt deadlines, shared reads and fallback
  order. A corroborating input must never substitute for the primary.
- `../sync-live-reserves-evaluate.ts` validates warnings and retained readings.
  `../sync-live-reserves-core.ts` owns attempt admission and fenced persistence.

## Preserve evidence

Use `request.ts` and `onchain.ts` for bounded reads. Pass the signal and context,
drain response bodies and keep sibling I/O under the shared limiter. Use
`ReserveAdapterError` for known categories and keep diagnostics redacted.
Keep missing amounts unavailable. Record any observed redemption veto or limit
before starting another fallible probe. Keep block and source timestamps distinct.

## ERC-4626

Start with `erc4626-single-asset.ts` for pinning, NAV and composition.
Follow `redemptionLiquidity.source` through `erc4626/redemption-capacity.ts`.
Keep source-specific imports inside the selected branch. Fraxtal uses
`erc4626/sfrxusd-crosschain-redemption.ts`. Morpho runs the lender census after
ordinary reads. Its per-run rate-limit memo lives in `erc4626-capacity-morpho.ts`.

## Assurance reports

Read the assurance section in `docs/live-reserves.md`. Author the period facts,
conclusion and totals from the report independently of the reviewed manifest.
Keep stable extraction patterns in `scripts/lib/independent-assurance-profiles/`.
Use `bindAssuranceProfile` for the Worker binding and retain issuer-specific
discovery, identity and host checks.

From the repository root, run
`node --import tsx scripts/maintenance/refresh-independent-assurance-reports.ts --product USDA --check`
with the relevant product. This compares the profile with the reviewed manifest.
Add `--pdf <path>` to verify extraction from the actual document.

## Verify

Run the adapter's Vitest suite plus the registry and relevant sync suites.
Check `npm run typecheck:worker`, `npm run check:cron-connections` and
`npm run check:fetch-body-timeouts`. Observe the first production sync after deployment.
