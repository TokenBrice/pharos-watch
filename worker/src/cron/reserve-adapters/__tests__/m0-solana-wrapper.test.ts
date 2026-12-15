import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReserveAdapterCoin, StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { base64ToBytes, bytesToBase64 } from "@shared/lib/base64";
import { computeLiveReserveConfigFingerprint, LiveReservesConfigSchema } from "@shared/lib/live-reserve-adapters";
import { programAddress, publicKeyBytes } from "../../dex-liquidity/solana/program-address";
import { decodeM0SolanaGlobal, fetchM0SolanaWrapperReserves } from "../m0-solana-wrapper";
import { readSolanaMint, scaledSolanaRawAmount, SOLANA_TOKEN_PROGRAM, SOLANA_TOKEN_2022_PROGRAM } from "../../../lib/solana-observation";
import { validateAdapterOutput } from "../validate";
import { getReserveAdapter } from "../index";
import currentCapture from "./fixtures/m0-solana-local-2026-10-21.json";
import usdx from "@shared/data/stablecoins/coins/usdx-kava.json";
import { adaptKavaCdpState, type KavaCdpState } from "../kava-cdp";
import {
  ARCHIVE_KAVA_LCD_FIXTURES,
  ARCHIVE_LCD_ORIGIN,
  ARCHIVE_TOTAL_COLLATERAL_URL,
  BANK_SUPPLY,
  BLOCK_TIME_ISO,
  BLOCK_TIME_SEC,
  CDP_PARAMS,
  KAVA_LCD_FIXTURES,
  LATEST_BLOCK,
  LCD_ORIGIN,
  PRICEFEED_PRICES,
  TOTAL_COLLATERAL,
  TOTAL_COLLATERAL_URL,
  TOTAL_PRINCIPAL,
  kavaNetwork,
} from "./fixtures/numeric-corpus-fixtures";
import {
  installAdapterNetwork,
  runAdapter,
  runAdapterWithFakeTimers,
  type AdapterNetworkSpec,
  evaluateAdapterSnapshotAdmission,
  expectWarningEffect,
} from "./reserve-adapter.test-support";
import { adaptHliquityHederaState, type HliquityHederaState } from "../hliquity-hedera";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { mockD1Strict } from "@shared/test-utils/mock-d1";

const NOW = 1792543000;
const SLOT = 459400000;
const M = "mzerojk9tg56ebsrEAhfkyc9VgKjTW2zDqp6C5mhjzH";
const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const PROFILES = [
  { id: "usdk-kast", program: "extaykYu5AQcDm3qZAbiDN3yp6skqn6Nssj7veUUGZw", mint: "usdkbee86pkLyRmxfFCdkyySpxRb5ndCxVsK2BkRXwX", global: "AiiXk9Rztiv9E72Ying8byGzvxnVmyaeunysYEmvG1NU", vault: "EHNaRY1ZdtaoPVMqE3TW6pacACzEoU1e9V1ToLyavowN" },
  { id: "xo-exodus", program: "mexteGyWXgUR65XepNKtLJ2H66MmyLWrDSeA1bqzZ4C", mint: "xoUSDq85Rjsb6SbUwJyreFgeWQvxdkT7R3c3g7s6p5Y", vault: "GeBTfYujk4JLr2MBCZznMTLTGch1QrUyYcMKen4KUFU2" },
] as const;
interface Account { owner: string; executable: boolean; bytes: Uint8Array }

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function mint(supply: bigint, authority: string, multiplier?: number): Uint8Array {
  const data = new Uint8Array(multiplier === undefined ? 82 : 226);
  const view = dataView(data);
  view.setUint32(0, 1, true); data.set(publicKeyBytes(authority), 4);
  view.setBigUint64(36, supply, true); data[44] = 6; data[45] = 1;
  if (multiplier !== undefined) {
    data[165] = 1; view.setUint16(166, 25, true); view.setUint16(168, 56, true);
    view.setFloat64(202, multiplier, true); view.setBigInt64(210, 0n, true); view.setFloat64(218, multiplier, true);
  }
  return data;
}

async function fixture(profile: typeof PROFILES[number] = PROFILES[0]) {
  const encoder = new TextEncoder();
  const global = await programAddress(profile.program, [encoder.encode("global")]);
  const authority = await programAddress(profile.program, [encoder.encode("m_vault")]);
  const mintAuthority = await programAddress(profile.program, [encoder.encode("mint_authority")]);
  const programData = await programAddress(LOADER, [publicKeyBytes(profile.program)]);
  const vault = await programAddress(ATA, [publicKeyBytes(authority), publicKeyBytes(SOLANA_TOKEN_2022_PROGRAM), publicKeyBytes(M)]);
  const state = new Uint8Array(177); // None pending admin plus its reserved allocation
  state.set([116, 209, 219, 83, 70, 143, 55, 127]);
  state.set(publicKeyBytes(profile.mint), 41); state.set(publicKeyBytes(M), 73);
  const program = new Uint8Array(36); dataView(program).setUint32(0, 2, true); program.set(publicKeyBytes(programData), 4);
  const held = new Uint8Array(166); held.set(publicKeyBytes(M)); held.set(publicKeyBytes(authority), 32);
  dataView(held).setBigUint64(64, 100_000_000n, true); held[108] = 1; held[165] = 2;
  const accounts: Record<string, Account> = {
    [profile.program]: { owner: LOADER, executable: true, bytes: program },
    [global]: { owner: profile.program, executable: false, bytes: state },
    [profile.mint]: { owner: SOLANA_TOKEN_2022_PROGRAM, executable: false, bytes: mint(110_000_000n, mintAuthority, profile.id === "usdk-kast" ? 1 : undefined) },
    [M]: { owner: SOLANA_TOKEN_2022_PROGRAM, executable: false, bytes: mint(1_000_000_000n, mintAuthority, 1.1) },
    [vault]: { owner: SOLANA_TOKEN_2022_PROGRAM, executable: false, bytes: held },
  };
  const config = LiveReservesConfigSchema.parse({
    adapter: "m0-solana-wrapper", version: 1, semantics: "single-asset",
    display: { label: "M0 local wrapper", url: "https://docs.m0.org/protocol/solana" },
    inputs: { primary: { kind: "onchain-solana" } },
    params: { program: profile.program, globalAccount: global, wrapperMint: profile.mint, underlyingMint: M, underlyingVault: vault, assetLabel: "M held in the exact local extension vault" },
  });
  const coin = { id: profile.id, contracts: [{ chain: "solana", address: profile.mint, decimals: 6 }] } as ReserveAdapterCoin;
  let timestamp = NOW;
  const requests: { method: string; params: unknown[] }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    const rpc = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    requests.push(rpc);
    if (rpc.method === "getBlockTime") return Response.json({ result: timestamp });
    if (rpc.method !== "getMultipleAccounts") throw new Error("Unexpected RPC method");
    return Response.json({ result: { context: { slot: SLOT }, value: (rpc.params[0] as string[]).map((address) => {
      const account = accounts[address];
      return account ? { owner: account.owner, executable: account.executable, data: [bytesToBase64(account.bytes), "base64"] } : null;
    }) } });
  }));
  return { profile, config, coin, accounts, global, vault, requests, setTimestamp(value: number) { timestamp = value; } };
}

