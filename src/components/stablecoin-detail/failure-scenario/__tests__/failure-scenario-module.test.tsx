// @vitest-environment jsdom
import { expectNoRole, expectNoText } from "@/test-utils/frontend";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import failureScenarios from "@data/failure-scenarios.json";
import type {
  FailureScenario,
  FailureScenarioEvidence,
  FailureScenariosById,
  FailureScenarioStage,
} from "@shared/types/failure-scenarios";
import { selectFailureScenario } from "@shared/lib/failure-scenarios";
import { FailureScenarioModule } from "../failure-scenario-module";
import { FailureScenarioPreviewCard } from "../failure-scenario-preview-card";
import { ScenarioExplorer } from "../scenario-explorer";
import { projectFailureScenarioPreview } from "../scenario-preview";
import { buildScenarioClock, buildScenarioRoute, EVIDENCE_LABEL, parseElapsed } from "../scenario-model";
import {
  findSummaryBudgetViolations,
  SUMMARY_PROSE_MAX_WORDS,
  SUMMARY_VERDICT_MAX_WORDS,
} from "@shared/lib/summary-budget";
import { routeMapBreakpoint, routeMapWrappedBreakpoint } from "../route-map";

const scenarios = failureScenarios as FailureScenariosById;

/** The footer line that closes the module, after its sources fold. */
function footerLine(container: HTMLElement): Element {
  return container.querySelector("#failure-scenario-sources")!.nextElementSibling!;
}

describe("FailureScenarioModule claim-scoped evidence", () => {

  it("does not present approved USDC reserve access or redemption gates as verified on-chain", () => {
    const selection = selectFailureScenario(scenarios, "usdc-circle", {
      allowDrafts: false,
      now: new Date("2027-01-01T00:00:00Z"),
    });
    expect(selection).not.toBeNull();
    expect(selection!.isDraft).toBe(false);
    const { container } = render(<FailureScenarioModule selection={selection!} />);

    expect(within(footerLine(container) as HTMLElement).getByRole("link", { name: /^All published failure scenarios/ })
      .getAttribute("href")).toMatch(/^\/learn\/scenarios\/?$/);
    expect(footerLine(container).querySelector(".ml-auto")!.textContent).toMatch(
      /^Evidence pinned \d{4}-\d{2}-\d{2} · Ethereum block [\d,]+ · Content approved \d{4}-\d{2}-\d{2}$/,
    );
    expect(footerLine(container).textContent).not.toMatch(/verified|on[- ]?chain/i);
    for (const [id, evidence] of [
      ["bank-shock", "Inferred"],
      ["cash-access", "Inferred"],
      ["mint-queue", "Documented"],
      ["secondary-sale", "Inferred"],
    ]) {
      const summary = container.querySelector(`#failure-scenario-${id} > summary`)!;
      expect(summary.textContent).toContain(evidence);
      expect(summary.textContent).not.toContain("Verified onchain");
    }
    // A measured pool quote remains on-chain evidence only for that figure.
    // Figure and ticker render as separate mono tokens; match the whole value cell.
    const figure = screen.getByText((_, element) => element?.textContent === "1.0004 USDT" && element.childElementCount === 2);
    expect(figure.closest("[title]")?.getAttribute("title")).toBe("Verified onchain");
  });

  it("formats sub-unit figures and keeps word spacing out of the mono face", () => {
    // A fixed sub-unit value keeps this formatting case independent of the record's current quote.
    const original = scenarios["usde-ethena"]!;
    const scenario: FailureScenario = {
      ...original,
      keyFigures: original.keyFigures.map((figure) => (figure.value.endsWith("M tokens") ? { ...figure, value: "0.808M tokens" } : figure)),
      review: { status: "draft" },
    };
    render(<FailureScenarioModule selection={{ scenario, isDraft: true }} />);
    const figures = screen.getByRole("group", { name: "Key figures" });
    expect(figures.textContent).toContain("808K tokens");
    expect(figures.textContent).not.toContain("0.808M");
    const threshold = within(figures).getByText((_, element) => element?.textContent === "5 of 10" && element.childElementCount === 3);
    for (const token of threshold.children) expect(token.textContent).toBe(token.textContent!.trim());
  });

  it.each([
    { name: "mixed evidence", evidence: ["verified-onchain", "documented", "inferred", "unverified"] as FailureScenarioEvidence[] },
    { name: "fully on-chain evidence", evidence: ["verified-onchain"] as FailureScenarioEvidence[] },
  ])("retains per-claim labels without a blanket verification claim for $name", ({ evidence }) => {
    const original = scenarios["usdc-circle"]!;
    const scenario: FailureScenario = {
      ...original,
      stages: original.stages.map((stage, index) => ({ ...stage, evidence: evidence[index % evidence.length]! })),
      keyFigures: original.keyFigures.map((figure) => ({ ...figure, evidence: evidence[0]! })),
      defenders: original.defenders.map((defender) => ({ ...defender, evidence: evidence[0]! })),
      exposure: original.exposure.map((item) => ({ ...item, evidence: evidence[0]! })),
      review: { status: "draft" },
    };
    const { container } = render(<FailureScenarioModule selection={{ scenario, isDraft: true }} />);
    expect(footerLine(container).textContent).not.toMatch(/verified|on[- ]?chain/i);
    for (const stage of scenario.stages) {
      const summary = container.querySelector(`#failure-scenario-${stage.id} > summary`)!;
      expect(summary.textContent).toContain(EVIDENCE_LABEL[stage.evidence]);
    }
  });
});

