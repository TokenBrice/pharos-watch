#!/usr/bin/env node
/**
 * Scheduled owner of the reserve HTML fixture capture bound.
 *
 * Adapter fixtures are captures of live issuer dashboards, so their value
 * decays with the calendar rather than with any diff: a fixture nobody
 * refreshed for months anchors the parsers to markup that no longer exists.
 * This gate fails when a live fixture is older than
 * `HTML_FIXTURE_MAX_AGE_DAYS`, when its `captured-at` header is missing or
 * unparsable, or when a capture claims to be from the future — a header that
 * postdates `now` is a wrong clock or a hand-edited provenance line, and it
 * would otherwise buy the fixture an unbounded extension of the age bound.
 *
 * The weekly gate owns calendar age and future-clock checks. PRs select
 * `--metadata-only` for commit-stable stamp and refresh-inventory validation.
 *
 * HTML fixtures carrying an `<!-- archived: reason -->` header, legacy unstamped
 * JSON or txt fixtures listed in `NON_HTML_FIXTURE_EXEMPTIONS`, and stamped
 * frozen JSON or txt captures listed in `NON_HTML_STAMPED_ARCHIVES` are
 * deliberately frozen regression inputs and are exempt from the staleness
 * bound. Any capture stamp they carry still has to be parsable and non-future,
 * and `NON_HTML_STAMPED_ARCHIVES` entries still fail if their stamp is removed.
 */

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { reportViolations } from "../lib/report-violations.mts";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import {
  HTML_FIXTURE_REFRESH_TARGETS,
  type HtmlFixtureCapture,
  type HtmlFixtureRefreshTarget,
  logicalFixtureName,
  readFixtureHeader,
  readHtmlFixtureCaptures,
} from "../maintenance/refresh-reserve-html-fixtures.ts";

/** Bound in whole days: a capture fails once it is a 91st day old. */
export const HTML_FIXTURE_MAX_AGE_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
// The refresh script writes exactly `YYYY-MM-DDTHH:MM:SSZ`. `Date.parse` also
// accepts `2026-08-09` and locale strings, which would silently move the age
// arithmetic onto a local-midnight guess, so the shape is pinned here rather
// than trusted to the parser.
const CANONICAL_CAPTURE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// The same `<!-- captured-at -->` header the refresh tooling writes into HTML
// captures; JSON and txt fixtures may carry it only if their loader strips it.
const CAPTURED_AT_HEADER_RE = /<!--\s*captured-at:\s*([^>]*?)\s*-->/;

/**
 * Legacy JSON and txt fixtures are parsed by `JSON.parse`/`readFileSync`
 * directly in the adapter tests, so they cannot carry the HTML-comment
 * `captured-at` header the refresh tooling writes into `.html` captures, and
 * their capture date was never recorded as a machine stamp. Re-stamping now
 * would fabricate a date, so each legacy fixture is exempted here with the
 * reason it cannot age. A new `.json`/`.txt` fixture without a stamp and
 * without an entry here fails the gate, forcing its provenance to be recorded
 * explicitly.
 */
