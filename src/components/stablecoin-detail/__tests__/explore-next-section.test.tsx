// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AnchorHTMLAttributes } from "react";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { StablecoinClientListMeta } from "@shared/types/stablecoin-client-meta";
import { CLIENT_ACTIVE_STABLECOINS, CLIENT_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/client-registry";
import { isPreLaunchStablecoinMeta } from "@shared/lib/stablecoins/status";
import { getPreLaunchSiblings, getRelatedStablecoins } from "@/lib/related-stablecoins";
import { listMechanismArchetype } from "@/lib/list-mechanism-archetype";

vi.mock("next/link", () => ({
  default: ({ prefetch, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { prefetch?: boolean | null }) => (
    <a {...props} data-prefetch={prefetch === false ? "disabled" : "auto"} />
  ),
}));

const { ExploreNextSection } = await import("../explore-next-section");

const coin = {
  id: "test-cdp-dollar",
  name: "Test CDP Dollar",
  symbol: "TCDP",
  mechanismArchetype: "cdp",
  flags: {
    governance: "decentralized",
    backing: "crypto-backed",
    pegCurrency: "USD",
    yieldBearing: false,
    rwa: false,
    navToken: false,
  },
  infrastructures: [],
} as unknown as StablecoinMeta;

describe("ExploreNextSection", () => {
  it("lists the coin's depeg event pages under Depeg history, and omits the block without events", () => {
    const depegEvents = [
      { href: "/depeg/tcdp-2026-03-11/", label: "TCDP depeg Mar 2026" },
      { href: "/depeg/tcdp-2025-08-02/", label: "TCDP depeg Aug 2025" },
    ];
    const { rerender } = render(
      <ExploreNextSection coin={coin} related={[]} staticComparisonPages={[]} depegEvents={depegEvents} logos={{}} />,
    );
    expect(screen.getByText("Depeg history")).toBeTruthy();
    for (const event of depegEvents) {
      expect(screen.getByRole("link", { name: event.label }).getAttribute("href")).toBe(event.href);
    }
    rerender(<ExploreNextSection coin={coin} related={[]} staticComparisonPages={[]} logos={{}} />);
    expect(screen.queryByText("Depeg history")).toBeNull();
  });

  it.each(["mouseEnter", "focus"] as const)("keeps all peer routes quiet until %s intent on one chip", (intent) => {
    const related = CLIENT_ACTIVE_STABLECOINS.slice(0, 6);
    render(<ExploreNextSection coin={coin} related={related} staticComparisonPages={[]} logos={{}} />);
    const links = related.map((peer) => screen.getByTitle(peer.name));
    for (const link of links) expect(link.getAttribute("data-prefetch")).toBe("disabled");
    expect(links[0].getAttribute("href")).toBe(`/stablecoin/${related[0].id}/`);
    fireEvent[intent](links[0]);
    expect(links[0].getAttribute("data-prefetch")).toBe("auto");
    for (const link of links.slice(1)) expect(link.getAttribute("data-prefetch")).toBe("disabled");
  });

  it.each(["mouseEnter", "focus"] as const)("keeps compact research links quiet until %s intent", (intent) => {
    render(<ExploreNextSection coin={coin} related={[]} staticComparisonPages={[]} logos={{}} />);
    const tracker = screen.getByRole("link", { name: "All CDP stablecoins" });
    const action = screen.getByRole("link", { name: "Browse stablecoin comparisons" });
    expect(tracker.getAttribute("data-prefetch")).toBe("disabled");
    expect(action.getAttribute("data-prefetch")).toBe("disabled");
    expect(tracker.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    fireEvent[intent](tracker);
    expect(tracker.getAttribute("data-prefetch")).toBe("auto");
    expect(action.getAttribute("data-prefetch")).toBe("disabled");
  });


  it("leads with the coin's compare and alert actions, alerts only for active coins", () => {
    const { rerender } = render(<ExploreNextSection coin={coin} related={[]} staticComparisonPages={[]} logos={{}} />);
    const links = screen.getAllByRole("link");
    expect(links[0].textContent).toBe("Open TCDP in live compare");
    expect(links[0].getAttribute("href")).toBe("/compare/#coins=test-cdp-dollar");
    expect(links[1].textContent).toBe("Set TCDP Telegram alerts");
    expect(links[1].getAttribute("href")).toBe("/pharoswatchbot/#getting-started");
    // Upcoming same-peg launches default from the registry and join the peers block.
    expect(screen.getByText("Upcoming launches")).toBeTruthy();
    // The generic destinations sit in their own column, not among the coin actions.
    expect(screen.getByText("More from Pharos")).toBeTruthy();
    rerender(<ExploreNextSection coin={{ ...coin, status: "frozen" }} related={[]} staticComparisonPages={[]} logos={{}} />);
    expect(screen.queryByRole("link", { name: "Set TCDP Telegram alerts" })).toBeNull();
  });

  it("links mechanism tracker CTAs to the canonical active screener filter", () => {
    render(<ExploreNextSection coin={coin} related={[]} staticComparisonPages={[]} logos={{}} />);

    expect(screen.getByRole("link", { name: "All CDP stablecoins" }).getAttribute("href")).toBe(
      "/screener/?mechanisms=cdp&lifecycle=active",
    );
    expect(screen.getByRole("link", { name: "Browse stablecoin comparisons" }).getAttribute("href")).toBe("/compare/");
    expect(screen.queryByRole("link", { name: /watchlist.*preset/i })).toBeNull();
  });

  it("names the peer category once, in Taxonomy, with its canonical peg label and hub", () => {
    for (const { peg, slug, label } of [
      { peg: "GBP" as const, slug: "gbp", label: "British Pound" },
      { peg: "SILVER" as const, slug: "silver", label: "Silver" },
    ]) {
      const pegCoin = { ...coin, flags: { ...coin.flags, pegCurrency: peg } };
      const { unmount } = render(
        <ExploreNextSection
          coin={pegCoin}
          related={CLIENT_ACTIVE_STABLECOINS.slice(0, 1)}
          staticComparisonPages={[]}
          logos={{}}
        />,
      );
      // Peers no longer repeat the first Taxonomy link in their header.
      const actions = screen.getAllByRole("link", { name: `All ${label} stablecoins` });
      expect(actions).toHaveLength(1);
      for (const action of actions) {
        expect(action.getAttribute("href")).toBe(`/stablecoins/${slug}/`);
        expect(action.getAttribute("data-prefetch")).toBe("disabled");
      }
      expect(screen.queryByRole("link", { name: "See all peers" })).toBeNull();
      unmount();
    }
  });

  it("links a static comparison tile to the crawlable brief and omits the overflow line under the cap", () => {
    render(
      <ExploreNextSection
        coin={coin}
        related={[]}
        staticComparisonPages={[
          {
            href: "/compare/test-cdp-dollar-vs-usdc-circle/",
            shortTitle: "TCDP vs USDC",
            leftId: "test-cdp-dollar",
            rightId: "usdc-circle",
            counterpartId: "usdc-circle",
            counterpartSymbol: "USDC",
            counterpartName: "USD Coin",
          },
        ]}
        logos={{}}
      />,
    );

    expect(
      screen.getByRole("link", { name: "Open static comparison brief: TCDP vs USDC" }).getAttribute("href"),
    ).toBe("/compare/test-cdp-dollar-vs-usdc-circle/");
    expect(screen.queryByText(/more comparison briefs/)).toBeNull();
  });

  it("renders every brief, unhidden through the fourth and hidden below lg past it", () => {
    const pages = Array.from({ length: 6 }, (_, i) => ({
      href: `/compare/test-cdp-dollar-vs-peer-${i}/`,
      shortTitle: `TCDP vs P${i}`,
      leftId: "test-cdp-dollar",
      rightId: `peer-${i}`,
      counterpartId: `peer-${i}`,
      counterpartSymbol: `P${i}`,
      counterpartName: `Peer ${i}`,
    }));

    render(<ExploreNextSection coin={coin} related={[]} staticComparisonPages={pages} logos={{}} />);

    // Counted from the DOM, not from the input array: a dropped tile must fail.
    const tiles = screen.getAllByRole("link", { name: /^Open static comparison brief:/ });
    expect(tiles.map((tile) => tile.getAttribute("aria-label"))).toEqual(
      pages.map((page) => `Open static comparison brief: ${page.shortTitle}`),
    );

    // Every tile up to the cap renders unhidden; each one past it keeps the
    // link in the DOM behind `hidden lg:inline-flex` so it stays crawlable. Asserted
    // per tile, so hiding any single card inside the cap fails.
    for (const tile of tiles.slice(0, 4)) {
      expect(tile.className).not.toContain("hidden");
    }
    for (const tile of tiles.slice(4)) {
      expect(tile.className).toContain("hidden lg:inline-flex");
    }

    // The overflow link closes the chip row (lg:hidden) and leads to the comparisons hub.
    const overflow = screen.getByRole("link", { name: "2 more comparison briefs" });
    expect(overflow.getAttribute("href")).toBe("/compare/");
    expect(overflow.textContent).toBe("+2 more");
    expect(overflow.className).toContain("lg:hidden");
    expect(overflow.parentElement).toBe(tiles[0].parentElement);
  });

  it("names cohorts as the hero chips do and leaves the case study to the hero", () => {
    const usdc = { ...coin, id: "usdc-circle", flags: { ...coin.flags, governance: "centralized-dependent" } } as StablecoinMeta;
    render(<ExploreNextSection coin={usdc} related={[]} staticComparisonPages={[]} logos={{}} />);

    expect(screen.getByRole("link", { name: "Centralized-Dependent stablecoins" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Crypto-Backed stablecoins" })).toBeTruthy();
    expect(screen.queryByText(/CeFi-Dependent|Crypto-Collateralized/)).toBeNull();
    expect(screen.queryByText("Case study")).toBeNull();
  });
});

describe("Explore Next peer ranking", () => {
  const current = { ...coin, flags: { ...coin.flags, pegCurrency: "CHF" as const } };
  const ids = (entries: readonly StablecoinClientListMeta[]) => entries.map((entry) => entry.id);
  function peer(
    id: string,
    pegCurrency: StablecoinMeta["flags"]["pegCurrency"],
    mechanismArchetype: StablecoinMeta["mechanismArchetype"],
    flags: Partial<StablecoinMeta["flags"]> = {},
    variantOf?: string,
  ): StablecoinClientListMeta {
    const base = { ...CLIENT_ACTIVE_STABLECOINS[0], id, name: id, symbol: id, mechanismArchetype, variantOf };
    return { ...base, status: "active", flags: { ...coin.flags, pegCurrency, ...flags } };
  }

  it("returns a deterministic, deduplicated list whose any-limit result is a prefix of the full order", () => {
    const candidates = [
      peer("test-cdp-dollar", "CHF", "cdp"),
      ...Array.from({ length: 8 }, (_, index) => peer(`usd-vault-${index}`, "USD", "protocol-position")),
      peer("chf-fiat", "CHF", "fiat-cash", { governance: "centralized", backing: "rwa-backed" }),
    ];
    const full = ids(getRelatedStablecoins(current, { candidates, limit: 20 }));
    expect(full).toHaveLength(9);
    expect(new Set(full).size).toBe(9);
    expect(full).not.toContain("test-cdp-dollar");
    expect(full.slice(0, 6)).toContain("chf-fiat");
    for (let limit = 0; limit <= 12; limit += 1) {
      expect(ids(getRelatedStablecoins(current, { candidates, limit }))).toEqual(full.slice(0, limit));
    }
    expect(getRelatedStablecoins(current, { candidates: [] })).toEqual([]);
  });

  it("never promotes a weaker tier while the strongest tier can fill the slots", () => {
    const strong = Array.from({ length: 7 }, (_, index) => peer(`strong-${index}`, "CHF", "cdp"));
    const weak = Array.from({ length: 5 }, (_, index) => peer(`weak-${index}`, "USD", "fiat-cash"));
    expect(ids(getRelatedStablecoins(current, { candidates: [...weak, ...strong] })).every((id) => id.startsWith("strong-"))).toBe(true);
    // Neighbors come from the exact tier; a pre-launch (non-candidate) profile takes leaders, not the tail.
    const near = [peer("near", "CHF", "cdp", { backing: "rwa-backed" }), peer(current.id, "CHF", "cdp")];
    expect(ids(getRelatedStablecoins(current, { candidates: [...near, ...strong], limit: 3 })).join()).not.toMatch("near");
    expect(ids(getRelatedStablecoins(current, { candidates: strong, limit: 3 })).join()).toMatch(/^strong-[01],.*,strong-[01]$/);
    // A final-rank same-backing tier singleton still receives an inbound link from its cohort neighbor.
    const tail = [...strong, peer("tail-singleton", "CHF", "cdp", { governance: "centralized" })];
    expect(ids(getRelatedStablecoins(tail[6], { candidates: tail }))).toContain("tail-singleton");
  });

  it("never pairs two OTHER pegs", () => {
    const other = { ...current, flags: { ...current.flags, pegCurrency: "OTHER" as const } };
    const candidates = [peer("ils", "OTHER", "cdp", { governance: "centralized" }), peer("usd", "USD", "cdp")];
    expect(ids(getRelatedStablecoins(other, { candidates }))).toEqual(["usd", "ils"]);
    for (const launch of CLIENT_TRACKED_STABLECOINS.filter((entry) => entry.flags.pegCurrency === "OTHER")) {
      expect(getPreLaunchSiblings(launch).map((entry) => entry.flags.pegCurrency)).not.toContain("OTHER");
    }
  });

  it("reads a compact candidate's build-resolved archetype, never its parent's", () => {
    // syrupUSDC/syrupUSDG override their fiat-cash parents; re-resolving a list entry re-inherits them.
    for (const id of ["syrupusdc-maple", "syrupusdg-maple"]) {
      const entry = CLIENT_TRACKED_STABLECOINS.find((candidate) => candidate.id === id)!;
      expect(listMechanismArchetype(entry)).toBe("rwa-credit-fund");
    }
  });

  it("excludes unrelated wrappers and reserves family slots for wrappers and their parents", () => {
    const candidates = [
      peer("parent", "CHF", "cdp"),
      ...["w1", "w2", "w3"].map((id) => peer(id, "CHF", "cdp", {}, "parent")),
      peer("stranger", "CHF", "cdp", {}, "elsewhere"),
      ...Array.from({ length: 8 }, (_, index) => peer(`chf-${index}`, "CHF", "cdp")),
    ];
    const forParent = ids(getRelatedStablecoins({ ...current, id: "parent" }, { candidates }));
    const forWrapper = ids(getRelatedStablecoins({ ...current, id: "w2", variantOf: "parent" }, { candidates }));
    expect(forParent.filter((id) => /^w\d$/.test(id))).toHaveLength(1);
    expect(forWrapper[0]).toBe("parent");
    expect(forWrapper).toEqual(expect.arrayContaining(["w1", "w3"]));
    for (const list of [forParent, forWrapper]) expect(list).not.toContain("stranger");
  });

  it("spreads registry peer links: no unrelated wrapper, no hoarding leader, no unlinked USD/EUR coin", () => {
    const inlinks = new Map<string, number>();
    for (const source of [...CLIENT_ACTIVE_STABLECOINS, ...CLIENT_TRACKED_STABLECOINS.filter(isPreLaunchStablecoinMeta)]) {
      const related = getRelatedStablecoins(source as StablecoinMeta, { limit: isPreLaunchStablecoinMeta(source) ? 3 : 6 });
      expect(related.filter((entry) => entry.variantOf && entry.variantOf !== source.variantOf
        && entry.variantOf !== source.id).map((entry) => entry.id)).toEqual([]);
      if (source.variantOf && CLIENT_ACTIVE_STABLECOINS.some((entry) => entry.id === source.variantOf)) {
        expect(related[0].id).toBe(source.variantOf);
      }
      // Pre-launch benchmarks count; a wrapper's structural parent link does not.
      for (const entry of related) if (entry.id !== source.variantOf) inlinks.set(entry.id, (inlinks.get(entry.id) ?? 0) + 1);
    }
    expect(Math.max(...inlinks.values())).toBeLessThanOrEqual(25);
    expect(CLIENT_ACTIVE_STABLECOINS.filter((entry) => ["USD", "EUR"].includes(entry.flags.pegCurrency)
      && !inlinks.has(entry.id)).map((entry) => entry.id)).toEqual([]);
  });
});

const { AiSummary } = await import("../../ai-summary/ai-summary");

describe("AiSummary", () => {
  it.each(["mouseEnter", "focus"] as const)("prefetches the AI policy only after %s intent", (intent) => {
    render(<AiSummary title="Summary" text="Evidence." updatedAt="2026-10-18" />);
    const link = screen.getByRole("link", { name: "AI policy" });
    expect(link.getAttribute("href")).toBe("/about/#editorial-ai-policy");
    expect(link.getAttribute("data-prefetch")).toBe("disabled");
    fireEvent[intent](link);
    expect(link.getAttribute("data-prefetch")).toBe("auto");
  });

  it("folds the note under an open notice, keeping it crawlable", () => {
    const text = "The bridge exit is usable. ".repeat(20);
    render(<AiSummary title="Summary" text={text} updatedAt="2026-11-14" openNotice={{ title: "Initia L1 halted" }} />);
    expect(screen.getByText("May not reflect the current notice: Initia L1 halted.")).toBeTruthy();
    const fold = document.querySelector("details")!;
    expect(fold.open).toBe(false);
    expect(fold.querySelector("summary")?.textContent).toContain("Editorial note");
    // One fold, no second "Read the full note" clamp inside it.
    expect(fold.textContent).toContain("The bridge exit is usable.");
    expect(screen.queryByRole("button", { name: /Read the full note/ })).toBeNull();
  });

  it("does not invent review provenance for AI drafts", () => {
    render(<AiSummary
      title="Evidence correction"
      text="A draft summary."
      updatedAt="2026-08-09"
      authoredBy="ai"
      model="gpt-test"
      factsAsOf="2026-08-09"
    />);

    expect(document.body.textContent).toContain("drafted by gpt-test");
    expect(document.body.textContent).not.toContain("reviewed by");
  });

  it("renders current claim values without dating them by the replaced editorial claim", () => {
    render(<AiSummary
      title="Current assessment"
      text="The current grade is {{grade}}."
      updatedAt="2026-08-09"
      factsAsOf="2026-08-09"
      claimTokens={[{
        token: "grade",
        placeholder: "{{grade}}",
        source: "report-card.grade",
        factsAsOf: "2026-09-01",
      }]}
      claimValues={{ "report-card.grade": "B+" }}
    />);

    expect(document.body.textContent).toContain("The current grade is B+.");
    expect(document.body.textContent).not.toContain("Claims as of 2026-09-01");
    expect(document.body.textContent).toContain("facts as of 2026-08-09");
  });

  it("dates the provenance footer in ISO days, including the review date", () => {
    render(<AiSummary
      title="Reviewed summary"
      text="A reviewed summary."
      updatedAt="2026-08-09"
      authoredBy="ai"
      model="gpt-test"
      reviewedBy="@reviewer"
      reviewedAt="2026-08-10T12:00:00Z"
      factsAsOf="2026-08-08"
    />);

    const updated = document.querySelector("time");
    expect(updated?.getAttribute("dateTime")).toBe("2026-08-09");
    const footer = updated?.parentElement?.textContent ?? "";
    expect(footer).toContain("reviewed by @reviewer on 2026-08-10");
    expect(footer).toContain("facts as of 2026-08-08");
    expect(footer).not.toMatch(/August/);
    expect(screen.getByRole("link", { name: "AI policy" }).getAttribute("href")).toBe("/about/#editorial-ai-policy");
  });

  it.each([
    { label: "an unresolved", claimValues: {} },
    { label: "a malicious", claimValues: { "report-card.grade": "<script>alert(1)</script>" } },
  ])("omits the live card for $label claim value instead of promising another page", ({ claimValues }) => {
    const { container } = render(<AiSummary
      title="Current assessment"
      text="The current grade is {{grade}}."
      updatedAt="2026-08-09"
      claimTokens={[{
        token: "grade",
        placeholder: "{{grade}}",
        source: "report-card.grade",
        factsAsOf: "2026-09-01",
      }]}
      claimValues={claimValues}
    />);

    expect(container.firstChild).toBeNull();
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("available on the interactive page");
    expect(text).not.toContain("N/A");
    expect(text).not.toContain("Claims as of");
    expect(document.querySelector("script")).toBeNull();
  });
});
