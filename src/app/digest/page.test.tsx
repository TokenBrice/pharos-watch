// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/font/local", () => ({
  default: () => ({ className: "mock-local-font", variable: "--mock-local-font" }),
}));

vi.mock("@/components/digest/digest-archive-client", () => ({
  DigestArchiveClient: () => <section data-testid="digest-archive-client" />,
}));

vi.mock("@/components/digest/digest-nameplate-live", () => ({
  DigestNameplateLive: () => null,
}));

import DigestArchivePage from "./page";
import { DIGEST_CORRECTIONS, DIGEST_ENTRIES, INDEXABLE_DIGEST_ENTRIES, resolveDigestHref } from "@/lib/digest-registry";

describe("DigestArchivePage", () => {
  it("uses the published correction in the archive's structured description", () => {
    const html = renderToStaticMarkup(<DigestArchivePage />);
    const document = new DOMParser().parseFromString(html, "text/html");
    const collection = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
      .flatMap((script) => JSON.parse(script.textContent ?? "[]"))
      .find((entry) => entry["@type"] === "ItemList");
    expect(collection.itemListElement).toEqual(expect.arrayContaining([
      expect.objectContaining({ item: expect.objectContaining({
        url: "https://pharos.watch/digest/#date=2026-03-01",
        description: DIGEST_CORRECTIONS.get("2026-03-01")!.excerpt,
      }) }),
    ]));
  });
  it("lists every weekly recap before the daily archive with direct edition links", () => {
    const html = renderToStaticMarkup(<DigestArchivePage />);
    const document = new DOMParser().parseFromString(html, "text/html");
    const weekly = document.querySelector('nav[aria-labelledby="digest-weekly-index"]')!;
    const daily = document.querySelector('nav[aria-labelledby="digest-month-index"]')!;
    const links = (node: Element) => [...node.querySelectorAll("a")].map((link) => link.getAttribute("href")?.replace(/\/$/, "")).sort();
    const destinations = (entries: typeof DIGEST_ENTRIES) => entries.map(({ date }) => resolveDigestHref(date).replace(/\/(?=#|$)/, "")).sort();
    expect(weekly.compareDocumentPosition(daily) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(links(weekly)).toEqual(destinations(INDEXABLE_DIGEST_ENTRIES));
    expect(links(daily)).toEqual(destinations(DIGEST_ENTRIES.filter((entry) => entry.digestType !== "weekly")));
  });
});
