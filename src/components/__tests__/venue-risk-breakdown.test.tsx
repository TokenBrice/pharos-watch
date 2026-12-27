// @vitest-environment jsdom

import { expectLabel, expectNoText, expectText } from "@/test-utils/frontend";
import { render } from "@testing-library/react";
import { describe, it } from "vitest";
import { VenueRiskBreakdown } from "@/components/liquidity/venue-risk-breakdown";


describe("VenueRiskBreakdown", () => {
  it("renders the five category scores, tier, and weighted score", () => {
    render(
      <VenueRiskBreakdown
        scores={{ audits: 1, centralization: 4, fundsManagement: 3, liquidity: 2, operational: 2 }}
        tier="medium"
        weighted={2.9}
        confidence="verified"
      />,
    );
    expectLabel("Venue risk breakdown");
    expectText("medium");
    expectText("2.9/5");
    expectLabel("Audits & track record: 1 out of 5");
    expectLabel("Centralization & control: 4 out of 5");
    expectLabel("Operational: 2 out of 5");
    expectNoText(/confidence/);
  });

  it("flags low/partial confidence", () => {
    render(
      <VenueRiskBreakdown
        scores={{ audits: 4, centralization: 4, fundsManagement: 3, liquidity: 4, operational: 4 }}
        tier="high"
        weighted={3.7}
        confidence="low"
      />,
    );
    expectText("high");
    expectText("low confidence");
  });
});