describe("M0 Solana local wrapper", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(PROFILES)("binds $id mint, global, executable and scaled M custody to one finalized bank", async (profile) => {
    const f = await fixture(profile);
    expect(f.vault).toBe(profile.vault);
    if ("global" in profile) expect(f.global).toBe(profile.global);
    const result = await fetchM0SolanaWrapperReserves(f.coin, f.config, new AbortController().signal, { nowSec: NOW });
    const report = validateAdapterOutput(result, { adapter: getReserveAdapter("m0-solana-wrapper") ?? undefined });
    expect(report.valid).toBe(true);
    expect(result.slices).toEqual([expect.objectContaining({ pct: 100, coinId: "m-m0", depType: "wrapper", sourceKey: "m0-solana-wrapper:m-vault" })]);
    expect(result.metadata).toMatchObject({ observedBlock: { chain: "solana", number: SLOT, timestamp: NOW }, underlyingBalanceRaw: "100000000", indexedUnderlyingBalanceRaw: "110000000", totalSupplyRaw: "110000000", collateralizationRatio: 1 });
    expect(result.metadata).not.toHaveProperty("redemption");
    expect(f.requests.map((r) => r.method)).toEqual(["getMultipleAccounts", "getBlockTime"]);
    expect(f.requests[0].params[1]).toEqual({ encoding: "base64", commitment: "finalized" });
    expect(computeLiveReserveConfigFingerprint(f.config)).not.toBe(computeLiveReserveConfigFingerprint({ ...f.config, params: { ...f.config.params, globalAccount: M } }));
  });

  it("accepts an SPL wrapper with stale unused Borsh allocation and retains Token-2022 M custody", async () => {
    const f = await fixture(PROFILES[1]);
    f.accounts[f.profile.mint].owner = SOLANA_TOKEN_PROGRAM;
    f.accounts[f.global].bytes.fill(7, 145);
    const result = await fetchM0SolanaWrapperReserves(f.coin, f.config, new AbortController().signal, { nowSec: NOW });
    expect(result.metadata?.collateralizationRatio).toBe(1);
    f.accounts[M].owner = SOLANA_TOKEN_PROGRAM;
    await expect(fetchM0SolanaWrapperReserves(f.coin, f.config, new AbortController().signal, { nowSec: NOW })).rejects.toThrow("token-program owner mismatch");
    f.accounts[M].owner = SOLANA_TOKEN_2022_PROGRAM;
    f.accounts[f.global].bytes = new Uint8Array([...f.accounts[f.global].bytes, 0]);
    await expect(fetchM0SolanaWrapperReserves(f.coin, f.config, new AbortController().signal, { nowSec: NOW })).rejects.toThrow("trailing layout mismatch");
  });

  it.each(["missing-global", "global-owner", "wrong-mint", "yield-variant", "mint-authority", "mint-owner", "vault-owner", "vault-mint", "program-loader", "program-executable", "program-data", "zero-supply", "wrapper-scale"])("withholds the whole local observation for %s", async (failure) => {
    const f = await fixture();
    if (failure === "missing-global") delete f.accounts[f.global];
    if (failure === "global-owner") f.accounts[f.global].owner = M;
    if (failure === "wrong-mint") f.accounts[f.global].bytes.set(publicKeyBytes(M), 41);
    if (failure === "yield-variant") f.accounts[f.global].bytes[140] = 1;
    if (failure === "mint-authority") f.accounts[f.profile.mint].bytes.set(publicKeyBytes(M), 4);
    if (failure === "mint-owner") f.accounts[f.profile.mint].owner = M;
    if (failure === "vault-owner") f.accounts[f.vault].bytes.set(publicKeyBytes(M), 32);
    if (failure === "vault-mint") f.accounts[f.vault].bytes.set(publicKeyBytes(f.profile.mint));
    if (failure === "program-loader") f.accounts[f.profile.program].owner = M;
    if (failure === "program-executable") f.accounts[f.profile.program].executable = false;
    if (failure === "program-data") f.accounts[f.profile.program].bytes.set(publicKeyBytes(M), 4);
    if (failure === "zero-supply") dataView(f.accounts[f.profile.mint].bytes).setBigUint64(36, 0n, true);
    if (failure === "wrapper-scale") dataView(f.accounts[f.profile.mint].bytes).setFloat64(218, 2, true);
    await expect(fetchM0SolanaWrapperReserves(f.coin, f.config, new AbortController().signal, { nowSec: NOW })).rejects.toThrow();
  });

  it.each(PROFILES)("replays the original atomic current $id capture without renewing its clock", async (profile) => {
    const f = await fixture(profile);
    const capturedAddresses = currentCapture.request.params[0] as string[];
    const captured = new Map(capturedAddresses.map((address, i) => [address, currentCapture.response.result.value[i]] as const));
    vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
      const rpc = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      if (rpc.method === "getBlockTime") return Response.json({ result: currentCapture.block.timestamp });
      if (rpc.method !== "getMultipleAccounts") throw new Error("Unexpected captured RPC method");
      return Response.json({ result: { context: currentCapture.response.result.context, value: (rpc.params[0] as string[]).map((address) => captured.get(address) ?? null) } });
    }));
    const result = await fetchM0SolanaWrapperReserves(f.coin, f.config, new AbortController().signal, { nowSec: currentCapture.block.timestamp });
    const report = validateAdapterOutput(result, { adapter: getReserveAdapter("m0-solana-wrapper") ?? undefined });
    expect(report.valid).toBe(true);
    expect(result.metadata?.observedBlock).toEqual({ chain: "solana", number: currentCapture.block.slot, timestamp: currentCapture.block.timestamp });
    expect(result.metadata?.totalSupplyRaw).toBe(profile.id === "usdk-kast" ? "23939622844939" : "14008669633239");
    expect(result.metadata?.indexedUnderlyingBalanceRaw).toBe(profile.id === "usdk-kast" ? "24441457026511" : "14009619525355");
    expect(Number(result.metadata?.collateralizationRatio)).toBeGreaterThanOrEqual(1);
    expect(result.metadata).not.toHaveProperty("redemption");
  });

  it.each([NOW + 1, NOW - 1801])("rejects unusable original bank time %s", async (timestamp) => {
    const f = await fixture(); f.setTimestamp(timestamp);
    await expect(fetchM0SolanaWrapperReserves(f.coin, f.config, new AbortController().signal, { nowSec: NOW })).rejects.toThrow("stale or future");
  });

  it("retains measured local shortfall instead of manufacturing full coverage", async () => {
    const f = await fixture(); dataView(f.accounts[f.vault].bytes).setBigUint64(64, 50_000_000n, true);
    const result = await fetchM0SolanaWrapperReserves(f.coin, f.config, new AbortController().signal, { nowSec: NOW });
    expect(result.metadata?.collateralizationRatio).toBe(0.5);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "reserve-undercollateralized", effect: "degraded" }));
  });

  it("decodes the actual USDK ExtGlobalV2 discriminator and pending-admin layout", () => {
    // FD38 finalized slot459393633, 2026-10-20T22:20:03Z; no program byte-equivalence claim.
    const data = base64ToBytes("dNHbU0aPN39890XGpUEUSnn/t/R/PsDdmSrTBEBeq/cFh0gz/mB43wFC/N1MvvPh4z5Uhf88CCpm1MXaepDofzTCG/k+zDqgRw2LdCchO/ADFK19dz5R7TFYVzzLyKo1GBuoFp5Uw3WCC4a+ZtEd25p5vA5jEQrrYO/gztHlLZeodBe8mvxikKKpbZe1Jvsnl0MG4sWRQ7nBsb6JZP1eoyqKZgv4kiIfdP3//wAEAAAAUTkks+Ak6heLrR7fPF0aF4UwYmbunQVYRF4B4t1rfUEiBS/7+9d7IabH4tEs9Bo8tWWBH/ub763Zfqd3u7WV8nz3RcalQRRKef+39H8+wN2ZKtMEQF6r9wWHSDP+YHjfhI3MukCLt9bNZReoZG9yHU+BVceFnS9LIH0+7+c54Fo=");
    expect(decodeM0SolanaGlobal(data)).toMatchObject({ wrapperMint: PROFILES[0].mint, underlyingMint: M, authorities: 4 });
  });

  it("selects scaled-UI amount at the original bank time and rejects malformed or unsafe accounting", () => {
    const bytes = mint(100n, M, 1.1); dataView(bytes).setBigInt64(210, BigInt(NOW + 1), true); dataView(bytes).setFloat64(218, 1.2, true);
    const account = { owner: SOLANA_TOKEN_2022_PROGRAM, data: bytes };
    expect(readSolanaMint(account, NOW).multiplier).toBe(1.1);
    expect(readSolanaMint(account, NOW + 1).multiplier).toBe(1.2);
    expect(scaledSolanaRawAmount(100n, 1.1)).toBe(110n);
    expect(() => scaledSolanaRawAmount(1n << 63n, 1.1)).toThrow("safely representable");
    dataView(bytes).setUint16(168, 57, true);
    expect(() => readSolanaMint(account, NOW)).toThrow("exceeds account");
  });
});