const NON_HTML_FIXTURE_EXEMPTIONS: Readonly<Record<string, string>> = {
  "myrc-index-2026-10-07.json":
    "Immutable Blox discovery replay captured 2026-10-07T21:01:31.362971Z from https://api.blox.my/blox-admin/attestations; freezes the uniquely newest August examination and later upload clock so historical freshness and newer-unreviewed-report rejection cannot be refreshed away.",
  "myrc-report-2026-08.txt":
    "Immutable Poppler extraction of https://cdn.blox.my/attestations/2026/Blox%20Attestation%20Report-2026-08-August.pdf, accessed 2026-10-07T21:01:31.379205Z and refetched byte-identical 2026-10-08; SHA-256 95cd46d41af13d63eece4439c00af9d158e893fdf21993e842d09e4bfa557aa2 freezes the August31 examined amounts, three-cent discrepancy and circulation criterion.",
  "qcad-balances-2026-10-07.json":
    "Immutable liability-perimeter replay captured 2026-10-07T21:05:24.151150Z from https://api.sdc.stablecorp.ca/reports/balances?type=unformatted_json; freezes native CAD amounts, positive unreviewed ARC, absent Solana and liability-only clocks without a fiat reserve observation date.",
  "accountable-oct7-2026.json":
    "Immutable adverse-state replay captured 2026-10-07 from cache.accountable.capital/dashboard/yuzu and axis.accountable.capital:8443/dashboard; freezes signed-book residual and anonymous venue composition defects.",
  "usdai-oct7-2026.json":
    "Immutable adverse-state replay captured 2026-10-07 from api.usd.ai/usdai/dashboard/proof-of-reserves?chainId=42161; raw unsafe integer literals, missing accounting clock and unresolved full-book denominator must not be refreshed away.",
  "usdai-oct24-2026.json":
    "Immutable corroboration replay captured 2026-10-24T04:45:09Z from api.usd.ai/usdai/dashboard/proof-of-reserves?chainId=42161 and refetched byte-identical 2026-10-24T05:30:28Z, paired with Arbitrum block 517749549 PYUSD hub balance and sUSDai totalAssets/balances/depositTimelockBalance/loanRouterBalances; the pinned on-chain words live in the test, so refreshing the payload alone would break the pairing.",
  "makina-strategy-oct7-2026.json":
    "Immutable adverse-state replay captured 2026-10-07 from api.makina.finance/v1/strategies/0x6b006870C83b1Cd49E766Ac9209f8d68763Df721; freezes issuer AUM disagreement and stale underlying accounting.",
  "makina-allocations-oct7-2026.json":
    "Immutable adverse-state replay captured 2026-10-07 from api.makina.finance/v1/strategies/0x6b006870C83b1Cd49E766Ac9209f8d68763Df721/allocations; paired counted-position clocks and net allocation book must remain historical.",
  "xusd-balances-oct7-2026.json":
    "Immutable adverse-state replay captured 2026-10-07 from public-node.rsk.co at Rootstock block 9305511; pins ten reserve balances and nominal liability shortfall rather than following current chain state.",
  "xusd-decimals-oct7-2026.json":
    "Immutable adverse-state replay captured 2026-10-07 from public-node.rsk.co at Rootstock block 9305511; token scale observations belong to the paired historical balance census.",
  "usual-circular-oct7-2026.json":
    "Immutable adverse-state replay captured 2026-10-07 from api-ethereum-mainnet-erigon.n.dwellir.com at Ethereum block 26142825; freezes the registry and positive USD0 circular-claim words.",
  "usual-production-oct7-2026.json":
    "Immutable adverse-state context captured 2026-10-07 from api.pharos.watch/api/stablecoin-reserves/usd0-usual; historical external balances and oracle valuations are explicitly distinct from independent circular-claim wire evidence.",
  "leverup-oct7-2026.json":
    "Immutable adverse-state replay captured 2026-10-07 from api-monad-mainnet-full.n.dwellir.com at Monad block 111423307; preserves six state responses proving the designated-reserve deficit.",
  "avant-metrics-2026-09-01.json":
    "Immutable https://app.avantprotocol.com/api/metrics/avusd payload (breakdown, location, leverage and nav clocks 2026-09-01T23:59:59Z) moved verbatim out of river-protocol-info.test.ts; freezes the gross-long, debt and NAV totals the Avant adapter tests pin; JSON cannot carry an HTML-comment capture header",
  "axis-transparency-api-2026-11-02.json":
    "captured 2026-11-03 from https://transparency-api.axis.to/dashboard?reserves_period=max&performance_period=max (payload overview.last_updated 2026-11-02T08:46:44.936Z), trimmed to overview, dashboard_details.asset_classes and reserves_history; frozen regression input whose clock the adapter tests pin, JSON cannot carry an HTML-comment capture header",
  "tether-transparency.json":
    "captured 2026-07-09 (per tether-transparency.test.ts); JSON cannot carry an HTML-comment capture header",
  "frax-balance-sheet.json": "JSON cannot carry an HTML-comment capture header",
  "makina-allocations.json": "JSON cannot carry an HTML-comment capture header",
  "makina-strategy.json": "JSON cannot carry an HTML-comment capture header",
  "makina-strategy-post-redeem.json":
    "captured 2026-10-06T17:16:49Z from the Makina DUSD strategy API; frozen post-redeem index disagreement regression JSON cannot carry an HTML-comment capture header",
  "makina-allocations-post-redeem.json":
    "captured 2026-10-06T17:16:50Z from the Makina DUSD allocation API; frozen post-redeem reconciliation regression JSON cannot carry an HTML-comment capture header",
  "falcon-transparency.json":
    "captured 2026-09-10 (payload snapshot_date 2026-09-10T12:03:02Z, refetched byte-identical 2026-09-11); JSON cannot carry an HTML-comment capture header",
  "makina-async-redeemer-runtime-code.txt":
    "deployed EVM runtime bytecode pinned by keccak hash (immutable); no capture header was recorded",
  "icp-gldt-get-swap-configs.json":
    "captured 2026-09-11 from the live GLDT swap canister's get_swap_configs candid reply; JSON cannot carry an HTML-comment capture header",
  "accountable-captures.json":
    "verbatim Apyx dashboard scalars captured 2026-07-27T22:45:43Z (payload ts 1785192343737), moved out of accountable.test.ts; JSON cannot carry an HTML-comment capture header",
  "ripio-wfiat-june-2026.json":
    "captured 2026-09-30 from Ripio's official HubSpot attestation index (payload capturedAt 2026-09-30, June 30 reports); JSON cannot carry an HTML-comment capture header",
  "lido-earnusd-pinned-state.json":
    "Ethereum state pinned at block 26122344 (blockTimestamp 1791157259, 2026-10-05) with code hashes; age is the pinned block, JSON cannot carry an HTML-comment capture header",
  "dola-firm-ledger-2026-10-17.json":
    "Immutable Ethereum block 26214950 (2026-10-17T21:25:35Z) FiRM 49-market debt/idle-inventory/Fed-supply census observed 2026-10-17T21:32:25Z; freezes the idle-inventory netting and invalid-feed repair regression, not refreshable current state; JSON cannot carry an HTML-comment capture header",
  "apyusd-observer-pinned.json":
    "Immutable Ethereum block 26143056 RPC capture accessed 2026-10-07T22:22:48.313985+00:00 from https://eth-mainnet.public.blastapi.io; freezes UnlockReceipt funding, vesting delivery and controller guard words for historical behavioral replay, not refreshable current capacity.",
  "forest-road-observer-pinned.json":
    "Immutable Ethereum block 26143056 RPC capture accessed 2026-10-07T22:20:50.462557+00:00 from https://ethereum.drpc.org; freezes exact USDfr par-controller identities, authority and guarded same-notional quotes, not refreshable current capacity.",
  "monetrix-observer-pinned.json":
    "HyperEVM latest-state RPC capture accessed 2026-10-07T22:20:50.462193+00:00 from https://rpc.hyperliquid.xyz/evm with recorded header 47935956; the endpoint ignores block selectors, so state is not authenticated to that header. Retained for diagnostic replay, not holder capacity.",
  "saturn-observer-pinned.json":
    "Immutable Ethereum block 26143056 RPC capture accessed 2026-10-07T22:20:50.462420+00:00 from https://ethereum.drpc.org; freezes Saturn V2 queue identities, balances and process-time fee words for diagnostic replay, not invented queue throughput.",
  "mai-psm-observer-pinned.json":
    "Immutable Base block 74600419 (2026-12-24T11:07:39Z) RPC capture accessed 2026-12-24T11:07:52.395Z; freezes the PSM identities, liquidity and queued-withdrawal words behind MAI's three-day queue for behavioral replay, not refreshable current capacity.",
  "midas-mfone-observer-pinned.json":
    "Immutable Ethereum block 26700121 (2026-12-24T12:05:23Z) RPC capture accessed 2026-12-24T12:09:33.018Z; freezes the mF-ONE proxy and implementation identities and instant-redemption words for behavioral replay, not refreshable current capacity.",
  "onre-onyc-observer-pinned.json":
    "Immutable Ethereum block 26699898 (2026-12-24T11:20:23Z) RPC capture accessed 2026-12-24T11:24:32.208Z; freezes the ONyc offer identities and executable-quote words for behavioral replay, not refreshable current capacity.",
  "corpus-wire-captures.json":
    "Immutable corpus replay bundle: 42 live wire captures recorded 2026-12-25T19:08:00Z across multi-chain RPCs/APIs (with pinned block/bytecode state), 7 committed historical adapter fixtures, and historical trimmed payloads migrated from adapter tests; no automated refresh target in refresh-reserve-html-fixtures.ts (recapture manually against live endpoints when updating pinned adapter schemas).",
  "corpus-synthetic-payloads.json":
    "Synthetic happy-path payloads (totals 100/400) migrated from reserve-adapter tests (ethena, sky, falcon, jupusd, usdtb, whitelabel, reservoir); not live upstream captures and cannot age.",
};

