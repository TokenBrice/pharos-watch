# Pre-Cliff Baseline Sealed Run Log

The [registered design](./pre-cliff-baseline.md) is hashed separately from this log. The [hosted rehearsal](https://github.com/TokenBrice/pharos-watch/actions/runs/52253780842) passed after the December 28 public snapshot. With Operator approval DEC-20261228-2 and three independent reviews, the [production workflow](https://github.com/TokenBrice/pharos-watch/actions/runs/52255519741) sealed and verified the December baseline for [#2403](https://github.com/TokenBrice/pharos-watch/issues/2403).

## Sealed Baseline Summary

| Field | Value at seal |
| --- | --- |
| `capturedAt` | `2026-12-28T08:21:20.612Z` |
| `apiBase` | `https://api.pharos.watch` |
| `capturedDate` and `baselineDate` | `2026-12-28` |
| `gitSha` | `a5985e78f6be6bdc4e376df61c98c43154edfaf2` |
| `designSha256` | `d519014f305a2c211d74b147f21a846900f7a53b8fb2901e8023e6e3946063af` |
| Manifest `r2Key` | `pinned/validation/pre-cliff-2026-12/manifest.json` |
| Manifest SHA-256 | `a2d4afa2d53dfb98f0b9f7d3fe83d6b1bb8cb68e3d4e278cf0a80ca216f43a18` |
| `partial` | `false`, no skipped inputs |
| Archived objects | 20 verified, including 14 daily snapshots from December 15 through 28 |
| Active MiCA cohorts (363) | 14 authorized, 1 pending, 35 non-compliant, 200 out of scope, 113 unassessed |
| Active GENIUS cohorts (363) | 1 official application pending (USDA), 20 announced intent, 139 no public authorization found, 138 not applicable, 7 unknown, 58 unassessed |
| Hosted verification complete by | `2026-12-28T08:22:22Z` |
| Independent readback completed | `2026-12-28T08:24:22.584Z` |

All 17 markets returned readings. Three of four regional notices were archived. Coinbase EEA returned HTTP 403 and is marked unavailable. Its eligibility cannot be inferred from this result.

The independent readback matched the manifest hash and every object’s size and SHA-256. The decompressed December 28 snapshot matched the producer digest `9cf98e27e1bf0af6c8a3785cc1e74f641055535e9734363b62276894a915c44c`.

## Scheduled Rolling Archive

[The daily workflow](../../.github/workflows/validation-archive-roll.yml) rolls the previous UTC day at 00:30 UTC and retries at 02:30 UTC. The schedule covers December 8, 2026 through April 18, 2027. We verified 20 daily manifests and all 140 payloads for December 8–27, including [the December 27 roll](https://github.com/TokenBrice/pharos-watch/actions/runs/52246119949).

A retry checks sealed days without rewriting them. A failed verification can follow a successful upload. Inspect the manifest before retrying a rolling day. Before UTC midnight a one-day dispatch can still collect live evidence. After midnight the CLI can recover a complete market and eligibility bundle already uploaded for that day. Keep the December baseline intact.
