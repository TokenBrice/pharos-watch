import { TELEGRAM_FLOW_CONTEXT_MAX_AGE_SEC } from "@shared/lib/api-freshness";
import { safeJsonParse } from "../../lib/api-cache-read";

/** Status labels stale flows, while alert context omits them. Neither can use a partial subtotal. */
export function parseCachedCoinFlow24h(
  cached: { value: string; updatedAt: number },
  nowSec: number,
  context: "telegram-context-flow" | "telegram-status-flow",
) {
  const parsed = safeJsonParse<{
    netFlowUsd?: unknown; updatedAt?: unknown; scanCoverage?: { complete?: unknown };
  } | null>(cached.value, null, context);
  if (!parsed || typeof parsed.netFlowUsd !== "number" || !Number.isFinite(parsed.netFlowUsd)
    || parsed.scanCoverage?.complete === false) return null;
  const updatedAt = typeof parsed.updatedAt === "number" ? parsed.updatedAt : cached.updatedAt;
  return {
    netFlowUsd: parsed.netFlowUsd,
    updatedAt,
    stale: nowSec - updatedAt > TELEGRAM_FLOW_CONTEXT_MAX_AGE_SEC,
    assessedAt: nowSec,
    freshBudgetSec: TELEGRAM_FLOW_CONTEXT_MAX_AGE_SEC,
  };
}