/**
 * Frozen JSON and txt regression captures that carry a real `<!-- captured-at -->`
 * stamp inside their JSON metadata. Unlike legacy unstamped exemptions above,
 * these entries require a detectable, canonical, non-future capture stamp and
 * fail with `missing-captured-at` if the stamp is removed or malformed.
 */
const NON_HTML_STAMPED_ARCHIVES: Readonly<Record<string, string>> = {
  "accountable-tori-2026-09-30.json":
    "Frozen trimmed https://cache.accountable.capital/dashboard/tori capture; accountable.test.ts pins its USDC and USDT shares, unverified Base dust leaf and nested on-chain split, which the moving live book does not preserve.",
  "avant-metrics-2026-09-30.json":
    "Frozen https://app.avantprotocol.com/api/metrics/avusd capture; river-protocol-info.test.ts pins its USDe gross long and net NAV and derives the unreconciled perpetual-long mutations from this book.",
  "coinbase-oned-por.json":
    "Frozen ONED proof-of-reserves capture; kerne-signed-por.test.ts and the adapter corpus pin its October 3 source clock, stock and reserve totals and five-wallet census, so the replay clock and payload must stay paired.",
  "dola-fixed-markets-2026-09-29.json":
    "Frozen trimmed https://www.inverse.finance/api/f2/fixed-markets capture; dola-inverse.test.ts pins its LP shares and sub-display-precision DAI and LP debts against that day's DOLA supply.",
  "flying-tulip-ftusd-dashboard-2026-09-30.json":
    "Frozen trimmed ftUSD dashboard capture; ethena.test.ts replays its zero crvUSD and USDG slots and omitted FDUSD row, a state the live book has left (both slots were funded when checked 2026-12-31).",
  "infinifi-precision-2026-09-29.json":
    "Frozen trimmed https://eth-api.infinifi.xyz/api/protocol/data capture; infinifi.test.ts replays its two dust-sized Sentora PYUSD farms, both absent from the live book when checked 2026-12-31. The midnight stamp is the review date because the exact capture time was not recorded.",
  "mento-reserve-2026-09-30.json":
    "Frozen https://mento-analytics-api-12390052758.us-central1.run.app/api/v2/reserve capture; mento.test.ts pins its bridged EURC, USDT and USDC shares separately from the native USDC holding.",
  "onre-holdings-2026-09-30.json":
    "Frozen OnRe holdings CSV capture; attestation-pdf-index.test.ts pins its USDv holding, schedule total and the USD 1,007,314.51 shortfall below NAV that must keep degrading.",
  "reservoir-2026-09-30.json":
    "Frozen Reservoir reserves capture; reservoir.test.ts replays its Morpho Sentora PRIME vault as a PYUSD claim, a position absent from the live book when checked 2026-12-31.",
  "sky-makercore-capture-derived.json":
    "Capture-derived reconstruction rather than a raw payload (see its reconstructionNote); sky-makercore.test.ts pins the paired group debts, measured USDC balance and 39.4% share, so no live response can replace it.",
};

