import Image from "next/image";
import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { ArrowUpRight, Building2, ExternalLink, Heart, KeyRound, Server, Share2, Star, Wallet, Wrench } from "lucide-react";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/copy-button";
import { FaqSection } from "@/components/faq-section";
import { FeatureHeroSplit, HeroMetricRow } from "@/components/feature-hero-split";
import type { FaqItem } from "@/lib/faq";
import { buildExplorerUrl } from "@shared/lib/explorer";
import { formatAddress, formatEventDate } from "@shared/lib/format";
import { CHAIN_META } from "@shared/types/chain-identity";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { fundingTransferId, type CostLineItem, type CostsFile, type Donation, type FundingChain } from "@shared/lib/funding/schema";
import type { DonationSummary, MonthlyFunding } from "@shared/lib/funding/helpers";
import {
  DONOR_API_KEY_DAYS_PER_MIN_USD,
  DONOR_API_KEY_MIN_USD,
  DONOR_API_KEY_RATE_LIMIT_PER_MINUTE,
} from "@shared/lib/ops-limits";
import {
  API_ACCESS_TELEGRAM_HANDLE,
  API_ACCESS_TELEGRAM_URL,
  API_PAGE_ANCHORS,
  COMMERCIAL_API_KEY_USD_PER_MONTH,
  DONOR_KEY_CLAIMS_OPEN,
  INSTITUTIONAL_API_KEY_USD_PER_MONTH,
} from "@shared/lib/public-api-contract";
import { DONOR_KEY_QUALIFYING_STABLECOINS } from "@shared/lib/funding/donor-eligibility";
import { computeCostsTotal, formatCoveragePct, isCommunityDonation } from "@shared/lib/funding/helpers";
import { resolveCompactLogoSrc } from "@/lib/logo-variants";
import { DonorListCard } from "./donor-list-table";
import { CostAllocation, CostMark, MonthlyFundingChart, formatUsdWhole } from "./funding-visuals";

const PHAROS_FUNDING_WALLET_DISPLAY = "0x5d698362EDb8AEa1C2b2483096BDeE3265D860DB";
const PHAROS_FUNDING_ENS = "pharos-watch.eth";
const PHAROS_FUNDING_QR_SRC = "/media/funding-wallet-qr.svg";
const GIVETH_URL = "https://giveth.io/project/pharos-watch:-transparent-stablecoins-analytics";
const GIVETH_WINTER_URL = "https://www.giveth.io/project/pharos-watch:-transparent-stablecoins-analytics?roundId=239";
const GIVETH_WINTER_CLOSE_AT = "2027-01-11T09:59:00Z";
const GITHUB_URL = "https://github.com/TokenBrice/pharos-watch";
const DWELLIR_POST_HREF = "/blog/dwellir-in-kind-sponsorship/";
const TWITTER_URL = "https://x.com/PharosWatch";
const TELEGRAM_GROUP_URL = "https://t.me/pharoswatchers";
const SUPPORTED_CHAINS: FundingChain[] = ["ethereum", "base", "optimism", "arbitrum", "polygon", "gnosis"];
// Floor to the nearest 10 so the share message reads as a round figure and stays
// honestly conservative as canonical-order grows.
const TRACKED_COUNT_FLOOR = Math.floor(CLIENT_TRACKED_STABLECOINS.length / 10) * 10;
const SUPPORTER_KEY_HREF = `/api/#${API_PAGE_ANCHORS.supporterKey}`;
const PARTNER_ACCESS_HREF = `/api/#${API_PAGE_ANCHORS.partnerAccess}`;
const QUALIFYING_LABELS = DONOR_KEY_QUALIFYING_STABLECOINS.map((coin) => coin.label);
// Past this many coins the inline list crowds the note; link to the full list on /api/ instead.
const MAX_INLINE_QUALIFYING_COINS = 6;
const QUALIFYING_COINS_TEXT =
  QUALIFYING_LABELS.length > 1
    ? `${QUALIFYING_LABELS.slice(0, -1).join(", ")} or ${QUALIFYING_LABELS[QUALIFYING_LABELS.length - 1]}`
    : (QUALIFYING_LABELS[0] ?? "");
