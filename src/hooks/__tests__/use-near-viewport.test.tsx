// @vitest-environment jsdom

import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { cleanupFrontendTest, installIntersectionObserverMock } from "@/test-utils/frontend";

function Probe({ rootMargin }: { rootMargin?: string }) {
  const { ref, near } = useNearViewport<HTMLDivElement>(rootMargin);
  return <div ref={ref} data-testid="probe" data-near={String(near)} />;
}

function DelayedProbe({ show }: { show: boolean }) {
  const { ref, near } = useNearViewport<HTMLDivElement>();
  return show ? <div ref={ref} data-testid="probe" data-near={String(near)} /> : <span data-testid="loading" />;
}

let observers: ReturnType<typeof installIntersectionObserverMock>;

beforeEach(() => {
  observers = installIntersectionObserverMock();
});

afterEach(cleanupFrontendTest);

describe("useNearViewport", () => {
  it("observes an element that is attached after the initial hook effect", () => {
    const { getByTestId, rerender } = render(<DelayedProbe show={false} />);

    expect(getByTestId("loading")).toBeTruthy();

    rerender(<DelayedProbe show />);

    const probe = getByTestId("probe");
    expect(probe.dataset.near).toBe("false");
    const last = observers[observers.length - 1]!;
    act(() => last.trigger({
      isIntersecting: last.observe.mock.calls.some(([el]) => el === probe),
    }));
    expect(probe.dataset.near).toBe("true");
  });

  it("flips near=true and disconnects the observer when the element intersects", () => {
    const { getByTestId } = render(<Probe />);
    expect(getByTestId("probe").dataset.near).toBe("false");

    const instance = observers[observers.length - 1]!;
    expect(instance).toBeDefined();

    act(() => {
      instance.trigger({ isIntersecting: true });
    });

    expect(getByTestId("probe").dataset.near).toBe("true");
    expect(instance.disconnect).toHaveBeenCalled();
  });
});