/**
 * Reads capture metadata for plain and gzip JSON and text fixtures, mapping
 * each onto the same `HtmlFixtureCapture` contract the age gate already checks.
 * Legacy unstamped fixtures in `NON_HTML_FIXTURE_EXEMPTIONS` read as archived
 * only when unstamped; frozen stamped captures in `NON_HTML_STAMPED_ARCHIVES`
 * read as archived only while their stamp remains present and valid. Any other
 * stamped fixture is gated normally, and an unlisted unstamped one fails.
 */
export function readNonHtmlFixtureCaptures(dir: string): HtmlFixtureCapture[] {
  return readdirSync(dir)
    .filter((name) => /\.(json|txt)$/.test(logicalFixtureName(name)))
    .sort()
    .map((fixture) => {
      const path = join(dir, fixture);
      const header = readFixtureHeader(path, "chars");
      const capturedAt = header.match(CAPTURED_AT_HEADER_RE)?.[1] ?? null;
      const logicalName = logicalFixtureName(fixture);
      const archivedReason = capturedAt === null
        ? (NON_HTML_FIXTURE_EXEMPTIONS[logicalName] ?? null)
        : (NON_HTML_STAMPED_ARCHIVES[logicalName] ?? null);
      return {
        fixture,
        path,
        capturedAt,
        archivedReason,
        trimmedReason: null,
        refreshed: false,
      };
    });
}