function makeStage(id: string, elapsed: string): FailureScenarioStage {
  return {
    id,
    kind: "counterparty-failure",
    title: `Stage ${id}`,
    actor: "Settlement provider",
    action: "Suspend settlement",
    elapsed,
    cost: "Operational disruption",
    explanation: "Settlement stops while the provider reviews its obligations.",
    evidence: "inferred",
    sourceIds: ["fixture-source"],
  };
}

function makeScenario(overrides: Partial<FailureScenario> = {}): FailureScenario {
  return {
    coinId: "synthetic-linear",
    title: "How does Fixture Dollar break?",
    thesis: "Settlement disruption can leave holders unable to redeem.",
    premise: "Hypothetical: a settlement provider stops serving redemptions. This has not been observed.",
    stages: Array.from({ length: 5 }, (_, index) => makeStage(`linear-${index + 1}`, `T+${index}d`)),
    keyFigures: [{ value: "5 days", label: "Settlement horizon", evidence: "inferred", sourceIds: ["fixture-source"] }],
    defenders: [{ name: "Provider", verdict: "partial", why: "It can restore settlement.", evidence: "inferred", sourceIds: ["fixture-source"] }],
    falsifiers: [{ id: "independent-settlement", effect: "invalidates", condition: "An independent settlement path becomes available", status: "unverified" }],
    exposure: [],
    sources: [{ id: "fixture-source", label: "Synthetic evidence", url: "https://example.com/evidence" }],
    evidencePin: { chainId: 1, block: 1, observedAt: "2026-10-07" },
    review: { status: "draft" },
    ...overrides,
  };
}

const LINEAR = makeScenario();
const THREE_BRANCHES = makeScenario({
  coinId: "synthetic-three-routes",
  title: "How does Branch Dollar break?",
  stages: [
    makeStage("start", "T+0"),
    makeStage("fork", "T+1h"),
    makeStage("join", "T+2d"),
    makeStage("settlement", "T+3d"),
    makeStage("outcome", "T+4d"),
  ],
  branchPoint: {
    afterStageId: "fork",
    branches: [4, 2, 1].map((length, index) => ({
      id: `route-${index + 1}`,
      label: `Alternative ${index + 1}`,
      keys: `${index + 1} approvals`,
      premise: "A provider-specific interruption blocks settlement.",
      stages: Array.from({ length }, (_, step) => makeStage(`route-${index + 1}-${step + 1}`, `T+${step + 2}h`)),
    })),
  },
});
const NON_TIME = makeScenario({
  coinId: "synthetic-non-time",
  title: "How does Event Dollar break?",
  stages: ["Before opening", "When access stops", "During review", "After notification", "Until resolved"]
    .map((elapsed, index) => makeStage(`event-${index + 1}`, elapsed)),
});

