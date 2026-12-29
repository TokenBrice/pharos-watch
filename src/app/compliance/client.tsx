"use client";

import dynamic from "next/dynamic";
import type { ComplianceWorkbenchDataset } from "@/lib/compliance-view-model";
import { ComplianceContentLoadingState } from "./loading-state";

// Client-only: the static export carries the server-owned hero and regime
// summaries, never a prerendered copy of the URL-driven workbench (the
// dedicated regime hubs own the crawlable tables).
const ComplianceWorkbench = dynamic(
  () => import("@/components/compliance/compliance-client").then((mod) => mod.ComplianceClient),
  { ssr: false, loading: () => <ComplianceContentLoadingState /> },
);

/** Client-to-client boundary: Next can split the filter and table workbench from the route entry chunk. */
export function ComplianceClient({ dataset }: { dataset: ComplianceWorkbenchDataset }) {
  return <ComplianceWorkbench dataset={dataset} />;
}
