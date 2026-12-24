import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMintBurnLogs } from "../mint-burn-pipeline/parse";
import type { MintBurnEventDef } from "../mint-burn-contracts";
import type { AlchemyLogEntry, AlchemyTransactionContextBatch } from "../alchemy-logs";
import type * as AlchemyLogsModule from "../alchemy-logs";
import type { MintBurnPriceContext, MintBurnPriceHistoryPoint } from "../mint-burn-pipeline/types";
import { getAlchemyTransactionContextBatchMany } from "../alchemy-logs";
import { classifyBridgeBurnRows } from "../mint-burn-pipeline/classification";
import { mintBurnAlchemyEndpoint } from "../mint-burn-pipeline/rpc";
import { abiWord, reviewedBurnFixture, reviewedFalseBurnEntries } from "./mint-burn-supply-proof.test-support";
import type { ReviewedBurnFixture } from "./mint-burn-supply-proof.test-support";
import { makeMintBurnConfig } from "../../test-helpers/__shared/mint-burn-config";

vi.mock("../alchemy-logs", async (importOriginal) => ({
  ...(await importOriginal<typeof AlchemyLogsModule>()),
  getAlchemyTransactionContextBatchMany: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

describe("parseMintBurnLogs — custom event encodings", () => {
  // 10,000 USDT = 10_000_000_000 raw (6 decimals)
  const TEN_THOUSAND_USDT_HEX =
    "0x" + "00000000000000000000000000000000000000000000000000000002540be400";
  const USDT_ADDRESS = "0xdac17f958d2ee523a2206206994597c13d831ec7";

  const usdtIssueEventDef: MintBurnEventDef = {
    signature: "Issue(uint256)",
    topicHash: "0xcb8241adb0c3fdb35b70c24ce35c5eb0c17af7431c99f827d44a445ca624176a",
    direction: "mint" as const,
    amountEncoding: "first-data-uint256" as const,
  };

  const usdtRedeemEventDef: MintBurnEventDef = {
    signature: "Redeem(uint256)",
    topicHash: "0x702d5967f45f6513a38ffc42d6ba9bf230bd40e8f53b16363c7eb4fd2deb9a44",
    direction: "burn" as const,
    amountEncoding: "first-data-uint256" as const,
  };

  const makeUsdtConfig = () => makeMintBurnConfig({
    asset: { contractAddress: USDT_ADDRESS, tier: "critical" },
    adapter: "custom-events", events: [usdtIssueEventDef, usdtRedeemEventDef],
  });

  const makeLog = (overrides: Partial<AlchemyLogEntry> = {}): AlchemyLogEntry => ({
    address: USDT_ADDRESS,
    topics: [usdtIssueEventDef.topicHash],
    data: TEN_THOUSAND_USDT_HEX,
    blockNumber: "0x14e0001",
    logIndex: "0x5",
    transactionHash: "0xabc1230000000000000000000000000000000000000000000000000000000001",
    blockHash: "0x0",
    transactionIndex: "0x0",
    removed: false,
    ...overrides,
  });

  // 0x14e0001 = 21,889,025
  const blockTimestamps = new Map([
    [21_889_025, 1700000000],
    [24_540_392, 1740578939],
    [25_193_105, 1748509227],
  ]);
  // One admissible replay-safe observation at the event time.
  const cacheContext = (stablecoinId: string, observedAt: number): MintBurnPriceContext => ({
    priceObservations: new Map([[stablecoinId, { price: 1.0, observedAt, source: "binance", observedAtMode: "local_fetch" }]]),
    priceHistory: new Map(),
  });
  const usdtPriceContext = cacheContext("usdt-tether", 1700000000);

  it("parses USDT Issue event as mint with correct amount", () => {
    const log = makeLog();
    const { rows, dropped } = parseMintBurnLogs(makeUsdtConfig(), usdtIssueEventDef, [log], blockTimestamps, usdtPriceContext);
    expect(dropped).toBe(0);
    expect(rows).toMatchObject([{
      direction: "mint", amount: 10_000, amount_raw: "10000000000", below_display_threshold: 0,
      amount_usd: 10_000, symbol: "USDT", counterparty: null, stablecoin_id: "usdt-tether",
      explorer_tx_url: `https://etherscan.io/tx/${log.transactionHash}`,
    }]);
  });

  it.each(["0x", ""])("links Tron Issue events to Tronscan with a %s-prefixed input hash", (prefix) => {
    const config = makeUsdtConfig();
    config.chain = {
      chainId: "tron", chainName: "Tron", evmChainId: null,
      explorerUrl: "https://tronscan.org", type: "tron",
    };
    const hash = "abc1230000000000000000000000000000000000000000000000000000000001";
    const { rows } = parseMintBurnLogs(
      config, usdtIssueEventDef, [makeLog({ transactionHash: `${prefix}${hash}` })],
      blockTimestamps, usdtPriceContext,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].tx_hash).toBe(`${prefix}${hash}`);
    expect(rows[0].explorer_tx_url).toBe(`https://tronscan.org/#/transaction/${hash}`);
  });

  it("parses USDT Redeem event as burn with correct amount", () => {
    const redeemLog = makeLog({ topics: [usdtRedeemEventDef.topicHash], transactionHash: "0xdef4560000000000000000000000000000000000000000000000000000000002" });
    const { rows, dropped } = parseMintBurnLogs(makeUsdtConfig(), usdtRedeemEventDef, [redeemLog], blockTimestamps, usdtPriceContext);
    expect(dropped).toBe(0);
    expect(rows).toMatchObject([{ direction: "burn", amount: 10_000, burn_type: "effective_burn" }]);
  });

  it("retains, prices and flags positive Issue events below the display threshold", () => {
    const config = makeUsdtConfig();
    const { rows, dropped } = parseMintBurnLogs(config, usdtIssueEventDef, [makeLog({ data: abiWord(9_999_000_000n) })], blockTimestamps, usdtPriceContext);
    expect(dropped).toBe(0);
    expect(rows[0]).toMatchObject({ amount: 9_999, amount_raw: "9999000000", amount_usd: 9_999, below_display_threshold: 1 });
    config.decimals = 18;
    const raw = 10_000n * 10n ** 18n - 1n;
    expect(parseMintBurnLogs(config, usdtIssueEventDef, [makeLog({ data: abiWord(raw) })], blockTimestamps, usdtPriceContext).rows[0])
      .toMatchObject({ amount_raw: raw.toString(), below_display_threshold: 1 });
  });

  it("drops logs with a non-hex logIndex to avoid a NaN event id", () => {
    const { rows, dropped } = parseMintBurnLogs(makeUsdtConfig(), usdtIssueEventDef, [makeLog({ logIndex: "not-hex" })], blockTimestamps, usdtPriceContext);
    expect([rows.length, dropped]).toEqual([0, 1]);
  });

  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const ZERO_PADDED = abiWord(0n);
  const REUSD_TOKEN_ADDRESS = "0x5086bf358635b81d8c47c66d1c8b9e567db70c72";
  const reusdEvent = (direction: "mint" | "burn"): MintBurnEventDef => ({
    signature: "Transfer(address,address,uint256)", topicHash: TRANSFER_TOPIC, direction,
    amountEncoding: "transfer-value", filterTopic: { index: direction === "mint" ? 1 : 2, value: ZERO_PADDED },
  });

  it.each([
    { name: "issue #143 reUSD USDC deposit", direction: "mint" as const,
      counterparty: "0x0000000000000000000000003f0bf2350a9d2c0e976ca0749d13b732202468a6",
      data: "0x0000000000000000000000000000000000000000000005a4174ed7b223a2d5b9",
      blockNumber: "0x1806a91", logIndex: "0x17e", timestamp: 1748509227, amount: 26_638.777959,
      hash: "0xef6c0033ae6d3af5acd3f7a84b9903d087e317ff8d2b528a196fbe068644bf63", dustThreshold: 10_000 },
    { name: "reUSD redemption", direction: "burn" as const,
      counterparty: "0x000000000000000000000000a31deebb3680a3007120e74bcbdf4df36f042a40",
      data: "0x0000000000000000000000000000000000000000000001fe0d9b83ef66d20000",
      blockNumber: "0x17674e8", logIndex: "0x1", timestamp: 1740578939, amount: 9_408.82,
      hash: "0x831367d37ebb2bd3bf41a1152124a493c309b1f092ce161da578d635b49d23e8", dustThreshold: 1 },
  ])("parses $name from the token Transfer amount", (input) => {
    const event = reusdEvent(input.direction);
    const config = makeMintBurnConfig({ asset: { stablecoinId: "reusd-re-protocol", symbol: "reUSD",
      contractAddress: REUSD_TOKEN_ADDRESS, decimals: 18, dustThreshold: input.dustThreshold, startBlock: 21_675_000, tier: "extended" }, events: [event] });
    const log = makeLog({ address: REUSD_TOKEN_ADDRESS, data: input.data, blockNumber: input.blockNumber, logIndex: input.logIndex,
      transactionHash: input.hash, topics: input.direction === "mint" ? [TRANSFER_TOPIC, ZERO_PADDED, input.counterparty] : [TRANSFER_TOPIC, input.counterparty, ZERO_PADDED] });
    const { rows, dropped } = parseMintBurnLogs(config, event, [log], blockTimestamps, cacheContext("reusd-re-protocol", input.timestamp));
    expect([rows.length, dropped]).toEqual([1, 0]);
    expect(rows[0]).toMatchObject({ direction: input.direction, stablecoin_id: "reusd-re-protocol", counterparty: `0x${input.counterparty.slice(-40)}` });
    expect(rows[0].amount).toBeCloseTo(input.amount, 6);
    if (input.direction === "mint") expect(rows[0].amount_usd).toBeCloseTo(input.amount, 6);
    else expect(rows[0].burn_type).toBe("effective_burn");
  });
});

describe("parseMintBurnLogs — price resolution", () => {
  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const config = makeMintBurnConfig({ asset: { stablecoinId: "usdc-circle", symbol: "USDC",
    contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", dustThreshold: 100, startBlock: 21_000_000, tier: "critical" } });
  const mintEventDef: MintBurnEventDef = { signature: "Transfer(address,address,uint256)", topicHash: TRANSFER_TOPIC, direction: "mint", amountEncoding: "first-data-uint256" };
  const makeTransferLog = (): AlchemyLogEntry => ({
    address: config.contractAddress, topics: [TRANSFER_TOPIC, abiWord(0n), "0x000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
    data: abiWord(1_000_000_000n), blockNumber: "0x140a001", logIndex: "0x1",
    transactionHash: "0xprice100000000000000000000000000000000000000000000000000000000001", blockHash: "0x0", transactionIndex: "0x0", removed: false,
  });
  const EVENT_TS = 1700000000, EVENT_DAY = Math.floor(EVENT_TS / 86400) * 86400;
  const blockTimestamps = new Map([[21_012_481, EVENT_TS]]);
  type Obs = Partial<{ price: number; observedAt: number; source: string; observedAtMode: string }>;
  const context = (o: Obs | null, history: MintBurnPriceHistoryPoint[] = []): MintBurnPriceContext => ({
    priceObservations: o ? new Map([["usdc-circle", { price: o.price ?? 0.9998, observedAt: o.observedAt ?? EVENT_TS,
      source: o.source ?? "binance", observedAtMode: o.observedAtMode ?? "local_fetch" }]]) : new Map(),
    priceHistory: new Map([["usdc-circle", history]]),
  });
  const parseOne = (priceContext: MintBurnPriceContext) =>
    parseMintBurnLogs(config, mintEventDef, [makeTransferLog()], blockTimestamps, priceContext).rows[0];

  it.each([["-24h", -86_400], ["exact", 0], ["+24h", 86_400]])("admits a cache observation at %s from the event with its own observation clock", (_l, offset) => {
    const row = parseOne(context({ observedAt: EVENT_TS + offset }));
    expect(row).toMatchObject({ price_used: 0.9998, price_source: "price-cache-event-window", price_timestamp: EVENT_TS + offset });
    expect(row.amount_usd).toBeCloseTo(999.8, 1);
  });

  it.each([["-24h-1s", -86_401], ["+24h+1s", 86_401], ["30 days later (current quote on an old event)", 30 * 86_400]])("leaves the event unpriced for a cache observation at %s", (_l, offset) => {
    expect(parseOne(context({ observedAt: EVENT_TS + offset }))).toMatchObject({ amount_usd: null, price_used: null, price_timestamp: null, price_source: null });
  });

  it.each([["a non-replay-safe source", { source: "dexscreener-search" }], ["a nominal reference, not an observation", { observedAtMode: "nominal_reference" }], ["an implausible value", { price: 1.4 }]])(
    "leaves the event unpriced for an in-window observation from %s", (_l, overrides) => {
      expect(parseOne(context(overrides)).amount_usd).toBeNull();
    });

  it.each([["-24h", -86_400], ["exact", 0], ["+24h (next day's snapshot)", 86_400]])("admits a snapshot observed at %s from the event, stamped with its observation clock", (_l, offset) => {
    const observedAt = EVENT_TS + offset;
    const row = parseOne(context(null, [{ snapshotDate: Math.floor(observedAt / 86400) * 86400, price: 1.0002, observedAt }]));
    expect(row).toMatchObject({ price_used: 1.0002, price_source: "supply-history-daily", price_timestamp: observedAt });
    expect(row.amount_usd).toBeCloseTo(1000.2, 1);
  });

  it.each([["-24h-1s", -86_401], ["+24h+1s", 86_401]])("rejects a snapshot observed at %s from the event", (_l, offset) => {
    const observedAt = EVENT_TS + offset;
    expect(parseOne(context(null, [{ snapshotDate: Math.floor(observedAt / 86400) * 86400, price: 1.0002, observedAt }])).amount_usd).toBeNull();
  });

  it("never treats the snapshot's day label as its observation time", () => {
    const stale = { snapshotDate: EVENT_DAY, price: 1.0002, observedAt: EVENT_TS - 106 * 3600 };
    expect(parseOne(context(null, [stale])).amount_usd).toBeNull();
    expect(parseOne(context({}, [stale]))).toMatchObject({ price_used: 0.9998, price_source: "price-cache-event-window" });
  });

  it("picks the in-window snapshot observed closest to the event and skips an implausible one", () => {
    const history = [
      { snapshotDate: EVENT_DAY - 86_400, price: 1.0001, observedAt: EVENT_TS - 80_000 },
      { snapshotDate: EVENT_DAY, price: 1.4, observedAt: EVENT_TS - 100 },
      { snapshotDate: EVENT_DAY + 86_400, price: 1.0003, observedAt: EVENT_TS + 7_000 },
    ];
    expect(parseOne(context(null, history))).toMatchObject({ price_used: 1.0003, price_timestamp: EVENT_TS + 7_000, price_source: "supply-history-daily" });
  });

  it("chooses the observation closest to the event across snapshot and cache, keeping the snapshot on a tie", () => {
    const snapshot = { snapshotDate: EVENT_DAY, price: 1.0002, observedAt: EVENT_TS - 22 * 3600 };
    expect(parseOne(context({ observedAt: EVENT_TS - 300 }, [snapshot]))).toMatchObject({ price_used: 0.9998, price_timestamp: EVENT_TS - 300, price_source: "price-cache-event-window" });
    expect(parseOne(context({ observedAt: EVENT_TS + 23 * 3600 }, [snapshot]))).toMatchObject({ price_used: 1.0002, price_source: "supply-history-daily" });
    expect(parseOne(context({ observedAt: EVENT_TS + 22 * 3600 }, [snapshot]))).toMatchObject({ price_source: "supply-history-daily" });
  });
});

describe("reviewed supply-destruction admission", () => {
  async function classify(fixture: ReviewedBurnFixture, actualBurn: boolean,
    mutate?: (context: AlchemyTransactionContextBatch) => void) {
    const context = fixture.context(actualBurn);
    mutate?.(context);
    vi.mocked(getAlchemyTransactionContextBatchMany).mockResolvedValueOnce(new Map([[fixture.log.transactionHash, context]]));
    const { rows } = parseMintBurnLogs(fixture.config, fixture.eventDef, [fixture.log], fixture.timestamps, fixture.priceContext);
    expect(rows[0].burn_type).toBe("review_required");
    const result = await classifyBridgeBurnRows(rows, fixture.config, [mintBurnAlchemyEndpoint("https://rpc.example")],
      { count: 0, limit: 20 }, new Map(), undefined,
      { blockHashesByTx: new Map([[fixture.log.transactionHash, fixture.log.blockHash]]) });
    return { row: rows[0], result };
  }

  for (const entry of reviewedFalseBurnEntries) {
    it(`${entry.chainId}/${entry.stablecoinId} retains ordinary zero transfers but counts its proven source burn`, async () => {
      const fixture = reviewedBurnFixture(entry.stablecoinId);
      expect(fixture.source.source).toBeTruthy();
      const ordinary = await classify(fixture, false);
      expect(ordinary.row).toMatchObject({ burn_type: "review_required", burn_review_reason: "unproven-supply-destruction",
        amount: 20_000, flow_type: "standard" });
      expect(ordinary.result).toMatchObject({ effectiveBurns: 0, reviewBurns: 1, deferredTxHashes: [] });
      const actual = await classify(fixture, true);
      expect(actual.row).toMatchObject({ burn_type: "effective_burn", burn_review_reason: "reviewed-supply-destruction",
        amount: 20_000, flow_type: "standard" });
      expect(actual.result).toMatchObject({ effectiveBurns: 1, reviewBurns: 0 });
    });
  }

  it.each(["router", "amount", "owner", "failed", "wrong-block", "duplicate-index", "truncated", "extra-burn"])(
    "refuses DAI selector-only or mismatched %s context", async (kind) => {
      const fixture = reviewedBurnFixture("dai-makerdao");
      const { row } = await classify(fixture, true, (context) => {
        if (kind === "router") context.tx!.to = context.receipt!.to = "0x2222222222222222222222222222222222222222";
        if (kind === "amount") context.tx!.input = `0x9dc29fac${context.tx!.input.slice(10, 74)}${abiWord(1n).slice(2)}`;
        if (kind === "owner") context.tx!.input = `0x9dc29fac${abiWord(1n).slice(2)}${context.tx!.input.slice(74)}`;
        if (kind === "failed") context.receipt!.status = "0x0";
        if (kind === "wrong-block") context.receipt!.blockHash = abiWord(99n);
        if (kind === "duplicate-index") context.receipt!.logs.push({ ...fixture.log });
        if (kind === "truncated") context.tx!.input = "0x9dc29fac";
        if (kind === "extra-burn") context.receipt!.logs.push({ ...fixture.log, logIndex: "0x2" });
      });
      expect(row.burn_type).toBe("review_required");
    },
  );

  it.each(["emitter", "amount", "owner", "collateral-not-shares", "unpaired-transfer"])(
    "requires exact custom-event %s evidence, not a transaction-wide fingerprint", async (kind) => {
      const fixture = reviewedBurnFixture("pusd-plume");
      const { row } = await classify(fixture, true, (context) => {
        const proof = context.receipt!.logs[1];
        if (kind === "emitter") proof.address = "0x2222222222222222222222222222222222222222";
        if (kind === "amount") proof.data = `0x${abiWord(999n).slice(2)}${abiWord(1n).slice(2)}`;
        if (kind === "owner") proof.topics = [...proof.topics.slice(0, 3), abiWord(1n)];
        if (kind === "collateral-not-shares") proof.data = `0x${fixture.log.data.slice(2)}${abiWord(999n).slice(2)}`;
        if (kind === "unpaired-transfer") context.receipt!.logs.push({ ...fixture.log, logIndex: "0x2" });
      });
      expect(row.burn_type).toBe("review_required");
    },
  );

  async function classifyMany(f: ReviewedBurnFixture, logs: AlchemyLogEntry[], ctx: AlchemyTransactionContextBatch) {
    vi.mocked(getAlchemyTransactionContextBatchMany).mockResolvedValueOnce(new Map([[f.log.transactionHash, ctx]]));
    const { rows } = parseMintBurnLogs(f.config, f.eventDef, logs, f.timestamps, f.priceContext);
    const res = await classifyBridgeBurnRows(rows, f.config, [mintBurnAlchemyEndpoint("https://rpc.example")], { count: 0, limit: 20 }, new Map());
    return { rows, res };
  }

  it("admits repeated same-tuple internal Agora batch burns only with one proof per Transfer", async () => {
    const f = reviewedBurnFixture("ausd-agora"), ctx = f.context(true), b2 = { ...f.log, logIndex: "0x2" };
    ctx.receipt!.logs.push(b2, { ...f.proofLog!, logIndex: "0x3" });
    const { rows, res } = await classifyMany(f, [f.log, b2], ctx);
    expect(res).toMatchObject({ effectiveBurns: 2, reviewBurns: 0 });
    expect(rows.map((r) => r.burn_type)).toEqual(["effective_burn", "effective_burn"]);
  });

  it("admits adjacent DAI DaiJoin LogNote burns and rejects non-adjacent, gapped, 1-wei or non-canonical logs", async () => {
    const f = reviewedBurnFixture("dai-makerdao"), sig = "0x3b4da69f" + "0".repeat(56), t1 = f.log.topics[1];
    const note = (logIndex: string, dataWord = f.log.data) => ({ ...f.log, address: "0x9759a6ac90977b93b58547b4a71c78317f391a28",
      logIndex, topics: [sig, t1, t1, dataWord], data: `0x${"00".repeat(288)}` });
    const [b0, b1, b2] = ["0x0", "0x1", "0x3"].map((logIndex) => ({ ...f.log, logIndex })), ctx = f.context(false);
    ctx.tx!.to = ctx.receipt!.to = "0x2222222222222222222222222222222222222222";
    ctx.receipt!.logs = [b0, b1, note("0x2"), b2, note("0x4")];
    const { rows, res } = await classifyMany(f, [b0, b1, b2], ctx);
    expect(res).toMatchObject({ effectiveBurns: 2, reviewBurns: 1 });
    expect(rows.map((r) => [r.burn_type, r.burn_review_reason])).toEqual([
      ["review_required", "unproven-supply-destruction"],
      ["effective_burn", "reviewed-supply-destruction"], ["effective_burn", "reviewed-supply-destruction"],
    ]);
    // Gapped logIndex (#4 -> #6, missing #5) must NOT certify #4.
    expect((await classify(f, false, (c) => { c.receipt!.logs = [{ ...f.log, logIndex: "0x0" }, note("0x2")]; })).row.burn_type).toBe("review_required");
    // 1-wei mismatch where JS Number rounds identically must NOT certify.
    const big = 100_000_000_000_000_000_000_000n, bigHex = abiWord(big), bigPlusOne = abiWord(big + 1n);
    const bigBurn = { ...f.log, data: bigHex }, bigCtx = f.context(false);
    bigCtx.tx!.to = bigCtx.receipt!.to = "0x2222222222222222222222222222222222222222";
    bigCtx.receipt!.logs = [{ ...bigBurn, data: bigPlusOne }, note("0x1", bigPlusOne)];
    expect((await classifyMany(f, [bigBurn], bigCtx)).rows[0]!.burn_type).toBe("review_required");
    // Non-canonical receipt (missing status) must record a supplyProofContextShortfall.
    const nonCanon = f.context(false);
    nonCanon.receipt!.status = undefined as unknown as string;
    expect((await classifyMany(f, [f.log], nonCanon)).res.supplyProofContextShortfalls).toBe(1);
    for (const patch of [{ address: f.log.address }, { topics: [abiWord(1n), t1, t1, f.log.data] },
      { topics: [sig, abiWord(2n), t1, f.log.data] }, { topics: [sig, t1, t1, abiWord(1n)] }, { data: `0x${"00".repeat(32)}` }]) {
      expect((await classify(f, false, (c) => { c.receipt!.logs = [f.log, { ...note("0x1"), ...patch }]; })).row.burn_type).toBe("review_required");
    }
  });

  it("keeps unavailable receipt context as a non-counted observation, not a dropped event", async () => {
    const fixture = reviewedBurnFixture("eurs-stasis");
    vi.mocked(getAlchemyTransactionContextBatchMany).mockResolvedValueOnce(new Map());
    const { rows } = parseMintBurnLogs(fixture.config, fixture.eventDef, [fixture.log], fixture.timestamps, fixture.priceContext);
    expect(await classifyBridgeBurnRows(rows, fixture.config, [mintBurnAlchemyEndpoint("https://rpc.example")],
      { count: 0, limit: 20 }, new Map())).toMatchObject({ effectiveBurns: 0, reviewBurns: 1, deferredTxHashes: [] });
    expect(rows[0].burn_review_reason).toBe("supply-proof-context-unavailable");
  });
});
