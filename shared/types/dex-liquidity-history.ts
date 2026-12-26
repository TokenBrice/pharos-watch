import { DexLiquidityHistoryPointSchema as BaseDexLiquidityHistoryPointSchema } from "./dex-liquidity";
import { buildDexLiquidityHistoryResponseSchema } from "./dex-liquidity-history-review";

export type { DexLiquidityHistoryPoint } from "./dex-liquidity-history-review";

export const DexLiquidityHistoryResponseSchema = buildDexLiquidityHistoryResponseSchema(BaseDexLiquidityHistoryPointSchema);
