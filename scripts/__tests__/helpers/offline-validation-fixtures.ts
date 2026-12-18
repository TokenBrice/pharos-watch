import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { buildSourceIndependenceReport } from "../../maintenance/audit-source-independence";
import { STRESS_ANCHORS } from "../../maintenance/backtest-stress-signals";

export const day = 86_400;
export const anchor = STRESS_ANCHORS[0]!;
const root = resolve(import.meta.dirname, "../../..");

export function cli(name: string, ...args: string[]) {
  const file = `scripts/maintenance/${name}.ts`;
  const result = spawnSync(process.execPath, ["--import", "tsx", file, ...args], {
    cwd: root,
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout };
}

export const liveCoin = {
  id: "synthetic-live",
  name: "Synthetic",
  symbol: "SYNTH",
  liveReservesConfig: {
    adapter: "erc4626-single-asset",
    version: 1,
    semantics: "single-asset",
    inputs: { primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" } },
    params: {},
  },
} as unknown as StablecoinMeta;

export const gapCoin = {
  id: "synthetic-gap",
  name: "Gap",
  symbol: "GAPX",
} as unknown as StablecoinMeta;

export const wranglerRows = [{
  results: [{ stablecoin_id: "x", observed_at: anchor.onsetAt - day, band: "ALERT" }],
}];

export const emptyWranglerRows = [{ results: [] }];

export const dews = Array.from({ length: 14 }, (_, index) => ({
  stablecoinId: anchor.stablecoinId,
  observedAt: anchor.onsetAt - (index + 1) * day,
  band: index === 2 ? "ALERT" : "CALM",
}));

export const eventOnEndDay = [{
  stablecoinId: anchor.stablecoinId,
  startedAt: anchor.resolvedAt + 3_600,
  endedAt: null,
}];

export const nullClockRows = [{
  stablecoin_id: anchor.stablecoinId,
  snapshot_date: anchor.onsetAt,
  observed_at: null,
  band: "DANGER",
}];

export const dewsInput = { dews };
export const eventInput = { dews, depeg_events: eventOnEndDay };
export const nullClockInput = { dews: nullClockRows };

export function syntheticReport() {
  return buildSourceIndependenceReport({
    activeCoins: [liveCoin, gapCoin],
    notes: {},
    scoreGradeLiveIds: new Set(["synthetic-live"]),
  });
}
