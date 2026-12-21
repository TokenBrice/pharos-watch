// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SelectorInput } from "@shared/lib/selector";
import {
  cleanupFrontendTest,
  createNextLinkMock,
  installMatchMediaMock,
  resetBrowserStorage,
} from "@/test-utils/frontend";
import { mockFetch, type MockFetchSpy } from "@shared/test-utils/mock-fetch";
import { baseRecommendation, makePickerQueryData, mockSelectorOutput } from "./picker.test-support";
import { createVerifiedSelectorSnapshot } from "@shared/lib/selector/snapshot";
import * as resultPane from "@/components/selector/result-pane";
import * as request from "@/lib/request";

// Engine mock — installed BEFORE the client import so the synchronous engine
// call inside `useSelector` resolves to a deterministic SelectorOutput.


function installSnapshotFetch(body: unknown, status = 200): MockFetchSpy {
  return mockFetch([{
    match: "/selector-snapshot/",
    body,
    status,
  }], { requireMatch: true });
}

const { runSelectorMock } = vi.hoisted(() => ({
  runSelectorMock: vi.fn(),
}));

vi.mock("@shared/lib/selector", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@shared/lib/selector/types");
  const { validateSelectorSnapshotResponse } = await import("@shared/lib/selector/snapshot");
  return {
    ...actual,
    runSelector: runSelectorMock,
    buildScreenerUrl: vi.fn((_input: unknown, baseUrl: string) => ({
      url: `${baseUrl}?dewsMax=60`,
      divergenceWarnings: [],
    })),
    selectorAnswersToScreenerFilters: vi.fn(() => ({ filters: {}, divergenceWarnings: [] })),
    validateSelectorSnapshotResponse,
    getTemplate: vi.fn(() => ({ oneLineExplanation: "Dimension watch line for test." })),
    SELECTOR_VERSION: "selector-v1.2",
    ENGINE_VERSION: "selector-v1.2",
  };
});

vi.mock("@shared/lib/selector/data-adapter", () => ({
  buildSelectorRows: vi.fn(() => ({
    rows: new Map(),
    timestamp: 1_700_000_000_000,
    datasetHash: "a".repeat(64),
    methodologyVersions: {
      safetyScore: "v9",
      pegScoreAndDews: "v3",
      yieldIntelligence: "v8",
      exclusionFilters: "selector-v1.2",
    },
  })),
}));

// Hooks: stub the data-fetching layer so the engine receives "ready" data.

vi.mock("@/hooks/use-stablecoins", () => ({
  useStablecoins: () => ({
    data: { peggedAssets: [{ id: "usdc-circle", circulating: { peggedUSD: 32_000_000_000 } }] },
    dataUpdatedAt: 1,
    isLoading: false,
    isSuccess: true,
    error: null,
  }),
  useSupplyHistory: () => ({
    data: [],
    dataUpdatedAt: 1,
    isLoading: false,
    isSuccess: true,
    error: null,
  }),
}));

vi.mock("@/hooks/use-hydrated", () => ({
  useHydrated: () => true,
}));

vi.mock("@/hooks/api-hooks", () => makePickerQueryData());

vi.mock("@/lib/logos", () => ({
  getLogoSrc: () => undefined,
  logosById: {},
}));

vi.mock("next/link", async () => {
  return createNextLinkMock();
});

// Import AFTER mocks
import { SelectorClient } from "./client";
import { SELECTOR_STATE_DEFAULTS, toSelectorInput, transition } from "@/lib/selector-state";

// Helpers

function setUrlSearch(search: string) {
  window.history.replaceState(null, "", `/screener/picker/${search ? `?${search}` : ""}`);
}

