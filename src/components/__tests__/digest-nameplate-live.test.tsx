// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DigestContentEntry } from "@shared/types/digest";

const { useDigestArchiveMock } = vi.hoisted(() => ({
  useDigestArchiveMock: vi.fn(),
}));

vi.mock("@/hooks/api-hooks", () => ({
  useDigestArchive: useDigestArchiveMock,
}));

vi.mock("next/font/local", () => ({
  default: () => ({ className: "mock-local-font", variable: "--mock-local-font" }),
}));

import { DigestNameplateLive } from "@/components/digest/digest-nameplate-live";

const seedEdition: DigestContentEntry = {
  date: "2026-08-31",
  generatedAt: Date.parse("2026-08-31T00:30:00Z") / 1000,
  digestType: "daily",
  title: "Build-time edition",
  text: "Captured edition text",
  extended: "",
  editionNumber: 42,
  llm: { servedModel: "claude-opus-5-5" },
};

afterEach(() => {
  useDigestArchiveMock.mockReset();
});

function mockArchive(entry?: Record<string, unknown>) {
  useDigestArchiveMock.mockReturnValue({
    data: entry ? { digests: [{ digestType: "daily", ...entry }] } : undefined,
  });
}

describe("DigestNameplateLive", () => {
  it("keeps the build-time edition and served model credit on first render", () => {
    mockArchive();
    render(<DigestNameplateLive initialLead={seedEdition} />);

    expect(screen.getByText("Issue #42")).toBeTruthy();
    expect(screen.getByText("Monday, August 31, 2026")).toBeTruthy();
    expect(screen.getByText("Written by Claude Opus 5.5")).toBeTruthy();
  });

  it("moves issue number, date, and model credit together to a newer live edition", () => {
    mockArchive();
    const view = render(<DigestNameplateLive initialLead={seedEdition} />);

    mockArchive({
      digestText: "Live edition text",
      digestTitle: "Live edition",
      generatedAt: Date.parse("2026-09-01T00:30:00Z") / 1000,
      editionNumber: 43,
      llm: { servedModel: "claude-sonnet-5" },
    });
    view.rerender(<DigestNameplateLive initialLead={seedEdition} />);

    expect(screen.getByText("Issue #43")).toBeTruthy();
    expect(screen.getByText("Tuesday, September 1, 2026")).toBeTruthy();
    expect(screen.getByText("Written by Claude Sonnet 5")).toBeTruthy();
    expect(screen.queryByText("Issue #42")).toBeNull();
  });

  it("omits a null or zero issue number and falls back cleanly when model is unrecorded", () => {
    mockArchive();
    const legacySeed = { ...seedEdition, editionNumber: 0, llm: undefined };
    const view = render(<DigestNameplateLive initialLead={legacySeed} />);

    expect(screen.queryByText(/Issue #/)).toBeNull();
    expect(screen.getByText("Monday, August 31, 2026")).toBeTruthy();
    expect(screen.getByText("Written by AI")).toBeTruthy();

    mockArchive({
      digestText: "Live edition text",
      digestTitle: "Live edition",
      generatedAt: Date.parse("2026-09-01T00:30:00Z") / 1000,
      editionNumber: undefined,
    });
    view.rerender(<DigestNameplateLive initialLead={legacySeed} />);

    expect(screen.queryByText(/Issue #/)).toBeNull();
    expect(screen.getByText("Tuesday, September 1, 2026")).toBeTruthy();
  });
});
