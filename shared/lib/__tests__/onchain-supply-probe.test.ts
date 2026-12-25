import { describe, expect, it } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { HYPEREVM_HISTORY_RPC_URL, supportsEvmRpcBlockSelectors } from "@shared/lib/evm-rpc-capabilities";
import { resolveChainId } from "../../types/chain-identity";
import {
  CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS,
  CURATED_AGGREGATE_ESCROW_RESIDUALS,
  CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS,
  getOnchainSupplyHoldReason,
  getStrictCanonicalNativePegBucket,
  hasReconciledStrictNativeSupplyPacket,
  hasRuntimeOnchainSupplyPath,
  isKinesisWrapperSupplyId,
  isPinnedNativeSharesWorkflow,
  isZephyrScannerSupplyId,
  onchainSupplyProbeFamily,
  prefersOnChainSupplyMcap,
  prefersReviewedNativeFiatSupply,
  REVIEWED_ONCHAIN_SUPPLY_PLANS,
  requiresOnchainSupplyStateClock,
  selectCuratedAggregateOnchainSupplyProbeContracts,
  selectSingleOnchainSupplyProbeContract,
  supportsOnchainSupplyProbe,
} from "@shared/lib/onchain-supply-probe";

function makeMeta(contracts: StablecoinMeta["contracts"], id = "test-stablecoin"): StablecoinMeta {
  return { id, name: "Test Stablecoin", symbol: "TEST", detailProvider: "coingecko", contracts,
    flags: { pegCurrency: "USD", backing: "rwa-backed", governance: "centralized", yieldBearing: false, rwa: false, navToken: false } } as StablecoinMeta;
}
const EVM_ONE = "0x0000000000000000000000000000000000000001";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const probe = (chain: string, address: string, decimals = 6) => supportsOnchainSupplyProbe({ chain, address, decimals });

describe("supportsOnchainSupplyProbe", () => {
  it("accepts strict EVM addresses and Solana addresses", () => {
    expect([probe("ethereum", EVM_ONE), probe("solana", SOL_MINT)]).toEqual([true, true]);
  });

  it("rejects malformed EVM, Tron, Stellar, and unknown-chain contracts", () => {
    expect([probe("ethereum", "0xnot-an-address"), probe("tron", "0xTY7copxkSQZBym6eTGMEdrqPHaNNsmjxKe"), probe("stellar", "TEST.STELLAR", 7),
      probe("unknown", EVM_ONE, 18), probe("xpr", "XMD.Token"), probe("cardano", "a".repeat(56))]).toEqual(Array(6).fill(false));
  });

  it.each(["movement", "aptos"])("validates %s metadata addresses without conflating reader families", (chain) => {
    for (const address of ["0x1", `0x${"a".repeat(64)}`]) {
      expect(onchainSupplyProbeFamily({ chain, address, decimals: 6 })).toBe(chain);
    }
    for (const address of ["0x", "0xnot-hex", `0x${"1".repeat(65)}`]) {
      expect(onchainSupplyProbeFamily({ chain, address, decimals: 6 })).toBeNull();
    }
  });

  it("requires XRPL issued-currency identity and native amount encoding", () => {
    const contract = TRACKED_META_BY_ID.get("eurcv-societe-generale-forge")!.contracts!.find(entry => entry.chain === "xrpl")!;
    expect(onchainSupplyProbeFamily(contract)).toBe("xrpl");
    for (const invalid of [
      { ...contract, decimals: 6 },
      { ...contract, amountEncoding: undefined },
      { ...contract, amountEncoding: { kind: "fixed-decimal" as const } },
      ...["EURCV.bad", "XRP.rHuiXXjHLpMP8ZE9sSQU5aADQVWDwv6h5p", `${contract.address}.extra`]
        .map(address => ({ ...contract, address })),
    ]) expect(onchainSupplyProbeFamily(invalid)).toBeNull();
  });

  it("recognizes only supported Stellar identities and the reviewed Sui coin", () => {
    for (const id of ["eutbl-spiko", "ustbl-spiko"] as const) {
      const meta = TRACKED_META_BY_ID.get(id)!;
      for (const contract of meta.contracts ?? []) {
        if (contract.chain === "stellar") expect(onchainSupplyProbeFamily(contract)).toBe("stellar");
      }
    }
    expect(onchainSupplyProbeFamily({ chain: "stellar", address: "USDY-Cbad", decimals: 7 })).toBeNull();
    expect(onchainSupplyProbeFamily({ chain: "noble", address: "ausdy", decimals: 18 })).toBeNull();
    expect(onchainSupplyProbeFamily({ chain: "sui", address: "0x123::unknown::COIN", decimals: 6 })).toBeNull();
  });

  it("accepts Starknet felts and ICP canister ids and reports their reader family", () => {
    expect([
      { chain: "starknet", address: "0x04be8945e61dc3e19ebadd1579a6bd53b262f51ba89e6f8b0c4bc9a7e3c633fc", decimals: 18 },
      { chain: "icp", address: "6c7su-kiaaa-aaaar-qaira-cai", decimals: 8 },
      { chain: "ethereum", address: `0x${"1".repeat(40)}`, decimals: 6 }, { chain: "solana", address: SOL_MINT, decimals: 6 },
    ].map((contract) => onchainSupplyProbeFamily(contract))).toEqual(["starknet", "icp", "evm", "solana"]);
  });

  it("rejects malformed Starknet and ICP addresses", () => {
    // Self-authenticating (user) principals are longer than a canister id.
    expect([probe("starknet", "0xnot-a-felt", 18), probe("starknet", `0x${"1".repeat(65)}`, 18),
      probe("icp", "thrhh-hnmzu-kjquw-6ebmf-vdhed-yf2ry-avwy7-2jrrm-byg34-zoqaz-wqe", 8), probe("icp", EVM_ONE, 8)]).toEqual([false, false, false, false]);
  });
});