function makeState(overrides: Partial<KavaCdpState> = {}): KavaCdpState {
  return {
    collateral: structuredClone(TOTAL_COLLATERAL),
    principal: structuredClone(TOTAL_PRINCIPAL),
    params: structuredClone(CDP_PARAMS),
    prices: structuredClone(PRICEFEED_PRICES),
    supply: structuredClone(BANK_SUPPLY),
    block: structuredClone(LATEST_BLOCK),
    nowSec: BLOCK_TIME_SEC,
    ...overrides,
  };
}

function makeCoin(): StablecoinMeta {
  return { id: "usdx-kava", name: "USDX", symbol: "USDX", liveReservesConfig: structuredClone(usdx.liveReservesConfig) } as unknown as StablecoinMeta;
}

const expectedTotalCollateralUsd = 63_740_454.117967;
const expectedPrincipalTokens = 7_488_272.868217;

describe("adaptKavaCdpState", () => {
  it("publishes one slice per priced collateral denom with market-valued liability metrics", () => {
    const result = adaptKavaCdpState(makeState());

    expect(result.slices).toHaveLength(7);
    const byName = new Map(result.slices.map((slice) => [slice.name, slice]));
    expect(byName.get("HBTC")!.risk).toBe("medium");
    expect(byName.get("BTCB")!.risk).toBe("medium");
    expect(byName.get("XRPB")!.risk).toBe("medium");
    expect(byName.get("KAVA")!.risk).toBe("high");
    expect(byName.get("BNB")!.risk).toBe("high");
    expect(byName.get("BUSD")!.risk).toBe("low");
    expect(byName.get("USDT")!.risk).toBe("low");
    expect(byName.get("BUSD")!.pct).toBeCloseTo(1.352638150398699, 9);
    expect(byName.get("HBTC")!.pct).toBeCloseTo(80.21670453644833, 9);
    expect(byName.get("USDT")!.pct).toBeCloseTo(0.161275069344107, 9);
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100, 9);
    expect(byName.get("HBTC")!.sourceKey).toBe("kava-cdp:hbtc");

    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      totalReserveUsd: expect.closeTo(expectedTotalCollateralUsd, 6),
      totalLiabilitiesUsd: expect.closeTo(4_942_260.09302322, 6),
      supplyTokens: expect.closeTo(10_001_377.482335, 6),
      supplyUsd: expect.closeTo(6_600_909.1383411, 6),
      collateralizationRatio: expect.closeTo(12.897025433353196, 6),
      details: expect.objectContaining({
        proofKind: "kava-cdp-module-totals",
        chainId: "kava_2222-10",
        blockHeight: 22494995,
        blockTimeIso: BLOCK_TIME_ISO,
        usdxPriceUsd: 0.66,
        principalUsdxTokens: expect.closeTo(expectedPrincipalTokens, 6),
      }),
    });
    // Every non-zero collateral type is priced today, so no warnings fire; the
    // zero-balance legacy types (HARD/SWP) are simply absent from the mix.
    expect(result.warnings ?? []).toEqual([]);
    expect(result.metadata?.unknownExposurePct).toBe(0);
  });

  it("counts a priced but unreviewed denom as unknown exposure", () => {
    const state = makeState();
    for (const row of [...state.params.params.collateral_params.filter((p) => p.denom === "hbtc"), ...state.collateral.total_collateral.map((c) => c.amount).filter((a) => a.denom === "hbtc")]) row.denom = "ibc/NEW";
    const result = adaptKavaCdpState(state);
    expect(result.metadata?.unknownExposurePct).toBeCloseTo(80.21670453644833, 9);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "unreviewed-collateral-denom" }));
  });

  it("withholds the whole book when a positive collateral type has no price market", () => {
    const state = makeState();
    state.collateral.total_collateral.find((row) => row.collateral_type === "swp-a")!.amount.amount = "1000000000";
    state.principal.total_principal.find((row) => row.collateral_type === "swp-a")!.amount.amount = "750000000000";
    const result = adaptKavaCdpState(state);
    expect(result.slices).toEqual([]);
    expect(result.metadata).not.toHaveProperty("totalReserveUsd");
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.metadata).not.toHaveProperty("unknownExposurePct");
    expect(result.metadata?.details).toMatchObject({
      measuredCollateralUsd: expect.closeTo(expectedTotalCollateralUsd, 6),
      unpricedCollateralTypes: ["swp-a"], unpricedPrincipalTokens: 750000,
      unpricedPrincipalPct: expect.closeTo(9.103855348652467, 6),
    });
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "collateral-coverage-incomplete", effect: "fatal",
    }));
  });

  it.each(["missing params", "missing collateral total"] as const)("withholds unmeasurable positive scope with %s", (missing) => {
    const state = makeState();
    if (missing === "missing params") {
      state.params.params.collateral_params = state.params.params.collateral_params.filter((row) => row.type !== "bnb-a");
    } else {
      state.collateral.total_collateral = state.collateral.total_collateral.filter((row) => row.collateral_type !== "bnb-a");
    }
    const result = adaptKavaCdpState(state);
    expect(result.slices).toEqual([]);
    expect(result.metadata).not.toHaveProperty("totalReserveUsd");
    expect(result.metadata?.details).toMatchObject({ unpricedCollateralTypes: ["bnb-a"] });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "collateral-coverage-incomplete", effect: "fatal" }));
  });

  it("accepts an observed zero contributor without its unavailable valuation params", () => {
    const state = makeState();
    state.params.params.collateral_params = state.params.params.collateral_params.filter((row) => row.type !== "swp-a");
    const result = adaptKavaCdpState(state);
    expect(result.slices).toHaveLength(7);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(expectedTotalCollateralUsd, 6);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("fails closed when the USDX liability price market is missing", () => {
    const state = makeState();
    state.prices.prices = state.prices.prices.filter((market) => market.market_id !== "usdx:usd");

    expect(() => adaptKavaCdpState(state)).toThrow("USDX liability price market usdx:usd is missing");
  });

  it("fails closed on a stale or future pinned block", () => {
    expect(() => adaptKavaCdpState(makeState({ nowSec: BLOCK_TIME_SEC + 10 * 60 })))
      .toThrow("latest block identity or freshness validation failed");
    expect(() => adaptKavaCdpState(makeState({ nowSec: BLOCK_TIME_SEC - 120 })))
      .toThrow("latest block identity or freshness validation failed");
  });

  it("fails closed when a principal row is not USDX-denominated", () => {
    const state = makeState();
    state.principal.total_principal[0]!.amount.denom = "kava";

    expect(() => adaptKavaCdpState(state)).toThrow("expected usdx");
  });

  it.each(["249610005372", "0"])("rejects a collateral denomination mismatch before scaling amount %s", (amount) => {
    const state = makeState();
    state.collateral.total_collateral[0]!.amount = { denom: "ukava", amount };
    expect(() => adaptKavaCdpState(state)).toThrow("expected bnb");
  });

  it.each(["collateral", "principal"] as const)("rejects conflicting duplicate %s identities", (ledger) => {
    const state = makeState();
    if (ledger === "collateral") {
      state.collateral.total_collateral.push({ collateral_type: "bnb-a", amount: { denom: "ukava", amount: "1" } });
    } else {
      state.principal.total_principal.push({ collateral_type: "bnb-a", amount: { denom: "usdx", amount: "1" } });
    }
    expect(() => adaptKavaCdpState(state)).toThrow(`duplicate ${ledger} row for type bnb-a`);
  });
});

