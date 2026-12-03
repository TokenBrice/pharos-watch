import type { Metadata } from "next";
import Link from "next/link";
import { FaqSection } from "@/components/faq-section";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { getFreezeExposureQualification, getFreezeFreeStablecoins } from "@/lib/freezewatch-subhubs";
import { buildPageMetadata } from "@/lib/page-metadata";
import { buildCurrentSafetyScoresPreview } from "@/lib/peg-hub-content";
import { SAFETY_SCORES_PREVIEW_MAX_ROWS } from "@/lib/safety-grade-snapshot";
import { BACKING_LABELS, CUSTODY_MODEL_LABELS, GOVERNANCE_LABELS, PEG_LABELS_SHORT } from "@shared/lib/classification";
import { formatIsoDate } from "@shared/lib/format";
import { buildStablecoinUrl } from "@shared/lib/urls";

const PATH = "/stablecoins/freeze-free/";
const TITLE = "Freeze-Free Stablecoins";
const DESCRIPTION = "Compare active stablecoins with a reviewed No verdict for direct holder-freeze controls and reserve-majority upstream exposure.";
const REVIEW_SCOPE = "Pharos’s review found no direct holder-freeze control and did not establish upstream freeze exposure for more than 50% of reserves.";
const RESERVE_LIMITS = "Collateral may still carry freeze exposure at or below that threshold, and incomplete reserve visibility can leave the share unresolved.";
const FAQ = [
  {
    question: "What does freeze-free mean in this directory?",
    answer: "The directory follows FreezeWatch’s reviewed No verdict for active stablecoins. Pharos checks holder-facing controls, qualifying parent dependencies and whether issuer- or custodian-controlled collateral exceeds half of measured external backing. Tokenized funds are excluded.",
  },
  {
    question: "Does the review guarantee censorship resistance?",
    answer: "No. Governance upgrades can change controls, and oracle dependencies or faults in the underlying protocol can still interrupt access, transfers or redemption. Pharos evaluates those risks separately through Safety Scores and the individual profiles.",
  },
  {
    question: "How does this list differ from FreezeWatch’s event history?",
    answer: "The directory follows reviewed contract and dependency evidence. FreezeWatch’s address checker searches recorded freeze, release, or wipe events on currently scanned contracts. An empty result does not establish reviewed-negative status.",
  },
] as const;

export const metadata: Metadata = buildPageMetadata({
  title: `${TITLE} by Reviewed Freeze Exposure`,
  description: DESCRIPTION,
  canonical: PATH,
});

function readDatedSafetyScores(coins: ReturnType<typeof getFreezeFreeStablecoins>) {
  const scoresById = new Map<string, string>();
  const assessedAtSec = Math.floor(Date.now() / 1000);
  let publicationDate: string | null = null;
  // The preview caps its row count, so each batch admits a bounded slice of this cohort.
  for (let offset = 0; offset < coins.length; offset += SAFETY_SCORES_PREVIEW_MAX_ROWS) {
    const preview = buildCurrentSafetyScoresPreview(
      PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"],
      coins.slice(offset, offset + SAFETY_SCORES_PREVIEW_MAX_ROWS),
      assessedAtSec,
    );
    if (!preview) continue;
    publicationDate = formatIsoDate(preview.publishedAtSec);
    for (const row of preview.rows) {
      const qualifiers = `${row.provisional ? " · provisional" : ""}${row.gradeHoldRawGrade ? " · grade held" : ""}`;
      scoresById.set(row.id, `${row.grade} (${row.score}/100)${qualifiers}`);
    }
  }
  return { scoresById, publicationDate };
}

export default function FreezeFreeStablecoinsPage() {
  const coins = getFreezeFreeStablecoins().sort((left, right) => left.name.localeCompare(right.name));
  const { scoresById, publicationDate } = readDatedSafetyScores(coins);
  return (
    <FeaturePageShell
      breadcrumbName={TITLE}
      path={PATH}
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Stablecoins", url: "/stablecoins/" },
        { name: TITLE, url: PATH },
      ]}
      backLink={{ href: "/stablecoins/", label: "Stablecoin directory" }}
      title={TITLE}
      leadParagraphs={[
        `This directory lists ${coins.length} active stablecoins. ${REVIEW_SCOPE} ${RESERVE_LIMITS}`,
        <>
          A negative review cannot guarantee absolute censorship resistance. Governance upgrades, oracle dependencies
          and underlying protocol risks are tracked separately in the{" "}
          <Link href="/safety-scores/" className="pharos-prose-link">Safety Scores</Link>.
        </>,
      ]}
    >
      <div className="overflow-x-auto rounded-xl border border-border/60">
        <table className="w-full text-left text-sm">
          <caption className="px-4 py-3 text-left font-medium">
            Stablecoins with a reviewed No verdict
            {publicationDate ? <> · Safety Scores published <time dateTime={publicationDate}>{publicationDate}</time></> : null}
          </caption>
          <thead className="border-y border-border/60 bg-muted/30">
            <tr>
              {["Stablecoin", "Peg", "Governance", "Backing", "Freeze exposure", "Safety Score", "Reserves and custody"].map((heading) => (
                <th key={heading} scope="col" className="px-4 py-2">{heading}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {coins.map((coin) => (
              <tr key={coin.id} className="align-top">
                <th scope="row" className="px-4 py-3 font-medium">
                  <Link href={buildStablecoinUrl(coin.id)} className="pharos-prose-link">{coin.name} ({coin.symbol})</Link>
                </th>
                <td className="px-4 py-3">{PEG_LABELS_SHORT[coin.flags.pegCurrency] ?? coin.flags.pegCurrency}</td>
                <td className="px-4 py-3">{GOVERNANCE_LABELS[coin.flags.governance]}</td>
                <td className="px-4 py-3">{BACKING_LABELS[coin.flags.backing]}</td>
                <td className="px-4 py-3">{getFreezeExposureQualification(coin) ?? "Reviewed No"}</td>
                <td className="px-4 py-3">
                  <Link href={buildStablecoinUrl(coin.id, "#report-card")} className="pharos-prose-link">
                    {scoresById.get(coin.id) ?? "Unavailable"}
                  </Link>
                </td>
                <td className="min-w-56 px-4 py-3">
                  {coin.collateral ?? "Reserve composition not recorded."}{" "}
                  <small className="block pt-1 text-muted-foreground">
                    {coin.custodyModel ? CUSTODY_MODEL_LABELS[coin.custodyModel] : "Custody model not recorded"}
                    {" · "}
                    <Link href={buildStablecoinUrl(coin.id, "#reserves")} className="pharos-prose-link">Reserves</Link>
                  </small>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="pharos-meta max-w-3xl">
        For recorded address interventions across supported contracts, use the{" "}
        <Link href="/freezewatch/" className="pharos-prose-link">FreezeWatch address checker</Link>.
        Each row links to the coin’s Safety Score and reserve evidence.
      </p>
      <FaqSection items={FAQ} includeJsonLd />
    </FeaturePageShell>
  );
}
