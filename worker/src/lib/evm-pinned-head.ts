import { fetchEvmBlockHeader, type EvmBlockHeader, type EvmBlockHeaderOptions } from "./evm-rpc";

export type FreshPinnedHead<Options extends EvmBlockHeaderOptions> =
  | { ok: true; header: EvmBlockHeader; pinnedOptions: Options & { stateBlockHash: `0x${string}` } }
  | { ok: false; header: EvmBlockHeader | null };

/**
 * Read the finalized head and pin later state reads to its hash only while it
 * is fresh: positive, not after `nowSec` (default: the clock after the read)
 * and at most `maxAgeSec` old. A rejected head is returned for diagnostics
 * only; it never yields pinned options.
 */
export async function readFreshPinnedHead<Options extends EvmBlockHeaderOptions>(
  chain: string,
  options: Options,
  freshness: { maxAgeSec: number; nowSec?: number },
): Promise<FreshPinnedHead<Options>> {
  const header = await fetchEvmBlockHeader(chain, "finalized", options);
  const nowSec = freshness.nowSec ?? Math.floor(Date.now() / 1000);
  if (!header || header.timestamp <= 0 || header.timestamp > nowSec || nowSec - header.timestamp > freshness.maxAgeSec) {
    return { ok: false, header };
  }
  return { ok: true, header, pinnedOptions: { ...options, stateBlockHash: header.hash } };
}