function expectSummaryBudget(container: HTMLElement, scenario: FailureScenario) {
  const body = container.querySelector("#failure-scenario-body")!.cloneNode(true) as HTMLElement;
  body.querySelectorAll("[data-module-fold], footer, [data-evidence-footer]").forEach((fold) => fold.remove());
  expect(body.textContent).toContain(scenario.thesis);
  expect(findSummaryBudgetViolations(scenario.thesis, SUMMARY_VERDICT_MAX_WORDS)).toEqual([]);
  for (const paragraph of body.querySelectorAll("p")) {
    const text = paragraph.textContent?.trim() ?? "";
    if (text !== scenario.thesis) {
      expect({ text, violations: findSummaryBudgetViolations(text, SUMMARY_PROSE_MAX_WORDS) }).toEqual({ text, violations: [] });
    }
  }
  expect(findSummaryBudgetViolations(body.textContent ?? "", Number.POSITIVE_INFINITY)).toEqual([]);
}


const renderDraft = (scenario: FailureScenario) => render(<FailureScenarioModule selection={{ scenario, isDraft: true }} />);

describe("coin-agnostic failure scenarios", () => {
  it("stamps the evidence pin and approval date apart, in the footer, and folds the reviewer", () => {
    const scenario = makeScenario({
      sources: [{ ...LINEAR.sources[0]!, observedAt: "2026-10-06T09:00:00Z" }],
      evidencePin: { chainId: 1, block: 26_138_725, observedAt: "2026-10-07" },
      review: {
        status: "approved",
        reviewedBy: "Fixture Maintainer",
        reviewedAt: "2020-01-02T12:34:56Z",
        contentSha256: "a".repeat(64),
      },
    });
    const { container } = render(<FailureScenarioModule selection={{ scenario, isDraft: false }} />);
    // No header pill and no generic "Reviewed": the approval date is labelled as such, once.
    expect(screen.getAllByText(/^Content approved/).map((node) => node.textContent)).toEqual(["Content approved 2020-01-02"]);
    expectNoText(/^Reviewed/);
    expect(screen.getByText("Evidence pinned 2026-10-07")).toBeDefined();
    const stamp = screen.getByText(/^Ethereum block/);
    expect(stamp.textContent).toBe("Ethereum block 26,138,725");
    expect(stamp.classList.contains("whitespace-nowrap")).toBe(true);
    expect(within(stamp).getByText("26,138,725").classList.contains("pharos-numeric")).toBe(true);
    const sources = within(container.querySelector("#failure-scenario-sources")! as HTMLElement);
    expect(sources.getByText("Approved by Fixture Maintainer.")).toBeDefined();
    expect(sources.getByText("Observed 2026-10-06")).toBeDefined();
    expect(container.textContent).not.toMatch(/re-review|expir/i);
    expect(screen.getByText("Hypothetical · unscored")).toBeDefined();
    expectNoText("Draft · not approved");
    expectNoRole("note", { name: "Draft scenario" });
  });

  it("retains the draft chip and development notice without a reviewed date", () => {
    render(<FailureScenarioModule selection={{ scenario: LINEAR, isDraft: true }} />);
    expect(screen.getByText("Hypothetical · unscored")).toBeDefined();
    expect(screen.getByText("Draft · not approved")).toBeDefined();
    expect(screen.getByRole("note", { name: "Draft scenario" }).textContent)
      .toContain("Draft, not approved: development preview only.");
    expectNoText(/^Content approved/);
    expect(screen.getByText("Evidence pinned 2026-10-07")).toBeDefined();
    expectNoText(/^Approved by/);
  });

  it.each([
    { name: "five-step linear path", scenario: LINEAR, length: 5, breakpoint: "@[45rem]/evidence:block", hide: "@[45rem]/evidence:hidden", clock: true },
    { name: "nine-step three-route path", scenario: THREE_BRANCHES, length: 9, breakpoint: "@[78rem]/evidence:block", hide: "@[78rem]/evidence:hidden", clock: true },
    { name: "non-time labels", scenario: NON_TIME, length: 5, breakpoint: "@[45rem]/evidence:block", hide: "@[45rem]/evidence:hidden", clock: false },
  ])("renders $name as pure data", ({ scenario, length, breakpoint, hide, clock }) => {
    const { container } = renderDraft(scenario);
    expect(screen.getByRole("heading", { name: scenario.title })).toBeDefined();
    expectSummaryBudget(container, scenario);
    const route = buildScenarioRoute(scenario);
    expect(route.length).toBe(length);
    const horizontal = container.querySelector('[data-route-layout="horizontal"]')!;
    const vertical = container.querySelector('[data-route-layout="vertical"]')!;
    expect(horizontal.classList.contains(breakpoint)).toBe(true);
    expect(vertical.classList.contains(hide)).toBe(true);
    expect(horizontal.querySelectorAll("a")).toHaveLength(route.steps.length);
    expect(vertical.querySelectorAll("a")).toHaveLength(route.steps.length);
    expect(container.querySelectorAll("details[data-scenario-step]")).toHaveLength(route.steps.length);
    expect(Boolean(container.querySelector("#failure-scenario-clock"))).toBe(clock);
    // The fold names what the map lacks: each step's detail (and the timeline).
    expect(container.querySelector("#failure-scenario-path > summary")!.textContent).toBe(clock ? "Timeline & step details" : "Step details");
    expect(container.textContent).not.toMatch(/crvUSD|Convex|veCRV|vlCVX|PegKeeper/);
    // Path order and authored labels are retained, independently of the ruler.
    const steps = [...container.querySelectorAll("details[data-scenario-step]")];
    expect(steps.map((step) => step.id)).toEqual(route.steps.map((step) => `failure-scenario-${step.stage.id}`));
    for (const step of route.steps) {
      expect(within(container.querySelector(`#failure-scenario-${step.stage.id}`)! as HTMLElement).getByText(step.stage.elapsed)).toBeDefined();
    }
  });

  it("numbers every branch by path position and rejoins after the longest branch", () => {
    const route = buildScenarioRoute(THREE_BRANCHES);
    expect(route.lanes).toHaveLength(3);
    expect(route.lanes.map((lane) => lane.steps.map((step) => step.number))).toEqual([[3, 4, 5, 6], [3, 4], [3]]);
    expect(route.post.map((step) => step.number)).toEqual([7, 8, 9]);
    const { container } = render(<FailureScenarioModule selection={{ scenario: THREE_BRANCHES, isDraft: true }} />);
    expect(container.querySelectorAll('[data-route-layout="vertical"] [role="group"]')).toHaveLength(3);
    const path = container.querySelector("#failure-scenario-path")! as HTMLElement;
    fireEvent.click(within(path).getByRole("button", { name: "Expand all" }));
    expect(container.querySelectorAll("details[data-scenario-step][open]")).toHaveLength(route.steps.length);
    fireEvent.click(within(path).getByRole("button", { name: "Collapse all" }));
    expect(container.querySelectorAll("details[data-scenario-step][open]")).toHaveLength(0);
  });

  it("counts only drawn locks when the outcome also lacks a defense", () => {
    const annotated = new Set(["fork", "route-2-2", "outcome"]);
    const withDefense = (stage: FailureScenarioStage) => annotated.has(stage.id) ? { ...stage, missingDefense: `No guard at ${stage.id}` } : stage;
    const scenario = makeScenario({
      ...THREE_BRANCHES,
      stages: THREE_BRANCHES.stages.map(withDefense),
      branchPoint: { ...THREE_BRANCHES.branchPoint!, branches: THREE_BRANCHES.branchPoint!.branches.map((branch) => ({ ...branch, stages: branch.stages.map(withDefense) })) },
    });
    const { container } = renderDraft(scenario);
    // The fork stub and one rejoin carry locks; the outcome has no outgoing hop.
    expect(container.textContent).toContain("2 missing defenses between steps");
    for (const layout of ["horizontal", "vertical"]) {
      expect(container.querySelectorAll(`[data-route-layout="${layout}"] .lucide-lock-open`)).toHaveLength(2);
    }
    expect(container.querySelector("#failure-scenario-outcome > summary")!.textContent).toContain("No guard at outcome");
  });

  it("opens the corresponding step from the route map", () => {
    const { container } = render(<FailureScenarioModule selection={{ scenario: LINEAR, isDraft: true }} />);
    const step = container.querySelector("#failure-scenario-linear-3")! as HTMLDetailsElement;
    // jsdom lacks scrolling; this test covers the native disclosures and focus.
    step.scrollIntoView = () => {};
    fireEvent.click(container.querySelector('[data-route-layout="horizontal"] a[href="#failure-scenario-linear-3"]')!);
    expect(step.open).toBe(true);
    expect((container.querySelector("#failure-scenario-path") as HTMLDetailsElement).open).toBe(true);
    expect(document.activeElement).toBe(step.querySelector("summary"));
  });

  it("keeps path layout independent of time ordering", () => {
    const scenario = makeScenario({ stages: ["T+2w", "T+1d", "T+3w", "T+4d", "T+4w"].map((elapsed, index) => makeStage(`bank-${index}`, elapsed)) });
    const route = buildScenarioRoute(scenario);
    expect(buildScenarioClock(scenario, route)?.horizonHours).toBe(672);
    const { container } = renderDraft(scenario);
    expectSummaryBudget(container, scenario);
    expect(container.querySelectorAll("details[data-scenario-step]")).toHaveLength(5);
    expect(container.querySelector("#failure-scenario-clock")).not.toBeNull();
  });

  it.each(["T+0", "T+7d", "No timeline"])("omits the ruler for a single instant or no timeline: %s", (elapsed) => {
    const scenario = makeScenario({ stages: LINEAR.stages.map((stage) => ({ ...stage, elapsed })) });
    expect(buildScenarioClock(scenario, buildScenarioRoute(scenario))).toBeNull();
    const { container } = renderDraft(scenario);
    expect(container.querySelector("#failure-scenario-clock")).toBeNull();
    expect(container.querySelectorAll("details[data-scenario-step]")).toHaveLength(5);
  });

  it("does not silently plot a partial timeline, and retains an unplottable window as text", () => {
    const scenario = makeScenario({
      stages: LINEAR.stages.map((stage, index) => index === 2 ? { ...stage, elapsed: "Timing unknown" } : stage),
      window: { label: "Settlement window", fromStageId: "linear-1", toStageId: "linear-5", duration: "Several days", note: "Timing depends on the provider." },
    });
    const { container } = renderDraft(scenario);
    expect(container.querySelector("#failure-scenario-clock")).toBeNull();
    expect(screen.getByText("Settlement window · Several days")).toBeDefined();
    expect(container.textContent).toContain(scenario.window!.note);
  });

  it("marks a duration-based outcome as terminal on the clock", () => {
    const scenario = makeScenario({ stages: LINEAR.stages.map((stage, index) => index === 4 ? { ...stage, elapsed: "T+4d → T+1w" } : stage) });
    const clock = buildScenarioClock(scenario, buildScenarioRoute(scenario))!;
    expect(clock.rows[0].spans).toEqual([{ start: 96, end: 168, number: 5, hypothetical: true, terminal: true }]);
    const { container } = renderDraft(scenario);
    const ruler = container.querySelector('[role="img"]')!;
    expect(within(ruler as HTMLElement).getByText("5").classList.contains("bg-foreground")).toBe(true);
  });

  it("wraps a long linear path into two balanced rows before the vertical spine", () => {
    const scenario = makeScenario({ stages: Array.from({ length: 7 }, (_, index) => makeStage(`seven-${index + 1}`, `T+${index}d`)) });
    const { container } = renderDraft(scenario);
    const wrapped = container.querySelector('[data-route-layout="wrapped"]')!;
    expect(wrapped.className).toBe("hidden @[46rem]/evidence:block @[61rem]/evidence:hidden");
    expect(container.querySelector('[data-route-layout="vertical"]')!.className).toBe("@[46rem]/evidence:hidden");
    const items = [...wrapped.querySelectorAll("li")];
    expect(items).toHaveLength(7);
    expect(items.every((item) => item.classList.contains("basis-1/4"))).toBe(true);
    // A one-row linear map stretches every box to the row's tallest title.
    expect(container.querySelector('[data-route-layout="horizontal"] .self-center')).toBeNull();
    expect(routeMapWrappedBreakpoint(buildScenarioRoute(LINEAR))).toBeUndefined();
    expect(routeMapWrappedBreakpoint(buildScenarioRoute(THREE_BRANCHES))).toBeUndefined();
  });

  it("uses static length bands and an explicit vertical fallback", () => {
    for (const length of [1, 5, 6, 7, 8, 9, 10]) expect(routeMapBreakpoint(length)).toBeDefined();
    expect(routeMapBreakpoint(8)?.show).toBe("hidden @[69rem]/evidence:block");
    expect(routeMapBreakpoint(8, "flush")?.show).toBe("hidden @[65.5rem]/evidence:block");
    expect(routeMapBreakpoint(11)).toBeUndefined();
    const scenario = makeScenario({ stages: Array.from({ length: 11 }, (_, index) => makeStage(`long-${index}`, `T+${index}h`)) });
    const { container } = renderDraft(scenario);
    expect(container.querySelector('[data-route-layout="horizontal"]')).toBeNull();
    expect(container.querySelector('[data-route-layout="vertical"]')!.querySelectorAll("a")).toHaveLength(11);
  });

  it("projects a bounded profile preview and connects the dossier explorer to step hashes", () => {
    const scenario = scenarios["pusd-polymarket"]!;
    const preview = projectFailureScenarioPreview(scenario);
    const serialized = JSON.stringify(preview);
    for (const omitted of [
      scenario.stages[0]!.explanation,
      scenario.defenders[0]!.why,
      scenario.exposure[0]!.detail,
      scenario.falsifiers[0]!.condition,
      scenario.sources[0]!.url,
    ]) {
      expect(serialized).not.toContain(omitted);
    }
    const { container: previewDom, unmount } = render(<FailureScenarioPreviewCard coinId="pusd-polymarket" preview={preview} />);
    const ctaLinks = [...previewDom.querySelectorAll("a")].filter((a) => /^\/learn\/scenarios\/pusd-polymarket\/?$/.test(a.getAttribute("href") ?? ""));
    expect(ctaLinks).toHaveLength(1);
    const stepLink = previewDom.querySelector('[data-route-layout="horizontal"] a[href$="#failure-scenario-take-keys"]');
    expect(stepLink?.getAttribute("href")).toMatch(/^\/learn\/scenarios\/pusd-polymarket\/?#failure-scenario-take-keys$/);
    expect(previewDom.querySelector("details")).toBeNull();
    unmount();

    window.history.replaceState(null, "", "#failure-scenario-linear-4");
    const { container: dossierDom } = render(<ScenarioExplorer scenario={LINEAR} />);
    const activeHref = () => dossierDom.querySelector('[data-route-layout="horizontal"] a[aria-current="step"]')?.getAttribute("href");
    expect((dossierDom.querySelector("#failure-scenario-linear-4") as HTMLDetailsElement).open).toBe(true);
    expect(activeHref()).toBe("#failure-scenario-linear-4");
    const step2 = dossierDom.querySelector("#failure-scenario-linear-2") as HTMLDetailsElement;
    step2.scrollIntoView = () => {};
    fireEvent.click(dossierDom.querySelector('[data-route-layout="horizontal"] a[href="#failure-scenario-linear-2"]')!);
    expect([step2.open, activeHref()]).toEqual([true, "#failure-scenario-linear-2"]);
    // Bulk Expand all keeps the current step highlight instead of jumping to the last step.
    fireEvent.click(within(dossierDom).getByRole("button", { name: "Expand all" }));
    expect([dossierDom.querySelectorAll("details[data-scenario-step][open]").length, activeHref()]).toEqual([LINEAR.stages.length, "#failure-scenario-linear-2"]);
    // Browser Back restores the prior hash's active step highlight.
    window.history.replaceState(null, "", "#failure-scenario-linear-4");
    fireEvent(window, new PopStateEvent("popstate"));
    expect(activeHref()).toBe("#failure-scenario-linear-4");
    window.history.replaceState(null, "", "#");
  });
});

describe("elapsed-label clock convention", () => {
  it.each<[string, { start: number; end: number }]>([
    ["T+0", { start: 0, end: 0 }],
    ["T+0 (or earlier)", { start: 0, end: 0 }],
    ["T+30min", { start: 0.5, end: 0.5 }],
    ["T+1.5h", { start: 1.5, end: 1.5 }],
    ["T+2w", { start: 336, end: 336 }],
    ["T+0 → T+1d", { start: 0, end: 24 }],
  ])("parses explicit label %s", (label, expected) => {
    expect(parseElapsed(label)).toEqual(expected);
  });

  it.each(["Before opening", "T+7days", "T+3", "T+2d → T+1d", "About T+7d", "T+1.2.3h", "T+-1h", "T+0 → T+1h → T+2h"])("does not invent a position for %s", (label) => {
    expect(parseElapsed(label)).toBeNull();
  });
});
