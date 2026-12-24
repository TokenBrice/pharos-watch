import { describe, expect, it } from "vitest";

import { encodeAddress, encodeUint256 } from "../../../lib/evm-selectors";
import { expectAdapterWarning, runAdapter } from "./reserve-adapter.test-support";

const TOKEN = "0xca79db4b49f608ef54a5cb813fbed3a6387bc645";
const MODULE = "0xcb17105f6a7a75d1f1c91317a4621d9aaafe96fd";
const LOANS = "0x7911c2c9c5f5a6f4bef58d7df35903abd3ee9dd6";
const FLASH = "0xd12f1c402197224339d5a324ac7ef4df5d2142e9";
const USDT0 = "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb";
const WAD = 10n ** 18n;

function run(options: { liquidity?: bigint; roster?: string[]; underlying?: string } = {}) {
  const roster = options.roster ?? [LOANS, FLASH, MODULE];
  const bucket = (facilitator: string, level: bigint) => ({
    [`${TOKEN}:0xaa02f94a${encodeAddress(facilitator)}`]: `0x${encodeUint256(1_000n * WAD)}${encodeUint256(level * WAD)}`,
  });
  return runAdapter("usdxl-facilitators", "usdxl-last", { network: { rpc: {
    [`${TOKEN}:totalSupply()`]: 100n * WAD,
    [`${TOKEN}:0x1ec90f2e`]: `0x${encodeUint256(32n)}${encodeUint256(BigInt(roster.length))}${roster.map(encodeAddress).join("")}`,
    [`${MODULE}:0xe6025393`]: options.underlying ?? USDT0,
    [`${MODULE}:0x9b745aec`]: options.liquidity ?? 60_000_000n,
    ...bucket(LOANS, 40n), ...bucket(FLASH, 0n), ...bucket(MODULE, 60n),
  } } });
}

describe("usdxl-facilitators", () => {
  it("splits supply between the stability module and pool loans", async () => {
    const { result, report } = await run();
    expect(report.valid).toBe(true);
    expect(result.warnings).toBeUndefined();
    expect(result.slices).toMatchObject([
      { sourceKey: "usdxl-facilitators:stability-module", pct: 60, coinId: "usdt-tether", depType: "collateral" },
      { sourceKey: "usdxl-facilitators:loans", pct: 40 },
    ]);
    expect(result.slices[1]).not.toHaveProperty("coinId");
    expect(result.metadata).toMatchObject({ supplyUsd: 100, unknownExposurePct: 0 });
  });

  it("leaves a module shortfall unknown instead of crediting the issued amount", async () => {
    const { result } = await run({ liquidity: 45_000_000n });
    expect(result.slices.map(({ pct }) => pct)).toEqual([45, 40, 15]);
    expect(result.metadata?.unknownExposurePct).toBe(15);
  });

  it("flags a changed facilitator list and rejects a different module asset", async () => {
    const { result } = await run({ roster: [LOANS, MODULE] });
    expectAdapterWarning(result, "facilitator-roster-changed", "degraded");
    await expect(run({ underlying: TOKEN })).rejects.toThrow("underlying mismatch");
  });
});