describe("selectSingleOnchainSupplyProbeContract", () => {
  it("returns one supported contract", () => {
    const contract = { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 6 };

    expect(selectSingleOnchainSupplyProbeContract(makeMeta([contract]))).toBe(contract);
  });

  it("rejects multiple contracts to avoid partial global supply", () => {
    expect(selectSingleOnchainSupplyProbeContract(makeMeta([
      { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 6 },
      { chain: "bsc", address: "0x0000000000000000000000000000000000000002", decimals: 6 },
    ]))).toBeNull();
    expect(selectSingleOnchainSupplyProbeContract(makeMeta([
      { chain: "tron", address: "TY7copxkSQZBym6eTGMEdrqPHaNNsmjxKe", decimals: 6 },
      { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 6 },
    ]))).toBeNull();
  });

  it("gives a lone Cardano contract without a reviewed plan no fallback", () => {
    expect(selectSingleOnchainSupplyProbeContract(TRACKED_META_BY_ID.get("djed-coti")!)).toBeNull();
  });
});

// Dropping any one reviewed deployment must fail the curated roster closed.
function expectEveryLegRequired(meta: StablecoinMeta, legs: readonly { contract: object }[] = meta.contracts!.map((contract) => ({ contract }))) {
  for (const { contract: missing } of legs) {
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({ ...meta, contracts: meta.contracts!.filter((contract) => contract !== missing) }), meta.id).toBeNull();
  }
}

