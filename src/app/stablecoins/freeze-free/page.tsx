import type { Metadata } from "next";
import Link from "next/link";
import { FaqSection } from "@/components/faq-section";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { getFreezeFreeStablecoins } from "@/lib/freezewatch-subhubs";
import { buildPageMetadata } from "@/lib/page-metadata";
import { formatSnapshotSafetyScoreLabel } from "@/lib/safety-grade-snapshot";
import { BACKING_LABELS, CUSTODY_MODEL_LABELS, GOVERNANCE_LABELS, PEG_LABELS } from "@shared/lib/classification";
import { buildStablecoinUrl } from "@shared/lib/urls";

const PATH = "/stablecoins/freeze-free/";
const TITLE = "Freeze-Free Stablecoins";
const DESCRIPTION = "Compare active stablecoins reviewed for direct, upstream and admin freeze controls, with dated Safety Scores and reserve and custody details.";
const FAQ = [
  {
    question: "What does freeze-free mean in this directory?",
    answer: "Pharos reviewed the stablecoin as having no identified direct, upstream, or admin freeze path. Unknown or unreviewed assets remain outside the table, as do pre-launch and retired assets and tokenized funds.",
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

export default function FreezeFreeStablecoinsPage() {
  const coins = getFreezeFreeStablecoins().sort((left, right) => left.name.localeCompare(right.name));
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
        `Pharos lists ${coins.length} active stablecoins reviewed as having no identified direct, upstream, or admin freeze path. Unknown or unreviewed assets and tokenized funds are excluded.`,
        <>
          A negative review cannot guarantee absolute censorship resistance. Governance upgrades, oracle dependencies
          and underlying protocol risks are tracked separately in the{" "}
          <Link href="/safety-scores/" className="pharos-prose-link">Safety Scores</Link>.
        </>,
      ]}
    >
      <div className="overflow-x-auto rounded-xl border border-border/60">
        <table className="w-full text-left text-sm">
          <caption className="px-4 py-3 text-left font-medium">Stablecoins with a reviewed negative freeze-control verdict</caption>
          <thead className="border-y border-border/60 bg-muted/30">
            <tr>
              {["Stablecoin", "Peg", "Governance", "Backing", "Dated Safety Score", "Reserves and custody"].map((heading) => (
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
                <td className="px-4 py-3">{PEG_LABELS[coin.flags.pegCurrency]}</td>
                <td className="px-4 py-3">{GOVERNANCE_LABELS[coin.flags.governance]}</td>
                <td className="px-4 py-3">{BACKING_LABELS[coin.flags.backing]}</td>
                <td className="px-4 py-3">{formatSnapshotSafetyScoreLabel(coin.id) ?? "Unavailable"}</td>
                <td className="min-w-56 px-4 py-3">
                  {coin.collateral ?? "Reserve composition not recorded."}{" "}
                  <small className="block pt-1 text-muted-foreground">
                    {coin.custodyModel ? CUSTODY_MODEL_LABELS[coin.custodyModel] : "Custody model not recorded"}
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
        Each profile links to the sources for its backing and control review.
      </p>
      <FaqSection items={FAQ} includeJsonLd />
    </FeaturePageShell>
  );
}