beforeEach(() => {
  resetBrowserStorage();
  setUrlSearch("");
  installMatchMediaMock();
  runSelectorMock.mockReset();
  runSelectorMock.mockImplementation((input: SelectorInput) =>
    mockSelectorOutput({
      profile: input.profile,
      pegCurrency: input.pegCurrency ?? "USD",
      input,
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanupFrontendTest();
});

const treasuryResult = "p=treasury&h=6mplus&d=zero&v=custody&step=result";
const tradingResult = "p=trading&h=1to7d&d=tight&v=cex&u=24h&step=result";
const savedSnapshot = "sid=00112233445566778899aabbccddeeff";
const renderAt = (search = "") => {
  setUrlSearch(search);
  return render(<SelectorClient />);
};
type Rec = ReturnType<typeof mockSelectorOutput>["recommended"][number];
type TreasuryRec = Extract<Rec, { profile: "treasury" }>;
const treasuryRec = (overrides: Partial<TreasuryRec>): TreasuryRec => ({
  ...baseRecommendation,
  profile: "treasury",
  recommendedSource: null,
  perInputStaleness: null,
  ...overrides,
});

function renderTrading(perInputStaleness: NonNullable<Rec["perInputStaleness"]>) {
  runSelectorMock.mockImplementation((input: SelectorInput) => mockSelectorOutput({
    profile: "trading", input,
    recommended: [{ ...baseRecommendation, profile: "trading", recommendedSource: null, perInputStaleness }],
  }));
  return renderAt(tradingResult);
}

describe("SelectorClient — state machine", () => {
  it.each(["aborted", "superseded"] as const)("preserves %s share POST cancellation", async (kind) => {
    const error = new request.RequestFailure(kind, "/selector-snapshot/", "Cancelled share");
    const post = vi.spyOn(request, "requestJson").mockRejectedValue(error);
    const pane = vi.spyOn(resultPane, "ResultPane").mockReturnValue(<></>);
    try {
      renderAt(treasuryResult);
      await act(async () => { await expect(pane.mock.lastCall![0].onCopyShareLink()).rejects.toBe(error); });
    } finally {
      post.mockRestore();
      pane.mockRestore();
    }
  });

  it.each(["current", "reset", "relax", "relax-after-failure"])("admits clipboard fallback only for the current input (%s)", async (action) => {
    const pane = vi.spyOn(resultPane, "ResultPane").mockReturnValue(<></>);
    let rejectCopy!: (error: Error) => void;
    const writeText = vi.fn((_text: string) => new Promise<void>((_, reject) => { rejectCopy = reject; }));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    installSnapshotFetch({ sid: "a".repeat(32) });
    const search = "p=treasury&h=6mplus&d=zero&v=custody&u=any&step=result";
    renderAt(search);
    let pending!: Promise<void>;
    try {
      await act(async () => { pending = pane.mock.lastCall![0].onCopyShareLink().catch(() => {}); });
      expect(writeText).toHaveBeenCalledTimes(1);
      if (action === "reset") {
        act(() => pane.mock.lastCall![0].onStartOver());
        act(() => {
          setUrlSearch(search);
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
      }
      if (action === "relax") act(() => pane.mock.lastCall![0].onRelax("depegTolerance"));
      await act(async () => {
        rejectCopy(new Error("Clipboard blocked"));
        await pending;
      });
      expect(pane.mock.lastCall![0].shareFallbackUrl).toBe(action === "reset" || action === "relax" ? null : writeText.mock.calls[0][0]);
      if (action === "relax-after-failure") {
        act(() => pane.mock.lastCall![0].onRelax("depegTolerance"));
        expect(pane.mock.lastCall![0].shareFallbackUrl).toBeNull();
      }
    } finally {
      pane.mockRestore();
    }
  });

  it("silently discards a pending snapshot share when Relax changes the input", async () => {
    const pane = vi.spyOn(resultPane, "ResultPane");
    let finish!: () => void;
    const response = new Promise<{ body: { sid: string } }>((resolve) => {
      finish = () => resolve({ body: { sid: "a".repeat(32) } });
    });
    mockFetch([{ match: "/selector-snapshot/", respond: () => response }], { requireMatch: true });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      renderAt("p=treasury&h=6mplus&d=zero&v=custody&u=any&step=result");
      fireEvent.click(await screen.findByRole("button", { name: /Copy share link/i }));
      act(() => pane.mock.lastCall![0].onRelax("depegTolerance"));
      await act(async () => { finish(); await response; });
      expect(writeText).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("button", { name: /Copy share link/i })).toHaveProperty("disabled", false);
    } finally {
      pane.mockRestore();
    }
  });

  it("rehydrates down when URL claims a step beyond what's answerable", () => {
    renderAt("p=treasury&step=5");
    expect(screen.getAllByText(/How long do you plan to hold this position/i).length).toBeGreaterThan(0);
  });

  it("records a selected peg in the URL before moving to horizon", async () => {
    renderAt();
    fireEvent.click(screen.getByLabelText(/Hold under Treasury constraints/i));
    fireEvent.click(screen.getByRole("button", { name: /Next/i }));
    expect((await screen.findAllByText(/Which peg currency should it target/i)).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByLabelText(/EUR/i));
    fireEvent.click(screen.getByRole("button", { name: /Next/i }));
    expect(window.location.search).toContain("peg=EUR");
    expect(screen.getAllByText(/How long do you plan to hold this position/i).length).toBeGreaterThan(0);
  });

  it.each(["unsafe token", "all", "freeze"])("uses canonical ids regardless of the %s display symbol", async (symbol) => {
    runSelectorMock.mockImplementation((input: SelectorInput) => mockSelectorOutput({
      input,
      recommended: [
        treasuryRec({ id: "all depeg-step 100 usd-top25", symbol: "$USDC" }),
        treasuryRec({ id: "safe-fallback", symbol, name: "Safe Fallback", rank: 2 }),
      ],
    }));
    renderAt(treasuryResult);
    expect(await screen.findByText("/subscribe dews, depeg, safety safe-fallback")).toBeTruthy();
    expect(screen.queryByText(/all depeg-step 100 usd-top25/)).toBeNull();
  });

  it("copies both canonical DUSD targets without collapsing the shortlist to their shared ticker", async () => {
    const ids = ["dusd-alto", "dusd-standx"];
    runSelectorMock.mockImplementation((input: SelectorInput) => mockSelectorOutput({
      input,
      recommended: ids.map((id, i) => treasuryRec({ id, symbol: "DUSD", name: id, rank: i === 0 ? 1 : 2 })),
    }));
    renderAt(treasuryResult);
    const command = await screen.findByText("/subscribe dews, depeg, safety dusd-alto, dusd-standx");
    expect(command.textContent!.replace("/subscribe dews, depeg, safety ", "").split(", ")).toEqual(ids);
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
    fireEvent.click(command.parentElement!.querySelector("button")!);
    expect(clipboard.writeText).toHaveBeenCalledWith(command.textContent);
  });

  it("shows near misses even when a shortlist is present", async () => {
    const mod = await import("@shared/lib/selector");
    (mod.runSelector as ReturnType<typeof vi.fn>).mockImplementation((input: SelectorInput) => mockSelectorOutput({
      input,
      closestSurvivors: [{
        id: "near", symbol: "NEAR", failingDimension: "liquidity-floor",
        liveReading: "Liquidity 42", reason: "liquidity-floor", hypotheticalScore: 74.5,
      }],
    }));
    renderAt(treasuryResult);
    expect(await screen.findByText(/Near misses \/ why not shown/i)).toBeTruthy();
    expect(screen.getByText(/NEAR/)).toBeTruthy();
    expect(screen.getByText(/missed on liquidity/i)).toBeTruthy();
    expect(screen.getByText(/Hypothetical score 74.5/i)).toBeTruthy();
  });

  it("does not advance desktop depeg, venue, or exit choices until Next", async () => {
    renderAt("p=treasury&h=1to6m&d=tight&v=custody&u=24h&step=4");
    fireEvent.click(await screen.findByLabelText(/Moderate/i));
    expect(window.location.search).toContain("step=4");
    expect(screen.getAllByText(/How tight does the peg need to hold/i).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: /Next/i }));
    expect((await screen.findAllByText(/What custody or rail setup do you prefer/i)).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByLabelText(/Regulated custody/i));
    expect(window.location.search).toContain("step=5");
    expect(screen.queryByText(/how fast do you need to be out/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Next/i }));
    expect((await screen.findAllByText(/how fast do you need to be out/i)).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByLabelText(/Same day/i));
    expect(window.location.search).toContain("step=6");
    expect(screen.queryByText(/in scope USD stablecoins/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /See my shortlist/i }));
    expect(await screen.findByText(/in scope USD stablecoins/i)).toBeTruthy();
  });

  it("keeps mobile answer handlers local until the sticky CTA commits results", async () => {
    installMatchMediaMock(true);
    renderAt("p=trading&step=2");

    fireEvent.click(await screen.findByLabelText(/1 – 7 days/i));
    fireEvent.click(screen.getByLabelText(/Within 1%/i));
    fireEvent.click(screen.getByLabelText(/Centralized venues/i));
    fireEvent.click(screen.getByLabelText(/Same day/i));

    expect(window.location.search).toContain("step=2");
    expect(screen.queryByText(/in scope USD stablecoins/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /See my shortlist/i }));
    expect(await screen.findByText(/in scope USD stablecoins/i)).toBeTruthy();
  });

  it.each([
    ["enabled at the ADR-42 stale band", { pegSummary: 10_800, dexTvl: 43_200, dews: 21_600 }, false, false],
    ["blocked when pegSummary crosses band", { pegSummary: 10_801, dexTvl: 43_199, dews: 21_599 }, true, true],
    ["blocked when dexTvl crosses band", { pegSummary: 10_799, dexTvl: 43_201, dews: 21_599 }, true, true],
    ["blocked when dews crosses band", { pegSummary: 10_799, dexTvl: 43_199, dews: 21_601 }, true, true],
    ["blocked when freshness timestamps are missing", {}, true, false],
  ] as const)("Trading share link is %s", async (_label, staleness, disabled, expectBanner) => {
    renderTrading(staleness);
    const copy = await screen.findByRole("button", { name: /Copy share link/i });
    expect(copy.hasAttribute("disabled")).toBe(disabled);
    if (expectBanner) expect(screen.getByText(/share-link freshness limit/i)).toBeTruthy();
  });

  it("jumps directly to an answer step from result edit chips and clears snapshot state", async () => {
    installSnapshotFetch(mockSelectorOutput());
    renderAt(`${treasuryResult}&${savedSnapshot}`);

    fireEvent.click(await screen.findByRole("button", { name: /Edit peg:/i }));
    expect(window.location.search).not.toContain("sid=");
    expect(screen.getAllByText(/Which peg currency should it target/i).length).toBeGreaterThan(0);
  });

  it.each([false, true])("restores live answers and reevaluates current data with legacy output=%s", async (legacyOutput) => {
    renderAt(treasuryResult);
    expect(await screen.findByText("USDC")).toBeTruthy();

    await act(async () => { await Promise.resolve(); });
    const storageKey = "pharos.selector.sessionResult.v1";
    const stored = JSON.parse(window.sessionStorage.getItem(storageKey)!);
    expect(stored).toEqual({
      state: { ...SELECTOR_STATE_DEFAULTS, profile: "treasury", horizon: "6mplus", depegTolerance: "zero", venue: ["custody"], step: "result" },
      savedAt: expect.any(Number),
    });
    if (legacyOutput) window.sessionStorage.setItem(storageKey, JSON.stringify({ ...stored, output: mockSelectorOutput() }));
    cleanup();
    runSelectorMock.mockClear();
    renderAt();

    const restore = await screen.findByRole("button", { name: /Restore previous result/i });
    expect(runSelectorMock).not.toHaveBeenCalled();
    fireEvent.click(restore);

    expect(await screen.findByText(/Restored from this tab/i)).toBeTruthy();
    expect(await screen.findByText("USDC")).toBeTruthy();
    expect(runSelectorMock).toHaveBeenCalledWith(toSelectorInput(stored.state), expect.anything(), expect.anything());
  });
});