describe("curated on-chain supply paths", () => {
  it("prefers USG's keeper-adjusted issuer-native stock over a CoinGecko market cap", () => {
    const meta = TRACKED_META_BY_ID.get("usg-tangent")!;
    expect(prefersOnChainSupplyMcap(meta)).toBe(true);
    expect(selectSingleOnchainSupplyProbeContract(meta)?.chain).toBe("ethereum");
    for (const id of ["eurc-circle", "eurcv-societe-generale-forge", "brla-brla-digital", "zchf-frankencoin", "euri-banking-circle",
      "cadd-cad-digital", "krwq-iq", "xofm-mento", "zarm-mento", "tgbp-tokenised", "cadc-cad-coin", "jpym-mento", "strusd-tori", "asusdf-astherus",
      "usat-tether", "yousd-yield-optimizer", "usdat-saturn", "usdsc-startale", "usdx-hex-trust",
      "apyusd-apyx", "chfm-mento", "brz-transfero", "eurau-allunity", "zaru-blocktower", "audx-aussie-dollar-token",
      "usdon-ondo", "money-defi-money", "lisusd-lista", "meusd-mezo", "apxusd-apyx", "idrx-idrx", "myrc-blox", "cusd-cap", "xmd-metal-dollar", "kgst-kyrgyz-som", "usdrf-realfi", "msusd-metronome", "ausd-agora", "mai-qidao", "m-m0", "xdai-gnosis"]) {
      expect([prefersReviewedNativeFiatSupply(TRACKED_META_BY_ID.get(id)!), requiresOnchainSupplyStateClock(id)]).toEqual([true, true]);
    }
    expect(prefersReviewedNativeFiatSupply(TRACKED_META_BY_ID.get("kau-kinesis")!)).toBe(false);
    const eurcvStellar = TRACKED_META_BY_ID.get("eurcv-societe-generale-forge")!.contracts!.find((c) => c.chain === "stellar")!;
    expect(onchainSupplyProbeFamily(eurcvStellar)).toBeNull();
    expect(onchainSupplyProbeFamily(eurcvStellar, "EURCV")).toBe("stellar");
  });

  it("takes only AUSD0 on Plasma out of AUSD's Ethereum row", () => {
    expect(selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get("ausd-agora")!)!
      .flatMap(({ config }) => config.addsToCanonical ? [] : [config.chain])).toEqual(["ethereum", "plasma"]);
  });

  it("reads EURC's Solana stock without its pre-minted accounts", () => {
    expect(selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get("eurc-circle")!)!
      .find(({ config }) => config.chain === "solana")?.config.excludedTokenAccounts).toEqual([
      "89LjSs8wP3EZNCKcs8aCxngQaEuyhUyGE4STkFwNgRT3",
      "HQHDva1bR4vqxvz6Y8yaLvqkD4AeWCDso8aJ9v5rfLHY",
      "A6sLLUWebvoUUnQoCiB45ktetd34iamfD8kwTsBSReAb",
    ]);
  });

  it.each(["ylds-figure", "sfrxusd-frax"])(
    "keeps %s aggregate supply unavailable until its complete perimeter is reviewed",
    (id) => expect(selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get(id)!)).toBeNull(),
  );

  it("selects both reUSD Tempo stocks by identity", () => {
    expect(selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get("reusd-re-protocol")!)!
      .filter(({ contract }) => contract.chain === "tempo").map(({ contract }) => contract.address))
      .toEqual(["0x20c000000000000000000000e09a4cfec804f102", "0x20c000000000000000000000383a23bacb546ab9"]);
  });

  it("refuses ambiguous same-chain registers without an exact reviewed address", () => {
    const meta = TRACKED_META_BY_ID.get("strusd-tori")!;
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({
      ...meta, contracts: [...meta.contracts!, { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 18 }],
    })).toBeNull();
  });

  it.each([
    { id: "apyusd-apyx", escrow: "0x0f1bac2ea0311130da778c1ca287204338739f73" },
    { id: "susn-noon", escrow: "0xe24a3dc889621612422a64e6388927901608b91d" },
    { id: "yusd-yieldfi", escrow: "0x659b5bc7f2f888db3d5901b78cdb34df270e2231" },
    { id: "strusd-tori", escrow: "0xc1a9e4bbb58573b8971c9b3c24e17f9851268f86" },
    { id: "susde-ethena", escrow: "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2" },
    { id: "savusd-avant", escrow: "0x8fcc42c414e29e8e3dbfa1628cf45e8ed80c999d" },
    { id: "krwq-iq", escrow: "0xbdc82654f3574a113cdbd62f39cbe02e5b522d57" },
    { id: "usat-tether", escrow: "0x18171f318a49051301c3422b6042fca2d8be43df" },
  ])("reads $id custody from its reviewed escrow", ({ id, escrow }) => expect(CURATED_AGGREGATE_ESCROW_RESIDUALS[id]?.escrowAddress).toBe(escrow));

  it.each([
    ["pgold-pleasing", "pharos", "https://api.zan.top/public/pharos-mainnet", "https://pharos.drpc.org"],
    ["syzusd-yuzu", "pharos", "https://api.zan.top/public/pharos-mainnet", undefined],
    ["dusd-dialectic", "ink", "https://rpc-gel.inkonchain.com", "https://ink-rpc.publicnode.com"],
    ["thbill-theo", "stable", "https://rpc.stable.xyz", "https://stable.drpc.org"],
    ["thusd-theo", "stable", "https://rpc.stable.xyz", "https://stable.drpc.org"],
    ["pyusdx-moonpay", "0g", "https://evmrpc.0g.ai", undefined],
  ])("pins %s's reviewed %s endpoints", (id, chain, primary, fallback) => {
    const config = selectCuratedAggregateOnchainSupplyProbeContracts(
      TRACKED_META_BY_ID.get(id!)!,
    )?.find(({ config }) => config.chain === chain)?.config;
    expect(config?.rpcUrl).toBe(primary);
    expect(config?.fallbackRpcUrl).toBe(fallback);
  });

  it("drops PYUSDx's runtime path without 0G", () => {
    const meta = TRACKED_META_BY_ID.get("pyusdx-moonpay")!;
    expect(hasRuntimeOnchainSupplyPath({ ...meta, contracts: meta.contracts!.filter(({ chain }) => chain !== "0g") })).toBe(false);
  });

  it("keeps sFRAX's verified Solana identity but publishes a configured economic-float refusal", () => {
    const meta = TRACKED_META_BY_ID.get("sfrax-frax")!;
    expect(meta.contracts).toContainEqual({
      chain: "solana", address: "DnVyztLHnDyTqL3xfPYF9Uqpgrhcxphn6e31sVAwtg6K", decimals: 9,
    });
    expect(meta.contracts).toHaveLength(10);
    expect(getOnchainSupplyHoldReason(meta.id)).toBe("economic-float-unreconciled");
    expect(selectCuratedAggregateOnchainSupplyProbeContracts(meta)).toBeNull();
    expect(selectSingleOnchainSupplyProbeContract(meta)).toBeNull();
    // Admission means a configured unavailable-row producer, not permission to
    // call native gross shares or prefunded representations economic float.
    expect(hasRuntimeOnchainSupplyPath(meta)).toBe(true);
    for (const contract of meta.contracts!) {
      const partial = { ...meta, contracts: [contract] };
      expect(selectCuratedAggregateOnchainSupplyProbeContracts(partial)).toBeNull();
      expect(selectSingleOnchainSupplyProbeContract(partial)).toBeNull();
      expect(getOnchainSupplyHoldReason(partial.id)).toBe("economic-float-unreconciled");
    }
  });

});

