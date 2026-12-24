// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { DEWSBadge } from "@/components/dews/dews-badge";

describe("DEWSBadge", () => {
  it("returns null for CALM band", () => {
    const { container } = render(<DEWSBadge score={10} band="CALM" />);
    expect(container.firstChild).toBeNull();
  });

  it("renders WARNING band with label", () => {
    render(<DEWSBadge score={65} band="WARNING" />);
    expect(screen.getByText("Warning")).toBeTruthy();
  });

  it.each([
    ["sets tooltip with score info", () => <DEWSBadge score={65} band="WARNING" />, "65/100"],
    ["includes top signal in tooltip when signals provided", () => <DEWSBadge
        score={65}
        band="WARNING"
        signals={{
          supply: { value: 80, available: true },
          velocity: { value: 40, available: true },
        }}
      />, "Supply Velocity"],
    // Only velocity is available; supply should not be the top signal
    ["ignores unavailable signals and picks from available ones", () => <DEWSBadge
        score={65}
        band="WARNING"
        signals={{
          supply: { value: 80, available: false },
          velocity: { value: 40, available: true },
        }}
      />, "velocity"],
  ] as const)("%s", (_title, badge, expected) => {
    render(badge());
    const el = screen.getByText("Warning");
    expect(el.getAttribute("title")).toContain(expected);
  });
});