describe("fetchKavaCdpReserves", () => {
  it("reads from the primary pruning LCD origin first without touching the archive fallback", async () => {
    const { result, network } = await runAdapter("kava-cdp", makeCoin(), {
      network: kavaNetwork(),
      nowSec: BLOCK_TIME_SEC,
    });
    expect(result.slices).toHaveLength(7);
    expect(network.requests.map((request) => request.url)).toEqual(Object.keys(KAVA_LCD_FIXTURES));
    expect(network.requests.every((request) => request.url.startsWith(`${LCD_ORIGIN}/`))).toBe(true);
    expect(network.fetchSpy.mock.calls.every(([, init]) => init?.redirect === "manual")).toBe(true);
  });

  it("shares the attempt deadline across module reads and never starts a late archive fallback", async () => {
    const principalUrl = `${LCD_ORIGIN}/kava/cdp/v1beta1/totalPrincipal`;
    const network = installAdapterNetwork(kavaNetwork({
      [TOTAL_COLLATERAL_URL]: async () => {
        await new Promise((resolve) => setTimeout(resolve, 750));
        return TOTAL_COLLATERAL;
      },
      [principalUrl]: (request: Request) => new Promise((_, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      }),
    }));
    await expect(runAdapterWithFakeTimers(() => runAdapter("kava-cdp", makeCoin(), {
      network,
      ctx: { attemptDeadlineMs: Date.now() + 1_000 },
      nowSec: BLOCK_TIME_SEC,
    }))).rejects.toThrow("kava-cdp LCD deadline exceeded");
    expect(network.requests.map(({ url }) => url)).toEqual([TOTAL_COLLATERAL_URL, principalUrl]);
  });

  it("fails over to the archive fallback when primary returns HTTP 502, binding collateral and latest block to the same origin", async () => {
    const archiveBlock: KavaCdpState["block"] = {
      block: { header: { ...LATEST_BLOCK.block.header, height: "23626256" } },
    };
    const network = installAdapterNetwork({
      json: {
        [TOTAL_COLLATERAL_URL]: { status: 502, body: "Bad Gateway" },
        ...ARCHIVE_KAVA_LCD_FIXTURES,
        [`${ARCHIVE_LCD_ORIGIN}/cosmos/base/tendermint/v1beta1/blocks/latest`]: archiveBlock,
      },
    });
    const { result } = await runAdapterWithFakeTimers(() =>
      runAdapter("kava-cdp", makeCoin(), {
        network,
        nowSec: BLOCK_TIME_SEC,
      }),
    );
    expect(result.slices).toHaveLength(7);
    expect(result.metadata?.details).toMatchObject({ blockHeight: 23626256 });
    const archiveUrls = network.requests
      .map((request) => request.url)
      .filter((url) => url.startsWith(`${ARCHIVE_LCD_ORIGIN}/`));
    expect(archiveUrls).toEqual(Object.keys(ARCHIVE_KAVA_LCD_FIXTURES));
    expect(network.requests.some((request) => request.url === `${LCD_ORIGIN}/cosmos/base/tendermint/v1beta1/blocks/latest`)).toBe(false);
  });

  it("never mixes origins when a mid-sequence primary read fails with HTTP 502", async () => {
    const archiveBlock: KavaCdpState["block"] = {
      block: { header: { ...LATEST_BLOCK.block.header, height: "23626300" } },
    };
    const archiveCollateral = structuredClone(TOTAL_COLLATERAL);
    archiveCollateral.total_collateral.find((row) => row.collateral_type === "busd-a")!.amount.amount = "96207769963709";
    const network = installAdapterNetwork({
      json: {
        ...KAVA_LCD_FIXTURES,
        [`${LCD_ORIGIN}/cosmos/base/tendermint/v1beta1/blocks/latest`]: { status: 502, body: "Bad Gateway" },
        ...ARCHIVE_KAVA_LCD_FIXTURES,
        [ARCHIVE_TOTAL_COLLATERAL_URL]: archiveCollateral,
        [`${ARCHIVE_LCD_ORIGIN}/cosmos/base/tendermint/v1beta1/blocks/latest`]: archiveBlock,
      },
    });
    const { result } = await runAdapterWithFakeTimers(() =>
      runAdapter("kava-cdp", makeCoin(), {
        network,
        nowSec: BLOCK_TIME_SEC,
      }),
    );
    expect(result.metadata?.details).toMatchObject({ blockHeight: 23626300 });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(expectedTotalCollateralUsd + 100_000, 4);
    const urls = network.requests.map((request) => request.url);
    const firstArchiveIndex = urls.findIndex((url) => url.startsWith(`${ARCHIVE_LCD_ORIGIN}/`));
    expect(firstArchiveIndex).toBeGreaterThan(0);
    expect(urls.slice(firstArchiveIndex)).toEqual(Object.keys(ARCHIVE_KAVA_LCD_FIXTURES));
  });

  it("fails closed when every configured origin returns HTTP 502", async () => {
    await expect(
      runAdapterWithFakeTimers(() =>
        runAdapter("kava-cdp", makeCoin(), {
          network: {
            json: {
              [TOTAL_COLLATERAL_URL]: { status: 502, body: "Bad Gateway" },
              [ARCHIVE_TOTAL_COLLATERAL_URL]: { status: 502, body: "Bad Gateway" },
            },
          },
          nowSec: BLOCK_TIME_SEC,
          validate: false,
        }),
      ),
    ).rejects.toThrow(/502/);
  });

  it("propagates cancellation without probing the archive fallback", async () => {
    const controller = new AbortController();
    controller.abort(new Error("kava-cdp cancelled"));
    const network = installAdapterNetwork({
      json: { ...KAVA_LCD_FIXTURES, ...ARCHIVE_KAVA_LCD_FIXTURES },
    });

    await expect(runAdapter("kava-cdp", makeCoin(), {
      network,
      signal: controller.signal,
      nowSec: BLOCK_TIME_SEC,
      validate: false,
    })).rejects.toThrow("kava-cdp cancelled");
    expect(network.requests.every((request) => !request.url.startsWith(`${ARCHIVE_LCD_ORIGIN}/`))).toBe(true);
  });

  it("rejects incomplete valuation at the HTTP boundary without replacement weights", async () => {
    const collateral = structuredClone(TOTAL_COLLATERAL);
    collateral.total_collateral.find((row) => row.collateral_type === "swp-a")!.amount.amount = "1000000000";
    const { result, report } = await runAdapter("kava-cdp", makeCoin(), {
      network: kavaNetwork({ [TOTAL_COLLATERAL_URL]: collateral }),
      nowSec: BLOCK_TIME_SEC,
      validate: false,
    });
    expect(report.valid).toBe(false);
    expect(result.slices).toEqual([]);
    expect(result.metadata).not.toHaveProperty("totalReserveUsd");
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "collateral-coverage-incomplete", effect: "fatal" }));
  });

  it("fails closed when an upstream response drops a required field on every origin", async () => {
    await expect(runAdapter("kava-cdp", makeCoin(), {
      network: kavaNetwork({
        [TOTAL_COLLATERAL_URL]: { total_collateral: undefined },
        [ARCHIVE_TOTAL_COLLATERAL_URL]: { total_collateral: undefined },
      }),
      nowSec: BLOCK_TIME_SEC,
      validate: false,
    })).rejects.toThrow(/schema validation/);
  });
});