describe("hasRuntimeOnchainSupplyPath", () => {
  it("admits Zephyr Scanner assets", () => {
    expect(isZephyrScannerSupplyId("zsd-zephyr-protocol")).toBe(true);
    expect(hasRuntimeOnchainSupplyPath(makeMeta([], "zys-zephyr-protocol"))).toBe(true);
  });

  it("does not admit mixed Ethereum and Tron assets without a curated aggregate path", () => {
    expect(hasRuntimeOnchainSupplyPath(makeMeta([
      { chain: "ethereum", address: "0x95c2e7cbc7ae370e28160bd04297c53f96d092b4", decimals: 6 },
      { chain: "tron", address: "TY7copxkSQZBym6eTGMEdrqPHaNNsmjxKe", decimals: 6 },
    ], "mmxn-moneta-digital"))).toBe(false);
  });
});


it("conserves the reviewed tail's lock/mint stock and sums its direct burn/mint stock", () => {
  for (const id of ["scrvusd-curve", "xgld-unitas"]) {
    const meta = TRACKED_META_BY_ID.get(id)!;
    const routes = meta.bridgeRouteRisk!.routes!;
    const locked = routes.filter((route) => route.semantics === "lock-mint");
    const canonical = CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[id];
    if (locked.length > 0) {
      expect(canonical).toBeDefined();
      expect(locked.every((route) => route.canonicalChain === canonical)).toBe(true);
    } else {
      expect(canonical).toBeUndefined();
    }
    for (const { contract, config } of selectCuratedAggregateOnchainSupplyProbeContracts(meta)!) {
      const route = routes.find((entry) => entry.destinationChain === contract.chain && entry.contractAddress === contract.address)!;
      expect(route.reviewDisposition).toBe("reviewed");
      if (route.issuanceModel === "bridge-representation") expect(config.allowZeroSupply).toBe(true);
    }
  }
});