function readAllFixtureCaptures(): HtmlFixtureCapture[] {
  const dir = dirname(HTML_FIXTURE_REFRESH_TARGETS[0].path);
  return [...readHtmlFixtureCaptures(dir), ...readNonHtmlFixtureCaptures(dir)];
}

export type HtmlFixtureAgeVerdict =
  | "fresh"
  | "archived"
  | "stale"
  | "valid-metadata"
  | "future"
  | "missing-captured-at"
  | "unparsable-captured-at";

export interface HtmlFixtureAgeFinding {
  readonly fixture: string;
  readonly verdict: HtmlFixtureAgeVerdict;
  readonly capturedAt: string | null;
  /** Whole days between the capture and `now`; negative for future captures. */
  readonly ageDays: number | null;
  /** Populated exactly when the verdict is a violation. */
  readonly violation: string | null;
}

export interface HtmlFixtureAgeReport {
  readonly findings: readonly HtmlFixtureAgeFinding[];
  readonly violations: readonly string[];
  readonly checkedCount: number;
  readonly failed: boolean;
}

function inspectCapture(
  capture: HtmlFixtureCapture,
  now: Date | null,
  maxAgeDays: number,
): HtmlFixtureAgeFinding {
  const archived = capture.archivedReason !== null;
  const base = { fixture: capture.fixture, capturedAt: capture.capturedAt };

  if (capture.capturedAt === null) {
    // An archived fixture states its own provenance in the archived reason;
    // a live one has no other record of when its markup was true.
    return archived
      ? { ...base, verdict: "archived", ageDays: null, violation: null }
      : {
          ...base,
          verdict: "missing-captured-at",
          ageDays: null,
          violation: `${capture.fixture}: missing captured-at header`,
        };
  }

  if (!CANONICAL_CAPTURE_RE.test(capture.capturedAt)) {
    return {
      ...base,
      verdict: "unparsable-captured-at",
      ageDays: null,
      violation:
        `${capture.fixture}: captured-at ${capture.capturedAt} is not a canonical UTC ` +
        `capture stamp (YYYY-MM-DDTHH:MM:SSZ)`,
    };
  }

  const capturedAtMs = Date.parse(capture.capturedAt);
  if (Number.isNaN(capturedAtMs) || new Date(capturedAtMs).toISOString().replace(/\.\d{3}Z$/, "Z") !== capture.capturedAt) {
    return {
      ...base,
      verdict: "unparsable-captured-at",
      ageDays: null,
      violation: `${capture.fixture}: unparsable captured-at timestamp ${capture.capturedAt}`,
    };
  }

  if (now === null) {
    return { ...base, verdict: archived ? "archived" : "valid-metadata", ageDays: null, violation: null };
  }

  const ageDays = Math.floor((now.getTime() - capturedAtMs) / DAY_MS);
  if (capturedAtMs > now.getTime()) {
    return {
      ...base,
      verdict: "future",
      ageDays,
      violation:
        `${capture.fixture}: captured-at ${capture.capturedAt} is after now ` +
        `(${now.toISOString()}); a capture cannot postdate the run that reads it`,
    };
  }

  if (archived) return { ...base, verdict: "archived", ageDays, violation: null };

  if (ageDays > maxAgeDays) {
    return {
      ...base,
      verdict: "stale",
      ageDays,
      violation:
        `${capture.fixture}: captured-at ${capture.capturedAt} is ${ageDays} days old ` +
        `(bound ${maxAgeDays})`,
    };
  }

  return { ...base, verdict: "fresh", ageDays, violation: null };
}

