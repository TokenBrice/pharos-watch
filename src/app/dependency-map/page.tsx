import Link from "next/link";
import { ChartSkeleton } from "@/components/chart-skeleton";
import { FaqSection } from "@/components/faq-section";
import { createClientFeaturePage } from "@/lib/client-feature-page";
import { buildDependencyGraphEdges, filterDependencyGraphEdgesToLive } from "@shared/lib/dependency-graph";
import { CANONICAL_ENTITIES } from "@shared/lib/entities";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import content from "./content.json";

const UPSTREAM_PREVIEW_LIMIT = 8;
const DEPENDENT_EXAMPLE_LIMIT = 3;

/**
 * Direct dependents per upstream coin in the authored registry graph (reviewed
 * reserve links, variant parents, declared wrapper and mechanism links), the
 * same static view the coverage audit reconciles against. The live map draws
 * the published Safety Score graph; this summary never feeds it.
 */
function buildAuthoredUpstreamHubs() {
  const activeIds = new Set(ACTIVE_STABLECOINS.map((coin) => coin.id));
  const dependentsByUpstream = new Map<string, Set<string>>();
  for (const edge of filterDependencyGraphEdgesToLive(buildDependencyGraphEdges(ACTIVE_STABLECOINS), activeIds)) {
    const dependents = dependentsByUpstream.get(edge.from) ?? new Set<string>();
    dependents.add(edge.to);
    dependentsByUpstream.set(edge.from, dependents);
  }
  const hubs = ACTIVE_STABLECOINS.flatMap((coin) => {
    const dependents = dependentsByUpstream.get(coin.id);
    if (!dependents) return [];
    // Registry order names the examples, so they stay stable between builds.
    const examples = ACTIVE_STABLECOINS.filter((candidate) => dependents.has(candidate.id)).slice(0, DEPENDENT_EXAMPLE_LIMIT);
    return [{ coin, dependentCount: dependents.size, examples }];
  }).sort((left, right) => right.dependentCount - left.dependentCount || (left.coin.id < right.coin.id ? -1 : 1));
  const linkCount = [...dependentsByUpstream.values()].reduce((total, dependents) => total + dependents.size, 0);
  const fundCount = hubs.filter(({ coin }) => isTokenizedFundId(coin.id)).length;
  return { shown: hubs.slice(0, UPSTREAM_PREVIEW_LIMIT), upstreamCount: hubs.length, fundCount, linkCount };
}

function AuthoredUpstreamSummary() {
  const { shown, upstreamCount, fundCount, linkCount } = buildAuthoredUpstreamHubs();
  if (shown.length === 0) return null;
  return (
    <section aria-labelledby="dependency-upstream-summary-heading" className="pharos-card-shell px-4 py-4">
      <h2 id="dependency-upstream-summary-heading" className="pharos-label">Most-referenced upstream coins</h2>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
        Pharos&apos;s reviewed registry maps {linkCount} direct links from {upstreamCount - fundCount} upstream stablecoins and{" "}
        {fundCount} tokenized funds to the coins that hold,
        wrap or build on them. These are the top {shown.length} of {upstreamCount} by number of mapped dependents. The live map below
        draws the published Safety Score graph, which can differ while reviews and reserve reads catch up, and a link names a
        relationship, not a loss estimate.
      </p>
      <ol className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        {shown.map(({ coin, dependentCount, examples }) => (
          <li key={coin.id} className="text-muted-foreground">
            <Link href={buildStablecoinUrl(coin.id)} prefetch={false} className="pharos-prose-link">
              {coin.name} ({coin.symbol})
            </Link>
            : {dependentCount} mapped dependent{dependentCount === 1 ? "" : "s"}, including{" "}
            {examples.map((example, index) => (
              <span key={example.id}>
                {index > 0 ? ", " : null}
                <Link href={buildStablecoinUrl(example.id)} prefetch={false} className="pharos-prose-link">
                  {example.symbol}
                </Link>
              </span>
            ))}
          </li>
        ))}
      </ol>
    </section>
  );
}


const DEPENDENCY_MAP_STATIC_SECTION = (
  <section className="pharos-card-shell px-4 py-4">
    <p className="pharos-label">{content.lens.kicker}</p>
    <div className="mt-3 grid gap-3 text-sm leading-relaxed text-muted-foreground lg:grid-cols-3">
      <p>
        {content.lens.graph}
      </p>
      <p>
        {content.lens.start}{" "}
        <Link
          href={content.lens.scores.href}
          className="pharos-prose-link"
        >
          {content.lens.scores.label}
        </Link>{" "}
        {content.lens.between}{" "}
        <Link
          href={content.lens.coverage.href}
          className="pharos-prose-link"
        >
          {content.lens.coverage.label}
        </Link>{" "}
        {content.lens.end}
      </p>
      <p>
        {content.lens.scope}
      </p>
    </div>
  </section>
);

const CANONICAL_ENTITY_NAMES_BY_ID: Readonly<Record<string, string>> = Object.fromEntries(
  CANONICAL_ENTITIES.map((entity) => [entity.id, entity.displayName]),
);

const route = createClientFeaturePage({
  path: "/dependency-map/",
  metadata: {
    title: content.metadataTitle,
    description: content.description,
  },
  loadClient: () => import("./client").then((m) => ({ default: m.DependencyMapClient })),
  clientProps: {
    entityNamesById: CANONICAL_ENTITY_NAMES_BY_ID,
  },
  loading: <ChartSkeleton className="h-[520px] rounded-xl" />,
  shell: {
    breadcrumbName: content.title,
    title: content.title,
    leadParagraphs: [content.lead],
    headerSupplement: (
      <p className="pharos-lead hidden lg:block">
        {content.headerSupplement}
      </p>
    ),
  },
  beforeClient: <AuthoredUpstreamSummary />,
  afterClient: (
    <>
      {DEPENDENCY_MAP_STATIC_SECTION}
      <FaqSection items={content.faq} includeJsonLd />
    </>
  ),
});

export const metadata = route.metadata;
export default route.Page;