it("reads sUSDS custody from its reviewed SkyLink escrows and publishes sUSDe beside an unprobed register", () => {
  expect(CURATED_AGGREGATE_ESCROW_RESIDUALS["susds-sky"]?.escrowByChain).toEqual({
    base: "0x7f311a4d48377030bd810395f4ccfc03bdbe9ef3",
    optimism: "0x467194771dae2967aef3ecbedd3bf9a310c76c65",
    arbitrum: "0xa10c7ce4b876998858b1a9e12b10092229539400",
    unichain: "0x1196f688c585d3e5c895ef8954ffb0dcdafc566a",
  });
  const susde = TRACKED_META_BY_ID.get("susde-ethena")!;
  expect(selectCuratedAggregateOnchainSupplyProbeContracts({ ...susde, contracts: [...susde.contracts!, { chain: "polygon", address: EVM_ONE, decimals: 6 }] })).not.toBeNull();
});

const WITHHELD_INCOMPLETE_ROSTER_IDS = new Set<string>();

it("keeps every tracked curated roster either complete or explicitly excused across the whole registry", () => {
  const unresolved: string[] = [];
  const staleWithheld: string[] = [];
  for (const meta of TRACKED_META_BY_ID.values()) {
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta);
    if (selected == null) {
      if ((REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.aggregateContracts?.length ?? 0) > 0
        && !WITHHELD_INCOMPLETE_ROSTER_IDS.has(meta.id)) unresolved.push(meta.id);
      continue;
    }
    if (WITHHELD_INCOMPLETE_ROSTER_IDS.has(meta.id)) staleWithheld.push(meta.id);
    expectEveryLegRequired(meta, selected);
    // Registry order never decides which contract a reviewed leg reads.
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({ ...meta, contracts: [...meta.contracts!].reverse() })).toEqual(selected);
    // The canonical register holds the escrowed stock, so a zero there is a failed read.
    const canonical = CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[meta.id];
    if (canonical) expect(selected.filter(({ config }) => config.chain === canonical).map(({ config }) => config.allowZeroSupply), meta.id).toEqual([undefined]);
    const residual = CURATED_AGGREGATE_ESCROW_RESIDUALS[meta.id];
    // A canonical label would credit the remainder to a real chain instead of V9's unmatched-label pool.
    if (residual) expect(resolveChainId(residual.unattributedChainLabel), meta.id).toBeNull();
    // A register nobody reviewed stops the total, unless the residual policy already records the remainder.
    if (!residual?.escrowAddress) expect(selectCuratedAggregateOnchainSupplyProbeContracts({ ...meta, contracts: [...meta.contracts!, { chain: "polygon", address: EVM_ONE, decimals: 6 }] }), meta.id).toBeNull();
    expect(new Set(selected.map(({ contract }) => `${contract.chain}:${contract.address}`)).size).toBe(selected.length);
    const unselectedCount = meta.contracts?.filter(
      (contract) => !selected.some((entry) => entry.contract === contract),
    ).length ?? 0;
    expect(
      unselectedCount === 0 || residual?.escrowAddress != null
        || unselectedCount === (CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS[meta.id]?.length ?? 0)
          + (REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.unreadableDeployments?.length ?? 0),
      `${meta.id} publishes a curated roster with ${unselectedCount} unselected registered deployments and no reviewed accounting exclusion`,
    ).toBe(true);
  }
  expect(unresolved, "aggregateContracts plans must resolve non-null unless in WITHHELD_INCOMPLETE_ROSTER_IDS").toEqual([]);
  expect(staleWithheld, "WITHHELD_INCOMPLETE_ROSTER_IDS entries now resolve non-null; remove them").toEqual([]);
  expect(
    [...WITHHELD_INCOMPLETE_ROSTER_IDS].filter(
      (id) => !TRACKED_META_BY_ID.has(id) || (REVIEWED_ONCHAIN_SUPPLY_PLANS[id]?.aggregateContracts?.length ?? 0) === 0,
    ),
    "WITHHELD_INCOMPLETE_ROSTER_IDS entries must reference tracked aggregateContracts plans",
  ).toEqual([]);
  expect(
    Object.entries(REVIEWED_ONCHAIN_SUPPLY_PLANS)
      .filter(([id, plan]) => (plan.aggregateContracts?.length ?? 0) > 0 && !TRACKED_META_BY_ID.has(id))
      .map(([id]) => id),
    "REVIEWED_ONCHAIN_SUPPLY_PLANS aggregateContracts entries must reference tracked assets",
  ).toEqual([]);
});

