import { createHash } from "node:crypto";
import { describe, expect, it, afterEach, vi } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { hexToBytes, keccak256 } from "viem/utils";
import { privateKeyToAccount } from "viem/accounts";
import { adaptKerneSignedPor } from "../kerne-signed-por";
import { expectValidAdapterOutput, runAdapter, expectWarningEffect, expectWarnings } from "./reserve-adapter.test-support";
import {
  adaptKrwqCustodian,
  type KrwqCustodianPayload,
  type KrwqOnchainBalances,
  type KrwqSupplyAggregate,
} from "../krwq-custodian";
import { adaptCustodyInventory, type BackingAndSupplyPayload } from "../custody-inventory";
import { validateAdapterOutput } from "../validate";
import { getReserveAdapter } from "../index";
import { MEGAUSD_BACKING } from "./megausd-custody.test-support";
import { adaptUnitedPorPayload, type UnitedPorPayload } from "../united-por";
import { UNITED_POR_PAYLOAD } from "./united-por.test-support";
import onedReserves from "@shared/data/stablecoins/domains/reserves/oned-gennius.json";
import { defaultV9DependencyEconomicRole } from "@shared/types/dependency-types";
import { ReserveSliceSchema } from "@shared/types/reserves";
import { deriveEffectiveDependencySet } from "@shared/lib/dependency-derivation";
import capture from "./fixtures/coinbase-oned-por.json";
import { COINBASE_ONED_POR_URL, fetchCoinbaseOnedPorReserves, parseCoinbaseOnedPor } from "../coinbase-oned-por";
import { adaptSolomonChanceryBacking } from "../solomon-chancery";

const PRIVATE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const account = privateKeyToAccount(PRIVATE_KEY as `0x${string}`);
const SIGNER = account.address;

const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const KERNE_URL = "https://app.kerne.fi/api/por/signed";
const PSMS = [
  "0xaBDE1138aa1Ce88d1dF06422C0c3b05D70569803",
  "0x07eBb486e11BD217e6085eb5ab663e4517595993",
  "0xFf3025ec18e301855aB0f36Ec6ECa115a29A5Fbc",
];

const TIMESTAMP = 1_788_977_221;
const PSM_USDC_RESERVE = 1110.888006;
const OUTSTANDING_KUSD = 1109.707154;
const ONCHAIN_MATCH_RAW = 1_110_888_006n;

function eip191DigestHash(digestHex: string): `0x${string}` {
  const digest = hexToBytes(digestHex as `0x${string}`);
  const prefix = new TextEncoder().encode(`\u0019Ethereum Signed Message:\n${digest.length}`);
  const message = new Uint8Array(prefix.length + digest.length);
  message.set(prefix, 0);
  message.set(digest, prefix.length);
  return keccak256(message);
}

async function makeSignedPayload() {
  const canonical = JSON.stringify({
    schema_version: 9,
    timestamp: TIMESTAMP,
    psm_usdc_reserve: PSM_USDC_RESERVE,
    outstanding_kusd: OUTSTANDING_KUSD,
  });
  const attestationHash = `0x${createHash("sha256").update(canonical).digest("hex")}`;
  const signature = await account.sign({ hash: eip191DigestHash(attestationHash) });
  return { canonical, attestationHash, signature };
}

function makeParams() {
  return { signerAddress: SIGNER, psmAddresses: PSMS };
}

function makeCoin(): StablecoinMeta {
  return { id: "kusd-kerne", symbol: "kUSD", liveReservesConfig: makeConfig() } as unknown as StablecoinMeta;
}

function makeConfig(): LiveReservesConfig {
  return {
    adapter: "kerne-signed-por",
    version: 1,
    semantics: "single-asset",
    inputs: { primary: { kind: "http-json", url: KERNE_URL } },
    params: makeParams(),
  } as unknown as LiveReservesConfig;
}


describe("adaptKerneSignedPor", () => {
  it("emits the signed PSM USDC slice with verified freshness when the on-chain balance matches", () => {
    const result = adaptKerneSignedPor({
      canonical: { schema_version: 9, timestamp: TIMESTAMP, psm_usdc_reserve: PSM_USDC_RESERVE, outstanding_kusd: OUTSTANDING_KUSD },
      params: makeParams(),
      onchainUsdcRaw: ONCHAIN_MATCH_RAW,
    });

    expect(result.warnings).toBeUndefined();
    expect(result.slices).toEqual([
      expect.objectContaining({
        sourceKey: "kerne-signed-por:psm-usdc",
        name: "USDC held 1:1 in the on-chain Peg Stability Module",
        coinId: "usdc-circle",
        depType: "collateral",
        risk: "low",
      }),
    ]);
    expect(result.metadata).toMatchObject({
      sourceTimestamp: TIMESTAMP,
      freshnessMode: "verified",
      totalReserveUsd: PSM_USDC_RESERVE,
      supplyUsd: OUTSTANDING_KUSD,
    });
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(PSM_USDC_RESERVE / OUTSTANDING_KUSD, 9);
    expectValidAdapterOutput("kerne-signed-por", result, { now: TIMESTAMP + 60 });
  });

  it("degrades and keeps the signed value when the on-chain balance diverges", () => {
    const result = adaptKerneSignedPor({
      canonical: { schema_version: 9, timestamp: TIMESTAMP, psm_usdc_reserve: PSM_USDC_RESERVE, outstanding_kusd: OUTSTANDING_KUSD },
      params: makeParams(),
      onchainUsdcRaw: 1_000_000_000n,
    });

    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "kerne-onchain-mismatch", effect: "degraded" }),
    ]));
    expect(result.metadata?.totalReserveUsd).toBe(PSM_USDC_RESERVE);
  });

  it("degrades and keeps the signed value when the on-chain read fails", () => {
    const result = adaptKerneSignedPor({
      canonical: { schema_version: 9, timestamp: TIMESTAMP, psm_usdc_reserve: PSM_USDC_RESERVE, outstanding_kusd: OUTSTANDING_KUSD },
      params: makeParams(),
      onchainUsdcRaw: null,
    });

    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "kerne-onchain-read-failed", effect: "degraded" }),
    ]));
    expect(result.metadata?.totalReserveUsd).toBe(PSM_USDC_RESERVE);
  });

  it("publishes reserve-undercollateralized when the signed reserve is below outstanding kUSD", () => {
    const result = adaptKerneSignedPor({
      canonical: { schema_version: 9, timestamp: TIMESTAMP, psm_usdc_reserve: 100, outstanding_kusd: 110.5 },
      params: makeParams(),
      onchainUsdcRaw: 100_000_000n,
    });

    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "reserve-undercollateralized", effect: "degraded" }),
    ]));
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(100 / 110.5, 9);
  });

  it("throws when the signed timestamp is missing", () => {
    expect(() => adaptKerneSignedPor({
      canonical: { schema_version: 9, psm_usdc_reserve: PSM_USDC_RESERVE, outstanding_kusd: OUTSTANDING_KUSD },
      params: makeParams(),
      onchainUsdcRaw: ONCHAIN_MATCH_RAW,
    })).toThrow("unreadable timestamp");
  });
});

