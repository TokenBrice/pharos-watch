import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DigestIntelligencePanel } from "@/components/digest/digest-intelligence";

describe("DigestIntelligencePanel", () => {
  it("prints bps figures, clickable standing links, inline outcome details, and sentence-case labels", () => {
    const html = renderToStaticMarkup(
      <DigestIntelligencePanel
        riskTape={[{ id: "depegs", label: "Depegs", value: "MSUSD 5070bps", tone: "critical", detail: "" }]}
        standingConditions={[{ stablecoinId: "pmusd", symbol: "pmUSD", ageDays: 124, currentBps: -4953 }]}
        forwardLookOutcomes={[{ id: "o1", triggerId: "trigger-o1", label: "USTB weekly supply move", status: "missed", detail: "Moved +$2M vs $15M." }]}
      />,
    );

    expect(html).toContain("MSUSD 5,070 bps");
    expect(html).toMatch(/href="\/stablecoin\/pmusd\/?"/);
    expect(html).toContain("pmUSD</a> d124 -4,953 bps");
    expect(html).toContain("Missed: USTB weekly supply move");
    expect(html).toContain("Moved +$2M vs $15M.");
    expect(html).toContain("Previous edition&#x27;s checks");
    expect(html).not.toContain("Yesterday");
    expect(html).not.toMatch(/uppercase|tracking-/);
  });

  it("keeps the direction of a standing deviation visible", () => {
    const render = (currentBps: number) => renderToStaticMarkup(
      <DigestIntelligencePanel
        standingConditions={[{ stablecoinId: "xau", symbol: "XAUm", ageDays: 10, currentBps }]}
      />,
    );
    const above = render(1660);
    const below = render(-1660);
    expect(above).toMatch(/href="\/stablecoin\/xau\/?"/);
    expect(above).toContain("XAUm</a> d10 +1,660 bps");
    expect(below).toContain("XAUm</a> d10 -1,660 bps");
    expect(above).not.toBe(below);
  });
});
