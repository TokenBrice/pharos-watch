import type { z } from "zod";
import type { ApiDependencyMeta, ApiMetaEnvelope, ApiMetaWarningOnlySchema } from "@pharos/contracts/api-meta";
import type { SchemaLike } from "@shared/lib/schema-like";
import { isFiniteNumber, isRecord } from "@shared/lib/type-guards";

export function warningOnlyMeta(warning: string): z.output<typeof ApiMetaWarningOnlySchema> {
  return { status: "degraded", warning };
}

function isBudget(value: unknown): value is number | undefined {
  return value === undefined || (isFiniteNumber(value) && value >= 0);
}

function isKnownStatus(value: unknown) {
  return value === "fresh" || value === "degraded" || value === "stale";
}

// Legacy dependency clocks and reasons are best-effort. Invalid authority
// fields (status, budget or generation) discard only the affected dependency.
function normalizeDependency(value: unknown): ApiDependencyMeta | null {
  if (!isRecord(value)) return null;
  const { status, updatedAt, ageSeconds, reason, freshBudgetSec, generationId } = value;
  if (!isKnownStatus(status) && status !== "unavailable") return null;
  if (!isBudget(freshBudgetSec) || (generationId != null && typeof generationId !== "string")) return null;
  if ((typeof updatedAt === "number" && !isFiniteNumber(updatedAt))
    || (typeof ageSeconds === "number" && !isFiniteNumber(ageSeconds))) return null;
  return {
    status,
    updatedAt: typeof updatedAt === "number" || updatedAt === null ? updatedAt : undefined,
    ageSeconds: typeof ageSeconds === "number" || ageSeconds === null ? ageSeconds : undefined,
    reason: typeof reason === "string" || reason === null ? reason : undefined,
    ...(Object.hasOwn(value, "freshBudgetSec") && { freshBudgetSec }),
    ...(Object.hasOwn(value, "generationId") && { generationId }),
  };
}

const invalid = { success: false, error: { issues: [{ path: [], message: "Invalid freshness metadata" }] } } as const;

/** Mirror the normalized wire envelope, including Zod's stripping of unknown fields. */
export const ApiMetaLightSchema: SchemaLike<ApiMetaEnvelope> = {
  safeParse(value) {
    if (!isRecord(value)) return invalid;
    const entries: Record<string, ApiDependencyMeta> = {};
    if (isRecord(value.dependencies)) {
      for (const [key, raw] of Object.entries(value.dependencies)) {
        const dependency = normalizeDependency(raw);
        if (dependency && key !== "__proto__") entries[key] = dependency;
      }
    }
    const dependencies = Object.keys(entries).length ? entries : undefined;
    const warning = typeof value.warning === "string" || value.warning === null ? value.warning : undefined;
    const { status, updatedAt, ageSeconds, reason, assessedAt, freshBudgetSec, degradedBudgetSec } = value;
    if (status === "degraded" && typeof warning === "string"
      && updatedAt === undefined && ageSeconds === undefined && !dependencies) {
      const data = warningOnlyMeta(warning);
      if (Object.hasOwn(value, "updatedAt")) data.updatedAt = updatedAt;
      if (Object.hasOwn(value, "ageSeconds")) data.ageSeconds = ageSeconds;
      return { success: true, data: { ...data, dependencies } };
    }
    if (assessedAt !== undefined && !isFiniteNumber(assessedAt)) return invalid;
    if (!isBudget(freshBudgetSec) || !isBudget(degradedBudgetSec)) return invalid;
    const assessment = {
      ...(Object.hasOwn(value, "assessedAt") && { assessedAt }),
      ...(Object.hasOwn(value, "freshBudgetSec") && { freshBudgetSec }),
      ...(Object.hasOwn(value, "degradedBudgetSec") && { degradedBudgetSec }),
      warning,
      dependencies,
    };
    if (isKnownStatus(status) && isFiniteNumber(updatedAt) && (ageSeconds === null || isFiniteNumber(ageSeconds))) {
      return { success: true, data: { ...assessment, status, updatedAt, ageSeconds } };
    }
    if ((status === "stale" || status === "unknown") && updatedAt === null && ageSeconds === null && typeof reason === "string") {
      return { success: true, data: { ...assessment, status, updatedAt, ageSeconds, reason } };
    }
    return invalid;
  },
};
