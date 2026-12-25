import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { FaqSection } from "@/components/faq-section";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { FREEZEWATCH_SUBHUB_CONTENT as CONTENT, FREEZEWATCH_SUBHUBS } from "@/lib/freezewatch-subhubs";
import { buildPageMetadata } from "@/lib/page-metadata";
import { getResolvedBlacklistStatusLabel } from "@shared/lib/blacklist-status";
import { CUSTODY_MODEL_LABELS, EVENT_LABELS, lacksVerifiedReserveReport } from "@shared/lib/classification";
import { buildStablecoinUrl } from "@shared/lib/urls";
import FreezeWatchClient from "../client";
import { FreezeWatchRelatedLinks } from "../registry-block";

type PageProps = { params: Promise<{ coin: string }> };

export const dynamicParams = false;

export function generateStaticParams() {
  return FREEZEWATCH_SUBHUBS.map(({ slug }) => ({ coin: slug }));
}

async function requireSubhub(params: PageProps["params"]) {
  const { coin } = await params;
  return FREEZEWATCH_SUBHUBS.find(({ slug }) => slug === coin) ?? notFound();
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug, symbol, href } = await requireSubhub(params);
  return buildPageMetadata({
    title: `${symbol} Freeze History & Address Checker`,
    description: CONTENT[slug].description,
    canonical: href,
  });
}

export default async function FreezeWatchCoinPage({ params }: PageProps) {
  const subhub = await requireSubhub(params);
  const { coin, contracts, href, id, slug, symbol } = subhub;
  const content = CONTENT[slug];
  const name = `${symbol} FreezeWatch`;
  const eventTypes = contracts.some(({ events }) => events.includes("destroy"))
    ? "freeze, release or wipe"
    : "freeze or release";
  const reviewedAt = coin.blacklistabilityReview?.reviewedAt;
  const reserveReport = lacksVerifiedReserveReport(coin.proofOfReserves) ? undefined : coin.proofOfReserves;
  const reserveDate = reserveReport?.latestReport?.periodEnd;

  return (
    <FeaturePageShell
      breadcrumbName={name}
      path={href}
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "FreezeWatch", url: "/freezewatch/" },
        { name, url: href },
      ]}
      backLink={{ href: "/freezewatch/", label: "FreezeWatch cross-contract search" }}
      title={`${symbol} Freeze History & Address Checker`}
      leadParagraphs={[
        `Check recorded ${symbol} ${eventTypes} events on the contracts below. FreezeWatch’s main address checker searches across scanned assets.`,
      ]}
    >
      <FreezeWatchClient initialCoin={symbol} eventTypes={eventTypes} />
      <section aria-labelledby="freeze-control-heading" className="space-y-3">
        <h2 id="freeze-control-heading" className="pharos-section-title">{content.heading}</h2>
        <p className="text-sm text-muted-foreground">
          Reviewed address-freeze exposure for {coin.name} · {getResolvedBlacklistStatusLabel(id) ?? "Unknown"}
          {reviewedAt ? <> · reviewed <time dateTime={reviewedAt}>{reviewedAt}</time></> : null}
        </p>
        {content.facts.map((paragraph) => <p key={paragraph} className="pharos-meta max-w-3xl">{paragraph}</p>)}
        <p className="pharos-meta max-w-3xl">
          A verified empty address lookup means Pharos has no recorded {eventTypes} events on currently scanned contracts for {symbol}.
          Unsupported chains, non-emitting contracts and future actions fall outside that history. The live ledger uses Turnstile verification.
        </p>
        <p className="pharos-meta">
          <Link href={buildStablecoinUrl(id)} className="pharos-prose-link">{coin.name} profile and review sources</Link>
          {coin.custodyModel ? <> · {CUSTODY_MODEL_LABELS[coin.custodyModel]}</> : null}
          {reserveReport && reserveDate ? (
            <> · <a href={reserveReport.url} className="pharos-prose-link">{reserveReport.provider} reserve report</a> for <time dateTime={reserveDate}>{reserveDate}</time></>
          ) : null}
        </p>
      </section>
      <div className="overflow-x-auto rounded-xl border border-border/60">
        <table className="w-full text-left text-sm">
          <caption className="px-4 py-3 text-left font-medium">Scanned {symbol} contracts</caption>
          <thead className="border-y border-border/60 bg-muted/30">
            <tr>
              <th scope="col" className="px-4 py-2">Chain</th>
              <th scope="col" className="px-4 py-2">Contract address</th>
              <th scope="col" className="px-4 py-2">Events scanned</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {contracts.map(({ chainId, chainName, address, events }) => (
              <tr key={`${chainId}:${address}`}>
                <th scope="row" className="px-4 py-2 font-medium">{chainName}</th>
                <td className="px-4 py-2"><code>{address.startsWith("0x") ? address.toLowerCase() : address}</code></td>
                <td className="px-4 py-2">{events.map((event) => EVENT_LABELS[event]).join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <FaqSection items={content.faq} includeJsonLd />
      <FreezeWatchRelatedLinks current={slug} />
    </FeaturePageShell>
  );
}
