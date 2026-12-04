# Pre-Cliff Baseline Sealed Run Log

Unhashed operational log for recording immutable validation archive seals produced under [Pre-Cliff MiCA / GENIUS Baseline & Rolling Validation Archive](./pre-cliff-baseline.md). Keeping sealed run receipts out of `docs/process/pre-cliff-baseline.md` ensures recording a manifest SHA never invalidates the pre-registered `designSha256`.

## Sealed Baseline Summary (Pending December 2026 Seal)

| Field | Value at seal |
| --- | --- |
| `capturedAt` | _pending December 2026 seal_ |
| `apiBase` | `https://api.pharos.watch` |
| `capturedDate` / `baselineDate` | _pending_ |
| `gitSha` | _pending_ |
| `designSha256` (`git show <gitSha>:docs/process/pre-cliff-baseline.md \| sha256sum`) | _pending_ |
| Manifest `r2Key` | `pinned/validation/pre-cliff-2026-12/manifest.json` |
| Manifest SHA-256 | _pending_ |
| `partial` | _pending (`false` required for canonical seal)_ |
| Archived object count | _pending_ |
| Active MiCA cohorts (`auth / pend / non-comp / oos / unass`) | _pending (`c4ec79a08`: 14 / 1 / 34 / 177 / 117)_ |
| Active GENIUS cohorts (`intent / no-auth / n-a / unk / unass`) | _pending (`c4ec79a08`: 19 / 138 / 122 / 6 / 58)_ |
| `verify` pass timestamp | _pending_ |

## Scheduled Rolling Archive

[`validation-archive-roll.yml`](../../.github/workflows/validation-archive-roll.yml) rolls the previous UTC day at `00:30 UTC` and retries at `02:30 UTC`. The retry skips a day that is already sealed. Every sealed or already-sealed day in a run is verified even if another day in a catch-up range fails. Scheduled rolls cover archived days `2026-12-08..2027-04-18`. Check the first runs on `2026-12-10`, `2026-12-11` and `2026-12-13`. On a red run, inspect the manifest and verify output before assuming data loss: a verify read can fail after a successful manifest PUT, a fresh manual one-day dispatch can still collect live evidence before the next UTC midnight, and after midnight the CLI can recover a previously uploaded complete markets/eligibility bundle.

Before the first scheduled run, dispatch it on `main` with the default `dry_run: true`. That runs `roll --dry-run` with the GitHub credentials and does not authenticate through a local wrangler login (confirm the dry-run JSON includes both `regional-eligibility:kraken-eea-offerings` and `regional-eligibility:coinbase-eea-mica` object roles):

```bash
gh workflow run validation-archive-roll.yml --ref main -f mode=roll -f dry_run=true
```

On `2026-12-28` after `08:00 UTC`, run `-f mode=baseline -f date=2026-12-28` first with `dry_run=true`, then with `dry_run=false`. The second run seals the baseline and verifies it. Record its summary above.
