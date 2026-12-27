export const ZEPHYR_YIELD_HISTORY_POLICY = {
  stablecoinId: "zys-zephyr-protocol",
  symbol: "ZYS",
  sourceKey: "protocol-api:zys-zephyr-protocol",
  observationBucketSec: 3600,
  recordedAtClock: "source-observation",
} as const;

export const MORPHO_NET_YIELD_SOURCE_PREFIX = "protocol-api:morpho-net:";

/** Strip the `linked-variant:<childId>:` wrapper to recover the underlying source key. */
export function unwrapLinkedVariantSourceKey(sourceKey: string | null | undefined): string | null | undefined {
  return sourceKey?.replace(/^linked-variant:[^:]+:/, "");
}

export function isMorphoNetYieldSourceKey(sourceKey: string | null | undefined): boolean {
  return unwrapLinkedVariantSourceKey(sourceKey)?.startsWith(MORPHO_NET_YIELD_SOURCE_PREFIX) === true;
}

export function usesYieldObservationHistoryClock(sourceKey: string): boolean {
  return unwrapLinkedVariantSourceKey(sourceKey) === ZEPHYR_YIELD_HISTORY_POLICY.sourceKey;
}

export function getYieldHistorySampleAt(
  sourceKey: string,
  sourceObservedAt: number | null | undefined,
  fallbackRecordedAt: number,
): number {
  return usesYieldObservationHistoryClock(sourceKey)
    ? sourceObservedAt ?? fallbackRecordedAt
    : fallbackRecordedAt;
}

/**
 * Pendle and Beefy publish no observation time for a quote (yield v8.76), so
 * only the time Pharos received the quote can bound its age.
 */
export function isClocklessProviderSource(sourceKey: string | null | undefined): boolean {
  const baseKey = unwrapLinkedVariantSourceKey(sourceKey);
  return baseKey?.startsWith("protocol-api:pendle:") === true || baseKey?.startsWith("protocol-api:beefy:") === true;
}
