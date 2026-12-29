import { isRecord } from "@shared/lib/type-guards";
import { runWithOverloadRetry, type OverloadRetryOptions } from "./d1-overload-retry";

/** Only distinct scan observations count toward quarantine. */
const DECODE_RETRY_LIMIT = 3;
const MAX_QUARANTINE_CAS_ROUNDS = 6;

/** Bounded identity/payload evidence shared by every durable decode-retry receipt. */
function boundedEvidence(evidence: unknown): { fields: Record<string, string | number | boolean>; truncated: boolean } {
  const fields: Record<string, string | number | boolean> = {};
  let truncated = false;
  if (evidence == null || typeof evidence !== "object") return { fields, truncated: evidence != null };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  for (const key of [
    "address", "blockHash", "blockNumber", "transactionHash", "transactionIndex", "logIndex",
    "block_number", "block_timestamp", "transaction_id", "event_index", "event_name", "contract_address",
    "data", "result",
  ]) {
    if (!(key in evidence)) continue;
    const value: unknown = Reflect.get(evidence, key);
    if (typeof value === "number" || typeof value === "boolean") {
      fields[key] = value;
    } else if (value != null) {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      const bytes = encoder.encode(text);
      const limit = key === "data" || key === "result" ? 4096 : 256;
      fields[key] = bytes.length > limit ? decoder.decode(bytes.subarray(0, limit), { stream: true }) : text;
      if (bytes.length > limit) truncated = true;
    }
  }
  return { fields, truncated };
}

function parseQuarantineState(raw: string | undefined): Record<string, unknown> | null {
  if (raw == null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Extract bounded distinct observation IDs, seeding legacy single-observation rows conservatively. */
function readRecordedObservations(state: Record<string, unknown> | null): number[] {
  if (!state) return [];
  const seen = new Set<number>();
  if (Array.isArray(state.observations)) {
    for (const item of state.observations) {
      if (typeof item === "number" && Number.isSafeInteger(item)) {
        seen.add(item);
      }
    }
  }
  if (typeof state.observation === "number" && Number.isSafeInteger(state.observation)) {
    seen.add(state.observation);
  }
  return [...seen].slice(-DECODE_RETRY_LIMIT);
}

/**
 * Record a decode failure using compare-and-swap against the exact prior value
 * (and insert-if-absent for first observations) while tracking the bounded set
 * of distinct observation IDs until exhaustion. On conflict or ambiguous D1
 * retry, re-read and recompute against the full observation set so a delayed
 * retry can neither double-count itself nor erase a durable quarantine receipt.
 *
 * Failures propagate so neither scanner can advance without a durable receipt.
 */
export async function recordLogDecodeFailure(
  db: D1Database,
  key: string,
  evidence: unknown,
  observation: number,
  options: {
    updatedAt: number;
    reason: (quarantined: boolean) => string;
    retry?: OverloadRetryOptions;
    block?: { blockNumber: number | null; blockTimestamp: number | null };
    isDurable?: (state: Record<string, unknown>) => boolean;
  },
) {
  const retained = boundedEvidence(evidence);

  for (let round = 0; round < MAX_QUARANTINE_CAS_ROUNDS; round++) {
    const prior = await runWithOverloadRetry(
      () => db.prepare("SELECT value FROM cache WHERE key = ?").bind(key).first<{ value: string }>(),
      3, undefined, options.retry,
    );
    const state = parseQuarantineState(prior?.value);
    const previous = typeof state?.attempts === "number" && Number.isSafeInteger(state.attempts) ? state.attempts : 0;
    const recordedObservations = readRecordedObservations(state);
    if (state?.quarantined === true && (!options.isDurable || options.isDurable(state))) {
      return { quarantined: true, attempts: previous, disposition: "decode-retry-exhausted" } as const;
    }
    const alreadyRecorded = recordedObservations.includes(observation);
    // A delayed retry for an observation already persisted in the set must not
    // double-count itself or overwrite a newer concurrent observation's state.
    if (alreadyRecorded && state?.quarantined !== true) {
      return {
        attempts: Math.max(previous, recordedObservations.length),
        quarantined: false,
        disposition: "decode-retry",
      } as const;
    }
    const observations = alreadyRecorded
      ? recordedObservations
      : [...recordedObservations, observation].slice(-DECODE_RETRY_LIMIT);
    // Upgrade legacy mint/burn receipts with their block hour without losing the verdict.
    const attempts = state?.quarantined === true
      ? Math.max(previous, DECODE_RETRY_LIMIT)
      : Math.max(previous, recordedObservations.length) + 1;
    const quarantined = attempts >= DECODE_RETRY_LIMIT;
    const result = { attempts, quarantined, disposition: quarantined ? "decode-retry-exhausted" : "decode-retry" } as const;
    const value = JSON.stringify({
      ...result, observation, observations, reason: options.reason(quarantined), ...options.block,
      evidence: retained.fields, evidenceTruncated: retained.truncated,
    });

    const write = prior == null
      ? await runWithOverloadRetry(
          () => db.prepare("INSERT OR IGNORE INTO cache (key, value, updated_at) VALUES (?, ?, ?)")
            .bind(key, value, options.updatedAt).run(),
          3, undefined, options.retry,
        )
      : await runWithOverloadRetry(
          () => db.prepare("UPDATE cache SET value = ?, updated_at = ? WHERE key = ? AND value = ?")
            .bind(value, options.updatedAt, key, prior.value).run(),
          3, undefined, options.retry,
        );
    if (Number(write.meta?.changes ?? 0) === 1) {
      return result;
    }
    // Zero changes means either our earlier write committed before an ambiguous
    // retry or a concurrent writer updated the row. Confirm via readback: only
    // an exact value match proves this write landed; otherwise loop and recompute.
    const current = await runWithOverloadRetry(
      () => db.prepare("SELECT value FROM cache WHERE key = ?").bind(key).first<{ value: string }>(),
      3, undefined, options.retry,
    );
    if (current?.value === value) {
      return result;
    }
  }

  throw new Error(`Log decode quarantine CAS contention exhausted for ${key}`);
}
