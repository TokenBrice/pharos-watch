/**
 * Blog post registry — the single source of truth for /blog.
 *
 * Each post is a Markdown file under `posts/` named after its slug plus one
 * entry here. Keep the array sorted newest-first (enforced by
 * `__tests__/blog-registry.test.ts`).
 * The Markdown body must NOT contain an H1 — the title below renders as the
 * page's single `<h1>` via FeaturePageShell.
 */
export interface BlogPost {
  /** Kebab-case URL slug. The post lives at /blog/<slug>/. */
  slug: string;
  /** Page H1 and metadata title. */
  title: string;
  /** Meta description, hub blurb, and RSS description. Keep <= 160 chars. */
  description: string;
  /** Publication date, YYYY-MM-DD. Drives sort order, RSS pubDate, and JSON-LD. */
  datePublished: string;
  /**
   * Optional cover image, an absolute path under public/ (e.g.
   * "/blog/my-post-cover.png"). Renders atop the post and the hub card, and
   * doubles as the social/OG card. Author 1200×630 for a clean OG crop.
   */
  coverImage?: string;
  /** Alt text for the cover image. Required when coverImage is set. */
  coverAlt?: string;
}

export const BLOG_POSTS: readonly BlogPost[] = [
  {
    slug: "eu-mica-stablecoin-compliance-jan-2027",
    title: "EU MiCA Stablecoin Compliance: January 2027 Guide",
    description:
      "How EU MiCA EMT and ART rules apply ahead of the January 8, 2027 ESMA CASP remediation milestone, mapped across 250 assessed Pharos stablecoins.",
    datePublished: "2026-12-25",
  },
  {
    slug: "us-genius-act-stablecoin-framework-jan-2027",
    title: "US GENIUS Act Stablecoin Framework: January 2027",
    description:
      "Federal and state PPSI pathways, reserve disclosures, and rulemaking milestones ahead of the January 18, 2027 GENIUS Act effective date on Pharos.",
    datePublished: "2026-12-25",
  },
  {
    slug: "yield-bearing-stablecoins-and-nav-token-mechanics",
    title: "Yield-Bearing Stablecoins and NAV Token Mechanics",
    description:
      "How rebasing, NAV-accruing, and ERC-4626 vault tokens deliver yield, how Pharos Yield Score decomposes risk, and why NAV tokens do not hold par.",
    datePublished: "2026-12-25",
  },
  {
    slug: "stablecoin-bridge-and-mint-authority-risk",
    title: "Stablecoin Bridge and Mint-Authority Risk Guide",
    description:
      "How canonical, lock-and-mint, and burn-and-mint bridges interact with mint authority, proxy upgrades, and cross-chain depeg transmission on Pharos.",
    datePublished: "2026-12-25",
  },
  {
    slug: "pharos-api-risk-gate-compliance-mcp",
    title: "The Pharos API: Risk Gate, Compliance, and MCP",
    description:
      "One-call Risk-Gate, 402 MiCA and GENIUS compliance dossiers, 2,017 resolved contracts, stateless MCP, live SVG badges, and updated API tiers.",
    datePublished: "2026-11-21",
    coverImage: "/blog/pharos-api-risk-gate-compliance-mcp-cover.png",
    coverAlt:
      "The circular Pharos mark above the headline “Risk Gate, Compliance, and MCP.” beside four endpoint tiles for Risk-Gate, Compliance, Resolver and stateless MCP on a dark navy background.",
  },
  {
    slug: "what-the-pharos-api-enables",
    title: "What the Pharos API Enables",
    description:
      "How CurveDEX, Frankencoin, KPK and Newton use the Pharos stablecoin API: vault exposure limits, depeg alerts, Curve pool grades and a live issuer score.",
    datePublished: "2026-11-03",
    coverImage: "/blog/what-the-pharos-api-enables-cover.png",
    coverAlt:
      "The circular Pharos mark under a soft beam, above the label “Pharos API” and the headline “What the API enables.”, then the CurveDEX, Frankencoin, KPK and Newton logos and the line “Pool ratings · Issuer scores · Depeg alerts · Vault policies” on a dark navy background.",
  },
  {
    slug: "dwellir-in-kind-sponsorship",
    title: "Indirect Funding: Dwellir Sponsors Our RPC",
    description:
      "Dwellir sponsors Pharos's multi-chain RPC in kind: 37 EVM chains, archive state and wide log windows. How we verify it, and an open invitation to others.",
    datePublished: "2026-10-19",
    coverImage: "/blog/dwellir-in-kind-sponsorship-cover.png",
    coverAlt:
      "The circular Pharos mark beside the green Dwellir shield and wordmark above the headline “Multi-chain RPC, sponsored in kind.” and the label “Indirect funding”, with a lighthouse beam lighting a constellation of connected nodes over a dark sea.",
  },
  {
    slug: "safety-score-v10",
    title: "Safety Score V10: Same Pillars, Sharper Measurements",
    description:
      "V10 keeps Backing, Control and Exit and sharpens what feeds them: the weakest mint route, issuer-set prices, shared reserves, and gold redeemed into dollars.",
    datePublished: "2026-10-02",
    coverImage: "/blog/safety-score-v10-cover.png",
    coverAlt:
      "The circular Pharos mark at the centre of a finely ticked dial on a dark background, ringed by three arcs sized to the pillar weights, “Backing 40%”, “Exit 35%” and “Control 25%”, with the Exit arc lit in frost blue and marked “Gold → USD”, beside the headline “Safety Score V10” and “Same pillars. Sharper measurements.”",
  },
  {
    slug: "api-access-free-grades-supporter-keys",
    title: "API Access: Free Grades, Supporter Keys",
    description:
      "Free Safety Score grades, restricted API access, and supporter keys for wallets donating at least $10 in stablecoins graded A or B at claim time.",
    datePublished: "2026-09-07",
    coverImage: "/blog/api-access-free-grades-supporter-keys-cover.png",
    coverAlt:
      "The current circular Pharos mark beside the headline “Free grades. Supporter keys.” beneath the label “API Access”, with a key icon on a dark navy background.",
  },
  {
    slug: "safety-score-v9",
    title: "Safety Score V9: Backing, Control, Exit",
    description:
      "Rebuilt around the three questions holders actually ask: is it backed, who controls it, can you get out? And why that finally puts USDT and USDC at the top.",
    datePublished: "2026-07-30",
    coverImage: "/blog/safety-score-v9-cover.png",
    coverAlt:
      "The Pharos lighthouse casting three separate beams, each lighting one word of the headline “Backing. Control. Exit.” beneath the label “Safety Score V9”.",
  },
  {
    slug: "pharos-at-six-months",
    title: "Pharos at Six Months: The Lighthouse Is Lit",
    description:
      "Six months ago, Pharos was a side project. Now it forecasts depeg duration, has 89.1% recovery-call accuracy across 46 events, and seeks to run Curve risk.",
    datePublished: "2026-07-21",
    coverImage: "/blog/pharos-at-six-months-cover.png",
    coverAlt:
      "The Pharos lighthouse, lit, casting a bright beam across the words “The Lighthouse Is Lit” beneath the label “Six Months of Pharos”.",
  },
];

export const BLOG_POST_BY_SLUG = new Map(BLOG_POSTS.map((post) => [post.slug, post]));

/** Newest post, for the homepage "new post" banner. */
export const LATEST_BLOG_POST: BlogPost = BLOG_POSTS[0];
