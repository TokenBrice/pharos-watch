import {
  DEFAULT_FILTERS,
  YIELD_LANDING_RISK_BUDGET,
  YIELD_RISK_ANY_PARAM,
  YIELD_RISK_BUDGET_SPECS,
  type YieldRiskBudgetKey,
  type YieldViewModelFilters,
  type YieldViewModelUrlParams,
} from "@/lib/yield-view-config";
import { YIELD_FILTER_AXIS_REGISTRY } from "@/lib/yield-view-model-filter-axes";
import type { YieldViewModelOptions } from "@/lib/yield-view-model-types";

function parseRiskBudgetParam(value: string | null | undefined): YieldRiskBudgetKey {
  if (value == null || value.trim() === "") return YIELD_LANDING_RISK_BUDGET;
  if (value === YIELD_RISK_ANY_PARAM || value === "all") return "all";
  return YIELD_RISK_BUDGET_SPECS.some((spec) => spec.key === value)
    ? (value as YieldRiskBudgetKey)
    : YIELD_LANDING_RISK_BUDGET;
}

function isKnownRiskBudgetParam(value: string): boolean {
  return value === YIELD_RISK_ANY_PARAM || value === "all"
    || YIELD_RISK_BUDGET_SPECS.some((spec) => spec.key === value);
}

export function riskBudgetUrlValue(key: YieldRiskBudgetKey): string {
  return key === "all" ? YIELD_RISK_ANY_PARAM : key;
}

/**
 * Applies the URL risk band to every risk-budget key the URL leaves unset, so
 * `/yield/` lands on the opportunistic band while explicit filter params still
 * win (stackable semantics). `risk=any` requests the neutral defaults.
 */
function expandRiskBudget(params: YieldViewModelUrlParams): {
  risk: YieldRiskBudgetKey;
  params: YieldViewModelUrlParams;
} {
  const risk = parseRiskBudgetParam(params.risk?.trim());
  const spec = YIELD_RISK_BUDGET_SPECS.find((entry) => entry.key === risk);
  const expanded: YieldViewModelUrlParams = { ...params };
  for (const [key, value] of Object.entries(spec?.overrides ?? {})) {
    const paramKey = key as keyof YieldViewModelUrlParams;
    const raw = expanded[paramKey];
    if ((raw == null || raw.trim() === "") && value != null) expanded[paramKey] = String(value);
  }
  return { risk, params: expanded };
}

export function normalizeFilters(rawParams: YieldViewModelUrlParams, options: YieldViewModelOptions): {
  filters: YieldViewModelFilters;
  normalizedParams: Record<keyof YieldViewModelUrlParams, string | null>;
  invalidParamKeys: Array<keyof YieldViewModelUrlParams>;
} {
  const { risk, params } = expandRiskBudget(rawParams);

  const filters: YieldViewModelFilters = { ...DEFAULT_FILTERS };
  const rawRisk = params.risk?.trim() ?? "";
  // A param that names a band (including the landing band and the "any"/"all"
  // neutral aliases) round-trips through its URL value; only unknown strings
  // fall back to the paramless landing state and get flagged for the rewrite.
  const normalizedParams = {
    risk: rawRisk !== "" && isKnownRiskBudgetParam(rawRisk) ? riskBudgetUrlValue(risk) : null,
  } as Record<keyof YieldViewModelUrlParams, string | null>;

  const mutableFilters = filters as unknown as Record<keyof YieldViewModelFilters, unknown>;
  for (const axis of YIELD_FILTER_AXIS_REGISTRY) {
    const parsed = axis.parse(params[axis.key], options);
    mutableFilters[axis.key] = parsed;
    normalizedParams[axis.key] = axis.serialize(parsed as never);
  }

  // Explicit neutral values still matter when the active band supplies a
  // non-neutral default. Removing them would change the next render's filters.
  const bandOverrides = YIELD_RISK_BUDGET_SPECS.find((entry) => entry.key === risk)?.overrides ?? {};
  for (const key of Object.keys(bandOverrides) as Array<keyof YieldViewModelFilters>) {
    if (rawParams[key] === filters[key] && normalizedParams[key] === null) {
      normalizedParams[key] = rawParams[key] ?? null;
    }
  }

  const orderedKeys: Array<keyof YieldViewModelUrlParams> = [
    "risk",
    ...(Object.keys(DEFAULT_FILTERS) as Array<keyof YieldViewModelFilters>),
  ];
  const invalidParamKeys = orderedKeys.filter((key) => {
    const raw = rawParams[key];
    const normalized = normalizedParams[key];
    if (raw == null || raw.trim() === "") return false;
    if (key === "risk") return !isKnownRiskBudgetParam(raw.trim());
    return raw !== normalized;
  });

  return { filters, normalizedParams, invalidParamKeys };
}
