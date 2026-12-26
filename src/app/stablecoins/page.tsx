import type { Metadata } from "next";
import Link from "next/link";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { FeaturePageShell } from "@/components/feature-page-shell";
import { IntentLink } from "@/components/intent-link";
import { JsonLdScript } from "@/components/json-ld-script";
import { buildPageMetadata } from "@/lib/page-metadata";
import { buildCollectionItemListJsonLd, safeJsonLd } from "@/lib/json-ld";
import { buildPublicDatasetMirrorJsonLd } from "@/lib/analytics-dataset-json-ld";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import { CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { HEADLINE_STABLECOIN_COUNT } from "@/lib/universe-vocabulary";
import {
  BACKING_TAXONOMY_PAGES,
  GOVERNANCE_TAXONOMY_PAGES,
  INFRASTRUCTURE_TAXONOMY_PAGES,
} from "@/lib/stablecoin-taxonomy";
import { PEG_TAXONOMY_PAGES, PRE_LAUNCH_PEG_TAXONOMY_PAGES } from "@/lib/peg-taxonomy";

const TOTAL = HEADLINE_STABLECOIN_COUNT;

interface TaxonomyLinkPage {
  href: string;
  title: string;
  coins: readonly { id: string }[];
}

/**
 * The universe an axis's member counts cover, from the members themselves:
 * peg hubs exclude tokenized funds while backing and governance hubs keep the
 * full active registry, so each axis names what its counts add up to.
 */
function describeAxisUniverse(children: readonly TaxonomyLinkPage[], overlapping: boolean): string {
  const members = new Set(children.flatMap((page) => page.coins.map((coin) => coin.id)));
  const funds = [...members].filter(isTokenizedFundId).length;
  const covered = `${members.size - funds} active stablecoins${funds > 0 ? ` and ${funds} tokenized funds` : ""}`;
  return overlapping ? `Covers ${covered}; a coin can sit in several cohorts.` : `Covers ${covered}.`;
}

interface TaxonomyAxis {
  href?: string;
  label: string;
  children: readonly TaxonomyLinkPage[];
  /** Members can sit in several cohorts, so the counts do not add up to the universe. */
  overlapping?: true;
  /** Pre-launch-only hubs: listed after the axis, badged, and outside its active universe. */
  upcoming?: readonly TaxonomyLinkPage[];
}

const TAXONOMY_AXES: readonly TaxonomyAxis[] = [
  { label: "By peg currency", children: PEG_TAXONOMY_PAGES, upcoming: PRE_LAUNCH_PEG_TAXONOMY_PAGES },
  { href: "/stablecoins/backing/", label: "By backing type", children: BACKING_TAXONOMY_PAGES },
  { href: "/stablecoins/governance/", label: "By governance model", children: GOVERNANCE_TAXONOMY_PAGES },
  { href: "/stablecoins/infrastructure/", label: "By shared infrastructure", children: INFRASTRUCTURE_TAXONOMY_PAGES, overlapping: true },
];

const AXES = TAXONOMY_AXES.map((axis) => ({
  ...axis,
  universe: describeAxisUniverse(axis.children, axis.overlapping === true),
}));

const taxonomyItems = AXES.flatMap((axis) => [...axis.children, ...(axis.upcoming ?? [])]);

const PROFILE_GROUPS = Array.from(
  CLIENT_TRACKED_STABLECOINS.reduce((groups, coin) => {
    const initial = coin.name.trim().charAt(0).toUpperCase();
    const label = /^[A-Z]$/.test(initial) ? initial : "0–9";
    const group = groups.get(label) ?? [];
    group.push(coin);
    groups.set(label, group);
    return groups;
  }, new Map<string, Array<(typeof CLIENT_TRACKED_STABLECOINS)[number]>>()),
)
  .sort(([left], [right]) => left.localeCompare(right))
  .map(([label, coins]) => ({
    label,
    coins: coins.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)),
  }));

export const metadata: Metadata = buildPageMetadata({
  title: "Stablecoins by Peg, Backing, Governance & Infrastructure",
  description: `Browse ${TOTAL} active stablecoins sorted by peg currency, collateral backing, governance model, and shared infrastructure.`,
  canonical: "/stablecoins/",
});