const MIRROR_BASE = "https://mainnet-public.mirrornode.hedera.com/api/v1";
const BLOCK_URL = `${MIRROR_BASE}/blocks?limit=1&order=desc`;
const CALL_URL = `${MIRROR_BASE}/contracts/call`;
const FRANKFURTER_URL = "https://api.frankfurter.dev/v1/latest?base=CHF&symbols=USD";
const DEFILLAMA_URL = "https://coins.llama.fi/prices/current/coingecko:hedera-hashgraph";

// Captured 2026-09-09 from the public mirror node at block 99,808,682
// (timestamp 1788980926.470211104): the live HLiquity chain-295 system state.
const PINNED_BLOCK = { blocks: [{ number: 99_808_682, timestamp: { from: "1788980926.470211104" } }] };
const TROVE_COLLATERAL = 261_148_967_796_086n;
const SP_COLLATERAL = 3_131_532_042_973n;
const DEBT = 6_401_905_358_754n;
const SUPPLY = 6_401_905_358_754n;
const MCR = 110_000_000n; // 1.10 in 8-decimal ratio units
const PROTOCOL_PRICE = 6_314_601n; // HBAR/USD oracle word, 8 decimals
const TCR = 257_565_087n; // 2.5757 in 8-decimal ratio units
const HBAR_PRICE_USD = 0.0781731404466302;
const CHF_USD_RATE = 1.239;

