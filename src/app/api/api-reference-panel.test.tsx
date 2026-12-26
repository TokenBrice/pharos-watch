// @vitest-environment jsdom

import { renderWithQueryClient } from "@/test-utils/frontend";
import { FRONTEND_API_QUERY_DESCRIPTORS } from "@/lib/api-query-descriptors";
import type { ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  buildPublicDatasetCitation,
  PHAROS_DATA_LICENSE_URL,
  PUBLIC_DATASET_JSON_LD_DESCRIPTORS,
} from "@/lib/analytics-dataset-json-ld";
import { PUBLIC_DATASET_CURRENT_DATE } from "@/lib/datasets/public-dataset-current";
import {
  API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA,
  API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA,
  API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA,
  DONOR_API_KEY_MONTHLY_REQUEST_QUOTA,
} from "@shared/lib/ops-limits";
import { API_FRESHNESS_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { API_BREAKING_CHANGE_NOTICE_DAYS } from "@shared/lib/public-api-contract";
import { ApiReferencePanel } from "./api-reference-panel";
import { ApiBadgeSection } from "./api-landing-sections";
import { ApiPreviewTabs } from "./api-preview-tabs";

// Scrollspy behavior is independent of the server-rendered auth guidance.
vi.mock("@/components/api-reference/api-reference-layout", () => ({
  ApiReferenceLayout: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

it("renders badge snippets, compact labels, and current/held/stale/error-retry previews", async () => {
  const now = Math.floor(Date.now() / 1000);
  const badge = { symbol: "USDC", name: "USD Coin", grade: "A+", score: 88, asOfDate: "7 Nov 2026", logoDataUri: "data:image/svg+xml;base64,PHN2Zy8+" };
  const { safetyGrades: { queryKey }, reportCardsV9 } = FRONTEND_API_QUERY_DESCRIPTORS;
  const id = "usdt-tether", updatedAt = now - 60;
  const feed = { schemaVersion: 1, model: "v9", methodologyVersion: "v10.0", publicationStatus: "current",
    grades: [{ id, score: 87, grade: "A+", ratingStatus: "rated", partialEvidence: null }] };
  const res = (time: number) => Response.json({ ...feed, updatedAt: time, asOfSec: time });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(res(now - API_FRESHNESS_MAX_AGE_SEC.reportCards - 60))
    .mockResolvedValueOnce(res(updatedAt)).mockResolvedValueOnce(res(now)).mockResolvedValueOnce(res(now + 300))
    .mockRejectedValueOnce(new Error("net")).mockResolvedValueOnce(res(now));
  try {
    const { client, container: c } = renderWithQueryClient(<ApiBadgeSection badge={badge} asOfDate="2026-11-07" />);
    const pres = () => [...c.querySelectorAll("pre")].map(s => s.textContent);
    const svg = (i = 0) => decodeURIComponent(c.querySelectorAll("img")[i].src);
    const check = async (pattern: RegExp, grade = "Unavailable") => {
      await screen.findByText(pattern);
      expect(svg()).toContain(grade);
    };
    const current = () => check(/Shown with the live/, "A+");
    const retry = () => fireEvent.click(screen.getByText("Retry preview"));
    expect(pres()[0]).toContain("[![USDC Safety Score on Pharos](");
    expect(pres()[1]).toContain('alt="USDC Safety Score on Pharos"');
    expect(screen.getByText("USD1 — World Liberty Financial USD").tagName).toBe("OPTION");
    expect([...c.querySelectorAll("img")].map(i => i.alt)).toEqual(["Flat dark", "Flat light", "Card dark", "Card light"].map(p => `${p} Safety Score badge for USDC`));
    expect(svg(2)).toMatch(/7 Nov 2026.*data:image\/svg\+xml;base64,PHN2Zy8\+/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: id } });
    expect(pres()[0]).toMatch(/badge\/usdt-tether\.svg.*stablecoin\/usdt-tether\//);
    expect(pres()[1]).toContain('alt="USDT Safety Score on Pharos"');
    await check(/publication is stale.*Unavailable/);
    retry();
    await current();
    act(() => { client.setQueryData(reportCardsV9.queryKey, { data: { updatedAt, cards: [], publicationHealth: { status: "held" } } }); });
    await check(/currently held.*Unavailable/);
    await act(() => client.refetchQueries({ queryKey }));
    await current();
    for (const patch of [
      { updatedAt, asOfSec: updatedAt }, { publicationStatus: "held" },
      { asOfSec: 0 }, { asOfSec: now - 0.5 }, { asOfSec: now + 1 }, { updatedAt: now + 0.5 },
    ]) {
      act(() => { client.setQueryData(queryKey, { ...feed, updatedAt: now, asOfSec: now, ...patch }); });
      expect(svg()).toContain("Unavailable");
      act(() => { client.setQueryData(queryKey, { ...feed, updatedAt: now, asOfSec: now }); });
      await current();
    }
    await act(() => client.refetchQueries({ queryKey }));
    await check(/publication is stale.*Unavailable/);
    retry();
    await check(/Could not load.*Unavailable/);
    retry();
    await current();
    expect(fetchSpy).toHaveBeenCalledTimes(6);
  } finally { fetchSpy.mockRestore(); }
  const { container: tabs } = render(<ApiPreviewTabs examples={{ asOfDate: "2026-11-07", riskGateResponse: "{}", complianceResponse: "{}", badge }} />);
  expect([...tabs.querySelectorAll('[role="tab"]')].map((e) => tabs.querySelector(`#${e.getAttribute("aria-controls")!}`)?.hasAttribute("hidden"))).toEqual([false, true, true]);
});

describe("API reference authentication guidance", () => {
  it("links the FAQ to canonical auth, publishes tier quotas, and orders EndpointDirectory before auth", async () => {
    render(await ApiReferencePanel());
    const question = screen.getByText("Do I need an API key for every endpoint?").closest("details")!;
    expect(within(question).getByText("Public API Auth").closest("a")?.getAttribute("href")).toBe("/api/reference#public-api-auth");
    const auth = document.getElementById("public-api-auth")!;
    expect(auth).not.toBeNull();
    expect(within(auth).getByText("GET /api/dependency-graph/v1")).toBeTruthy();
    expect(within(auth).getByText("GET /api/dependency-scenarios/v1")).toBeTruthy();
    expect(question.querySelector("ul, ol")).toBeNull();
    expect(within(question).queryByText(/safety-grades|telegram-webhook|dependency-graph/)).toBeNull();
    expect(within(screen.getByText("Quick facts").parentElement!).queryByText(/no-key|exempt/i)).toBeNull();
    const faqScript = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).find((s) => s.textContent?.includes('"@type":"FAQPage"'));
    const faq = JSON.parse(faqScript!.textContent!) as { mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> };
    expect(faq.mainEntity.find((item) => item.name === question.querySelector("summary")?.textContent)?.acceptedAnswer.text).toBe(question.querySelector("p")?.textContent);

    const answer = screen.getByText("How do I get a Pharos API key?").closest("details")!.querySelector("p")!.textContent ?? "";
    for (const quota of [DONOR_API_KEY_MONTHLY_REQUEST_QUOTA, API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA, API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA, API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA]) {
      expect(answer).toContain(`${quota.toLocaleString("en-US")} requests per month`);
    }
    expect(answer).toContain(`${API_BREAKING_CHANGE_NOTICE_DAYS} days' notice`);
    expect(answer).toContain("/api/terms/");

    const quickstart = document.getElementById("quickstart")!;
    const directory = document.getElementById("endpoint-directory")!;
    expect(quickstart.compareDocumentPosition(directory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(directory.compareDocumentPosition(auth) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("API reference dataset cards", () => {
  it("states license, snapshot clock, methodology, download links, and unique citation controls", async () => {
    render(await ApiReferencePanel());
    const names: Array<string | null> = [];
    for (const d of PUBLIC_DATASET_JSON_LD_DESCRIPTORS) {
      const card = document.getElementById(`dataset-${d.slug}`) as HTMLElement;
      expect(card, d.slug).not.toBeNull();
      const meta = d.export._meta;
      expect(card.textContent ?? "").toContain(`MIT · As of ${meta.asOfISO?.slice(0, 10)} · Methodology ${meta.methodologyLabel?.split(" | ").join(", ")}`);
      expect(within(card).getByRole("link", { name: "MIT" }).getAttribute("href")).toBe(PHAROS_DATA_LICENSE_URL);
      expect(card.querySelector("time")?.getAttribute("datetime")).toBe(meta.asOfISO);
      expect(card.querySelector("time")?.textContent).toBe(meta.asOfISO?.slice(0, 10));
      for (const fmt of ["json", "csv", "ndjson"]) {
        expect(within(card).getByRole("link", { name: fmt.toUpperCase() }).getAttribute("href")).toBe(`/datasets/${d.slug}/latest.${fmt}`);
      }
      expect(within(card).getByRole("link", { name: "Sheets CSV" }).getAttribute("href")).toBe(`/sheets/${d.slug}.csv`);
      names.push(within(card).getByRole("button", { name: `Copy citation for ${d.name}` }).getAttribute("aria-label"));
    }
    expect(new Set(names).size).toBe(PUBLIC_DATASET_JSON_LD_DESCRIPTORS.length);
  });

  it("copies the canonical dated citation once and withholds success status on clipboard failure", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Permission denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const prevExec = document.execCommand;
    Object.defineProperty(document, "execCommand", { configurable: true, value: vi.fn().mockReturnValue(false) });
    try {
      render(await ApiReferencePanel());
      const depeg = PUBLIC_DATASET_JSON_LD_DESCRIPTORS.find((c) => c.slug === "depeg-history")!;
      const depegCard = document.getElementById(`dataset-${depeg.slug}`) as HTMLElement;
      await act(async () => { fireEvent.click(within(depegCard).getByRole("button", { name: `Copy citation for ${depeg.name}` })); });
      const citation = buildPublicDatasetCitation(depeg);
      expect(writeText).toHaveBeenCalledWith(citation);
      expect(citation).toContain(`Pharos, "Pharos Depeg History Dataset," snapshot edition ${PUBLIC_DATASET_CURRENT_DATE}`);
      expect(citation).toContain(`/datasets/depeg-history/${PUBLIC_DATASET_CURRENT_DATE}.json`);
      expect(citation).toContain("Data: https://pharos.watch/datasets/depeg-history/");
      expect(within(depegCard).getByRole("status").textContent).toBe("Citation copied.");

      const scores = PUBLIC_DATASET_JSON_LD_DESCRIPTORS.find((c) => c.slug === "scores-latest")!;
      const scoresCard = document.getElementById(`dataset-${scores.slug}`) as HTMLElement;
      await act(async () => { fireEvent.click(within(scoresCard).getByRole("button", { name: `Copy citation for ${scores.name}` })); });
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(within(scoresCard).getByRole("status").textContent).toBe("");
      expect(scoresCard.textContent).not.toContain("Citation copied.");
    } finally {
      Object.defineProperty(document, "execCommand", { configurable: true, value: prevExec });
    }
  });
});
