import { z } from "zod";
import { NAV_SUPPLY_LEDGER_FRESHNESS, type SupplementalOnChainSupplySource } from "@shared/lib/onchain-supply-probe";
import { throwIfAborted } from "../../../lib/abort";
import { fetchJsonPostWithRetry } from "../../../lib/json-request";

const BOUNDED_READ = { maxRetries: 0, maxResponseBytes: 64 * 1024 };
const InfoSchema = z.object({
  chain_id: z.literal("384da888112027f0321850a169f737c33e53b388aad48b5adace4bab97f437e0"),
  // Antelope block times are UTC without a zone suffix.
  head_block_time: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/),
});
const StatsSchema = z.record(z.string(), z.object({ supply: z.string() }));
/** An account with no balance row is not read as zero: every reviewed account has one. */
const BalanceSchema = z.tuple([z.string()]);

function parseAsset(text: string | undefined, symbol: string, decimals: number): bigint {
  const [amount, unit, extra] = text?.split(" ") ?? [];
  const digits = /^(\d{1,19})\.(\d{1,18})$/.exec(amount ?? "");
  if (!digits || unit !== symbol || extra !== undefined || digits[2]!.length !== decimals) throw new Error("xpr-asset-identity-mismatch");
  return BigInt(digits[1]! + digits[2]!);
}

/**
 * An XPR Network token's own supply record, less what the reviewed `excludedAccounts` hold. The head clock is
 * read first, so the count is never older than its date. Nodes serve no block pin: the reads follow each other.
 */
export async function fetchXprSupply(
  code: string,
  symbol: string,
  decimals: number,
  signal: AbortSignal,
  rpcUrls: readonly (string | undefined)[],
  maxAgeSec: number,
  excludedAccounts: readonly string[] = [],
): Promise<{ rawSupply: bigint; excludedRaw: bigint; observedAt: number; supplySource: SupplementalOnChainSupplySource }> {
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
      if (!Number.isFinite(age) || age > maxAgeSec || age < -NAV_SUPPLY_LEDGER_FRESHNESS.maxFutureSkewSec) {
        throw new Error("xpr-head-stale-or-future");
      }
      const stats = StatsSchema.parse(await read("get_currency_stats", { code, symbol }));
      const total = parseAsset(stats[symbol]?.supply, symbol, decimals);
      let excludedRaw = 0n;
      for (const account of excludedAccounts) {
        const [balance] = BalanceSchema.parse(await read("get_currency_balance", { code, account, symbol }));
        excludedRaw += parseAsset(balance, symbol, decimals);
      }
      if (excludedRaw > total) throw new Error("xpr-excluded-exceeds-supply");
      return { rawSupply: total - excludedRaw, excludedRaw, observedAt,
        supplySource: excludedAccounts.length > 0 ? "onchain-circulating-supply" : "onchain-total-supply" };
    } catch (error) {
      throwIfAborted(signal);
      lastError = error;
    }
  }
  throw lastError;
}