/**
 * A refresh target whose file is gone, archived, or hand-trimmed cannot age at
 * all, so a directory scan alone would report it as one fewer file and pass.
 * The scheduled owner therefore checks the exported inventory too.
 */
function inspectRefreshTargets(
  targets: readonly HtmlFixtureRefreshTarget[],
  captures: readonly HtmlFixtureCapture[],
): string[] {
  const names = new Set<string>();
  const duplicates: string[] = [];
  for (const { fixture } of captures) {
    const name = logicalFixtureName(fixture);
    if (names.has(name)) duplicates.push(`${name}: duplicate logical fixture name`);
    names.add(name);
  }
  if (duplicates.length > 0) return duplicates;
  const byFixture = new Map(captures.map((capture) => [logicalFixtureName(capture.fixture), capture]));
  return targets.flatMap((target) => {
    const capture = byFixture.get(logicalFixtureName(target.fixture));
    if (capture === undefined) {
      return [`${target.fixture}: listed for refresh but missing from the fixtures directory`];
    }
    if (capture.archivedReason !== null) {
      return [`${target.fixture}: archived but still listed for refresh, which would overwrite the frozen capture`];
    }
    if (capture.trimmedReason !== null) {
      return [`${target.fixture}: manually trimmed but still listed for refresh, which would overwrite the trim`];
    }
    return [];
  });
}

export function evaluateHtmlFixtureAges({
  captures,
  now,
  maxAgeDays = HTML_FIXTURE_MAX_AGE_DAYS,
  targets = HTML_FIXTURE_REFRESH_TARGETS,
  metadataOnly = false,
}: {
  captures: readonly HtmlFixtureCapture[];
  now: Date;
  maxAgeDays?: number;
  targets?: readonly HtmlFixtureRefreshTarget[];
  metadataOnly?: boolean;
}): HtmlFixtureAgeReport {
  const findings = captures.map((capture) => inspectCapture(capture, metadataOnly ? null : now, maxAgeDays));
  const violations = [
    ...findings.flatMap((finding) => (finding.violation === null ? [] : [finding.violation])),
    ...inspectRefreshTargets(targets, captures),
  ];
  return { findings, violations, checkedCount: findings.length, failed: violations.length > 0 };
}

export function runHtmlFixtureAgeCheck({
  captures,
  now = new Date(),
  maxAgeDays = HTML_FIXTURE_MAX_AGE_DAYS,
  targets = HTML_FIXTURE_REFRESH_TARGETS,
  metadataOnly = false,
  stdout = process.stdout,
  stderr = process.stderr,
}: {
  captures?: readonly HtmlFixtureCapture[];
  now?: Date;
  maxAgeDays?: number;
  targets?: readonly HtmlFixtureRefreshTarget[];
  metadataOnly?: boolean;
  stdout?: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
} = {}): 0 | 1 {
  const report = evaluateHtmlFixtureAges({
    captures: captures ?? readAllFixtureCaptures(),
    now,
    maxAgeDays,
    targets,
    metadataOnly,
  });
  return reportViolations({
    label: metadataOnly ? "check:html-fixture-metadata" : "check:html-fixture-age",
    heading: "Reserve HTML fixture capture violations",
    violations: report.violations,
    hint:
      "Recapture with `npm run refresh:html-fixtures` and commit the diff, or " +
      "freeze the capture with an `<!-- archived: why it is frozen -->` header (HTML) " +
      "or a NON_HTML_STAMPED_ARCHIVES / NON_HTML_FIXTURE_EXEMPTIONS entry (JSON and txt).",
    scannedCount: report.checkedCount,
    stdout,
    stderr,
  });
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { "metadata-only": { type: "boolean" } },
  });
  if (values.help) {
    process.stdout.write("Usage: check-html-fixture-age.ts [--metadata-only]\n");
    return;
  }
  process.exitCode = runHtmlFixtureAgeCheck({ metadataOnly: values["metadata-only"] === true });
});