export default function StablecoinsHubPage() {
  return (
    <FeaturePageShell
      breadcrumbName="Stablecoins"
      path="/stablecoins/"
      breadcrumbItems={[
        { name: "Home", url: "/" },
        { name: "Stablecoins", url: "/stablecoins/" },
      ]}
      title="Stablecoins"
      leadParagraphs={[
        <>
          {`Browse every stablecoin profile Pharos tracks, or narrow the ${TOTAL} active stablecoins by peg currency, backing type, governance model, and shared infrastructure. For the design-family view (how each coin keeps its peg), see the `}
          <IntentLink
            href="/learn/mechanisms/"
            className="pharos-prose-link"
          >
            mechanism explainer
          </IntentLink>
          {" or browse "}
          <IntentLink href="/stablecoins/freeze-free/" className="pharos-prose-link">
            stablecoins with a negative freeze-control review
          </IntentLink>
          {"."}
        </>,
      ]}
      preface={
        <JsonLdScript
          json={safeJsonLd([
              ...buildCollectionItemListJsonLd({
                url: `${SITE_URL}/stablecoins/`,
                name: "Stablecoin Taxonomies",
                itemListName: "Stablecoin taxonomy hubs",
                itemListDescription: AXES.map((axis) => `${axis.label}: ${axis.universe}`).join(" "),
                entries: taxonomyItems.map((page) => ({
                  name: page.title,
                  url: `${SITE_URL}${page.href}`,
                })),
              }),
              buildPublicDatasetMirrorJsonLd("top-stablecoins"),
            ])}
        />
      }
    >
      <div className="space-y-10">
        {AXES.map((axis) => (
          <section key={axis.label} aria-label={axis.label} className="space-y-3">
            <h2 className="text-lg font-semibold tracking-tight text-foreground">
              {axis.href ? (
                <IntentLink href={axis.href} className="pharos-focus-ring rounded-sm underline-offset-4 hover:underline">
                  {axis.label}
                </IntentLink>
              ) : (
                axis.label
              )}
            </h2>
            <p className="text-xs text-muted-foreground">{axis.universe}</p>
            <ul className="grid gap-x-10 sm:grid-cols-2 lg:grid-cols-3">
              {axis.children.map((page) => (
                <li key={page.href}>
                  <IntentLink
                    href={page.href}
                    className="pharos-focus-ring flex items-baseline justify-between gap-4 border-t border-border/40 py-3 text-sm transition-colors hover:bg-muted/30"
                  >
                    <span className="font-medium text-foreground">{page.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      <span className="pharos-numeric">{page.coins.length}</span> active
                    </span>
                  </IntentLink>
                </li>
              ))}
              {axis.upcoming?.map((page) => (
                <li key={page.href}>
                  <IntentLink
                    href={page.href}
                    className="pharos-focus-ring flex items-baseline justify-between gap-4 border-t border-dashed border-border/50 py-3 text-sm transition-colors hover:bg-muted/30"
                  >
                    <span className="font-medium text-foreground">{page.title}</span>
                    <span className="inline-flex shrink-0 items-baseline gap-1.5 text-xs text-muted-foreground">
                      <span className="pharos-numeric">{page.coins.length}</span>
                      <span className="rounded-full border border-border/60 px-1.5 text-2xs uppercase tracking-wide">upcoming</span>
                    </span>
                  </IntentLink>
                </li>
              ))}
            </ul>
          </section>
        ))}

        <section className="space-y-3" aria-labelledby="stablecoin-profile-directory-heading">
          <div className="space-y-1.5">
            <h2 id="stablecoin-profile-directory-heading" className="pharos-label">
              Stablecoin list
            </h2>
            <p className="text-sm text-muted-foreground">
              Open any tracked profile for its static identity, risk research, peg history, liquidity, and dependencies.
            </p>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {PROFILE_GROUPS.map((group) => (
              <DisclosurePanel
                key={group.label}
                variant="band"
                className="bg-muted/20"
                contentClassName="border-border/40 px-4 py-2"
                summary={
                  <>
                    {group.label} · <span className="pharos-numeric">{group.coins.length}</span>{" "}
                    {group.coins.length === 1 ? "profile" : "profiles"}
                  </>
                }
              >
                <ul>
                  {group.coins.map((coin) => (
                    <li key={coin.id}>
                      <Link
                        href={buildStablecoinUrl(coin.id)}
                        prefetch={false}
                        className="pharos-focus-ring flex items-baseline justify-between gap-3 rounded-sm py-1.5 text-sm underline-offset-4 hover:underline"
                      >
                        <span className="font-medium text-foreground">{coin.name}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">{coin.symbol}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </DisclosurePanel>
            ))}
          </div>
        </section>
      </div>
    </FeaturePageShell>
  );
}
