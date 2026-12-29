import { describe, expect, it } from "vitest";
import { encodeAbiParameters, keccak256, toBytes } from "viem/utils";
import {
  ACTIVE_STABLECOINS,
  TRACKED_META_BY_ID,
  TRACKED_STABLECOINS,
} from "@shared/lib/stablecoins/registry";
import { resolveBlacklistStatuses } from "@shared/lib/report-card-blacklist-matchers";
import { BLACKLIST_STABLECOINS } from "@shared/types/blacklist";
import {
  BLACKLIST_CONTRACT_SPECS,
  BLACKLIST_TRACKED_STABLECOIN_ID_LIST,
  BLACKLIST_TRACKED_STABLECOIN_IDS as UPSTREAM_BLACKLIST_TRACKED_STABLECOIN_IDS,
  getBlacklistLedgerStablecoinById,
  getBlacklistStablecoinById,
  getBlacklistStablecoinIdBySymbol,
  hasBlacklistLedgerHistoryById,
  isBlacklistTrackedStablecoinId,
} from "@shared/lib/blacklist-contract-specs";
import {
  buildBlacklistCoverageManifest,
  getDeferredBlacklistCoverage,
  getSupportedBlacklistChainIds,
} from "../blacklist-coverage-manifest";
import {
  BLACKLIST_TRACKED_STABLECOIN_IDS,
  CONTRACT_CONFIGS,
  ETHENA_FULL_RESTRICTED_STAKER_ROLE,
  getBlacklistConfigsForSymbolAndChain,
  getBlacklistEventBySignature,
  getBlacklistEventByTopic,
  getBlacklistTopicHashes,
  getBlacklistTopicQueries,
} from "../blacklist-contracts";
import { parseEvmLogsWithCoverage } from "../blacklist/evm-log-parser";
import { shouldPreferRpcLogScan } from "../blacklist/shared";

const trackedBlacklistStatuses = resolveBlacklistStatuses(TRACKED_STABLECOINS);

