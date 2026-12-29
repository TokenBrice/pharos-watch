"use client";

import dynamic from "next/dynamic";
import type { ComponentType } from "react";

export type AdminDynamicWorkspaceId = "actions" | "comms" | "crons" | "history" | "pipeline" | "reliability";

function AdminWorkspaceLoading() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      aria-label="Loading operator workspace"
      className="space-y-5 py-4 motion-safe:animate-pulse"
    >
      <span className="sr-only">Loading operator workspace...</span>
      <div className="h-7 w-48 bg-muted" aria-hidden="true" />
      <div className="h-4 w-full max-w-2xl bg-muted/70" aria-hidden="true" />
      <div className="grid gap-3 sm:grid-cols-3" aria-hidden="true">
        <div className="h-24 border-y border-border/60 bg-muted/30" />
        <div className="h-24 border-y border-border/60 bg-muted/30" />
        <div className="h-24 border-y border-border/60 bg-muted/30" />
      </div>
    </div>
  );
}

const WORKSPACE_CLIENTS: Record<AdminDynamicWorkspaceId, ComponentType> = {
  actions: dynamic(() => import("../actions/client"), { ssr: false, loading: AdminWorkspaceLoading }),
  comms: dynamic(() => import("../comms/client"), { ssr: false, loading: AdminWorkspaceLoading }),
  crons: dynamic(() => import("../crons/client"), { ssr: false, loading: AdminWorkspaceLoading }),
  history: dynamic(() => import("../history/client"), { ssr: false, loading: AdminWorkspaceLoading }),
  pipeline: dynamic(() => import("../pipeline/client"), { ssr: false, loading: AdminWorkspaceLoading }),
  reliability: dynamic(() => import("../reliability/client"), { ssr: false, loading: AdminWorkspaceLoading }),
};

export function AdminWorkspaceLoader({ workspace }: { workspace: AdminDynamicWorkspaceId }) {
  const WorkspaceClient = WORKSPACE_CLIENTS[workspace];
  return <WorkspaceClient />;
}
