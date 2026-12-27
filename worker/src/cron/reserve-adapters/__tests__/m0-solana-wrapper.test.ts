import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import { base64ToBytes, bytesToBase64 } from "@shared/lib/base64";
import { computeLiveReserveConfigFingerprint, LiveReservesConfigSchema } from "@shared/lib/live-reserve-adapters";
import { programAddress, publicKeyBytes } from "../../../lib/solana-whirlpool/program-address";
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
  adapterFixture,
  expectAdapterWarning,
  makeAdapterCoin,
  installAdapterNetwork,
  runAdapterWithFakeTimers,
} from "./reserve-adapter.test-support";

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
    if (rpc.method === "getBlockTime") return Response.json({ jsonrpc: "2.0", id: 2, result: timestamp });
    if (rpc.method !== "getMultipleAccounts") throw new Error("Unexpected RPC method");
    return Response.json({ jsonrpc: "2.0", id: 1, result: { context: { slot: SLOT }, value: (rpc.params[0] as string[]).map((address) => {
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
      if (rpc.method === "getBlockTime") return Response.json({ jsonrpc: "2.0", id: 2, result: currentCapture.block.timestamp });
      if (rpc.method !== "getMultipleAccounts") throw new Error("Unexpected captured RPC method");
      return Response.json({ jsonrpc: "2.0", id: 1, result: { context: currentCapture.response.result.context, value: (rpc.params[0] as string[]).map((address) => captured.get(address) ?? null) } });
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
    expectAdapterWarning(result, "reserve-undercollateralized", "degraded");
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

const kavaCoin = () => makeAdapterCoin({ id: "usdx-kava", name: "USDX", symbol: "USDX", liveReservesConfig: structuredClone(usdx.liveReservesConfig) });

const expectedTotalCollateralUsd = 63_740_454.117967;
const expectedPrincipalTokens = 7_488_272.868217;

describe("adaptKavaCdpState", () => {
  it("publishes one slice per priced collateral denom with par-valued liability metrics", () => {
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
      ratioUnavailableReason: "not-comparable",
      totalLiabilitiesUsd: expect.closeTo(expectedPrincipalTokens, 6),
      supplyTokens: expect.closeTo(10_001_377.482335, 6),
      supplyUsd: expect.closeTo(10_001_377.482335, 6),
      details: expect.objectContaining({
        oracleValuedCollateralUsd: expect.closeTo(expectedTotalCollateralUsd, 6),
        proofKind: "kava-cdp-module-totals",
        chainId: "kava_2222-10",
        blockHeight: 22494995,
        blockTimeIso: BLOCK_TIME_ISO,
        usdxPriceUsd: 0.66,
        liabilityValuation: "par",
        principalUsdxTokens: expect.closeTo(expectedPrincipalTokens, 6),
      }),
    });
    // Kava prices HBTC as bitcoin, so the book's total and ratio stay unpublished.
    expect(result.metadata).not.toHaveProperty("totalReserveUsd");
    expect(result.metadata).not.toHaveProperty("collateralizationRatio");
    expect(result.warnings?.map(({ code }) => code)).toEqual(["collateral-proxy-priced"]);
    expect(result.metadata?.unknownExposurePct).toBe(0);
  });

  it.each([[true, []], [false, ["reserve-undercollateralized"]]])("claims undercollateralization only on comparable value (proxy-priced=%s)", (proxy, codes) => {
    const state = makeState();
    state.principal.total_principal[0]!.amount.amount = "300000000000000";
    if (!proxy) state.collateral.total_collateral.find((row) => row.amount.denom === "hbtc")!.amount.amount = "0";
    expect(adaptKavaCdpState(state).warnings?.map(({ code }) => code).filter((code) => code !== "collateral-proxy-priced")).toEqual(codes);
  });

  it("counts a priced but unreviewed denom as unknown exposure", () => {
    const state = makeState();
    for (const row of [...state.params.params.collateral_params.filter((p) => p.denom === "hbtc"), ...state.collateral.total_collateral.map((c) => c.amount).filter((a) => a.denom === "hbtc")]) row.denom = "ibc/NEW";
    const result = adaptKavaCdpState(state);
    expect(result.metadata?.unknownExposurePct).toBeCloseTo(80.21670453644833, 9);
    expectAdapterWarning(result, "unreviewed-collateral-denom");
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
    expectAdapterWarning(result, "collateral-coverage-incomplete", "fatal");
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
    expectAdapterWarning(result, "collateral-coverage-incomplete", "fatal");
  });

  it("accepts an observed zero contributor without its unavailable valuation params", () => {
    const state = makeState();
    state.params.params.collateral_params = state.params.params.collateral_params.filter((row) => row.type !== "swp-a");
    const result = adaptKavaCdpState(state);
    expect(result.slices).toHaveLength(7);
    expect(result.metadata?.details?.oracleValuedCollateralUsd).toBeCloseTo(expectedTotalCollateralUsd, 6);
    expect(result.warnings?.map(({ code }) => code)).toEqual(["collateral-proxy-priced"]);
  });

  it("values USDX principal at par when the diagnostic usdx:usd market is missing", () => {
    const state = makeState();
    state.prices.prices = state.prices.prices.filter((market) => market.market_id !== "usdx:usd");
    const result = adaptKavaCdpState(state);
    expect(result.metadata).toMatchObject({
      totalLiabilitiesUsd: expect.closeTo(expectedPrincipalTokens, 6),
      details: expect.objectContaining({ usdxPriceUsd: null, liabilityValuation: "par" }),
    });
  });

  it("fails closed on a stale or future pinned block", () => {
    expect(() => adaptKavaCdpState(makeState({ nowSec: BLOCK_TIME_SEC + 10 * 60 }))).toThrow("latest block identity or freshness validation failed");
    expect(() => adaptKavaCdpState(makeState({ nowSec: BLOCK_TIME_SEC - 120 }))).toThrow("latest block identity or freshness validation failed");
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
  const runKava = adapterFixture("kava-cdp", kavaCoin, BLOCK_TIME_SEC);

  it("reads from the primary pruning LCD origin first without touching the archive fallback", async () => {
    const { result, network } = await runKava(kavaNetwork());
    expect(result.slices).toHaveLength(7);
    expect(network.requests.map((request) => request.url)).toEqual(Object.keys(KAVA_LCD_FIXTURES));
    expect(network.requests.every((request) => request.url.startsWith(`${LCD_ORIGIN}/`))).toBe(true);
    expect(network.fetchSpy.mock.calls.every(([, init]) => init?.redirect === "manual")).toBe(true);
  });

  it("shares the attempt deadline across module reads and never starts a late archive fallback", async () => {
    const principalUrl = `${LCD_ORIGIN}/kava/cdp/v1beta1/totalPrincipal`;
    const network = installAdapterNetwork(kavaNetwork({
      [TOTAL_COLLATERAL_URL]: async () => { await new Promise((r) => setTimeout(r, 750)); return TOTAL_COLLATERAL; },
      [principalUrl]: (req: Request) => new Promise((_, rej) => req.signal.addEventListener("abort", () => rej(req.signal.reason), { once: true })),
    }));
    await expect(runAdapterWithFakeTimers(() => runKava(network, { ctx: { attemptDeadlineMs: Date.now() + 1_000 } }))).rejects.toThrow("kava-cdp LCD deadline exceeded");
    expect(network.requests.map(({ url }) => url)).toEqual([TOTAL_COLLATERAL_URL, principalUrl]);
  });

  it("fails over to the archive fallback when primary returns HTTP 502, binding collateral and latest block to the same origin", async () => {
    const archiveBlock: KavaCdpState["block"] = { block: { header: { ...LATEST_BLOCK.block.header, height: "23626256" } } };
    const network = installAdapterNetwork({
      json: {
        [TOTAL_COLLATERAL_URL]: { status: 502, body: "Bad Gateway" },
        ...ARCHIVE_KAVA_LCD_FIXTURES,
        [`${ARCHIVE_LCD_ORIGIN}/cosmos/base/tendermint/v1beta1/blocks/latest`]: archiveBlock,
      },
    });
    const { result } = await runAdapterWithFakeTimers(() => runKava(network));
    expect(result.slices).toHaveLength(7);
    expect(result.metadata?.details).toMatchObject({ blockHeight: 23626256 });
    const archiveUrls = network.requests.map((request) => request.url).filter((url) => url.startsWith(`${ARCHIVE_LCD_ORIGIN}/`));
    expect(archiveUrls).toEqual(Object.keys(ARCHIVE_KAVA_LCD_FIXTURES));
    expect(network.requests.some((request) => request.url === `${LCD_ORIGIN}/cosmos/base/tendermint/v1beta1/blocks/latest`)).toBe(false);
  });

  it("never mixes origins when a mid-sequence primary read fails with HTTP 502", async () => {
    const archiveBlock: KavaCdpState["block"] = { block: { header: { ...LATEST_BLOCK.block.header, height: "23626300" } } };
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
    const { result } = await runAdapterWithFakeTimers(() => runKava(network));
    expect(result.metadata?.details).toMatchObject({ blockHeight: 23626300 });
    expect(result.metadata?.details?.oracleValuedCollateralUsd).toBeCloseTo(expectedTotalCollateralUsd + 100_000, 4);
    const urls = network.requests.map((request) => request.url);
    const firstArchiveIndex = urls.findIndex((url) => url.startsWith(`${ARCHIVE_LCD_ORIGIN}/`));
    expect(firstArchiveIndex).toBeGreaterThan(0);
    expect(urls.slice(firstArchiveIndex)).toEqual(Object.keys(ARCHIVE_KAVA_LCD_FIXTURES));
  });

  it.each([
    ["returns HTTP 502", { status: 502, body: "Bad Gateway" }, /502/],
    ["drops a required field", { total_collateral: undefined }, /schema validation/],
  ])("fails closed when every configured origin %s", async (_case, response, message) => {
    const network = kavaNetwork({ [TOTAL_COLLATERAL_URL]: response, [ARCHIVE_TOTAL_COLLATERAL_URL]: response });
    await expect(runAdapterWithFakeTimers(() => runKava(network, { validate: false }))).rejects.toThrow(message);
  });

  it("propagates cancellation without probing the archive fallback", async () => {
    const controller = new AbortController();
    controller.abort(new Error("kava-cdp cancelled"));
    const network = installAdapterNetwork({ json: { ...KAVA_LCD_FIXTURES, ...ARCHIVE_KAVA_LCD_FIXTURES } });

    await expect(runKava(network, { signal: controller.signal, validate: false })).rejects.toThrow("kava-cdp cancelled");
    expect(network.requests.every((request) => !request.url.startsWith(`${ARCHIVE_LCD_ORIGIN}/`))).toBe(true);
  });

  it("rejects incomplete valuation at the HTTP boundary without replacement weights", async () => {
    const collateral = structuredClone(TOTAL_COLLATERAL);
    collateral.total_collateral.find((row) => row.collateral_type === "swp-a")!.amount.amount = "1000000000";
    const { result, report } = await runKava(kavaNetwork({ [TOTAL_COLLATERAL_URL]: collateral }), { validate: false });
    expect(report.valid).toBe(false);
    expect(result.slices).toEqual([]);
    expect(result.metadata).not.toHaveProperty("totalReserveUsd");
    expectAdapterWarning(result, "collateral-coverage-incomplete", "fatal");
  });

});