describe("blacklist-contracts shared metadata alignment", () => {
  it("aligns declarative tracked IDs, direct-freezable flags, shared metadata contracts, topic lookups, and canonical ABI hashes", () => {
    const resolvedIds = [...BLACKLIST_TRACKED_STABLECOIN_IDS].sort();
    expect([CONTRACT_CONFIGS.length, [...UPSTREAM_BLACKLIST_TRACKED_STABLECOIN_IDS].sort(), [...BLACKLIST_TRACKED_STABLECOIN_ID_LIST].sort(), new Set(BLACKLIST_TRACKED_STABLECOIN_ID_LIST).size])
      .toEqual([BLACKLIST_CONTRACT_SPECS.length, resolvedIds, resolvedIds, BLACKLIST_TRACKED_STABLECOIN_ID_LIST.length]);
    expect([...new Set(CONTRACT_CONFIGS.map((c) => c.stablecoinId))].filter((id) => trackedBlacklistStatuses.get(id) !== true)).toEqual([]);
    for (const c of CONTRACT_CONFIGS) {
      const m = TRACKED_META_BY_ID.get(c.stablecoinId);
      expect(m, `missing tracked metadata for ${c.stablecoinId}`).toBeDefined();
      expect([...(m?.contracts ?? []), ...(m?.tradedContracts ?? [])].find((d) => d.chain === c.chain.chainId && d.address.toLowerCase() === c.contractAddress.toLowerCase() && d.decimals === c.decimals),
        `expected ${c.stablecoinId} ${c.chain.chainId} in shared metadata`).toBeDefined();
      const hashes = getBlacklistTopicHashes(c);
      expect(new Set(hashes).size).toBe(hashes.length);
      for (const e of c.events) expect(e.topicHash, `${c.configKey}: ${e.signature}`).toBe(keccak256(toBytes(e.signature)));
    }
    const ethUsdt = CONTRACT_CONFIGS.find((c) => c.stablecoinId === "usdt-tether" && c.chain.chainId === "ethereum")!;
    expect(getBlacklistEventByTopic(ethUsdt, "0x61e6e66b0d6339b2980aecc6ccc0039736791f0ccde9ed512e789a7fbdd698c6")).toMatchObject({ eventType: "destroy", hasAmount: true });
    expect(getBlacklistEventBySignature(ethUsdt, "AddedBlackList")?.eventType).toBe("blacklist");
  });

  const makeIndexedLogs = (
    contractAddress: string,
    address: string,
    signatures: readonly string[],
    meta: { blockNumber: string; transactionHash: string; timeStamp: string },
    dataFor = (_index: number) => "0x",
  ) => signatures.map((signature, index) => ({
    address: contractAddress,
    topics: [keccak256(toBytes(signature)), `0x${address.slice(2).padStart(64, "0")}`],
    data: dataFor(index),
    logIndex: `0x${index.toString(16)}`,
    ...meta,
  }));

  it.each([
    ["GDLR", 25_530_163], ["SDLR", 25_530_195], ["STT", 25_521_339],
  ] as const)("requires indexed %s accounts", (symbol, start) => {
    const [config] = getBlacklistConfigsForSymbolAndChain(symbol, "ethereum");
    expect(config.bootstrapWindows).toEqual([[start, 26_614_878]]);
    const stt = symbol === "STT";
    const signatures = [
      stt ? "AddressBlocklisted(address,string)" : "AddressBlocklisted(address)", "AddressUnblocklisted(address)",
    ];
    expect(config.events.map((e) => e.signature)).toEqual(signatures);
    const address = `0x${"1".repeat(40)}`;
    const logs = makeIndexedLogs(config.contractAddress, address, signatures, {
      blockNumber: "0x1962000", transactionHash: `0x${"2".repeat(64)}`, timeStamp: "0x69300000",
    }, (i) => stt && i === 0 ? encodeAbiParameters([{ type: "string" }], ["reason"]) : "0x");
    expect(parseEvmLogsWithCoverage(config, logs).rows.map((r) => [r.event_type, r.address, r.amount_native]))
      .toEqual([["blacklist", address, null], ["unblacklist", address, null]]);
    for (const log of logs) log.topics.pop();
    expect(parseEvmLogsWithCoverage(config, logs).failures.map((f) => f.reason)).toEqual(["invalid-address", "invalid-address"]);
  });

  it("decodes current and historical PAXG freeze events without duplicating wipe coverage", () => {
    const config = CONTRACT_CONFIGS.find((entry) => entry.stablecoinId === "paxg-paxos")!;
    const signatures = ["AddressFrozen(address)", "AddressUnfrozen(address)", "FreezeAddress(address)", "UnfreezeAddress(address)", "FrozenAddressWiped(address)"];
    expect(config.events.map((event) => event.signature).sort()).toEqual([...signatures].sort());
    const address = "0x8a82042fbf41f2cfbb05af8dbaea048adb900637";
    const parsed = parseEvmLogsWithCoverage(config, makeIndexedLogs(config.contractAddress, address, signatures, {
      blockNumber: "0x81938d", transactionHash: "0x78b7566124bb681f854084c2eee7491c739d043015f8d4af2d3417d5c3891f82", timeStamp: "0x5d716129",
    }));
    expect([parsed.failures, parsed.coverageCeiling]).toEqual([[], null]);
    expect(parsed.rows.map((r) => [r.address, r.event_type, r.amount_native])).toEqual([
      [address, "blacklist", null], [address, "unblacklist", null], [address, "blacklist", null], [address, "unblacklist", null], [address, "destroy", null],
    ]);
  });

  it("uses Avalanche USDT's indexed family for freeze, unfreeze, and emitted destroy amounts", () => {
    const config = getBlacklistConfigsForSymbolAndChain("USDT", "avalanche")[0]!;
    const signatures = ["BlockPlaced(address)", "BlockReleased(address)", "DestroyedBlockedFunds(address,uint256)"];
    expect(config.startBlock).toBe(4_663_628);
    expect(config.events.map((event) => event.signature)).toEqual(signatures);
    const address = "0xa8ba80e21271742f94bbc2e9937b9b94b6aed1b4";
    const parsed = parseEvmLogsWithCoverage(config, makeIndexedLogs(
      config.contractAddress, address, signatures,
      { blockNumber: "0x1311a04", transactionHash: "0xfe35ceaf6b8a4f3a29dd7a167f8c73b8cc8657deacb3e8dca931d23e86cda464", timeStamp: "0x6326e69b" },
      (i) => (i === 2 ? `0x${(12_500_000).toString(16).padStart(64, "0")}` : "0x"),
    ));
    expect([parsed.failures, parsed.coverageCeiling]).toEqual([[], null]);
    expect(parsed.rows.map((r) => [r.address, r.event_type, r.amount_native])).toEqual([
      [address, "blacklist", null], [address, "unblacklist", null], [address, "destroy", 12.5],
    ]);
  });

  it("does not scan Binance-Peg or legacy Optimism USDT as blacklist emitters", () => {
    expect(getBlacklistConfigsForSymbolAndChain("USDT", "bsc")).toEqual([]);
    const optimism = getBlacklistConfigsForSymbolAndChain("USDT", "optimism");
    expect(optimism).toHaveLength(1);
    expect(optimism[0].contractAddress.toLowerCase()).toBe("0x01bff41798a0bcf287b996046ca68b395dbc1071");
    expect(optimism[0].startBlock).toBe(133_193_269);
    expect(optimism[0].events.map((event) => event.signature)).toEqual([
      "BlockPlaced(address)", "BlockReleased(address)", "DestroyedBlockedFunds(address,uint256)",
    ]);
    const manifest = buildBlacklistCoverageManifest(ACTIVE_STABLECOINS, CONTRACT_CONFIGS);
    expect(manifest.some((e) => e.stablecoinId === "usdt-tether" && e.chainId === "bsc" && e.status === "tracked")).toBe(false);
    expect(manifest.some((e) => e.contractAddress?.toLowerCase() === "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58" && e.status === "tracked")).toBe(false);
    expect(manifest).toContainEqual(expect.objectContaining({ stablecoinId: "usdt-tether", chainId: "optimism", status: "waived", contractAddress: "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58" }));
  });

  it("keeps the coverage manifest aligned with configs, deferred rows, A7A5 Tron, and enum support", () => {
    const manifest = buildBlacklistCoverageManifest(ACTIVE_STABLECOINS, CONTRACT_CONFIGS);
    const trackedKeys = new Set(manifest.filter((e) => e.status === "tracked").map((e) => `${e.chainId}-${e.contractAddress?.toLowerCase()}`));
    for (const c of CONTRACT_CONFIGS) expect(trackedKeys.has(`${c.chain.chainId}-${c.contractAddress.toLowerCase()}`), `missing ${c.configKey}`).toBe(true);
    const deferred = getDeferredBlacklistCoverage(), deferredEntries = manifest.filter((e) => e.status === "deferred");
    expect([deferred.length, deferredEntries.length]).toEqual([21, 21]);
    const wave1 = deferredEntries.filter((e) => e.stablecoinId === "usdf-falcon" || e.stablecoinId === "usdgo-osl");
    expect([wave1.map((e) => `${e.stablecoinId}:${e.chainId}`), wave1.every((e) => e.reviewedAt === "2026-11-26" && e.reviewer === "FreezeWatch Wave-1 Ethereum pilot review")])
      .toEqual([["usdf-falcon:xdc", "usdf-falcon:solana", "usdgo-osl:solana", "usdgo-osl:morph-l2"], true]);
    const a7a5Tron = CONTRACT_CONFIGS.find((c) => c.stablecoinId === "a7a5-old-vector" && c.chain.chainId === "tron");
    expect(a7a5Tron?.contractAddress).toBe("TLeVfrdym8RoJreJ23dAGyfJDygRtiWKBZ");
    expect(a7a5Tron?.events.find((e) => e.eventType === "destroy")).toMatchObject({ addressDataIndex: 0, amountDataIndex: 1, tronResultKey: "user" });
    const tusdTron = CONTRACT_CONFIGS.find((c) => c.stablecoinId === "tusd-trueusd" && c.chain.chainId === "tron");
    expect(tusdTron).toMatchObject({ tronRpcBootstrap: true, startBlock: 28_700_000 });
    expect(tusdTron?.events.find((e) => e.eventType === "blacklist")).toMatchObject({ eventTypeFromDataBoolIndex: 0, tronResultKey: "account", tronBoolKey: "isBlacklisted" });
    expect(CONTRACT_CONFIGS.find((c) => c.stablecoinId === "u-united-stables" && c.chain.chainId === "tron")).toMatchObject({ tronRpcBootstrap: true, startBlock: 80_500_000 });
    expect(CONTRACT_CONFIGS.find((c) => c.stablecoinId === "copm-minteo" && c.chain.chainId === "celo")?.events.find((e) => e.eventType === "destroy"))
      .toMatchObject({ signature: "BurnedFrozen(address,uint256)", addressTopicIndex: 1, amountDataIndex: 0, hasAmount: true });
    const trackedSymbols = new Set(CONTRACT_CONFIGS.map((c) => c.stablecoin)), deferredSymbols = new Set(deferred.map((e) => e.symbol));
    expect(BLACKLIST_STABLECOINS.filter((s) => !trackedSymbols.has(s) && !deferredSymbols.has(s))).toEqual([]);
  });

  it("represents every active direct-Yes coin and supported-chain deployment in the coverage manifest", () => {
    const resolved = resolveBlacklistStatuses(ACTIVE_STABLECOINS);
    const chains = getSupportedBlacklistChainIds(CONTRACT_CONFIGS);
    const manifest = buildBlacklistCoverageManifest(ACTIVE_STABLECOINS, CONTRACT_CONFIGS);
    const ids = new Set(manifest.map((e) => e.stablecoinId));
    const directYes = ACTIVE_STABLECOINS.filter((m) => resolved.get(m.id) === true);
    expect(directYes.map((m) => m.id).filter((id) => !ids.has(id))).toEqual([]);
    const missingDeployments = directYes.flatMap((m) => (m.contracts ?? [])
      .filter((c) => chains.has(c.chain) && !manifest.some((e) => e.stablecoinId === m.id && e.chainId === c.chain && (e.contractAddress == null || e.contractAddress.toLowerCase() === c.address.toLowerCase())))
      .map((c) => `${m.id}:${c.chain}:${c.address}`));
    expect(missingDeployments).toEqual([]);
    expect(manifest.filter((e) => e.status === "waived").length).toBeGreaterThanOrEqual(8);
    for (const e of manifest.filter((x) => x.status === "waived" || x.status === "deferred")) {
      if (e.contractAddress?.startsWith("0x")) expect(e.contractAddress).toMatch(/^0x[0-9a-f]{40}$/i);
      const m = TRACKED_META_BY_ID.get(e.stablecoinId);
      const hits = [...(m?.contracts ?? []), ...(m?.tradedContracts ?? [])].filter((c) => c.chain === e.chainId && (!e.contractAddress || c.address.toLowerCase() === e.contractAddress.toLowerCase()));
      expect(hits, `${e.status}:${e.stablecoinId}:${e.chainId}`).toHaveLength(1);
    }
    const overlaps = TRACKED_STABLECOINS.flatMap((m) => (m.contracts ?? []).filter((c) => manifest.filter((e) => e.stablecoinId === m.id && e.chainId === c.chain && (!e.contractAddress || e.contractAddress.toLowerCase() === c.address.toLowerCase())).length > 1).map((c) => `${m.id}:${c.chain}:${c.address}`));
    expect(overlaps).toEqual([]);
    expect(manifest).toContainEqual(expect.objectContaining({ stablecoinId: "usdc-circle", chainId: "gnosis", status: "waived", contractAddress: "0xddafbb505ad214d7b80b1f830fccc89b60fb7a83" }));
    expect(manifest).toContainEqual(expect.objectContaining({ stablecoinId: "tusd-trueusd", chainId: "bsc", status: "deferred", contractAddress: "0x40af3827f39d0eacbf4a168f8d4ee67c121d11c9" }));
    expect(manifest).toContainEqual(expect.objectContaining({ stablecoinId: "ausd-agora", chainId: "ethereum", status: "tracked" }));
    expect(manifest).toContainEqual(expect.objectContaining({ stablecoinId: "usdf-falcon", chainId: "bsc", status: "waived" }));
    expect(manifest).toContainEqual(expect.objectContaining({ stablecoinId: "buidl-blackrock", chainId: "ethereum", contractAddress: "0x6a9da2d710bb9b700acde7cb81f10f1ff8c89041", status: "out-of-scope" }));
  });

  it("separates live-tracked vs retired-archive FreezeWatch helpers without ticker collisions", () => {
    const ids = ["usdf-falcon", "usdgo-osl", "usda-avalon", "aeur-anchored-coins", "usdf-astherus", "usdf-flipcash", "usda-anzens"];
    expect(ids.map(getBlacklistStablecoinById)).toEqual(["USDF", "USDGO", null, null, null, null, null]);
    expect(ids.map(isBlacklistTrackedStablecoinId)).toEqual([true, true, false, false, false, false, false]);
    expect(ids.map(getBlacklistLedgerStablecoinById)).toEqual(["USDF", "USDGO", "USDA", "AEUR", null, null, null]);
    expect(ids.map(hasBlacklistLedgerHistoryById)).toEqual([true, true, true, true, false, false, false]);
    expect(["USDF", "USDGO", "USDA", "AEUR", "UNKNOWN"].map(getBlacklistStablecoinIdBySymbol)).toEqual([
      "usdf-falcon", "usdgo-osl", "usda-avalon", "aeur-anchored-coins", null,
    ]);
  });

  // Tracker curation is a reviewed per-deployment decision with no sound
  // metadata derivation; dropping a listed config would under-report coverage.
  it("includes first-wave, follow-up, and Wave-1 pilot coverage configs", () => {
    const pairs = CONTRACT_CONFIGS.map((c) => `${c.stablecoinId}:${c.chain.chainId}`);
    expect(pairs).toEqual(expect.arrayContaining([
      "usdg-paxos:ethereum", "rlusd-ripple:ethereum",
      "u-united-stables:ethereum", "u-united-stables:bsc",
      "usdtb-ethena:ethereum", "a7a5-old-vector:ethereum",
      "fdusd-first-digital:ethereum", "fdusd-first-digital:bsc", "fdusd-first-digital:arbitrum",
      "brz-transfero:ethereum", "brz-transfero:gnosis",
      "ausd-agora:arbitrum", "ausd-agora:base",
      "euri-banking-circle:ethereum", "euri-banking-circle:bsc",
      "usdq-quantoz:ethereum", "usdo-openeden:ethereum", "usdo-openeden:base",
      "usdx-hex-trust:ethereum", "aid-gaib:ethereum",
      "tgbp-tokenised:ethereum", "tgbp-tokenised:avalanche",
      "eurc-circle:ethereum", "buidl-blackrock:ethereum",
      "usdf-falcon:ethereum", "usdgo-osl:ethereum", "usd0-usual:ethereum", "susde-ethena:ethereum",
    ]));
    const byId = (id: string) => CONTRACT_CONFIGS.find((c) => c.stablecoinId === id)!;
    expect(byId("usdf-falcon")).toMatchObject({
      stablecoin: "USDF", startBlock: 21_818_184, decimals: 18,
      events: [{ signature: "AddressRestrictionSet(address,bool)", addressTopicIndex: 1, eventTypeFromDataBoolIndex: 0, hasAmount: false }],
    });
    expect(byId("usdgo-osl")).toMatchObject({ stablecoin: "USDGO", startBlock: 26_000_413, decimals: 6, events: byId("usdtb-ethena").events });
    const usd0 = byId("usd0-usual");
    expect(usd0).toMatchObject({ stablecoin: "USD0", startBlock: 19_932_960, decimals: 18, events: [
      { signature: "Blacklist(address)", eventType: "blacklist", addressDataIndex: 0, hasAmount: false },
      { signature: "UnBlacklist(address)", eventType: "unblacklist", addressDataIndex: 0, hasAmount: false },
    ] });
    expect(usd0.bootstrapWindows!.flat()).toEqual([19_932_960, 24_641_011, 24_641_012, 24_641_525, 24_641_526,
      24_642_026, 24_642_027, 24_642_775, 24_642_776, 26_499_592]);
    expect(getDeferredBlacklistCoverage().filter((e) => e.symbol === "USD0").map((e) => e.chainId)).toEqual(["arbitrum", "base", "bsc"]);
    const susde = byId("susde-ethena");
    expect(ETHENA_FULL_RESTRICTED_STAKER_ROLE).toBe(keccak256(toBytes("FULL_RESTRICTED_STAKER_ROLE")));
    expect(susde).toMatchObject({ stablecoin: "SUSDE", startBlock: 18_571_359, decimals: 18, events: [
      { signature: "RoleGranted(bytes32,address,address)", eventType: "blacklist", addressTopicIndex: 2, hasAmount: false, indexedTopicFilter: { index: 1, value: ETHENA_FULL_RESTRICTED_STAKER_ROLE } },
      { signature: "RoleRevoked(bytes32,address,address)", eventType: "unblacklist", addressTopicIndex: 2, hasAmount: false, indexedTopicFilter: { index: 1, value: ETHENA_FULL_RESTRICTED_STAKER_ROLE } },
    ] });
    expect(susde.bootstrapWindows!.flat()).toEqual([18_571_359, 25_000_000, 25_000_001, 26_575_296]);
    expect(getBlacklistTopicQueries(susde)).toEqual(susde.events.map((e) => ({ topicHash: e.topicHash, indexedTopic: e.indexedTopicFilter })));
    expect(getBlacklistEventByTopic(susde, susde.events[0]!.topicHash, [susde.events[0]!.topicHash, ETHENA_FULL_RESTRICTED_STAKER_ROLE])?.eventType).toBe("blacklist");
    expect(getBlacklistEventByTopic(susde, susde.events[0]!.topicHash, [susde.events[0]!.topicHash, `0x${"0".repeat(64)}`])).toBeUndefined();
    expect(getBlacklistEventByTopic(susde, susde.events[0]!.topicHash)).toBeUndefined();
    expect(getDeferredBlacklistCoverage().filter((e) => e.symbol === "SUSDE").map((e) => e.chainId)).toEqual(["arbitrum", "avalanche", "base", "bsc", "optimism"]);
  });

  it("resolves first-wave topics, Arbitrum startBlocks, USDP, topic lookups, and RPC bootstrap blocks", () => {
    const byId = (id: string, chain?: string) => CONTRACT_CONFIGS.find((c) => c.stablecoinId === id && (!chain || c.chain.chainId === chain))!;
    expect(getBlacklistEventByTopic(byId("usdtb-ethena"), "0x5444f9841c04ce78987f28701fa07fc4c112840c1c8439e8f52bda50c3788a87")).toMatchObject({ eventType: "blacklist", addressArrayData: true });
    expect(getBlacklistEventByTopic(byId("a7a5-old-vector"), "0x8e6c9e5ceff66044a0b27759779a9be2e7c99655252b235ff3f754efb6b8a616")?.eventType).toBe("unblacklist");
    expect(getBlacklistEventBySignature(byId("rlusd-ripple"), "AccountPaused")?.eventType).toBe("blacklist");

    expect([byId("fdusd-first-digital", "arbitrum").startBlock, byId("ausd-agora", "arbitrum").startBlock, byId("buidl-blackrock", "arbitrum").startBlock]).toEqual([336_278_229, 342_153_906, 270_969_308]);
    expect(CONTRACT_CONFIGS.filter((c) => shouldPreferRpcLogScan(c.chain.chainId) && (!Number.isFinite(c.startBlock) || (c.startBlock ?? 0) <= 0))).toEqual([]);

    const usdp = byId("usdp-paxos", "ethereum");
    expect(usdp.stablecoin).toBe("USDP");
    expect(usdp.events).toEqual(byId("pyusd-paypal", "ethereum").events);

    expect([getBlacklistEventByTopic(CONTRACT_CONFIGS[0], "0xdeadbeef"), getBlacklistEventByTopic(CONTRACT_CONFIGS[0], null), getBlacklistEventByTopic(CONTRACT_CONFIGS[0], undefined)]).toEqual([undefined, undefined, undefined]);
    expect(getBlacklistEventByTopic(byId("usdc-circle", "ethereum"), "0xFFA4E6181777692565CF28528FC88FD1516EA86B56DA075235FA575AF6A4B855")?.eventType).toBe("blacklist");
    expect(getBlacklistConfigsForSymbolAndChain("USDC", "nowhere")).toEqual([]);
  });
});