function word(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function hederaNetwork(options: {
  fxDate?: string;
  fxRate?: number | null;
  hbarPrice?: number | null;
  quoteOverrides?: { timestamp?: number; confidence?: number };
} = {}): AdapterNetworkSpec {
  const fx = options.fxRate === undefined
    ? { base: "CHF", date: options.fxDate ?? "2026-09-09", rates: { USD: CHF_USD_RATE } }
    : options.fxRate === null
      ? { base: "CHF", date: options.fxDate ?? "2026-09-09", rates: {} }
      : { base: "CHF", date: options.fxDate ?? "2026-09-09", rates: { USD: options.fxRate } };
  const hbarPrice = options.hbarPrice === undefined ? HBAR_PRICE_USD : options.hbarPrice;
  return {
    json: {
      [BLOCK_URL]: PINNED_BLOCK,
      [CALL_URL]: async (request: Request) => {
        const body = await request.clone().json() as { to: string; data: string };
        if (body.to === "0x00000000000000000000000000000000005c9f66" && body.data.startsWith("0x887105d3")) return { result: word(TROVE_COLLATERAL) };
        if (body.to === "0x00000000000000000000000000000000005c9f66" && body.data.startsWith("0x795d26c3")) return { result: word(DEBT) };
        if (body.to === "0x00000000000000000000000000000000005c9f5c" && body.data.startsWith("0x14f6c3be")) return { result: word(SP_COLLATERAL) };
        if (body.to === "0x00000000000000000000000000000000005c9f66" && body.data.startsWith("0x794e5724")) return { result: word(MCR) };
        if (body.to === "0x00000000000000000000000000000000005c9f42" && body.data.startsWith("0x0fdb11cf")) return { result: word(PROTOCOL_PRICE) };
        if (body.to === "0x00000000000000000000000000000000005c9f6b" && body.data.startsWith("0x18160ddd")) return { result: word(SUPPLY) };
        if (body.to === "0x00000000000000000000000000000000005c9f66" && body.data.startsWith("0xb82f263d")) return { result: word(TCR) };
        throw new Error(`unexpected mirror call to=${body.to} data=${body.data.slice(0, 10)}`);
      },
      [FRANKFURTER_URL]: fx,
      [DEFILLAMA_URL]: {
        coins: hbarPrice == null ? {} : {
          "coingecko:hedera-hashgraph": {
            price: hbarPrice,
            timestamp: 1_788_980_926,
            confidence: 1,
            ...options.quoteOverrides,
          },
        },
      },
    },
  };
}

const NOW_SEC = 1_788_980_926;


function buildState(overrides: Partial<HliquityHederaState> = {}): HliquityHederaState {
  return {
    block: { number: 99_808_682, timestampSec: 1_788_980_926, fromIso: "1788980926.470211104" },
    troveCollateralRaw: TROVE_COLLATERAL,
    stabilityPoolCollateralRaw: SP_COLLATERAL,
    debtRaw: DEBT,
    supplyRaw: SUPPLY,
    mcrRaw: MCR,
    tcrRaw: TCR,
    protocolPriceRaw: PROTOCOL_PRICE,
    hbarPriceUsd: HBAR_PRICE_USD,
    chfUsdRate: CHF_USD_RATE,
    fxRateDate: "2026-09-09",
    nowSec: 1_788_980_926,
    ...overrides,
  };
}

describe("adaptHliquityHederaState", () => {
  it("publishes the pinned same-block HBAR census with a market-valued collateralization ratio", () => {
    const result = adaptHliquityHederaState(buildState());

    const totalHbar = Number(TROVE_COLLATERAL) / 1e8;
    const debtHchf = Number(DEBT) / 1e8;
    expect(result.slices).toEqual([expect.objectContaining({
      sourceKey: "hliquity-hedera:hbar",
      pct: 100,
      risk: "high",
      assetClass: "cryptoasset",
    })]);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(totalHbar * HBAR_PRICE_USD, 4);
    expect(result.metadata?.totalLiabilitiesUsd).toBeCloseTo(debtHchf * CHF_USD_RATE, 4);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(
      (totalHbar * HBAR_PRICE_USD) / (debtHchf * CHF_USD_RATE),
      4,
    );
    expect(result.metadata?.supplyTokens).toBeCloseTo(debtHchf, 8);
    expect(result.metadata?.observedBlock).toEqual({ chain: "hedera", number: 99_808_682, timestamp: 1_788_980_926 });
    expect(result.metadata?.redemption).toMatchObject({
      routeStatus: "open", routeStatusSource: "onchain", capacityKind: "documented-bound",
      freshnessKind: "same-run-onchain", sourceTimestamp: 1_788_980_926, blockNumber: 99_808_682,
    });
    expect(result.metadata?.redemption?.capacityUsd).toBeUndefined();
    expect(result.metadata?.immediateRedeemableUsd).toBeUndefined();
    expect(result.warnings).toBeUndefined();
  });

  it.each([0n, 10_000_000_000n])("keeps %s tinybar of depositor-owned SP gains outside holder backing", (stabilityPoolCollateralRaw) => {
    const result = adaptHliquityHederaState(buildState({
      troveCollateralRaw: 10_000_000_000n, stabilityPoolCollateralRaw,
      debtRaw: 10_000_000_000n, supplyRaw: 10_000_000_000n,
      hbarPriceUsd: 1, chfUsdRate: 1,
    }));

    expect(result.slices).toEqual([expect.objectContaining({ pct: 100, assetClass: "cryptoasset" })]);
    expect(result.metadata?.totalReserveUsd).toBe(100);
    expect(result.metadata?.collateralizationRatio).toBe(1);
    expect(result.metadata?.details).toMatchObject({
      systemTroveCollateralHbar: 100,
      depositorOwnedStabilityPoolCollateralRaw: stabilityPoolCollateralRaw.toString(),
    });
    expect(result.metadata?.details).not.toHaveProperty("totalCollateralHbar");
  });

  it("does not let depositor-owned SP gains hide an outstanding-holder shortfall", () => {
    const result = adaptHliquityHederaState(buildState({
      troveCollateralRaw: 9_000_000_000n, stabilityPoolCollateralRaw: 10_000_000_000n,
      debtRaw: 10_000_000_000n, supplyRaw: 10_000_000_000n,
      hbarPriceUsd: 1, chfUsdRate: 1,
    }));

    expect(result.metadata?.totalReserveUsd).toBe(90);
    expect(result.metadata?.totalLiabilitiesUsd).toBe(100);
    expect(result.metadata?.collateralizationRatio).toBe(0.9);
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: "reserve-undercollateralized", effect: "degraded",
    }));
    expect(result.metadata?.redemption?.capacityUsd).toBeUndefined();
  });

  it("omits valuation and degrades when the HBAR price is unavailable", () => {
    const result = adaptHliquityHederaState(buildState({ hbarPriceUsd: undefined }));

    expect(result.slices).toHaveLength(1);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.totalReserveUsd).toBeUndefined();
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "hbar-price-unavailable", effect: "degraded" }),
    ]));
  });

  it("reports the redemption route paused when the protocol TCR clears below MCR", () => {
    const result = adaptHliquityHederaState(buildState({ tcrRaw: 100_000_000n }));

    expect(result.metadata?.redemption).toMatchObject({ routeStatus: "paused" });
    expect(result.metadata?.redemption?.capacityUsd).toBeUndefined();
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "redemption-route-status-degraded", effect: "degraded" }),
    ]));
  });

  it("fails closed on a zero collateral or debt census", () => {
    expect(() => adaptHliquityHederaState(buildState({ troveCollateralRaw: 0n, stabilityPoolCollateralRaw: SP_COLLATERAL })))
      .toThrow(/collateral/);
    expect(() => adaptHliquityHederaState(buildState({ debtRaw: 0n }))).toThrow(/debt/);
  });

  it.each([
    { tcrRaw: MCR },
    { tcrRaw: MCR - 1n },
    { tcrRaw: null },
    { mcrRaw: null },
    { mcrRaw: 0n },
    { debtRaw: DEBT * 10n, supplyRaw: SUPPLY * 10n },
  ])("never turns a system gate or total debt diagnostic into measured capacity (case $#)", (state) => {
    const result = adaptHliquityHederaState(buildState(state));
    expect(result.metadata?.redemption?.capacityUsd).toBeUndefined();
    expect(result.metadata?.immediateRedeemableUsd).toBeUndefined();
    expect(result.metadata?.redemption?.capacityKind).toBe("documented-bound");
    expect(result.metadata?.redemption?.sourceTimestamp).toBe(NOW_SEC);
    expect(result.metadata?.redemption?.blockNumber).toBe(99_808_682);
    expect(result.metadata?.totalLiabilitiesUsd).toBeGreaterThan(0);
    expect(result.metadata?.redemption?.settlementDelaySec).toBeUndefined();
  });
});

