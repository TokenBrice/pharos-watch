import { PUBLIC_METHODOLOGY_LANES, type PublicMethodologyLane } from "@shared/lib/methodology-versions/registry.generated";
import { METHODOLOGY_HISTORY_ARCHIVES } from "@shared/lib/methodology-versions/archives";
import type { MethodologySiblingArchive } from "@/components/methodology-history/methodology-changelog-page";

export const CHANGELOG_ROUTE_META = Object.fromEntries(
  PUBLIC_METHODOLOGY_LANES.map((lane) => [lane.key, lane]),
) as Record<PublicMethodologyLane["key"], PublicMethodologyLane>;

export function getSiblingArchives(slug: string, activeArchive?: string): MethodologySiblingArchive[] {
  return METHODOLOGY_HISTORY_ARCHIVES.filter((entry) => entry.slug === slug).map((entry) => ({
    archive: entry.archive,
    href: entry.path,
    current: entry.archive === activeArchive,
  }));
}
