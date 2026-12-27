// Nightly tier: PR coverage retained by src/lib/__tests__/cross-surface-projection-parity.test.ts
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import { FREEZE_STATUS_TAXONOMY, NO_VERIFIED_RESERVE_REPORT_LABEL, lacksVerifiedReserveReport, normalizeFreezeStatusFromReview } from "@shared/lib/classification";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { STATIC_COMPARISON_PAGES, buildComparisonAtAGlanceRows, buildComparisonEvidenceRows } from "@/lib/compare-pages";
import { buildStablecoinFaqItems } from "@/components/stablecoin-detail/static-seo-content";
import { buildStablecoinDetailDescription } from "@/lib/page-metadata";
import { buildPegAtAGlanceRows } from "@/lib/peg-hub-content";
import { projectBlacklistable } from "@/lib/screener-filters";
import { buildStablecoinDatasetJsonLd } from "@/lib/stablecoin-detail-json-ld";
import { renderStablecoinDetail } from "../../../scripts/lib/markdown-renderers";

const llms = new Map(readFileSync("public/llms.txt", "utf8").split("\n").map((line) => [/\/stablecoin\/([^/]+)\/\)/.exec(line)?.[1], line]));

it("aligns freeze, redemption, reserve, peg and chain facts for every active coin", () => {
  const drift: string[] = [];
  for (const coin of ACTIVE_STABLECOINS) {
    const check = (ok: boolean, fact: string) => { if (!ok) drift.push(`${coin.id}: ${fact}`); };
    const hub = buildPegAtAGlanceRows(coin.flags.pegCurrency, [CLIENT_TRACKED_META_BY_ID.get(coin.id)!]).rows[0]!;
    const markdown = renderStablecoinDetail(coin.id), jsonLd = JSON.stringify(buildStablecoinDatasetJsonLd(coin));
    const answer = buildStablecoinFaqItems(coin).find(i => i.question.startsWith("How do you redeem"))?.answer ?? "";
    check(markdown.includes(answer), "redemption FAQ");
    for (const { label, left, leftSources } of buildComparisonEvidenceRows({ ...STATIC_COMPARISON_PAGES[0]!, left: coin })) {
      if (!left || !/redemption/i.test(label)) continue;
      const qualified = label.includes("eligibility") && answer.startsWith("Under the route Pharos reviewed,");
      check(qualified || answer.includes(left) || (left.startsWith("Route suspended") && answer.includes("as suspended")), label);
      check(!!leftSources?.every(s => markdown.includes(s.href)), label + " sources");
    }
    const status = getResolvedBlacklistStatus(coin.id), freeze = normalizeFreezeStatusFromReview(status);
    check(hub.freeze === (freeze ? FREEZE_STATUS_TAXONOMY[freeze].pegHubLabel : "Not reviewed"), "freeze hub");
    check(projectBlacklistable(status) === (freeze && FREEZE_STATUS_TAXONOMY[freeze].bucketKey), "freeze screener");
    check(hub.chains === String(new Set(coin.contracts?.map((c) => c.chain)).size || "Not recorded"), "chain count");
    check(markdown.includes(coin.flags.navToken ? "**NAV reference:**" : "**Peg:**"), "peg wording");
    check(!coin.flags.navToken || !/pegged to/.test(llms.get(coin.id) ?? ""), "llms peg wording");
    if (!coin.proofOfReserves) continue;
    const unverified = lacksVerifiedReserveReport(coin.proofOfReserves);
    check((hub.reserveEvidence === NO_VERIFIED_RESERVE_REPORT_LABEL) === unverified, "reserve hub");
    check(!unverified || !jsonLd.includes('"citation"'), "reserve citation");
    check(!unverified || !/real-time (reserve|proof)/i.test(buildStablecoinDetailDescription(coin)), "reserve description");
  }
  for (const page of STATIC_COMPARISON_PAGES) {
    const rows = new Map(buildComparisonAtAGlanceRows(page).map((row) => [row.label, row]));
    for (const side of ["left", "right"] as const) {
      const coin = page[side], chains = new Set(coin.contracts?.map((c) => c.chain)).size;
      if (chains > 0 && parseInt(rows.get("Tracked chains")![side], 10) !== chains) drift.push(`${page.slug}: ${side} chains`);
      if (coin.flags.navToken !== /NAV$/.test(rows.get("Peg target")![side])) drift.push(`${page.slug}: ${side} peg`);
    }
  }
  expect(drift).toEqual([]);
}, 60_000);
