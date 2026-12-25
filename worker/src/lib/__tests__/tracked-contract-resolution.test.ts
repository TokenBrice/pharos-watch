import { describe, expect, it } from "vitest";
import eureCoin from "@shared/data/stablecoins/coins/eure-monerium.json";
import { resolveRequiredTrackedContractConfig } from "../tracked-contract-resolution";

type Deployment = { chain: string; address: string; decimals: number };
const eureGnosis = (eureCoin.contracts as Deployment[]).find((entry) => entry.chain === "gnosis")!;
const eureGnosisTraded = (eureCoin.tradedContracts as Deployment[]).find((entry) => entry.chain === "gnosis")!;

describe("lightweight tracked contract resolution", () => {
  it("preserves primary, traded, and any-source selection", () => {
    expect(resolveRequiredTrackedContractConfig("eure-monerium", "gnosis")).toMatchObject({
      contractAddress: eureGnosis.address,
      decimals: eureGnosis.decimals,
    });
    expect(
      resolveRequiredTrackedContractConfig("eure-monerium", "gnosis", { source: "traded" }),
    ).toMatchObject({
      contractAddress: eureGnosisTraded.address,
      decimals: eureGnosisTraded.decimals,
    });
    expect(
      resolveRequiredTrackedContractConfig("eure-monerium", "gnosis", { source: "any" }),
    ).toMatchObject({
      contractAddress: eureGnosis.address,
      decimals: eureGnosis.decimals,
    });
  });

  it("rejects unreviewed foreign-address and missing-chain decimal inference", () => {
    for (const chainId of ["bsc", "missing-chain"]) {
      expect(() => resolveRequiredTrackedContractConfig("usdt-tether", chainId, {
        addressOverride: "0x0000000000000000000000000000000000000001",
      })).toThrow(`Missing tracked contract for usdt-tether on ${chainId}`);
    }
  });

  it("accepts explicit override scales and exact deployment identities", () => {
    expect(resolveRequiredTrackedContractConfig("eure-monerium", "gnosis", {
      source: "traded", addressOverride: eureGnosisTraded.address,
    })).toMatchObject({ decimals: 18 });
    expect(
      resolveRequiredTrackedContractConfig("usdt-tether", "bsc", {
        addressOverride: "0x0000000000000000000000000000000000000003",
        decimalsOverride: 9,
      }),
    ).toMatchObject({
      contractAddress: "0x0000000000000000000000000000000000000003",
      decimals: 9,
    });
  });

  it("preserves unknown-ID and missing-deployment errors", () => {
    expect(() => resolveRequiredTrackedContractConfig("unknown-stablecoin", "ethereum"))
      .toThrow("Unknown tracked stablecoin: unknown-stablecoin");
    expect(() => resolveRequiredTrackedContractConfig("usdc-circle", "missing-chain"))
      .toThrow("Missing tracked contract for usdc-circle on missing-chain");
  });
});
