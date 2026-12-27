// @vitest-environment jsdom

import { expectNoText, expectRole, expectText } from "@/test-utils/frontend";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("next/font/local", () => ({
  default: () => ({ className: "mock-local-font", variable: "--mock-local-font" }),
}));

import ErrorPage from "./error";

const fetchSpy = vi.fn();

beforeEach(() => {
  fetchSpy.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cleanup();
});

describe("root app error boundary", () => {
  it("hides raw error.message in production", () => {
    vi.stubEnv("NODE_ENV", "production");

    render(<ErrorPage error={new Error("select * from secrets where leaked = 1")} reset={() => {}} />);

    expectText("The data didn't reach this page. Try again, or check /status/ if it keeps happening.");
    expectNoText("select * from secrets where leaked = 1");
  });

  it("makes no requests and calls reset on retry", () => {
    const reset = vi.fn();

    render(<ErrorPage error={new Error("boom")} reset={reset} />);

    expectText("The beam paused. The data is being re-aligned.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reset).toHaveBeenCalledTimes(1);
    expectNoText(/currently degraded/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("labels chunk-load failures as a reload", () => {
    const chunkError = new Error("Loading chunk 42 failed");
    chunkError.name = "ChunkLoadError";

    render(<ErrorPage error={chunkError} reset={() => {}} />);

    expectText("A newer version of the site is up.");
    expectRole("button", { name: "Reload page" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