describe("fetchKerneSignedPorReserves", () => {
  async function kerneNetwork(payloadOverrides: Record<string, unknown> = {}) {
    const { canonical, attestationHash, signature } = await makeSignedPayload();
    const balances = [30_000_000n, 995_003_000n, 85_885_006n];
    return {
      json: {
        [KERNE_URL]: {
          schema_version: 9,
          signer: SIGNER,
          signature,
          attestation_hash: attestationHash,
          signed_payload_canonical: canonical,
          ...payloadOverrides,
        },
      },
      rpc: {
        [`base:${USDC_BASE}:balanceOf(address)`]: ({ data }: { data: string }) => {
          const address = data.slice(-40);
          const index = PSMS.findIndex((psm) => psm.slice(2).toLowerCase() === address);
          return balances[index] ?? null;
        },
      },
    };
  }

  it("verifies the signature, cross-checks the PSM balance, and adapts through the shared network harness", async () => {
    const network = await kerneNetwork();
    const { result, network: installed } = await runAdapter("kerne-signed-por", makeCoin(), {
      network,
      nowSec: TIMESTAMP + 60,
    });

    expect(installed.requests.map((request) => request.url)).toContain(KERNE_URL);
    expect(installed.rpcCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({ chain: "base", contract: USDC_BASE, viaMulticall: true }),
    ]));
    expect(result.warnings).toBeUndefined();
    expect(result.slices).toHaveLength(1);
    expect(result.metadata?.sourceTimestamp).toBe(TIMESTAMP);
  });

  it("fails closed when the signature does not recover the pinned signer", async () => {
    const { canonical, attestationHash } = await makeSignedPayload();
    const stranger = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
    const signature = await stranger.sign({ hash: eip191DigestHash(attestationHash) });

    await expect(runAdapter("kerne-signed-por", makeCoin(), {
      network: await kerneNetwork({
        signer: stranger.address,
        signature,
        attestation_hash: attestationHash,
        signed_payload_canonical: canonical,
      }),
      nowSec: TIMESTAMP + 60,
      validate: false,
    })).rejects.toThrow("does not recover the pinned signer");
  });

  it("fails closed when the canonical bytes do not rehash to attestation_hash", async () => {
    const { canonical, signature } = await makeSignedPayload();

    await expect(runAdapter("kerne-signed-por", makeCoin(), {
      network: await kerneNetwork({
        signature,
        attestation_hash: "0x0000000000000000000000000000000000000000000000000000000000000000",
        signed_payload_canonical: canonical,
      }),
      nowSec: TIMESTAMP + 60,
      validate: false,
    })).rejects.toThrow("do not rehash to attestation_hash");
  });

  it("propagates an endpoint failure", async () => {
    await expect(runAdapter("kerne-signed-por", makeCoin(), {
      network: {
        json: { [KERNE_URL]: { status: 500, body: "upstream unavailable" } },
        rpc: { [`base:${USDC_BASE}:balanceOf(address)`]: 0n },
      },
      nowSec: TIMESTAMP + 60,
      validate: false,
    })).rejects.toThrow(/500/);
  });
});

const USDC_ETHEREUM = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const FRXUSD_ETHEREUM = "0xcacd6fd266af91b8aed52accc382b4e165586e29";
const KRWQ_URL = "https://www.krwq.cash/api/custodian-assets";
// Live upstream shape (2026-09-11): `totalAssets` arrives as comma-grouped
// decimal strings, `totalAssetsRaw` as plain digit strings.
const PAYLOAD: KrwqCustodianPayload = {
  usdc: {
    totalAssets: "90,102.08",
    totalAssetsRaw: "90102080832",
    custodianAddress: "0x5573b8db24043beE020C36Ee0Df32694DFFeF04C",
  },
  frxusd: {
    totalAssets: "482,631.87",
    totalAssetsRaw: "482631869316796940855261",
    custodianAddress: "0x7e88aC6A9C2DaD21feA4dE6b54C764cA4D99C05D",
  },
  treasury: {
    totalAssets: "105,708.96",
    totalAssetsRaw: "105708960000",
    treasuryAddress: "0xA3E0B562C6FD7D6F570B2afC2Cc4e240226D8B54",
  },
  timestamp: "2026-09-09T15:57:21.603Z",
};

