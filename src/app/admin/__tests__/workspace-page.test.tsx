// @vitest-environment jsdom

import { createElement, lazy, Suspense, type ComponentType } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { notFoundMock, dynamicRegistrations, workspaceSpies } = vi.hoisted(() => ({
  notFoundMock: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  dynamicRegistrations: [] as Array<{
    loader: () => Promise<{ default: ComponentType }>;
    options?: { ssr?: boolean; loading?: ComponentType };
    invoked: number;
  }>,
  workspaceSpies: {
    actions: vi.fn(() => <div>Actions workspace</div>),
    comms: vi.fn(() => <div>Comms workspace</div>),
    crons: vi.fn(() => <div>Crons workspace</div>),
    history: vi.fn(() => <div>History workspace</div>),
    pipeline: vi.fn(() => <div>Pipeline workspace</div>),
    reliability: vi.fn(() => <div>Reliability workspace</div>),
  },
}));

vi.mock("next/navigation", () => ({ notFound: notFoundMock }));
vi.mock("next/dynamic", () => ({
  default: (
    loader: () => Promise<{ default: ComponentType }>,
    options?: { ssr?: boolean; loading?: ComponentType },
  ) => {
    const entry = { loader, options, invoked: 0 };
    dynamicRegistrations.push(entry);
    const LazyComponent = lazy(async () => {
      entry.invoked += 1;
      return loader();
    });
    return function DynamicWorkspace() {
      const Fallback = options?.loading;
      return createElement(
        Suspense,
        { fallback: Fallback ? createElement(Fallback) : null },
        createElement(LazyComponent),
      );
    };
  },
}));

vi.mock("../actions/client", () => ({ default: workspaceSpies.actions }));
vi.mock("../comms/client", () => ({ default: workspaceSpies.comms }));
vi.mock("../crons/client", () => ({ default: workspaceSpies.crons }));
vi.mock("../history/client", () => ({ default: workspaceSpies.history }));
vi.mock("../pipeline/client", () => ({ default: workspaceSpies.pipeline }));
vi.mock("../reliability/client", () => ({ default: workspaceSpies.reliability }));

import AdminWorkspacePage, { generateMetadata, generateStaticParams } from "../[workspace]/page";

describe("AdminWorkspacePage lazy workspace split", () => {
  beforeEach(() => {
    notFoundMock.mockClear();
    for (const spy of Object.values(workspaceSpies)) spy.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("exports static params for all 6 operator workspaces and registers 6 client-only dynamic loaders", () => {
    expect(generateStaticParams()).toEqual([
      { workspace: "actions" },
      { workspace: "comms" },
      { workspace: "crons" },
      { workspace: "history" },
      { workspace: "pipeline" },
      { workspace: "reliability" },
    ]);
    expect(dynamicRegistrations).toHaveLength(6);
    for (const registration of dynamicRegistrations) {
      expect(registration.options?.ssr).toBe(false);
      expect(typeof registration.options?.loading).toBe("function");
    }
  });

  it("preserves noindex metadata for valid and unknown workspaces", async () => {
    const valid = await generateMetadata({ params: Promise.resolve({ workspace: "crons" }) });
    expect(valid.robots).toEqual({ index: false, follow: false });
    expect(valid.alternates?.canonical).toBe("/admin/crons/");

    const unknown = await generateMetadata({ params: Promise.resolve({ workspace: "unknown" }) });
    expect(unknown).toEqual({
      title: "Admin Workspace Not Found",
      robots: { index: false, follow: false },
    });
  });

  it("calls notFound for unknown workspaces", async () => {
    await expect(AdminWorkspacePage({ params: Promise.resolve({ workspace: "unknown" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(notFoundMock).toHaveBeenCalledOnce();
  });

  it("lazily loads and renders only the requested workspace client", async () => {
    const beforeCounts = dynamicRegistrations.map((entry) => entry.invoked);
    const element = await AdminWorkspacePage({ params: Promise.resolve({ workspace: "pipeline" }) });
    render(element);

    expect(await screen.findByText("Pipeline workspace")).toBeTruthy();
    expect(workspaceSpies.pipeline).toHaveBeenCalledTimes(1);
    expect(workspaceSpies.actions).not.toHaveBeenCalled();
    expect(workspaceSpies.comms).not.toHaveBeenCalled();
    expect(workspaceSpies.crons).not.toHaveBeenCalled();
    expect(workspaceSpies.history).not.toHaveBeenCalled();
    expect(workspaceSpies.reliability).not.toHaveBeenCalled();

    const invokedDiff = dynamicRegistrations.map((entry, idx) => entry.invoked - beforeCounts[idx]!);
    expect(invokedDiff.filter((delta) => delta > 0)).toHaveLength(1);
  });
});
