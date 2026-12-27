// @vitest-environment jsdom

import { expectNoRole, expectNoText, expectRole } from "@/test-utils/frontend";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { UpcomingPegCoinsSection } from "@/components/taxonomy/peg-hub-sections";
import type { UpcomingPegCoinEntry } from "@/lib/peg-hub-content";

vi.mock("next/link", async () => (await import("@/test-utils/frontend")).createNextLinkMock());

const entries: UpcomingPegCoinEntry[] = [
  {
    id: "alpha-pre",
    href: "/stablecoins/alpha-pre/",
    name: "Alpha",
    symbol: "ALP",
    status: "Testnet · target H2 2026",
    launched: false,
  },
  {
    id: "beta-live",
    href: "/stablecoins/beta-live/",
    name: "Beta",
    symbol: "BET",
    status: "Launched · since Oct 2026",
    launched: true,
  },
];

describe("UpcomingPegCoinsSection", () => {
  it("renders launched-awaiting-data coins below the upcoming grid under their own heading", () => {
    render(<UpcomingPegCoinsSection shortLabel="Euro" entries={entries} />);

    expectRole("heading", { name: "Upcoming Euro stablecoins" });
    expectRole("heading", { level: 3, name: "Launched (awaiting tracking)" });
    expect(screen.getByRole("link", { name: "Alpha (ALP)" }).getAttribute("href")).toBe("/stablecoins/alpha-pre/");
    expect(screen.getByRole("link", { name: "Beta (BET)" }).getAttribute("href")).toBe("/stablecoins/beta-live/");
  });

  it("omits the upcoming module and its description when every coin has launched", () => {
    render(<UpcomingPegCoinsSection shortLabel="Euro" entries={[entries[1]]} />);

    expectNoRole("heading", { name: "Upcoming Euro stablecoins" });
    expectNoText(/Announced coins Pharos tracks/);
    expectRole("heading", { level: 2, name: "Launched (awaiting tracking)" });
    expectRole("link", { name: "Beta (BET)" });
  });
});