const ONCHAIN_MATCH: KrwqOnchainBalances = {
  usdc: 90102080832n,
  frxusd: 482631869316796940855261n,
  treasury: 105708960000n,
};

const VERIFIED_BINDINGS = { usdc: true, frxusd: true };

const SUPPLY_TOKENS = 582_354;
const SUPPLY: KrwqSupplyAggregate = {
  contributions: [
    { chain: "ethereum", tokenAddress: "0xabc", raw: BigInt(SUPPLY_TOKENS) * 10n ** 18n, decimals: 18 },
  ],
  omittedNonEvmChains: [],
  omittedReadFailureChains: [],
};

const KRWQ_TOTAL_RESERVE_USD = Number(ONCHAIN_MATCH.usdc) / 1e6 + Number(ONCHAIN_MATCH.frxusd) / 1e18 + Number(ONCHAIN_MATCH.treasury) / 1e6;

function makeKrwqCoin(): StablecoinMeta {
  return {
    id: "krwq-iq",
    symbol: "KRWQ",
    contracts: [
      { chain: "ethereum", address: "0xc00db6b41473d065027f5ed6fada20fde75f142e", decimals: 18 },
      { chain: "base", address: "0x370923d39f139c64813f173a1bf0b4f9ba36a24f", decimals: 18 },
    ],
    liveReservesConfig: makeKrwqConfig(),
  } as unknown as StablecoinMeta;
}

function makeKrwqConfig(): LiveReservesConfig {
  return {
    adapter: "krwq-custodian",
    version: 1,
    semantics: "collateral-mix",
    inputs: {
      primary: { kind: "http-json", url: KRWQ_URL },
    },
  } as unknown as LiveReservesConfig;
}


describe("adaptKrwqCustodian", () => {
  it("maps the three custodian legs and verifies an exact on-chain match", () => {
    const result = adaptKrwqCustodian(PAYLOAD, ONCHAIN_MATCH, SUPPLY, VERIFIED_BINDINGS);

    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "krwq-holder-unverified" }));
    expect(result.slices).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: "krwq-custodian:usdc", name: "USDC custodian reserves", coinId: "usdc-circle", risk: "low" }),
      expect.objectContaining({ name: "frxUSD custodian reserves", coinId: "frxusd-frax", risk: "low" }),
      expect.objectContaining({ name: "Treasury USDC (Korean Treasury Bond transition)", coinId: "usdc-circle", risk: "low" }),
    ]));
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Math.floor(Date.parse("2026-09-09T15:57:21.603Z") / 1000),
      freshnessMode: "verified",
      totalReserveUsd: expect.closeTo(KRWQ_TOTAL_RESERVE_USD, 5),
      unknownExposurePct: 0,
    });
    expect(result.metadata?.supplyUsd).toBeUndefined();
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.details).toMatchObject({ grossSupplyTokens: SUPPLY_TOKENS, supplyUnit: "KRWQ" });
    expectValidAdapterOutput("krwq-custodian", result);
  });

  it.each([[{ totalAssets: 97 }, undefined], [{ totalAssets: "0" }, 0]])("leaves unknown exposure unmeasured beside an unreviewed positive leg %o", (newCustodian, unknown) => {
    const result = adaptKrwqCustodian({ ...PAYLOAD, newCustodian } as never, ONCHAIN_MATCH, SUPPLY, VERIFIED_BINDINGS);
    expect([result.metadata?.unknownExposurePct, result.metadata?.totalReserveUsd]).toEqual([unknown, expect.closeTo(KRWQ_TOTAL_RESERVE_USD, 5)]);
    expect((result.warnings ?? []).some((w) => w.code === "krwq-unrecognized-reserve-leg")).toBe(unknown === undefined);
  });

  it("still accepts ungrouped numbers and numeric strings", () => {
    const result = adaptKrwqCustodian(
      { ...PAYLOAD, usdc: { ...PAYLOAD.usdc, totalAssets: 90102.08 } },
      ONCHAIN_MATCH,
      SUPPLY,
    );

    expect(result.metadata?.totalReserveUsd).toBeCloseTo(KRWQ_TOTAL_RESERVE_USD, 5);
  });

  it("fails closed on malformed grouped amounts", () => {
    for (const bad of ["1,2,3", "N/A", "", "12,34.5", "1,2345"]) {
      expect(() => adaptKrwqCustodian(
        { ...PAYLOAD, usdc: { ...PAYLOAD.usdc, totalAssets: bad } },
        ONCHAIN_MATCH,
        SUPPLY,
      )).toThrow(/not a finite number/);
    }
  });

  it("degrades and uses the observed balance when it diverges from the issuer", () => {
    const result = adaptKrwqCustodian(PAYLOAD, { ...ONCHAIN_MATCH, usdc: 123n }, SUPPLY);

    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "krwq-onchain-mismatch", effect: "degraded" }),
    ]));
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(KRWQ_TOTAL_RESERVE_USD - Number(ONCHAIN_MATCH.usdc) / 1e6 + 123 / 1e6, 5);
  });

  it("degrades and keeps the issuer value when the frxUSD balanceOf read is null", () => {
    const result = adaptKrwqCustodian(PAYLOAD, { ...ONCHAIN_MATCH, frxusd: null }, SUPPLY);

    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "krwq-onchain-read-failed", effect: "degraded" }),
    ]));
    expect(result.slices.find((slice) => slice.name === "frxUSD custodian reserves")).toBeDefined();
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(KRWQ_TOTAL_RESERVE_USD - Number(ONCHAIN_MATCH.frxusd) / 1e18 + 482631.87, 5);
  });

  it("throws when the payload timestamp is missing", () => {
    expect(() => adaptKrwqCustodian({ ...PAYLOAD, timestamp: undefined }, ONCHAIN_MATCH, SUPPLY))
      .toThrow("unreadable timestamp");
  });

  it("omits the collateralization ratio when no supply is readable", () => {
    const result = adaptKrwqCustodian(PAYLOAD, ONCHAIN_MATCH, {
      contributions: [],
      omittedNonEvmChains: [],
      omittedReadFailureChains: [],
    });

    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.supplyUsd).toBeUndefined();
  });
});

