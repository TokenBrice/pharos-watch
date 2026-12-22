import { sha256Hex } from "@shared/lib/sha256";
import { WORKER_ACTIVE_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { MintBurnSupplyReconciliationLeg } from "@shared/types/status";
import { throwIfAborted } from "../lib/abort";
import { decimalNumberFromBigInt } from "../lib/bigint";
import { createCronResult } from "../lib/cron-result";
import { getCache, setCache } from "../lib/db-cache";
import { getMintBurnRangeProofEligibility, PROVEN_FALSE_ZERO_REVIEW_REASON } from "../lib/mint-burn-conservation";
import { mintBurnConfigKey } from "../lib/mint-burn-contract-identity";
import { MINT_BURN_CONFIGS, type MintBurnContractConfig } from "../lib/mint-burn-contracts";
import { readMintBurnWindowContext } from "../lib/mint-burn-flows-service";
import {
  readMintBurnSupplyReconciliation,
  unresolvedMintBurnReviewTotal,
} from "../lib/mint-burn-supply-reconciliation";
import { recordOperatorAlertReceipt } from "../lib/status/operator-alert-health";
import { deliverOperatorAlert, type OperatorTelegramCreds as TelegramCreds } from "./cron-sentinel-rules";
import {
  enqueueOperatorQueueItem,
  formatCompactTokens,
  formatCompactUsd,
  formatOperatorAlertCard,
  isOperatorQuietHours,
  OPERATOR_ADMIN_URLS,
  OPERATOR_P2_QUEUE_KEY,
} from "./operator-alert-policy";

const ALERT_STATE_KEY = "mint-burn:daily-reconciliation:delivered";

const CONFIG_BY_KEY = new Map<string, MintBurnContractConfig>(
  MINT_BURN_CONFIGS.map((config) => [mintBurnConfigKey(config), config]),
);

function formatConfigName(configKey: string): string {
  const config = CONFIG_BY_KEY.get(configKey);
  return config ? `${config.symbol} (${config.chain.chainName})` : configKey;
}

function parseWindowDays(reason: string): number | null {
  const match = /^window-(\d+)d-review-suppression$/.exec(reason);
  return match ? Number(match[1]) : null;
}

function summarizeReconciliationFinding(
  leg: MintBurnSupplyReconciliationLeg,
  finding: MintBurnSupplyReconciliationLeg["activeFindings"][number],
): { detail: string; signaturePart: Record<string, unknown> } {
  const name = formatConfigName(leg.configKey);
  const config = CONFIG_BY_KEY.get(leg.configKey);
  const symbol = config?.symbol ?? "tokens";
  const decimals = leg.decimals ?? config?.decimals ?? 18;
  const isoDay = new Date(finding.day * 1000).toISOString().slice(0, 10);
  const windowDays = parseWindowDays(finding.reason);

  if (finding.status === "unexplained-residual") {
    return {
      detail: `${name} on ${isoDay}: native supply equation failed (residual raw ${finding.residualRaw ?? "nonzero"})`,
      signaturePart: {
        configKey: leg.configKey,
        status: finding.status,
        day: finding.day,
        reason: finding.reason,
        residualRaw: finding.residualRaw ?? null,
      },
    };
  }

  // Extract magnitude and top review reason from matching window or latest day receipt.
  const matchedWindow = windowDays != null
    ? leg.windows?.find((window) => window.days === windowDays)
    : undefined;
  const classes = matchedWindow?.classes ?? (leg.latest?.day === finding.day ? leg.latest.classes : null);
  const reviewByReason = matchedWindow?.reviewByReason ?? (leg.latest?.day === finding.day ? leg.latest.reviewByReason : null);
  const priceUsd = leg.latest?.priceUsd ?? null;
  const falseZeroLaw = config != null && getMintBurnRangeProofEligibility(config).supported;
  const unresolved = classes ? unresolvedMintBurnReviewTotal(classes.review, reviewByReason, falseZeroLaw) : null;

  const reviewBurnRaw = unresolved ? unresolved.burnRaw : null;
  const reviewMintRaw = unresolved ? unresolved.mintRaw : null;
  const countedBurnRaw = classes ? classes.counted.burnRaw : null;
  const reviewEventCount = unresolved ? unresolved.eventCount : null;
  const reviewBurnTokens = reviewBurnRaw != null ? decimalNumberFromBigInt(BigInt(reviewBurnRaw), decimals) : null;
  const reviewMintTokens = reviewMintRaw != null ? decimalNumberFromBigInt(BigInt(reviewMintRaw), decimals) : null;
  const isBurnDominant = reviewBurnRaw != null && reviewMintRaw != null
    ? BigInt(reviewBurnRaw) >= BigInt(reviewMintRaw)
    : true;
  const dominantTokens = isBurnDominant ? reviewBurnTokens : reviewMintTokens;
  const dominantDirection = isBurnDominant ? "burns" : "mints";
  const dominantUsd = priceUsd != null && dominantTokens != null ? dominantTokens * priceUsd : null;

  let burnShareSuffix = "";
  if (isBurnDominant && reviewBurnRaw != null && countedBurnRaw != null) {
    const totalBurns = BigInt(reviewBurnRaw) + BigInt(countedBurnRaw);
    if (totalBurns > 0n) {
      const pct = Number((BigInt(reviewBurnRaw) * 1000n) / totalBurns) / 10;
      burnShareSuffix = `, ${pct.toFixed(0)}% of ${windowDays ? `${windowDays}d` : "daily"} burns`;
    }
  }

  let topReason = finding.reason;
  if (reviewByReason) {
    const sorted = Object.entries(reviewByReason)
      .filter(([reason]) => !(falseZeroLaw && reason === PROVEN_FALSE_ZERO_REVIEW_REASON))
      .sort((left, right) => {
        const leftTotal = BigInt(left[1].burnRaw) + BigInt(left[1].mintRaw);
        const rightTotal = BigInt(right[1].burnRaw) + BigInt(right[1].mintRaw);
        return rightTotal > leftTotal ? 1 : rightTotal < leftTotal ? -1 : 0;
      });
    if (sorted[0]) topReason = sorted[0][0];
  }

  const scopeLabel = windowDays != null ? `${windowDays}d rolling window` : isoDay;
  const magnitude = dominantTokens != null && dominantTokens > 0
    ? `${dominantUsd != null ? `${formatCompactUsd(dominantUsd)} (` : ""}${formatCompactTokens(dominantTokens)} ${symbol}${dominantUsd != null ? ")" : ""}`
      + `${reviewEventCount != null ? `, ${reviewEventCount} ${dominantDirection}` : ""}${burnShareSuffix}`
    : "material review volume (details in /admin/pipeline/)";
  const detail = `${name} (${scopeLabel}): ${magnitude} held under ${topReason} (supply residual = 0)`;

  // Rolling windows advance `day` every UTC midnight. Exclude `day` from the
  // rolling-window signature and key on actual unresolved raw totals (or explicit
  // null when historical class totals are absent) so proven false-zero dust or
  // calendar ticks never re-page an unchanged finding.
  const signaturePart = windowDays != null
    ? {
        configKey: leg.configKey,
        status: finding.status,
        reason: finding.reason,
        reviewBurnRaw,
        reviewMintRaw,
        residualRaw: finding.residualRaw ?? null,
      }
    : {
        configKey: leg.configKey,
        status: finding.status,
        day: finding.day,
        reason: finding.reason,
        reviewBurnRaw,
        reviewMintRaw,
        residualRaw: finding.residualRaw ?? null,
      };

  return { detail, signaturePart };
}

interface DeliveredTierSignatures {
  p1: string | null;
  p2: string | null;
  legacy: string | null;
}

function parseDeliveredSignatures(raw: string | undefined): DeliveredTierSignatures {
  if (!raw) return { p1: null, p2: null, legacy: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as { p1?: unknown; p2?: unknown };
      return {
        p1: typeof rec.p1 === "string" ? rec.p1 : null,
        p2: typeof rec.p2 === "string" ? rec.p2 : null,
        legacy: null,
      };
    }
  } catch { /* Legacy raw SHA-256 signature string. */ }
  return { p1: null, p2: null, legacy: raw };
}

/** Reads durable receipts only; missing/unsupported evidence is diagnostic, never an alert. */
export async function runMintBurnReconciliationWatchdog(db: D1Database, options: {
  nowSec: number;
  signal?: AbortSignal;
  operatorTelegramCreds?: TelegramCreds | null;
}) {
  const { nowSec, signal, operatorTelegramCreds } = options;
  throwIfAborted(signal);
  const context = await readMintBurnWindowContext(db, nowSec,
    MINT_BURN_CONFIGS.filter((config) => WORKER_ACTIVE_IDS.has(config.stablecoinId)));
  const legs = await readMintBurnSupplyReconciliation(db, context.diagnosticConfigs, nowSec);
  // Keep one latest finding per leg/kind; older unresolved days remain in /admin/pipeline/.
  // Preserve pre-enrichment shape so legacy single-SHA rollout migration matches HEAD byte-for-byte.
  const rawFindings = [...legs.values()].flatMap((leg) => {
    const latest = new Map<string, (typeof leg.activeFindings)[number]>();
    for (const finding of leg.activeFindings) {
      if ((latest.get(finding.status)?.day ?? -1) < finding.day) latest.set(finding.status, finding);
    }
    return [...latest.values()].map((finding) => ({ configKey: leg.configKey, ...finding }));
  }).sort((a, b) => a.configKey.localeCompare(b.configKey) || a.status.localeCompare(b.status));
  const findings = rawFindings.map((finding) => {
    const leg = legs.get(finding.configKey)!;
    const summary = summarizeReconciliationFinding(leg, finding);
    return { ...finding, detail: summary.detail, signaturePart: summary.signaturePart };
  });
  const firedRuleIds = [...new Set(findings.map((finding) => `mint-burn-${finding.status}`))];

  const p1Findings = findings.filter((finding) => finding.status === "unexplained-residual");
  const p2Findings = findings.filter((finding) => finding.status === "review-suppression");
  const legacySignature = sha256Hex(JSON.stringify(rawFindings));
  const p1Signature = sha256Hex(JSON.stringify(p1Findings.map((finding) => finding.signaturePart)));
  const p2Signature = sha256Hex(JSON.stringify(p2Findings.map((finding) => finding.signaturePart)));

  const previous = parseDeliveredSignatures((await getCache(db, ALERT_STATE_KEY, signal))?.value);
  const legacyMatched = previous.legacy !== null && previous.legacy === legacySignature;
  const p1Changed = !legacyMatched && previous.p1 !== p1Signature;
  const p2Changed = !legacyMatched && previous.p2 !== p2Signature;
  const nextDelivered = { p1: legacyMatched ? p1Signature : previous.p1, p2: legacyMatched ? p2Signature : previous.p2 };

  let p1Delivered = false;
  let p2Delivered = false;
  let p2DeferredQuietHours = false;
  let p1Pending = false;
  let p2Pending = false;
  let deliveryReason: string | null = null;
  let p2Dirty = legacyMatched;

  if (p1Changed) {
    if (p1Findings.length === 0) {
      nextDelivered.p1 = p1Signature;
      await setCache(db, ALERT_STATE_KEY, JSON.stringify(nextDelivered), signal);
    } else if (!operatorTelegramCreds) {
      p1Pending = true;
      deliveryReason = "operator-alert-credentials-missing";
    } else {
      const text = formatOperatorAlertCard({
        tier: "P1",
        area: "Mint/Burn",
        headline: p1Findings.length === 1
          ? `${formatConfigName(p1Findings[0]!.configKey)} supply reconciliation mismatch`
          : `${p1Findings.length} mint/burn supply reconciliation mismatches`,
        details: p1Findings.slice(0, 10).map((finding) => finding.detail),
        publicImpact: "Exact on-chain supply conservation failed; inspect before 8d raw pruning.",
        owner: "Engineering / coding agent (verify midnight blocks, logs, and event classes).",
        adminUrl: OPERATOR_ADMIN_URLS.pipeline,
      });
      const result = await deliverOperatorAlert(operatorTelegramCreds, text, signal);
      if (result.ok) {
        p1Delivered = true;
        nextDelivered.p1 = p1Signature;
        // Persist P1 acknowledgement before P2 work so a thrown P2 queue/delivery error never re-pages P1.
        await setCache(db, ALERT_STATE_KEY, JSON.stringify(nextDelivered), signal);
      } else {
        p1Pending = true;
        deliveryReason = "operator-alert-delivery-failed";
      }
    }
  }

  if (p2Changed) {
    if (p2Findings.length === 0) {
      nextDelivered.p2 = p2Signature;
      p2Dirty = true;
    } else if (!operatorTelegramCreds) {
      p2Pending = true;
      deliveryReason ??= "operator-alert-credentials-missing";
    } else {
      const headline = p2Findings.length === 1
        ? `${formatConfigName(p2Findings[0]!.configKey)} burn/mint classification review suppression`
        : `${p2Findings.length} tokens with material review-required burns/mints`;
      const details = p2Findings.slice(0, 10).map((finding) => finding.detail);
      const publicImpact = "None on published supply (exact conservation holds); counted burns/mints under-reported.";
      const owner = "Engineering / coding agent (inspect proof classifier before 8d raw pruning).";
      if (isOperatorQuietHours(nowSec)) {
        const enqueue = await enqueueOperatorQueueItem(db, OPERATOR_P2_QUEUE_KEY, {
          key: `mint-burn-reconciliation:${p2Signature.slice(0, 16)}`,
          source: "supply-reconciliation",
          area: "Mint/Burn",
          headline,
          details,
          publicImpact,
          owner,
          adminUrl: OPERATOR_ADMIN_URLS.pipeline,
          queuedAtSec: nowSec,
        }, signal);
        if (enqueue.enqueued) {
          p2DeferredQuietHours = true;
          nextDelivered.p2 = p2Signature;
          p2Dirty = true;
        } else {
          p2Pending = true;
          deliveryReason ??= enqueue.queueInvalid ? "operator-alert-queue-invalid" : "operator-alert-queue-full";
        }
      } else {
        const text = formatOperatorAlertCard({
          tier: "P2",
          area: "Mint/Burn",
          headline,
          details,
          publicImpact,
          owner,
          adminUrl: OPERATOR_ADMIN_URLS.pipeline,
        });
        const result = await deliverOperatorAlert(operatorTelegramCreds, text, signal);
        if (result.ok) {
          p2Delivered = true;
          nextDelivered.p2 = p2Signature;
          p2Dirty = true;
        } else {
          p2Pending = true;
          deliveryReason ??= "operator-alert-delivery-failed";
        }
      }
    }
  }

  if (p2Dirty) {
    await setCache(db, ALERT_STATE_KEY, JSON.stringify(nextDelivered), signal);
  }

  const delivered = p1Delivered || p2Delivered;
  const pendingBlocked = p1Pending || p2Pending;
  await recordOperatorAlertReceipt(db, "supplyReconciliation", {
    nowSec,
    operatorConfigured: operatorTelegramCreds != null,
    pending: pendingBlocked,
    delivered,
    reason: deliveryReason,
  }, signal);

  const statusCounts = Object.fromEntries(["ok", "unexplained-residual", "review-suppression", "unavailable", "unsupported-law"]
    .map((status) => [status, [...legs.values()].filter((leg) => leg.status === status).length]));
  const metadata = {
    checkedAt: nowSec,
    statusCounts,
    firedRuleIds,
    ...(findings.length ? { quality: { reason: "mint-burn-supply-reconciliation", reasons: firedRuleIds,
      findingCount: findings.length, findings: findings.slice(0, 10).map(({ signaturePart: _part, ...rest }) => rest) } } : {}),
    alerts: {
      operatorConfigured: operatorTelegramCreds != null,
      pending: pendingBlocked,
      deferredQuietHours: p2DeferredQuietHours,
      delivered,
      reason: deliveryReason,
    },
  };
  return deliveryReason
    ? createCronResult({ status: "degraded", itemCount: legs.size, metadata: { ...metadata, reason: deliveryReason } })
    : createCronResult({ itemCount: legs.size, metadata });
}
