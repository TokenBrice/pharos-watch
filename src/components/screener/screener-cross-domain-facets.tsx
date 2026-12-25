"use client";

import { useId, useMemo, useState } from "react";
import { Info } from "lucide-react";
import { GENIUS_STATUS_SHORT_LABELS } from "@shared/lib/genius";
import { MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import { REDEMPTION_ROUTE_FAMILY_DISPLAY } from "@shared/lib/classification";
import {
  GENIUS_AUTHORIZATION_STATUS_VALUES,
  MICA_STATUS_VALUES,
  type GeniusAuthorizationStatus,
  type MicaStatus,
} from "@shared/types/compliance-vocabulary";
import {
  RedemptionRouteFamilySchema,
  type RedemptionRouteFamily,
} from "@shared/types/redemption";
import type { ScreenerFilters } from "@/lib/screener-filters";
import { getScreenerCrossDomainIndex } from "@/lib/screener-cross-domain";

const MICA_OPTIONS: readonly { value: MicaStatus; label: string }[] = MICA_STATUS_VALUES.map(
  (value) => ({ value, label: MICA_STATUS_BADGE_STYLES[value].label }),
);

const GENIUS_OPTIONS: readonly { value: GeniusAuthorizationStatus; label: string }[] =
  GENIUS_AUTHORIZATION_STATUS_VALUES.map((value) => ({
    value,
    label: GENIUS_STATUS_SHORT_LABELS[value],
  }));

const REDEMPTION_FAMILY_OPTIONS: readonly { value: RedemptionRouteFamily; label: string }[] =
  RedemptionRouteFamilySchema.options.map((value) => ({
    value,
    label: REDEMPTION_ROUTE_FAMILY_DISPLAY[value].label,
  }));

function toggleValue<V extends string>(current: readonly V[], value: V): V[] {
  return current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
}

export function ScreenerCrossDomainFacets({
  filters,
  onChange,
}: {
  filters: ScreenerFilters;
  onChange: (next: ScreenerFilters) => void;
}) {
  const idPrefix = useId();
  const [entitySearch, setEntitySearch] = useState("");
  const index = useMemo(() => getScreenerCrossDomainIndex(), []);

  const filteredCustodians = useMemo(() => {
    const q = entitySearch.trim().toLowerCase();
    const list = q
      ? index.custodianOptions.filter(
          (opt) => opt.label.toLowerCase().includes(q) || opt.value.includes(q),
        )
      : index.custodianOptions;
    return list.slice(0, 20);
  }, [index.custodianOptions, entitySearch]);

  const filteredEntities = useMemo(() => {
    const q = entitySearch.trim().toLowerCase();
    const list = q
      ? index.entityOptions.filter(
          (opt) => opt.label.toLowerCase().includes(q) || opt.value.includes(q),
        )
      : index.entityOptions;
    return list.slice(0, 30);
  }, [index.entityOptions, entitySearch]);

  const topInfra = index.infraOptions.slice(0, 16);
  const topChains = index.chainOptions.slice(0, 16);

  return (
    <div className="space-y-3 border-t border-border/50 pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="pharos-label">Entities, compliance, yield, redemption &amp; chains</p>
        <p className="text-2xs text-muted-foreground">
          Entity &amp; custodian facets match direct legal-entity bindings only (`exposureLayer === direct`).
        </p>
      </div>

      {/* Entities & Custodians searchable selectors + Borrow-market toggle */}
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <div className="space-y-1.5">
          <label htmlFor={`${idPrefix}-entity-search`} className="pharos-label block">
            Filter entities / custodians list
          </label>
          <input
            id={`${idPrefix}-entity-search`}
            type="search"
            value={entitySearch}
            onChange={(event) => setEntitySearch(event.target.value)}
            placeholder="Search BNY, Brink's, Circle, Paxos..."
            className="pharos-focus-ring min-h-11 w-full rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground sm:min-h-9"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${idPrefix}-custodian-select`} className="pharos-label block">
            Direct custodians
          </label>
          <select
            id={`${idPrefix}-custodian-select`}
            value=""
            onChange={(event) => {
              const selected = event.target.value;
              if (!selected) return;
              onChange({
                ...filters,
                custodians: toggleValue(filters.custodians, selected),
              });
            }}
            className="pharos-focus-ring min-h-11 w-full rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-xs text-foreground sm:min-h-9"
          >
            <option value="">
              {filters.custodians.length > 0
                ? `Add/remove custodian (${filters.custodians.length} selected)`
                : "Select direct custodian..."}
            </option>
            {filteredCustodians.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {filters.custodians.includes(opt.value) ? "✓ " : ""}
                {opt.label} ({opt.count})
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${idPrefix}-entity-select`} className="pharos-label block">
            Any direct legal entity (issuer / attestor / custodian)
          </label>
          <select
            id={`${idPrefix}-entity-select`}
            value=""
            onChange={(event) => {
              const selected = event.target.value;
              if (!selected) return;
              onChange({
                ...filters,
                entities: toggleValue(filters.entities, selected),
              });
            }}
            className="pharos-focus-ring min-h-11 w-full rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-xs text-foreground sm:min-h-9"
          >
            <option value="">
              {filters.entities.length > 0
                ? `Add/remove entity (${filters.entities.length} selected)`
                : "Select direct legal entity..."}
            </option>
            {filteredEntities.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {filters.entities.includes(opt.value) ? "✓ " : ""}
                {opt.label} ({opt.count})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Infrastructure Rails & Non-Scoring Borrow-Market Toggle */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="pharos-label" id={`${idPrefix}-infra-label`}>
            Infrastructure &amp; protocol rails
          </span>
          <button
            type="button"
            aria-pressed={filters.hasBorrowExposure}
            onClick={() => onChange({ ...filters, hasBorrowExposure: !filters.hasBorrowExposure })}
            title="Informational; excluded from Safety Score backing weights and Dependency Map edges"
            className={`pharos-focus-ring pharos-control-pill inline-flex min-h-11 items-center gap-1.5 px-2.5 py-1 text-xs sm:min-h-8${
              filters.hasBorrowExposure ? " pharos-control-pill-active" : ""
            }`}
          >
            <Info className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>Has borrow-market collateral exposure (non-scoring)</span>
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby={`${idPrefix}-infra-label`}>
          {topInfra.map((option) => {
            const active = filters.infra.includes(option.value);
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => onChange({ ...filters, infra: toggleValue(filters.infra, option.value) })}
                className={`pharos-focus-ring pharos-control-pill whitespace-nowrap px-2.5 py-1${
                  active ? " pharos-control-pill-active" : ""
                }`}
              >
                <span>{option.label}</span>
                <span className="pharos-numeric ml-1 text-3xs opacity-75">{option.count}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* EU MiCA & US GENIUS status */}
      <div className="grid gap-3 lg:grid-cols-2">
        <div className="space-y-2">
          <span className="pharos-label" id={`${idPrefix}-mica-label`}>
            EU MiCA status
          </span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby={`${idPrefix}-mica-label`}>
            {MICA_OPTIONS.map((option) => {
              const active = filters.mica.includes(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChange({ ...filters, mica: toggleValue(filters.mica, option.value) })}
                  className={`pharos-focus-ring pharos-control-pill whitespace-nowrap px-2.5 py-1${
                    active ? " pharos-control-pill-active" : ""
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2">
          <span className="pharos-label" id={`${idPrefix}-genius-label`}>
            US GENIUS status
          </span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby={`${idPrefix}-genius-label`}>
            {GENIUS_OPTIONS.map((option) => {
              const active = filters.genius.includes(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChange({ ...filters, genius: toggleValue(filters.genius, option.value) })}
                  className={`pharos-focus-ring pharos-control-pill whitespace-nowrap px-2.5 py-1${
                    active ? " pharos-control-pill-active" : ""
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Yield/PYS thresholds & Redemption Route Family */}
      <div className="grid gap-3 lg:grid-cols-[minmax(10rem,0.55fr)_minmax(10rem,0.55fr)_minmax(18rem,1.4fr)]">
        <div className="space-y-2">
          <label htmlFor={`${idPrefix}-yield-min`} className="pharos-label block">
            30d APY (%) ≥
          </label>
          <input
            id={`${idPrefix}-yield-min`}
            type="number"
            inputMode="decimal"
            min={0}
            max={100}
            step={0.5}
            value={filters.yieldMin || ""}
            placeholder="0"
            onChange={(event) => {
              const raw = event.target.value;
              const num = raw === "" ? 0 : Math.max(0, Math.min(100, Number(raw)));
              if (Number.isFinite(num)) onChange({ ...filters, yieldMin: num });
            }}
            className="pharos-focus-ring pharos-numeric min-h-11 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm sm:min-h-9"
          />
        </div>

        <div className="space-y-2">
          <label htmlFor={`${idPrefix}-pys-min`} className="pharos-label block">
            Yield PYS ≥
          </label>
          <input
            id={`${idPrefix}-pys-min`}
            type="number"
            inputMode="numeric"
            min={0}
            max={100}
            step={1}
            value={filters.pysMin || ""}
            placeholder="0"
            onChange={(event) => {
              const raw = event.target.value;
              const num = raw === "" ? 0 : Math.max(0, Math.min(100, Number(raw)));
              if (Number.isFinite(num)) onChange({ ...filters, pysMin: num });
            }}
            className="pharos-focus-ring pharos-numeric min-h-11 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 text-sm sm:min-h-9"
          />
        </div>

        <div className="space-y-2">
          <span className="pharos-label" id={`${idPrefix}-redemption-label`}>
            Redemption route family
          </span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby={`${idPrefix}-redemption-label`}>
            {REDEMPTION_FAMILY_OPTIONS.map((option) => {
              const active = filters.redemptionFamily.includes(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    onChange({
                      ...filters,
                      redemptionFamily: toggleValue(filters.redemptionFamily, option.value),
                    })
                  }
                  className={`pharos-focus-ring pharos-control-pill whitespace-nowrap px-2.5 py-1${
                    active ? " pharos-control-pill-active" : ""
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Chains */}
      <div className="space-y-2">
        <span className="pharos-label" id={`${idPrefix}-chains-label`}>
          Chains (top deployments)
        </span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby={`${idPrefix}-chains-label`}>
          {topChains.map((option) => {
            const active = filters.chains.includes(option.value);
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => onChange({ ...filters, chains: toggleValue(filters.chains, option.value) })}
                className={`pharos-focus-ring pharos-control-pill whitespace-nowrap px-2.5 py-1${
                  active ? " pharos-control-pill-active" : ""
                }`}
              >
                <span>{option.label}</span>
                <span className="pharos-numeric ml-1 text-3xs opacity-75">{option.count}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