describe("fetchKrwqCustodianReserves", () => {
  function krwqNetwork(payload: unknown = PAYLOAD) {
    return {
      json: { [KRWQ_URL]: payload },
      rpc: {
        [`ethereum:${USDC_ETHEREUM}:balanceOf(address)`]: 90102080832n,
        [`ethereum:${FRXUSD_ETHEREUM}:balanceOf(address)`]: 482631869316796940855261n,
        [`base:${USDC_BASE}:balanceOf(address)`]: 105708960000n,
        "KRWT_TOKEN()": BigInt("0xc00db6b41473d065027f5ed6fada20fde75f142e"),
        [`ethereum:${PAYLOAD.usdc!.custodianAddress}:CUSTODIAN_TKN()`]: BigInt(USDC_ETHEREUM),
        [`ethereum:${PAYLOAD.frxusd!.custodianAddress}:CUSTODIAN_TKN()`]: BigInt(FRXUSD_ETHEREUM),
        "totalSupply()": BigInt(SUPPLY_TOKENS) * 10n ** 18n,
      },
    };
  }

  it("reads issuer data and on-chain legs through the shared network harness", async () => {
    const { result, network } = await runAdapter("krwq-custodian", makeKrwqCoin(), {
      network: krwqNetwork(),
      nowSec: Math.floor(Date.parse("2026-09-09T16:00:00Z") / 1000),
    });

    expect(network.requests.map((request) => request.url)).toContain(KRWQ_URL);
    expect(network.rpcCalls.some((call) => call.viaMulticall && call.chain === "ethereum")).toBe(true);
    expect(network.rpcCalls.some((call) => !call.viaMulticall && call.chain === "base")).toBe(true);
    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "krwq-holder-unverified" }));
    expect(result.slices).toHaveLength(3);
  });

  it.each(["KRWT_TOKEN()", "CUSTODIAN_TKN()"])("fails closed on a mismatched %s getter", async (getter) => {
    const network = krwqNetwork();
    network.rpc[`ethereum:${PAYLOAD.usdc!.custodianAddress}:${getter}` as keyof typeof network.rpc] = 1n;
    const { result } = await runAdapter("krwq-custodian", makeKrwqCoin(), { network });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "krwq-holder-unverified", effect: "degraded" }));
  });

  it("fails closed on nonzero ABI address padding even when the low address matches", async () => {
    const network = krwqNetwork();
    network.rpc["KRWT_TOKEN()"] |= 1n << 160n;
    const { result } = await runAdapter("krwq-custodian", makeKrwqCoin(), { network });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "krwq-holder-unverified", effect: "degraded" }));
  });

  it("fails closed when an immutable getter is unreadable", async () => {
    const network = krwqNetwork();
    const { ["KRWT_TOKEN()"]: _missing, ...rpc } = network.rpc;
    const { result } = await runAdapter("krwq-custodian", makeKrwqCoin(), { network: { ...network, rpc } });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "krwq-holder-unverified", effect: "degraded" }));
  });

  it("propagates an endpoint failure", async () => {
    await expect(runAdapter("krwq-custodian", makeKrwqCoin(), {
      network: krwqNetwork({ status: 500, body: "upstream unavailable" }),
      nowSec: Math.floor(Date.parse("2026-09-09T16:00:00Z") / 1000),
    })).rejects.toThrow(/500/);
  });

  it("fails closed when an issuer leg is dropped from the upstream payload", async () => {
    await expect(runAdapter("krwq-custodian", makeKrwqCoin(), {
      network: krwqNetwork({ ...PAYLOAD, frxusd: undefined }),
      nowSec: Math.floor(Date.parse("2026-09-09T16:00:00Z") / 1000),
      validate: false,
    })).rejects.toThrow(/missing frxusd leg/);
  });
});


it.each([9_000_000_000])("ignores independently supplied display value %i when raw balances are available", (totalAssets) => {
  const result = adaptKrwqCustodian({ ...PAYLOAD, usdc: { ...PAYLOAD.usdc, totalAssets } }, ONCHAIN_MATCH, SUPPLY, VERIFIED_BINDINGS);
  expect(result.metadata?.totalReserveUsd).toBeCloseTo(KRWQ_TOTAL_RESERVE_USD, 5);
  expect(result.slices.find((slice) => slice.sourceKey === "krwq-custodian:usdc")).toBeDefined();
  expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "krwq-holder-unverified" }));
});

