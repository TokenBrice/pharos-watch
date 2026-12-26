// @vitest-environment jsdom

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
import { API_BREAKING_CHANGE_NOTICE_DAYS } from "@shared/lib/public-api-contract";
import { ApiReferencePanel } from "./api-reference-panel";
import { ApiBadgeSection } from "./api-landing-sections";
import { ApiPreviewTabs } from "./api-preview-tabs";

// Scrollspy behavior is independent of the server-rendered auth guidance.
vi.mock("@/components/api-reference/api-reference-layout", () => ({
  ApiReferenceLayout: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

it("gives both API badge examples coin-specific snippets, supports picking top coins, and renders dark/light flat and card previews", async () => {
  const badge = { symbol: "USDC", name: "USD Coin", grade: "A+", score: 88, asOfDate: "7 Nov 2026", logoDataUri: "data:image/svg+xml;base64,PHN2Zy8+" };
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      schemaVersion: 1,
      model: "v9",
      methodologyVersion: "v10.0",
      asOfSec: 1_794_000_000,
      updatedAt: 1_794_000_000,
      publicationStatus: "current",
      grades: [{ id: "usdt-tether", score: 87, grade: "A+", ratingStatus: "rated" }],
    }),
  );
  try {
    const { container } = render(<ApiBadgeSection badge={badge} asOfDate="2026-11-07" />);
    const [markdown, html] = [...container.querySelectorAll("pre")].map((snippet) => snippet.textContent);
    expect(markdown).toContain("[![USDC Safety Score on Pharos](");
    expect(html).toContain('alt="USDC Safety Score on Pharos"');
    const imgs = [...container.querySelectorAll("img")];
    expect(imgs.map((i) => i.alt)).toEqual(["Flat dark", "Flat light", "Card dark", "Card light"].map((p) => `${p} Safety Score badge for USDC`));
    expect(decodeURIComponent(imgs[2].src)).toMatch(/7 Nov 2026.*data:image\/svg\+xml;base64,PHN2Zy8\+/);

    await act(async () => {
      fireEvent.change(within(container).getByRole("combobox", { name: "Select stablecoin for live badge" }), {
        target: { value: "usdt-tether" },
      });
    });
    const [usdtMd, usdtHtml] = [...container.querySelectorAll("pre")].map((snippet) => snippet.textContent);
    expect(usdtMd).toContain("https://api.pharos.watch/api/badge/usdt-tether.svg");
    expect(usdtMd).toContain("https://pharos.watch/stablecoin/usdt-tether/");
    expect(usdtHtml).toContain('alt="USDT Safety Score on Pharos"');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  } finally {
    fetchSpy.mockRestore();
  }
  const { container: tabs } = render(<ApiPreviewTabs examples={{ asOfDate: "2026-11-07", riskGateResponse: "{}", complianceResponse: "{}", badge }} />);
  const controls = [...tabs.querySelectorAll('[role="tab"]')].map((el) => el.getAttribute("aria-controls")!);
  expect(controls.map((id) => tabs.querySelector(`#${id}`)?.hasAttribute("hidden"))).toEqual([false, true, true]);
});

