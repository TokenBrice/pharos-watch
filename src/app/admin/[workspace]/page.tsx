import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { buildPageMetadata } from "@/lib/page-metadata";
import { AdminWorkspaceLoader, type AdminDynamicWorkspaceId } from "./workspace-loader";

const WORKSPACES: Record<AdminDynamicWorkspaceId, { title: string; description: string }> = {
  actions: {
    title: "Operator Actions",
    description: "Access-protected recovery, audit, and backfill action workspace for Pharos operators.",
  },
  comms: {
    title: "Operator Comms",
    description: "Access-protected Telegram delivery and operator messaging workspace for Pharos operators.",
  },
  crons: {
    title: "Operator Crons",
    description: "Access-protected scheduled-job health and execution workspace for Pharos operators.",
  },
  history: {
    title: "Operator History",
    description: "Access-protected status transitions and release-correlation workspace for Pharos operators.",
  },
  pipeline: {
    title: "Operator Pipeline",
    description: "Access-protected stablecoin pipeline health workspace for Pharos operators.",
  },
  reliability: {
    title: "Operator Reliability",
    description: "Access-protected endpoint, cache, circuit, and demand reliability workspace for Pharos operators.",
  },
};

function resolveWorkspace(workspace: string): { id: AdminDynamicWorkspaceId; title: string; description: string } | null {
  if (!Object.hasOwn(WORKSPACES, workspace)) return null;
  const id = workspace as AdminDynamicWorkspaceId;
  return { id, ...WORKSPACES[id] };
}

export function generateStaticParams() {
  return (Object.keys(WORKSPACES) as AdminDynamicWorkspaceId[]).map((workspace) => ({ workspace }));
}

export async function generateMetadata({ params }: { params: Promise<{ workspace: string }> }): Promise<Metadata> {
  const entry = resolveWorkspace((await params).workspace);
  if (!entry) return { title: "Admin Workspace Not Found", robots: { index: false, follow: false } };
  return buildPageMetadata({
    title: entry.title,
    description: entry.description,
    canonical: `/admin/${entry.id}/`,
    robots: { index: false, follow: false },
  });
}

export default async function AdminWorkspacePage({ params }: { params: Promise<{ workspace: string }> }) {
  const entry = resolveWorkspace((await params).workspace);
  return entry ? <AdminWorkspaceLoader workspace={entry.id} /> : notFound();
}