describe("fetchHliquityHederaReserves", () => {
  it("runs the pinned same-block census end to end", async () => {
    const { result, network } = await runAdapter("hliquity-hedera", "hchf-hedera-swiss-franc", {
      network: hederaNetwork(),
      nowSec: NOW_SEC,
    });

    expect(result.metadata?.observedBlock).toEqual({ chain: "hedera", number: 99_808_682, timestamp: 1_788_980_926 });
    expect(result.metadata?.details).toMatchObject({
      blockNumber: 99_808_682,
      troveCollateralRaw: TROVE_COLLATERAL.toString(),
      depositorOwnedStabilityPoolCollateralRaw: SP_COLLATERAL.toString(),
      debtRaw: DEBT.toString(),
      supplyRaw: SUPPLY.toString(),
      chfUsdRate: CHF_USD_RATE,
      fxRateDate: "2026-09-09",
    });
    expect(network.requests.filter(({ url }) => url === CALL_URL)).toHaveLength(7);
    expect(result.metadata?.collateralizationRatio).toBeGreaterThan(1);
  });

  it("fails closed when the CHF/USD reference rate is missing", async () => {
    await expect(runAdapter("hliquity-hedera", "hchf-hedera-swiss-franc", {
      network: hederaNetwork({ fxRate: null }),
      nowSec: NOW_SEC,
    })).rejects.toThrow(/CHF\/USD/);
  });

  it("fails closed when the CHF/USD reference rate is stale", async () => {
    await expect(runAdapter("hliquity-hedera", "hchf-hedera-swiss-franc", {
      network: hederaNetwork({ fxDate: "2026-08-01" }),
      nowSec: NOW_SEC,
    })).rejects.toThrow(/freshness window/);
  });

  it.each([
    { timestamp: NOW_SEC - 86401, confidence: 1 },
    { timestamp: undefined, confidence: 1 },
    { timestamp: NOW_SEC, confidence: 0.79 },
    { timestamp: NOW_SEC + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1, confidence: 1 },
  ])("preserves strict HBAR quote-quality rejection (case $#)", async (quoteOverrides) => {
    await expect(runAdapter("hliquity-hedera", "hchf-hedera-swiss-franc", {
      network: hederaNetwork({ quoteOverrides }),
      nowSec: NOW_SEC,
    })).rejects.toThrow();
  });

  it("degrades when DefiLlama returns no HBAR quote", async () => {
    const { result } = await runAdapter("hliquity-hedera", "hchf-hedera-swiss-franc", {
      network: hederaNetwork({ hbarPrice: null }),
      nowSec: NOW_SEC,
    });
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "hbar-price-unavailable", effect: "degraded" }),
      expect.objectContaining({ code: "defillama-quote-missing", effect: "degraded" }),
    ]));
  });
});


it.each([-601, 601])("rejects a latest mirror block offset by %i seconds before reading contracts", async (offset) => {
  const network = hederaNetwork();
  network.json![BLOCK_URL] = { blocks: [{ number: 99_808_682, timestamp: { from: `${NOW_SEC + offset}.0` } }] };
  await expect(runAdapter("hliquity-hedera", "hchf-hedera-swiss-franc", { network, nowSec: NOW_SEC })).rejects.toThrow(/freshness window/);
});

// Recorded live census (probed via api.koios.rest on 2026-09-09)

const TIP = {
  hash: "499b2403106b31f32cfdb638fa6598bd573daabdcad6658ec84bbc2055bed75b",
  block_no: 13_919_726,
  block_time: 1_788_981_858,
};
const KOIOS = "https://api.koios.rest/api/v1";
const BANK_ADDRESS =
  "addr1z8mcpc26j64fmhhd6sv5qj5mk9xqnfxgm6k8zmk7h2rlu4qm5kjdmrpmng059yellupyvwgay2v0lz6663swmds7hp0qhxg9gt";
const POLICY_ID = "8db269c3ec630e06ae29f74bc39edd1f87c819f1056206e879a1cd61";
const DJED_NAME_HEX = "446a65644d6963726f555344";
const SHEN_NAME_HEX = "5368656e4d6963726f555344";
const POOL_NFT_NAME_HEX = "446a6564537461626c65436f696e4e4654";

const unit = (assetNameHex: string) => ({ policyId: POLICY_ID, assetNameHex, decimals: 6 });
// djed-coti is frozen: replay its archived config.
const DJED_COIN = { id: "djed-coti", name: "Djed Stablecoin", symbol: "DJED", liveReservesConfig: {
  adapter: "djed-cardano", version: 1, semantics: "collateral-mix", inputs: { primary: { kind: "http-json", url: KOIOS } },
  params: { bankAddress: BANK_ADDRESS, djedUnit: unit(DJED_NAME_HEX), shenUnit: unit(SHEN_NAME_HEX) },
} } as unknown as StablecoinMeta;

const ADA_LOVELACE = 25_034_263_750_000n; // 25,034,263.75 ADA in the bank
const DJED_MINTED = 1_000_000_000_000_000_000n; // 1e18 micro DJED
const DJED_BANK_STOCK = 999_998_532_426_573_428n; // unissued stock in the bank
const SHEN_MINTED = 10_000_000_000_000n;
const SHEN_BANK_STOCK = 5_000_000_000_000n;
const ADA_PRICE_USD = 0.21664;
const DJED_PRICE_USD = 1.0;

// minted - bank stock = 1,467,573.426572 DJED circulating.
const DJED_CIRCULATING = 1_467_573.426572;
const RESERVE_USD = 25_034_263.75 * ADA_PRICE_USD; // ≈ 5,423,422.90

interface DjedNetworkOverrides {
  bankStock?: bigint; minted?: bigint; poolNftQuantity?: string; omitPoolNft?: boolean; adaPrice?: number; djedPrice?: number;
  quoteOverrides?: Partial<Record<"ada" | "djed", { timestamp?: number; confidence?: number }>>;
}

function djedNetwork(overrides: DjedNetworkOverrides = {}) {
  const balance = ADA_LOVELACE.toString();
  const assets: Array<[string, unknown]> = [[DJED_NAME_HEX, overrides.bankStock ?? DJED_BANK_STOCK], [SHEN_NAME_HEX, SHEN_BANK_STOCK]];
  if (!overrides.omitPoolNft) assets.push([POOL_NFT_NAME_HEX, overrides.poolNftQuantity ?? "1"]);
  const assetList = assets.map(([asset_name, quantity]) => ({ policy_id: POLICY_ID, asset_name, quantity: String(quantity) }));
  return {
    json: {
      [`${KOIOS}/tip`]: [TIP],
      [`${KOIOS}/address_info`]: [{ address: BANK_ADDRESS, balance, script_address: true, utxo_set: [{
        tx_hash: `${"1a2b3c4d5e6f".repeat(5)}1a2b`, tx_index: 0, value: balance,
        block_height: TIP.block_no, block_time: TIP.block_time, asset_list: assetList,
      }] }],
      [`${KOIOS}/asset_info`]: [[DJED_NAME_HEX, overrides.minted ?? DJED_MINTED], [SHEN_NAME_HEX, SHEN_MINTED]].map(([asset_name, supply]) => ({
        policy_id: POLICY_ID, asset_name, total_supply: supply.toString(), mint_cnt: 1, burn_cnt: 0,
      })),
      "https://coins.llama.fi/prices/current/coingecko:cardano,coingecko:djed": {
        coins: Object.fromEntries((["ada", "djed"] as const).map((asset) => [asset === "ada" ? "coingecko:cardano" : "coingecko:djed", {
          price: asset === "ada" ? overrides.adaPrice ?? ADA_PRICE_USD : overrides.djedPrice ?? DJED_PRICE_USD,
          timestamp: TIP.block_time, confidence: 0.99, ...overrides.quoteOverrides?.[asset],
        }])),
      },
    },
  };
}

