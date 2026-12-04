import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { handleCommodityDetail } from "./commodity";
import { handleCoinGeckoOnlyDetail } from "./coingecko-only";
import { handleCacheBackedDetail } from "./cache-fallback";
import { handleDefiLlamaDetail } from "./defillama";
import { isCommodityDetailMeta, type DetailResponseHelpers } from "./shared";

export function routeStablecoinDetail(
  config: {
    db: D1Database;
    stablecoinId: string;
    pegType: string;
    coingeckoApiKey?: string | null;
  },
  detail: DetailResponseHelpers,
): Promise<Response> {
  const meta = WORKER_TRACKED_META_BY_ID.get(config.stablecoinId);
  const geckoId = meta?.geckoId;

  if (isCommodityDetailMeta(meta)) {
    return handleCommodityDetail(
      {
        stablecoinId: config.stablecoinId,
        geckoId: meta.geckoId,
        protocolSlug: meta.protocolSlug ?? "",
        pegType: config.pegType,
        coingeckoApiKey: config.coingeckoApiKey,
      },
      detail,
    );
  }

  if (meta?.detailProvider === "coingecko" && geckoId) {
    return handleCoinGeckoOnlyDetail(
      {
        db: config.db,
        stablecoinId: config.stablecoinId,
        geckoId,
        pegType: config.pegType,
        coingeckoApiKey: config.coingeckoApiKey,
      },
      detail,
    );
  }

  if (meta?.detailProvider === "coingecko") {
    return handleCacheBackedDetail(
      {
        db: config.db,
        stablecoinId: config.stablecoinId,
        pegType: config.pegType,
      },
      detail,
    );
  }

  return handleDefiLlamaDetail(
    {
      db: config.db,
      stablecoinId: config.stablecoinId,
      llamaId: meta?.llamaId ?? config.stablecoinId,
      meta,
    },
    detail,
  );
}