describe("API reference authentication guidance", () => {
  it("links the FAQ to canonical auth instead of repeating an exemption roster", async () => {
    render(await ApiReferencePanel());
    const question = screen.getByText("Do I need an API key for every endpoint?").closest("details")!;
    const link = within(question).getByText("Public API Auth").closest("a");
    expect(link?.getAttribute("href")).toBe("/api/reference#public-api-auth");
    const auth = document.getElementById("public-api-auth")!;
    expect(auth).not.toBeNull();
    expect(within(auth).getByText("GET /api/dependency-graph/v1")).toBeTruthy();
    expect(within(auth).getByText("GET /api/dependency-scenarios/v1")).toBeTruthy();
    expect(question.querySelector("ul, ol")).toBeNull();
    expect(within(question).queryByText(/safety-grades|telegram-webhook|dependency-graph/)).toBeNull();
    const facts = screen.getByText("Quick facts").parentElement!;
    expect(within(facts).queryByText(/no-key|exempt/i)).toBeNull();
    const faqScript = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
      .find((script) => script.textContent?.includes('"@type":"FAQPage"'));
    const faq = JSON.parse(faqScript!.textContent!) as {
      mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }>;
    };
    const structuredAnswer = faq.mainEntity.find((item) => item.name === question.querySelector("summary")?.textContent);
    expect(structuredAnswer?.acceptedAnswer.text).toBe(question.querySelector("p")?.textContent);
  });

  it("publishes the tier quotas, notice window and terms link in the key FAQ", async () => {
    render(await ApiReferencePanel());
    const answer = screen.getByText("How do I get a Pharos API key?").closest("details")!.querySelector("p")!.textContent ?? "";

    for (const quota of [
      DONOR_API_KEY_MONTHLY_REQUEST_QUOTA,
      API_KEY_FREE_PARTNER_MONTHLY_REQUEST_QUOTA,
      API_KEY_COMMERCIAL_MONTHLY_REQUEST_QUOTA,
      API_KEY_INSTITUTIONAL_MONTHLY_REQUEST_QUOTA,
    ]) {
      expect(answer).toContain(`${quota.toLocaleString("en-US")} requests per month`);
    }
    expect(answer).toContain(`${API_BREAKING_CHANGE_NOTICE_DAYS} days' notice`);
    expect(answer).toContain("/api/terms/");
  });

  it("positions the EndpointDirectory directly beneath Quickstart ahead of detailed reference sections", async () => {
    render(await ApiReferencePanel());
    const quickstart = document.getElementById("quickstart")!;
    const directory = document.getElementById("endpoint-directory")!;
    const auth = document.getElementById("public-api-auth")!;
    expect(quickstart.compareDocumentPosition(directory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(directory.compareDocumentPosition(auth) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("API reference dataset cards", () => {
  it("states license, snapshot clock and methodology while preserving download links", async () => {
    render(await ApiReferencePanel());

    for (const descriptor of PUBLIC_DATASET_JSON_LD_DESCRIPTORS) {
      const card = document.getElementById(`dataset-${descriptor.slug}`);
      expect(card, descriptor.slug).not.toBeNull();
      const meta = descriptor.export._meta;
      const metadata = card!.textContent ?? "";

      expect(metadata).toContain(
        `MIT · As of ${meta.asOfISO?.slice(0, 10)} · Methodology ${meta.methodologyLabel?.split(" | ").join(", ")}`,
      );
      expect(within(card as HTMLElement).getByRole("link", { name: "MIT" }).getAttribute("href")).toBe(
        PHAROS_DATA_LICENSE_URL,
      );
      expect(card!.querySelector("time")?.getAttribute("datetime")).toBe(meta.asOfISO);
      expect(card!.querySelector("time")?.textContent).toBe(meta.asOfISO?.slice(0, 10));

      for (const format of ["json", "csv", "ndjson"]) {
        expect(
          within(card as HTMLElement)
            .getByRole("link", { name: format.toUpperCase() })
            .getAttribute("href"),
        ).toBe(`/datasets/${descriptor.slug}/latest.${format}`);
      }
      expect(within(card as HTMLElement).getByRole("link", { name: "Sheets CSV" }).getAttribute("href")).toBe(
        `/sheets/${descriptor.slug}.csv`,
      );
    }
  });

  it("scopes every copy citation control to its dataset card", async () => {
    render(await ApiReferencePanel());

    const names = PUBLIC_DATASET_JSON_LD_DESCRIPTORS.map((descriptor) => {
      const card = document.getElementById(`dataset-${descriptor.slug}`) as HTMLElement;
      const button = within(card).getByRole("button", { name: `Copy citation for ${descriptor.name}` });
      return button.getAttribute("aria-label");
    });

    expect(names).toHaveLength(PUBLIC_DATASET_JSON_LD_DESCRIPTORS.length);
    expect(new Set(names).size).toBe(PUBLIC_DATASET_JSON_LD_DESCRIPTORS.length);
  });

  it("copies the canonical dated citation once and announces success politely", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(await ApiReferencePanel());

    const descriptor = PUBLIC_DATASET_JSON_LD_DESCRIPTORS.find((candidate) => candidate.slug === "depeg-history");
    if (!descriptor) throw new Error("Missing depeg-history descriptor");
    const card = document.getElementById(`dataset-${descriptor.slug}`) as HTMLElement;
    const button = within(card).getByRole("button", { name: `Copy citation for ${descriptor.name}` });

    await act(async () => {
      fireEvent.click(button);
    });

    const citation = buildPublicDatasetCitation(descriptor);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(citation);
    expect(writeText.mock.calls[0][0]).toContain(
      `Pharos, "Pharos Depeg History Dataset," snapshot edition ${PUBLIC_DATASET_CURRENT_DATE}`,
    );
    expect(citation).toContain(`/datasets/depeg-history/${PUBLIC_DATASET_CURRENT_DATE}.json`);
    expect(citation).toContain("Data: https://pharos.watch/datasets/depeg-history/");
    expect(within(card).getByRole("status").textContent).toBe("Citation copied.");
  });

  it("does not announce success when the clipboard write fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Permission denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const previousExecCommand = document.execCommand;
    Object.defineProperty(document, "execCommand", { configurable: true, value: vi.fn().mockReturnValue(false) });

    try {
      render(await ApiReferencePanel());
      const descriptor = PUBLIC_DATASET_JSON_LD_DESCRIPTORS.find((candidate) => candidate.slug === "scores-latest");
      if (!descriptor) throw new Error("Missing scores-latest descriptor");
      const card = document.getElementById(`dataset-${descriptor.slug}`) as HTMLElement;
      const button = within(card).getByRole("button", { name: `Copy citation for ${descriptor.name}` });

      await act(async () => {
        fireEvent.click(button);
      });

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(within(card).getByRole("status").textContent).toBe("");
      expect(card.textContent).not.toContain("Citation copied.");
    } finally {
      Object.defineProperty(document, "execCommand", { configurable: true, value: previousExecCommand });
    }
  });
});