const PHAROS_SHARE_MESSAGE = `Stablecoin risk data should be public infrastructure, not a private terminal. Pharos tracks ${TRACKED_COUNT_FLOOR}+ stablecoins with peg, safety, liquidity, depeg, blacklist, flow, yield, and dependency signals. MIT-licensed, practitioner-built, free to use. Help keep it open: https://pharos.watch/funding/`;
const SHARE_URL = "https://x.com/intent/tweet?text=" + encodeURIComponent(PHAROS_SHARE_MESSAGE);

/** The funding rule, stated once in the hero and expanded in the FAQ. */
const INDEPENDENCE_STATEMENT =
  "Funding never buys a score. Pharos takes no money for listings, reviews, ratings or placement, from issuers or anyone else. Paid service work for an issuer or its DAO, if any, is public, listed on this page and kept apart from that coin's score.";

// Brand-marked icons matching the footer (lucide has no X/Telegram icons).
function XIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}
function TelegramIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.820 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z" />
    </svg>
  );
}

function formatMonthYear(timestampSec: number): string {
  return new Date(timestampSec * 1000).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}

function formatMonthKey(monthKey: string): string {
  const [year, month] = monthKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}

export interface FundingHeroProps {
  summary: DonationSummary;
  months: readonly MonthlyFunding[];
  monthlyCostUsd: number;
  /** Founder ledger transfers plus founder-paid one-time costs. */
  founderUsd: number;
  founderTransferUsd?: number;
  founderOneTimeUsd?: number;
  ledgerUpdatedAt: number;
}

/**
 * One Beam hero: today's monthly running cost, who covers it (community
 * coverage this month and last full month, lifetime community and founder
 * support) and the monthly history as the drawn visual.
 */
export function FundingHero({
  summary,
  months,
  monthlyCostUsd,
  founderUsd,
  founderTransferUsd = 0,
  founderOneTimeUsd = 0,
  ledgerUpdatedAt,
}: FundingHeroProps) {
  const currentMonthCostUsd = months.find((month) => month.isCurrent)?.costUsd ?? monthlyCostUsd;
  const lastFullMonth = [...months].reverse().find((month) => !month.isCurrent) ?? null;
  const noCommunity = summary.lifetimeCommunityUsd === 0;
  const founderDetail = founderTransferUsd > 0 && founderOneTimeUsd > 0
    ? `${formatUsdWhole(founderTransferUsd)} direct + ${formatUsdWhole(founderOneTimeUsd)} redesign, plus unpaid work`
    : "plus unpaid maintenance";
  return (
    <FeatureHeroSplit
      ariaLabel="Funding overview"
      mobileSubBeforeVisual
      beamLabel="Monthly running cost"
      beamValue={formatUsdWhole(monthlyCostUsd)}
      universe={
        <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">
          What it takes to keep Pharos online, maintained and free to use, every month.
        </p>
      }
      subKicker="Who covers it"
      sub={
        <div className="space-y-4">
          <div className="divide-y divide-border/50">
            <HeroMetricRow
              label="Community, this month"
              value={noCommunity ? "Tracking begins" : formatCoveragePct(summary.currentMonthCommunityUsd, currentMonthCostUsd)}
              detail={`ledger of ${formatEventDate(ledgerUpdatedAt)}`}
            />
            {lastFullMonth ? (
              <HeroMetricRow
                label={`Community, ${lastFullMonth.label}`}
                value={lastFullMonth.costUsd == null ? "—" : formatCoveragePct(lastFullMonth.communityUsd, lastFullMonth.costUsd)}
                detail="of that month's cost"
              />
            ) : null}
            <HeroMetricRow
              label="Community since launch"
              value={noCommunity ? "Be the first" : formatUsdWhole(summary.lifetimeCommunityUsd)}
              detail={noCommunity ? undefined : `${summary.lifetimeCommunityDonorCount} supporters`}
            />
            <HeroMetricRow label="TokenBrice since launch" value={formatUsdWhole(founderUsd)} detail={founderDetail} />
            {summary.lifetimeRevenueUsd > 0 ? (
              <HeroMetricRow
                label="API revenue since launch"
                value={formatUsdWhole(summary.lifetimeRevenueUsd)}
                detail="paid partner keys"
              />
            ) : null}
          </div>
          <Button asChild size="lg" className="w-full gap-2 sm:w-auto">
            <a href="#how-to-support">
              <Heart className="h-4 w-4" aria-hidden="true" />
              Support Pharos
            </a>
          </Button>
        </div>
      }
      footer={<p className="text-sm leading-relaxed text-muted-foreground">{INDEPENDENCE_STATEMENT}</p>}
    >
      <MonthlyFundingChart months={months} />
    </FeatureHeroSplit>
  );
}