describe("selector-state input adapter", () => {
  const skipped = { ...SELECTOR_STATE_DEFAULTS, profile: "treasury" as const, horizon: "6mplus" as const, depegTolerance: "zero" as const, venue: ["custody" as const], exitSpeed: "1h" as const };

  it("reads a skipped exit answer as any on the mobile submit, the URL path and after relaxing", () => {
    const submitted = transition({ ...skipped, exitSpeed: null }, { type: "advance-to-result" });
    expect(submitted).toMatchObject({ exitSpeed: "any", step: "result" });
    expect(toSelectorInput({ ...skipped, step: "result" })?.exitSpeed).toBe("any");
    const relaxed = transition({ ...skipped, exitSpeed: null, step: "result" }, { type: "relax", constraint: "depegTolerance" });
    expect(toSelectorInput(relaxed)).toMatchObject({ depegTolerance: "tight", exitSpeed: "any" });
  });

  it("persists exact venue preferences into SelectorInput", () => {
    expect(toSelectorInput({
      ...SELECTOR_STATE_DEFAULTS, profile: "yield", pegCurrency: "USD",
      horizon: "1to4w", depegTolerance: "tight", venue: ["dex"], exitSpeed: "24h",
    })?.venuePreferences).toEqual(["dex"]);
  });

  it.each([
    ["maps Treasury DeFi-native rail preference to stronger selector intent", "active", "onchain-only", "required"],
    ["maps Treasury regulated custody rail preference to regulated custody intent", "custody", "regulated-only", "any"],
  ] as const)("%s", (_name, venue, custody, decentralization) => {
    const input = toSelectorInput({
      ...SELECTOR_STATE_DEFAULTS, profile: "treasury", pegCurrency: "USD",
      horizon: "1to6m", depegTolerance: "tight", venue: [venue], exitSpeed: "any",
    });
    expect(input?.custodyOk).toBe(custody);
    expect(input?.decentralization).toBe(decentralization);
  });
});

