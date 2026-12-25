"use client";

import { useCallback, useMemo } from "react";
import Link from "next/link";
import { Building2, Search } from "lucide-react";
import { useUrlState } from "@/hooks/use-url-state";
import type { UrlStateSchema } from "@/lib/url-state";
import {
  ENTITY_KIND_VALUES,
  ENTITY_ROLE_VALUES,
  REGULATORY_PERIMETER_VALUES,
  type EntityKind,
  type EntityRole,
  type RegulatoryPerimeter,
} from "@shared/types/entities";
import {
  TableBody,
  TableCell,
  TableFrame,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/table";
import {
  ENTITY_KIND_LABELS,
  ENTITY_ROLE_LABELS,
  REGULATORY_PERIMETER_LABELS,
} from "@/lib/entities/labels";
import type { EntityDirectoryEntry } from "@/lib/entities/hub-model";

const SELECT_CLASS =
  "pharos-focus-ring min-h-11 rounded-full border border-border bg-background px-3 py-1 text-xs font-medium text-foreground transition-colors hover:border-foreground/30 sm:min-h-8";

interface EntitiesUrlState {
  q: string;
  kind: EntityKind | "all";
  role: EntityRole | "all";
  perimeter: RegulatoryPerimeter | "all";
  jurisdiction: string;
  group: string;
}

const ENTITY_KIND_FILTER_VALUES: readonly (EntityKind | "all")[] = ["all", ...ENTITY_KIND_VALUES];
const ENTITY_ROLE_FILTER_VALUES: readonly (EntityRole | "all")[] = ["all", ...ENTITY_ROLE_VALUES];
const REGULATORY_PERIMETER_FILTER_VALUES: readonly (RegulatoryPerimeter | "all")[] = [
  "all",
  ...REGULATORY_PERIMETER_VALUES,
];

export function EntitiesDirectoryClient({
  entries,
  corporateGroups,
  jurisdictions,
}: {
  entries: readonly EntityDirectoryEntry[];
  corporateGroups: readonly { groupId: string; name: string }[];
  jurisdictions: readonly string[];
}) {
  const schema = useMemo<UrlStateSchema<EntitiesUrlState>>(
    () => ({
      q: { kind: "string", defaultValue: "", trim: false },
      kind: { kind: "enum", defaultValue: "all", allowedValues: ENTITY_KIND_FILTER_VALUES },
      role: { kind: "enum", defaultValue: "all", allowedValues: ENTITY_ROLE_FILTER_VALUES },
      perimeter: { kind: "enum", defaultValue: "all", allowedValues: REGULATORY_PERIMETER_FILTER_VALUES },
      jurisdiction: { kind: "enum", defaultValue: "all", allowedValues: ["all", ...jurisdictions] },
      group: { kind: "enum", defaultValue: "all", allowedValues: ["all", ...corporateGroups.map((g) => g.groupId)] },
    }),
    [corporateGroups, jurisdictions],
  );
  const { state, patchState, replaceState } = useUrlState(schema);
  const { q: query, kind, role, perimeter, jurisdiction, group: groupId } = state;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (kind !== "all" && entry.kind !== kind) return false;
      if (role !== "all" && !entry.roles.includes(role)) return false;
      if (perimeter !== "all" && entry.regulatoryPerimeter !== perimeter) return false;
      if (jurisdiction !== "all" && entry.jurisdiction !== jurisdiction) return false;
      if (groupId !== "all" && entry.corporateGroupId !== groupId) return false;
      if (q) {
        const haystack = [
          entry.displayName,
          entry.legalName,
          entry.id,
          entry.jurisdiction,
          entry.corporateGroupName ?? "",
          ...entry.roles,
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [entries, query, kind, role, perimeter, jurisdiction, groupId]);

  const hasFilters =
    query.trim().length > 0 ||
    kind !== "all" ||
    role !== "all" ||
    perimeter !== "all" ||
    jurisdiction !== "all" ||
    groupId !== "all";

  const resetAll = useCallback(() => {
    replaceState({
      q: "",
      kind: "all",
      role: "all",
      perimeter: "all",
      jurisdiction: "all",
      group: "all",
    });
  }, [replaceState]);

  return (
    <div className="space-y-4">
      <div className="pharos-card-shell space-y-3 p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="flex flex-wrap items-baseline gap-x-2" aria-live="polite">
            <span className="pharos-numeric text-2xl font-semibold text-foreground">
              {filtered.length}
            </span>
            <span className="text-sm text-muted-foreground">
              of <span className="pharos-numeric text-foreground">{entries.length}</span> canonical entities &amp; protocols
            </span>
          </p>
          {hasFilters ? (
            <button
              type="button"
              onClick={resetAll}
              className="pharos-focus-ring pharos-control-pill min-h-11 px-3 py-1 text-xs sm:min-h-8"
            >
              Reset filters
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(event) => patchState({ q: event.target.value })}
              placeholder="Search legal entity, protocol, group..."
              aria-label="Search entities by name, legal name, jurisdiction, or role"
              className="pharos-focus-ring h-11 w-full rounded-full border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground sm:h-8"
            />
          </div>

          <select
            aria-label="Filter by entity kind"
            value={kind}
            onChange={(event) => patchState({ kind: event.target.value as EntityKind | "all" })}
            className={SELECT_CLASS}
          >
            <option value="all">Kind: All</option>
            {ENTITY_KIND_VALUES.map((value) => (
              <option key={value} value={value}>
                {ENTITY_KIND_LABELS[value]}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by entity role"
            value={role}
            onChange={(event) => patchState({ role: event.target.value as EntityRole | "all" })}
            className={SELECT_CLASS}
          >
            <option value="all">Role: All</option>
            {ENTITY_ROLE_VALUES.map((value) => (
              <option key={value} value={value}>
                {ENTITY_ROLE_LABELS[value]}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by regulatory perimeter"
            value={perimeter}
            onChange={(event) => patchState({ perimeter: event.target.value as RegulatoryPerimeter | "all" })}
            className={SELECT_CLASS}
          >
            <option value="all">Perimeter: All</option>
            {REGULATORY_PERIMETER_VALUES.map((value) => (
              <option key={value} value={value}>
                {REGULATORY_PERIMETER_LABELS[value]}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by jurisdiction"
            value={jurisdiction}
            onChange={(event) => patchState({ jurisdiction: event.target.value })}
            className={SELECT_CLASS}
          >
            <option value="all">Jurisdiction: All</option>
            {jurisdictions.map((code) => (
              <option key={code} value={code}>
                {code === "multi-chain" ? "Multi-chain" : code}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by corporate group"
            value={groupId}
            onChange={(event) => patchState({ group: event.target.value })}
            className={SELECT_CLASS}
          >
            <option value="all">Corporate group: All</option>
            {corporateGroups.map((group) => (
              <option key={group.groupId} value={group.groupId}>
                {group.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="pharos-empty-note border-dashed px-4 py-6 text-center text-sm">
          No canonical entities match the active filters.
        </div>
      ) : (
        <TableFrame tableAriaLabel="Canonical stablecoin entities and infrastructure directory" mobileScrollHint>
          <TableHeader>
            <TableRow>
              <TableHead>Entity / protocol</TableHead>
              <TableHead>Kind &amp; perimeter</TableHead>
              <TableHead>Jurisdiction</TableHead>
              <TableHead>Roles</TableHead>
              <TableHead className="text-right">Active coins</TableHead>
              <TableHead className="text-right">Direct custody</TableHead>
              <TableHead className="text-right">Borrow markets</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.map((entry) => (
              <TableRow key={entry.id}>
                <TableCell className="max-w-xs">
                  <Link
                    href={entry.href}
                    prefetch={false}
                    className="pharos-focus-ring inline-flex min-h-8 items-center gap-1.5 rounded-sm font-medium text-foreground hover:text-brand-accent-text hover:underline"
                  >
                    <Building2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">{entry.displayName}</span>
                  </Link>
                  {entry.legalName !== entry.displayName ? (
                    <p className="truncate text-2xs text-muted-foreground">{entry.legalName}</p>
                  ) : null}
                  {entry.corporateGroupName ? (
                    <p className="text-3xs text-muted-foreground">
                      Group: {entry.corporateGroupName} (ring-fenced)
                    </p>
                  ) : null}
                </TableCell>
                <TableCell>
                  <p className="text-xs font-medium text-foreground">{ENTITY_KIND_LABELS[entry.kind]}</p>
                  <p className="text-2xs text-muted-foreground">
                    {REGULATORY_PERIMETER_LABELS[entry.regulatoryPerimeter]}
                  </p>
                </TableCell>
                <TableCell>
                  <span className="pharos-numeric text-xs text-foreground">
                    {entry.jurisdiction === "multi-chain" ? "Multi-chain" : entry.jurisdiction}
                  </span>
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {entry.roles.slice(0, 3).map((r) => (
                      <span
                        key={r}
                        className="rounded-sm border border-border/60 bg-muted/40 px-1.5 py-0.5 text-3xs font-medium text-foreground"
                      >
                        {ENTITY_ROLE_LABELS[r]}
                      </span>
                    ))}
                    {entry.roles.length > 3 ? (
                      <span className="text-3xs text-muted-foreground">+{entry.roles.length - 3}</span>
                    ) : null}
                  </div>
                </TableCell>
                <TableCell className="text-right">
                  <span className="pharos-numeric text-xs font-semibold text-foreground">
                    {entry.activeCoinCount}
                  </span>
                </TableCell>
                <TableCell className="text-right">
                  <span className="pharos-numeric text-xs text-muted-foreground">
                    {entry.directCustodianCoinCount > 0 ? entry.directCustodianCoinCount : "—"}
                  </span>
                </TableCell>
                <TableCell className="text-right">
                  <span className="pharos-numeric text-xs text-muted-foreground">
                    {entry.borrowMarketCoinCount > 0 ? entry.borrowMarketCoinCount : "—"}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </TableFrame>
      )}
    </div>
  );
}