it("limits unmarked pinned-state packets to the five legacy clocked plans", () => {
  const approvedLegacyIds = [
    "brla-brla-digital",
    "buidl-blackrock",
    "eurc-circle",
    "eurcv-societe-generale-forge",
    "wm-m0",
  ];
  for (const id of approvedLegacyIds) {
    expect(REVIEWED_ONCHAIN_SUPPLY_PLANS[id], id).toMatchObject({ requireStateClock: true, preferMcap: true });
  }
  const nowSec = 1_795_000_000;
  const cohort = Object.entries(REVIEWED_ONCHAIN_SUPPLY_PLANS)
    .filter(([id, plan]) =>
      plan.requireStateClock === true && plan.preferMcap === true
      && !isKinesisWrapperSupplyId(id)
      && !isPinnedNativeSharesWorkflow({ id })
      && getStrictCanonicalNativePegBucket({ id }) === null,
    )
    .map(([id]) => id);
  expect(cohort.length).toBeGreaterThan(approvedLegacyIds.length);
  const unmarkedAdmitted: string[] = [];
  for (const id of cohort) {
    const meta = TRACKED_META_BY_ID.get(id)!;
    expect(hasReconciledStrictNativeSupplyPacket({ id, supplyObservedAt: nowSec - 60, supplyObservedAtKind: "pinned-state" }, meta, nowSec), id).toBe(true);
    if (hasReconciledStrictNativeSupplyPacket({ id, supplyObservedAt: nowSec - 60 }, meta, nowSec)) unmarkedAdmitted.push(id);
  }
  expect(unmarkedAdmitted.sort()).toEqual(approvedLegacyIds);
});

it("does not publish cNGN destination float as a global on-chain total without Bantu accounting", () => {
  expect(selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get("cngn-compliant-naira")!)).toBeNull();
});


it.each(["vnxau-vnx", "bib01-backed", "sdusd-dtrinity"])(
  "leaves %s without a curated aggregate roster (unsupported Tezos probe family or frozen status)", (id) => {
    expect(REVIEWED_ONCHAIN_SUPPLY_PLANS[id]).toBeUndefined();
    expect(selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get(id)!)).toBeNull();
  },
);

it("configures wm-m0 preferred native supply with L1-bounded Nexus", () => {
  const wm = TRACKED_META_BY_ID.get("wm-m0")!;
  const sel = selectCuratedAggregateOnchainSupplyProbeContracts(wm)!;
  expect([prefersOnChainSupplyMcap(wm), prefersReviewedNativeFiatSupply(wm), sel.length]).toEqual([true, true, wm.contracts!.length]);
  expect(REVIEWED_ONCHAIN_SUPPLY_PLANS["wm-m0"]?.unreadableDeployments?.some((d) => d.chain === "nexus")).toBe(true);
  for (const { config, contract } of sel) {
    expect(config.allowZeroSupply).toBe(contract.chain === "ethereum" || contract.chain === "solana" ? undefined : true);
  }
  const byChain = Object.fromEntries(sel.map(({ config, contract }) => [contract.chain, config]));
  expect([byChain.hyperevm.rpcUrl, byChain.hyperevm.fallbackRpcUrl, byChain.linea.fallbackRpcUrl])
    .toEqual([undefined, HYPEREVM_HISTORY_RPC_URL, SUPPLY_RPC_DEFAULTS.linea.rpcUrl]);
  for (const c of ["soneium", "citrea", "fluent"] as const) expect(byChain[c].rpcUrl).toBe(SUPPLY_RPC_DEFAULTS[c].rpcUrl);
});

it("names no latest-only route for a missing leg, which is always read at a pinned block", () => {
  const named = Object.values(REVIEWED_ONCHAIN_SUPPLY_PLANS).flatMap(({ missingLegs = [] }) => missingLegs)
    .flatMap(({ rpcUrl, fallbackRpcUrl }) => [rpcUrl, fallbackRpcUrl]).filter((url) => url !== undefined);
  expect(named.filter((url) => !supportsEvmRpcBlockSelectors(url))).toEqual([]);
  expect(named).toContain(HYPEREVM_HISTORY_RPC_URL);
});