describe("SelectorClient — snapshot recall", () => {
  it("renders sid-only share links from the frozen snapshot output", async () => {
    const fetchMock = installSnapshotFetch(mockSelectorOutput());
    renderAt(savedSnapshot);

    expect((await screen.findAllByText(/Shortlist/i)).length).toBeGreaterThan(0);
    expect(screen.getByText("USDC")).toBeTruthy();
    expect(screen.getByText(/Showing snapshot/i)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      "/selector-snapshot/00112233445566778899aabbccddeeff",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("renders server-recomputed replay output as Pharos-verified", async () => {
    installSnapshotFetch(createVerifiedSelectorSnapshot(mockSelectorOutput()));
    renderAt(savedSnapshot);

    expect(await screen.findByText("Pharos-verified snapshot")).toBeTruthy();
    expect(screen.getByText(/recomputed this snapshot from canonical source data/i)).toBeTruthy();
    expect(screen.queryByText("Unverified client snapshot")).toBeNull();
  });

  it("shows a snapshot-miss banner when a missing snapshot is recomputed from current data", async () => {
    installSnapshotFetch({}, 404);
    renderAt("p=treasury&h=6mplus&d=zero&v=custody&step=result&sid=ffffffffffffffffffffffffffffffff");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(await screen.findByText(/Original snapshot no longer cached/i)).toBeTruthy();
    expect(screen.getByText("USDC")).toBeTruthy();
  });

  it.each(["timestamp", "recommended"])("rejects a corrupt required snapshot field: %s", async (field) => {
    installSnapshotFetch({ ...mockSelectorOutput(), [field]: "invalid" });
    renderAt(savedSnapshot);
    expect(await screen.findByText(/snapshot data is corrupt/i)).toBeTruthy();
  });

  it("does not fetch malformed snapshot ids and shows the invalid-link error", async () => {
    const fetchMock = mockFetch([], { requireMatch: true });
    renderAt("sid=not-a-valid-sid");
    await act(async () => { await Promise.resolve(); });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await screen.findByText(/snapshot id is invalid/i)).toBeTruthy();
  });

  it("keeps a frozen snapshot visible and compares it to current data", async () => {
    installSnapshotFetch(mockSelectorOutput());
    renderAt(savedSnapshot);

    fireEvent.click(await screen.findByRole("button", { name: /Compare to today/i }));
    expect(screen.getByText(/Showing snapshot/i)).toBeTruthy();
    expect(screen.getByText(/Current shortlist comparison/i)).toBeTruthy();
  });

  it("clears the snapshot id when adjusting a frozen result", async () => {
    installSnapshotFetch(mockSelectorOutput());
    renderAt(savedSnapshot);

    fireEvent.click(await screen.findByText(/Adjust answers/i));
    expect(window.location.search).not.toContain("sid=");
    expect(screen.getAllByText(/What are you using this stablecoin for/i).length).toBeGreaterThan(0);
  });

  it("keeps progress trail steps disabled on error snapshots and derives profile/steps from loaded ?sid= output", async () => {
    const { unmount } = renderAt("sid=not-a-valid-sid");
    expect(await screen.findByText(/snapshot id is invalid/i)).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Picker progress" }).querySelectorAll("button")).toHaveLength(0);
    unmount();

    installSnapshotFetch(mockSelectorOutput({
      profile: "treasury",
      input: { ...mockSelectorOutput().input, profile: "treasury", horizon: "6mplus", depegTolerance: "zero" },
    }));
    renderAt(savedSnapshot);

    expect(await screen.findByText("USDC")).toBeTruthy();
    const trail = screen.getByRole("navigation", { name: "Picker progress" });
    expect(trail.querySelectorAll("li")).toHaveLength(5);
    expect(trail.textContent).toContain("Rails");
    expect(trail.textContent).not.toContain("Exit");

    fireEvent.click(screen.getByRole("button", { name: /Step 2: Peg \(completed\)/i }));
    expect(window.location.search).not.toContain("sid=");
    expect(window.location.search).toContain("p=treasury");
    expect((await screen.findAllByText(/Which peg currency should it target/i)).length).toBeGreaterThan(0);
  });
});

describe("SelectorClient — adjust flow", () => {
  it("Adjust answers returns to Q1 with answers preserved in URL", async () => {
    renderAt(treasuryResult);
    fireEvent.click(await screen.findByText(/Adjust answers/i));
    expect(screen.getAllByText(/What are you using this stablecoin for/i).length).toBeGreaterThan(0);
    expect(window.location.search).toContain("p=treasury");
  });
});

describe("SelectorClient — Q4 multi-select", () => {
  it("does not advance to exit when ticking a Yield venue checkbox", async () => {
    renderAt("p=yield&h=1to4w&d=tight&step=5");
    expect((await screen.findAllByText(/Where will you put it to work/i)).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByLabelText(/Lending and structured opportunities/i));
    expect(screen.queryByText(/how fast do you need to be out/i)).toBeNull();
    expect(window.location.search).toContain("step=5");
  });

  it("renders a compact progress trail reflecting 5-step vs 6-step flow and jumps back on completed steps", async () => {
    renderAt("p=treasury&h=6mplus&d=zero&step=5");
    const progress = screen.getByRole("navigation", { name: "Picker progress" });
    expect(progress.querySelectorAll("li")).toHaveLength(5);
    expect(progress.querySelector('[aria-current="step"]')?.textContent).toContain("Rails");

    fireEvent.click(screen.getByRole("button", { name: /Step 2: Peg \(completed\)/i }));
    expect((await screen.findAllByText(/Which peg currency should it target/i)).length).toBeGreaterThan(0);
  });
});
