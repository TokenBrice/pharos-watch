import { isRecord } from "@shared/lib/type-guards";
import { runWithOverloadRetry, type OverloadRetryOptions } from "./d1-overload-retry";

/** Only distinct scan observations count toward quarantine. */
const DECODE_RETRY_LIMIT = 3;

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

/** Failures propagate so neither scanner can advance without a durable receipt. */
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
  const prior = await runWithOverloadRetry(
    () => db.prepare("SELECT value FROM cache WHERE key = ?").bind(key).first<{ value: string }>(),
    3, undefined, options.retry,
  );
  const parsed: unknown = prior ? JSON.parse(prior.value) : null;
  const state = isRecord(parsed) ? parsed : null;
  const previous = typeof state?.attempts === "number" && Number.isSafeInteger(state.attempts) ? state.attempts : 0;
  if (state?.quarantined === true && (!options.isDurable || options.isDurable(state))) {
    return { quarantined: true, attempts: previous, disposition: "decode-retry-exhausted" } as const;
  }
  // Upgrade legacy mint/burn receipts with their block hour without losing the verdict.
  const attempts = state?.quarantined === true ? Math.max(previous, DECODE_RETRY_LIMIT)
    : previous + (state?.observation === observation ? 0 : 1);
  const quarantined = attempts >= DECODE_RETRY_LIMIT;
  const result = { attempts, quarantined, disposition: quarantined ? "decode-retry-exhausted" : "decode-retry" } as const;
  const retained = boundedEvidence(evidence);
  const value = JSON.stringify({
    ...result, observation, reason: options.reason(quarantined), ...options.block,
    evidence: retained.fields, evidenceTruncated: retained.truncated,
  });
  await runWithOverloadRetry(
    () => db.prepare(`INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .bind(key, value, options.updatedAt).run(),
    3, undefined, options.retry,
  );
  return result;
}
