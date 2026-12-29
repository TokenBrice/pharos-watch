import { LIVE_RESERVE_ADAPTER_KEYS, type LiveReserveAdapterKey } from "../types/live-reserve-core";
import {
  LIVE_RESERVE_ADAPTER_METADATA,
  LIVE_RESERVE_ADAPTER_STATUS_VALUES,
  type LiveReserveAdapterMetadataMap,
} from "./live-reserve-adapter-metadata";
import {
  LIVE_RESERVE_ADAPTER_PARAMS,
  type LiveReserveAdapterParamMap,
} from "./live-reserve-params";

export { LIVE_RESERVE_ADAPTER_STATUS_VALUES };

export type LiveReserveAdapterDefinitionMap = {
  [K in LiveReserveAdapterKey]: LiveReserveAdapterMetadataMap[K] & {
    paramsSchema: LiveReserveAdapterParamMap[K]["schema"];
    params: LiveReserveAdapterParamMap[K]["schema"];
  };
};

export const LIVE_RESERVE_ADAPTER_DEFINITIONS = Object.fromEntries(
  LIVE_RESERVE_ADAPTER_KEYS.map((key) => {
    const metadata = LIVE_RESERVE_ADAPTER_METADATA[key];
    const paramsSchema = LIVE_RESERVE_ADAPTER_PARAMS[key].schema;
    return [
      key,
      {
        ...metadata,
        paramsSchema,
        params: paramsSchema,
      },
    ];
  }),
) as LiveReserveAdapterDefinitionMap;