describe("Dual-index freeze family split", () => {
  it("limits destroy events to USD1 and FDUSD's V3 chains", () => {
    const destroys = (coin: string) => CONTRACT_CONFIGS.filter((c) => c.stablecoin === coin)
      .map((c) => [c.chain.chainId, c.events.slice(2).map((e) => e.signature)]);
    const recovered = ["FrozenFundsRecovered(address,address,uint256)"];
    expect(destroys("FDUSD")).toEqual([["ethereum", recovered], ["bsc", recovered], ["arbitrum", []]]);
    // The caller is topics[1]; the frozen account that loses the tokens is topics[2].
    expect(CONTRACT_CONFIGS.find((c) => c.stablecoin === "FDUSD")!.events[2])
      .toMatchObject({ eventType: "destroy", addressTopicIndex: 2, amountDataIndex: 0 });
    expect(destroys("EURI")).toEqual([["ethereum", []], ["bsc", []]]);
    expect(destroys("U")).toEqual([["ethereum", []], ["bsc", []], ["tron", []], ["robinhood", []]]);
    const usd1 = CONTRACT_CONFIGS.filter((c) => c.stablecoin === "USD1");
    expect(usd1.length).toBeGreaterThan(0);
    for (const cfg of usd1) {
      expect(cfg.events).toHaveLength(4);
      expect(cfg.events.some((e) => e.signature.startsWith("FrozenAccountDrained"))).toBe(true);
    }
  });
});