it.each(["usdc", "frxusd", "treasury"] as const)("rejects changed %s holder even with matching balances", (key) => {
  const field = key === "treasury" ? "treasuryAddress" : "custodianAddress";
  const payload = { ...PAYLOAD, [key]: { ...PAYLOAD[key], [field]: "0x0000000000000000000000000000000000000001" } };
  const result = adaptKrwqCustodian(payload, ONCHAIN_MATCH, SUPPLY, VERIFIED_BINDINGS);
  expect(result.warnings).toContainEqual(expect.objectContaining({ code: "krwq-holder-unverified", effect: "degraded" }));
});

it("withholds holder verification if live getter reads are missing", () => {
  const result = adaptKrwqCustodian(PAYLOAD, ONCHAIN_MATCH, SUPPLY);
  expect(result.warnings).toContainEqual(expect.objectContaining({ code: "krwq-holder-unverified", effect: "degraded" }));
});

const USDC_TOTAL = 1618402.389424 + 15319532.925638 + 440 + 1000.109;
const USDTB_TOTAL = 1607.822777 + 19187.0188631 + 121;
const TOTAL_RESERVE_USD = USDC_TOTAL + USDTB_TOTAL;


describe("custody inventory MegaUSD profile", () => {
  it("maps USDC and USDtb into tracked-coin slices and persists only totalReserveUsd", () => {
    const result = adaptCustodyInventory("megausd-custody", MEGAUSD_BACKING);

    expect(result.slices).toEqual([
      { sourceKey: "megausd-custody:usdc", name: "USDC cash-equivalent reserves", pct: expect.closeTo(99.87667757992814, 8), risk: "low", coinId: "usdc-circle", depType: "collateral" },
      { sourceKey: "megausd-custody:usdtb", name: "USDtb cash-equivalent reserves", pct: expect.closeTo(0.12332242007185923, 8), risk: "low", coinId: "usdtb-ethena", depType: "collateral" },
    ]);
    expect(result.warnings).toBeUndefined();

    expect(result.metadata).toMatchObject({
      sourceTimestamp: Math.floor(Date.parse("2026-09-09T15:55:59.000Z") / 1000),
      freshnessMode: "verified",
      details: { lastUpdatedAt: "2026-09-09T15:55:59.000Z" },
    });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(TOTAL_RESERVE_USD, 3);
    // The API's local single-chain `supply` is not a tracked global liability,
    // so the adapter never publishes a collateralization ratio.
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.supplyUsd).toBeUndefined();
  });

  it("ignores local supply and settlement float rather than applying USDtb liability policy", () => {
    const result = adaptCustodyInventory("megausd-custody", {
      ...MEGAUSD_BACKING, supply: "not-a-global-liability", assetsInMotion: -1,
    });
    expect(result).toEqual(adaptCustodyInventory("megausd-custody", MEGAUSD_BACKING));
  });

  it("emits an info warning when USDm reports nonzero self-holdings and excludes them from backing", () => {
    const withSelfHolding: BackingAndSupplyPayload = {
      ...MEGAUSD_BACKING,
      backingAssets: {
        ...MEGAUSD_BACKING.backingAssets,
        USDm: [{ amount: 5_000_000, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
      },
    };

    const result = adaptCustodyInventory("megausd-custody", withSelfHolding);

    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: "megausd-self-holding-excluded",
        severity: "info",
        effect: "info",
      }),
    ]);
    expect(result.slices.some((slice) => slice.name.includes("USDm"))).toBe(false);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(TOTAL_RESERVE_USD, 3);
  });

  it("degrades-warns and buckets an unmapped backing asset instead of failing closed", () => {
    const withUnknownAsset: BackingAndSupplyPayload = {
      ...MEGAUSD_BACKING,
      backingAssets: {
        ...MEGAUSD_BACKING.backingAssets,
        DAI: [{ amount: 1_000_000, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
      },
    };

    const result = adaptCustodyInventory("megausd-custody", withUnknownAsset);

    expect(result.warnings).toEqual([
      expect.objectContaining({ code: "unknown-asset", severity: "warning", effect: "degraded" }),
    ]);
    expect(result.slices).toContainEqual(
      expect.objectContaining({ name: "DAI (unmapped)", risk: "high" }),
    );
  });

  it("throws when backingAssets is missing", () => {
    expect(() => adaptCustodyInventory("megausd-custody", { ...MEGAUSD_BACKING, backingAssets: undefined }))
      .toThrow("missing backingAssets");
  });

  it("throws when lastUpdatedAt is unreadable", () => {
    expect(() => adaptCustodyInventory("megausd-custody", { ...MEGAUSD_BACKING, lastUpdatedAt: "" }))
      .toThrow("unreadable lastUpdatedAt");
  });

  it("parses numeric-string amounts instead of silently reading them as zero", () => {
    const withStringAmounts: BackingAndSupplyPayload = {
      ...MEGAUSD_BACKING,
      backingAssets: {
        USDC: [{ amount: "16939375.424062", custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
        USDtb: [{ amount: "20915.8416401", custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
        USDm: [{ amount: 0, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
      },
    };

    const result = adaptCustodyInventory("megausd-custody", withStringAmounts);

    expect(result.slices).toEqual([
      { sourceKey: "megausd-custody:usdc", name: "USDC cash-equivalent reserves", pct: expect.closeTo(99.87667757992814, 8), risk: "low", coinId: "usdc-circle", depType: "collateral" },
      { sourceKey: "megausd-custody:usdtb", name: "USDtb cash-equivalent reserves", pct: expect.closeTo(0.12332242007185923, 8), risk: "low", coinId: "usdtb-ethena", depType: "collateral" },
    ]);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(TOTAL_RESERVE_USD, 3);
  });

  it("throws on negative amounts instead of silently zeroing them", () => {
    expect(() => adaptCustodyInventory("megausd-custody", {
      ...MEGAUSD_BACKING,
      backingAssets: {
        ...MEGAUSD_BACKING.backingAssets,
        USDC: [{ amount: -5, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
      },
    })).toThrow("backing asset USDC entry 0 has a negative amount");
  });

  it("throws when every backing asset amount is zero", () => {
    expect(() =>
      adaptCustodyInventory("megausd-custody", {
        ...MEGAUSD_BACKING,
        backingAssets: {
          USDC: [{ amount: 0, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
          USDm: [{ amount: 0, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
          USDtb: [{ amount: 0, custodian: "0x343c18B0f1710B65cE33A7CE720b5D540215d343" }],
        },
      }),
    ).toThrow("no positive backing asset amounts");
  });

  it("is degraded-but-valid under validateAdapterOutput when the source timestamp is stale", () => {
    const stale: BackingAndSupplyPayload = {
      ...MEGAUSD_BACKING,
      lastUpdatedAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
    };
    const result = adaptCustodyInventory("megausd-custody", stale);
    const report = validateAdapterOutput(result, { adapter: getReserveAdapter("megausd-custody") ?? undefined });
    expect(report.valid).toBe(true);
    expect(report.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "stale-source-data", effect: "degraded" })]),
    );
  });
});

const SLICE = {
  sourceKey: "united-por:total-reserve",
  name: "Cash, U.S. Treasury bills, and fiat-referenced stablecoins (variable mix)",
  risk: "low" as const,
};

describe("adaptUnitedPorPayload", () => {

  it("flags a ripcord=true snapshot as degraded and folds ripcordDetails into the warning message", () => {
    const payload: UnitedPorPayload = {
      ...UNITED_POR_PAYLOAD,
      ripcord: true,
      ripcordDetails: ["reserve custodian reconciliation lag", "pending manual review"],
    };

    const result = adaptUnitedPorPayload(payload, SLICE);

    // The snapshot is still stored (slices/ratio/freshness compute normally) --
    // ripcord is surfaced as a degraded warning, not a thrown error, so a
    // ripcord run never silently disappears from the reserve detail surface.
    expect(result.slices).toEqual([{ ...SLICE, pct: 100 }]);
    expect(result.metadata).toMatchObject({ freshnessMode: "verified" });
    expect(result.metadata!.details).toMatchObject({
      ripcord: true,
      ripcordDetails: ["reserve custodian reconciliation lag", "pending manual review"],
    });
    expectWarnings(result, ["united-por-ripcord"]);
    expectWarningEffect(result, "united-por-ripcord", "degraded");
  });

  it("treats missing or malformed ripcordDetails as undisclosed provider detail", () => {
    const payload = { ...UNITED_POR_PAYLOAD, ripcord: true, ripcordDetails: null } as unknown as UnitedPorPayload;

    const result = adaptUnitedPorPayload(payload, SLICE);

    expect(result.metadata!.details).toMatchObject({ ripcord: true });
    expect(result.metadata!.details).not.toHaveProperty("ripcordDetails");
    expectWarnings(result, ["united-por-ripcord"]);
    expectWarningEffect(result, "united-por-ripcord", "degraded");
  });

  it("emits a coverage-shortfall degraded warning when reserves cover less than 99.5% of token supply", () => {
    const payload: UnitedPorPayload = {
      ...UNITED_POR_PAYLOAD,
      totalReserve: "900000000",
      totalToken: "1000000000",
    };

    const result = adaptUnitedPorPayload(payload, SLICE);

    expect(result.metadata!.collateralizationRatio).toBeCloseTo(0.9, 9);
    expectWarnings(result, ["united-por-reserve-under-token"]);
    expectWarningEffect(result, "united-por-reserve-under-token", "degraded");
  });

  it("publishes observed zero backing as a degraded loss", () => {
    const result = adaptUnitedPorPayload({ ...UNITED_POR_PAYLOAD, totalReserve: "0" }, SLICE);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 0, collateralizationRatio: 0 });
    expectWarningEffect(result, "united-por-reserve-under-token", "degraded");
  });

  it.each([undefined, null, "-1", "", "Infinity"])("rejects unavailable or invalid reserves (%s)", (totalReserve) => {
    expect(() => adaptUnitedPorPayload({ ...UNITED_POR_PAYLOAD, totalReserve } as UnitedPorPayload, SLICE))
      .toThrow("invalid totalReserve");
  });

  it("preserves zero liabilities without publishing an undefined ratio", () => {
    const result = adaptUnitedPorPayload({ ...UNITED_POR_PAYLOAD, totalToken: "0" }, SLICE);
    expect(result.metadata).toMatchObject({ supplyUsd: 0 });
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expectWarningEffect(result, "united-por-zero-supply", "degraded");
  });

  it("throws on a malformed payload with an invalid totalToken", () => {
    const malformed: UnitedPorPayload = { ...UNITED_POR_PAYLOAD, totalToken: "-1" };

    expect(() => adaptUnitedPorPayload(malformed, SLICE)).toThrow("invalid totalToken");
  });

  it("throws on a malformed payload with an unreadable updatedAt", () => {
    const malformed: UnitedPorPayload = { ...UNITED_POR_PAYLOAD, updatedAt: "" };

    expect(() => adaptUnitedPorPayload(malformed, SLICE)).toThrow("unreadable updatedAt");
  });

  it("throws when the ripcord alarm field is missing", () => {
    const payload = { ...UNITED_POR_PAYLOAD } as Partial<UnitedPorPayload>;
    delete payload.ripcord;

    expect(() => adaptUnitedPorPayload(payload as UnitedPorPayload, SLICE))
      .toThrow("missing or non-boolean ripcord alarm");
  });

  it("throws when the ripcord alarm is not a boolean", () => {
    const payload = { ...UNITED_POR_PAYLOAD, ripcord: "false" } as unknown as UnitedPorPayload;

    expect(() => adaptUnitedPorPayload(payload, SLICE))
      .toThrow("missing or non-boolean ripcord alarm");
  });

  it("throws when the attestor account is not the reviewed United Stables account", () => {
    const payload = { ...UNITED_POR_PAYLOAD, accountName: "Unreviewed Attestor" };

    expect(() => adaptUnitedPorPayload(payload, SLICE))
      .toThrow("unexpected accountName (Unreviewed Attestor); expected United Stables");
  });

  it("throws when the accountName field is missing", () => {
    const payload = { ...UNITED_POR_PAYLOAD } as Partial<UnitedPorPayload>;
    delete payload.accountName;

    expect(() => adaptUnitedPorPayload(payload as UnitedPorPayload, SLICE))
      .toThrow("unexpected accountName (missing); expected United Stables");
  });

  it("names the issuer serve clock as a render clock rather than a dated disclosure", () => {
    const stale: UnitedPorPayload = { ...UNITED_POR_PAYLOAD, updatedAt: "2026-06-01T08:00:00.000Z" };

    const result = adaptUnitedPorPayload(stale, SLICE);

    // `updatedAt` tracks the request instant, so the adapter reports it
    // honestly as a same-run render clock; an older serve time does not become
    // evidence that the reserve state was observed then.
    expect(result.metadata).toMatchObject({
      sourceTimestamp: Math.floor(Date.parse("2026-06-01T08:00:00.000Z") / 1000),
      freshnessMode: "verified",
      details: { freshnessSource: "same-run-render-clock" },
    });
  });
});

const payload = capture.capture.payload;
const now = Date.parse("2026-10-03T07:21:00Z") / 1000;
const config: LiveReservesConfig = {
  adapter: "coinbase-oned-por", version: 1, semantics: "single-asset",
  inputs: { primary: { kind: "http-json", url: COINBASE_ONED_POR_URL } },
};
function changed(change: (por: typeof payload.data.proofOfReserves) => void) {
  const copy = structuredClone(payload);
  change(copy.data.proofOfReserves);
  return copy;
}

describe("Coinbase ONED source-native GraphQL reserves", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reconciles complete Base stock and USDC wallet census using the source UTC clock", () => {
    const result = parseCoinbaseOnedPor(payload, now);
    expect(result.metadata).toMatchObject({
      supplyTokens: 11857520.01,
      sourceTimestamp: Date.parse("2026-10-03T07:20:20Z") / 1000,
      details: { reportedReserveUsdc: 11857520.082376, publishedReserveWalletCount: 5 },
    });
    expect(result.slices).toEqual([expect.objectContaining({ coinId: "usdc-circle", depType: "wrapper", pct: 100 })]);
    expect(result.metadata).not.toHaveProperty("redemption");
  });
  it("preserves identical USDC serial claims on the live and curated fallback paths", () => {
    const meta = { id: onedReserves.id, reserves: onedReserves.reserves.map((slice) => ReserveSliceSchema.parse(slice)) };
    const live = deriveEffectiveDependencySet(meta, { liveReserveSlices: parseCoinbaseOnedPor(payload, now).slices });
    const fallback = deriveEffectiveDependencySet(meta);
    expect(live.baseSource).toBe("live-reserve");
    expect(fallback.baseSource).toBe("curated-reserve");
    expect(live.rejectionReasons).toEqual([]);
    expect(live.dependencies).toEqual(fallback.dependencies);
    expect(live.dependencies).toEqual([{ id: "usdc-circle", type: "wrapper", weight: 1 }]);
    expect(live.dependencies.map((dependency) => defaultV9DependencyEconomicRole(dependency.type!))).toEqual(["serial-claim"]);
  });
  it("rejects schema drift and partial GraphQL data, with stable machine reasons", () => {
    expect(() => parseCoinbaseOnedPor({ data: {} }, now)).toThrow("coinbase-oned-por:schema-drift");
    expect(() => parseCoinbaseOnedPor({ ...payload, errors: [{ message: "PersistedQueryNotFound" }] }, now)).toThrow("coinbase-oned-por:persisted-query-drift");
    expect(() => parseCoinbaseOnedPor({ ...payload, errors: [{ message: "wallet read failed" }] }, now)).toThrow("coinbase-oned-por:graphql-error");
  });
  it("rejects nonmatching native deployment and reserve denominations", () => {
    expect(() => parseCoinbaseOnedPor(changed((p) => { p.wrappedAssetsByNetwork[0].contractAddress = "0x0000000000000000000000000000000000000001"; }), now)).toThrow("coinbase-oned-por:deployment-mismatch");
    expect(() => parseCoinbaseOnedPor(changed((p) => { p.reserveAddresses[0].balance.currency = "USDT"; }), now)).toThrow("coinbase-oned-por:schema-drift");
  });
  it("rejects omitted or duplicate wallets rather than admitting partial reserves", () => {
    expect(() => parseCoinbaseOnedPor(changed((p) => { p.reserveAddresses.pop(); }), now)).toThrow("coinbase-oned-por:wallet-census-mismatch");
    expect(() => parseCoinbaseOnedPor(changed((p) => { p.reserveAddresses[1].address = p.reserveAddresses[0].address; }), now)).toThrow("coinbase-oned-por:wallet-census-mismatch");
  });
  it("rejects stale, future and invalid-calendar source timestamps", () => {
    expect(() => parseCoinbaseOnedPor(payload, now + 4 * 86400)).toThrow("coinbase-oned-por:stale-source");
    expect(() => parseCoinbaseOnedPor(payload, 0)).toThrow("coinbase-oned-por:future-source");
    expect(() => parseCoinbaseOnedPor(changed((p) => { p.lastUpdatedAt = "2026-02-30T07:20:20Z"; }), now)).toThrow("coinbase-oned-por:schema-drift");
  });
  it("rejects query hash changes before transport and HTTP errors without stale fallback", async () => {
    const fetcher = vi.fn(async () => new Response("Unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    const altered = { ...config, inputs: { primary: { kind: "http-json" as const, url: COINBASE_ONED_POR_URL.replace("f26fac8f", "00000000") } } };
    await expect(fetchCoinbaseOnedPorReserves({} as StablecoinMeta, altered, new AbortController().signal)).rejects.toThrow("coinbase-oned-por:persisted-query-drift");
    await expect(fetchCoinbaseOnedPorReserves({} as StablecoinMeta, config, new AbortController().signal)).rejects.toThrow("coinbase-oned-por:http-error");
  });
  it("classifies malformed JSON in a successful HTTP response as source schema drift", async () => {
    vi.stubGlobal("fetch", async () => new Response("not-json", { status: 200 }));
    await expect(fetchCoinbaseOnedPorReserves({} as StablecoinMeta, config, new AbortController().signal)).rejects.toThrow("coinbase-oned-por:schema-drift");
  });
});

function backing() {
  return {
    status: "available",
    sourceAt: "2026-10-02T07:33:01.604Z",
    data: {
      mint: "USDvUSpnhCr9yBgj3UyVrD239HRUv4RsHwH2FxsWuMk",
      reserveAuthority: "8anxfyoftY9hPwxdvReet2beFS2HXjcXraPEamo4nGyB",
      asOf: "2026-10-02T07:33:01.604Z",
      totalUsd: "7359399.9394",
      valuation: "Known stablecoins valued at USD 1 per token",
      holdings: [
        { mint: "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", symbol: "USDG", vaultAddress: "6gXnsjMkrgC7zKsniUFPasEnPRVSecH3AwoKWjUTdXHg", decimals: 6, amount: "7008499.81", amountRaw: "7008499810000", amountUsd: "7008499.81" },
        { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", vaultAddress: "DsqFVh7MTDpj5P7pv95zyBMihVhctUh7o76E46M3bsr2", decimals: 6, amount: "350900.1294", amountRaw: "350900129400", amountUsd: "350900.1294" },
        { mint: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", symbol: "PYUSD", vaultAddress: "BPjKgsrV45B2QXgarVHc7oEE39oBqTcdYU8BK2EFNMde", decimals: null, amount: "0", amountRaw: "0", amountUsd: "0" },
        { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", symbol: "USDT", vaultAddress: "7Dv22TUWgaeTJcXtW8KNhrXkSBVaT8Cvrg3yr2cb1kRC", decimals: null, amount: "0", amountRaw: "0", amountUsd: "0" },
      ],
    },
  };
}

describe("replacement USDv selected reserve account probe", () => {
  it("reports nominal selected-account composition without whole-token coverage or redemption claims", () => {
    const result = adaptSolomonChanceryBacking(backing());
    expect(result.slices.find((slice) => slice.coinId === "usdg-paxos")?.pct).toBeCloseTo(95.23195, 4);
    expect(result.slices.find((slice) => slice.coinId === "usdc-circle")?.pct).toBeCloseTo(4.76805, 4);
    expect(result.metadata?.supplyUsd).toBeUndefined();
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.metadata?.details).toMatchObject({ scope: "selected-reserve-authority-accounts", financialAssurance: false });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "selected-reserve-scope", effect: "info" }));
  });

  it.each(["legacy-mint", "duplicate", "changed-vault", "unavailable", "stale-serving-clock", "negative", "raw-mismatch", "unreconciled-total"])("rejects %s instead of silently publishing a favorable composition", (failure) => {
    const payload = backing();
    if (failure === "legacy-mint") payload.data.mint = "Ex5DaKYMCN6QWFA4n67TmMwsH8MJV68RX6YXTmVM532C";
    if (failure === "duplicate") payload.data.holdings[1] = { ...payload.data.holdings[0] };
    if (failure === "changed-vault") payload.data.holdings[0].vaultAddress = "other-account";
    if (failure === "unavailable") payload.status = "unavailable";
    if (failure === "stale-serving-clock") payload.sourceAt = "2026-10-01T07:33:01.604Z";
    if (failure === "negative") payload.data.holdings[0].amountUsd = "-1";
    if (failure === "raw-mismatch") payload.data.holdings[0].amountRaw = "1";
    if (failure === "unreconciled-total") payload.data.totalUsd = "8000000";
    expect(() => adaptSolomonChanceryBacking(payload)).toThrow(/solomon-chancery/);
  });
});
