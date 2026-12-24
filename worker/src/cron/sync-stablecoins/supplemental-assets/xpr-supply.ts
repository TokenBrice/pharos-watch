import { z } from "zod";
import { NAV_SUPPLY_LEDGER_FRESHNESS } from "@shared/lib/onchain-supply-probe";
import { throwIfAborted } from "../../../lib/abort";
import { fetchJsonPostWithRetry } from "../../../lib/json-request";

const BOUNDED_READ = { maxRetries: 0, maxResponseBytes: 64 * 1024 };
const InfoSchema = z.object({
  chain_id: z.literal("384da888112027f0321850a169f737c33e53b388aad48b5adace4bab97f437e0"),
  // Antelope block times are UTC without a zone suffix.
  head_block_time: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/),
});
const StatsSchema = z.record(z.string(), z.object({ supply: z.string() }));

/** An XPR Network token's own supply record. The head clock is read first, so the count is never older than its date. */
export async function fetchXprSupply(
  code: string,
  symbol: string,
  decimals: number,
  signal: AbortSignal,
  rpcUrls: readonly (string | undefined)[],
): Promise<{ rawSupply: bigint; observedAt: number }> {
  let lastError: unknown = new Error("xpr-endpoint-unavailable");
  for (const url of rpcUrls) {
    if (!url) continue;
    throwIfAborted(signal);
    try {
      const read = (action: string, body: object) =>
        fetchJsonPostWithRetry<unknown>(`${url}/v1/chain/${action}`, body, signal, 10_000, undefined, BOUNDED_READ);
      const info = InfoSchema.parse(await read("get_info", {}));
      const observedAt = Math.floor(Date.parse(`${info.head_block_time}Z`) / 1000);
      const age = Date.now() / 1000 - observedAt;
      if (!Number.isFinite(age) || age > NAV_SUPPLY_LEDGER_FRESHNESS.maxAgeSec || age < -NAV_SUPPLY_LEDGER_FRESHNESS.maxFutureSkewSec) {
        throw new Error("xpr-head-stale-or-future");
      }
      const stats = StatsSchema.parse(await read("get_currency_stats", { code, symbol }));
      const [amount, unit, extra] = stats[symbol]?.supply.split(" ") ?? [];
      const digits = /^(\d{1,19})\.(\d{1,18})$/.exec(amount ?? "");
      if (!digits || unit !== symbol || extra !== undefined || digits[2]!.length !== decimals) throw new Error("xpr-supply-identity-mismatch");
      return { rawSupply: BigInt(digits[1]! + digits[2]!), observedAt };
    } catch (error) {
      throwIfAborted(signal);
      lastError = error;
    }
  }
  throw lastError;
}