function CostGroup({ title, totalUsd, children }: { title: string; totalUsd?: number; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <div className="flex items-baseline justify-between gap-3 border-b border-border/50 pb-1.5">
        <h3 className="pharos-label">{title}</h3>
        {totalUsd == null ? null : (
          <span className="pharos-numeric text-xs text-muted-foreground">{formatUsdWhole(totalUsd)} / month</span>
        )}
      </div>
      {children}
    </section>
  );
}

function CostRow({
  item,
  amount,
  note,
}: {
  item: Pick<CostLineItem, "label" | "note" | "mark" | "category">;
  amount: ReactNode;
  note?: ReactNode;
}) {
  const renderedNote = note ?? item.note;
  return (
    <li className="flex items-start gap-3">
      <CostMark item={item} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-sm font-medium text-foreground">{item.label}</span>
          <span className="pharos-numeric shrink-0 text-sm text-foreground">{amount}</span>
        </div>
        {renderedNote ? <p className="text-xs text-muted-foreground">{renderedNote}</p> : null}
      </div>
    </li>
  );
}

/** Services donated in kind: a disclosure, not revenue (docs/funding-page.md#data-model). */
function InKindSponsor({ item }: { item: CostLineItem }) {
  if (!item.sponsor) return null;
  const { sponsor } = item;
  return (
    <div className="space-y-2.5 pharos-inset p-3.5">
      <div className="flex items-center justify-between gap-3">
        <a href={sponsor.url} target="_blank" rel="noopener noreferrer" className="shrink-0 rounded-sm">
          <Image src={sponsor.logo} alt={item.label} width={114} height={24} unoptimized />
        </a>
        <span className="text-right text-xs text-muted-foreground">{item.note}</span>
      </div>
      <p className="text-sm leading-relaxed">{sponsor.blurb}</p>
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {sponsor.announcement ? (
          <Link href={sponsor.announcement} className="underline underline-offset-2 hover:text-foreground">
            Read the announcement
          </Link>
        ) : null}
        <a
          href={sponsor.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground"
        >
          {new URL(sponsor.url).hostname.replace(/^www\./, "")}
          <ExternalLink aria-hidden="true" className="h-3 w-3" />
        </a>
      </p>
    </div>
  );
}

export interface CostBreakdownProps {
  items: CostLineItem[];
  pastItems?: CostsFile["past_items"];
  oneTime: CostsFile["one_time"];
  founderTransfers?: readonly Donation[];
  lastReviewedAt: number;
}

/**
 * Where the money goes: paid infrastructure as a share bar, the paid team,
 * ended recurring costs retained to explain historical monthly totals, lines
 * that cost nothing (in-kind sponsors first), one-time spend and direct
 * founder transfers kept outside the recurring and community totals. The
 * recurring total itself is the hero's beam.
 */
export function CostBreakdown({ items, pastItems = [], oneTime, founderTransfers = [], lastReviewedAt }: CostBreakdownProps) {
  const paidInfra = items.filter((item) => item.category === "infra" && item.usd_per_month > 0);
  const paidTeam = items.filter((item) => item.category === "team" && item.usd_per_month > 0);
  const free = items.filter((item) => item.usd_per_month === 0);
  const founderMark = items.find((item) => item.category === "team" && item.mark)?.mark;
  const sortedFounderTransfers = [...founderTransfers].sort((a, b) => b.block_timestamp - a.block_timestamp);
  const sum = (lines: readonly CostLineItem[]) => lines.reduce((total, item) => total + item.usd_per_month, 0);
  const reviewed = new Date(lastReviewedAt * 1000);

  return (
    <Card variant="shell">
      <CardHeader
        kicker="Where it goes"
        heading="Monthly costs"
        freshness={
          <>
            Costs reviewed <time dateTime={reviewed.toISOString().slice(0, 7)}>{formatMonthYear(lastReviewedAt)}</time>
          </>
        }
      />
      <CardContent className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="space-y-8">
          {paidInfra.length > 0 ? (
            <CostGroup title="Infrastructure" totalUsd={sum(paidInfra)}>
              <CostAllocation items={paidInfra} ariaLabel="Share of the monthly infrastructure cost" />
            </CostGroup>
          ) : null}
          {paidTeam.length > 0 ? (
            <CostGroup title="Team" totalUsd={sum(paidTeam)}>
              <ul className="space-y-3">
                {paidTeam.map((item) => <CostRow key={item.label} item={item} amount={formatUsdWhole(item.usd_per_month)} />)}
              </ul>
            </CostGroup>
          ) : null}
          {pastItems.length > 0 ? (
            <CostGroup title="Past recurring costs">
              <ul className="space-y-3">
                {pastItems.map((item) => {
                  const range = `${formatMonthKey(item.from)}-${formatMonthKey(item.to)}`;
                  return (
                    <CostRow
                      key={`${item.label}-${item.from}-${item.to}`}
                      item={{ label: item.label, category: item.category }}
                      note={item.note ? `${item.note} · ${range}` : range}
                      amount={
                        <span className="text-muted-foreground">
                          {formatUsdWhole(item.usd_per_month)} / mo
                        </span>
                      }
                    />
                  );
                })}
              </ul>
            </CostGroup>
          ) : null}
        </div>
        <div className="space-y-8">
          {free.length > 0 ? (
            <CostGroup title="Covered at no cost">
              <div id="in-kind-supporters" className="space-y-3">
                {free.filter((item) => item.sponsor).map((item) => <InKindSponsor key={item.label} item={item} />)}
                <ul className="space-y-3">
                  {free.filter((item) => !item.sponsor).map((item) => <CostRow key={item.label} item={item} amount="$0" />)}
                </ul>
              </div>
            </CostGroup>
          ) : null}
          {oneTime.length > 0 ? (
            <CostGroup title="One-time, outside the monthly cost">
              <ul className="space-y-3">
                {oneTime.map((cost) => (
                  <CostRow
                    key={cost.label}
                    item={{ label: cost.label, category: "team", mark: cost.mark }}
                    note={
                      cost.vendor ? (
                        <>
                          {cost.vendor_url ? (
                            <a
                              href={cost.vendor_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="underline underline-offset-2 hover:text-foreground"
                            >
                              {cost.vendor}
                            </a>
                          ) : (
                            cost.vendor
                          )}
                          {" · Paid by TokenBrice"}
                        </>
                      ) : (
                        "Paid by TokenBrice"
                      )
                    }
                    amount={formatUsdWhole(cost.usd)}
                  />
                ))}
              </ul>
            </CostGroup>
          ) : null}
          {sortedFounderTransfers.length > 0 ? (
            <CostGroup title="Founder funding, outside community totals">
              <ul className="space-y-3">
                {sortedFounderTransfers.map((transfer) => {
                  const explorerUrl = buildExplorerUrl({ chainKey: transfer.chain, entityType: "tx", value: transfer.tx_hash });
                  const chainName = CHAIN_META[transfer.chain]?.name ?? transfer.chain;
                  const amount = formatUsdWhole(transfer.usd_at_receipt);
                  return (
                    <CostRow
                      key={fundingTransferId(transfer.chain, transfer.tx_hash, transfer.transfer_discriminator)}
                      item={{ label: "Direct treasury transfer", category: "team", mark: founderMark }}
                      note={`${transfer.display} · ${formatEventDate(transfer.block_timestamp)} · ${transfer.asset_symbol} on ${chainName}`}
                      amount={
                        explorerUrl ? (
                          <a
                            href={explorerUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`${amount} founder transfer from ${transfer.display}: view the transaction`}
                            className="inline-flex items-center gap-1 underline-offset-2 hover:underline"
                          >
                            {amount}
                            <ArrowUpRight aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
                          </a>
                        ) : (
                          amount
                        )
                      }
                    />
                  );
                })}
              </ul>
            </CostGroup>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

export interface DonorListProps {
  donations: Donation[];
  lastUpdatedAt: number;
  /** Rows shown before the "show all" fold. Default 10. */
  limit?: number;
}

export function DonorList({ donations, lastUpdatedAt, limit = 10 }: DonorListProps) {
  const community = donations.filter(isCommunityDonation);
  return <DonorListCard community={community} lastUpdatedAt={lastUpdatedAt} limit={limit} />;
}

export interface SupportCtasProps {
  nowSec: number;
  /** Recurring cost lines used to derive concrete "what a donation covers" anchors. */
  items?: readonly CostLineItem[];
}

function SupportAnchorsStrip({ items }: { items: readonly CostLineItem[] }) {
  const paid = items.filter((item) => item.usd_per_month >= 5).sort((a, b) => b.usd_per_month - a.usd_per_month);
  const total = computeCostsTotal(items);
  if (paid.length === 0 || total <= 0) return null;
  const featured = paid.slice(0, 3).sort((a, b) => a.usd_per_month - b.usd_per_month);
  const anchors = [
    ...featured.map((item) => ({
      amount: formatUsdWhole(item.usd_per_month),
      label: `1 month of ${item.label}`,
    })),
    {
      amount: formatUsdWhole(total),
      label: "1 full month of Pharos",
    },
  ];
  return (
    <div className="space-y-2">
      <p className="pharos-label text-muted-foreground">What your support covers</p>
      <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {anchors.map((anchor) => (
          <div key={anchor.label} className="pharos-inset flex flex-col gap-0.5 px-3.5 py-2.5">
            <dt className="text-xs text-muted-foreground">{anchor.label}</dt>
            <dd className="pharos-numeric text-base font-semibold text-foreground">{anchor.amount}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function SupportCtas({ items, nowSec }: SupportCtasProps) {
  return (
    <section id="how-to-support" className="scroll-mt-20">
      <Card variant="shell">
        <CardHeader kicker="Get involved" heading="How to support" />
        <CardContent className="space-y-6">
          {items ? <SupportAnchorsStrip items={items} /> : null}
          {nowSec * 1000 < Date.parse(GIVETH_WINTER_CLOSE_AT) ? <WinterRoundTile /> : null}
          <div className="grid gap-4 lg:grid-cols-2">
            <PrimaryGivethTile />
            <WalletTile />
          </div>
          <SupporterKeyNote />
          <div className="grid gap-3 md:grid-cols-2">
            <FundingPathTile
              icon={Building2}
              title="Building a commercial product on Pharos data?"
              href={PARTNER_ACCESS_HREF}
              linkLabel="See partner keys"
            >
              Partner keys are free for non-commercial open-source public goods and academic research, $
              {COMMERCIAL_API_KEY_USD_PER_MONTH} per month for commercial products, and from $
              {INSTITUTIONAL_API_KEY_USD_PER_MONTH.toLocaleString("en-US")} per month for institutional teams.
            </FundingPathTile>
            <FundingPathTile
              icon={Server}
              title="Run infrastructure Pharos uses?"
              href={DWELLIR_POST_HREF}
              linkLabel="How Dwellir does it"
            >
              Data, RPC and hosting providers can sponsor a plan in kind. Sponsors are credited on this page and never
              influence a score; message{" "}
              <a href={API_ACCESS_TELEGRAM_URL} target="_blank" rel="noopener noreferrer" className="pharos-prose-link">
                @{API_ACCESS_TELEGRAM_HANDLE}
              </a>{" "}
              to talk.
            </FundingPathTile>
          </div>
          <div className="space-y-2">
            <p className="pharos-label text-muted-foreground">Other ways to help</p>
            <div className="flex flex-wrap gap-2">
              <SocialButton icon={Share2} label="Share Pharos" href={SHARE_URL} />
              <SocialButton icon={Star} label="Star on GitHub" href={GITHUB_URL} />
              <SocialButton icon={Wrench} label="Issues / PRs" href={`${GITHUB_URL}/issues`} />
              <SocialButton icon={XIcon} label="@PharosWatch" href={TWITTER_URL} />
              <SocialButton icon={TelegramIcon} label="@pharoswatchers" href={TELEGRAM_GROUP_URL} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Found bad data or a broken view? The feedback form on any stablecoin detail page goes straight to the
            maintainer.
          </p>
        </CardContent>
      </Card>
    </section>
  );
}

function FundingPathTile({
  icon: Icon,
  title,
  href,
  linkLabel,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  href: string;
  linkLabel: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 pharos-inset p-4">
      <div className="flex items-center gap-2">
        <Icon className="h-4 w-4 shrink-0 text-foreground" />
        <p className="text-sm font-semibold text-foreground">{title}</p>
      </div>
      <p className="text-sm leading-relaxed text-muted-foreground">{children}</p>
      <Link href={href} className="pharos-prose-link mt-auto text-sm text-foreground">
        {linkLabel}
      </Link>
    </div>
  );
}

function SupporterKeyNote() {
  return (
    <div className="flex flex-col gap-2 pharos-inset p-4 sm:flex-row sm:items-start sm:gap-3">
      <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-foreground" aria-hidden="true" />
      <div className="space-y-1">
        <p className="text-sm font-semibold text-foreground">Supporter API key</p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          A direct wallet transfer of ${DONOR_API_KEY_MIN_USD}+ in{" "}
          {QUALIFYING_LABELS.length > MAX_INLINE_QUALIFYING_COINS ? (
            <Link href={SUPPORTER_KEY_HREF} className="pharos-prose-link">
              one of {QUALIFYING_LABELS.length} reviewed A- or B-grade stablecoins
            </Link>
          ) : (
            `${QUALIFYING_COINS_TEXT} (currently graded A or B)`
          )}{" "}
          from a wallet you can sign with (direct wallet transfers only, not Giveth, ETH, or an exchange withdrawal)
          earns a personal, non-commercial key with {DONOR_API_KEY_RATE_LIMIT_PER_MINUTE} requests per minute,{" "}
          {DONOR_API_KEY_DAYS_PER_MIN_USD} days of access per ${DONOR_API_KEY_MIN_USD}:{" "}
          <Link href={SUPPORTER_KEY_HREF} className="pharos-prose-link">
            claim it on the API page
          </Link>
          . {DONOR_KEY_CLAIMS_OPEN
            ? "The donor list is updated every Sunday and grades are checked at claim time."
            : "Claims are paused. Eligibility will use Safety Score grades at claim time."}
        </p>
      </div>
    </div>
  );
}

// Temporary campaign: remove after the round closes on 2027-01-11 at 09:59 UTC.
function WinterRoundTile() {
  return (
    <div className="flex flex-col gap-4 pharos-inset p-5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-2">
        <p className="pharos-label text-muted-foreground">Matching round</p>
        <p className="text-base font-semibold text-foreground">Giveth Winter Round</p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Donations of $1 or more via Giveth on eligible networks can qualify for quadratic funding.
          Use Giveth&apos;s Check Eligibility before{" "}
          <time dateTime={GIVETH_WINTER_CLOSE_AT}>January 11, 2027 at 09:59 UTC</time>.
          Direct wallet transfers do not count toward matching.
        </p>
      </div>
      <Button
        asChild
        className="min-h-10 w-full shrink-0 justify-between bg-foreground text-background hover:bg-foreground/90 sm:w-auto"
      >
        <a href={GIVETH_WINTER_URL} target="_blank" rel="noopener noreferrer">
          Donate in the Winter Round
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      </Button>
    </div>
  );
}

function PrimaryGivethTile() {
  return (
    <div className="flex h-full flex-col gap-3 pharos-inset p-5">
      <div className="flex items-center gap-2">
        <Heart className="h-4 w-4 text-foreground" aria-hidden="true" />
        <p className="pharos-label text-muted-foreground">Recurring support</p>
      </div>
      <p className="text-base font-semibold text-foreground">Recurring via Giveth</p>
      <p className="text-sm text-muted-foreground leading-relaxed">
        The strongest long-term signal: a recurring stream gives Pharos predictable runway while the website stays
        free for everyone. Streams run on Optimism or Base and appear on the supporter list as one &ldquo;via
        Giveth&rdquo; entry.
      </p>
      <p className="text-xs text-muted-foreground leading-relaxed">
        Giveth streams support Pharos but do not unlock the supporter API key.
      </p>
      <div className="mt-auto pt-2">
        <Button
          asChild
          className="min-h-10 w-full justify-between bg-foreground text-background hover:bg-foreground/90 sm:w-auto"
        >
          <a href={GIVETH_URL} target="_blank" rel="noopener noreferrer">
            Set up Giveth support
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </Button>
      </div>
    </div>
  );
}

function WalletTile() {
  return (
    <div id="direct-wallet" className="flex h-full scroll-mt-24 flex-col gap-3 pharos-inset p-5">
      <div className="flex items-center gap-2">
        <Wallet className="h-4 w-4 text-foreground" aria-hidden="true" />
        <p className="pharos-label text-muted-foreground">Direct transfer · Supporter API key</p>
      </div>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <p className="font-mono text-base font-semibold text-foreground">{PHAROS_FUNDING_ENS}</p>
            <CopyButton text={PHAROS_FUNDING_ENS} />
          </div>
          <div className="flex items-center gap-2 rounded-md border border-border/60 bg-background px-3 py-1.5">
            <span className="flex-1 truncate font-mono text-xs">{formatAddress(PHAROS_FUNDING_WALLET_DISPLAY)}</span>
            <CopyButton text={PHAROS_FUNDING_WALLET_DISPLAY} />
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Same Safe address on every supported chain; Base and Gnosis have the lowest gas. ETH, stablecoins, and
            other ERC-20s are accepted. For a supporter API key, send ${DONOR_API_KEY_MIN_USD}+ in a reviewed A- or
            B-grade stablecoin directly from a wallet you control (not Giveth or ETH).
          </p>
        </div>
        <figure className="flex shrink-0 flex-col items-center gap-1 self-center sm:self-start">
          <div className="rounded-lg border border-border/60 bg-white p-1.5 shadow-xs">
            <Image
              src={PHAROS_FUNDING_QR_SRC}
              alt={`QR code for ${PHAROS_FUNDING_ENS} (${PHAROS_FUNDING_WALLET_DISPLAY})`}
              width={92}
              height={92}
              unoptimized
              className="block size-[92px]"
            />
          </div>
          <figcaption className="text-3xs text-muted-foreground">Scan to send</figcaption>
        </figure>
      </div>
      <div className="mt-auto flex flex-wrap gap-1.5 pt-1">
        {SUPPORTED_CHAINS.map((c) => {
          const meta = CHAIN_META[c];
          return (
            <span
              key={c}
              className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-3xs"
            >
              {meta?.logoPath ? <Image src={resolveCompactLogoSrc(meta.logoPath, 12)!} alt="" width={12} height={12} /> : null}
              {meta?.name ?? c}
            </span>
          );
        })}
      </div>
    </div>
  );
}

function SocialButton({
  icon: Icon,
  label,
  href,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  href: string;
}) {
  return (
    <Button asChild variant="outline" size="sm">
      <a href={href} target="_blank" rel="noopener noreferrer">
        <Icon className="h-3.5 w-3.5" />
        {label}
        <ExternalLink className="h-3 w-3 opacity-60" />
      </a>
    </Button>
  );
}

const FUNDING_FAQ_ITEMS: readonly FaqItem[] = [
  {
    question: "Why does Pharos ask for support?",
    answer:
      "Independent stablecoin analytics has real data, infrastructure, and research costs. Support keeps the website free for everyone instead of making risk analysis available only through private terminals.",
  },
  {
    question: "Does funding affect Safety Scores?",
    answer:
      "No. Pharos takes no money for listings, reviews, ratings or placement, from issuers or anyone else. If Pharos does paid service work for an issuer or its DAO, it is public, listed on this page, and kept apart from that coin's score. The scoring code and methodology are open, so anyone can check.",
  },
  {
    question: "How will Pharos stay funded?",
    answer:
      "From three sources: community donations, paid API access for commercial products, and infrastructure sponsored in kind. The website stays free for everyone, with no paywall.",
  },
  {
    question: "Is my donation tax-deductible?",
    answer:
      "No. Pharos is not a registered charity. Giveth donations may qualify in some jurisdictions; check Giveth's documentation.",
  },
  {
    question: "What do supporters get?",
    answer:
      `A place on the supporter list. A direct wallet donation of $${DONOR_API_KEY_MIN_USD} or more in reviewed A- or B-grade stablecoins from a wallet you can sign with (not Giveth or ETH) also earns a personal, non-commercial supporter API key: ${DONOR_API_KEY_DAYS_PER_MIN_USD} days of access per $${DONOR_API_KEY_MIN_USD}, extended by signing again after a later donation. [See the API page](${SUPPORTER_KEY_HREF}). The donor list is updated every Sunday and grades are checked at claim time. Commercial products use a [partner key](${PARTNER_ACCESS_HREF}).`,
  },
  {
    question: "Can I help without donating?",
    answer:
      "Yes. Share Pharos, star the MIT-licensed repo, open issues for bad data, join Telegram, or contribute code and research.",
  },
  {
    question: "What does support make possible?",
    answer:
      "More stablecoins covered, faster fixes when data breaks, clearer risk explanations, and a public reference that analysts, builders, and users can check before trusting a peg.",
  },
];

function renderFundingFaqAnswer(answer: string): ReactNode {
  const parts: ReactNode[] = [];
  const linkPattern = /\[([^\]]+)\]\(([^)]+)\)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(answer)) !== null) {
    if (match.index > lastIndex) {
      parts.push(answer.slice(lastIndex, match.index));
    }
    parts.push(
      <Link key={`${match[2]}-${match.index}`} href={match[2]} className="pharos-prose-link">
        {match[1]}
      </Link>,
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < answer.length) {
    parts.push(answer.slice(lastIndex));
  }
  return parts.length === 1 ? parts[0] : <Fragment>{parts}</Fragment>;
}

export function FundingFaq() {
  return (
    <FaqSection
      items={FUNDING_FAQ_ITEMS}
      title="Funding FAQ"
      includeJsonLd
      renderAnswer={renderFundingFaqAnswer}
    />
  );
}