function runDjed(overrides: DjedNetworkOverrides = {}, db?: ReturnType<typeof mockD1Strict>, network = djedNetwork(overrides)) {
  return runAdapter("djed-cardano", DJED_COIN, { network, nowSec: TIP.block_time, ...(db ? { ctx: { db } } : {}) });
}

/** Stablecoins-cache D1 fixture carrying the DefiLlama list circulating for DJED. */
function djedCacheDb(circulating: number | null, price: number | null = 1) {
  const peggedAssets = [{ id: "djed-coti", symbol: "DJED", price, circulating: circulating === null ? {} : { peggedUSD: circulating } }];
  return mockD1Strict([{
    match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: ["stablecoins"],
    rows: [{ key: "stablecoins", value: JSON.stringify({ peggedAssets }), updated_at: TIP.block_time }],
  }]);
}

describe("djed-cardano", () => {
  it("publishes the bank census and market-valued supply without a coverage claim", async () => {
    const run = await runDjed();
    const { result } = run;
    expect(result.slices).toEqual([expect.objectContaining({ sourceKey: "djed-cardano:ada", pct: 100, risk: "high", assetClass: "cryptoasset" })]);
    expect(result.metadata?.totalReserveQuantity).toBeCloseTo(25_034_263.75, 4);
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(RESERVE_USD, 2);
    expect(result.metadata?.supplyTokens).toBeCloseTo(DJED_CIRCULATING, 6);
    expect(result.metadata?.supplyUsd).toBeCloseTo(DJED_CIRCULATING * DJED_PRICE_USD, 4);
    expect(result.metadata?.ratioUnavailableReason).toBe("not-comparable");
    expect(result.metadata?.observedBlock).toEqual({ chain: "cardano", number: TIP.block_no, timestamp: TIP.block_time });
    expect(result.metadata?.details).toMatchObject({
      bankAddress: BANK_ADDRESS, djedBankStockUnits: Number(DJED_BANK_STOCK) / 1e6, djedMintedUnits: 1_000_000_000_000,
      adaPriceUsd: ADA_PRICE_USD, tipBlockNo: TIP.block_no,
    });
    expect(result.warnings).toBeUndefined();
    expect(evaluateAdapterSnapshotAdmission(run, TIP.block_time).eligible).toBe(true);
  });

  it.each([
    [{ omitPoolNft: true }, /DjedStableCoinNFT/], [{ poolNftQuantity: "2" }, /DjedStableCoinNFT/],
    [{ adaPrice: 0 }, /ADA\/USD/], [{ djedPrice: 0 }, /DJED\/USD/],
  ] as const)("fails closed on a missing pool-NFT identity or live price (%o)", async (overrides, error) => {
    await expect(runDjed(overrides)).rejects.toThrow(error);
  });

  describe.each(["ada", "djed"] as const)("%s valuation quality", (asset) => {
    const t = TIP.block_time;
    it.each([
      ["stale", t - 86401, 0.99], ["missing clock", undefined, 0.99], ["low confidence", t, 0.79],
      ["missing confidence", t, undefined], ["future clock", t + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1, 0.99],
    ])("retains %s quote degradation and rejects independent admission", async (_label, timestamp, confidence) => {
      const run = await runDjed({ quoteOverrides: { [asset]: { timestamp, confidence } } });
      expectWarningEffect(run.result, "defillama-quote-quality", "degraded");
      expect(run.result.metadata?.totalReserveUsd).toBeCloseTo(RESERVE_USD, 2);
      expect(run.result.metadata?.collateralizationRatio).toBeUndefined();
      expect(run.result.metadata?.observedBlock).toMatchObject({ timestamp: TIP.block_time });
      expect(evaluateAdapterSnapshotAdmission(run, TIP.block_time)).toMatchObject({ eligible: false, reasons: ["degraded-snapshot"] });
    });
  });

  it.each([0.75, 1, 1.2])("does not use a $%s DJED market quote for bank liabilities, coverage, or SHEN equity", async (djedPrice) => {
    const adaPrice = DJED_CIRCULATING * 0.9 / 25_034_263.75;
    const run = await runDjed({ adaPrice, djedPrice });
    const { result } = run;
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(DJED_CIRCULATING * 0.9, 4);
    expect(result.metadata?.supplyUsd).toBeCloseTo(DJED_CIRCULATING * djedPrice, 4);
    for (const key of ["totalLiabilitiesUsd", "collateralizationRatio", "shareholderEquityUsd"] as const) expect(result.metadata?.[key]).toBeUndefined();
    expect(result.metadata).toMatchObject({ ratioUnavailableReason: "not-comparable", details: { coverageUnavailableReason: "protocol-oracle-unavailable" } });
    expect(result.warnings).toBeUndefined();
    expect(evaluateAdapterSnapshotAdmission(run, TIP.block_time).eligible).toBe(true);
  });

  it("flags extraneous bank assets as info, unvalued", async () => {
    const network = djedNetwork();
    const rows = network.json[`${KOIOS}/address_info`] as Array<{ utxo_set: Array<{ asset_list: object[] }> }>;
    rows[0]!.utxo_set[0]!.asset_list.push({ policy_id: "ab12".repeat(28), asset_name: "4a756e6b", quantity: "77" });
    const { result } = await runDjed({}, undefined, network);
    expectWarningEffect(result, "extraneous-bank-assets", "info");
    expect(result.metadata?.totalReserveQuantity).toBeCloseTo(25_034_263.75, 4);
  });

  it("degrades on material list supply divergence, keeping the on-chain liability", async () => {
    const { result } = await runDjed({}, djedCacheDb(4_020_000));
    expectWarningEffect(result, "djed-supply-divergence", "degraded");
    expect(result.metadata?.supplyTokens).toBeCloseTo(DJED_CIRCULATING, 6);
    expect(result.metadata?.details).toMatchObject({ listCirculatingUsd: 4_020_000, supplyDerivation: expect.stringContaining("djedMinted") });
    expect(result.metadata?.details?.supplyDivergencePct as number).toBeGreaterThan(10);
  });
  it.each([[0.8, 0.8, 0.8], [1.2, 1.2, 1.2], [1, null, 1], [1, 1, null], [1, 0, 1]] as const)(
    "reconciles list USD at DJED %s (list %sx at %s) or keeps it unavailable", async (djedPrice, units, price) => {
      const supply = units === null ? null : DJED_CIRCULATING * units;
      const { result } = await runDjed({ djedPrice }, djedCacheDb(supply, price));
      expect(result.metadata?.supplyTokens).toBeCloseTo(DJED_CIRCULATING, 6);
      if (supply && price) {
        expect(result.warnings).toBeUndefined();
        expect(result.metadata?.details?.supplyDivergencePct).toBeCloseTo(0, 6);
      } else {
        expect(result.metadata?.details).toMatchObject({ supplyReconciliationUnavailableReason: "list-supply-or-price-unavailable" });
        expect(result.metadata?.details?.supplyDivergencePct).toBeUndefined();
      }
    });

});
